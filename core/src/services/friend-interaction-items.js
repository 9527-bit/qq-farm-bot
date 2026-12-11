/**
 * 农场级特殊互动道具：库存发现、好友/自家放置与点燃清理（1033011 上限识别）。
 */

const Long = require('long');
const { getItemById, getItemImageById } = require('../config/gameConfig');
const { sendMsgAsync, getUserState } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, toLong } = require('../utils/utils');
const { getAllLands, farming } = require('./farm-api');
const { buildFarmSocialEventDetails } = require('./farm-land-analyzer');
const { enterFriendFarm, leaveFriendFarm } = require('./friend-api');
const { getBag, getBagItems } = require('./warehouse');

const MAX_SIGNED_INT64 = 9223372036854775807n;
const INTERACTION_LIMIT_ERROR_CODE = 1033011;

class FriendInteractionBusinessError extends Error {
    constructor(code, message) {
        super(message);
        this.name = 'FriendInteractionBusinessError';
        this.code = code;
    }
}

function businessError(code, message) {
    return new FriendInteractionBusinessError(code, message);
}

function isFarmPlacementItemMetadata(info) {
    if (!info || typeof info !== 'object') return false;
    if (Number(info.type) !== 23 || Number(info.can_use) <= 0) return false;
    if (String(info.interaction_type || '').trim()) return false;
    const text = `${String(info.desc || '')} ${String(info.effectDesc || '')}`;
    return /放置|放出/.test(text);
}

function isSelfFarmPlacementItemMetadata(info) {
    if (!isFarmPlacementItemMetadata(info)) return false;
    const text = `${String(info.desc || '')} ${String(info.effectDesc || '')}`;
    return /自己农场|我的农场/.test(text);
}

function int64String(value) {
    if (value == null) return '0';
    if (Long.isLong(value)) return value.toString();
    const text = String(value).trim();
    return /^-?\d+$/.test(text) ? text : '0';
}

function positiveDecimal(value, code, fieldName) {
    const normalized = int64String(value);
    if (!/^[1-9]\d*$/.test(normalized) || normalized.length > 19 || BigInt(normalized) > MAX_SIGNED_INT64) {
        throw businessError(code, `${fieldName} 必须是 int64 范围内的正十进制整数`);
    }
    return normalized;
}

function safePositiveNumber(value, code, fieldName) {
    const normalized = positiveDecimal(value, code, fieldName);
    const numeric = Number(normalized);
    if (!Number.isSafeInteger(numeric) || numeric <= 0) {
        throw businessError(code, `${fieldName} 超出当前客户端可处理范围`);
    }
    return numeric;
}

function normalizedErrorCode(error) {
    return String(error?.code || String(error?.message || '').match(/\bcode=(\d+)\b/)?.[1] || 'FRIEND_INTERACTION_USE_FAILED');
}

function isInteractionLimitError(error) {
    const code = normalizedErrorCode(error);
    if (code === String(INTERACTION_LIMIT_ERROR_CODE) || code === '1003008') return true;
    const text = `${String(error?.errorMessage || '')} ${String(error?.message || '')}`;
    return /同时存在|互动道具.*(?:上限|满)/.test(text);
}

function interactionItemName(itemId, info) {
    return String(info?.name || getItemById(itemId)?.name || `道具${itemId}`);
}

function eligibleStacksForItem(bagItems, itemId) {
    return (Array.isArray(bagItems) ? bagItems : [])
        .filter(stack => (
            toNum(stack?.id ?? stack?.item_id) === itemId
            && toNum(stack?.uid) > 0
            && toNum(stack?.count) > 0
            && !stack?.locked
        ))
        .map(stack => ({
            raw: stack,
            remaining: Math.max(0, toNum(stack?.count)),
            expireTime: toNum(stack?.expire_time ?? stack?.expireTime),
        }))
        .sort((left, right) => {
            const leftExpire = left.expireTime > 0 ? left.expireTime : Number.MAX_SAFE_INTEGER;
            const rightExpire = right.expireTime > 0 ? right.expireTime : Number.MAX_SAFE_INTEGER;
            return leftExpire - rightExpire;
        });
}

