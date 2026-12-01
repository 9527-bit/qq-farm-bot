const {
    YSHF_START_TIME_SEC,
    YSHF_END_TIME_SEC,
    AUTO_BALANCE_STALE_MAX_MS,
} = require('./activity-yishuhuanfu');

const YISHU_AUTOMATION_KEYS = [
    'yishu_claim_seed',
    'yishu_share',
    'yishu_auto_sell',
    'yishu_claim_commission',
];

const YISHU_CHECK_INTERVAL_MS = 10 * 60 * 1000;
const YISHU_CHECK_PHASE_MS = 4 * 60 * 1000;
const YISHU_INITIAL_DELAY_MS = 260000;
const YISHU_STEP_SPACER_MS = 1200;
const YISHU_MAX_SHOPS_PER_RUN = 3;

const YISHU_SKIP_SHOP_CODES = new Set([
    'YSHF_SHOP_QUOTA_INSUFFICIENT',
    'YSHF_SHOP_UNKNOWN',
    'YSHF_SHOP_CLOSED',
    'YSHF_SHARE_KEY_MISSING',
    'YSHF_SHARE_KEY_EXPIRED',
]);

const AUTO_SCAN_MIN_LIMIT = 50;
const DEFAULT_FRIEND_LIMIT = 50;
const DEFAULT_SCAN_INTERVAL_MINUTES = 120;
const DEFAULT_SELL_MIN_COUNT = 1;
const YISHU_BALANCE_STALE_MAX_MS = AUTO_BALANCE_STALE_MAX_MS;

function isWithinYishuActivityWindow(nowSec = Math.floor(Date.now() / 1000)) {
    const sec = Number(nowSec) || 0;
    return sec >= YSHF_START_TIME_SEC && sec <= YSHF_END_TIME_SEC;
}

function parseSellAfterMinutes(value) {
    const raw = String(value ?? '').trim();
    if (!raw) return null;
    const match = /^(\d{1,2})\s*[:：]\s*(\d{1,2})$/.exec(raw);
    if (!match) return null;
    const hour = Math.max(0, Math.min(23, Number(match[1])));
    const minute = Math.max(0, Math.min(59, Number(match[2])));
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return null;
    return hour * 60 + minute;
}

function currentMinutesOfDay(serverTimeSec) {
    const shifted = new Date((Number(serverTimeSec) + 8 * 3600) * 1000);
    return shifted.getUTCHours() * 60 + shifted.getUTCMinutes();
}

function formatMinutesOfDay(minutes) {
    const safe = Math.max(0, Math.min(24 * 60 - 1, Math.floor(minutes)));
    return `${String(Math.floor(safe / 60)).padStart(2, '0')}:${String(safe % 60).padStart(2, '0')}`;
}

function isYishuAutomationEnabled(automation = {}) {
    return YISHU_AUTOMATION_KEYS.some(key => automation[key] === true);
}

function sleep(ms) {
    return new Promise(resolve => setTimeout(resolve, ms));
}

function toInt(value, fallback, min, max) {
    const parsed = Number.parseInt(String(value), 10);
    const base = Number.isFinite(parsed) ? parsed : fallback;
    return Math.max(min, Math.min(max, base));
}

function readSweetPotatoCount(snapshot) {
    const item = snapshot?.sweetPotato;
    if (item && typeof item === 'object') {
        const raw = item.balance;
        const known = item.balanceKnown !== false && raw !== null && raw !== undefined && raw !== '';
        return { count: known ? String(raw) : null, known };
    }
    const legacy = snapshot?.sweetPotatoBalance;
    const legacyKnown = legacy !== null && legacy !== undefined && legacy !== '';
    return { count: legacyKnown ? String(legacy) : null, known: legacyKnown };
}

