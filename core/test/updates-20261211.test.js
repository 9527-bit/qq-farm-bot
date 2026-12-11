const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const { CONFIG } = require('../src/config/config');
const {
  getPlantById,
  getPlantImageByPhase,
  getItemById,
} = require('../src/config/gameConfig');
const { loadProto, types } = require('../src/utils/proto');
const { createStallProbe } = require('../src/utils/stall-probe');
const { createTrafficMeter } = require('../src/utils/traffic-meter');
const { readSocketQueues, parseSocketQueues } = require('../src/utils/tcp-queue');
const { isPushResultSuccess } = require('../src/services/push');
const { filterCoolingStealLands, markStealLandGone, resetStealGoneCache } = require('../src/services/friend-steal-gone-cache');
const { getCloseFriendOptions } = require('../src/config/closeFriendOptions');
const {
  isFarmPlacementItemMetadata,
  isSelfFarmPlacementItemMetadata,
  isInteractionLimitError,
} = require('../src/services/friend-interaction-items');
const {
  isOwnerCleanableFarmSocialItem,
  buildFarmSocialEventDetails,
} = require('../src/services/farm-land-analyzer');
const {
  checkCloseFriendTick,
  resetCloseFriendAutoState,
  normalizeIntervalMinutes,
  isCloseFriendAutomationEnabled,
} = require('../src/services/close-friend-auto');
const {
  pickSolarQuizTargets,
  buildSolarQuizView,
} = require('../src/services/solar-term-quiz');
const { buildSolarTermV2Index, applySolarTermV2State } = require('../src/services/solar-term-state');
const { decideRareShopTick } = require('../src/services/rare-shop-auto');
const {
  observeFriendStealRipe,
  resolveFriendStealRipe,
  resetFriendStealRipeCacheMemory,
} = require('../src/services/friend-steal-ripe-cache');
const friendOrchestrator = require('../src/services/friend-orchestrator');
const { registerAdminCloseFriendRoutes } = require('../src/controllers/admin-close-friend-routes');
const { registerAdminFarmOperationRoutes } = require('../src/controllers/admin-farm-operation-routes');
const { registerAdminFriendRoutes } = require('../src/controllers/admin-friend-routes');
const { registerAdminMysteryShopRoutes } = require('../src/controllers/admin-mystery-shop-routes');
const { registerAdminWishShareActivityRoutes } = require('../src/controllers/admin-wish-share-activity-routes');

async function startTestApp(mount) {
  const app = express();
  app.use(express.json());
  mount(app);
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;
  return {
    baseUrl,
    close: () => new Promise(resolve => server.close(resolve)),
  };
}

test('P0-A: version 1.18.0.6_20261201, 12-04 crops, gold phase image priority, local items preserved', () => {
  assert.equal(CONFIG.clientVersion, '1.18.0.6_20261201');
  assert.equal(CONFIG.wxClientVersion, '1.18.0.6_20261201');

  // 12-04 new crop exists & invalid plant 2020002 remains excluded
  assert.ok(getPlantById(1020441), '12-04 normal crop 1020441 should be loaded');
  assert.ok(getPlantById(1120441), '12-04 gold crop 1120441 should be loaded');
  assert.equal(getPlantById(2020002), undefined);

  // Gold crop prioritizes gold/Crop_441 phase asset; normal crop uses Crop_441
  const goldImg = getPlantImageByPhase(1120441, 6);
  const normalImg = getPlantImageByPhase(1020441, 6);
  assert.ok(goldImg.includes('/gold/Crop_441/'), `expected gold phase path, got ${goldImg}`);
  assert.ok(normalImg.includes('/Crop_441/') && !normalImg.includes('/gold/'), `expected normal phase path, got ${normalImg}`);

  // Local-only custom items preserved after ItemInfo merge
  for (const id of [20113, 20265, 20266, 40113, 40265, 40266, 1040207, 1040265]) {
    assert.ok(getItemById(id), `local item ${id} should be preserved`);
  }
});