function buildFarmInteractionInventory(predicate, bagItems) {
    const itemIds = new Set();
    for (const stack of (Array.isArray(bagItems) ? bagItems : [])) {
        const itemId = toNum(stack?.id ?? stack?.item_id);
        if (itemId > 0 && toNum(stack?.count) > 0) itemIds.add(itemId);
    }

    const items = [];
    const stacksByItemId = new Map();
    for (const itemId of itemIds) {
        const info = getItemById(itemId);
        if (!predicate(info)) continue;
        const stacks = eligibleStacksForItem(bagItems, itemId);
        const count = stacks.reduce((sum, stack) => sum + stack.remaining, 0);
        if (count <= 0) continue;
        const expirations = stacks.map(stack => stack.expireTime).filter(t => t > 0).sort((a, b) => a - b);
        stacksByItemId.set(itemId, stacks);
        items.push({
            id: String(itemId),
            itemId: String(itemId),
            name: interactionItemName(itemId, info),
            image: getItemImageById(itemId) || '',
            count,
            interactionType: String(info.interaction_type || ''),
            protocol: 'item-use',
            selfUsable: isSelfFarmPlacementItemMetadata(info),
            targetKind: 'farm',
            description: String(info.desc || info.effectDesc || ''),
            activityId: info.activity_id == null ? '' : String(info.activity_id),
            nearestExpireTime: expirations[0] || 0,
            serverValidationRequired: true,
        });
    }

    items.sort((left, right) => right.count - left.count || Number(left.itemId) - Number(right.itemId));
    return { items, stacksByItemId };
}

async function getFriendInteractionItems() {
    const bagReply = await getBag();
    const { items } = buildFarmInteractionInventory(isFarmPlacementItemMetadata, getBagItems(bagReply));
    return {
        items,
        count: items.length,
        serverValidationRequired: true,
        confirmationRequired: true,
        message: items.length > 0
            ? '请选择好友农场使用'
            : '背包中暂无可用于好友农场的特殊互动道具',
    };
}

async function getSelfInteractionItems() {
    const bagReply = await getBag();
    const { items } = buildFarmInteractionInventory(isSelfFarmPlacementItemMetadata, getBagItems(bagReply));
    return {
        items,
        count: items.length,
        serverValidationRequired: true,
        confirmationRequired: true,
        message: items.length > 0
            ? '可直接放置农场级道具'
            : '背包中暂无可对自己农场使用的农场级互动道具',
    };
}

async function resolveUsableFarmStacks(itemId, info) {
    const bagReply = await getBag();
    const { stacksByItemId } = buildFarmInteractionInventory(isFarmPlacementItemMetadata, getBagItems(bagReply));
    const stacks = stacksByItemId.get(itemId) || [];
    const available = stacks.reduce((sum, stack) => sum + stack.remaining, 0);
    if (available <= 0) {
        throw businessError('FRIEND_INTERACTION_ITEM_UNAVAILABLE', `${interactionItemName(itemId, info)}当前没有可用库存`);
    }
    return stacks;
}

async function sendFarmItemUse(itemId, stack, hostGid) {
    const request = types.UseRequest.create({
        item: {
            id: toLong(itemId),
            count: toLong(1),
            uid: toLong(stack.raw.uid),
        },
        target: {
            host_gid: toLong(hostGid),
            use_config_id: toLong(0),
        },
    });
    const body = Buffer.from(types.UseRequest.encode(request).finish());
    const { body: replyBody } = await sendMsgAsync('gamepb.itempb.ItemService', 'Use', body);
    return types.UseReply.decode(replyBody);
}