function createYishuAutomation(deps) {
    const {
        getActivity,
        claimSeed,
        shareShop,
        claimCommission,
        scanFriends,
        sell,
        getServerTimeSec,
        log,
    } = deps;
    const skipLoggedOn = new Map();
    let scanCache = null;
    let keyRecoveryDateKey = '';

    function todayKey() {
        return new Date((getServerTimeSec() + 8 * 3600) * 1000).toISOString().slice(0, 10);
    }

    function skip(action, text) {
        const key = `${todayKey()}:${action}:${text}`;
        if (skipLoggedOn.get(action) === key) return;
        skipLoggedOn.set(action, key);
        log('活动', `以薯换福自动跳过 ${action}: ${text}`, { module: 'activity', event: '以薯换福自动', result: 'skip', action });
    }

    function done(action, text) {
        log('活动', text, { module: 'activity', event: '以薯换福自动', result: 'success', action });
    }

    function failed(action, text) {
        log('活动', text, { module: 'activity', event: '以薯换福自动', result: 'error', action });
    }

    async function rankedShops(limit, intervalMinutes) {
        const now = Date.now();
        if (scanCache && scanCache.limit === limit && now - scanCache.at < intervalMinutes * 60 * 1000) {
            return scanCache.shops;
        }
        const result = await scanFriends({ limit, force: true });
        const shops = Array.isArray(result?.shops) ? result.shops : [];
        scanCache = { at: now, limit, shops };
        const top = shops.slice(0, 5).map(shop => `${shop.own ? '自己' : (shop.name || shop.gid)}:${shop.totalPrice}`).join(' > ');
        const pool = Number(result?.candidateCount) || shops.length;
        const scanned = Number(result?.scanned) || shops.length;
        const pending = Number(result?.pendingCount) || 0;
        log('活动', `以薯换福比价：候选池 ${pool} 家，本轮扫描 ${scanned} 家${pending ? `（还有 ${pending} 家待轮换）` : ''}，`
            + `排名 ${top || '无'}`, {
            module: 'activity',
            event: '以薯换福自动',
            result: 'ok',
            action: 'scan',
            candidateCount: pool,
            scannedCount: scanned,
            pendingCount: pending,
            limit,
        });
        return shops;
    }

    async function sellSweetPotatoes(snapshot, options) {
        const bag = readSweetPotatoCount(snapshot);
        if (!bag.known) {
            const reason = String(snapshot?.balanceError || '').trim();
            skip('sell', `这次没读到背包蜜薯数量${reason ? `（${reason}）` : ''}，下一轮再试`);
            return;
        }
        let remaining = BigInt(bag.count || '0');
        if (remaining <= 0n) {
            skip('sell', '背包里还没有蜜薯，等红薯成熟收获后自动卖');
            return;
        }
        if (remaining < BigInt(options.sellMinCount)) {
            skip('sell', `背包只有 ${remaining} 个蜜薯，未达到自动卖出阈值 ${options.sellMinCount}`);
            return;
        }
        if (!snapshot?.shop?.priceKnown) {
            skip('sell', '今日收购价还没生成（先领一次红薯种子）');
            return;
        }

        let shops;
        try {
            shops = await rankedShops(options.friendLimit, options.scanIntervalMinutes);
        } catch (e) {
            failed('scan', `好友铺子比价失败: ${e?.message || e}`);
            return;
        }
        const candidates = options.fallbackOwn ? shops : shops.filter(shop => !shop.own);
        if (!candidates.length) {
            skip('sell', shops.length
                ? '候选里只剩自己的铺子，且已关闭卖给自己'
                : '没有可卖的好友铺子：先让面板里的账号各分享一次铺子');
            return;
        }

        let switched = 0;
        let wrote = false;
        const spacing = async () => { if (wrote) await sleep(YISHU_STEP_SPACER_MS); };

        for (const shop of candidates) {
            if (remaining <= 0n || switched >= YISHU_MAX_SHOPS_PER_RUN) break;
            if (shop.canSell === false) {
                skip('sell', `${shop.own ? '自己的铺子' : shop.name || shop.gid} 当前不收蜜薯，换下一家`);
                continue;
            }
            const quota = BigInt(shop.quota || '0');
            if (quota <= 0n) {
                skip('sell', `${shop.own ? '自己的铺子' : shop.name || shop.gid} 今日额度已用完，换下一家`);
                continue;
            }
            const count = quota < remaining ? quota : remaining;
            await spacing();
            try {
                const result = await sell(shop.own ? null : shop.gid, count.toString(), { withSnapshot: false });
                wrote = true;
                switched += 1;
                const sold = BigInt(result?.count || '0');
                remaining -= sold;
                shop.quota = (quota - sold).toString();
                done('sell', `向${shop.own ? '自己的铺子' : `${shop.name || shop.gid} 的铺子`}卖出 ${sold} 个蜜薯，`
                    + `单价 ${result?.price}，共得 ${result?.income} 福气币`);
            } catch (e) {
                const code = String(e?.code || '');
                if (YISHU_SKIP_SHOP_CODES.has(code)) {
                    skip('sell', `${shop.own ? '自己的铺子' : shop.name || shop.gid} 现在卖不进去（${e?.message || code}），换下一家`);
                    shop.quota = '0';
                    continue;
                }
                failed('sell', `卖薯失败: ${e?.message || e}`);
                return;
            }
        }

        if (remaining > 0n) {
            skip('sell', `还有 ${remaining} 个蜜薯没卖出去（${candidates.length} 家候选铺子：`
                + `${switched} 家已用过、其余额度不足），留到下一轮`);
        }
    }

    async function runYishuAutomation(automation = {}) {
        const claimSeedEnabled = automation.yishu_claim_seed === true;
        const shareEnabled = automation.yishu_share === true;
        const commissionEnabled = automation.yishu_claim_commission === true;
        const sellEnabled = automation.yishu_auto_sell === true;
        if (!claimSeedEnabled && !shareEnabled && !commissionEnabled && !sellEnabled) return;

        const nowSec = getServerTimeSec();
        if (!isWithinYishuActivityWindow(nowSec)) {
            skip('read', '不在以薯换福开放窗口（尚未开始或已经结束）');
            return;
        }

        const sellAfterMinutes = parseSellAfterMinutes(automation.yishu_sell_after_time);
        const sellAfterLabel = sellAfterMinutes === null ? '' : formatMinutesOfDay(sellAfterMinutes);
        const sellGateOpen = sellAfterMinutes === null
            || currentMinutesOfDay(nowSec) >= sellAfterMinutes;
        const sellGateSkipText = `还没到开始售卖时间 ${sellAfterLabel}，到点后每轮都会卖`;

        if (sellEnabled && !sellGateOpen && !claimSeedEnabled && !shareEnabled && !commissionEnabled) {
            skip('sell', sellGateSkipText);
            return;
        }

        let snapshot;
        try {
            snapshot = await getActivity({
                freshBalances: true,
                balanceRetries: 2,
                balanceStaleMaxMs: YISHU_BALANCE_STALE_MAX_MS,
            });
        } catch (e) {
            failed('read', `读取以薯换福状态失败: ${e?.message || e}`);
            return;
        }
        if (!snapshot?.active) {
            skip('read', '不在开放窗口（尚未开始或已经结束）');
            return;
        }

        const bag = readSweetPotatoCount(snapshot);
        log('系统', '以薯换福自动本轮开始', {
            module: 'activity',
            event: '以薯换福自动',
            result: 'ok',
            sweetPotato: bag.count ?? 'unknown',
            sweetPotatoKnown: bag.known,
            luckCoin: snapshot.luckCoin?.balance ?? snapshot.luckCoinBalance ?? 'unknown',
            balanceStale: !!snapshot.balanceStale,
            balanceError: snapshot.balanceError || '',
            priceKnown: !!snapshot.shop?.priceKnown,
            price: snapshot.shop?.estimatedPrice || snapshot.shop?.price || '',
            sellAfter: sellAfterLabel || '不限',
            sellGateOpen,
        });

        let wrote = false;
        const spacing = async () => { if (wrote) await sleep(YISHU_STEP_SPACER_MS); };

        if (claimSeedEnabled) {
            if (snapshot.daily?.seedClaimed) {
                skip('claimSeed', '今日红薯种子已经领过');
            } else {
                await spacing();
                try {
                    const result = await claimSeed({ withSnapshot: false });
                    wrote = true;
                    done('claimSeed', `领取红薯种子 ${result?.count} 个`);
                } catch (e) {
                    const code = String(e?.code || '');
                    if (code === 'YSHF_SEED_ALREADY_CLAIMED') skip('claimSeed', '今日红薯种子已经领过');
                    else if (code === 'YSHF_INACTIVE') skip('read', '不在开放窗口（尚未开始或已经结束）');
                    else failed('claimSeed', `领种子失败: ${e?.message || e}`);
                }
            }
        }

        if (shareEnabled) {
            const alreadyShared = !!snapshot.daily?.shared;
            const keyMissing = alreadyShared && !snapshot.daily?.shareKeySaved;
            const canAttempt = !alreadyShared
                || (keyMissing && keyRecoveryDateKey !== todayKey());
            if (!canAttempt) {
                skip('share', keyMissing
                    ? '今天已尝试补分享标识仍没拿到，等下一次自然分享'
                    : '今日已经分享过铺子，标识也已落盘');
            } else {
                if (keyMissing) keyRecoveryDateKey = todayKey();
                await spacing();
                try {
                    const result = await shareShop({ withSnapshot: false });
                    wrote = true;
                    if (result?.rewardless) {
                        done('share', result?.shareKeySaved
                            ? '今天已分享过，补到分享标识（无暴击与种子）'
                            : '今天已分享过，补标识失败：回包没带分享标识');
                    } else {
                        const extra = result?.count && result.count !== '0' ? `，额外获得 ${result.count} 个红薯种子` : '';
                        const report = result?.shareReported === false
                            ? `（分享上报未生效：${result?.shareReportError || '未知原因'}，暴击加成可能没加上）`
                            : '';
                        done('share', `分享铺子完成${extra}${report}`);
                    }
                } catch (e) {
                    const code = String(e?.code || '');
                    if (code === 'YSHF_SHARE_ALREADY_DONE') skip('share', '今日已经分享过铺子，标识已落盘');
                    else if (code === 'YSHF_INACTIVE') skip('read', '不在开放窗口（尚未开始或已经结束）');
                    else failed('share', `分享铺子失败: ${e?.message || e}`);
                }
            }
        }

        if (sellEnabled && !sellGateOpen) {
            skip('sell', sellGateSkipText);
        } else if (sellEnabled) {
            await sellSweetPotatoes(snapshot, {
                friendLimit: Math.max(toInt(automation.yishu_scan_friend_limit, DEFAULT_FRIEND_LIMIT, 1, 200), AUTO_SCAN_MIN_LIMIT),
                scanIntervalMinutes: toInt(automation.yishu_scan_interval_minutes, DEFAULT_SCAN_INTERVAL_MINUTES, 5, 720),
                sellMinCount: toInt(automation.yishu_sell_min_count, DEFAULT_SELL_MIN_COUNT, 1, 10000),
                fallbackOwn: automation.yishu_sell_fallback_own !== false,
            });
        }

        if (commissionEnabled) {
            const pending = BigInt(snapshot?.commission?.pending || '0');
            if (!snapshot?.commission?.claimable || pending <= 0n) {
                skip('commission', '当前没有可领取的收购提成');
            } else {
                await spacing();
                try {
                    const result = await claimCommission({ withSnapshot: false });
                    wrote = true;
                    const amount = String(result?.amount ?? '0');
                    const balance = result?.balance ? `，当前福气币 ${result.balance}` : '';
                    done('commission', amount === '0' ? '没有可领取的提成' : `领取收购提成 ${amount} 福气币${balance}`);
                } catch (e) {
                    const code = String(e?.code || '');
                    if (code === 'YSHF_NO_COMMISSION') skip('commission', '当前没有可领取的收购提成');
                    else if (code === 'YSHF_INACTIVE') skip('read', '不在开放窗口（尚未开始或已经结束）');
                    else failed('commission', `领取收购提成失败: ${e?.message || e}`);
                }
            }
        }
    }

    return { runYishuAutomation };
}

