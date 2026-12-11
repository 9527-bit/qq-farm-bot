const {
    findAccountByRef,
    normalizeAccountRef,
    resolveAccountId: resolveAccountIdByList
} = require('../services/account-resolver');
const { getSchedulerRegistrySnapshot } = require('../services/scheduler');

/**
 * 创建数据提供器 —— 封装对 Worker 的 API 调用，供 Admin Server 使用
 */
function createDataProvider(deps) {
    const {
        workers,
        globalLogs,
        accountLogs,
        store,
        credentialStore,
        getAccounts,
        callWorkerApi,
        buildDefaultStatus,
        normalizeStatusForPanel,
        filterLogs,
        nextConfigRevision,
        broadcastConfigToWorkers,
        startWorker,
        stopWorker,
        restartWorker,
        getResourceStatus,
        scheduleAutoCodeRefresh,
        refreshAccountCode,
        refreshAccountCodeNow,
        onManualStart,
        onManualStop,
        onAccountDeleted,
        onWxCredentialBound,
        onWxReloginConfigChanged,
        getWxRecoveryStatus,
        prepareAccountForStart,
        wxCodeGateway,
        wxCodeGatewayConfig,
        listWxAccounts
    } = deps;

    // 防止手动启停/重启期间并发异步换码发生竞态（如已点击停止但旧启动请求随后完成）。
    const startIntents = new Map();

    function nextIntent(accountId) {
        const key = String(accountId || '').trim();
        const next = (startIntents.get(key) || 0) + 1;
        startIntents.set(key, next);
        return next;
    }

    function isCurrentIntent(accountId, intent) {
        return startIntents.get(String(accountId || '').trim()) === intent;
    }

    async function prepareForStart(account, targetId, freshCode, failMessage) {
        if (typeof prepareAccountForStart !== 'function') return account;
        const prepared = await prepareAccountForStart(targetId, { freshCode: freshCode === true });
        if (!prepared) throw new Error(failMessage);
        return prepared;
    }

    /** 获取账号列表 */
    function getAllAccountList() {
        const data = getAccounts();
        return Array.isArray(data.accounts) ? data.accounts : [];
    }

    /** 解析账号引用（account-ref / accountId） */
    function resolveAccountId(ref) {
        const normalized = normalizeAccountRef(ref);
        if (!normalized) return '';
        const id = resolveAccountIdByList(getAllAccountList(), normalized);
        return id || normalized;
    }

    /** 根据引用查找账号 */
    function findAccount(ref) {
        return findAccountByRef(getAllAccountList(), ref);
    }

    // 超时配置
    const FRIEND_TIMEOUT = { _timeoutMs: 180000 };       // 3分钟
    const SYNC_TIMEOUT = { _timeoutMs: 180000 };          // 3分钟
    const DOG_INFO_TIMEOUT = { _timeoutMs: 600000 };     // 10分钟

    // 浏览器整页刷新后，旧 HTTP 请求仍会在服务端继续执行。按账号合并并发的
    // 背包只读请求，避免刷新风暴把同一个 Bag RPC 重复塞进游戏连接队列。
    const pendingReadRequests = new Map();

    function callWorkerReadOnce(key, accountId, method, ...args) {
        const pending = pendingReadRequests.get(key);
        if (pending) return pending;

        const request = Promise.resolve()
            .then(() => callWorkerApi(accountId, method, ...args))
            .finally(() => {
                if (pendingReadRequests.get(key) === request) pendingReadRequests.delete(key);
            });
        pendingReadRequests.set(key, request);
        return request;
    }

    function getBag(ref) {
        const accountId = resolveAccountId(ref);
        return callWorkerReadOnce(`bag:${String(accountId || '')}`, accountId, 'getBag');
    }

    function getIllustratedList(ref, type, level) {
        const accountId = resolveAccountId(ref);
        const key = `illustrated:${String(accountId || '')}:${String(type)}:${String(level)}`;
        return callWorkerReadOnce(key, accountId, 'getIllustratedList', type, level);
    }

    return {
        /** 内部微信 Code 网关（管理员配置用）；未接入时返回 null。 */
        getWxCodeGatewayContext: () => (wxCodeGateway && wxCodeGatewayConfig
            ? {
                gateway: wxCodeGateway,
                configStore: wxCodeGatewayConfig,
                listWxAccounts: typeof listWxAccounts === 'function' ? listWxAccounts : () => [],
            }
            : null),

        /** 获取账号运行状态 */
        getStatus: (ref) => {
            const id = resolveAccountId(ref);
            if (!id) return buildDefaultStatus('');

            const worker = workers[id];
            if (!worker || !worker.status) return buildDefaultStatus(id);

            return {
                ...buildDefaultStatus(id),
                ...normalizeStatusForPanel(worker.status, id, worker.name),
                wsError: worker.wsError || null
            };
        },

        /** 获取日志 */
        getLogs: (ref, opts) => {
            const options = typeof opts === 'object' && opts ? opts : { limit: opts };
            const limit = Math.max(100, Number(options.limit) || 200);

            const normalized = normalizeAccountRef(ref);
            const id = resolveAccountId(ref);

            if (!normalized || normalized === 'all') {
                return filterLogs(globalLogs, options).slice(-limit);
            }

            if (!id) return [];

            const accountIdStr = String(id || '');
            return filterLogs(
                globalLogs.filter(e => String(e.accountId || '') === accountIdStr),
                options
            ).slice(-limit);
        },

        /** 获取账号操作日志 */
        getAccountLogs: (limit) => accountLogs.slice(-limit).reverse(),

        /** 清空日志 */
        clearLogs: (ref) => {
            const normalized = normalizeAccountRef(ref);
            const id = resolveAccountId(ref);

            if (!normalized || normalized === 'all') {
                const clearedRuntimeLogs = globalLogs.length;
                const clearedAccountLogs = accountLogs.length;
                globalLogs.length = 0;
                accountLogs.length = 0;
                return {
                    cleared: 'all',
                    clearedRuntimeLogs,
                    clearedAccountLogs
                };
            }

            const result = {
                cleared: 0,
                clearedRuntimeLogs: 0,
                clearedAccountLogs: 0
            };
            if (!id) return result;

            const idStr = String(id || '');
            const runtimeLogsBefore = globalLogs.length;
            for (let i = globalLogs.length - 1; i >= 0; i--) {
                if (String(globalLogs[i].accountId || '') === idStr) {
                    globalLogs.splice(i, 1);
                }
            }
            const accountLogsBefore = accountLogs.length;
            for (let i = accountLogs.length - 1; i >= 0; i--) {
                if (String(accountLogs[i].accountId || accountLogs[i].id || '') === idStr) {
                    accountLogs.splice(i, 1);
                }
            }

            result.clearedRuntimeLogs = runtimeLogsBefore - globalLogs.length;
            result.clearedAccountLogs = accountLogsBefore - accountLogs.length;
            result.cleared = result.clearedRuntimeLogs + result.clearedAccountLogs;
            return { ...result, accountId: id };
        },

        // Queries are coalesced per account/view; mutations remain explicit.
        getRanchState: (ref, view, shopId, hostGid) => {
            const id = resolveAccountId(ref);
            return callWorkerReadOnce(`ranch:${id}:${view}:${shopId}:${hostGid}`, id, 'getRanchState', view, shopId, hostGid, { _timeoutMs: 60000 });
        },
        prepareRanchAction: (ref, action, input) => callWorkerApi(resolveAccountId(ref), 'prepareRanchAction', action, input, { _timeoutMs: 60000 }),
        operateRanch: (ref, action, input) => callWorkerApi(resolveAccountId(ref), 'operateRanch', action, input, { _timeoutMs: 60000 }),
        getMugeActivity: ref => {
            const id = resolveAccountId(ref);
            return callWorkerReadOnce(`muge:${id}`, id, 'getMugeActivity', { _timeoutMs: 45000 });
        },
        operateMugeActivity: (ref, action, input) => callWorkerApi(resolveAccountId(ref), 'operateMugeActivity', action, input, { _timeoutMs: 60000 }),
        getCurrentYishuHuanfuActivity: (ref, options) => {
            const id = resolveAccountId(ref);
            return callWorkerReadOnce(`yishuhuanfu:${id}`, id, 'getCurrentYishuHuanfuActivity', options, { _timeoutMs: 45000 });
        },
        queryYishuHuanfuCatalog: ref => {
            const id = resolveAccountId(ref);
            return callWorkerReadOnce(`yishuhuanfu:catalog:${id}`, id, 'queryYishuHuanfuCatalog', { _timeoutMs: 45000 });
        },
        queryYishuHuanfuRecords: ref => {
            const id = resolveAccountId(ref);
            return callWorkerReadOnce(`yishuhuanfu:records:${id}`, id, 'queryYishuHuanfuRecords', { _timeoutMs: 45000 });
        },
        queryYishuHuanfuShop: (ref, friendGid) => callWorkerApi(resolveAccountId(ref), 'queryYishuHuanfuShop', friendGid, { _timeoutMs: 45000 }),
        scanYishuHuanfuFriendShops: (ref, options) => callWorkerApi(resolveAccountId(ref), 'scanYishuHuanfuFriendShops', options, { _timeoutMs: 90000 }),
        claimYishuHuanfuSeeds: ref => callWorkerApi(resolveAccountId(ref), 'claimYishuHuanfuSeeds', { _timeoutMs: 45000 }),
        sellYishuHuanfuSweetPotato: (ref, friendGid, count) => callWorkerApi(resolveAccountId(ref), 'sellYishuHuanfuSweetPotato', friendGid, count, { _timeoutMs: 60000 }),
        refreshYishuHuanfuQuote: ref => callWorkerApi(resolveAccountId(ref), 'refreshYishuHuanfuQuote', { _timeoutMs: 45000 }),
        claimYishuHuanfuCommission: ref => callWorkerApi(resolveAccountId(ref), 'claimYishuHuanfuCommission', { _timeoutMs: 45000 }),
        exchangeYishuHuanfuGoods: (ref, index, count) => callWorkerApi(resolveAccountId(ref), 'exchangeYishuHuanfuGoods', index, count, { _timeoutMs: 60000 }),
        shareYishuHuanfuShop: ref => callWorkerApi(resolveAccountId(ref), 'shareYishuHuanfuShop', { _timeoutMs: 45000 }),
        importYishuHuanfuShareKey: (ref, gid, text) => callWorkerApi(resolveAccountId(ref), 'importYishuHuanfuShareKey', gid, text, { _timeoutMs: 30000 }),
        forgetYishuHuanfuShareKey: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'forgetYishuHuanfuShareKey', gid, { _timeoutMs: 30000 }),
        // ========== Farm API ==========
        getLands: (ref) => callWorkerApi(resolveAccountId(ref), 'getLands'),
        getDiamondBalance: (ref) => callWorkerApi(resolveAccountId(ref), 'getDiamondBalance'),
        getSeeds: (ref) => callWorkerApi(resolveAccountId(ref), 'getSeeds'),
        getBag,
        getBagSeeds: (ref) => callWorkerApi(resolveAccountId(ref), 'getBagSeeds'),
        getDogSkillGiftStatus: (ref) => callWorkerApi(resolveAccountId(ref), 'getDogSkillGiftStatus'),
        claimDogSkillGifts: (ref) => callWorkerApi(resolveAccountId(ref), 'claimDogSkillGifts'),
        getPetOverview: (ref) => callWorkerApi(resolveAccountId(ref), 'getPetOverview'),
        activateDog: (ref, dogId) => callWorkerApi(resolveAccountId(ref), 'activateDog', dogId),
        deployDog: (ref, dogId) => callWorkerApi(resolveAccountId(ref), 'deployDog', dogId),
        withdrawDog: (ref) => callWorkerApi(resolveAccountId(ref), 'withdrawDog'),
        feedDog: (ref, foodId, count) => callWorkerApi(resolveAccountId(ref), 'feedDog', foodId, count),
        getProtectLogs: (ref) => callWorkerApi(resolveAccountId(ref), 'getProtectLogs'),
        doFarmOp: (ref, op) => callWorkerApi(resolveAccountId(ref), 'doFarmOp', op),
        buyFertilizer: (ref, type, count) => callWorkerApi(resolveAccountId(ref), 'buyFertilizer', type, count),
        checkAndBuyFertilizer: (ref, opts) => callWorkerApi(resolveAccountId(ref), 'checkAndBuyFertilizer', opts),
        fertilizeLand: (ref, landId) => callWorkerApi(resolveAccountId(ref), 'fertilizeLand', landId),
        removePlant: (ref, landId) => callWorkerApi(resolveAccountId(ref), 'removePlant', landId),
        removeAllPlants: (ref) => callWorkerApi(resolveAccountId(ref), 'removeAllPlants'),
        getShopInfo: (ref, shopId) => callWorkerApi(resolveAccountId(ref), 'getShopInfo', shopId),
        buyGoods: (ref, shopId, goodsId, count) => callWorkerApi(resolveAccountId(ref), 'buyGoods', shopId, goodsId, count),
        doAnalytics: (ref, days) => callWorkerApi(resolveAccountId(ref), 'getAnalytics', days),

        // ========== Friend API ==========
        getFriends: (ref, force = false) => callWorkerApi(resolveAccountId(ref), 'getFriends', force,
            force ? FRIEND_TIMEOUT : undefined),
        clearFriendsCache: (ref) => callWorkerApi(resolveAccountId(ref), 'clearFriendsCache'),
        getInteractRecords: (ref) => callWorkerApi(resolveAccountId(ref), 'getInteractRecords'),
        getFriendLands: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getFriendLands', gid),
        doFriendOp: (ref, gid, op) => callWorkerApi(resolveAccountId(ref), 'doFriendOp', gid, op),
        getFriendDogInfo: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getFriendDogInfo', gid),
        batchGetFriendDogInfo: (ref, gids) => callWorkerApi(resolveAccountId(ref), 'batchGetFriendDogInfo', gids),
        syncFriendsFromGids: (ref, gids) => callWorkerApi(resolveAccountId(ref), 'syncFriendsFromGids', gids, SYNC_TIMEOUT),
        fetchFriendsDogInfo: (ref) => callWorkerApi(resolveAccountId(ref), 'fetchFriendsDogInfo', DOG_INFO_TIMEOUT),
        delFriend: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'delFriend', gid),

        // ========== 仓库 ==========
        useItem: (ref, itemId, count, uid) => callWorkerApi(resolveAccountId(ref), 'useItem', itemId, count, uid),
        sellItems: (ref, items) => callWorkerApi(resolveAccountId(ref), 'sellItems', items),

        // ========== 每日礼包 ==========
        getDailyGifts: (ref) => callWorkerApi(resolveAccountId(ref), 'getDailyGiftOverview'),

        // ========== 口令兑换 ==========
        redeemGiftCode: (ref, code) => callWorkerApi(resolveAccountId(ref), 'redeemGiftCode', code),

        // ========== Mall ==========
        getMallGoods: (ref) => callWorkerApi(resolveAccountId(ref), 'getMallGoods'),
        buyMallGoods: (ref, goodsId, count) => callWorkerApi(resolveAccountId(ref), 'buyMallGoods', goodsId, count),
        getMysteryShop: (ref) => callWorkerApi(resolveAccountId(ref), 'getMysteryShop'),
        buyMysteryShopGoods: (ref, npcId) => callWorkerApi(resolveAccountId(ref), 'buyMysteryShopGoods', npcId),
        abandonMysteryShop: (ref) => callWorkerApi(resolveAccountId(ref), 'abandonMysteryShop'),
        getRareShop: (ref) => callWorkerApi(resolveAccountId(ref), 'getRareShop'),
        refreshRareShop: (ref) => callWorkerApi(resolveAccountId(ref), 'refreshRareShop'),
        purchaseRareShop: (ref, index, count, expected) => callWorkerApi(resolveAccountId(ref), 'purchaseRareShop', index, count, expected),

        // ========== Close Friend & Farm Interaction Placement ==========
        getCloseFriendOverview: (ref, force = false) => callWorkerApi(resolveAccountId(ref), 'getCloseFriendOverview', Boolean(force)),
        applyCloseFriend: (ref, gid, relationType) => callWorkerApi(resolveAccountId(ref), 'applyCloseFriend', gid, relationType),
        acceptCloseFriend: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'acceptCloseFriend', gid),
        rejectCloseFriend: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'rejectCloseFriend', gid),
        dissolveCloseFriend: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'dissolveCloseFriend', gid),
        setCloseFriendRemark: (ref, gid, remark) => callWorkerApi(resolveAccountId(ref), 'setCloseFriendRemark', gid, remark),
        claimCloseFriendReward: (ref, gid, eventType) => callWorkerApi(resolveAccountId(ref), 'claimCloseFriendReward', gid, eventType),
        markCloseFriendInteractionsViewed: (ref, page) => callWorkerApi(resolveAccountId(ref), 'markCloseFriendInteractionsViewed', page),
        markCloseFriendApplicationsViewed: (ref, gids) => callWorkerApi(resolveAccountId(ref), 'markCloseFriendApplicationsViewed', gids),
        getSelfInteractionItems: (ref) => callWorkerApi(resolveAccountId(ref), 'getSelfInteractionItems'),
        useSelfFarmPlacementItem: (ref, itemId, options) => callWorkerApi(resolveAccountId(ref), 'useSelfFarmPlacementItem', itemId, options || {}),
        cleanOwnFarmPlacementItems: (ref, itemId = 0) => callWorkerApi(resolveAccountId(ref), 'cleanOwnFarmPlacementItems', itemId),
        getFriendInteractionItems: (ref) => callWorkerApi(resolveAccountId(ref), 'getFriendInteractionItems'),
        useFriendFarmInteractionItem: (ref, friendGid, itemId) => callWorkerApi(resolveAccountId(ref), 'useFriendFarmInteractionItem', friendGid, itemId),

        // ========== Activity ==========
        getActivityShop: (ref) => callWorkerApi(resolveAccountId(ref), 'getActivityShop'),
        getActivityDiscoveryList: (ref) => callWorkerApi(resolveAccountId(ref), 'getActivityDiscoveryList'),
        getActivityDiscoverySnapshot: (ref) => callWorkerApi(resolveAccountId(ref), 'getActivityDiscoverySnapshot'),
        getActivityGroupSnapshot: (ref, activityId, uid = '') => callWorkerApi(resolveAccountId(ref), 'getActivityGroupSnapshot', activityId, uid),
        buyActivityShopItem: (ref, itemId, count) => callWorkerApi(resolveAccountId(ref), 'buyActivityShopItem', itemId, count),
        refreshActivityShop: (ref) => callWorkerApi(resolveAccountId(ref), 'refreshActivityShop'),
        getHeluActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getHeluActivity'),
        getStarActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getStarActivity'),
        claimStarRecordRewards: (ref) => callWorkerApi(resolveAccountId(ref), 'claimStarRecordRewards'),
        exchangeStarShopItem: (ref, slotId, count) => callWorkerApi(resolveAccountId(ref), 'exchangeStarShopItem', slotId, count),
        getQixiActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getQixiActivity'),
        buildQixiBridge: (ref) => callWorkerApi(resolveAccountId(ref), 'buildQixiBridge'),
        sendQixiSachet: (ref, friendGid, count) => callWorkerApi(resolveAccountId(ref), 'sendQixiSachet', friendGid, count),
        useQixiDew: (ref, options) => callWorkerApi(resolveAccountId(ref), 'useQixiDew', options),
        getRainPoemActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getRainPoemActivity'),
        buyRainPoemCollectionBottle: (ref) => callWorkerApi(resolveAccountId(ref), 'buyRainPoemCollectionBottle'),
        collectRainPoemWeather: (ref) => callWorkerApi(resolveAccountId(ref), 'collectRainPoemWeather'),
        useRainPoemSummonBottle: (ref) => callWorkerApi(resolveAccountId(ref), 'useRainPoemSummonBottle'),
        unlockRainPoemResearch: (ref) => callWorkerApi(resolveAccountId(ref), 'unlockRainPoemResearch'),
        getCharityFlowerActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getCharityFlowerActivity'),
        getWishSignActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getWishSignActivity'),
        operateWishSign: (ref, action, chooseId) => callWorkerApi(resolveAccountId(ref), 'operateWishSign', action, chooseId),
        getShareRewardActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getShareRewardActivity'),
        operateShareReward: (ref, action) => callWorkerApi(resolveAccountId(ref), 'operateShareReward', action),
        getMilkTea: ref => callWorkerApi(resolveAccountId(ref), 'getMilkTea'),
        operateMilkTea: (ref, action, params) => callWorkerApi(resolveAccountId(ref), 'operateMilkTea', action, params || {}),
        milkTeaRecords: (ref, kind, params) => callWorkerApi(resolveAccountId(ref), 'milkTeaRecords', kind, params || {}),
        getPetDiaryActivity: (ref) => callWorkerApi(resolveAccountId(ref), 'getPetDiaryActivity'),
        getPetDiary: (ref) => callWorkerApi(resolveAccountId(ref), 'getPetDiary'),
        operatePetDiary: (ref, action, params) => callWorkerApi(resolveAccountId(ref), 'operatePetDiary', action, params || {}),
        getPetDiaryRecords: (ref, kind) => callWorkerApi(resolveAccountId(ref), 'getPetDiaryRecords', kind),
        getPetDiaryFriend: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getPetDiaryFriend', gid),
        exchangeHeluShopItem: (ref, slotId, count) => callWorkerApi(resolveAccountId(ref), 'exchangeHeluShopItem', slotId, count),
        drawHeluGiftLotus: (ref, options) => callWorkerApi(resolveAccountId(ref), 'drawHeluGiftLotus', options || {}),
        claimSeasonPassportRewards: (ref) => callWorkerApi(resolveAccountId(ref), 'claimSeasonPassportRewards'),
        getSolarTermsInfo: (ref) => callWorkerApi(resolveAccountId(ref), 'getSolarTermsInfo'),
        claimSolarTermsReward: (ref, termId) => callWorkerApi(resolveAccountId(ref), 'claimSolarTermsReward', termId),
        answerSolarTermQuiz: (ref, termId, optionIndex, expectedQuestion) => callWorkerApi(resolveAccountId(ref), 'answerSolarTermQuiz', termId, optionIndex, expectedQuestion),
        claimQingmeiSeeds: (ref) => callWorkerApi(resolveAccountId(ref), 'claimQingmeiSeeds'),
        brewAndSellQingmeiWine: (ref, options) => callWorkerApi(resolveAccountId(ref), 'brewAndSellQingmeiWine', options || {}),

        // ========== Illustrated ==========
        getIllustratedList,
        claimIllustratedRewards: (ref, type) => callWorkerApi(resolveAccountId(ref), 'claimIllustratedRewards', type),

        // ========== Career ==========
        getCareerInfo: (ref, gid) => callWorkerApi(resolveAccountId(ref), 'getCareerInfo', gid),

        // ========== 配置 ==========
        setAutomation: async (ref, key, value) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            store.setAutomation(key, value, id);
            const rev = nextConfigRevision();
            broadcastConfigToWorkers(id);
            return { automation: store.getAutomation(id), configRevision: rev };
        },

        saveSettings: async (ref, settings) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            const s = settings && typeof settings === 'object' ? settings : {};
            const patch = {
                plantingStrategy: s.plantingStrategy !== undefined ? s.plantingStrategy : s.strategy,
                prioritize2x2Crops: s.prioritize2x2Crops,
                prioritizeGrowthTasks: s.prioritizeGrowthTasks,
                intervals: s.intervals,
                friendQuietHours: s.friendQuietHours,
                autoCodeRefresh: s.autoCodeRefresh,
                wxKickoutRelogin: s.wxKickoutRelogin,
                fertilizerBuyOrganicCount: s.fertilizerBuyOrganicCount,
                fertilizerBuyOrganicThresholdHours: s.fertilizerBuyOrganicThresholdHours,
                fertilizerBuyNormalCount: s.fertilizerBuyNormalCount,
                fertilizerBuyNormalThresholdHours: s.fertilizerBuyNormalThresholdHours,
                fertilizerBuyCheckIntervalMinutes: s.fertilizerBuyCheckIntervalMinutes,
                goldenBugKeepCount: s.goldenBugKeepCount,
                goldenBugRoundLimit: s.goldenBugRoundLimit,
                autoAcceptFriendMinLevel: s.autoAcceptFriendMinLevel,
                bagSeedPriority: s.bagSeedPriority,
                bagSeedKnownIds: s.bagSeedKnownIds,
                bagSeedFallbackStrategy: s.bagSeedFallbackStrategy,
                stealBlacklist: s.stealBlacklist,
                stealMatureDelayMinutes: s.stealMatureDelayMinutes,
            };
            store.applyConfigSnapshot(patch, { accountId: id });
            const rev = nextConfigRevision();
            broadcastConfigToWorkers(id);
            if (s.autoCodeRefresh || s.wxKickoutRelogin) {
                if (typeof onWxReloginConfigChanged === 'function') onWxReloginConfigChanged(id);
                else if (typeof scheduleAutoCodeRefresh === 'function') scheduleAutoCodeRefresh(id);
            }
            return {
                strategy: store.getPlantingStrategy(id),
                prioritize2x2Crops: store.getPrioritize2x2Crops(id),
                prioritizeGrowthTasks: store.getPrioritizeGrowthTasks(id),
                intervals: store.getIntervals(id),
                friendQuietHours: store.getFriendQuietHours(id),
                autoCodeRefresh: store.getAutoCodeRefresh(id),
                wxKickoutRelogin: typeof store.getWxKickoutRelogin === 'function' ? store.getWxKickoutRelogin(id) : null,
                fertilizerBuyOrganicCount: store.getFertilizerBuyOrganicCount(id),
                fertilizerBuyOrganicThresholdHours: store.getFertilizerBuyOrganicThresholdHours(id),
                fertilizerBuyNormalCount: store.getFertilizerBuyNormalCount(id),
                fertilizerBuyNormalThresholdHours: store.getFertilizerBuyNormalThresholdHours(id),
                fertilizerBuyCheckIntervalMinutes: store.getFertilizerBuyCheckIntervalMinutes(id),
                goldenBugKeepCount: store.getConfigSnapshot(id).goldenBugKeepCount,
                goldenBugRoundLimit: store.getConfigSnapshot(id).goldenBugRoundLimit,
                autoAcceptFriendMinLevel: store.getAutoAcceptFriendMinLevel(id),
                bagSeedPriority: store.getBagSeedPriority(id),
                bagSeedFallbackStrategy: store.getBagSeedFallbackStrategy(id),
                stealBlacklist: typeof store.getStealBlacklist === 'function' ? store.getStealBlacklist(id) : [],
                stealMatureDelayMinutes: typeof store.getStealMatureDelayMinutes === 'function' ? store.getStealMatureDelayMinutes(id) : 0,
                configRevision: rev
            };
        },

        syncAccountConfig: (ref) => {
            const id = resolveAccountId(ref);
            if (!id) return false;
            nextConfigRevision();
            broadcastConfigToWorkers(id);
            return true;
        },

        saveAutoCodeRefresh: async (ref, config) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            const data = store.setAutoCodeRefresh(id, config || {});
            if (typeof onWxReloginConfigChanged === 'function') onWxReloginConfigChanged(id);
            else if (typeof scheduleAutoCodeRefresh === 'function') scheduleAutoCodeRefresh(id);
            return {
                autoCodeRefresh: data,
                wxKickoutRelogin: typeof store.getWxKickoutRelogin === 'function' ? store.getWxKickoutRelogin(id) : null,
                status: typeof getWxRecoveryStatus === 'function' ? getWxRecoveryStatus(id) : null,
            };
        },

        saveWxKickoutRelogin: async (ref, config) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            if (typeof store.setWxKickoutRelogin !== 'function') {
                throw new Error('微信被踢自动连回配置不可用');
            }
            const wxKickoutRelogin = store.setWxKickoutRelogin(id, config || {});
            if (typeof onWxReloginConfigChanged === 'function') onWxReloginConfigChanged(id);
            const status = typeof getWxRecoveryStatus === 'function' ? getWxRecoveryStatus(id) : null;
            return { wxKickoutRelogin, status };
        },

        getWxRecoveryStatus: (ref) => {
            const id = resolveAccountId(ref);
            if (!id || typeof getWxRecoveryStatus !== 'function') return null;
            return getWxRecoveryStatus(id);
        },

        onWxCredentialBound: (accountId) => {
            if (typeof onWxCredentialBound === 'function') return onWxCredentialBound(accountId);
            return null;
        },

        onWxAccountDeleted: (accountId) => {
            if (typeof onAccountDeleted === 'function') onAccountDeleted(accountId);
        },

        refreshAccountCode: async (ref) => {
            const id = resolveAccountId(ref);
            if (!id) throw new Error('Missing x-account-id');
            if (typeof refreshAccountCodeNow === 'function') {
                return refreshAccountCodeNow(id, 'manual');
            }
            if (typeof refreshAccountCode !== 'function') throw new Error('自动刷新服务不可用');
            const ok = await refreshAccountCode(id, 'manual');
            return { ok };
        },

        setUITheme: async (theme) => {
            const result = store.setUITheme(theme);
            return { ui: result.ui || store.getUI() };
        },

        broadcastConfig: (accountId) => {
            broadcastConfigToWorkers(accountId);
        },

        setRuntimeAccountName: (ref, name) => {
            const id = resolveAccountId(ref);
            if (!id) return;
            const worker = workers[id];
            if (worker) {
                worker.name = String(name || worker.name || id);
            }
        },

        // ========== 账号管理 ==========
        getAccounts: () => {
            const data = getAccounts();
            data.accounts.forEach(acc => {
                const worker = workers[acc.id];
                const credStatus = credentialStore && typeof credentialStore.describe === 'function'
                    ? credentialStore.describe(acc.id)
                    : null;
                acc.running = !!worker;
                acc.hasWxCredential = !!(credStatus ? (credStatus.bound && credStatus.credentialReady && !credStatus.blocked) : acc.loginBuffer);
                acc.wxCredentialBlocked = !!(credStatus && credStatus.blocked);
                delete acc.loginBuffer;
                delete acc.refreshtoken;
                delete acc.accesstoken;
                if (worker && worker.status && worker.status.status && worker.status.status.name) {
                    acc.nick = worker.status.status.name;
                }
            });
            return data;
        },

        startAccount: async (ref, startOptions = {}) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account) return false;
            const targetId = id || String(account.id || '');
            const intent = nextIntent(targetId);
            // 先完成启动前换码再写 autoStart 或取消自动连回：换码失败绝不重放旧 Code。
            const prepared = await prepareForStart(
                account,
                targetId,
                startOptions && startOptions.freshCode === true,
                '微信账号启动前自动换 Code 失败，请检查网络或重新扫码一次',
            );
            if (!isCurrentIntent(targetId, intent) || workers[targetId]) return true;
            if (typeof onManualStart === 'function') onManualStart(targetId);
            const started = startWorker(prepared);
            if (started !== false && typeof store.addOrUpdateAccount === 'function') {
                store.addOrUpdateAccount({ id: targetId, autoStart: true });
            }
            return true;
        },

        stopAccount: (ref) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account) return false;
            const targetId = id || String(account.id || '');
            nextIntent(targetId);
            if (typeof store.addOrUpdateAccount === 'function') {
                store.addOrUpdateAccount({ id: targetId, autoStart: false });
            }
            if (typeof onManualStop === 'function') onManualStop(targetId);
            if (targetId) stopWorker(targetId);
            return true;
        },

        restartAccount: async (ref, restartOptions = {}) => {
            const id = resolveAccountId(ref);
            const account = findAccount(id || ref);
            if (!account) return false;
            const targetId = id || String(account.id || '');
            const intent = nextIntent(targetId);
            const prepared = await prepareForStart(
                account,
                targetId,
                restartOptions && restartOptions.freshCode === true,
                '微信账号重启前自动换 Code 失败，请检查网络或重新扫码一次',
            );
            if (!isCurrentIntent(targetId, intent)) return true;
            if (typeof onManualStart === 'function') onManualStart(targetId);
            restartWorker(prepared);
            if (typeof store.addOrUpdateAccount === 'function') {
                store.addOrUpdateAccount({ id: targetId, autoStart: true });
            }
            return true;
        },

        isAccountRunning: (ref) => {
            const id = resolveAccountId(ref);
            return !!(id && workers[id]);
        },

        getRunningAccountCount: () => Object.keys(workers).length,

        // ========== 调度器状态 ==========
        getSchedulerStatus: async (ref) => {
            const id = resolveAccountId(ref);
            const runtimeSchedulers = getSchedulerRegistrySnapshot();
            let workerSchedulers = null;
            let workerError = '';

            if (!id) {
                return { accountId: '', runtime: runtimeSchedulers, resources: getResourceStatus?.() || null, worker: workerSchedulers, workerError: '' };
            }

            if (!workers[id]) {
                return { accountId: id, runtime: runtimeSchedulers, resources: getResourceStatus?.() || null, worker: workerSchedulers, workerError: '账号未运行' };
            }

            try {
                workerSchedulers = await callWorkerApi(id, 'getSchedulers');
            } catch (err) {
                workerError = err && err.message ? err.message : String(err || 'unknown');
            }

            return { accountId: id, runtime: runtimeSchedulers, resources: getResourceStatus?.() || null, worker: workerSchedulers, workerError };
        }
    };
}

module.exports = { createDataProvider };