function summarizeFarmSocialEvents(events) {
    return (Array.isArray(events) ? events : [])
        .filter(event => event?.cleanable)
        .map(event => ({
            itemId: String(event.itemId || ''),
            itemName: String(event.itemName || ''),
            visitorGid: String(event.visitorGid || ''),
            occurredAt: String(event.occurredAt || ''),
            expiresAt: String(event.expiresAt || ''),
        }));
}

async function readSelfFarmPlacementSnapshot() {
    try {
        const landsReply = await getAllLands();
        return summarizeFarmSocialEvents(buildFarmSocialEventDetails(landsReply));
    } catch {
        return [];
    }
}

function pickCleanupLandId(lands) {
    for (const land of (Array.isArray(lands) ? lands : [])) {
        const id = toNum(land?.id);
        if (!land?.unlocked || id <= 0) continue;
        const master = toNum(land?.master_land_id);
        if (master && master !== id) continue;
        const phases = land?.plant?.phases;
        if (Array.isArray(phases) && phases.length > 0) return id;
    }
    return 0;
}

function extractFarmingSocialRewards(reply) {
    const list = Array.isArray(reply?.social_event_rewards) ? reply.social_event_rewards : [];
    const out = [];
    for (const entry of list) {
        if (Array.isArray(entry?.items)) {
            for (const item of entry.items) {
                out.push({ id: int64String(item?.id), count: int64String(item?.count) });
            }
        } else if (entry?.reward) {
            out.push({ id: int64String(entry.reward?.id), count: int64String(entry.reward?.count) });
        }
    }
    return out;
}

async function cleanSelfFarmPlacementItems(onlyItemId = 0) {
    const landsReply = await getAllLands();
    const events = summarizeFarmSocialEvents(buildFarmSocialEventDetails(landsReply));
    const scoped = onlyItemId > 0
        ? events.filter(event => Number(event.itemId) === onlyItemId)
        : events;
    const itemIds = [...new Set(
        scoped.map(event => Number(event.itemId)).filter(id => id > 0),
    )];
    if (itemIds.length === 0) return { cleanedItemIds: [], landId: 0, events, rewards: [] };
    const landId = pickCleanupLandId(landsReply?.lands || []);
    if (landId <= 0) {
        throw businessError('SELF_FARM_PLACEMENT_CLEANUP_UNSUPPORTED', '农场里当前没有可携带清理请求的作物地，暂时无法清掉已放置的互动道具');
    }
    const reply = await farming([landId], itemIds);
    const rewards = extractFarmingSocialRewards(reply);
    return { cleanedItemIds: itemIds, landId, events, rewards };
}

function currentAccountGid() {
    const state = getUserState() || {};
    return positiveDecimal(state.gid, 'SELF_INTERACTION_ACCOUNT_UNAVAILABLE', '当前账号 GID');
}

async function performFriendFarmInteractionItem(friendGidInput, itemIdInput, propagateErrors = false) {
    const friendGid = positiveDecimal(friendGidInput, 'INVALID_FRIEND_INTERACTION_GID', 'friendGid');
    const friendGidNumber = safePositiveNumber(friendGid, 'INVALID_FRIEND_INTERACTION_GID', 'friendGid');
    const itemId = safePositiveNumber(itemIdInput, 'INVALID_FRIEND_INTERACTION_ITEM_ID', 'itemId');
    const info = getItemById(itemId);
    if (!isFarmPlacementItemMetadata(info)) {
        throw businessError('FRIEND_INTERACTION_ITEM_UNSUPPORTED', '该物品不是可用于好友农场的特殊互动道具');
    }
    const stacks = await resolveUsableFarmStacks(itemId, info);
    const stack = stacks[0];
    const itemName = interactionItemName(itemId, info);

    const enterReply = await enterFriendFarm(friendGidNumber);
    const ownerName = String(enterReply?.basic?.remark || enterReply?.basic?.name || `GID:${friendGid}`);
    try {
        const actualGid = int64String(enterReply?.basic?.gid);
        if (actualGid !== '0' && actualGid !== friendGid) {
            throw businessError('FRIEND_INTERACTION_HOST_MISMATCH', '进入的好友农场与所选 GID 不一致');
        }
        try {
            await sendFarmItemUse(itemId, stack, friendGid);
        } catch (error) {
            if (propagateErrors) throw error;
            const limitReached = isInteractionLimitError(error);
            return {
                hostGid: friendGid,
                ownerName,
                itemId: String(itemId),
                itemName,
                targetKind: 'farm',
                protocol: 'item-use',
                successCount: 0,
                failureCount: 1,
                limitReached,
                items: (await getFriendInteractionItems()).items,
                message: limitReached
                    ? `${ownerName}的农场这类互动道具已达同时在场上限。好友农场只能由农场主本人点燃/清理，等对方处理后再放`
                    : String(error?.errorMessage || error?.message || `在${ownerName}的农场使用${itemName}失败`),
            };
        }
        return {
            hostGid: friendGid,
            ownerName,
            itemId: String(itemId),
            itemName,
            targetKind: 'farm',
            protocol: 'item-use',
            successCount: 1,
            failureCount: 0,
            limitReached: false,
            items: (await getFriendInteractionItems()).items,
            message: `已在好友农场使用 1 个${itemName}`,
        };
    } finally {
        await leaveFriendFarm(friendGidNumber);
    }
}

