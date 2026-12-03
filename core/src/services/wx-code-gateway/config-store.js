const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { getDataFile } = require('../../config/runtime-paths');

const APP_ID_PATTERN = /^wx[0-9a-f]{16}$/i;
const MAX_APPS = 50;
const MAX_APP_NAME_LENGTH = 32;
const MAX_ACCOUNTS = 200;
const OPENID_PATTERN = /^[\w-]{6,128}$/;

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function generateGatewayToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function isValidGatewayToken(token) {
  return typeof token === 'string' && /^[\w-]{24,128}$/.test(token);
}

/** 校验并规范化 AppID 白名单；invalid 列出被拒绝的原始值，供接口返回明确错误。 */
function normalizeApps(input) {
  const list = Array.isArray(input) ? input : [];
  const apps = [];
  const invalid = [];
  const seen = new Set();
  for (const raw of list) {
    const item = typeof raw === 'string' ? { appId: raw } : asRecord(raw);
    const appId = String(item.appId || item.app_id || '').trim();
    if (!APP_ID_PATTERN.test(appId)) {
      if (appId || item.name) invalid.push(appId || String(item.name || ''));
      continue;
    }
    const key = appId.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    apps.push({
      appId,
      name: String(item.name || '').trim().slice(0, MAX_APP_NAME_LENGTH),
    });
    if (apps.length >= MAX_APPS) break;
  }
  return { apps, invalid };
}

function normalizeAccountIds(input) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const id = String(raw ?? '').trim();
    if (!id || id.length > 64 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= MAX_ACCOUNTS) break;
  }
  return out;
}

/** openid 是微信身份本身：账号删除后重新扫码添加，农场账号 ID 会变化，但 openid 不变。 */
function normalizeOpenids(input) {
  const list = Array.isArray(input) ? input : [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const openid = String(raw ?? '').trim();
    if (!OPENID_PATTERN.test(openid) || seen.has(openid)) continue;
    seen.add(openid);
    out.push(openid);
    if (out.length >= MAX_ACCOUNTS) break;
  }
  return out;
}

function normalizeConfig(raw) {
  const src = asRecord(raw);
  return {
    version: 1,
    enabled: src.enabled === true,
    token: isValidGatewayToken(src.token) ? src.token : '',
    apps: normalizeApps(src.apps).apps,
    openids: normalizeOpenids(src.openids),
    // 旧版按农场账号 ID 开放，仅为兼容读取；保存新配置时会转换为 openid 并清空。
    accountIds: normalizeAccountIds(src.accountIds),
    updatedAt: Number(src.updatedAt) > 0 ? Math.floor(Number(src.updatedAt)) : 0,
  };
}

/**
 * Code 网关配置独立存放在 0600 权限的 wx-code-gateway.json：网关 Token 等同于签发微信 Code 的凭据，
 * 不混入 store.json，也不随普通配置导出。默认关闭、白名单为空、不暴露任何账号。
 */
function createWxCodeGatewayConfigStore(options = {}) {
  const filePath = String(options.filePath || getDataFile('wx-code-gateway.json'));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  let cache = null;

  function persist(config) {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify(config, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
      try { fs.chmodSync(filePath, 0o600); } catch {}
    } finally {
      try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    }
  }

  function load() {
    if (cache) return cache;
    let parsed = null;
    if (fs.existsSync(filePath)) {
      try {
        parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (error) {
        throw new Error(`读取 Code 网关配置失败 (${filePath}): ${(error && error.message) || error}`);
      }
    }
    cache = normalizeConfig(parsed);
    if (!cache.token) {
      cache.token = generateGatewayToken();
      cache.updatedAt = now();
      persist(cache);
    }
    return cache;
  }

  function get() {
    const config = load();
    return {
      ...config,
      apps: config.apps.map(app => ({ ...app })),
      openids: [...config.openids],
      accountIds: [...config.accountIds],
    };
  }

  /** patch 中缺省的字段保持不变；apps 含非法 AppID 时整体拒绝并抛出错误。 */
  function update(patch) {
    const current = load();
    const src = asRecord(patch);
    const next = { ...current };
    if (src.enabled !== undefined) next.enabled = src.enabled === true;
    if (src.apps !== undefined) {
      const { apps, invalid } = normalizeApps(src.apps);
      if (invalid.length) {
        const error = new Error(`AppID 格式不正确: ${invalid.slice(0, 5).join(', ')}`);
        error.status = 400;
        throw error;
      }
      next.apps = apps;
    }
    if (src.openids !== undefined) next.openids = normalizeOpenids(src.openids);
    if (src.accountIds !== undefined) next.accountIds = normalizeAccountIds(src.accountIds);
    next.updatedAt = now();
    persist(next);
    cache = next;
    return get();
  }

  function regenerateToken() {
    const current = load();
    cache = { ...current, token: generateGatewayToken(), updatedAt: now() };
    persist(cache);
    return get();
  }

  return { filePath, get, update, regenerateToken };
}

module.exports = {
  APP_ID_PATTERN,
  createWxCodeGatewayConfigStore,
  generateGatewayToken,
  normalizeApps,
  normalizeAccountIds,
  normalizeOpenids,
};
