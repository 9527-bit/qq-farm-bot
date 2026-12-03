const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');
const { createRequire } = require('node:module');

const coreRoot = path.resolve(__dirname, '..');

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; },
  };
}

// ============================================================================
// 1. 89 版新作物（金魔方）、物品、图鉴、资源与双平台 TSDK / 客户端版本
// ============================================================================

test('89-version data, assets, client versions, and dual TSDK builds are intact', async () => {
  const { DEFAULT_CLIENT_VERSION, DEFAULT_WX_CLIENT_VERSION } = require('../src/config/config');
  assert.equal(DEFAULT_CLIENT_VERSION, '1.17.1.14_20261117');
  assert.equal(DEFAULT_WX_CLIENT_VERSION, '1.17.1.14_20261117');

  const gameConfig = require('../src/config/gameConfig');
  gameConfig.loadConfigs();

  const plant = gameConfig.getPlantById(1020533);
  assert.ok(plant, 'Plant 1020533 金魔方 should exist');
  assert.equal(plant.name, '金魔方');
  assert.equal(plant.seed_id, 20533);
  assert.equal(plant.fruit.id, 40533);
  assert.equal(plant.size, 1);
  assert.equal(plant.asset_name, 'Crop_533');
  assert.equal(gameConfig.getPlantBySeedId(20533)?.id, 1020533);

  for (const [id, name] of [
    [2165, '金魔方头像框'],
    [20533, '金魔方种子'],
    [40533, '金魔方'],
    [101627, '福气金豆礼包'],
    [204013, '七彩花弦'],
  ]) {
    const item = gameConfig.getItemById(id);
    assert.ok(item, `Item ${id} should exist`);
    assert.equal(item.name, name);
  }

  for (const id of [1020533, 20533, 40533]) {
    const pngPath = path.join(coreRoot, 'src/gameConfig/seed_images_named/seed_images', `${id}.png`);
    assert.ok(fs.existsSync(pngPath), `seed icon ${id}.png must exist`);
  }
  assert.match(gameConfig.getItemImageById(20533), /20533\.png$/);
  assert.match(gameConfig.getItemImageById(40533), /40533\.png$/);

  const manifest = JSON.parse(fs.readFileSync(path.join(coreRoot, 'src/gameConfig/plant_images/manifest.json'), 'utf8'));
  const phaseSources = JSON.parse(fs.readFileSync(path.join(coreRoot, 'src/gameConfig/plant_images/milk-tea-phase-sources.json'), 'utf8'));
  const sourceByFile = new Map(phaseSources.items.map(item => [item.file, item]));
  for (let phase = 1; phase <= 6; phase += 1) {
    assert.equal(manifest.Crop_533[String(phase)], `/game-config/plant_images/Crop_533/${phase}.png`);
    const rel = `Crop_533/${phase}.png`;
    const fullPath = path.join(coreRoot, 'src/gameConfig/plant_images', rel);
    assert.ok(fs.existsSync(fullPath), `${rel} must exist`);
    const actualSha = crypto.createHash('sha256').update(fs.readFileSync(fullPath)).digest('hex');
    assert.equal(actualSha, sourceByFile.get(rel)?.sha256, `sha256 mismatch for ${rel}`);
  }

  const illustrated = JSON.parse(fs.readFileSync(path.join(coreRoot, 'src/gameConfig/ranch/Illustrated.json'), 'utf8'));
  const illustratedIds = new Set(illustrated.map(item => Number(item.id)));
  assert.ok(illustratedIds.has(40307001), '红薯 illustrated entry');
  assert.ok(illustratedIds.has(1040307001), '红薯超变 illustrated entry');
  assert.ok(illustratedIds.has(4053301), '金魔方 illustrated entry');

  const { TsdkRuntime, TSDK_BUILDS } = require('../src/utils/tsdk-adoption-runtime');
  assert.equal(TSDK_BUILDS.qq.version, 'v3.9.0.1796042371');
  assert.equal(TSDK_BUILDS.wx.version, 'v3.9.0.1796041765');

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tsdk-20261201-'));
  try {
    for (const platform of ['qq', 'wx']) {
      const runtime = new TsdkRuntime({ platform, dataDir: path.join(dir, platform), accountId: `probe-${platform}` });
      await runtime.init();
      runtime.bindUser(`openid-${platform}`);
      const initInfo = runtime.getEncryptedInitInfo();
      assert.ok(typeof initInfo === 'string' && initInfo.length > 0, `${platform} getEncryptedInitInfo must succeed`);
      const sample = Buffer.from(`roundtrip-${platform}`);
      assert.deepEqual(runtime.decrypt(runtime.encrypt(sample)), sample);
      runtime.destroy();
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ============================================================================
// 2. 牧场场景解锁主动探测（#58）
// ============================================================================

test('modern sendLogin probes PlayerSceneLogin(2) when scene 2 is omitted and returns to scene 1', async () => {
  await require('../src/utils/proto').loadProto();
  const networkFile = path.join(coreRoot, 'src/utils/network.js');
  const realRequire = createRequire(networkFile);
  const { types } = require('../src/utils/adoption-proto');
  const { CONFIG } = require('../src/config/config');
  const saved = { platform: CONFIG.platform, clientVersion: CONFIG.clientVersion };

  try {
    CONFIG.platform = 'qq';
    CONFIG.clientVersion = '1.17.1.14_20261117';

    for (const ranchUnlocked of [true, false]) {
      const module = { exports: {} };
      const sceneCalls = [];
      let readyCalled = false;
      const loginBody = types.PlayerLoginReply.encode(types.PlayerLoginReply.fromObject({
        basic: { gid: 1001, name: 'qq-probe', open_id: 'open-probe' },
        unlocked_scene_ids: [1],
      })).finish();

      const sandbox = {
        module,
        exports: module.exports,
        require: realRequire,
        Buffer,
        console,
        Date,
        loginBody,
        probeTypes: types,
        sceneCalls,
        ranchUnlocked,
        markReady: () => { readyCalled = true; },
      };

      vm.runInNewContext(`${fs.readFileSync(networkFile, 'utf8')}
        module.exports.runProbe = async () => {
          ws = { readyState: 1 };
          startHeartbeat = () => {};
          startAceService = () => {};
          invalidateGameScene = () => { throw new Error('unexpected invalidate'); };
          sendMsg = async (_service, _method, _body, callback) => {
            await callback(null, loginBody);
          };
          sendMsgAsync = async (_service, method, body) => {
            if (method === 'PlayerSceneLogin') {
              const req = probeTypes.PlayerSceneLoginRequest.decode(body);
              sceneCalls.push(req.global_scene_id);
              if (req.global_scene_id === 2 && !ranchUnlocked) {
                throw new Error('scene locked');
              }
              const replyObj = req.global_scene_id === 2
                ? { global_scene_id: 2, big_farm_scene_ext_data: Buffer.from([8, 2]) }
                : { global_scene_id: 1, farm_scene_ext_data: Buffer.from([8, 1]) };
              return { body: probeTypes.PlayerSceneLoginReply.encode(replyObj).finish() };
            }
            return { body: Buffer.alloc(0) };
          };
          await sendLogin(() => markReady());
          return { ...userState, unlockedSceneIds: [...userState.unlockedSceneIds] };
        };`, sandbox, { filename: networkFile });

      const finalState = await module.exports.runProbe();
      assert.equal(readyCalled, true);
      assert.equal(finalState.globalSceneId, 1);
      if (ranchUnlocked) {
        assert.deepEqual(Array.from(sceneCalls), [1, 2, 1]);
        assert.deepEqual(Array.from(finalState.unlockedSceneIds), [1, 2]);
      } else {
        assert.deepEqual(Array.from(sceneCalls), [1, 2]);
        assert.deepEqual(Array.from(finalState.unlockedSceneIds), [1]);
      }
    }
  } finally {
    Object.assign(CONFIG, saved);
  }
});

// ============================================================================
// 3. 平台身份判重与多用户隔离（#57）
// ============================================================================

test('account-save-intent matches by platform+identity without colliding on remark or across users', async () => {
  const { resolveAccountSaveIntent, isSameAccountIdentity } = require('../src/services/account-save-intent');

  assert.equal(isSameAccountIdentity({ platform: 'qq', uin: '10001' }, { platform: 'wx', uin: '10001' }), false);
  assert.equal(isSameAccountIdentity({ platform: 'wx', openid: 'o1' }, { platform: 'wx', openid: 'o1' }), true);

  const existing = [
    { id: '1', name: '主力号', platform: 'qq', uin: '10001', username: 'alice' },
    { id: '2', name: '微信小号', platform: 'wx', wxid: 'o-wx-1', username: 'alice' },
    { id: '3', name: '主力号', platform: 'qq', uin: '10001', username: 'bob' },
  ];

  // 同备注名但不同身份应新建而非静默覆盖
  const dupRemark = resolveAccountSaveIntent({
    requestedName: '主力号',
    accounts: existing.filter(a => a.username === 'alice'),
    identity: { platform: 'qq', uin: '20002' },
  });
  assert.equal(dupRemark.isUpdate, false);
  assert.equal(dupRemark.match, 'none');
  assert.equal(dupRemark.duplicateName, true);

  // 同平台同 uin 命中已有账号
  const hitUin = resolveAccountSaveIntent({
    requestedName: '新昵称',
    accounts: existing.filter(a => a.username === 'alice'),
    identity: { platform: 'qq', uin: '10001' },
  });
  assert.equal(hitUin.isUpdate, true);
  assert.equal(hitUin.match, 'identity');
  assert.equal(hitUin.updateId, '1');

  // 路由层多用户隔离：alice 重复扫码更新自己的号，bob 扫码同一 uin 绝不覆盖 alice 的号
  const { registerAdminAccountRoutes } = require('../src/controllers/admin-account-routes');
  const handlers = new Map();
  const fakeApp = {
    get: (r, fn) => handlers.set(`GET ${r}`, fn),
    post: (r, fn) => handlers.set(`POST ${r}`, fn),
    delete: (r, fn) => handlers.set(`DELETE ${r}`, fn),
  };
  let nextId = 4;
  const accounts = existing.map(item => ({ ...item }));
  const started = [];
  registerAdminAccountRoutes({
    app: fakeApp,
    provider: {
      getAccounts: () => ({ accounts: accounts.map(a => ({ ...a })), nextId }),
      isAccountRunning: () => false,
      startAccount: async (id) => { started.push(String(id)); },
      restartAccount: async (id) => { started.push(`restart:${id}`); },
      addAccountLog: () => {},
    },
    getIo: () => null,
    addOrUpdateAccount(patch) {
      if (patch.id) {
        const target = accounts.find(a => a.id === String(patch.id));
        Object.assign(target, patch);
      } else {
        accounts.push({ ...patch, id: String(nextId++) });
      }
      return { accounts: accounts.map(a => ({ ...a })), nextId };
    },
    deleteAccount: () => ({ accounts, nextId }),
    findAccountByRef: (list, ref) => list.find(a => a.id === String(ref)),
    getAccountsForUser: username => (username ? accounts.filter(a => a.username === username) : accounts),
    getAccountIdFromRequest: () => '',
    resolveAccountReference: ref => String(ref || ''),
    canAccessAccount: (req, id) => {
      const target = accounts.find(a => a.id === String(id));
      return !!(target && req.currentUser && target.username === req.currentUser.username);
    },
    getAccessibleAccountIdsFromRequest: () => [],
    userStore: { DEFAULT_ACCOUNT_LIMIT: 2 },
    sendProviderError: (res, err) => res.status(500).json({ ok: false, error: err.message }),
    store: { getSystemConfig: () => ({}), setSystemConfig: () => null },
    updateRuntimeConfig: () => {},
  });

  // alice 已有 2 个号（满额度），重扫同一 uin 应命中身份更新且不触发额度上限，同时保留原备注「主力号」
  const resAlice = makeRes();
  await handlers.get('POST /api/accounts')({
    currentUser: { username: 'alice', role: 'user', accountLimit: 2 },
    body: { name: '扫码新昵称', code: 'new-qq-code', platform: 'qq', uin: '10001' },
  }, resAlice);
  assert.equal(resAlice.statusCode, 200);
  assert.equal(resAlice.body.ok, true);
  assert.equal(resAlice.body.match, 'identity');
  assert.equal(resAlice.body.relogin, true);
  assert.equal(resAlice.body.matchedAccountId, '1');
  assert.equal(accounts.find(a => a.id === '1').name, '主力号');
  assert.equal(accounts.find(a => a.id === '1').code, 'new-qq-code');
  assert.ok(started.includes('1'));

  // bob 传 alice 的 wxid 绝不能命中 alice 的账号 2
  const resBob = makeRes();
  await handlers.get('POST /api/accounts')({
    currentUser: { username: 'bob', role: 'user', accountLimit: 5 },
    body: { name: 'Bob微信', code: 'bob-wx-code', platform: 'wx', wxid: 'o-wx-1' },
  }, resBob);
  assert.equal(resBob.statusCode, 200);
  assert.equal(resBob.body.match, 'none');
  assert.equal(resBob.body.relogin, false);
  assert.equal(accounts.find(a => a.id === '2').username, 'alice');
  assert.equal(accounts.find(a => a.id === '2').code, undefined);

  // bob 试图显式指定 alice 的 id 必须 403
  const resForbidden = makeRes();
  await handlers.get('POST /api/accounts')({
    currentUser: { username: 'bob', role: 'user', accountLimit: 5 },
    body: { id: '1', name: '篡改', code: 'evil', platform: 'qq' },
  }, resForbidden);
  assert.equal(resForbidden.statusCode, 403);
});

// ============================================================================
// 4. 口令兑换协议、三层解码、错误分类与多用户路由（60fa69d）
// ============================================================================

test('giftcode service decodes 3-tier replies and classifies business vs unknown errors', async () => {
  const { loadProto, types } = require('../src/utils/proto');
  await loadProto();
  const {
    createGiftCodeService,
    normalizeCode,
    decodeRedeemReply,
    GiftCodeError,
  } = require('../src/services/giftcode');

  assert.equal(normalizeCode(' \u3000\u200BFARM2026\u00A0 '), 'FARM2026');
  assert.throws(() => normalizeCode('   '), { code: 'GIFT_CODE_EMPTY' });
  assert.throws(() => normalizeCode('a'.repeat(65)), { code: 'GIFT_CODE_TOO_LONG' });

  // Tier 1: structured RedeemGiftCodeReply
  const structuredBody = types.GiftCodeRedeemReply.encode({
    items: [{ id: 1001, count: 500 }],
  }).finish();
  const tier1 = decodeRedeemReply(structuredBody);
  assert.equal(tier1.items.length, 1);
  assert.equal(tier1.items[0].id, 1001);
  assert.equal(tier1.items[0].count, 500);

  // Tier 2: arbitrary field number containing CoreItem bytes
  const itemBytes = types.CoreItem.encode({ id: 1002, count: 88 }).finish();
  const wireField2 = Buffer.concat([Buffer.from([0x12, itemBytes.length]), itemBytes]);
  const tier2 = decodeRedeemReply(wireField2);
  assert.equal(tier2.items.length, 1);
  assert.equal(tier2.items[0].id, 1002);
  assert.equal(tier2.items[0].count, 88);

  // Tier 3: printable UTF-8 message fallback
  const msgBytes = Buffer.from('已发放到邮箱', 'utf8');
  const wireText = Buffer.concat([Buffer.from([0x1A, msgBytes.length]), msgBytes]);
  const tier3 = decodeRedeemReply(wireText);
  assert.equal(tier3.items.length, 0);
  assert.equal(tier3.message, '已发放到邮箱');

  // Business rejection (1048002)
  let capturedOptions = null;
  const rejectedSvc = createGiftCodeService({
    sendMsgAsync: async (_svc, _method, body, options) => {
      capturedOptions = options;
      const req = types.GiftCodeRedeemRequest.decode(body);
      assert.equal(req.code, 'BADCODE');
      const err = new Error('gamepb.giftcode.GiftCodeService.RedeemGiftCode 错误: code=1048002 礼包码无效或不存在');
      err.code = 1048002;
      err.errorMessage = '礼包码无效或不存在';
      throw err;
    },
  });
  await assert.rejects(
    () => rejectedSvc.redeemGiftCode(' BADCODE '),
    (err) => err instanceof GiftCodeError
      && err.code === 'GIFT_CODE_REJECTED'
      && err.serverCode === 1048002
      && err.outcomeUnknown === false
      && err.message === '礼包码无效或不存在',
  );
  assert.equal(capturedOptions.requestClass, 'interactive');

  // Pending timeout -> outcomeUnknown=true
  const unknownSvc = createGiftCodeService({
    sendMsgAsync: async () => {
      throw new Error('请求超时: RedeemGiftCode (stage=pending, seq=9, pending=1)');
    },
  });
  await assert.rejects(
    () => unknownSvc.redeemGiftCode('MAYBEOK'),
    (err) => err instanceof GiftCodeError
      && err.code === 'GIFT_CODE_OUTCOME_UNKNOWN'
      && err.outcomeUnknown === true,
  );
});

test('POST /api/giftcode/redeem enforces multi-user canAccessAccount, max 20 limit, and serial per-account isolation', async () => {
  const { registerAdminGiftCodeRoutes } = require('../src/controllers/admin-giftcode-routes');
  const { GiftCodeError } = require('../src/services/giftcode');

  const handlers = new Map();
  const fakeApp = { post: (r, fn) => handlers.set(r, fn) };
  const calls = [];
  registerAdminGiftCodeRoutes({
    app: fakeApp,
    provider: {
      redeemGiftCode: async (accountId, code) => {
        calls.push(`${accountId}:${code}`);
        if (accountId === '2') throw new GiftCodeError('GIFT_CODE_REJECTED', '已兑换过该口令', 1048003, false);
        if (accountId === '3') throw new GiftCodeError('GIFT_CODE_OUTCOME_UNKNOWN', '未收到兑换结果', 0, true);
        return { code, items: [{ id: 1001, count: 100, name: '金币', image: '' }], message: '兑换成功', bodyBytes: 12 };
      },
    },
    getAccountIdFromRequest: req => String(req.headers['x-account-id'] || ''),
    resolveAccountReference: ref => String(ref || ''),
    canAccessAccount: (req, id) => req.allowed.includes(String(id)),
    accountGapMs: 0,
  });

  const handler = handlers.get('/api/giftcode/redeem');

  // 越权账号混入批量请求时必须整体 403 且一次都不调用 provider
  const forbiddenRes = makeRes();
  await handler({ allowed: ['1', '2'], headers: {}, body: { code: 'VIP888', accountIds: ['1', '99'] } }, forbiddenRes);
  assert.equal(forbiddenRes.statusCode, 403);
  assert.equal(calls.length, 0);

  // 超过 20 个账号返回 400
  const tooManyRes = makeRes();
  const twentyOne = Array.from({ length: 21 }, (_, i) => String(i + 1));
  await handler({ allowed: twentyOne, headers: {}, body: { code: 'VIP888', accountIds: twentyOne } }, tooManyRes);
  assert.equal(tooManyRes.statusCode, 400);

  // 串行执行：1 成功、2 业务失败、3 结果未知，互不中断
  const okRes = makeRes();
  await handler({ allowed: ['1', '2', '3'], headers: {}, body: { code: 'VIP888', accountIds: ['1', '2', '3', '1'] } }, okRes);
  assert.equal(okRes.statusCode, 200);
  assert.equal(okRes.body.ok, true);
  assert.deepEqual(calls, ['1:VIP888', '2:VIP888', '3:VIP888']);
  assert.equal(okRes.body.data.total, 3);
  assert.equal(okRes.body.data.successCount, 1);
  assert.equal(okRes.body.data.failedCount, 2);
  assert.equal(okRes.body.data.unknownCount, 1);
  assert.equal(okRes.body.data.results[0].ok, true);
  assert.equal(okRes.body.data.results[1].serverCode, 1048003);
  assert.equal(okRes.body.data.results[2].outcomeUnknown, true);
});
