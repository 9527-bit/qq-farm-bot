const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const {
    getPlantById,
    getPlantBySeedId,
    getPlantImageByPhase,
    getItemById,
    getItemImageById,
} = require('../src/config/gameConfig');
const { normalizeYishuSellAfterTime } = require('../src/config/yishu-sell-config');
const { registerAdminAdoptionRoutes } = require('../src/controllers/admin-adoption-routes');
const { loadAdoptionProto } = require('../src/utils/adoption-proto');
const {
    createYishuHuanfuActivityService,
    YSHF_GROUP_ID,
    YSHF_ACTIVITY_ID,
    YSHF_START_TIME_SEC,
    YSHF_END_TIME_SEC,
} = require('../src/services/activity-yishuhuanfu');
const {
    createYishuAutomation,
    isWithinYishuActivityWindow,
} = require('../src/services/yishuhuanfu-auto');
const shareKeyModule = require('../src/models/yishu-share-keys');

function createMemoryShareKeyStore() {
    const map = new Map();
    return {
        normalizeShareKey: shareKeyModule.normalizeShareKey,
        readYishuShareKey(gid) {
            const entry = map.get(String(gid));
            return entry ? { gid: String(gid), ...entry } : null;
        },
        findYishuShareKey(gid, dateKey) {
            const entry = map.get(String(gid));
            if (!entry) return null;
            if (dateKey && entry.dateKey && entry.dateKey !== dateKey) return null;
            return { shareKey: entry.shareKey, activityId: entry.activityId };
        },
        writeYishuShareKey(gid, input) {
            const key = shareKeyModule.normalizeShareKey(input?.shareKey);
            if (!key) return false;
            map.set(String(gid), {
                shareKey: key,
                activityId: String(input?.activityId || ''),
                dateKey: String(input?.dateKey || ''),
                source: String(input?.source || 'share'),
                updatedAt: Date.now(),
            });
            return true;
        },
        listYishuShareKeys() {
            return new Map(map.entries());
        },
        removeYishuShareKey(gid) {
            return map.delete(String(gid));
        },
    };
}

test('gameConfig includes sweet potato growth data, yishuhuanfu items, local icons, and preserves 2x2 crops', () => {
    const sweetPotato = getPlantById(1020307);
    assert.equal(sweetPotato?.name, '红薯');
    assert.equal(sweetPotato?.seed_id, 20307);
    assert.equal(sweetPotato?.size, 1);
    assert.ok(String(sweetPotato?.grow_phases || '').length > 0);
    assert.equal(getPlantById(1120307)?.name, '黄金·红薯');

    for (let phase = 1; phase <= 6; phase += 1) {
        const url = getPlantImageByPhase(1020307, phase);
        assert.ok(url, `红薯阶段 ${phase} 图片应存在`);
        const filePath = path.join(__dirname, '..', 'src', url.replace('/game-config/', 'gameConfig/'));
        assert.ok(fs.existsSync(filePath), `文件应存在: ${filePath}`);
    }

    for (const [id, name] of [
        [20307, '红薯种子'],
        [40307, '红薯'],
        [1032, '蜜薯'],
        [1033, '福气币'],
        [40522, '金币果'],
        [40523, '经验蘑菇'],
        [204013, '七彩花弦'],
        [101627, '福气金豆礼包'],
        [20113, '栀子花种子'],
    ]) {
        assert.equal(getItemById(id)?.name, name, `物品 ${id} 名称应为 ${name}`);
    }

    for (const id of [1032, 1033, 20307, 40307]) {
        const img = getItemImageById(id);
        assert.ok(img.startsWith('/game-config/seed_images_named/'), `物品 ${id} 应解析到本地图标`);
        const filePath = path.join(__dirname, '..', 'src', img.replace('/game-config/', 'gameConfig/'));
        assert.ok(fs.existsSync(filePath), `图标文件应存在: ${filePath}`);
    }

    assert.equal(getPlantBySeedId(29003)?.size, 2);
    assert.ok(fs.existsSync(path.join(__dirname, '..', '..', 'web', 'public', 'activity', 'yishuhuanfu', 'card-bg.svg')));
});

