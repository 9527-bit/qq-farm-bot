const Long = require('long');
const { getItemById, getItemImageById } = require('../config/gameConfig');
const adoptionProto = require('../utils/adoption-proto');
const { sendMsgAsync, getUserState } = require('../utils/network');
const { getServerTimeSec, logWarn } = require('../utils/utils');
const { getBag, getBagItems } = require('./warehouse');

const MAX_SIGNED_INT64 = 9223372036854775807n;

// 以薯换福（2026-11-25 00:00:00 ~ 2026-12-09 23:59:59 UTC+8）
const YSHF_GROUP_ID = '2026111707';
const YSHF_ACTIVITY_ID = '2026111708';
const YSHF_SUB_ACTIVITY_ID = '2026111709';
const YSHF_START_TIME_SEC = 1795564800;
const YSHF_END_TIME_SEC = 1796860799;

const YSHF_SEED_ITEM_ID = '20307';
const YSHF_SWEET_POTATO_ITEM_ID = '1032';
const YSHF_LUCK_COIN_ITEM_ID = '1033';

const YSHF_CMD_CLAIM_SEED = 91;
const YSHF_CMD_SHOP_QUERY = 92;
const YSHF_CMD_SELL = 93;
const YSHF_CMD_RECORDS = 95;
const YSHF_CMD_EXCHANGE = 96;
const YSHF_CMD_CATALOG = 97;
const YSHF_CMD_SHARE = 98;
const YSHF_CMD_CLAIM_COMMISSION = 99;

const YSHF_DAILY_SEED_FALLBACK = '28';
const YSHF_SHARE_SEED_FALLBACK = '4';
const YSHF_SHOP_QUOTA_CAP = '8000';

const BALANCE_CACHE_TTL_MS = 10 * 1000;
const BALANCE_STALE_MAX_MS = 10 * 60 * 1000;
const AUTO_BALANCE_STALE_MAX_MS = 60 * 60 * 1000;

const FRIEND_SCAN_TTL_MS = 3 * 60 * 1000;
const FRIEND_SCAN_DEFAULT_LIMIT = 60;
const FRIEND_SCAN_MAX_LIMIT = 200;
const FRIEND_SCAN_CONCURRENCY = 4;
const FRIEND_SCAN_BATCH_GAP_MS = 350;

const SHARE_KEY_EXPIRED_CODES = new Set(['1034184']);
const SHARE_KEY_EXPIRED_ABORT = 3;

const YSHF_CATALOG_TEMPLATE = {
    1: { itemId: '204013', name: '七彩花弦', price: '1000000' },
    2: { itemId: '101627', name: '福气金豆礼包', price: '60000' },
    3: { itemId: '40522', name: '金币果', price: '40000' },
    4: { itemId: '40523', name: '经验蘑菇', price: '40000' },
    5: { itemId: '80011', name: '有机化肥(1小时)', price: '8500' },
    6: { itemId: '101620', name: '南瓜种子礼包', price: '28000' },
    7: { itemId: '101621', name: '荷风种子礼包', price: '28000' },
    8: { itemId: '101622', name: '千星种子礼包', price: '28000' },
    9: { itemId: '101623', name: '萌宠种子礼包', price: '35000' },
    10: { itemId: '80001', name: '化肥(1小时)', price: '7000' },
};

class ActivityBusinessError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'ActivityBusinessError';
        this.code = code;
    }
}

function defaultBusinessError(code, message) {
    return new ActivityBusinessError(code, message);
}

function defaultInt64String(value) {
    if (value == null) return '0';
    if (Long.isLong(value)) return value.toString();
    if (typeof value === 'bigint') return value.toString();
    if (typeof value === 'string') return /^-?\d+$/.test(value) ? value : '0';
    return Number.isSafeInteger(value) ? String(value) : '0';
}

function defaultInt64Number(value) {
    const parsed = Number(defaultInt64String(value));
    return Number.isSafeInteger(parsed) ? parsed : 0;
}

function defaultPositiveDecimal(value, code, fieldName) {
    let normalized = '';
    if (typeof value === 'string' && /^[1-9]\d*$/.test(value)) {
        normalized = value;
    } else if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) {
        normalized = String(value);
    }
    if (!normalized || normalized.length > 19 || BigInt(normalized) > MAX_SIGNED_INT64) {
        throw defaultBusinessError(code, `${fieldName} 必须是 int64 范围内的正十进制整数`);
    }
    return normalized;
}

function defaultBytesToText(value) {
    if (!value) return '';
    if (typeof value === 'string') return value;
    const buffer = Buffer.from(value);
    const utf8 = buffer.toString('utf8');
    if (!utf8.includes('\uFFFD')) return utf8;
    try {
        return new TextDecoder('gb18030').decode(buffer);
    } catch {
        return utf8;
    }
}

function plainText(value) {
    return String(value || '')
        .replace(/<br\s*\/?>/gi, '\n')
        .replace(/<[^>]+>/g, '')
        .trim();
}

function findStrings(value, output) {
    if (typeof value === 'string') {
        const text = plainText(value);
        if (text) output.push(text);
        return;
    }
    if (Array.isArray(value)) {
        value.forEach(entry => findStrings(entry, output));
        return;
    }
    if (value && typeof value === 'object') {
        Object.values(value).forEach(entry => findStrings(entry, output));
    }
}

function defaultTextContent(value) {
    const text = defaultBytesToText(value).trim();
    if (!text) return { title: '', paragraphs: [] };
    try {
        const parsed = JSON.parse(text);
        const tips = parsed && typeof parsed === 'object' ? parsed.tips : null;
        const rawParagraphs = tips && Array.isArray(tips.txt) ? tips.txt : [];
        const paragraphs = rawParagraphs
            .filter(entry => typeof entry === 'string')
            .map(plainText)
            .filter(Boolean);
        if (paragraphs.length) {
            return { title: typeof tips?.title === 'string' ? plainText(tips.title) : '', paragraphs };
        }
        const allText = [];
        findStrings(parsed, allText);
        return { title: '', paragraphs: Array.from(new Set(allText)) };
    } catch {
        return { title: '', paragraphs: [plainText(text)].filter(Boolean) };
    }
}

function defaultItemDto(item) {
    const rawId = item?.item_id ?? item?.itemId ?? item?.id;
    const id = defaultInt64String(rawId);
    const numericId = defaultInt64Number(rawId);
    const metadata = numericId > 0 ? getItemById(numericId) : undefined;
    return {
        id,
        count: defaultInt64String(item?.count),
        name: metadata?.name || defaultBytesToText(item?.name),
        image: numericId > 0 ? getItemImageById(numericId) : '',
        rarity: Number(metadata?.rarity) || 0,
    };
}

