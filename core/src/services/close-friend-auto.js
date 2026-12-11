/**
 * 好友互动自动化（密友玩法）：对选定好友放农场级互动道具，并领取密友互动 / 等级提升奖励。
 */

const { log, logWarn, sleep } = require('../utils/utils');

function getSystemDateKey(nowMs = Date.now()) {
    const shifted = new Date(nowMs + 8 * 3600 * 1000);
    const y = shifted.getUTCFullYear();
    const m = String(shifted.getUTCMonth() + 1).padStart(2, '0');
    const d = String(shifted.getUTCDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

const CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_DEFAULT = 30;
const CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_MIN = 5;
const CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_MAX = 1440;
const CLOSE_FRIEND_AUTO_STEP_SPACER_MS = 800;
const CLOSE_FRIEND_AUTO_MAX_PLACEMENTS_PER_RUN = 8;
const CLOSE_FRIEND_AUTO_MAX_CLAIMS_PER_RUN = 12;

const CLOSE_FRIEND_AUTO_KEYS = [
    'close_friend_auto_enabled',
    'close_friend_auto_place_item',
    'close_friend_auto_claim_reward',
];

const claimedKeys = new Map();
let lastSkipLogDay = '';
let lastSkipLogKey = '';

function normalizeIntervalMinutes(automation = {}) {
    const raw = Number(automation?.close_friend_auto_interval_minutes);
    if (!Number.isFinite(raw) || raw <= 0) return CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_DEFAULT;
    return Math.max(
        CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_MIN,
        Math.min(CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_MAX, Math.floor(raw)),
    );
}

function isCloseFriendAutomationEnabled(automation = {}) {
    if (automation?.close_friend_auto_enabled !== true) return false;
    return automation?.close_friend_auto_place_item === true || automation?.close_friend_auto_claim_reward === true;
}

function closeFriendAutoIntervalMs(automation = {}) {
    return normalizeIntervalMinutes(automation) * 60 * 1000;
}

function selectedGids(automation = {}) {
    const list = Array.isArray(automation?.close_friend_auto_gids) ? automation.close_friend_auto_gids : [];
    const seen = new Set();
    for (const entry of list) {
        const gid = String(entry ?? '').trim();
        if (/^[1-9]\d*$/.test(gid)) seen.add(gid);
    }
    return [...seen];
}

function sameGidList(a, b) {
    const left = (Array.isArray(a) ? a : []).map(item => String(item)).sort();
    const right = (Array.isArray(b) ? b : []).map(item => String(item)).sort();
    if (left.length !== right.length) return false;
    return left.every((item, index) => item === right[index]);
}

function closeFriendAutoConfigChanged(prevAutomation = {}, nextAutomation = {}) {
    for (const key of CLOSE_FRIEND_AUTO_KEYS) {
        if (!!prevAutomation?.[key] !== !!nextAutomation?.[key]) return true;
    }
    if (normalizeIntervalMinutes(prevAutomation) !== normalizeIntervalMinutes(nextAutomation)) return true;
    return !sameGidList(prevAutomation?.close_friend_auto_gids, nextAutomation?.close_friend_auto_gids);
}

function cfLog(message, result, meta = {}) {
    log('密友', message, { module: 'close-friend', event: 'close_friend_auto', result, ...meta });
}

function skipOnce(key, message) {
    const day = getSystemDateKey();
    if (day === lastSkipLogDay && key === lastSkipLogKey) return;
    lastSkipLogDay = day;
    lastSkipLogKey = key;
    cfLog(message, 'skip', { action: key });
}

function claimKeyOf(interaction) {
    return [
        String(interaction?.gid ?? ''),
        String(interaction?.eventType ?? ''),
        String(interaction?.createdAt ?? ''),
    ].join(':');
}

function pruneClaimedKeys() {
    if (claimedKeys.size <= 200) return;
    const cutoff = Date.now() - 7 * 24 * 3600_000;
    for (const [key, at] of claimedKeys) {
        if (at < cutoff) claimedKeys.delete(key);
    }
}

function resetCloseFriendAutoState() {
    claimedKeys.clear();
    lastSkipLogDay = '';
    lastSkipLogKey = '';
}

function resolveDeps(overrides = {}) {
    const closeFriend = require('./close-friend');
    const interactionItems = require('./friend-interaction-items');
    return {
        fetchInteractions: overrides.fetchInteractions || closeFriend.fetchInteractions,
        fetchWeeklyIntimacy: overrides.fetchWeeklyIntimacy || closeFriend.fetchWeeklyIntimacy,
        claimReward: overrides.claimReward || closeFriend.claimCloseFriendReward,
        getFriendInteractionItems: overrides.getFriendInteractionItems || interactionItems.getFriendInteractionItems,
        placeItem: overrides.placeItem || interactionItems.useFriendFarmInteractionItem,
        isInteractionLimitError: overrides.isInteractionLimitError || interactionItems.isInteractionLimitError,
        log: overrides.log || cfLog,
        logWarn: overrides.logWarn || logWarn,
        sleep: overrides.sleep || sleep,
    };
}

async function checkCloseFriendTick(automation = {}, overrides = {}) {
    const deps = resolveDeps(overrides);
    const pause = typeof deps.sleep === 'function' ? deps.sleep : sleep;
    const summary = {
        skipped: false,
        claimed: 0,
        placed: 0,
        skippedClaims: 0,
        skippedPlacements: 0,
        errors: 0,
    };

    if (!isCloseFriendAutomationEnabled(automation)) {
        skipOnce('disabled', '好友互动自动化未开启，跳过本轮');
        return { ...summary, skipped: true, reason: 'disabled' };
    }

    if (automation?.close_friend_auto_claim_reward === true) {
        let interactions = [];
        try {
            const result = await deps.fetchInteractions();
            interactions = Array.isArray(result?.interactions) ? result.interactions : [];
        } catch (error) {
            summary.errors++;
            deps.log(`密友互动记录读取失败：${error?.message || error}`, 'error', { action: 'read-interactions' });
        }

        for (const interaction of interactions.slice(0, CLOSE_FRIEND_AUTO_MAX_CLAIMS_PER_RUN * 2)) {
            if (summary.claimed >= CLOSE_FRIEND_AUTO_MAX_CLAIMS_PER_RUN) break;
            const gid = String(interaction?.gid ?? '');
            if (!/^[1-9]\d*$/.test(gid)) continue;
            const eventType = Math.max(1, Number(interaction?.eventType) || 1);
            const key = claimKeyOf(interaction);
            if (claimedKeys.has(key)) {
                summary.skippedClaims++;
                continue;
            }
            try {
                await deps.claimReward(gid, eventType);
                claimedKeys.set(key, Date.now());
                summary.claimed++;
                deps.log(
                    `已领取密友「${interaction?.name || `GID:${gid}`}」的奖励（事件 ${eventType}）`,
                    'success',
                    { gid, action: 'claim-reward' },
                );
                await pause(CLOSE_FRIEND_AUTO_STEP_SPACER_MS);
            } catch (error) {
                summary.errors++;
                deps.log(
                    `密友奖励领取失败（GID ${gid}，事件 ${eventType}）：${error?.message || error}`,
                    'error',
                    { gid, action: 'claim-reward' },
                );
                break;
            }
        }
        pruneClaimedKeys();
    }

    if (automation?.close_friend_auto_place_item === true) {
        const gids = selectedGids(automation);
        if (gids.length === 0) {
            skipOnce('no-targets', '好友互动自动化未选定好友，跳过放道具');
        } else {
            let items = [];
            try {
                const inventory = await deps.getFriendInteractionItems();
                items = (Array.isArray(inventory?.items) ? inventory.items : [])
                    .filter(item => String(item?.targetKind || '') === 'farm'
                        && /^[1-9]\d*$/.test(String(item?.itemId ?? '')));
            } catch (error) {
                summary.errors++;
                deps.log(`互动道具库存读取失败：${error?.message || error}`, 'error', { action: 'read-items' });
            }

            for (const gid of gids) {
                if (summary.placed >= CLOSE_FRIEND_AUTO_MAX_PLACEMENTS_PER_RUN) break;
                for (const item of items) {
                    if (summary.placed >= CLOSE_FRIEND_AUTO_MAX_PLACEMENTS_PER_RUN) break;
                    const itemId = String(item.itemId);
                    const itemName = String(item?.name || itemId);

                    try {
                        const weekly = await deps.fetchWeeklyIntimacy(gid, itemId);
                        if (Number(weekly?.remaining) <= 0) {
                            summary.skippedPlacements++;
                            skipOnce(`weekly-${gid}-${itemId}`, `GID ${gid} 的「${itemName}」本周亲密度额度已用完，跳过`);
                            continue;
                        }
                    } catch (error) {
                        skipOnce(
                            `weekly-check-${gid}-${itemId}`,
                            `GID ${gid} 的亲密度额度查询失败（${error?.message || error}），本轮仍尝试放置，由服务端判定`,
                        );
                    }

                    try {
                        const result = await deps.placeItem(gid, itemId, true);
                        if (Number(result?.successCount) > 0 || result?.ok === true) {
                            summary.placed++;
                            deps.log(`已在 GID ${gid} 的农场放置「${itemName}」`, 'success', {
                                gid, itemId, action: 'place-item',
                            });
                        } else if (typeof deps.isInteractionLimitError === 'function' && deps.isInteractionLimitError(result)) {
                            summary.skippedPlacements++;
                            skipOnce(`limit-${gid}-${itemId}`, `GID ${gid} 的农场这类道具已达同时在场上限，跳过`);
                        } else {
                            summary.errors++;
                            deps.log(
                                `GID ${gid} 放置「${itemName}」未确认：${result?.message || '未知结果'}`,
                                'error',
                                { gid, itemId, action: 'place-item' },
                            );
                        }
                        await pause(CLOSE_FRIEND_AUTO_STEP_SPACER_MS);
                    } catch (error) {
                        if (typeof deps.isInteractionLimitError === 'function' && deps.isInteractionLimitError(error)) {
                            summary.skippedPlacements++;
                            skipOnce(`limit-${gid}-${itemId}`, `GID ${gid} 的农场这类道具已达同时在场上限，跳过`);
                        } else {
                            summary.errors++;
                            deps.log(
                                `GID ${gid} 放置「${itemName}」失败：${error?.message || error}`,
                                'error',
                                { gid, itemId, action: 'place-item' },
                            );
                        }
                    }
                }
            }
        }
    }

    cfLog(
        `好友互动自动化本轮结束：领奖 ${summary.claimed}、放道具 ${summary.placed}、跳过 ${summary.skippedClaims + summary.skippedPlacements}、异常 ${summary.errors}`,
        summary.errors ? 'error' : 'ok',
        summary,
    );
    return summary;
}

module.exports = {
    CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_DEFAULT,
    CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_MIN,
    CLOSE_FRIEND_AUTO_INTERVAL_MINUTES_MAX,
    CLOSE_FRIEND_AUTO_MAX_PLACEMENTS_PER_RUN,
    CLOSE_FRIEND_AUTO_MAX_CLAIMS_PER_RUN,
    isCloseFriendAutomationEnabled,
    closeFriendAutoIntervalMs,
    closeFriendAutoConfigChanged,
    normalizeIntervalMinutes,
    selectedGids,
    checkCloseFriendTick,
    resetCloseFriendAutoState,
};