test('P0-B: stall-probe, traffic-meter, tcp-queue, steal 1001040 cooldown, and Bark push check', () => {
  let fakeNow = 1000;
  let fakeMono = BigInt(1_000_000_000);
  const probe = createStallProbe({
    intervalMs: 1000,
    graceMs: 500,
    now: () => fakeNow,
    mono: () => fakeMono,
    readCpuStat: () => '',
    elu: () => ({ idle: 100, active: 0 }),
    loopDelay: () => ({ maxMs: 0, p99Ms: 0 }),
  });
  assert.equal(probe.tick(), null, 'first tick primes baseline');
  fakeNow += 1000;
  fakeMono += BigInt(1_000_000_000);
  const okReport = probe.tick();
  assert.equal(okReport, null, 'healthy tick returns null');
  fakeNow += 8000;
  fakeMono += BigInt(8_000_000_000);
  const stalledReport = probe.tick();
  assert.ok(stalledReport);
  assert.equal(stalledReport.stalled, true);

  const meter = createTrafficMeter();
  const baseTs = 1_700_000_000_000;
  meter.recordOutbound('farm', 'AllLands', baseTs);
  meter.recordInbound('response', baseTs);
  meter.recordInbound('push', baseTs);
  const snap = meter.snapshot(5000, baseTs);
  assert.equal(snap.outbound, 1);
  assert.equal(snap.responseIn, 1);
  assert.equal(snap.pushIn, 1);

  assert.equal(readSocketQueues(0, 0, ''), null);
  const parsedQueue = parseSocketQueues(
    '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode\n   0: 0100007F:1F90 0200007F:01BB 01 00000010:00000004 00:00000000 00000000 0 0 123',
    { localPort: 0x1F90, remotePort: 0x01BB, remoteAddress: '127.0.0.2' },
  );
  assert.deepEqual(parsedQueue, { txQueue: 16, rxQueue: 4 });

  resetStealGoneCache();
  markStealLandGone(9001, 5, 1020001, 1000);
  assert.deepEqual(
    filterCoolingStealLands(9001, [5, 6], new Map([[5, 1020001], [6, 1020001]]), 1500),
    [6],
  );
  // Changing plantId invalidates cooldown immediately
  assert.deepEqual(
    filterCoolingStealLands(9001, [5, 6], new Map([[5, 1020999], [6, 1020001]]), 1500),
    [5, 6],
  );

  // Push result detection handles Bark { code: 200 } and rejects non-200 / error payloads
  assert.equal(isPushResultSuccess({ code: 200, message: 'success' }), true);
  assert.equal(isPushResultSuccess({ code: 500, message: 'fail' }), false);
  assert.equal(isPushResultSuccess({ errcode: 0 }), true);
  assert.equal(isPushResultSuccess({ errcode: 40001 }), false);
  assert.equal(isPushResultSuccess({ ok: false }), false);
});

test('P1-A: solar term quiz never guesses null answers, strips answerIndex in UI view, and applies V2 state', () => {
  const events = [
    {
      id: 401,
      name: '立冬',
      canAnswer: true,
      question: '立冬通常吃什么？',
      options: ['饺子', '粽子', '月饼'],
      answerIndex: 0,
      wrongOptions: [],
    },
    {
      id: 402,
      name: '小雪',
      canAnswer: true,
      question: '未录入答案的题目',
      options: ['A', 'B'],
      answerIndex: null,
      wrongOptions: [],
    },
  ];
  const { targets, skipped } = pickSolarQuizTargets(events);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, 401);
  assert.equal(targets[0].optionIndex, 0);
  assert.equal(skipped.length, 1);
  assert.equal(skipped[0].id, '402');

  const view = buildSolarQuizView(events[0]);
  assert.ok(view);
  assert.equal(view.question, '立冬通常吃什么？');
  assert.equal('answerIndex' in view, false, 'UI view must not expose answerIndex');

  const v2Index = buildSolarTermV2Index([{ id: 401, canClaim: false, directClaimed: true }]);
  const overlaid = applySolarTermV2State({ id: 401, name: '立冬', statusLabel: '未开放', claimed: false }, v2Index);
  assert.equal(overlaid.claimed, true);
  assert.equal(overlaid.statusLabel, '已领取');
});