let yishuAutomation = null;

const YISHU_WATCHDOG_INTERVAL_MS = 5 * 60 * 1000;
const YISHU_WATCHDOG_IDLE_MS = 25 * 60 * 1000;
const YISHU_SKIP_LOG_THROTTLE_MS = 30 * 60 * 1000;

let lastTickStartedAt = 0;
let lastSkipReason = '';
let lastSkipLogAt = 0;
let lastWatchdogWarnAt = 0;
let watchdogHandle = null;
let watchdogScheduler = null;

function yishuLog(message, meta = {}) {
    try {
        require('../utils/utils').log('活动', message, { module: 'activity', event: '以薯换福自动', ...meta });
    } catch {
        // ignore logging failures
    }
}

function yishuSkipTick(reason) {
    const now = Date.now();
    if (reason === lastSkipReason && now - lastSkipLogAt < YISHU_SKIP_LOG_THROTTLE_MS) return;
    lastSkipReason = reason;
    lastSkipLogAt = now;
    yishuLog(`以薯换福自动未执行：${reason}`, { result: 'skip', reason });
}

function stopYishuTimer(scheduler) {
    if (scheduler && typeof scheduler.clear === 'function') {
        scheduler.clear('yishu_initial');
        scheduler.clear('yishu_interval');
    }
    if (watchdogHandle) {
        clearInterval(watchdogHandle);
        watchdogHandle = null;
    }
    watchdogScheduler = null;
}

