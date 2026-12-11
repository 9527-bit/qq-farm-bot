/**
 * 好友成熟观测缓存 —— 记录每位好友「首次观测到可偷」的时刻，供「成熟后延迟 N 分钟才偷」判定。
 */

const crypto = require('node:crypto');
const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('./json-db');
const { toNum, getServerTimeSec, logWarn } = require('../utils/utils');

const CACHE_VERSION = 1;

let entries = null;
let pendingFlush = false;

function normalizeId(value) {
    const num = Number(toNum(value));
    return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function getCacheFile() {
    const accountId = String(process.env.FARM_ACCOUNT_ID || 'default');
    const token = crypto.createHash('sha256').update(accountId, 'utf8').digest('hex');
    return getDataFile(`friend-steal-ripe-${token}.json`);
}

function getDelaySec() {
    try {
        const { getStealMatureDelayMinutes } = require('../models/store');
        const minutes = Number(getStealMatureDelayMinutes(process.env.FARM_ACCOUNT_ID || ''));
        return Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes) * 60 : 0;
    } catch {
        return 0;
    }
}

function loadCache() {
    if (entries) return entries;
    const loaded = new Map();
    const delaySec = getDelaySec();
    const nowSec = getServerTimeSec();
    try {
        const state = readJsonFile(getCacheFile(), () => ({}));
        if (Number(state?.version) === CACHE_VERSION) {
            const raw = state?.entries;
            if (raw && typeof raw === 'object') {
                for (const [key, value] of Object.entries(raw)) {
                    const gid = normalizeId(key);
                    if (gid <= 0) continue;
                    const firstRipeSeenSec = toNum(value?.firstRipeSeenSec);
                    const cropKey = toNum(value?.cropKey);
                    if (firstRipeSeenSec > 0 && nowSec - firstRipeSeenSec >= delaySec) continue;
                    loaded.set(gid, { cropKey, firstRipeSeenSec: firstRipeSeenSec > 0 ? firstRipeSeenSec : 0 });
                }
            }
        }
    } catch (e) {
        logWarn('好友', `读取好友成熟观测缓存失败，按空状态处理: ${e.message}`);
    }
    entries = loaded;
    return entries;
}

function flushCache() {
    const store = loadCache();
    const payload = {};
    for (const [gid, entry] of store) payload[String(gid)] = entry;
    try {
        writeJsonFileAtomic(getCacheFile(), {
            version: CACHE_VERSION,
            entries: payload,
        });
        pendingFlush = false;
    } catch (e) {
        pendingFlush = true;
        logWarn('好友', `保存好友成熟观测缓存失败: ${e.message}`);
    }
}

function observeFriendStealRipe(_accountId, friends, nowSec) {
    const store = loadCache();
    const now = toNum(nowSec);
    const list = Array.isArray(friends) ? friends : [];
    let changed = false;

    for (const friend of list) {
        const gid = normalizeId(friend && friend.gid);
        if (gid <= 0) continue;
        const plant = friend && friend.plant;
        const stealNum = plant ? toNum(plant.steal_plant_num) : 0;
        const cropKey = plant ? toNum(plant.ripe_fruit_id) : 0;
        const prev = store.get(gid);

        if (stealNum > 0) {
            if (!prev || prev.cropKey !== cropKey || prev.firstRipeSeenSec <= 0) {
                store.set(gid, { cropKey, firstRipeSeenSec: now });
                changed = true;
            }
        } else if (prev && (prev.firstRipeSeenSec !== 0 || prev.cropKey !== cropKey)) {
            store.set(gid, { cropKey, firstRipeSeenSec: 0 });
            changed = true;
        }
    }

    if (changed || pendingFlush) {
        flushCache();
    }
}

function resolveFriendStealRipe(gid) {
    const id = normalizeId(gid);
    if (id <= 0) return null;
    const entry = loadCache().get(id);
    if (!entry) return null;
    return { cropKey: entry.cropKey, firstRipeSeenSec: entry.firstRipeSeenSec };
}

function resetFriendStealRipeCacheMemory() {
    entries = null;
    pendingFlush = false;
}

module.exports = {
    observeFriendStealRipe,
    resolveFriendStealRipe,
    resetFriendStealRipeCacheMemory,
};