test('P1-A: rare shop proto roundtrip and auto decision protects diamond by default', async () => {
  await loadProto();

  const buyReqBytes = types.RefreshShopBuyRequest.encode(
    types.RefreshShopBuyRequest.create({ shop_id: 1, source: 1, index: 2, count: 1 }),
  ).finish();
  const decodedBuyReq = types.RefreshShopBuyRequest.decode(buyReqBytes);
  assert.equal(Number(decodedBuyReq.index), 2);
  assert.equal(Number(decodedBuyReq.count), 1);

  const adReqBytes = types.RequestAdRequest.encode(
    types.RequestAdRequest.create({ ad_unit_id: 10002, scene: 0 }),
  ).finish();
  assert.equal(Number(types.RequestAdRequest.decode(adReqBytes).ad_unit_id), 10002);

  const shop = {
    goods: [
      { index: 1, available: true, affordable: true, reward: { id: 29001, name: '稀有种子A' }, price: { id: 1001, count: 5000, balance: 99999 } },
      { index: 2, available: true, affordable: true, reward: { id: 29002, name: '稀有种子B' }, price: { id: 1004, count: 50, balance: 99999 } },
    ],
  };
  const defaultDecision = decideRareShopTick(shop, {
    rare_shop_auto_refresh: true,
    rare_shop_allow_gold: true,
    rare_shop_allow_diamond: false,
  });
  assert.deepEqual(
    defaultDecision.buyCandidates.map(s => s.index),
    [1],
    'gold allowed, diamond blocked by default',
  );

  const diamondDecision = decideRareShopTick(shop, {
    rare_shop_auto_refresh: true,
    rare_shop_allow_gold: true,
    rare_shop_allow_diamond: true,
  });
  assert.deepEqual(
    diamondDecision.buyCandidates.map(s => s.index),
    [1, 2],
  );
});

