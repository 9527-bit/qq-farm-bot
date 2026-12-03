const crypto = require('node:crypto');
const http = require('node:http');
const net = require('node:net');

const MAX_BODY_BYTES = 16 * 1024;
const MAX_RECENT_CALLS = 50;
const HOUR_MS = 60 * 60_000;
/** 每个账号 + AppID 每小时最多签发次数；每个账号所有 AppID 合计每小时上限。 */
const PER_APP_HOURLY_LIMIT = 20;
const PER_ACCOUNT_HOURLY_LIMIT = 60;
/** 低于常见调用方（如顺丰脚本 30 秒）的读超时，让失败以 JSON 返回而不是连接被掐断。 */
const ISSUE_TIMEOUT_MS = 28_000;

const GATEWAY_LIMITS = Object.freeze({
  perAppHourly: PER_APP_HOURLY_LIMIT,
  perAccountHourly: PER_ACCOUNT_HOURLY_LIMIT,
  issueTimeoutMs: ISSUE_TIMEOUT_MS,
});

function ipv4ToInt(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

const PRIVATE_V4_RANGES = [
  ['127.0.0.0', 8],
  ['10.0.0.0', 8],
  ['172.16.0.0', 12],
  ['192.168.0.0', 16],
  ['100.64.0.0', 10], // CGNAT / Tailscale
  ['169.254.0.0', 16],
].map(([base, bits]) => ({ base: ipv4ToInt(base), mask: bits === 0 ? 0 : (~0 << (32 - bits)) >>> 0 }));

/** 仅允许回环、内网与 Docker 网桥来源；公网来源即使带对 Token 也拒绝。 */
function isPrivateAddress(address) {
  let ip = String(address || '').trim();
  if (!ip) return false;
  if (ip.startsWith('::ffff:')) ip = ip.slice(7);
  if (net.isIPv4(ip)) {
    const value = ipv4ToInt(ip);
    return PRIVATE_V4_RANGES.some(range => ((value & range.mask) >>> 0) === range.base);
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    return lower === '::1' || /^f[cd][0-9a-f]{2}:/.test(lower) || /^fe[89ab][0-9a-f]:/.test(lower);
  }
  return false;
}

function safeTokenEqual(a, b) {
  const left = Buffer.from(String(a || ''));
  const right = Buffer.from(String(b || ''));
  if (!left.length || left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendError(res, status, msg) {
  sendJson(res, status, { code: status, msg, data: null });
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('请求体过大');
        error.status = 413;
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8').trim();
      if (!text) return resolve({});
      try {
        const parsed = JSON.parse(text);
        resolve(parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {});
      } catch {
        const error = new Error('请求体不是合法 JSON');
        error.status = 400;
        reject(error);
      }
    });
    req.on('error', reject);
  });
}

function maskOpenid(openid) {
  const value = String(openid || '');
  if (value.length <= 10) return value ? `${value.slice(0, 2)}***` : '';
  return `${value.slice(0, 6)}***${value.slice(-4)}`;
}

/**
 * 内部微信 Code 网关：请求与响应格式兼容 yyb_go 的 GET /accounts 与 POST /wxapp/getCode，
 * 路径前缀 /yyb/<token> 充当鉴权，供同一内网中的青龙等面板脚本复用农场已扫码的微信凭据。
 */