function registerYishuTasks(scheduler, isReady, source) {
    scheduler.clear('yishu_initial');
    scheduler.clear('yishu_interval');
    scheduler.setTimeoutTask('yishu_initial', YISHU_INITIAL_DELAY_MS, () => {
        runYishuTick(isReady).catch(() => null);
    });
    scheduler.setIntervalTask('yishu_interval', YISHU_CHECK_INTERVAL_MS, () => {
        runYishuTick(isReady).catch(() => null);
    });
    yishuLog('以薯换福自动任务已挂载', {
        result: 'ok',
        source,
        intervalMinutes: Math.round(YISHU_CHECK_INTERVAL_MS / 60000),
        initialDelaySec: Math.round(YISHU_INITIAL_DELAY_MS / 1000),
    });
}

function startYishuWatchdog(scheduler, isReady) {
    watchdogScheduler = scheduler;
    if (watchdogHandle) return;
    watchdogHandle = setInterval(() => {
        try {
            if (!isReady()) return;
            const { getServerTimeSec } = require('../utils/utils');
            if (!isWithinYishuActivityWindow(getServerTimeSec())) {
                stopYishuTimer(watchdogScheduler);
                return;
            }
            const { getAutomation } = require('../models/store');
            if (!isYishuAutomationEnabled(getAutomation())) return;
            const hasInterval = typeof watchdogScheduler?.has === 'function'
                && watchdogScheduler.has('yishu_interval');
            const idleMs = lastTickStartedAt ? Date.now() - lastTickStartedAt : Number.POSITIVE_INFINITY;
            if (hasInterval && idleMs <= YISHU_WATCHDOG_IDLE_MS) return;
            if (watchdogScheduler) {
                registerYishuTasks(watchdogScheduler, isReady, hasInterval ? 'watchdog-idle' : 'watchdog-missing');
            }
            const now = Date.now();
            if (now - lastWatchdogWarnAt >= 60 * 60 * 1000) {
                lastWatchdogWarnAt = now;
                yishuLog('以薯换福定时器异常，已自动重建', {
                    result: 'error',
                    missing: !hasInterval,
                    idleMinutes: Number.isFinite(idleMs) ? Math.round(idleMs / 60000) : null,
                });
            }
        } catch {
            // ignore watchdog errors
        }
    }, YISHU_WATCHDOG_INTERVAL_MS);
    if (typeof watchdogHandle?.unref === 'function') watchdogHandle.unref();
}