test('P1-B: closefriendpb proto roundtrip, options catalog, farm placement metadata, and close-friend-auto dedup/limits', async () => {
  await loadProto();

  // ClaimCloseFriendRewardRequest wire format matches 3-field capture
  const claimBuf = types.ClaimCloseFriendRewardRequest.encode(
    types.ClaimCloseFriendRewardRequest.create({ gid: 1224669173, page_index: 0, event_type: 1 }),
  ).finish();
  const claimDec = types.ClaimCloseFriendRewardRequest.decode(claimBuf);
  assert.equal(Number(claimDec.gid), 1224669173);
  assert.equal(Number(claimDec.page_index), 0);
  assert.equal(Number(claimDec.event_type), 1);

  const viewedBuf = types.MarkCloseFriendInteractionsViewedRequest.encode(
    types.MarkCloseFriendInteractionsViewedRequest.create({ page: 1 }),
  ).finish();
  assert.equal(Buffer.from(viewedBuf).toString('hex'), '0801');

  const opts = getCloseFriendOptions();
  assert.equal(opts.relations.length, 4);
  assert.equal(opts.relations[0].name, '恋人');
  assert.equal(opts.relations[0].maxCount, 1);
  assert.equal(opts.relations[1].name, '姐妹');
  assert.equal(opts.relations[2].name, '兄弟');
  assert.equal(opts.relations[3].name, '农友');
  assert.equal(opts.remarks.reduce((sum, g) => sum + g.options.length, 0), 32);

  // Farm placement metadata & 1033011 detection
  const firework = getItemById(6001);
  assert.equal(isFarmPlacementItemMetadata(firework), true);
  assert.equal(isSelfFarmPlacementItemMetadata(firework), true);
  assert.equal(isOwnerCleanableFarmSocialItem(6001), true);
  assert.equal(isInteractionLimitError({ message: 'code=1033011 互动道具同时存在数量已达上限' }), true);
  assert.equal(isInteractionLimitError({ code: '1003008' }), true);
  assert.equal(isInteractionLimitError({ code: '1001059', message: '今日铲除次数已达上限' }), false);

  const socialEvents = buildFarmSocialEventDetails({
    farm_social_events: [{ item_id: 6001, owner_id: 12345, put_time: 1000, expire_at: 4600 }],
  });
  assert.equal(socialEvents.length, 1);
  assert.equal(socialEvents[0].itemId, '6001');
  assert.equal(socialEvents[0].expiresAt, '4600');
  assert.equal(socialEvents[0].cleanable, true);

  // close-friend-auto dedupes claims and respects weekly intimacy + 1033011 skips
  resetCloseFriendAutoState();
  assert.equal(normalizeIntervalMinutes({ close_friend_auto_interval_minutes: 1 }), 5);
  assert.equal(normalizeIntervalMinutes({ close_friend_auto_interval_minutes: 9999 }), 1440);
  assert.equal(isCloseFriendAutomationEnabled({ close_friend_auto_enabled: false, close_friend_auto_claim_reward: true }), false);
  assert.equal(isCloseFriendAutomationEnabled({ close_friend_auto_enabled: true, close_friend_auto_claim_reward: true }), true);

  const claimedCalls = [];
  const placedCalls = [];
  const deps = {
    fetchInteractions: async () => ({
      interactions: [
        { gid: '10001', name: 'A', eventType: 1, createdAt: 1700000100 },
      ],
    }),
    claimReward: async (gid, eventType) => {
      claimedCalls.push({ gid, eventType });
    },
    getFriendInteractionItems: async () => ({
      items: [{ itemId: '6011', name: '小兔子', targetKind: 'farm', count: 5 }],
    }),
    fetchWeeklyIntimacy: async (gid) => {
      if (gid === '10001') return { remaining: 0, limit: 500 };
      if (gid === '10002') throw new Error('非法的密友目标');
      return { remaining: 100, limit: 500 };
    },
    placeItem: async (gid, itemId) => {
      placedCalls.push({ gid, itemId });
      if (gid === '10003') {
        const err = new Error('code=1033011 互动道具同时存在数量已达上限');
        err.code = '1033011';
        throw err;
      }
      return { ok: true, successCount: 1 };
    },
    sleep: async () => {},
    log: () => {},
  };

  const autoCfg = {
    close_friend_auto_enabled: true,
    close_friend_auto_claim_reward: true,
    close_friend_auto_place_item: true,
    close_friend_auto_gids: [10001, 10002, 10003],
  };
  const firstRun = await checkCloseFriendTick(autoCfg, deps);
  assert.equal(firstRun.claimed, 1);
  assert.equal(firstRun.placed, 1, '10002 proceeds despite non-close-friend weekly error');
  assert.equal(firstRun.skippedPlacements, 2, '10001 weekly=0 + 10003 limit 1033011');
  assert.equal(firstRun.errors, 0);
  assert.deepEqual(placedCalls.map(c => c.gid), ['10002', '10003']);

  // Second run dedupes the same interaction claim
  const secondRun = await checkCloseFriendTick({ ...autoCfg, close_friend_auto_place_item: false }, deps);
  assert.equal(secondRun.claimed, 0);
  assert.equal(secondRun.skippedClaims, 1);
  assert.equal(claimedCalls.length, 1);
});