function createWxCodeGateway(deps) {
  const {
    configStore,
    issueCodeForApp,
    listWxAccounts,
  } = deps;
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const createServer = deps.createServer || http.createServer;

  const recentCalls = [];
  const issueHistory = new Map();
  let server = null;
  const listenState = { configured: false, listening: false, host: '', port: 0, error: '' };

  function safeLog(tag, msg, extra = {}) {
    try { log(tag, msg, extra); } catch {}
  }

  function recordCall(entry) {
    recentCalls.unshift({ ts: now(), ...entry });
    if (recentCalls.length > MAX_RECENT_CALLS) recentCalls.length = MAX_RECENT_CALLS;
  }

  function pruneHistory(list, cutoff) {
    while (list.length && list[0] <= cutoff) list.shift();
    return list;
  }

  /** 按通过白名单校验的签发请求计数（含调用方超时重试），防止脚本异常时高频换码触发风控。 */
  function checkRateLimit(accountId, appId) {
    const cutoff = now() - HOUR_MS;
    const appKey = `${accountId}\n${appId.toLowerCase()}`;
    const accountKey = `${accountId}\n*`;
    const appList = pruneHistory(issueHistory.get(appKey) || [], cutoff);
    const accountList = pruneHistory(issueHistory.get(accountKey) || [], cutoff);
    issueHistory.set(appKey, appList);
    issueHistory.set(accountKey, accountList);
    if (appList.length >= PER_APP_HOURLY_LIMIT) return `该账号对此 AppID 每小时最多签发 ${PER_APP_HOURLY_LIMIT} 次`;
    if (accountList.length >= PER_ACCOUNT_HOURLY_LIMIT) return `该账号每小时最多签发 ${PER_ACCOUNT_HOURLY_LIMIT} 次`;
    return '';
  }

  function noteIssued(accountId, appId) {
    const ts = now();
    issueHistory.get(`${accountId}\n${appId.toLowerCase()}`)?.push(ts);
    issueHistory.get(`${accountId}\n*`)?.push(ts);
  }

  /** 按 openid 开放（账号删除后重新扫码仍然有效）；旧版按账号 ID 开放的配置继续兼容。 */
  function allowedAccounts(config) {
    const openids = new Set(config.openids || []);
    const legacyIds = new Set(config.accountIds || []);
    return (listWxAccounts() || []).filter(account => (
      (account.openid && openids.has(account.openid)) || legacyIds.has(String(account.id))
    ));
  }

  function findAllowedAccount(config, ref) {
    const target = String(ref || '').trim();
    if (!target) return null;
    const accounts = allowedAccounts(config);
    return accounts.find(account => account.openid && account.openid === target)
      || accounts.find(account => String(account.id) === target)
      || null;
  }

  async function handleGetCode(req, res, config, ip) {
    const started = now();
    let body;
    try {
      body = await readJsonBody(req);
    } catch (error) {
      return sendError(res, error.status || 400, error.message);
    }
    const appId = String(body.app_id || body.appid || body.appId || '').trim();
    const ref = String(body.ref || body.openid || body.wxid || '').trim();
    const app = config.apps.find(item => item.appId.toLowerCase() === appId.toLowerCase());
    const base = { appId, appName: app ? app.name : '', ip };

    if (!appId || !ref) {
      recordCall({ ...base, ok: false, error: '缺少 app_id 或 ref', durationMs: 0 });
      return sendError(res, 400, 'app_id 与 ref 均为必填');
    }
    if (!app) {
      recordCall({ ...base, ok: false, error: 'AppID 不在白名单', durationMs: 0 });
      safeLog('系统', `Code 网关拒绝未授权 AppID: ${appId}`, { appId, ip });
      return sendError(res, 403, 'AppID 不在网关白名单中');
    }
    const account = findAllowedAccount(config, ref);
    if (!account) {
      recordCall({ ...base, ok: false, error: '账号未开放或不存在', durationMs: 0, ref: maskOpenid(ref) });
      return sendError(res, 404, '账号未开放给网关或不存在');
    }
    const accountInfo = { accountId: String(account.id), accountName: account.name || '' };
    const limited = checkRateLimit(String(account.id), app.appId);
    if (limited) {
      recordCall({ ...base, ...accountInfo, ok: false, error: limited, durationMs: 0 });
      return sendError(res, 429, limited);
    }

    noteIssued(String(account.id), app.appId);
    try {
      const result = await issueCodeForApp(String(account.id), app.appId, { timeoutMs: ISSUE_TIMEOUT_MS });
      const durationMs = now() - started;
      recordCall({ ...base, ...accountInfo, ok: true, error: '', durationMs, coalesced: !!result.coalesced });
      safeLog('系统', `Code 网关已为 ${accountInfo.accountName || accountInfo.accountId} 签发 ${app.name || app.appId} 的 Code（${(durationMs / 1000).toFixed(1)}s${result.coalesced ? '，合并在途请求' : ''}）`, {
        accountId: accountInfo.accountId,
        appId: app.appId,
        durationMs,
      });
      return sendJson(res, 200, {
        code: 0,
        msg: 'success',
        data: {
          openid: result.openid || account.openid || '',
          result: { code: result.code, errMsg: 'login:ok' },
        },
      });
    } catch (error) {
      const durationMs = now() - started;
      const message = String((error && error.message) || '换取 Code 失败').slice(0, 200);
      recordCall({ ...base, ...accountInfo, ok: false, error: message, durationMs });
      safeLog('错误', `Code 网关为 ${accountInfo.accountName || accountInfo.accountId} 签发 ${app.name || app.appId} 的 Code 失败: ${message}`, {
        accountId: accountInfo.accountId,
        appId: app.appId,
        durationMs,
      });
      return sendError(res, Number(error && error.status) || 502, message);
    }
  }

  function handleAccounts(res, config) {
    const data = allowedAccounts(config)
      .filter(account => account.openid)
      .map(account => ({
        openid: account.openid,
        nickname: account.name || '',
        online: !!account.credentialReady && !account.blocked,
      }));
    return sendJson(res, 200, { code: 0, msg: 'success', data });
  }

  async function handle(req, res) {
    let url;
    try {
      url = new URL(req.url || '/', 'http://gateway.local');
    } catch {
      return sendError(res, 404, 'not found');
    }
    const parts = url.pathname.split('/').filter(Boolean);
    if (parts[0] !== 'yyb' || parts.length < 3) return sendError(res, 404, 'not found');

    let config;
    try {
      config = configStore.get();
    } catch (error) {
      return sendError(res, 500, (error && error.message) || '读取网关配置失败');
    }
    // 关闭或 Token 不匹配时统一返回 404，不暴露网关是否存在。
    if (!config.enabled || !safeTokenEqual(parts[1], config.token)) return sendError(res, 404, 'not found');

    const ip = String((req.socket && req.socket.remoteAddress) || '');
    if (!isPrivateAddress(ip)) {
      safeLog('系统', `Code 网关拒绝非内网来源: ${ip}`, { ip });
      return sendError(res, 403, '仅允许内网来源访问');
    }

    const route = `/${parts.slice(2).join('/')}`;
    if (route === '/health' && req.method === 'GET') return sendJson(res, 200, { code: 0, msg: 'ok', data: { ok: true } });
    if (route === '/accounts' && req.method === 'GET') return handleAccounts(res, config);
    if (route === '/wxapp/getCode' && req.method === 'POST') return handleGetCode(req, res, config, ip);
    if (route === '/wxapp/getCode' || route === '/accounts') return sendError(res, 405, 'method not allowed');
    return sendError(res, 404, 'not found');
  }

  function start({ port, host = '127.0.0.1' } = {}) {
    const numericPort = Number(port);
    listenState.configured = Number.isInteger(numericPort) && numericPort > 0 && numericPort < 65536;
    listenState.host = String(host || '127.0.0.1');
    listenState.port = listenState.configured ? numericPort : 0;
    if (!listenState.configured || server) return listenState.configured;
    server = createServer((req, res) => {
      Promise.resolve(handle(req, res)).catch((error) => {
        sendError(res, 500, (error && error.message) || 'internal error');
      });
    });
    server.requestTimeout = 60_000;
    server.headersTimeout = 10_000;
    server.on('error', (error) => {
      listenState.listening = false;
      listenState.error = (error && error.message) || String(error);
      safeLog('错误', `Code 网关监听失败: ${listenState.error}`);
    });
    server.listen(numericPort, listenState.host, () => {
      listenState.listening = true;
      listenState.error = '';
      safeLog('系统', `Code 网关已在 ${listenState.host}:${numericPort} 监听（仅内网来源，需在管理面板开启）`);
    });
    return true;
  }

  function stop() {
    if (!server) return Promise.resolve();
    const current = server;
    server = null;
    listenState.listening = false;
    return new Promise(resolve => current.close(() => resolve()));
  }

  function getStatus() {
    return { ...listenState };
  }

  function getRecentCalls(limit = MAX_RECENT_CALLS) {
    return recentCalls.slice(0, Math.max(0, Math.min(MAX_RECENT_CALLS, Number(limit) || MAX_RECENT_CALLS)))
      .map(entry => ({ ...entry }));
  }

  return { handle, start, stop, getStatus, getRecentCalls };
}

module.exports = {
  GATEWAY_LIMITS,
  createWxCodeGateway,
  isPrivateAddress,
  maskOpenid,
};