async function performSelfFarmPlacementItem(itemIdInput, propagateErrors = false, options = {}) {
    const hostGid = currentAccountGid();
    const itemId = safePositiveNumber(itemIdInput, 'INVALID_FRIEND_INTERACTION_ITEM_ID', 'itemId');
    const info = getItemById(itemId);
    if (!isSelfFarmPlacementItemMetadata(info)) {
        throw businessError('SELF_FARM_PLACEMENT_UNSUPPORTED', '该道具不能放置在自己的农场');
    }
    const cleanExisting = options?.cleanExisting === true;
    const autoRetryAfterClean = options?.autoRetryAfterClean !== false;
    const stacks = await resolveUsableFarmStacks(itemId, info);
    const stack = stacks[0];
    const itemName = interactionItemName(itemId, info);

    const existingBefore = await readSelfFarmPlacementSnapshot();
    let cleanedItemIds = [];
    let cleanupRewards = [];
    let cleanupError = '';

    const runCleanup = async () => {
        try {
            let outcome = await cleanSelfFarmPlacementItems(itemId);
            if (outcome.cleanedItemIds.length === 0) outcome = await cleanSelfFarmPlacementItems();
            cleanedItemIds = outcome.cleanedItemIds;
            cleanupRewards = outcome.rewards || [];
        } catch (error) {
            cleanupError = String(error?.message || '清理已放置道具失败');
            if (propagateErrors) throw error;
        }
    };

    if (cleanExisting && existingBefore.length > 0) await runCleanup();

    let lastError = null;
    let limitReached = false;
    const place = () => sendFarmItemUse(itemId, stack, hostGid);

    try {
        await place();
    } catch (error) {
        lastError = error;
        limitReached = isInteractionLimitError(error);
        if (limitReached && autoRetryAfterClean && cleanedItemIds.length === 0 && existingBefore.length > 0) {
            await runCleanup();
            if (cleanedItemIds.length > 0) {
                try {
                    await place();
                    lastError = null;
                } catch (retryError) {
                    lastError = retryError;
                    limitReached = isInteractionLimitError(retryError);
                }
            }
        }
    }

    const existingNames = existingBefore
        .map(event => String(event.itemName || event.itemId || '').trim())
        .filter(Boolean)
        .join('、');
    const existingSummary = existingBefore.length > 0
        ? `当前农场已有 ${existingBefore.length} 个互动道具${existingNames ? `（${existingNames}）` : ''}`
        : '';

    if (lastError) {
        if (propagateErrors) throw lastError;
        const message = limitReached
            ? `自己农场同类互动道具同时存在的数量已达上限${existingSummary ? `，${existingSummary}` : ''}。烟花桶需要农场主点燃后才会消失，请先点燃或清理农场里已放置的道具，再继续放置`
            : String(lastError?.errorMessage || lastError?.message || `放置${itemName}失败`);
        return {
            hostGid,
            ownerName: '我的农场',
            isSelf: true,
            itemId: String(itemId),
            itemName,
            targetKind: 'farm',
            protocol: 'item-use',
            successCount: 0,
            failureCount: 1,
            limitReached,
            existingSocialEvents: existingBefore,
            existingCount: existingBefore.length,
            cleanedItemIds,
            cleanupRewards,
            cleanupError,
            items: (await getSelfInteractionItems()).items,
            message,
        };
    }

    const experience = cleanupRewards
        .filter(reward => String(reward?.id || '') === '1101')
        .reduce((sum, reward) => sum + (Number(reward?.count) || 0), 0);
    const cleanedSummary = cleanedItemIds.length > 0
        ? `（先清理了${cleanedItemIds.map(id => ` ${interactionItemName(id, getItemById(id))}`).join('')}${experience > 0 ? `，获得 ${experience} 点经验` : ''}）`
        : '';
    return {
        hostGid,
        ownerName: '我的农场',
        isSelf: true,
        itemId: String(itemId),
        itemName,
        targetKind: 'farm',
        protocol: 'item-use',
        limitReached: false,
        successCount: 1,
        failureCount: 0,
        existingSocialEvents: existingBefore,
        existingCount: existingBefore.length,
        cleanedItemIds,
        cleanupRewards,
        cleanupError,
        items: (await getSelfInteractionItems()).items,
        message: `已在我的农场放置 1 个${itemName}${cleanedSummary}`,
    };
}

