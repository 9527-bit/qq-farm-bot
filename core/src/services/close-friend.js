/**
 * 密友（CloseFriendService）数据与写操作。
 */

const Long = require('long');
const { sendMsgAsync, networkEvents } = require('../utils/network');
const { types } = require('../utils/proto');
const { toNum, logWarn } = require('../utils/utils');
const {
    RELATION_CATALOG,
    RELATION_TYPE_NAMES,
    REMARK_CATALOG,
    getCloseFriendOptions,
} = require('../config/closeFriendOptions');

const WEEKLY_INTIMACY_LIMIT = 500;
const DEFAULT_RELATION_LEVEL = 1;
const RELATION_TYPE_CONFIRMED = RELATION_TYPE_NAMES;

const INTERACTION_EVENT_LABELS = {
    1: '亲密度等级提升',
};

const OVERVIEW_TTL_MS = 30_000;

let overviewCache = null;
let overviewInFlight = null;

function readVarint(buffer, start) {
    let value = 0;
    let shift = 0;
    let cursor = start;
    while (cursor < buffer.length) {
        const byte = buffer[cursor];
        cursor += 1;
        value += (byte & 0x7F) * (2 ** shift);
        if ((byte & 0x80) === 0) return { value, next: cursor };
        shift += 7;
        if (shift > 63) return null;
    }
    return null;
}

function asPrintable(bytes) {
    if (bytes.length === 0) return '';
    for (const byte of bytes) {
        if (byte < 0x20 || byte > 0x7E) return null;
    }
    return bytes.toString('latin1');
}

function describeWire(bytes, depth = 0) {
    if (depth > 6) return [];
    const fields = [];
    let cursor = 0;
    while (cursor < bytes.length) {
        const tag = readVarint(bytes, cursor);
        if (!tag) break;
        cursor = tag.next;
        const fieldNo = Math.floor(tag.value / 8);
        const wire = tag.value & 7;

        if (wire === 0) {
            const val = readVarint(bytes, cursor);
            if (!val) break;
            cursor = val.next;
            fields.push({ field: fieldNo, type: 'varint', value: val.value });
        } else if (wire === 1) {
            if (cursor + 8 > bytes.length) break;
            fields.push({ field: fieldNo, type: 'fixed64', hex: bytes.subarray(cursor, cursor + 8).toString('hex') });
            cursor += 8;
        } else if (wire === 5) {
            if (cursor + 4 > bytes.length) break;
            fields.push({ field: fieldNo, type: 'fixed32', hex: bytes.subarray(cursor, cursor + 4).toString('hex') });
            cursor += 4;
        } else if (wire === 2) {
            const len = readVarint(bytes, cursor);
            if (!len) break;
            const start = len.next;
            const size = len.value;
            if (size < 0 || start + size > bytes.length) break;
            const chunk = bytes.subarray(start, start + size);
            cursor = start + size;
            const text = asPrintable(chunk);
            if (text !== null && text.length > 0) {
                fields.push({ field: fieldNo, type: 'string', value: text });
                continue;
            }
            const nested = describeWire(chunk, depth + 1);
            if (nested.length > 0) fields.push({ field: fieldNo, type: 'message', fields: nested });
            else fields.push({ field: fieldNo, type: 'bytes', hex: chunk.toString('hex') });
        } else {
            break;
        }
    }
    return fields;
}

function num(value) {
    const n = toNum(value);
    return Number.isFinite(n) ? n : 0;
}

function avatarFrames(frames) {
    return (Array.isArray(frames) ? frames : []).map(frame => ({
        frameId: num(frame.frame_id),
        status: num(frame.status),
        equipped: num(frame.equipped),
        expireTime: num(frame.expire_time),
    }));
}

function relationName(type) {
    return RELATION_TYPE_CONFIRMED[type] || '';
}

function relationLevelOf(raw, relationType) {
    const level = num(raw.relation_level);
    if (level > 0) return level;
    return relationType > 0 ? DEFAULT_RELATION_LEVEL : 0;
}