function defaultReadBagBalances(bagReply, currencyIds) {
    const requestedIds = new Set(currencyIds);
    const balances = new Map(currencyIds.map(id => [id, 0n]));
    const items = Array.isArray(bagReply?.item_bag?.items)
        ? bagReply.item_bag.items
        : Array.isArray(bagReply?.items)
            ? bagReply.items
            : getBagItems(bagReply);
    for (const item of items || []) {
        const id = defaultInt64String(item?.id ?? item?.item_id);
        if (!requestedIds.has(id)) continue;
        const count = BigInt(defaultInt64String(item?.count));
        balances.set(id, (balances.get(id) || 0n) + (count > 0n ? count : 0n));
    }
    return new Map(Array.from(balances.entries()).map(([id, total]) => [id, total.toString()]));
}

function defaultGetSystemDateKey(nowMs, serverSecFn = getServerTimeSec) {
    const baseMs = Number.isFinite(nowMs) ? nowMs : (Number(serverSecFn()) || Math.floor(Date.now() / 1000)) * 1000;
    return new Date(baseMs + 8 * 3600000).toISOString().slice(0, 10);
}

function createYishuHuanfuActivityService(deps = {}) {
    const resolveTypes = async () => {
        if (deps.types) return deps.types;
        await adoptionProto.loadAdoptionProto();
        return adoptionProto.types;
    };

    const sendMsg = deps.sendMsgAsync || sendMsgAsync;
    const fetchBag = deps.getBag || getBag;
    const serverTimeSec = deps.getServerTimeSec || getServerTimeSec;
    const getSystemDateKey = deps.getSystemDateKey || (ms => defaultGetSystemDateKey(ms, serverTimeSec));
    const int64String = deps.int64String || defaultInt64String;
    const int64Number = deps.int64Number || defaultInt64Number;
    const bytesToText = deps.bytesToText || defaultBytesToText;
    const itemDto = deps.itemDto || defaultItemDto;
    const textContent = deps.textContent || defaultTextContent;
    const businessError = deps.businessError || defaultBusinessError;
    const positiveDecimal = deps.positiveDecimal || defaultPositiveDecimal;
    const activityWindowIsActive = deps.activityWindowIsActive || ((activity) => {
        const now = serverTimeSec();
        const beginTime = int64Number(activity?.begin_time ?? activity?.beginTime);
        const endTime = int64Number(activity?.end_time ?? activity?.endTime);
        return (beginTime <= 0 || now >= beginTime) && (endTime <= 0 || now <= endTime);
    });
    const readBagBalances = deps.readBagBalances || defaultReadBagBalances;
    const readUserState = deps.getUserState || getUserState;
    const shareKeyStoreDep = deps.shareKeyStore || null;
    const warnLog = deps.logWarn || logWarn;

    let mutationTail = Promise.resolve();
    const serializeMutation = deps.serializeMutation || (async (fn) => {
        const previous = mutationTail;
        let release = () => {};
        mutationTail = new Promise((resolve) => { release = resolve; });
        await previous;
        try {
            return await fn();
        } finally {
            release();
        }
    });

    let seedClaimedDateKey = '';
    let sharedDateKey = '';
    let friendScanCache = null;
    let friendScanRotation = 0;
    let lastBalanceError = '';
    let lastBalanceLogAt = 0;
    let lastBalanceLoggedError = '';
    let lastGoodBalances = null;
    let balanceStale = false;
    let balanceRefreshingPromise = null;
    let ownKeyMemo = null;

    function ownGid() {
        const gid = int64String(readUserState()?.gid);
        return gid === '0' ? '' : gid;
    }

    function shareKeyStore() {
        if (shareKeyStoreDep) return shareKeyStoreDep;
        try {
            return require('../models/yishu-share-keys');
        } catch {
            return null;
        }
    }

    function ownShareKeyToday() {
        const gid = ownGid();
        if (!gid) return '';
        const dateKey = getSystemDateKey();
        if (ownKeyMemo && ownKeyMemo.gid === gid && ownKeyMemo.dateKey === dateKey) {
            return ownKeyMemo.shareKey;
        }
        let shareKey = '';
        try {
            const entry = shareKeyStore()?.findYishuShareKey?.(gid, dateKey);
            shareKey = String(entry?.shareKey || '');
        } catch {
            shareKey = '';
        }
        ownKeyMemo = { dateKey, gid, shareKey };
        return shareKey;
    }

    function shareRefFor(targetGid, known = null) {
        if (!targetGid) return null;
        const store = shareKeyStore();
        if (!store) return null;
        const dateKey = getSystemDateKey();
        const entry = known ? known.get(targetGid) : store.readYishuShareKey(targetGid);
        if (!entry || !entry.shareKey) return null;
        if (dateKey && entry.dateKey && entry.dateKey !== dateKey) return null;
        return { activity_id: YSHF_ACTIVITY_ID, gid: targetGid, share_key: entry.shareKey };
    }

    function isShareKeyExpiredError(error) {
        if (!error) return false;
        const code = String(error?.code ?? '').trim();
        if (code && SHARE_KEY_EXPIRED_CODES.has(code)) return true;
        const text = String(error?.errorMessage || error?.message || '');
        const inText = (text.match(/\bcode=(\d+)\b/) || [])[1];
        if (inText && SHARE_KEY_EXPIRED_CODES.has(inText)) return true;
        return /分享链接已失效|重新联系店主分享/.test(text);
    }

    function dropExpiredShareKey(targetGid) {
        if (!targetGid) return false;
        let removed = false;
        try {
            removed = !!shareKeyStore()?.removeYishuShareKey?.(targetGid);
        } catch {
            removed = false;
        }
        if (removed) friendScanCache = null;
        return removed;
    }

    function expiredShareKeyError(targetGid, removed, action) {
        return businessError(
            'YSHF_SHARE_KEY_EXPIRED',
            `${targetGid} 的分享链接已失效（对方多半重新分享过一次，旧链接会被作废）。`
            + `${removed ? '已把这条标识移出比价列表。' : ''}`
            + `${action}让对方重新分享一次铺子，或重新贴一次他刚发的那条链接。`,
        );
    }

    async function queryYshfGroupReply() {
        const types = await resolveTypes();
        const body = Buffer.from(types.GetGroupRequest.encode(types.GetGroupRequest.create({
            group_id: YSHF_GROUP_ID,
        })).finish());
        const { body: replyBody } = await sendMsg(
            'gamepb.activitypb.ActivityService',
            'GetGroup',
            body,
        );
        return types.GetGroupReply.decode(replyBody);
    }

    function takeScanWindow(targets, limit, hasOwn) {
        if (targets.length <= limit) return targets;
        const ownEntry = hasOwn ? targets[0] : null;
        const others = hasOwn ? targets.slice(1) : targets.slice();
        const capacity = Math.max(1, limit - (ownEntry ? 1 : 0));
        if (others.length <= capacity) return ownEntry ? [ownEntry, ...others] : others;
        const start = friendScanRotation % others.length;
        const window = [];
        for (let offset = 0; offset < capacity; offset += 1) {
            window.push(others[(start + offset) % others.length]);
        }
        friendScanRotation = (start + capacity) % others.length;
        return ownEntry ? [ownEntry, ...window] : window;
    }

    async function operateYshf(requestTypeName, payload) {
        const types = await resolveTypes();
        const requestType = typeof requestTypeName === 'string' ? types[requestTypeName] : requestTypeName;
        const body = Buffer.from(requestType.encode(requestType.create(payload)).finish());
        const { body: replyBody } = await sendMsg(
            'gamepb.activitypb.ActivityService',
            'Operate',
            body,
        );
        const reply = types.ActivityOperateReply.decode(replyBody);
        if (int64String(reply.activity_id) !== YSHF_ACTIVITY_ID) {
            throw businessError('YSHF_RESPONSE_INVALID', '以薯换福回包的活动 ID 不匹配');
        }
        if (int64Number(reply.operate_type) !== int64Number(payload.cmd)) {
            throw businessError('YSHF_RESPONSE_INVALID', '以薯换福回包的命令号不匹配');
        }
        if ([YSHF_CMD_CLAIM_SEED, YSHF_CMD_SELL, YSHF_CMD_EXCHANGE, YSHF_CMD_SHARE, YSHF_CMD_CLAIM_COMMISSION].includes(int64Number(payload.cmd))) {
            invalidateBalanceCache();
        }
        return reply;
    }

    function findMainModule(groupReply) {
        const children = Array.isArray(groupReply?.group?.children) ? groupReply.group.children : [];
        return children.find(child => int64String(child?.activity?.activity_id) === YSHF_ACTIVITY_ID) || null;
    }

    function catalogDto(catalog) {
        const goods = Array.isArray(catalog?.goods) ? catalog.goods : [];
        return goods.map((entry) => {
            const index = int64Number(entry?.index);
            const price = int64String(entry?.price);
            const template = YSHF_CATALOG_TEMPLATE[index];
            const matched = !!template && template.price === price;
            const itemId = matched ? template.itemId : null;
            const limit = int64String(entry?.limit || '0');
            const exchanged = int64String(entry?.exchanged || '0');
            const limitValue = BigInt(limit);
            const usedValue = BigInt(exchanged);
            const remaining = limitValue > usedValue ? (limitValue - usedValue).toString() : '0';
            const soldOut = limitValue > 0n && remaining === '0';
            return {
                index,
                itemId,
                name: matched ? template.name : '',
                nameKnown: matched,
                price,
                status: int64Number(entry?.status),
                limit,
                exchanged,
                remaining,
                image: itemId ? itemDto({ item_id: itemId, count: '1' }).image : '',
                exchangeable: !soldOut,
            };
        });
    }

    function yshfDto(groupReply, balances = null, catalog = null) {
        const main = findMainModule(groupReply);
        const activity = main?.activity || null;
        if (!activity) {
            throw businessError('YSHF_UNAVAILABLE', '服务端未发现以薯换福活动');
        }

        const state = main?.yishuhuanfu || {};
        const claims = state.claims || {};
        const shareState = state.share || {};
        const basePrice = int64String(state.base_price || '0');
        const bonus = int64String(state.bonus_price || '0');
        const estimatedPrice = basePrice !== '0'
            ? (BigInt(basePrice) + BigInt(bonus)).toString()
            : null;
        const active = activityWindowIsActive(activity);
        const dateKey = getSystemDateKey();
        const readBalance = itemId => balances?.get(itemId) || '0';
        const seedBalance = balances ? readBalance(YSHF_SEED_ITEM_ID) : null;
        const sweetPotatoBalance = balances ? readBalance(YSHF_SWEET_POTATO_ITEM_ID) : null;
        const stateLuckCoin = int64String(state.luck_coin || '0');
        const bagLuckCoin = balances ? readBalance(YSHF_LUCK_COIN_ITEM_ID) : null;
        const luckCoinBalance = stateLuckCoin !== '0' ? stateLuckCoin : bagLuckCoin;
        const seedClaimed = !!claims.seed_claimed || seedClaimedDateKey === dateKey;
        const shared = !!claims.share_claimed || sharedDateKey === dateKey;
        const shareKeySaved = !!ownShareKeyToday();
        const shareTimeSec = Number(int64String(shareState.timestamp || '0'));
        const sharedToday = Number.isFinite(shareTimeSec) && shareTimeSec > 0
            && getSystemDateKey(shareTimeSec * 1000) === dateKey;
        const quoteReady = basePrice !== '0';
        const hasSweetPotato = balances === null || BigInt(sweetPotatoBalance || '0') > 0n;
        const gid = ownGid();
        const catalogLoaded = catalog !== null;
        const exchangeEnabled = active;

        return {
            groupId: YSHF_GROUP_ID,
            activityId: YSHF_ACTIVITY_ID,
            name: bytesToText(activity.name) || '以薯换福',
            startTime: int64String(activity.begin_time),
            endTime: int64String(activity.end_time),
            rules: textContent(activity.extra),
            active,
            serverTime: String(serverTimeSec()),
            shop: {
                gid,
                price: basePrice,
                priceKnown: quoteReady,
                quoteTime: int64String(shareState.timestamp || '0'),
                selfPrice: basePrice,
                bonus,
                estimatedPrice,
                capacity: int64String(state.capacity || '0'),
                quota: null,
                quotaCap: YSHF_SHOP_QUOTA_CAP,
                quotaUsed: null,
            },
            seed: {
                ...itemDto({ item_id: YSHF_SEED_ITEM_ID, count: seedBalance || '0' }),
                balance: seedBalance,
                balanceKnown: balances !== null,
            },
            sweetPotato: {
                ...itemDto({ item_id: YSHF_SWEET_POTATO_ITEM_ID, count: sweetPotatoBalance || '0' }),
                balance: sweetPotatoBalance,
                balanceKnown: balances !== null,
            },
            luckCoin: {
                ...itemDto({ item_id: YSHF_LUCK_COIN_ITEM_ID, count: luckCoinBalance || '0' }),
                balance: luckCoinBalance,
                balanceKnown: luckCoinBalance !== null,
            },
            commission: {
                pending: int64String(state.pending_commission || '0'),
                claimable: active && BigInt(int64String(state.pending_commission || '0')) > 0n,
                flag: int64String(state.commission_flag || '0'),
            },
            catalog: catalog || [],
            catalogLoaded,
            balanceStale: balances !== null && balanceStale,
            balanceError: balances === null ? (lastBalanceError || '背包读取失败') : '',
            daily: {
                dateKey,
                seedClaimed,
                shared,
                sharedToday,
                shareKeySaved,
            },
            actions: {
                claimSeed: {
                    enabled: active && !seedClaimed,
                    available: active && !seedClaimed,
                    availabilityKnown: true,
                },
                sell: {
                    enabled: active && quoteReady && hasSweetPotato,
                    available: active && quoteReady && hasSweetPotato,
                    availabilityKnown: balances !== null,
                },
                share: {
                    enabled: active && (!shared || !shareKeySaved),
                    available: active && (!shared || !shareKeySaved),
                    availabilityKnown: true,
                },
                exchange: {
                    enabled: exchangeEnabled,
                    available: exchangeEnabled,
                    availabilityKnown: true,
                },
            },
        };
    }

    function logBalanceFailure() {
        try {
            const nowAt = Date.now();
            if (lastBalanceLoggedError !== lastBalanceError || nowAt - lastBalanceLogAt > 5 * 60 * 1000) {
                lastBalanceLoggedError = lastBalanceError;
                lastBalanceLogAt = nowAt;
                warnLog('活动', `以薯换福背包读取失败: ${lastBalanceError}`, { module: 'activity', event: '以薯换福' });
            }
        } catch {
            // ignore logging failures
        }
    }

    function freshFallback(maxMs = BALANCE_STALE_MAX_MS) {
        return !!lastGoodBalances && Date.now() - lastGoodBalances.at <= maxMs;
    }

    async function refreshBalances(options = {}) {
        if (balanceRefreshingPromise) return balanceRefreshingPromise;
        const retryDelays = options.retries === 0 ? [] : [250, 700];
        const staleMaxMs = options.staleMaxMs ?? BALANCE_STALE_MAX_MS;
        const task = (async () => {
            for (let attempt = 0; attempt <= retryDelays.length; attempt += 1) {
                try {
                    const data = readBagBalances(await fetchBag(), [
                        YSHF_SEED_ITEM_ID,
                        YSHF_SWEET_POTATO_ITEM_ID,
                        YSHF_LUCK_COIN_ITEM_ID,
                    ]);
                    lastBalanceError = '';
                    balanceStale = false;
                    lastGoodBalances = { at: Date.now(), data };
                    return data;
                } catch (error) {
                    lastBalanceError = String(error?.message || error || '背包读取失败');
                    if (attempt < retryDelays.length) {
                        await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]));
                    }
                }
            }
            logBalanceFailure();
            if (freshFallback(staleMaxMs)) {
                balanceStale = true;
                return lastGoodBalances.data;
            }
            balanceStale = false;
            return null;
        })();
        balanceRefreshingPromise = task;
        try {
            return await task;
        } finally {
            if (balanceRefreshingPromise === task) balanceRefreshingPromise = null;
        }
    }

    function currentBalances(maxMs = BALANCE_STALE_MAX_MS) {
        if (freshFallback(maxMs)) {
            if (Date.now() - lastGoodBalances.at > BALANCE_CACHE_TTL_MS) void refreshBalances();
            return lastGoodBalances.data;
        }
        void refreshBalances();
        return null;
    }

    function invalidateBalanceCache() {
        void refreshBalances();
    }

    function warmupYishuHuanfuBalances() {
        const timer = setTimeout(() => {
            void refreshBalances({ retries: 0 });
        }, 1200);
        if (typeof timer?.unref === 'function') timer.unref();
    }

    async function getCurrentYishuHuanfuActivity(options = {}) {
        const groupReply = await queryYshfGroupReply();
        const staleMaxMs = options.balanceStaleMaxMs ?? BALANCE_STALE_MAX_MS;
        const balances = options.freshBalances || !freshFallback(staleMaxMs)
            ? await refreshBalances({ retries: options.balanceRetries ?? 0, staleMaxMs })
            : currentBalances(staleMaxMs);
        return yshfDto(groupReply, balances, null);
    }

    const readAfterMutationSnapshot = async (options) => {
        if (options.withSnapshot === false) return null;
        if (typeof deps.getActivityCenterSnapshot === 'function') return deps.getActivityCenterSnapshot();
        return getCurrentYishuHuanfuActivity({ freshBalances: true });
    };

    async function claimYishuHuanfuSeeds(options = {}) {
        return serializeMutation(async () => {
            const snapshot = await getCurrentYishuHuanfuActivity({ freshBalances: true });
            if (!snapshot.active) {
                throw businessError('YSHF_INACTIVE', '以薯换福活动未在活动期内');
            }
            if (snapshot.daily.seedClaimed) {
                throw businessError('YSHF_SEED_ALREADY_CLAIMED', '今日红薯种子已经领取，无需重复领取');
            }

            let reply;
            try {
                reply = await operateYshf('YshfClaimSeedRequest', {
                    activity_id: YSHF_ACTIVITY_ID,
                    cmd: YSHF_CMD_CLAIM_SEED,
                    params: {},
                });
            } catch (error) {
                const message = String(error?.message || '');
                if (String(error?.code || '') === '1034177' || /code=1034177\b/.test(message)) {
                    seedClaimedDateKey = getSystemDateKey();
                    throw businessError('YSHF_SEED_ALREADY_CLAIMED', '今日红薯种子已经领取，明天再来领取');
                }
                throw error;
            }
            seedClaimedDateKey = getSystemDateKey();
            const grant = reply?.yshf_claim_seed?.grant;
            const count = grant ? int64String(grant.count) : YSHF_DAILY_SEED_FALLBACK;
            return {
                count,
                reward: grant ? itemDto({ item_id: int64String(grant.item_id), count }) : null,
                message: `领取红薯种子 ${count} 个`,
                snapshot: await readAfterMutationSnapshot(options),
            };
        });
    }

    async function fetchShopQuote(targetGid, options = {}) {
        const sameAccount = targetGid === ownGid();
        const shopRef = sameAccount ? null : shareRefFor(targetGid, options.shareKeys);
        if (!sameAccount && !shopRef) {
            throw businessError(
                'YSHF_SHARE_KEY_MISSING',
                `${targetGid} 今天还没有可用的分享标识，查不到对方铺子的行情。先贴对方分享的链接或标识。`,
            );
        }
        const params = { shop_gid: targetGid };
        if (shopRef) params.shop = shopRef;
        let reply;
        try {
            reply = await operateYshf('YshfShopQueryRequest', {
                activity_id: YSHF_ACTIVITY_ID,
                cmd: YSHF_CMD_SHOP_QUERY,
                params,
            });
        } catch (error) {
            if (!sameAccount && isShareKeyExpiredError(error)) {
                const removed = dropExpiredShareKey(targetGid);
                throw expiredShareKeyError(targetGid, removed, '查价被拒，');
            }
            throw error;
        }
        const quote = reply?.yshf_shop?.quote;
        const shop = quote?.shop;
        const price = int64String(quote?.base_price || '0');
        const quota = int64String(quote?.quota || '0');
        const bonus = int64String(quote?.bonus_price || '0');
        const totalPrice = (BigInt(price) + BigInt(bonus)).toString();
        const cap = BigInt(YSHF_SHOP_QUOTA_CAP) > BigInt(quota) ? YSHF_SHOP_QUOTA_CAP : quota;
        const shopReply = reply?.yshf_shop;
        const hasCanSell = !!shopReply && Object.prototype.hasOwnProperty.call(shopReply, 'can_sell');
        const canSell = hasCanSell ? !!shopReply.can_sell : null;
        return {
            gid: targetGid,
            own: sameAccount,
            price,
            totalPrice,
            quota,
            quotaCap: cap,
            quotaUsed: (BigInt(cap) - BigInt(quota)).toString(),
            bonus,
            canSell,
            shareKeyKnown: sameAccount || !!shopRef,
            shareKey: shopRef ? String(shopRef.share_key || '') : '',
            shop: shop ? {
                gid: int64String(shop.gid),
                name: shop.name || '',
                avatar: shop.avatar || '',
                level: int64String(shop.level),
            } : null,
        };
    }

    async function queryYishuHuanfuShop(friendGidInput = null) {
        const own = ownGid();
        const targetGid = friendGidInput === null || friendGidInput === undefined || friendGidInput === ''
            ? own
            : positiveDecimal(friendGidInput, 'INVALID_YSHF_SHOP_GID', 'friendGid');
        if (!targetGid) {
            throw businessError('YSHF_OWN_GID_UNKNOWN', '无法确定本人 GID，暂时查不了铺子行情');
        }
        const quote = await fetchShopQuote(targetGid);
        return {
            targetGid,
            own: targetGid === own,
            ...quote,
            message: `铺子今日收购价 ${quote.totalPrice}（基础 ${quote.price} + 加成 ${quote.bonus}），剩余接收额度 ${quote.quota}`,
        };
    }

    async function scanYishuHuanfuFriendShops(options = {}) {
        const limitRaw = Number(options?.limit);
        const limit = Number.isFinite(limitRaw) && limitRaw > 0
            ? Math.min(Math.floor(limitRaw), FRIEND_SCAN_MAX_LIMIT)
            : FRIEND_SCAN_DEFAULT_LIMIT;
        const force = options?.force === true;
        const now = Date.now();
        if (!force && friendScanCache && now - friendScanCache.at < FRIEND_SCAN_TTL_MS) {
            return { ...friendScanCache.data, cached: true };
        }

        const snapshot = await getCurrentYishuHuanfuActivity({ freshBalances: true });
        if (!snapshot.active) {
            throw businessError('YSHF_INACTIVE', '以薯换福活动未在活动期内');
        }
        const own = ownGid();
        const dateKey = getSystemDateKey();
        const shareKeys = shareKeyStore()?.listYishuShareKeys?.() || new Map();
        const keyIsFresh = (entry) => {
            if (!entry?.shareKey) return false;
            return !(entry.dateKey && dateKey && entry.dateKey !== dateKey);
        };

        const targets = [];
        const seen = new Set();
        if (own) {
            targets.push({
                gid: own,
                own: true,
                name: '我的铺子',
                avatar: '',
                level: '0',
                via: 'own',
                shareKey: ownShareKeyToday(),
                shareKeySource: 'share',
            });
            seen.add(own);
        }
        let sellableCount = 0;
        let staleKeyCount = 0;
        for (const [gid, entry] of shareKeys) {
            if (!gid || gid === '0' || seen.has(gid)) continue;
            if (!keyIsFresh(entry)) {
                staleKeyCount += 1;
                continue;
            }
            seen.add(gid);
            sellableCount += 1;
            targets.push({
                gid,
                own: false,
                name: '',
                avatar: '',
                level: '0',
                via: 'panel',
                shareKey: String(entry.shareKey || ''),
                shareKeySource: entry.source === 'manual' ? 'manual' : 'share',
            });
        }
        const slice = takeScanWindow(targets, limit, !!own);

        const shops = [];
        const expiredShops = [];
        let failed = 0;
        let attempted = 0;
        let failureMessage = '';
        for (let start = 0; start < slice.length; start += FRIEND_SCAN_CONCURRENCY) {
            if (expiredShops.length >= SHARE_KEY_EXPIRED_ABORT) break;
            if (start > 0) await new Promise(resolve => setTimeout(resolve, FRIEND_SCAN_BATCH_GAP_MS));
            const batch = slice.slice(start, start + FRIEND_SCAN_CONCURRENCY);
            attempted += batch.length;
            const settled = await Promise.allSettled(batch.map(entry => fetchShopQuote(entry.gid, { shareKeys })));
            settled.forEach((result, index) => {
                const entry = batch[index];
                if (result.status === 'rejected') {
                    const reason = result.reason;
                    if (reason?.code === 'YSHF_SHARE_KEY_EXPIRED') {
                        expiredShops.push({ gid: entry.gid, name: entry.name || '' });
                        if (!failureMessage) failureMessage = reason.message;
                        return;
                    }
                    failed += 1;
                    if (!failureMessage) failureMessage = reason?.message || '铺子行情查询失败';
                    return;
                }
                const quotedOwner = result.value.shop;
                shops.push({
                    ...entry,
                    name: entry.name || quotedOwner?.name || '',
                    avatar: entry.avatar || quotedOwner?.avatar || '',
                    level: entry.level && entry.level !== '0' ? entry.level : (quotedOwner?.level || '0'),
                    price: result.value.price,
                    totalPrice: result.value.totalPrice,
                    quota: result.value.quota,
                    quotaCap: result.value.quotaCap,
                    quotaUsed: result.value.quotaUsed,
                    bonus: result.value.bonus,
                    canSell: result.value.canSell,
                    shareKeyKnown: result.value.shareKeyKnown !== false,
                    unlimited: result.value.own === true,
                });
            });
        }

        shops.sort((left, right) => {
            const priceDiff = BigInt(right.totalPrice) - BigInt(left.totalPrice);
            if (priceDiff !== 0n) return priceDiff > 0n ? 1 : -1;
            const quotaDiff = BigInt(right.quota) - BigInt(left.quota);
            return quotaDiff === 0n ? 0 : quotaDiff > 0n ? 1 : -1;
        });

        const data = {
            shops,
            best: shops[0] || null,
            ownShop: shops.find(entry => entry.own) || null,
            scanned: attempted,
            failed,
            expiredShops,
            expiredKeyCount: expiredShops.length,
            staleKeyCount,
            friendCount: targets.length - (own ? 1 : 0),
            panelFriendCount: sellableCount,
            candidateCount: targets.length - (own ? 1 : 0),
            pendingCount: Math.max(0, targets.length - (own ? 1 : 0) - slice.filter(entry => !entry.own).length),
            limit,
            message: shops.length === 0
                ? (expiredShops.length
                    ? `${expiredShops.length} 家铺子的分享链接已失效（对方重新分享过），让对方重新分享一次再比价`
                    : '没有可比的铺子：先让面板里的账号各分享一次铺子，面板外的好友贴一次分享链接')
                : `已扫描 ${shops.length} 个铺子${sellableCount ? `（含其它账号 ${sellableCount} 个）` : ''}，`
                    + `最高收购价 ${shops[0].totalPrice}${
                     expiredShops.length ? `；${expiredShops.length} 家分享链接失效已移出` : ''}`,
            errorMessage: failureMessage,
            cached: false,
            scannedAt: now,
        };
        friendScanCache = { at: now, data };
        return data;
    }

    async function sellYishuHuanfuSweetPotato(friendGidInput = null, countInput = null, options = {}) {
        return serializeMutation(async () => {
            const snapshot = await getCurrentYishuHuanfuActivity({ freshBalances: true });
            if (!snapshot.active) {
                throw businessError('YSHF_INACTIVE', '以薯换福活动未在活动期内');
            }
            const own = ownGid();
            if (!own) {
                throw businessError('YSHF_OWN_GID_UNKNOWN', '无法确定本人 GID，暂时不能卖出蜜薯');
            }
            const targetGid = friendGidInput === null || friendGidInput === undefined || friendGidInput === ''
                ? own
                : positiveDecimal(friendGidInput, 'INVALID_YSHF_FRIEND_GID', 'friendGid');
            const balance = snapshot.sweetPotato.balance;
            if (balance !== null && BigInt(balance) <= 0n) {
                throw businessError('INSUFFICIENT_YSHF_SWEET_POTATO', '背包里没有可出售的蜜薯');
            }
            if (!snapshot.shop.priceKnown) {
                throw businessError('YSHF_QUOTE_NOT_READY', '今日收购价尚未生成，请先领取红薯种子');
            }

            let count;
            if (countInput === null || countInput === undefined || countInput === '') {
                if (balance === null) {
                    throw businessError('YSHF_BALANCE_UNKNOWN', '读取不到蜜薯数量，请显式指定出售数量');
                }
                count = balance;
            } else {
                count = positiveDecimal(countInput, 'INVALID_YSHF_SELL_COUNT', 'count');
                if (balance !== null && BigInt(count) > BigInt(balance)) {
                    throw businessError('INSUFFICIENT_YSHF_SWEET_POTATO', `背包只有 ${balance} 个蜜薯，不足 ${count} 个`);
                }
            }

            const shopRef = targetGid === own ? null : shareRefFor(targetGid);
            if (targetGid !== own) {
                if (!shopRef) {
                    throw businessError(
                        'YSHF_SHARE_KEY_MISSING',
                        `${targetGid} 今天还没有可用的分享标识，卖不进去。让对方在游戏里分享一次铺子，`
                        + '或把对方分享的铺子卡片/链接里的标识填进来后再试',
                    );
                }
                const quote = await fetchShopQuote(targetGid);
                if (!quote.shop || quote.shop.gid !== targetGid) {
                    throw businessError('YSHF_SHOP_UNKNOWN', `无法确认铺子 ${targetGid} 的主人，本次未出售`);
                }
                if (quote.canSell === false) {
                    throw businessError(
                        'YSHF_SHOP_CLOSED',
                        `${quote.shop.name || targetGid} 的铺子当前不收蜜薯，换一家或卖给自己`,
                    );
                }
                if (BigInt(count) > BigInt(quote.quota)) {
                    throw businessError(
                        'YSHF_SHOP_QUOTA_INSUFFICIENT',
                        `${quote.shop.name || targetGid} 的铺子今日只剩 ${quote.quota} 个接收额度，不足 ${count} 个`,
                    );
                }
            }

            const sellParams = { shop_gid: targetGid, count };
            if (shopRef) sellParams.shop = shopRef;
            const isOwn = targetGid === own;
            let reply;
            try {
                reply = await operateYshf('YshfSellRequest', {
                    activity_id: YSHF_ACTIVITY_ID,
                    cmd: YSHF_CMD_SELL,
                    params: sellParams,
                });
            } catch (error) {
                if (!isOwn && isShareKeyExpiredError(error)) {
                    const removed = dropExpiredShareKey(targetGid);
                    throw expiredShareKeyError(targetGid, removed, '售卖被拒，');
                }
                throw error;
            }
            const result = reply?.yshf_sell;
            friendScanCache = null;
            const soldCount = result ? int64String(result.count) : count;
            const price = result ? int64String(result.price) : '0';
            const total = result ? int64String(result.total) : '0';
            if (result) {
                if (soldCount !== count) {
                    throw businessError('YSHF_RESULT_UNKNOWN', `服务端回包数量 ${soldCount} 与请求 ${count} 不一致，请刷新核对`);
                }
                if (price !== '0' && BigInt(total) !== BigInt(price) * BigInt(soldCount)) {
                    throw businessError('YSHF_RESULT_UNKNOWN', `服务端回包金额 ${total} 与单价 × 数量不一致，请刷新核对`);
                }
            }
            return {
                targetGid,
                own: isOwn,
                count: soldCount,
                price,
                income: total,
                quota: result ? int64String(result.quota) : '0',
                balance: result ? int64String(result.balance) : null,
                message: `已向${isOwn ? '自己的铺子' : `好友 ${targetGid} 的铺子`}卖出 ${soldCount} 个蜜薯，单价 ${price}，共得 ${total} 福气币`,
                snapshot: await readAfterMutationSnapshot(options),
            };
        });
    }

    async function refreshYishuHuanfuQuote() {
        const gid = ownGid();
        if (!gid) throw businessError('YSHF_GID_UNKNOWN', '未获取到本人 gid，无法刷新行情');
        const quote = await queryYishuHuanfuShop(gid);
        return {
            ...quote,
            message: `今日收购价 ${quote.totalPrice}（基础 ${quote.price} + 暴击 ${quote.bonus}），还可收 ${quote.quota}`,
            snapshot: await readAfterMutationSnapshot({}),
        };
    }

    function purchaseRecordDto(record) {
        return {
            timestamp: int64String(record?.timestamp || '0'),
            gid: int64String(record?.gid || '0'),
            count: int64String(record?.count || '0'),
            total: int64String(record?.total || '0'),
            name: record?.name || '',
            avatar: record?.avatar || '',
            level: int64String(record?.level || '0'),
            commission: int64String(record?.commission || '0'),
        };
    }

    async function queryYishuHuanfuRecords() {
        const reply = await operateYshf('YshfRecordRequest', {
            activity_id: YSHF_ACTIVITY_ID,
            cmd: YSHF_CMD_RECORDS,
            params: {},
        });
        const records = (reply?.yshf_records?.records || []).map(purchaseRecordDto);
        const totalCommission = records
            .reduce((sum, entry) => sum + BigInt(entry.commission || '0'), 0n)
            .toString();
        return {
            records,
            count: records.length,
            totalCommission,
            message: records.length === 0 ? '暂无收购记录' : `最近 ${records.length} 条收购记录，合计提成 ${totalCommission}`,
        };
    }

    async function claimYishuHuanfuCommission(options = {}) {
        return serializeMutation(async () => {
            const snapshot = await getCurrentYishuHuanfuActivity();
            if (!snapshot.active) {
                throw businessError('YSHF_INACTIVE', '以薯换福活动未在活动期内');
            }
            if (BigInt(snapshot.commission.pending) <= 0n) {
                throw businessError('YSHF_NO_COMMISSION', '当前没有可领取的收购提成');
            }
            const reply = await operateYshf('YshfClaimCommissionRequest', {
                activity_id: YSHF_ACTIVITY_ID,
                cmd: YSHF_CMD_CLAIM_COMMISSION,
                params: {},
            });
            const result = reply?.yshf_commission;
            const amount = result ? int64String(result.amount) : '0';
            return {
                amount,
                balance: result ? int64String(result.balance) : null,
                message: amount === '0' ? '没有可领取的提成' : `已领取收购提成 ${amount} 福气币`,
                snapshot: await readAfterMutationSnapshot(options),
            };
        });
    }

    async function queryYishuHuanfuCatalog() {
        const reply = await operateYshf('YshfCatalogRequest', {
            activity_id: YSHF_ACTIVITY_ID,
            cmd: YSHF_CMD_CATALOG,
            params: {},
        });
        const catalog = catalogDto(reply?.yshf_catalog);
        return {
            catalog,
            exchangeEnabled: true,
            message: `兑换目录共 ${catalog.length} 档`,
        };
    }

    async function exchangeYishuHuanfuGoods(indexInput, countInput = 1) {
        return serializeMutation(async () => {
            const snapshot = await getCurrentYishuHuanfuActivity({ freshBalances: true });
            if (!snapshot.active) {
                throw businessError('YSHF_INACTIVE', '以薯换福活动未在活动期内');
            }
            const index = positiveDecimal(indexInput, 'INVALID_YSHF_CATALOG_INDEX', 'index');
            const count = positiveDecimal(countInput, 'INVALID_YSHF_EXCHANGE_COUNT', 'count');

            const { catalog } = await queryYishuHuanfuCatalog();
            const goods = catalog.find(entry => String(entry.index) === String(index));
            if (!goods) {
                throw businessError('YSHF_CATALOG_ENTRY_NOT_FOUND', `兑换目录里没有第 ${index} 档商品`);
            }
            const cost = BigInt(goods.price) * BigInt(count);
            const limit = BigInt(goods.limit || '0');
            const remaining = BigInt(goods.remaining || '0');
            if (limit > 0n && BigInt(count) > remaining) {
                throw businessError('YSHF_EXCEED_LIMIT', `本档剩余可兑换 ${remaining} 次，本次选择了 ${count} 次`);
            }
            const balance = snapshot.luckCoin.balance;
            if (balance !== null && BigInt(balance) < cost) {
                throw businessError('INSUFFICIENT_YSHF_LUCK_COIN', `福气币不足，需要 ${cost}，当前 ${balance}`);
            }

            const reply = await operateYshf('YshfExchangeRequest', {
                activity_id: YSHF_ACTIVITY_ID,
                cmd: YSHF_CMD_EXCHANGE,
                params: { index, count },
            });
            const result = reply?.yshf_exchange;
            const grant = result?.grant;
            const itemId = grant ? int64String(grant.item_id) : (goods.itemId || '');
            const granted = grant ? int64String(grant.count) : count;
            const nextBalance = result ? int64String(result.balance) : null;
            const exchangedAfter = result && int64String(result.exchanged) !== '0'
                ? int64String(result.exchanged)
                : (BigInt(goods.exchanged || '0') + BigInt(granted)).toString();
            const limitValue = BigInt(goods.limit || '0');
            const remainingAfter = limitValue > BigInt(exchangedAfter)
                ? (limitValue - BigInt(exchangedAfter)).toString()
                : '0';
            return {
                index: Number(index),
                count: granted,
                itemId,
                itemIdMatched: goods.itemId === null || goods.itemId === '' || goods.itemId === itemId,
                price: result ? int64String(result.price) : goods.price,
                cost: cost.toString(),
                balance: nextBalance,
                limit: goods.limit,
                exchanged: exchangedAfter,
                remaining: remainingAfter,
                reward: itemId ? itemDto({ item_id: itemId, count: granted }) : null,
                message: `兑换成功：${goods.nameKnown ? goods.name : `第 ${index} 档`} × ${granted}（本档还剩 ${remainingAfter} 次）`,
                snapshot: await readAfterMutationSnapshot({}),
            };
        });
    }

    async function shareYishuHuanfuShop(options = {}) {
        return serializeMutation(async () => {
            const snapshot = await getCurrentYishuHuanfuActivity({ freshBalances: true });
            if (!snapshot.active) {
                throw businessError('YSHF_INACTIVE', '以薯换福活动未在活动期内');
            }
            const rewardless = snapshot.daily.shared;
            if (rewardless && snapshot.daily.shareKeySaved) {
                throw businessError('YSHF_SHARE_ALREADY_DONE', '今天已经分享过，且标识已落盘，不需要再分享');
            }

            const reply = await operateYshf('YshfShareRequest', {
                activity_id: YSHF_ACTIVITY_ID,
                cmd: YSHF_CMD_SHARE,
                params: {},
            });
            sharedDateKey = getSystemDateKey();
            friendScanCache = null;

            let shareReported = false;
            let shareReportError = '';
            try {
                const types = await resolveTypes();
                const checkBody = Buffer.from(types.CheckCanShareRequest.encode(
                    types.CheckCanShareRequest.create({}),
                ).finish());
                const checkReply = await sendMsg('gamepb.sharepb.ShareService', 'CheckCanShare', checkBody);
                if (types.CheckCanShareReply.decode(checkReply.body).can_share) {
                    const reportBody = Buffer.from(types.ReportShareRequest.encode(
                        types.ReportShareRequest.create({ field_1: 28, field_4: 2017 }),
                    ).finish());
                    await sendMsg('gamepb.sharepb.ShareService', 'ReportShare', reportBody);
                    shareReported = true;
                } else {
                    shareReportError = '当前分享入口不可用（CheckCanShare=false）';
                }
            } catch (error) {
                shareReportError = String(error?.message || error || '分享上报失败');
                try {
                    warnLog('活动', `以薯换福分享上报失败: ${shareReportError}`, { module: 'activity', event: '以薯换福' });
                } catch {
                    // ignore logging failures
                }
            }

            const share = reply?.yshf_share;
            const grant = share?.grant;
            const count = grant ? int64String(grant.count) : YSHF_SHARE_SEED_FALLBACK;
            const shopRef = share?.shop?.shop_ref;
            const shareKey = String(shopRef?.share_key || '');
            const shareKeyGid = int64String(shopRef?.gid || '0');
            const keyGid = shareKeyGid && shareKeyGid !== '0' ? shareKeyGid : ownGid();
            let shareKeySaved = false;
            if (shareKey && keyGid) {
                shareKeySaved = !!shareKeyStore()?.writeYishuShareKey?.(keyGid, {
                    shareKey,
                    activityId: YSHF_ACTIVITY_ID,
                    dateKey: getSystemDateKey(),
                    source: 'share',
                });
                ownKeyMemo = null;
            }
            return {
                count,
                seedReward: grant ? itemDto({ item_id: int64String(grant.item_id), count }) : null,
                price: share ? int64String(share.price) : snapshot.shop.price,
                shareKey,
                shareKeyGid: keyGid,
                shareKeySaved,
                rewardless,
                shareReported,
                shareReportError,
                message: rewardless
                    ? (shareKeySaved
                        ? '今天已经分享过，这次只补了分享标识（没有暴击加成和种子奖励）'
                        : '今天已经分享过，回包里没带分享标识（没有暴击加成和种子奖励）')
                    : (count === '0' ? '铺子分享成功' : `铺子分享成功，额外获得 ${count} 个红薯种子`),
                snapshot: await readAfterMutationSnapshot(options),
            };
        });
    }

    async function importYishuHuanfuShareKey(gidInput, textInput) {
        const gid = positiveDecimal(gidInput, 'INVALID_YSHF_SHOP_GID', 'gid');
        if (!gid) throw businessError('YSHF_GID_UNKNOWN', '缺少铺主 GID');
        const store = shareKeyStore();
        if (!store) throw businessError('YSHF_SHARE_KEY_STORE_MISSING', '分享标识存档不可用');
        const shareKey = store.normalizeShareKey(textInput);
        if (!shareKey) {
            throw businessError(
                'INVALID_YSHF_SHARE_KEY',
                '没从这段内容里认出分享标识（应为 32 位十六进制或 8-4-4-4-12 的 UUID）',
            );
        }
        const existing = typeof store.readYishuShareKey === 'function'
            ? store.readYishuShareKey(gid)
            : null;
        if (existing?.shareKey === shareKey) {
            friendScanCache = null;
            return { gid, shareKey, unchanged: true, message: `${gid} 今天的分享标识没变，已确认` };
        }
        if (existing?.shareKey
            && existing.source !== 'manual'
            && (!existing.dateKey || existing.dateKey === getSystemDateKey())) {
            throw businessError(
                'YSHF_SHARE_KEY_LOCKED',
                `${gid} 今天已经自己分享过，标识以它下发的为准，手填的值不会覆盖它`,
            );
        }
        const saved = store.writeYishuShareKey(gid, {
            shareKey,
            activityId: YSHF_ACTIVITY_ID,
            dateKey: getSystemDateKey(),
            source: 'manual',
        });
        if (!saved) throw businessError('YSHF_SHARE_KEY_SAVE_FAILED', '分享标识没能写入存档');
        friendScanCache = null;
        ownKeyMemo = null;
        return { gid, shareKey, message: `已记录 ${gid} 今日的分享标识` };
    }

    async function forgetYishuHuanfuShareKey(gidInput) {
        const gid = positiveDecimal(gidInput, 'INVALID_YSHF_SHOP_GID', 'gid');
        if (!gid) throw businessError('YSHF_GID_UNKNOWN', '缺少要移除的铺主 GID');
        const store = shareKeyStore();
        if (!store) throw businessError('YSHF_SHARE_KEY_STORE_MISSING', '分享标识存档不可用');
        const removed = typeof store.removeYishuShareKey === 'function'
            ? !!store.removeYishuShareKey(gid)
            : false;
        friendScanCache = null;
        if (gid === ownGid()) ownKeyMemo = null;
        return {
            gid,
            removed,
            message: removed ? `已把 ${gid} 移出比价列表` : `${gid} 本来就不在比价列表里`,
        };
    }

    return {
        getCurrentYishuHuanfuActivity,
        claimYishuHuanfuSeeds,
        queryYishuHuanfuShop,
        scanYishuHuanfuFriendShops,
        sellYishuHuanfuSweetPotato,
        refreshYishuHuanfuQuote,
        queryYishuHuanfuCatalog,
        queryYishuHuanfuRecords,
        claimYishuHuanfuCommission,
        exchangeYishuHuanfuGoods,
        shareYishuHuanfuShop,
        importYishuHuanfuShareKey,
        forgetYishuHuanfuShareKey,
        warmupYishuHuanfuBalances,
    };
}

const defaultService = createYishuHuanfuActivityService();

module.exports = {
    ...defaultService,
    createYishuHuanfuActivityService,
    YSHF_GROUP_ID,
    YSHF_ACTIVITY_ID,
    YSHF_SUB_ACTIVITY_ID,
    YSHF_START_TIME_SEC,
    YSHF_END_TIME_SEC,
    YSHF_CATALOG_TEMPLATE,
    AUTO_BALANCE_STALE_MAX_MS,
};
