const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { registerAdminSettingsRoutes } = require('../src/controllers/admin-settings-routes');
const { createAccountStartupService } = require('../src/runtime/account-startup');
const { createWorkerManager } = require('../src/runtime/worker-manager');
const { createWxKickoutRecoveryService } = require('../src/runtime/wx-kickout-recovery');
const {
  credentialResponseError,
  isDefinitiveWxCredentialError,
  sanitizeWxCredentialError,
  shouldRefreshForCodeError,
} = require('../src/services/wx-login/credential-errors');
const { createWxCredentialStore } = require('../src/services/wx-login/credential-store');
const {
  isCustomDelayActive,
  isReloginBudgetExhausted,
  normalizeWxKickoutRelogin,
  resolveKickoutDelayMs,
} = require('../src/services/wx-login/reconnect-config');

function createFakeScheduler(getNow) {
  const tasks = new Map();
  return {
    tasks,
    setTimeoutTask(name, delayMs, cb) {
      tasks.set(name, {
        name,
        delayMs,
        nextRunAt: getNow() + delayMs,
        cb,
      });
    },
    clear(name) {
      tasks.delete(name);
    },
    has(name) {
      return tasks.has(name);
    },
    getSnapshot() {
      return {
        tasks: Array.from(tasks.values()).map(({ name, delayMs, nextRunAt }) => ({ name, delayMs, nextRunAt })),
      };
    },
    async run(name) {
      const task = tasks.get(name);
      assert.ok(task, `expected scheduled task ${name}`);
      tasks.delete(name);
      await task.cb();
    },
  };
}

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-wx-relogin-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('credential store persists with 0600 permissions, blocks by fingerprint, and migrates legacy accounts', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'wx-credentials.json');
  let clock = 1_796_000_000_000;
  const store = createWxCredentialStore({ filePath, now: () => clock });

  const saved = store.set('wx-1', {
    openid: 'openid-1',
    loginBuffer: 'buf-1',
    refreshToken: 'rt-1',
    accessToken: 'at-1',
    expiresIn: 7200,
  });
  assert.ok(saved && saved.fingerprint);
  assert.equal(store.describe('wx-1').credentialReady, true);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(filePath).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  store.markBlocked('wx-1');
  assert.equal(store.isBlocked('wx-1'), true);

  // 重新扫码写入新凭据后，指纹变化应自动解除阻断
  clock += 5000;
  store.set('wx-1', {
    openid: 'openid-1',
    loginBuffer: 'buf-2',
    refreshToken: 'rt-2',
    accessToken: 'at-2',
    expiresIn: 7200,
  });
  assert.equal(store.isBlocked('wx-1'), false);

  // 旧版 accounts.json 迁移：expiresAt 置 0 以触发首次迁移续期
  const stripped = [];
  const migrated = store.migrateFromAccounts([
    {
      id: 'wx-legacy',
      platform: 'wx',
      wxid: 'openid-legacy',
      loginBuffer: 'legacy-buf',
      refreshtoken: 'legacy-rt',
      accesstoken: 'legacy-at',
    },
    { id: 'qq-1', platform: 'qq', code: 'qq-code' },
  ], id => stripped.push(id));
  assert.deepEqual(migrated, ['wx-legacy']);
  assert.deepEqual(stripped, ['wx-legacy']);
  const legacyRecord = store.get('wx-legacy');
  assert.equal(legacyRecord.loginBuffer, 'legacy-buf');
  assert.equal(legacyRecord.refreshToken, 'legacy-rt');
  assert.equal(legacyRecord.expiresAt, 0);
});

test('error classifier separates definitive revocation from transient network errors and redacts secrets', () => {
  assert.equal(isDefinitiveWxCredentialError('WeChat refresh_token failed: code=40188 invalid scope'), true);
  assert.equal(isDefinitiveWxCredentialError('code=40030 invalid refresh_token'), true);
  assert.equal(isDefinitiveWxCredentialError('WeChat refresh_token failed: code=-101 credential response rejected'), true);
  assert.equal(isDefinitiveWxCredentialError('socket read timeout'), false);
  assert.equal(isDefinitiveWxCredentialError('WeChat refresh_token failed: code=-1 credential response rejected'), false);

  assert.equal(shouldRefreshForCodeError('ManualAuth rejected (-106)'), true);
  assert.equal(shouldRefreshForCodeError('socket read timeout'), false);

  const err = credentialResponseError('refresh_token', { code: 40188, msg: 'raw secret token=abc123' });
  assert.equal(err.wxCode, 40188);
  assert.doesNotMatch(err.message, /abc123/);

  const sanitized = sanitizeWxCredentialError('failed with refresh_token=supersecret Bearer xyz999');
  assert.doesNotMatch(sanitized, /supersecret|xyz999/);
  assert.match(sanitized, /\[REDACTED\]/);
});