function mapFriend(raw) {
    const relationType = num(raw.relation_type);
    const stats = raw.stats || {};
    return {
        gid: String(num(raw.gid) || ''),
        name: String(raw.name || ''),
        avatarUrl: String(raw.avatar_url || ''),
        level: num(raw.level),
        relationType,
        relationTypeName: relationName(relationType),
        relationLevel: relationLevelOf(raw, relationType),
        intimacy: num(raw.intimacy),
        intimacyNext: num(raw.intimacy_next),
        remark: String(raw.remark || ''),
        stats: {
            days: num(stats.days),
            stolenCrops: num(stats.stolen_crops),
            farmTended: num(stats.farm_tended),
            itemInteractions: num(stats.item_interactions),
        },
        avatarFrames: avatarFrames(raw.equip_avatar_frames),
    };
}

function mapApplication(raw) {
    const relationType = num(raw.relation_type);
    return {
        gid: String(num(raw.gid) || ''),
        name: String(raw.name || ''),
        avatarUrl: String(raw.avatar_url || ''),
        level: num(raw.level),
        relationType,
        relationTypeName: relationName(relationType),
        status: num(raw.status),
        unread: num(raw.unread) > 0,
        createdAt: num(raw.created_at),
        avatarFrames: avatarFrames(raw.equip_avatar_frames),
    };
}

function mapCandidate(raw) {
    return {
        gid: String(num(raw.gid) || ''),
        name: String(raw.name || ''),
        avatarUrl: String(raw.avatar_url || ''),
        level: num(raw.level),
        intimacy: num(raw.intimacy),
        avatarFrames: avatarFrames(raw.equip_avatar_frames),
    };
}

function mapInteraction(raw) {
    const friend = raw.friend || {};
    const relation = friend.relation || {};
    const relationType = num(relation.relation_type);
    const eventType = num(raw.event_type);
    return {
        gid: String(num(friend.gid) || ''),
        name: String(friend.name || ''),
        avatarUrl: String(friend.avatar_url || ''),
        level: num(friend.level),
        relationType,
        relationTypeName: relationName(relationType),
        relationLevel: relationLevelOf(relation, relationType),
        intimacy: num(relation.intimacy),
        eventType,
        eventLabel: INTERACTION_EVENT_LABELS[eventType] || '',
        createdAt: num(raw.created_at),
        avatarFrames: avatarFrames(friend.equip_avatar_frames),
    };
}

function requireType(name) {
    const type = types[name];
    if (!type) throw new Error(`密友协议类型未加载：${name}`);
    return type;
}

function encodeEmpty(typeName, payload = {}) {
    const type = requireType(typeName);
    return Buffer.from(type.encode(type.create(payload)).finish());
}

async function call(method, requestType, replyType) {
    const body = encodeEmpty(requestType);
    const { body: replyBody } = await sendMsgAsync('gamepb.closefriendpb.CloseFriendService', method, body);
    return {
        reply: requireType(replyType).decode(replyBody),
        hex: Buffer.from(replyBody).toString('hex'),
    };
}

const RELATION_TYPES = new Set(RELATION_CATALOG.map(item => item.type));
let mutationTail = Promise.resolve();

function serializeMutation(operation) {
    const run = mutationTail.then(operation, operation);
    mutationTail = run.then(() => undefined, () => undefined);
    return run;
}

function toGidLong(value) {
    const text = String(value ?? '').trim();
    if (!/^[1-9]\d*$/.test(text)) throw new Error('密友操作需要有效的 GID');
    return Long.fromString(text, false);
}

async function callWithPayload(method, requestType, replyType, payload) {
    const type = requireType(requestType);
    const body = Buffer.from(type.encode(type.create(payload)).finish());
    const { body: replyBody } = await sendMsgAsync('gamepb.closefriendpb.CloseFriendService', method, body);
    const reply = requireType(replyType).decode(replyBody);
    resetCloseFriendCache();
    return { reply, hex: Buffer.from(replyBody).toString('hex') };
}

function applyCloseFriend(gidInput, relationTypeInput = 3) {
    return serializeMutation(async () => {
        const gid = toGidLong(gidInput);
        const relationType = Number(relationTypeInput) || 3;
        if (!RELATION_TYPES.has(relationType)) throw new Error('关系类型只能是 1~4');
        const result = await callWithPayload(
            'ApplyCloseFriend',
            'ApplyCloseFriendRequest',
            'ApplyCloseFriendReply',
            { gid, relation_type: relationType },
        );
        return { ok: true, gid: String(gid), relationType, hex: result.hex };
    });
}

function acceptCloseFriend(gidInput) {
    return serializeMutation(async () => {
        const gid = toGidLong(gidInput);
        const result = await callWithPayload(
            'AcceptCloseFriend',
            'AcceptCloseFriendRequest',
            'AcceptCloseFriendReply',
            { gid },
        );
        return { ok: true, gid: String(gid), hex: result.hex };
    });
}