test('normalizeYishuSellAfterTime and share key parser handle valid and invalid inputs', () => {
    assert.equal(normalizeYishuSellAfterTime('14:00'), '14:00');
    assert.equal(normalizeYishuSellAfterTime('9：5'), '09:05');
    assert.equal(normalizeYishuSellAfterTime('29:99'), '23:59');
    assert.equal(normalizeYishuSellAfterTime(''), '');
    assert.equal(normalizeYishuSellAfterTime('invalid'), '');

    const uuid = '0d0e525c-1f3e-4133-89d6-da336d845e29';
    assert.equal(shareKeyModule.normalizeShareKey(`https://example.com?share_key=${uuid.toUpperCase()}&foo=1`), uuid);
    assert.equal(shareKeyModule.normalizeShareKey('52ab5e16994b4110b4c7ff79367fce03'), '52ab5e16-994b-4110-b4c7-ff79367fce03');
    assert.equal(shareKeyModule.normalizeShareKey('not-a-key'), '');
});

test('adoption proto roundtrips yishuhuanfu state, shop ref, catalog exchanged, and replies', async () => {
    const types = await loadAdoptionProto();

    const sellReqBytes = types.YshfSellRequest.encode(types.YshfSellRequest.create({
        activity_id: YSHF_ACTIVITY_ID,
        cmd: 93,
        params: {
            shop_gid: '1006086548',
            count: '100',
            shop: {
                activity_id: YSHF_ACTIVITY_ID,
                gid: '1006086548',
                share_key: '0d0e525c-1f3e-4133-89d6-da336d845e29',
            },
        },
    })).finish();
    const sellReq = types.YshfSellRequest.decode(sellReqBytes);
    assert.equal(String(sellReq.params.shop.share_key), '0d0e525c-1f3e-4133-89d6-da336d845e29');

    const groupBytes = types.GetGroupReply.encode(types.GetGroupReply.create({
        group: {
            children: [{
                activity: {
                    activity_id: YSHF_ACTIVITY_ID,
                    name: '以薯换福',
                    begin_time: YSHF_START_TIME_SEC,
                    end_time: YSHF_END_TIME_SEC,
                },
                yishuhuanfu: {
                    claims: { seed_claimed: true, share_claimed: false },
                    luck_coin: 69120,
                    base_price: 111,
                    bonus_price: 33,
                    capacity: 10000,
                    pending_commission: 86,
                },
            }],
        },
    })).finish();
    const decodedGroup = types.GetGroupReply.decode(groupBytes);
    const yshf = decodedGroup.group.children[0].yishuhuanfu;
    assert.equal(yshf.claims.seed_claimed, true);
    assert.equal(String(yshf.base_price), '111');
    assert.equal(String(yshf.bonus_price), '33');
    assert.equal(String(yshf.pending_commission), '86');

    const catalogBytes = types.ActivityOperateReply.encode(types.ActivityOperateReply.create({
        activity_id: YSHF_ACTIVITY_ID,
        operate_type: 97,
        yshf_catalog: {
            goods: [{ index: 2, price: 60000, status: 2, limit: 28, exchanged: 13 }],
        },
    })).finish();
    const decodedCatalog = types.ActivityOperateReply.decode(catalogBytes);
    assert.equal(String(decodedCatalog.yshf_catalog.goods[0].exchanged), '13');
});