async function cleanOwnFarmPlacementItems(itemIdInput = 0) {
    const numeric = Number(itemIdInput) || 0;
    const onlyItemId = numeric > 0
        ? safePositiveNumber(numeric, 'INVALID_FRIEND_INTERACTION_ITEM_ID', 'itemId')
        : 0;
    const outcome = await cleanSelfFarmPlacementItems(onlyItemId);
    const experience = (Array.isArray(outcome.rewards) ? outcome.rewards : [])
        .filter(reward => String(reward?.id || '') === '1101')
        .reduce((sum, reward) => sum + (Number(reward?.count) || 0), 0);
    const remaining = Array.isArray(outcome.events)
        ? outcome.events.filter(event => !outcome.cleanedItemIds.includes(Number(event.itemId)))
        : [];
    return {
        isSelf: true,
        cleanedItemIds: outcome.cleanedItemIds,
        cleanedCount: outcome.cleanedItemIds.length,
        rewards: outcome.rewards || [],
        experience,
        socialEvents: remaining,
        message: outcome.cleanedItemIds.length > 0
            ? `已清理 ${outcome.cleanedItemIds.length} 种已放置的互动道具${experience > 0 ? `，获得 ${experience} 点经验` : ''}`
            : '自己农场当前没有已放置的互动道具',
    };
}

let mutationTail = Promise.resolve();

function serializeMutation(operation) {
    const run = mutationTail.then(operation, operation);
    mutationTail = run.then(() => undefined, () => undefined);
    return run;
}

function useFriendFarmInteractionItem(friendGidInput, itemIdInput, propagateErrors = false) {
    return serializeMutation(() => performFriendFarmInteractionItem(friendGidInput, itemIdInput, propagateErrors));
}

function useSelfFarmPlacementItem(itemIdInput, propagateErrors = false, options = {}) {
    return serializeMutation(() => performSelfFarmPlacementItem(itemIdInput, propagateErrors, options));
}

module.exports = {
    INTERACTION_LIMIT_ERROR_CODE,
    isInteractionLimitError,
    isFarmPlacementItemMetadata,
    isSelfFarmPlacementItemMetadata,
    getFriendInteractionItems,
    getSelfInteractionItems,
    useFriendFarmInteractionItem,
    useSelfFarmPlacementItem,
    cleanOwnFarmPlacementItems,
};