function rejectCloseFriend(gidInput) {
    return serializeMutation(async () => {
        const gid = toGidLong(gidInput);
        const result = await callWithPayload(
            'RejectCloseFriend',
            'RejectCloseFriendRequest',
            'RejectCloseFriendReply',
            { gid },
        );
        return { ok: true, gid: String(gid), hex: result.hex };
    });
}

function dissolveCloseFriend(gidInput) {
    return serializeMutation(async () => {
        const gid = toGidLong(gidInput);
        const result = await callWithPayload(
            'DissolveCloseFriend',
            'DissolveCloseFriendRequest',
            'DissolveCloseFriendReply',
            { gid },
        );
        return { ok: true, gid: String(gid), hex: result.hex };
    });
}

function setCloseFriendRemark(gidInput, remarkInput) {
    return serializeMutation(async () => {
        const gid = toGidLong(gidInput);
        const remark = String(remarkInput ?? '').slice(0, 32);
        const result = await callWithPayload(
            'SetCloseFriendRemark',
            'SetCloseFriendRemarkRequest',
            'SetCloseFriendRemarkReply',
            { gid, remark },
        );
        return { ok: true, gid: String(gid), remark, hex: result.hex };
    });
}

function claimCloseFriendReward(gidInput, eventTypeInput = 1) {
    return serializeMutation(async () => {
        const gid = toGidLong(gidInput);
        const eventType = Math.max(1, Number(eventTypeInput) || 1);
        const result = await callWithPayload(
            'ClaimCloseFriendReward',
            'ClaimCloseFriendRewardRequest',
            'ClaimCloseFriendRewardReply',
            { gid, page_index: 0, event_type: eventType },
        );
        return { ok: true, gid: String(gid), eventType, hex: result.hex };
    });
}

function markInteractionsViewed(pageInput = 1) {
    return serializeMutation(async () => {
        const page = Math.max(1, Number(pageInput) || 1);
        const result = await callWithPayload(
            'MarkCloseFriendInteractionsViewed',
            'MarkCloseFriendInteractionsViewedRequest',
            'MarkCloseFriendInteractionsViewedReply',
            { page },
        );
        return { ok: true, page, hex: result.hex };
    });
}

function markApplicationsViewed(gidsInput) {
    return serializeMutation(async () => {
        const list = Array.isArray(gidsInput) ? gidsInput : [gidsInput];
        if (list.length === 0) throw new Error('需要至少一个 GID');
        const gids = list.map(toGidLong);
        const result = await callWithPayload(
            'MarkCloseFriendApplicationsViewed',
            'MarkCloseFriendApplicationsViewedRequest',
            'MarkCloseFriendApplicationsViewedReply',
            { gids },
        );
        return { ok: true, gids: gids.map(gid => String(gid)), hex: result.hex };
    });
}

async function fetchWeeklyIntimacy(targetGid = 0, itemId = 0) {
    const gid = toGidLong(targetGid);
    const type = requireType('CheckIntimacyWeeklyLimitRequest');
    const body = Buffer.from(type.encode(type.create({
        gid,
        item_id: Math.max(0, Number(itemId) || 0),
    })).finish());
    const { body: replyBody } = await sendMsgAsync(
        'gamepb.closefriendpb.CloseFriendService',
        'CheckIntimacyWeeklyLimit',
        body,
    );
    const reply = requireType('CheckIntimacyWeeklyLimitReply').decode(replyBody);
    const hex = Buffer.from(replyBody).toString('hex');
    const remaining = num(reply.remaining);
    const limit = num(reply.limit) > 0 ? num(reply.limit) : WEEKLY_INTIMACY_LIMIT;
    return {
        uid: String(num(reply.uid) || ''),
        remaining,
        limit,
        gained: Math.max(0, limit - remaining),
        periodStart: num(reply.period_start),
        periodEnd: num(reply.period_end),
        flag: num(reply.flag),
        rawHex: hex,
    };
}

async function fetchFriends() {
    const { reply, hex } = await call('GetCloseFriends', 'GetCloseFriendsRequest', 'GetCloseFriendsReply');
    const list = (reply.friends || []).map(mapFriend);
    return { count: list.length, friends: list, page: num(reply.page), total: num(reply.total), rawHex: hex };
}