test('yishuhuanfu service enforces 11-28 share_key guard, expired 1034184 cleanup, exchange limit, and share report', async () => {
    const types = await loadAdoptionProto();
    const shareKeys = createMemoryShareKeyStore();
    const sent = [];
    let failQuoteWith1034184 = false;

    const encodeGroup = (overrides = {}) => Buffer.from(types.GetGroupReply.encode(types.GetGroupReply.create({
        group: {
            children: [{
                activity: {
                    activity_id: YSHF_ACTIVITY_ID,
                    name: '以薯换福',
                    begin_time: YSHF_START_TIME_SEC,
                    end_time: YSHF_END_TIME_SEC,
                },
                yishuhuanfu: {
                    claims: { seed_claimed: true, share_claimed: false, ...(overrides.claims || {}) },
                    luck_coin: overrides.luck_coin ?? 150000,
                    base_price: 111,
                    bonus_price: 33,
                    capacity: 10000,
                    pending_commission: overrides.pending_commission ?? 86,
                },
            }],
        },
    })).finish());

    const service = createYishuHuanfuActivityService({
        types,
        getServerTimeSec: () => YSHF_START_TIME_SEC + 3600,
        getUserState: () => ({ gid: '10001' }),
        getBag: async () => ({
            items: [
                { id: 20307, count: 28 },
                { id: 1032, count: 500 },
                { id: 1033, count: 150000 },
            ],
        }),
        shareKeyStore: shareKeys,
        sendMsgAsync: async (serviceName, methodName, body) => {
            sent.push({ serviceName, methodName, body });
            if (serviceName === 'gamepb.activitypb.ActivityService' && methodName === 'GetGroup') {
                return { body: encodeGroup() };
            }
            if (serviceName === 'gamepb.sharepb.ShareService' && methodName === 'CheckCanShare') {
                return { body: Buffer.from(types.CheckCanShareReply.encode({ can_share: true }).finish()) };
            }
            if (serviceName === 'gamepb.sharepb.ShareService' && methodName === 'ReportShare') {
                const req = types.ReportShareRequest.decode(body);
                assert.equal(req.field_1, 28);
                assert.equal(req.field_4, 2017);
                return { body: Buffer.from(types.ReportShareReply.encode({}).finish()) };
            }
            if (serviceName === 'gamepb.activitypb.ActivityService' && methodName === 'Operate') {
                const probe = types.YshfClaimSeedRequest.decode(body);
                const cmd = Number(probe.cmd);
                if (cmd === 98) {
                    return {
                        body: Buffer.from(types.ActivityOperateReply.encode({
                            activity_id: YSHF_ACTIVITY_ID,
                            operate_type: 98,
                            yshf_share: {
                                grant: { item_id: 20307, count: 4 },
                                price: 144,
                                shop: {
                                    gid: 10001,
                                    shop_ref: {
                                        activity_id: YSHF_ACTIVITY_ID,
                                        gid: 10001,
                                        share_key: '11111111-2222-3333-4444-555555555555',
                                    },
                                },
                            },
                        }).finish()),
                    };
                }
                if (cmd === 92) {
                    if (failQuoteWith1034184) {
                        const err = new Error('gateway error code=1034184 分享链接已失效');
                        err.code = 1034184;
                        throw err;
                    }
                    const req = types.YshfShopQueryRequest.decode(body);
                    return {
                        body: Buffer.from(types.ActivityOperateReply.encode({
                            activity_id: YSHF_ACTIVITY_ID,
                            operate_type: 92,
                            yshf_shop: {
                                can_sell: true,
                                quote: {
                                    base_price: 100,
                                    bonus_price: 65,
                                    quota: 8000,
                                    shop: { gid: req.params.shop_gid, name: '好友铺子', level: 88 },
                                },
                            },
                        }).finish()),
                    };
                }
                if (cmd === 93) {
                    const req = types.YshfSellRequest.decode(body);
                    assert.equal(String(req.params.shop.share_key), '0d0e525c-1f3e-4133-89d6-da336d845e29');
                    const count = Number(req.params.count);
                    return {
                        body: Buffer.from(types.ActivityOperateReply.encode({
                            activity_id: YSHF_ACTIVITY_ID,
                            operate_type: 93,
                            yshf_sell: { count, price: 165, total: count * 165, quota: 8000, balance: 150000 + count * 165 },
                        }).finish()),
                    };
                }
                if (cmd === 97) {
                    return {
                        body: Buffer.from(types.ActivityOperateReply.encode({
                            activity_id: YSHF_ACTIVITY_ID,
                            operate_type: 97,
                            yshf_catalog: {
                                goods: [{ index: 2, price: 60000, status: 2, limit: 28, exchanged: 27 }],
                            },
                        }).finish()),
                    };
                }
                if (cmd === 96) {
                    return {
                        body: Buffer.from(types.ActivityOperateReply.encode({
                            activity_id: YSHF_ACTIVITY_ID,
                            operate_type: 96,
                            yshf_exchange: {
                                price: 60000,
                                grant: { item_id: 101627, count: 1 },
                                balance: 90000,
                                count: 1,
                                exchanged: 28,
                            },
                        }).finish()),
                    };
                }
            }
            throw new Error(`Unexpected RPC ${serviceName}.${methodName}`);
        },
    });

    // 1. 缺今日标识时直接拦截卖好友，不发 cmd 93
    await assert.rejects(
        () => service.sellYishuHuanfuSweetPotato('20002', '10', { withSnapshot: false }),
        err => err.code === 'YSHF_SHARE_KEY_MISSING',
    );

    // 2. 分享成功后自动写入本人标识，并拒绝手填覆盖已分享权威值
    const shared = await service.shareYishuHuanfuShop({ withSnapshot: false });
    assert.equal(shared.shareKeySaved, true);
    assert.equal(shared.shareReported, true);
    assert.equal(shareKeys.readYishuShareKey('10001')?.shareKey, '11111111-2222-3333-4444-555555555555');
    await assert.rejects(
        () => service.importYishuHuanfuShareKey('10001', '99999999-2222-3333-4444-555555555555'),
        err => err.code === 'YSHF_SHARE_KEY_LOCKED',
    );

    // 3. 手动导入好友标识后，可正常查价并携带 shop_ref 卖出
    await service.importYishuHuanfuShareKey('20002', 'share_key=0d0e525c-1f3e-4133-89d6-da336d845e29');
    const sold = await service.sellYishuHuanfuSweetPotato('20002', '100', { withSnapshot: false });
    assert.equal(sold.count, '100');
    assert.equal(sold.income, '16500');

    // 4. 遭遇 1034184 时自动清理失效标识并抛出可读错误
    failQuoteWith1034184 = true;
    await assert.rejects(
        () => service.queryYishuHuanfuShop('20002'),
        err => err.code === 'YSHF_SHARE_KEY_EXPIRED',
    );
    assert.equal(shareKeys.readYishuShareKey('20002'), null);
    failQuoteWith1034184 = false;

    // 5. 兑换按剩余次数 (limit - exchanged = 1) 拦截超限，合法数量可成交并回写 remaining=0
    await assert.rejects(
        () => service.exchangeYishuHuanfuGoods(2, 2),
        err => err.code === 'YSHF_EXCEED_LIMIT',
    );
    const exchanged = await service.exchangeYishuHuanfuGoods(2, 1);
    assert.equal(exchanged.remaining, '0');
    assert.equal(exchanged.itemIdMatched, true);
});

