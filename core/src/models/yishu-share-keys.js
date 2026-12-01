const fs = require('node:fs');
const path = require('node:path');
const { getDataFile } = require('../config/runtime-paths');
const { readJsonFile, writeJsonFileAtomic } = require('../services/json-db');

const SHARE_KEY_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const HEX_KEY_PATTERN = /^[0-9a-f]{32}$/i;

function getYishuShareKeysDir() {
    return getDataFile('yishu_share_keys');
}

function ensureYishuShareKeysDir() {
    const dir = getYishuShareKeysDir();
    if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
    }
    return dir;
}

function shareKeyFile(gid) {
    const safe = String(gid || '').replace(/[^\w-]/g, '_');
    return path.join(ensureYishuShareKeysDir(), `${safe}.json`);
}

/**
 * 把任意来源（分享链接、手填、抓包）里的标识规范化成 UUID 形式。
 * 接受带连字符的 UUID、32 位裸十六进制，以及含 share_key 的整条链接/文本。
 */
function normalizeShareKey(input) {
    const text = String(input || '').trim();
    if (!text) return '';
    const uuid = text.match(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i);
    if (uuid) return uuid[0].toLowerCase();
    const hex = text.match(/[0-9a-f]{32}/i);
    if (hex && HEX_KEY_PATTERN.test(hex[0])) {
        const raw = hex[0].toLowerCase();
        return `${raw.slice(0, 8)}-${raw.slice(8, 12)}-${raw.slice(12, 16)}-${raw.slice(16, 20)}-${raw.slice(20)}`;
    }
    return '';
}

function isValidShareKey(value) {
    return SHARE_KEY_PATTERN.test(String(value || ''));
}

function readYishuShareKey(gid) {
    const id = String(gid || '').trim();
    if (!id) return null;
    try {
        const file = shareKeyFile(id);
        if (!fs.existsSync(file)) return null;
        const data = readJsonFile(file, null);
        const shareKey = normalizeShareKey(data?.shareKey);
        if (!shareKey) return null;
        return {
            gid: id,
            shareKey,
            activityId: String(data?.activityId || ''),
            dateKey: String(data?.dateKey || ''),
            source: String(data?.source || 'share'),
            updatedAt: Number(data?.updatedAt) || 0,
        };
    } catch {
        return null;
    }
}

function findYishuShareKey(gid, dateKey) {
    const entry = readYishuShareKey(gid);
    if (!entry) return null;
    if (dateKey && entry.dateKey && entry.dateKey !== dateKey) return null;
    return { shareKey: entry.shareKey, activityId: entry.activityId };
}

function writeYishuShareKey(gid, input) {
    const id = String(gid || '').trim();
    const shareKey = normalizeShareKey(input?.shareKey);
    if (!id || !shareKey) return false;
    try {
        writeJsonFileAtomic(shareKeyFile(id), {
            shareKey,
            activityId: String(input?.activityId || ''),
            dateKey: String(input?.dateKey || ''),
            source: String(input?.source || 'share'),
            updatedAt: Date.now(),
        });
        return true;
    } catch {
        return false;
    }
}

function listYishuShareKeys() {
    const result = new Map();
    try {
        const dir = ensureYishuShareKeysDir();
        for (const file of fs.readdirSync(dir)) {
            if (!/\.json$/i.test(file)) continue;
            const entry = readYishuShareKey(file.replace(/\.json$/i, ''));
            if (entry) {
                result.set(entry.gid, {
                    shareKey: entry.shareKey,
                    activityId: entry.activityId,
                    dateKey: entry.dateKey,
                    source: entry.source,
                });
            }
        }
    } catch {
        // 目录不存在就当作没有任何标识
    }
    return result;
}

function removeYishuShareKey(gid) {
    const id = String(gid || '').trim();
    if (!id) return false;
    try {
        const file = shareKeyFile(id);
        if (!fs.existsSync(file)) return false;
        fs.unlinkSync(file);
        return true;
    } catch {
        return false;
    }
}

module.exports = {
    getYishuShareKeysDir,
    ensureYishuShareKeysDir,
    normalizeShareKey,
    isValidShareKey,
    readYishuShareKey,
    findYishuShareKey,
    writeYishuShareKey,
    listYishuShareKeys,
    removeYishuShareKey,
};