test('reconnect config enforces backoff schedule, timezone-checked custom delay, and daily/failure caps', () => {
  const now = Date.parse('2026-12-01T02:00:00Z');
  const def = normalizeWxKickoutRelogin({});
  assert.deepEqual(def, { enabled: true, delayMinutes: 0, dailyLimit: 5, validUntil: '' });

  assert.equal(resolveKickoutDelayMs(def, 0, now), 5 * 60_000);
  assert.equal(resolveKickoutDelayMs(def, 1, now), 30 * 60_000);
  assert.equal(resolveKickoutDelayMs(def, 2, now), 60 * 60_000);
  assert.equal(resolveKickoutDelayMs(def, 3, now), 180 * 60_000);
  assert.equal(resolveKickoutDelayMs(def, 9, now), 180 * 60_000);

  // 无时区的裸 datetime-local 不得生效
  assert.equal(isCustomDelayActive({ enabled: true, delayMinutes: 120, dailyLimit: 5, validUntil: '2026-12-02T10:00' }, now), false);
  // 含明确时区且未过期才生效
  const customActive = { enabled: true, delayMinutes: 120, dailyLimit: 5, validUntil: '2026-12-01T08:00:00Z' };
  assert.equal(resolveKickoutDelayMs(customActive, 0, now), 120 * 60_000);
  // 过期后回退默认退避
  const customExpired = { enabled: true, delayMinutes: 120, dailyLimit: 5, validUntil: '2026-12-01T01:00:00Z' };
  assert.equal(resolveKickoutDelayMs(customExpired, 0, now), 5 * 60_000);

  // 每日上限与连续失败熔断（即使 dailyLimit=0 仍保留 3 次连续失败熔断）
  assert.equal(isReloginBudgetExhausted({ dailyLimit: 5 }, { attempts: 4, failures: 0 }), false);
  assert.equal(isReloginBudgetExhausted({ dailyLimit: 5 }, { attempts: 5, failures: 0 }), true);
  assert.equal(isReloginBudgetExhausted({ dailyLimit: 0 }, { attempts: 50, failures: 2 }), false);
  assert.equal(isReloginBudgetExhausted({ dailyLimit: 0 }, { attempts: 50, failures: 3 }), true);
});