test('yishuhuanfu automation honors sell_after_time gate, greedy price order, and exact window boundaries', async () => {
    assert.equal(isWithinYishuActivityWindow(YSHF_START_TIME_SEC - 1), false);
    assert.equal(isWithinYishuActivityWindow(YSHF_START_TIME_SEC), true);
    assert.equal(isWithinYishuActivityWindow(YSHF_END_TIME_SEC), true);
    assert.equal(isWithinYishuActivityWindow(YSHF_END_TIME_SEC + 1), false);

    // 2026-11-26 10:00:00 +08:00 (早于 14:00 闸门)
    let serverSec = Math.floor(Date.parse('2026-11-26T10:00:00+08:00') / 1000);
    const calls = [];
    const auto = createYishuAutomation({
        getServerTimeSec: () => serverSec,
        log: () => {},
        getActivity: async () => ({
            active: true,
            daily: { seedClaimed: false, shared: true, shareKeySaved: true },
            shop: { priceKnown: true, price: '100', estimatedPrice: '150' },
            sweetPotato: { balance: '120', balanceKnown: true },
            luckCoin: { balance: '0', balanceKnown: true },
            commission: { pending: '50', claimable: true },
        }),
        claimSeed: async () => { calls.push('claimSeed'); return { count: '28' }; },
        shareShop: async () => { calls.push('share'); return { count: '4', shareKeySaved: true }; },
        claimCommission: async () => { calls.push('commission'); return { amount: '50', balance: '50' }; },
        scanFriends: async () => {
            calls.push('scan');
            return {
                shops: [
                    { gid: '30001', own: false, name: '高价好友', totalPrice: '190', quota: '80', canSell: true },
                    { gid: '30002', own: false, name: '次高好友', totalPrice: '170', quota: '100', canSell: true },
                    { gid: '10001', own: true, name: '我的铺子', totalPrice: '150', quota: '8000', canSell: true },
                ],
                candidateCount: 3,
                scanned: 3,
                pendingCount: 0,
            };
        },
        sell: async (gid, count) => {
            calls.push(`sell:${gid}:${count}`);
            return { count, price: gid === '30001' ? '190' : '170', income: String(Number(count) * (gid === '30001' ? 190 : 170)) };
        },
    });

    await auto.runYishuAutomation({
        yishu_claim_seed: true,
        yishu_auto_sell: true,
        yishu_claim_commission: true,
        yishu_sell_after_time: '14:00',
    });
    assert.deepEqual(calls, ['claimSeed', 'commission']);

    // 切到 14:05 +08:00：应放行卖薯并按高价贪心分两单卖完 120 (80 + 40)
    calls.length = 0;
    serverSec = Math.floor(Date.parse('2026-11-26T14:05:00+08:00') / 1000);
    await auto.runYishuAutomation({
        yishu_auto_sell: true,
        yishu_sell_after_time: '14:00',
        yishu_sell_fallback_own: false,
    });
    assert.deepEqual(calls, ['scan', 'sell:30001:80', 'sell:30002:40']);
});