test('P1-B: stealBlacklist + stealMatureDelayMinutes cache persistence and zero-delay regression', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-ripe-cache-'));
  const prevAccountId = process.env.FARM_ACCOUNT_ID;
  const prevDataDir = process.env.FARM_DATA_DIR;
  try {
    process.env.FARM_ACCOUNT_ID = `test-ripe-${Date.now()}`;
    process.env.FARM_DATA_DIR = tmpDir;
    resetFriendStealRipeCacheMemory();

    // Delay = 0: always immediately ready even with no cache entry (zero-delay regression)
    assert.equal(friendOrchestrator._test.isStealMatureReady(8888, 0, 1000), true);

    // Observe stealable friend at t=1000 with ripe_fruit_id=40001
    observeFriendStealRipe(process.env.FARM_ACCOUNT_ID, [
      { gid: 8888, plant: { steal_plant_num: 3, ripe_fruit_id: 40001 } },
    ], 1000);
    const seen1 = resolveFriendStealRipe(8888);
    assert.deepEqual(seen1, { cropKey: 40001, firstRipeSeenSec: 1000 });

    // Delay = 600s: not ready at t=1599, ready at t=1600
    assert.equal(friendOrchestrator._test.isStealMatureReady(8888, 600, 1599), false);
    assert.equal(friendOrchestrator._test.isStealMatureReady(8888, 600, 1600), true);

    // Repeated observation of same cropKey does NOT push firstRipeSeenSec forward
    observeFriendStealRipe(process.env.FARM_ACCOUNT_ID, [
      { gid: 8888, plant: { steal_plant_num: 2, ripe_fruit_id: 40001 } },
    ], 1300);
    assert.equal(resolveFriendStealRipe(8888).firstRipeSeenSec, 1000);

    // Changing ripe_fruit_id resets firstRipeSeenSec
    observeFriendStealRipe(process.env.FARM_ACCOUNT_ID, [
      { gid: 8888, plant: { steal_plant_num: 2, ripe_fruit_id: 40099 } },
    ], 1400);
    assert.deepEqual(resolveFriendStealRipe(8888), { cropKey: 40099, firstRipeSeenSec: 1400 });

    // Becoming non-stealable clears firstRipeSeenSec to 0
    observeFriendStealRipe(process.env.FARM_ACCOUNT_ID, [
      { gid: 8888, plant: { steal_plant_num: 0, ripe_fruit_id: 0 } },
    ], 1500);
    assert.equal(resolveFriendStealRipe(8888).firstRipeSeenSec, 0);
    assert.equal(friendOrchestrator._test.isStealMatureReady(8888, 600, 9999), false);
  } finally {
    resetFriendStealRipeCacheMemory();
    if (prevAccountId === undefined) delete process.env.FARM_ACCOUNT_ID;
    else process.env.FARM_ACCOUNT_ID = prevAccountId;
    if (prevDataDir === undefined) delete process.env.FARM_DATA_DIR;
    else process.env.FARM_DATA_DIR = prevDataDir;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Multi-user RBAC isolation: all new P1 routes enforce canAccessAccount', async () => {
  const stealBlacklistStore = new Map();
  const fakeStore = {
    getFriendBlacklist: () => [],
    setFriendBlacklist: (_id, list) => list,
    getStealBlacklist: id => [...(stealBlacklistStore.get(id) || [])],
    setStealBlacklist: (id, list) => {
      stealBlacklistStore.set(id, [...list]);
      return [...list];
    },
  };
  const fakeProvider = {
    getStatus: () => ({ connection: { connected: true } }),
    getFriends: async () => [{ gid: 2001, name: '好友甲', avatarUrl: '' }],
    broadcastConfig: () => {},
    getRareShop: async () => ({ slots: [] }),
    refreshRareShop: async () => ({ ok: true }),
    purchaseRareShop: async () => ({ ok: true }),
    getCloseFriendOverview: async () => ({ friends: { count: 0, friends: [] } }),
    applyCloseFriend: async () => ({ ok: true }),
    acceptCloseFriend: async () => ({ ok: true }),
    rejectCloseFriend: async () => ({ ok: true }),
    dissolveCloseFriend: async () => ({ ok: true }),
    setCloseFriendRemark: async () => ({ ok: true }),
    claimCloseFriendReward: async () => ({ ok: true }),
    markCloseFriendInteractionsViewed: async () => ({ ok: true }),
    markCloseFriendApplicationsViewed: async () => ({ ok: true }),
    getSelfInteractionItems: async () => ({ items: [] }),
    useSelfFarmPlacementItem: async () => ({ ok: true }),
    cleanOwnFarmPlacementItems: async () => ({ cleanedCount: 0 }),
    getFriendInteractionItems: async () => ({ items: [] }),
    useFriendFarmInteractionItem: async () => ({ ok: true }),
    answerSolarTermQuiz: async () => ({ ok: true }),
    getWishSignActivity: async () => ({}),
    operateWishSign: async () => ({}),
    getShareRewardActivity: async () => ({}),
    operateShareReward: async () => ({}),
  };

  const getAccountIdFromRequest = req => String(req.headers['x-account-id'] || '').trim();
  const canAccessAccount = (req, accountId) => String(req.headers['x-test-owner'] || '') === accountId;
  const sendProviderError = (res, err) => res.status(500).json({ ok: false, error: err.message });

  const srv = await startTestApp((app) => {
    registerAdminCloseFriendRoutes({ app, provider: fakeProvider, getAccountIdFromRequest, canAccessAccount, sendProviderError });
    registerAdminFarmOperationRoutes({ app, provider: fakeProvider, getAccountIdFromRequest, canAccessAccount, sendProviderError });
    registerAdminFriendRoutes({ app, provider: fakeProvider, store: fakeStore, getAccountIdFromRequest, canAccessAccount, sendProviderError });
    registerAdminMysteryShopRoutes({ app, provider: fakeProvider, getAccountIdFromRequest, canAccessAccount, sendProviderError });
    registerAdminWishShareActivityRoutes({ app, provider: fakeProvider, getAccountIdFromRequest, canAccessAccount, sendProviderError });
  });

  try {
    const cases = [
      ['GET', '/api/rare-shop'],
      ['POST', '/api/rare-shop/refresh', {}],
      ['POST', '/api/rare-shop/purchase', { index: 1, count: 1 }],
      ['POST', '/api/activity/solar-terms/answer', { termId: 401, optionIndex: 0, expectedQuestion: '立冬通常吃什么？' }],
      ['GET', '/api/close-friend'],
      ['POST', '/api/close-friend/apply', { gid: '2001', relationType: 3 }],
      ['POST', '/api/close-friend/claim-reward', { gid: '2001', eventType: 1 }],
      ['GET', '/api/farm/interaction-items'],
      ['POST', '/api/farm/interaction-items/use-farm', { itemId: '6001' }],
      ['POST', '/api/farm/interaction-items/clean-farm', { itemId: 0 }],
      ['GET', '/api/steal-blacklist'],
      ['POST', '/api/steal-blacklist/toggle', { gid: 2001 }],
      ['GET', '/api/friend/interaction-items'],
      ['POST', '/api/friend/2001/interaction-items/use-farm', { itemId: '6011' }],
    ];

    for (const [method, url, body] of cases) {
      const denied = await fetch(`${srv.baseUrl}${url}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-account-id': 'acc-a',
          'x-test-owner': 'acc-b',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(denied.status, 403, `${method} ${url} must reject cross-user access with 403`);

      const allowed = await fetch(`${srv.baseUrl}${url}`, {
        method,
        headers: {
          'content-type': 'application/json',
          'x-account-id': 'acc-a',
          'x-test-owner': 'acc-a',
        },
        ...(body ? { body: JSON.stringify(body) } : {}),
      });
      assert.equal(allowed.status, 200, `${method} ${url} should allow owner access`);
      const json = await allowed.json();
      assert.equal(json.ok, true, `${method} ${url} response ok=true`);
    }

    // Verify steal-blacklist toggle actually persisted & returned formatted item
    const listRes = await fetch(`${srv.baseUrl}/api/steal-blacklist`, {
      headers: { 'x-account-id': 'acc-a', 'x-test-owner': 'acc-a' },
    });
    const listJson = await listRes.json();
    assert.equal(listJson.data.length, 1);
    assert.equal(listJson.data[0].gid, 2001);
    assert.equal(listJson.data[0].name, '好友甲');
  } finally {
    await srv.close();
  }
});