test('kickout recovery uses per-account config, backoff, singleflight, keepalive on stop, and fingerprint blocking', async (t) => {
  const dir = makeTempDir(t);
  const clock = Date.parse('2026-12-01T02:00:00Z');
  const scheduler = createFakeScheduler(() => clock);
  const credentialStore = createWxCredentialStore({
    filePath: path.join(dir, 'wx-credentials.json'),
    now: () => clock,
  });

  const accounts = [
    { id: '1', name: '微信A', platform: 'wx', code: 'old-code-a', autoStart: true },
    { id: '2', name: '微信B', platform: 'wx', code: 'old-code-b', autoStart: true },
  ];
  const configs = {
    1: { enabled: true, delayMinutes: 0, dailyLimit: 5, validUntil: '' },
    2: { enabled: true, delayMinutes: 0, dailyLimit: 5, validUntil: '' },
  };
  const running = new Set();
  const startedAccounts = [];
  let issueCalls = 0;

  credentialStore.set('1', {
    openid: 'oa',
    loginBuffer: 'buf-a',
    refreshToken: 'rt-a',
    accessToken: 'at-a',
    expiresIn: 7200,
    expiresAt: clock + 7200 * 1000,
  });
  credentialStore.set('2', {
    openid: 'ob',
    loginBuffer: 'buf-b',
    refreshToken: 'rt-b',
    accessToken: 'at-b',
    expiresIn: 7200,
    expiresAt: clock + 7200 * 1000,
  });

  const store = {
    getAccounts: () => ({ accounts }),
    getWxKickoutRelogin: id => configs[String(id)],
    addOrUpdateAccount(patch) {
      const target = accounts.find(a => a.id === String(patch.id));
      if (target) Object.assign(target, patch);
    },
  };

  let nextIssueImpl = async (buf) => {
    issueCalls += 1;
    return `fresh-code-${buf}-${issueCalls}`;
  };
  let nextRefreshImpl = async (cred, opts) => {
    const checkpoint = {
      openid: cred.openid,
      loginBuffer: cred.loginBuffer,
      refreshToken: `${cred.refreshToken}-next`,
      accessToken: `${cred.accessToken}-next`,
      loginType: 'WX',
      expiresIn: 7200,
      expiresAt: clock + 7200 * 1000,
      observedAt: clock,
      rotated: true,
    };
    if (opts && opts.onCredentialsRefreshed) await opts.onCredentialsRefreshed(checkpoint);
    return { ...checkpoint, loginBuffer: `${cred.loginBuffer}-next` };
  };

  const recovery = createWxKickoutRecoveryService({
    store,
    credentialStore,
    scheduler,
    now: () => clock,
    random: () => 0.5,
    isAccountRunning: id => running.has(String(id)),
    startWorker: (acc) => {
      running.add(String(acc.id));
      startedAccounts.push(acc.code);
      return true;
    },
    issueCode: (buf, appId) => nextIssueImpl(buf, appId),
    refreshLoginBuffer: (cred, opts) => nextRefreshImpl(cred, opts),
  });

  // 普通 disconnect 不触发被踢自动连回
  assert.equal(recovery.onTerminalEvent('1', 'disconnect', { reason: 'timeout' }), false);
  assert.equal(scheduler.has('relogin_1'), false);

  // 被踢触发 5 分钟首次排程；同时账号 2 独立排程
  assert.equal(recovery.onTerminalEvent('1', 'kickout', { reason: '异地登录' }), true);
  assert.equal(recovery.onTerminalEvent('2', 'ws_400', { code: 400 }), true);
  assert.equal(scheduler.tasks.get('relogin_1').delayMs, 5 * 60_000);
  assert.equal(scheduler.tasks.get('relogin_2').delayMs, 5 * 60_000);

  // 关闭账号 1 的开关只取消账号 1 的自动连回，不影响账号 2 和账号 1 的长凭据保活
  configs['1'].enabled = false;
  recovery.onAccountConfigChanged('1');
  assert.equal(scheduler.has('relogin_1'), false);
  assert.equal(scheduler.has('wx_keepalive_1'), true);
  assert.equal(scheduler.has('relogin_2'), true);

  // 账号 2 到点自动换新 Code 并启动
  await scheduler.run('relogin_2');
  assert.equal(running.has('2'), true);
  assert.equal(accounts[1].code, 'fresh-code-buf-b-1');
  assert.equal(startedAccounts.at(-1), 'fresh-code-buf-b-1');

  // 账号 1 重新打开开关，测试并发 singleflight 与手动停止竞态取消
  configs['1'].enabled = true;
  recovery.onAccountConfigChanged('1');
  let releaseIssue;
  const issueGate = new Promise((resolve) => { releaseIssue = resolve; });
  nextIssueImpl = async () => {
    issueCalls += 1;
    await issueGate;
    return 'race-code-1';
  };
  const p1 = recovery.refreshAccountCode('1', 'kickout');
  const p2 = recovery.refreshAccountCode('1', 'kickout');
  // 异步换码期间用户手动停止账号 1：应取消本次启动，但保持长凭据保活
  recovery.onManualStop('1');
  releaseIssue();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, false);
  assert.equal(r2, false);
  assert.equal(issueCalls, 2); // 并发请求被 singleflight 合并成 1 次
  assert.equal(running.has('1'), false);
  assert.equal(scheduler.has('wx_keepalive_1'), true);

  // 保活遇到临时网络失败按 5m 退避重试而不阻断；遇到明确 40188 失效才阻断
  nextRefreshImpl = async () => { throw new Error('socket read timeout'); };
  await scheduler.run('wx_keepalive_1');
  assert.equal(credentialStore.isBlocked('1'), false);
  assert.equal(scheduler.has('wx_keepalive_1'), true);
  assert.ok(scheduler.tasks.get('wx_keepalive_1').delayMs >= 5 * 60_000);

  nextRefreshImpl = async () => { throw credentialResponseError('refresh_token', { code: 40188 }); };
  await scheduler.run('wx_keepalive_1');
  assert.equal(credentialStore.isBlocked('1'), true);
  assert.equal(scheduler.has('wx_keepalive_1'), false);
  assert.equal(recovery.getStatus('1').blocked, true);

  recovery.shutdown();
});

