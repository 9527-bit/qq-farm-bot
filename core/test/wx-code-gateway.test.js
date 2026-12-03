const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const { createWxKickoutRecoveryService } = require('../src/runtime/wx-kickout-recovery');
const { createWxCodeGatewayConfigStore } = require('../src/services/wx-code-gateway/config-store');
const { createWxCodeGateway, isPrivateAddress } = require('../src/services/wx-code-gateway/server');
const { createWxCredentialStore } = require('../src/services/wx-login/credential-store');

const SF_APP_ID = 'wxd4185d00bf7e08ac';
const OTHER_APP_ID = 'wx0123456789abcdef';

function makeTempDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-wx-gateway-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function createFakeScheduler() {
  const tasks = new Map();
  return {
    tasks,
    setTimeoutTask(name, delayMs, cb) { tasks.set(name, { name, delayMs, cb }); },
    clear(name) { tasks.delete(name); },
    has(name) { return tasks.has(name); },
    getSnapshot() { return { tasks: [] }; },
  };
}

async function startHttp(t, gateway) {
  const server = http.createServer((req, res) => {
    Promise.resolve(gateway.handle(req, res)).catch(() => {});
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const { port } = server.address();
  return `http://127.0.0.1:${port}`;
}

async function request(url, options = {}) {
  const res = await fetch(url, options);
  return { status: res.status, body: await res.json() };
}

function postJson(url, payload) {
  return request(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
}

function buildGateway(t, overrides = {}) {
  const dir = makeTempDir(t);
  const configStore = createWxCodeGatewayConfigStore({ filePath: path.join(dir, 'wx-code-gateway.json') });
  const calls = [];
  const accounts = overrides.accounts || [
    { id: '1', name: 'Jwdlh', openid: 'oOPENID_ONE_1234', credentialReady: true, blocked: false },
    { id: '2', name: 'Other', openid: 'oOPENID_TWO_5678', credentialReady: true, blocked: false },
  ];
  const gateway = createWxCodeGateway({
    configStore,
    listWxAccounts: () => accounts,
    issueCodeForApp: overrides.issueCodeForApp || (async (accountId, appId, opts) => {
      calls.push({ accountId, appId, opts });
      return { code: `code-${calls.length}`, openid: accounts.find(a => a.id === accountId).openid };
    }),
  });
  return { gateway, configStore, calls, dir };
}

test('gateway config store defaults to disabled with a generated 0600 token and rejects malformed AppIDs', (t) => {
  const dir = makeTempDir(t);
  const filePath = path.join(dir, 'wx-code-gateway.json');
  const store = createWxCodeGatewayConfigStore({ filePath });

  const initial = store.get();
  assert.equal(initial.enabled, false);
  assert.deepEqual(initial.apps, []);
  assert.deepEqual(initial.accountIds, []);
  assert.match(initial.token, /^[\w-]{24,}$/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
  }

  assert.throws(() => store.update({ apps: [{ appId: 'not-an-appid', name: 'bad' }] }), /AppID 格式不正确/);
  assert.deepEqual(store.get().apps, [], 'invalid update must not partially apply');

  const updated = store.update({
    enabled: true,
    apps: [{ appId: SF_APP_ID, name: '顺丰速运' }, { appId: SF_APP_ID.toUpperCase().replace('WX', 'wx'), name: 'dup' }],
    accountIds: ['1', '1', ''],
  });
  assert.equal(updated.enabled, true);
  assert.deepEqual(updated.apps, [{ appId: SF_APP_ID, name: '顺丰速运' }]);
  assert.deepEqual(updated.accountIds, ['1']);

  const reloaded = createWxCodeGatewayConfigStore({ filePath }).get();
  assert.equal(reloaded.token, initial.token, 'token must persist across restarts');
  assert.notEqual(store.regenerateToken().token, initial.token);
});

test('isPrivateAddress only accepts loopback, private, CGNAT and docker bridge sources', () => {
  for (const ip of ['127.0.0.1', '::1', '::ffff:172.18.0.3', '10.1.2.3', '192.168.1.5', '100.64.0.2', 'fd00::1']) {
    assert.equal(isPrivateAddress(ip), true, ip);
  }
  for (const ip of ['8.8.8.8', '172.32.0.1', '::ffff:1.2.3.4', '2001:db8::1', '', 'garbage']) {
    assert.equal(isPrivateAddress(ip), false, ip);
  }
});

test('gateway hides itself when disabled or when the token is wrong', async (t) => {
  const { gateway, configStore } = buildGateway(t);
  const base = await startHttp(t, gateway);
  const { token } = configStore.get();

  let res = await request(`${base}/yyb/${token}/accounts`);
  assert.equal(res.status, 404, 'disabled gateway must look absent');

  configStore.update({ enabled: true, accountIds: ['1'], apps: [{ appId: SF_APP_ID, name: '顺丰速运' }] });
  res = await request(`${base}/yyb/${token}x/accounts`);
  assert.equal(res.status, 404);
  res = await request(`${base}/accounts`);
  assert.equal(res.status, 404);
});

test('gateway lists only allowed accounts and issues codes in the yyb_go response format', async (t) => {
  const { gateway, configStore, calls } = buildGateway(t);
  const base = await startHttp(t, gateway);
  configStore.update({ enabled: true, accountIds: ['1'], apps: [{ appId: SF_APP_ID, name: '顺丰速运' }] });
  const { token } = configStore.get();

  const accounts = await request(`${base}/yyb/${token}/accounts`);
  assert.equal(accounts.status, 200);
  assert.deepEqual(accounts.body, {
    code: 0,
    msg: 'success',
    data: [{ openid: 'oOPENID_ONE_1234', nickname: 'Jwdlh', online: true }],
  });

  const ok = await postJson(`${base}/yyb/${token}/wxapp/getCode`, { app_id: SF_APP_ID, ref: 'oOPENID_ONE_1234' });
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.body, {
    code: 0,
    msg: 'success',
    data: { openid: 'oOPENID_ONE_1234', result: { code: 'code-1', errMsg: 'login:ok' } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].accountId, '1');
  assert.equal(calls[0].appId, SF_APP_ID);
  assert.ok(calls[0].opts.timeoutMs > 0 && calls[0].opts.timeoutMs < 30_000, 'must finish before a 30s client timeout');

  const notAllowedApp = await postJson(`${base}/yyb/${token}/wxapp/getCode`, { app_id: OTHER_APP_ID, ref: 'oOPENID_ONE_1234' });
  assert.equal(notAllowedApp.status, 403);
  assert.notEqual(notAllowedApp.body.code, 0);

  const hiddenAccount = await postJson(`${base}/yyb/${token}/wxapp/getCode`, { app_id: SF_APP_ID, ref: 'oOPENID_TWO_5678' });
  assert.equal(hiddenAccount.status, 404, 'accounts not opened to the gateway must not get codes');

  const missing = await postJson(`${base}/yyb/${token}/wxapp/getCode`, { app_id: SF_APP_ID });
  assert.equal(missing.status, 400);
  assert.equal(calls.length, 1, 'rejected requests must not reach the WeChat protocol');

  const wrongMethod = await request(`${base}/yyb/${token}/wxapp/getCode`);
  assert.equal(wrongMethod.status, 405);

  const recent = gateway.getRecentCalls();
  assert.equal(recent[0].ok, false);
  assert.ok(recent.some(entry => entry.ok && entry.appId === SF_APP_ID && entry.accountName === 'Jwdlh'));
  assert.ok(recent.every(entry => !JSON.stringify(entry).includes('code-1')), 'issued codes must not be kept in the audit log');
});

test('gateway surfaces issuer failures as JSON and enforces the hourly per-app limit', async (t) => {
  let fail = true;
  const { gateway, configStore } = buildGateway(t, {
    issueCodeForApp: async () => {
      if (fail) {
        const error = new Error('微信授权已失效，请在面板重新扫码登录');
        error.status = 409;
        throw error;
      }
      return { code: 'fresh', openid: 'oOPENID_ONE_1234' };
    },
  });
  const base = await startHttp(t, gateway);
  configStore.update({ enabled: true, accountIds: ['1'], apps: [{ appId: SF_APP_ID, name: '顺丰速运' }] });
  const { token } = configStore.get();
  const url = `${base}/yyb/${token}/wxapp/getCode`;

  const failed = await postJson(url, { app_id: SF_APP_ID, ref: '1' });
  assert.equal(failed.status, 409);
  assert.equal(failed.body.msg, '微信授权已失效，请在面板重新扫码登录');

  fail = false;
  let last = null;
  for (let i = 0; i < 25; i += 1) {
    last = await postJson(url, { app_id: SF_APP_ID, ref: '1' });
    if (last.status === 429) break;
  }
  assert.equal(last.status, 429);
});

test('issueCodeForApp reuses the shared credential, coalesces duplicates and never touches the farm code or worker', async (t) => {
  const dir = makeTempDir(t);
  const clock = 1_796_000_000_000;
  const credentialStore = createWxCredentialStore({ filePath: path.join(dir, 'wx-credentials.json'), now: () => clock });
  credentialStore.set('1', {
    openid: 'oOPENID_ONE_1234',
    loginBuffer: 'buf-1',
    refreshToken: 'rt-1',
    accessToken: 'at-1',
    expiresAt: clock + 2 * 60 * 60_000,
  });
  const accounts = [{ id: '1', name: 'Jwdlh', platform: 'wx', code: 'farm-code' }];
  const store = {
    getAccounts: () => ({ accounts }),
    addOrUpdateAccount: () => { throw new Error('gateway must not write account codes'); },
    getWxKickoutRelogin: () => ({ enabled: true }),
  };
  const issued = [];
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  const service = createWxKickoutRecoveryService({
    store,
    credentialStore,
    scheduler: createFakeScheduler(),
    now: () => clock,
    startWorker: () => { throw new Error('gateway must not start workers'); },
    restartWorker: () => { throw new Error('gateway must not restart workers'); },
    isAccountRunning: () => true,
    issueCode: async (loginBuffer, appId, opts) => {
      issued.push({ loginBuffer, appId, opts });
      await gate;
      return 'sf-code';
    },
    refreshLoginBuffer: async () => { throw new Error('fresh credential must not be refreshed'); },
  });

  const first = service.issueCodeForApp('1', SF_APP_ID, { timeoutMs: 20_000 });
  const second = service.issueCodeForApp('1', SF_APP_ID, { timeoutMs: 20_000 });
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(issued.length, 1, 'concurrent duplicate requests must share one WeChat login');
  assert.deepEqual(issued[0], { loginBuffer: 'buf-1', appId: SF_APP_ID, opts: { timeoutMs: 20_000 } });
  assert.equal(a.code, 'sf-code');
  assert.equal(a.openid, 'oOPENID_ONE_1234');
  assert.equal(b.coalesced, true);
  assert.equal(accounts[0].code, 'farm-code');

  await assert.rejects(service.issueCodeForApp('1', 'bad-app'), /AppID 格式不正确/);
  await assert.rejects(service.issueCodeForApp('missing', SF_APP_ID), error => error.status === 404);

  credentialStore.markBlocked('1');
  await assert.rejects(service.issueCodeForApp('1', SF_APP_ID), error => error.status === 409);
});

test('issueCodeForApp blocks the credential when WeChat reports a definitive authorization failure', async (t) => {
  const dir = makeTempDir(t);
  const clock = 1_796_000_000_000;
  const credentialStore = createWxCredentialStore({ filePath: path.join(dir, 'wx-credentials.json'), now: () => clock });
  credentialStore.set('1', {
    openid: 'oOPENID_ONE_1234',
    loginBuffer: 'buf-1',
    refreshToken: '',
    expiresAt: clock + 2 * 60 * 60_000,
  });
  const service = createWxKickoutRecoveryService({
    store: {
      getAccounts: () => ({ accounts: [{ id: '1', name: 'Jwdlh', platform: 'wx' }] }),
      addOrUpdateAccount: () => {},
      getWxKickoutRelogin: () => ({ enabled: true }),
    },
    credentialStore,
    scheduler: createFakeScheduler(),
    now: () => clock,
    startWorker: () => true,
    restartWorker: () => true,
    isAccountRunning: () => false,
    issueCode: async () => { throw new Error('WeChat js-login failed: code=40188 invalid scope'); },
    refreshLoginBuffer: async () => null,
  });

  await assert.rejects(service.issueCodeForApp('1', SF_APP_ID), error => error.status === 502);
  assert.equal(credentialStore.isBlocked('1'), true);
});

test('admin gateway routes require the admin role and validate account ids', async (t) => {
  const express = require('express');
  const { registerAdminWxCodeGatewayRoutes } = require('../src/controllers/admin-wx-code-gateway-routes');
  const { gateway, configStore } = buildGateway(t);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.currentUser = { username: 'tester', role: req.headers['x-role'] || 'user' };
    next();
  });
  const requireAdminRole = (req, res, next) => (
    req.currentUser.role === 'admin' ? next() : res.status(403).json({ ok: false, error: '需要管理员权限' })
  );
  registerAdminWxCodeGatewayRoutes({
    app,
    requireAdminRole,
    provider: {
      getWxCodeGatewayContext: () => ({
        gateway,
        configStore,
        listWxAccounts: () => [{ id: '1', name: 'Jwdlh', username: 'admin', openid: 'oOPENID_ONE_1234', credentialReady: true, blocked: false }],
      }),
    },
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise(resolve => server.once('listening', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = `http://127.0.0.1:${server.address().port}/api/admin/wx-code-gateway`;
  const admin = { 'Content-Type': 'application/json', 'x-role': 'admin' };

  assert.equal((await request(base)).status, 403);

  const snapshot = await request(base, { headers: admin });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.data.config.enabled, false);
  assert.equal(snapshot.body.data.accounts[0].openid, 'oOPENID_ONE_1234');

  // 旧版前端提交已删除账号的 ID 时不再阻断保存：可识别的换算成 openid，已删除的直接忽略
  const legacy = await request(base, { method: 'POST', headers: admin, body: JSON.stringify({ accountIds: ['999', '1'] }) });
  assert.equal(legacy.status, 200);
  assert.deepEqual(legacy.body.data.config.openids, ['oOPENID_ONE_1234']);
  assert.deepEqual(configStore.get().accountIds, [], 'legacy account ids are migrated away on save');

  const saved = await request(base, {
    method: 'POST',
    headers: admin,
    body: JSON.stringify({
      enabled: true,
      openids: ['oOPENID_ONE_1234', 'oDELETED_ACCOUNT_99', 'bad id!'],
      apps: [{ appId: SF_APP_ID, name: '顺丰速运' }],
    }),
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.config.enabled, true);
  assert.deepEqual(saved.body.data.config.openids, ['oOPENID_ONE_1234', 'oDELETED_ACCOUNT_99']);
  assert.equal(saved.body.data.config.accountIds, undefined, 'snapshot exposes openids only');

  const oldToken = saved.body.data.config.token;
  const rotated = await request(`${base}/token`, { method: 'POST', headers: admin, body: '{}' });
  assert.notEqual(rotated.body.data.config.token, oldToken);
});

test('gateway access follows the WeChat openid when an account is deleted and re-added with a new id', async (t) => {
  const accounts = [{ id: '1', name: 'Jwdlh', openid: 'oOPENID_ONE_1234', credentialReady: true, blocked: false }];
  const issued = [];
  const { gateway, configStore } = buildGateway(t, {
    accounts,
    issueCodeForApp: async (accountId) => {
      issued.push(accountId);
      return { code: 'fresh', openid: 'oOPENID_ONE_1234' };
    },
  });
  const base = await startHttp(t, gateway);
  // 旧配置按账号 ID 开放
  configStore.update({ enabled: true, accountIds: ['1'], apps: [{ appId: SF_APP_ID, name: '顺丰速运' }] });
  const { token } = configStore.get();

  // 账号删除后以新 ID 重新扫码：旧 ID 配置失效
  accounts.splice(0, 1, { id: '5', name: 'Jwdlh', openid: 'oOPENID_ONE_1234', credentialReady: true, blocked: false });
  let res = await postJson(`${base}/yyb/${token}/wxapp/getCode`, { app_id: SF_APP_ID, ref: 'oOPENID_ONE_1234' });
  assert.equal(res.status, 404);

  // 改为按 openid 开放后，无论账号 ID 如何变化都能命中
  configStore.update({ openids: ['oOPENID_ONE_1234'], accountIds: [] });
  res = await postJson(`${base}/yyb/${token}/wxapp/getCode`, { app_id: SF_APP_ID, ref: 'oOPENID_ONE_1234' });
  assert.equal(res.status, 200);
  assert.deepEqual(issued, ['5']);

  accounts.splice(0, 1, { id: '9', name: 'Jwdlh', openid: 'oOPENID_ONE_1234', credentialReady: true, blocked: false });
  const listed = await request(`${base}/yyb/${token}/accounts`);
  assert.deepEqual(listed.body.data.map(item => item.openid), ['oOPENID_ONE_1234']);
});