test('store defaults yishuhuanfu switches off and disables them outside the inclusive window', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qq-farm-yishu-store-'));
    const prevDataDir = process.env.FARM_DATA_DIR;
    const storePath = require.resolve('../src/models/store');
    const pathsPath = require.resolve('../src/config/runtime-paths');
    delete require.cache[storePath];
    delete require.cache[pathsPath];
    process.env.FARM_DATA_DIR = tmpDir;

    try {
        const store = require('../src/models/store');
        const initial = store.getAutomation('acc-yishu');
        for (const key of ['yishu_claim_seed', 'yishu_share', 'yishu_auto_sell', 'yishu_claim_commission', 'yishu_sell_fallback_own']) {
            assert.equal(initial[key], false, `${key} 应默认关闭`);
        }
        assert.equal(initial.yishu_sell_after_time, '14:00');

        store.applyConfigSnapshot({
            automation: {
                yishu_claim_seed: true,
                yishu_auto_sell: true,
                yishu_scan_friend_limit: 999,
                yishu_scan_interval_minutes: 1,
                yishu_sell_min_count: 50,
                yishu_sell_after_time: '9:30',
            },
        }, { accountId: 'acc-yishu' });
        const normalized = store.getAutomation('acc-yishu');
        assert.equal(normalized.yishu_scan_friend_limit, 200);
        assert.equal(normalized.yishu_scan_interval_minutes, 5);
        assert.equal(normalized.yishu_sell_min_count, 50);
        assert.equal(normalized.yishu_sell_after_time, '09:30');

        const activeCheck = { yishu_claim_seed: true, yishu_auto_sell: true };
        store._test.disableHiddenActivityAutomation(activeCheck, YSHF_START_TIME_SEC);
        assert.equal(activeCheck.yishu_claim_seed, true);
        store._test.disableHiddenActivityAutomation(activeCheck, YSHF_END_TIME_SEC);
        assert.equal(activeCheck.yishu_claim_seed, true);

        const beforeWindow = { yishu_claim_seed: true, yishu_auto_sell: true };
        store._test.disableHiddenActivityAutomation(beforeWindow, YSHF_START_TIME_SEC - 1);
        assert.equal(beforeWindow.yishu_claim_seed, false);
        assert.equal(beforeWindow.yishu_auto_sell, false);

        const afterWindow = { yishu_claim_seed: true, yishu_share: true, yishu_auto_sell: true, yishu_claim_commission: true, yishu_sell_fallback_own: true };
        store._test.disableHiddenActivityAutomation(afterWindow, YSHF_END_TIME_SEC + 1);
        for (const value of Object.values(afterWindow)) {
            assert.equal(value, false);
        }

        // 模拟活动结束时历史开关处于开启状态：重载历史配置后 persistInactiveActivityAutomation 必须把关闭状态落盘
        const seededPath = path.join(tmpDir, 'store.json');
        const seeded = JSON.parse(fs.readFileSync(seededPath, 'utf8'));
        seeded.accountConfigs['acc-yishu'].automation.yishu_claim_seed = true;
        seeded.accountConfigs['acc-yishu'].automation.yishu_auto_sell = true;
        fs.writeFileSync(seededPath, JSON.stringify(seeded, null, 2), 'utf8');
        delete require.cache[storePath];
        const reloadedStore = require('../src/models/store');
        assert.equal(reloadedStore.getAutomation('acc-yishu').yishu_claim_seed, false);
        assert.equal(reloadedStore.getAutomation('acc-yishu').yishu_auto_sell, false);
        reloadedStore.persistInactiveActivityAutomation(YSHF_END_TIME_SEC + 1);
        const savedOnDisk = JSON.parse(fs.readFileSync(seededPath, 'utf8'));
        assert.equal(savedOnDisk.accountConfigs['acc-yishu'].automation.yishu_claim_seed, false);
        assert.equal(savedOnDisk.accountConfigs['acc-yishu'].automation.yishu_auto_sell, false);
    } finally {
        delete require.cache[storePath];
        delete require.cache[pathsPath];
        if (prevDataDir === undefined) delete process.env.FARM_DATA_DIR;
        else process.env.FARM_DATA_DIR = prevDataDir;
        fs.rmSync(tmpDir, { recursive: true, force: true });
    }
});