test('account startup only restores autoStart accounts and refuses to replay stale one-shot wx codes', async (t) => {
  const dir = makeTempDir(t);
  const credentialStore = createWxCredentialStore({ filePath: path.join(dir, 'wx-credentials.json') });
  credentialStore.set('wx-ok', { openid: 'o1', loginBuffer: 'b1', refreshToken: 'r1', accessToken: 'a1' });
  credentialStore.set('wx-fail', { openid: 'o2', loginBuffer: 'b2', refreshToken: 'r2', accessToken: 'a2' });

  const accounts = [
    { id: 'wx-ok', name: '微信成功', platform: 'wx', code: 'old-1', autoStart: true },
    { id: 'wx-fail', name: '微信失败', platform: 'wx', code: 'old-2', autoStart: true },
    { id: 'wx-stopped', name: '已停用', platform: 'wx', code: 'old-3', autoStart: false },
    { id: 'qq-on', name: 'QQ在线', platform: 'qq', code: 'qq-code', autoStart: true },
  ];
  const started = [];
  const startup = createAccountStartupService({
    store: {
      getAccounts: () => ({ accounts }),
      addOrUpdateAccount: (patch) => {
        const target = accounts.find(a => a.id === String(patch.id));
        if (target) Object.assign(target, patch);
      },
    },
    credentialStore,
    refreshCodeForStartup: async (id) => {
      if (id === 'wx-ok') return { ...accounts[0], code: 'new-1' };
      return null;
    },
    startWorker: (acc) => {
      started.push({ id: acc.id, code: acc.code });
      return true;
    },
  });

  const count = await startup.startPersistedAccounts();
  assert.equal(count, 2);
  assert.deepEqual(
    started.sort((a, b) => a.id.localeCompare(b.id)),
    [
      { id: 'qq-on', code: 'qq-code' },
      { id: 'wx-ok', code: 'new-1' },
    ],
  );

  // freshCode=true 跳过重复换码
  const fresh = await startup.prepareAccountForStart('wx-fail', { freshCode: true });
  assert.equal(fresh.id, 'wx-fail');
});

test('worker-manager routes terminal events once and settings routes enforce multi-user account isolation', async (t) => {
  const proc = new EventEmitter();
  proc.send = () => {};
  proc.kill = () => {};
  const workers = {};
  const events = [];
  const manager = createWorkerManager({
    fork: () => proc,
    runtimeMode: 'fork',
    processRef: { pkg: false, env: {}, execPath: process.execPath },
    mainEntryPath: '',
    workerScriptPath: '',
    workers,
    globalLogs: [],
    log: () => {},
    addAccountLog: () => {},
    normalizeStatusForPanel: v => v,
    buildConfigSnapshotForAccount: () => ({}),
    getOfflineAutoDeleteMs: () => Infinity,
    triggerOfflineReminder: () => {},
    addOrUpdateAccount: () => {},
    getAccounts: () => ({ accounts: [] }),
    deleteAccount: () => {},
    onTerminalEvent: (id, kind, payload) => events.push({ id, kind, payload }),
  });
  t.after(() => manager.dispose());

  manager.startWorker({ id: 'a1', name: '账号1', platform: 'wx', code: 'c1' });
  proc.emit('message', { type: 'ws_error', code: 400, message: 'expired' });
  // 同一 worker 的后续踢出消息不应重复排程
  proc.emit('message', { type: 'account_kicked', reason: 'dup' });
  assert.equal(events.length, 1);
  assert.equal(events[0].kind, 'ws_400');
  assert.equal(workers.a1.stopping, true);

  // HTTP 路由多用户权限校验
  const handlers = new Map();
  const fakeApp = {
    get: (route, fn) => handlers.set(`GET ${route}`, fn),
    post: (route, fn) => handlers.set(`POST ${route}`, fn),
    put: (route, fn) => handlers.set(`PUT ${route}`, fn),
  };
  let savedPayload = null;
  registerAdminSettingsRoutes({
    app: fakeApp,
    provider: {
      getWxRecoveryStatus: id => ({ enabled: true, bound: true, accountId: id }),
      saveWxKickoutRelogin: async (id, cfg) => {
        savedPayload = { id, cfg };
        return { wxKickoutRelogin: cfg, status: { enabled: cfg.enabled !== false } };
      },
    },
    store: { getUI: () => ({}) },
    logger: { warn: () => {} },
    getAccountIdFromRequest: req => String(req.headers['x-account-id'] || ''),
    canAccessAccount: (req, id) => req.currentUser && req.currentUser.allowed === id,
    requireDangerConfirmation: () => true,
  });

  function makeRes() {
    return {
      statusCode: 200,
      body: null,
      status(code) { this.statusCode = code; return this; },
      json(payload) { this.body = payload; return this; },
    };
  }

  const forbiddenRes = makeRes();
  handlers.get('GET /api/settings/wx-reconnect/status')(
    { headers: { 'x-account-id': '2' }, currentUser: { allowed: '1' } },
    forbiddenRes,
  );
  assert.equal(forbiddenRes.statusCode, 403);

  const okStatusRes = makeRes();
  handlers.get('GET /api/settings/wx-reconnect/status')(
    { headers: { 'x-account-id': '1' }, currentUser: { allowed: '1' } },
    okStatusRes,
  );
  assert.equal(okStatusRes.statusCode, 200);
  assert.equal(okStatusRes.body.ok, true);

  const saveRes = makeRes();
  await handlers.get('POST /api/settings/wx-reconnect')(
    { headers: { 'x-account-id': '1' }, currentUser: { allowed: '1' }, body: { enabled: true, delayMinutes: 30 } },
    saveRes,
  );
  assert.equal(saveRes.statusCode, 200);
  assert.equal(savedPayload.id, '1');
  assert.equal(savedPayload.cfg.delayMinutes, 30);
});