async function fetchApplications() {
    const { reply, hex } = await call('GetCloseFriendApplications', 'GetCloseFriendApplicationsRequest', 'GetCloseFriendApplicationsReply');
    const list = (reply.applications || []).map(mapApplication);
    return {
        count: list.length,
        applications: list,
        unreadCount: list.filter(item => item.unread).length,
        page: num(reply.page),
        total: num(reply.total),
        rawHex: hex,
    };
}

async function fetchCandidates() {
    const { reply, hex } = await call('GetCloseFriendCandidates', 'GetCloseFriendCandidatesRequest', 'GetCloseFriendCandidatesReply');
    const list = (reply.candidates || []).map(mapCandidate);
    return { count: list.length, candidates: list, rawHex: hex };
}

async function fetchInteractions() {
    const { reply, hex } = await call('GetCloseFriendInteractions', 'GetCloseFriendInteractionsRequest', 'GetCloseFriendInteractionsReply');
    const list = (reply.interactions || []).map(mapInteraction);
    return {
        count: list.length,
        interactions: list,
        page: num(reply.page),
        unread: num(reply.unread),
        rawHex: hex,
    };
}

async function getCloseFriendOverview(options = {}) {
    const now = Date.now();
    if (!options.force && overviewCache && now - overviewCache.at < OVERVIEW_TTL_MS) {
        return { ...overviewCache.value, cached: true };
    }
    if (overviewInFlight) return overviewInFlight;

    overviewInFlight = (async () => {
        const settle = async (name, task) => {
            try {
                return { name, ok: true, data: await task };
            } catch (error) {
                const message = String(error?.errorMessage || error?.message || '请求失败');
                logWarn('密友', `${name} 读取失败：${message}`, { module: 'close-friend', event: name, result: 'error' });
                return { name, ok: false, error: message };
            }
        };

        const [friends, applications, candidates, interactions] = await Promise.all([
            settle('friends', fetchFriends()),
            settle('applications', fetchApplications()),
            settle('candidates', fetchCandidates()),
            settle('interactions', fetchInteractions()),
        ]);

        const friendList = friends.ok ? (friends.data?.friends || []) : [];
        const weeklyResults = await Promise.all(friendList.slice(0, 8).map(async (friend) => {
            const res = await settle('weekly', fetchWeeklyIntimacy(friend.gid));
            return { gid: String(friend.gid), ...res };
        }));
        const weekly = weeklyResults[0] || { name: 'weekly', ok: true, data: null };
        const weeklies = weeklyResults
            .filter(item => item.ok && item.data)
            .map(item => ({ gid: item.gid, ...item.data }));
        const weeklyError = weeklyResults.length > 0 && weeklies.length === 0
            ? (weeklyResults.find(item => !item.ok)?.error || null)
            : null;

        const pick = item => item.data ?? null;
        const err = item => (item.ok ? null : item.error);

        const value = {
            weeklyLimit: WEEKLY_INTIMACY_LIMIT,
            weekly: pick(weekly),
            weeklyError,
            weeklies,
            weeklyGid: weeklyResults[0]?.gid ? String(weeklyResults[0].gid) : '',
            friends: pick(friends),
            friendsError: err(friends),
            applications: pick(applications),
            applicationsError: err(applications),
            candidates: pick(candidates),
            candidatesError: err(candidates),
            interactions: pick(interactions),
            interactionsError: err(interactions),
            fetchedAt: now,
            cached: false,
        };
        overviewCache = { at: now, value };
        return value;
    })();

    try {
        return await overviewInFlight;
    } finally {
        overviewInFlight = null;
    }
}

function resetCloseFriendCache() {
    overviewCache = null;
    overviewInFlight = null;
}

networkEvents.on('disconnected', resetCloseFriendCache);

module.exports = {
    WEEKLY_INTIMACY_LIMIT,
    RELATION_TYPE_CONFIRMED,
    RELATION_CATALOG,
    REMARK_CATALOG,
    getCloseFriendOptions,
    describeWire,
    fetchWeeklyIntimacy,
    fetchFriends,
    fetchApplications,
    fetchCandidates,
    fetchInteractions,
    getCloseFriendOverview,
    applyCloseFriend,
    acceptCloseFriend,
    rejectCloseFriend,
    dissolveCloseFriend,
    setCloseFriendRemark,
    claimCloseFriendReward,
    markInteractionsViewed,
    markApplicationsViewed,
    resetCloseFriendCache,
};