test('yishuhuanfu HTTP routes enforce multi-user account ownership isolation', async () => {
    const handlers = new Map();
    const app = {
        get: (routePath, fn) => handlers.set(`GET ${routePath}`, fn),
        post: (routePath, fn) => handlers.set(`POST ${routePath}`, fn),
    };
    const provider = {
        getCurrentYishuHuanfuActivity: async id => ({ groupId: YSHF_GROUP_ID, accountId: id }),
        importYishuHuanfuShareKey: async (id, gid, text) => ({ id, gid, text }),
    };

    registerAdminAdoptionRoutes({
        app,
        provider,
        getAccountIdFromRequest: req => req.headers['x-account-id'] || '',
        canAccessAccount: (req, id) => req.user?.allowed?.includes(id),
        sendProviderError: (res, err) => res.status(500).json({ ok: false, error: err.message }),
    });

    const invoke = async (key, req) => {
        const res = {
            statusCode: 200,
            body: null,
            status(code) { this.statusCode = code; return this; },
            json(payload) { this.body = payload; return this; },
        };
        await handlers.get(key)(req, res);
        return res;
    };

    const missing = await invoke('GET /api/activity-center/yishuhuanfu', { headers: {}, user: { allowed: ['a1'] } });
    assert.equal(missing.statusCode, 400);

    const forbidden = await invoke('POST /api/activity-center/yishuhuanfu/share-key', {
        headers: { 'x-account-id': 'a2' },
        body: { gid: '20002', text: '0d0e525c-1f3e-4133-89d6-da336d845e29' },
        user: { allowed: ['a1'] },
    });
    assert.equal(forbidden.statusCode, 403);

    const allowed = await invoke('GET /api/activity-center/yishuhuanfu', {
        headers: { 'x-account-id': 'a1' },
        user: { allowed: ['a1'] },
    });
    assert.equal(allowed.statusCode, 200);
    assert.equal(allowed.body.ok, true);
    assert.equal(allowed.body.data.groupId, YSHF_GROUP_ID);
});