test('PR #59: login_buffer -101 is retryable and falls back to stored loginBuffer; ManualAuth rejected blocks; blocked kickout logs', async (t) => {
  const { isDefinitiveWxCredentialError, isLoginBufferStageError } = require('../src/services/wx-login/credential-errors');

  const loginBufErr = credentialResponseError('login_buffer', { code: -101 });
  const refreshErr = credentialResponseError('refresh_token', { code: -101 });
  assert.equal(isLoginBufferStageError(loginBufErr.message), true);
  assert.equal(isDefinitiveWxCredentialError(loginBufErr.message), false);
  assert.equal(isDefinitiveWxCredentialError(refreshErr.message), true);
  assert.equal(isDefinitiveWxCredentialError('ManualAuth rejected: -301'), true);

  const dir = makeTempDir(t);
  const credentialStore = createWxCredentialStore({ filePath: path.join(dir, 'wx-credentials.json') });
  const clock = Date.parse('2026-12-03T10:00:00Z');
  const scheduler = createFakeScheduler(() => clock);
  const accounts = [{ id: '1', name: '测试微信', platform: 'wx', code: 'old-code', autoStart: true }];
  const logs = [];
  const startedCodes = [];

  credentialStore.set('1', {
    openid: 'wx-openid-1',
    loginBuffer: 'stored-buf-1',
    refreshToken: 'rt-1',
    accessToken: 'at-1',
    expiresIn: 7200,
    expiresAt: clock + 120_000, // 即将过期，触发换码前 refreshForCode
  });

  const recovery = createWxKickoutRecoveryService({
    store: {
      getAccounts: () => ({ accounts }),
      getWxKickoutRelogin: () => ({ enabled: true, delayMinutes: 5 }),
      addOrUpdateAccount(patch) {
        Object.assign(accounts[0], patch);
      },
    },
    credentialStore,
    scheduler,
    now: () => clock,
    random: () => 0.5,
    isAccountRunning: () => false,
    startWorker: (acc) => {
      startedCodes.push(acc.code);
      return true;
    },
    addAccountLog: (action, msg, id, name) => logs.push({ action, msg, id, name }),
    refreshLoginBuffer: async (cred, opts) => {
      // 模拟 refresh_token 已轮换落盘，但后续 login_buffer 返回瞬时 -101
      const checkpoint = {
        openid: cred.openid,
        loginBuffer: cred.loginBuffer,
        refreshToken: 'rt-rotated',
        accessToken: 'at-rotated',
        loginType: 'WX',
        expiresIn: 7200,
        expiresAt: clock + 7200_000,
        observedAt: clock,
        rotated: true,
      };
      if (opts && opts.onCredentialsRefreshed) {
        await opts.onCredentialsRefreshed(checkpoint);
      }
      const err = credentialResponseError('login_buffer', { code: -101 });
      err.rotatedCredential = checkpoint;
      throw err;
    },
    issueCode: async (buf) => `fallback-code-from-${buf}`,
  });

  // refreshForCode 遇到 login_buffer 瞬时 -101 时回退旧 loginBuffer 正常换码，且不标记 blocked
  const ok = await recovery.refreshAccountCode('1', 'manual');
  assert.equal(ok, true);
  assert.equal(credentialStore.isBlocked('1'), false);
  assert.equal(credentialStore.get('1').refreshToken, 'rt-rotated');
  assert.equal(startedCodes.at(-1), 'fallback-code-from-stored-buf-1');

  // 已被标记阻断后再次被踢，应写入 auto_relogin_blocked 账号日志，不再静默丢弃
  credentialStore.markBlocked('1', 'refresh_token failed: code=40188');
  assert.equal(recovery.onTerminalEvent('1', 'kickout', { reason: '异地登录' }), false);
  assert.ok(logs.some(entry => entry.action === 'auto_relogin_blocked' && entry.id === '1'));

  recovery.shutdown();
});