async function runYishuTick(isReady) {
    if (!isReady()) {
        yishuSkipTick('账号未登录或连接未就绪');
        return;
    }
    const { getServerTimeSec } = require('../utils/utils');
    if (!isWithinYishuActivityWindow(getServerTimeSec())) {
        stopYishuTimer(watchdogScheduler);
        return;
    }
    const { getAutomation } = require('../models/store');
    const { runExclusiveAutomationTask } = require('./automation-lock');
    const automation = getAutomation() || {};
    if (!isYishuAutomationEnabled(automation)) {
        yishuSkipTick('自动任务开关全部关闭');
        return;
    }
    lastTickStartedAt = Date.now();
    await runExclusiveAutomationTask('yishuhuanfu', async () => {
        if (!isReady()) {
            yishuSkipTick('排队期间连接断开');
            return;
        }
        if (!yishuAutomation) {
            const service = require('./activity-yishuhuanfu');
            const { getServerTimeSec: readServerSec, log } = require('../utils/utils');
            yishuAutomation = createYishuAutomation({
                getActivity: service.getCurrentYishuHuanfuActivity,
                claimSeed: service.claimYishuHuanfuSeeds,
                shareShop: service.shareYishuHuanfuShop,
                claimCommission: service.claimYishuHuanfuCommission,
                scanFriends: service.scanYishuHuanfuFriendShops,
                sell: service.sellYishuHuanfuSweetPotato,
                getServerTimeSec: readServerSec,
                log,
            });
        }
        await yishuAutomation.runYishuAutomation(automation);
    });
}

function startYishuTimer(scheduler, isReady) {
    if (!isReady()) {
        yishuSkipTick('账号未登录或连接未就绪，保留已有定时器');
        return;
    }
    const { getServerTimeSec } = require('../utils/utils');
    if (!isWithinYishuActivityWindow(getServerTimeSec())) {
        stopYishuTimer(scheduler);
        return;
    }
    const { getAutomation } = require('../models/store');
    if (!isYishuAutomationEnabled(getAutomation())) {
        stopYishuTimer(scheduler);
        return;
    }
    if (typeof scheduler.has === 'function' && scheduler.has('yishu_interval')) {
        startYishuWatchdog(scheduler, isReady);
        return;
    }
    require('./activity-yishuhuanfu').warmupYishuHuanfuBalances();
    registerYishuTasks(scheduler, isReady, 'start');
    startYishuWatchdog(scheduler, isReady);
}

module.exports = {
    createYishuAutomation,
    isYishuAutomationEnabled,
    isWithinYishuActivityWindow,
    parseSellAfterMinutes,
    startYishuTimer,
    stopYishuTimer,
    YISHU_AUTOMATION_KEYS,
    YISHU_CHECK_INTERVAL_MS,
    YISHU_CHECK_PHASE_MS,
    YISHU_INITIAL_DELAY_MS,
    YISHU_STEP_SPACER_MS,
    YISHU_MAX_SHOPS_PER_RUN,
};
