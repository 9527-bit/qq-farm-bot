const DEFAULT_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 4000;

const entries = new Map();

function normalizeId(value) {
  const num = Number(value);
  return Number.isFinite(num) && num > 0 ? Math.trunc(num) : 0;
}

function keyOf(gid, landId) {
  return `${gid}:${landId}`;
}

function prune(nowMs) {
  for (const [key, entry] of entries) {
    if (entry.untilMs <= nowMs) entries.delete(key);
  }
  if (entries.size > MAX_ENTRIES) {
    const overflow = entries.size - MAX_ENTRIES;
    let removed = 0;
    for (const key of entries.keys()) {
      if (removed >= overflow) break;
      entries.delete(key);
      removed += 1;
    }
  }
}

function isStealLandCooling(gid, landId, plantId = 0, nowMs = Date.now()) {
  const gidNum = normalizeId(gid);
  const landNum = normalizeId(landId);
  if (gidNum <= 0 || landNum <= 0) return false;
  const entry = entries.get(keyOf(gidNum, landNum));
  if (!entry) return false;
  if (entry.untilMs <= nowMs) {
    entries.delete(keyOf(gidNum, landNum));
    return false;
  }
  const plantNum = normalizeId(plantId);
  if (entry.plantId > 0 && plantNum > 0 && entry.plantId !== plantNum) return false;
  return true;
}

function markStealLandGone(gid, landId, plantId = 0, ttlMs = DEFAULT_TTL_MS) {
  const gidNum = normalizeId(gid);
  const landNum = normalizeId(landId);
  if (gidNum <= 0 || landNum <= 0) return;
  const ttl = Number.isFinite(Number(ttlMs)) && Number(ttlMs) > 0 ? Math.trunc(Number(ttlMs)) : DEFAULT_TTL_MS;
  const nowMs = Date.now();
  entries.set(keyOf(gidNum, landNum), {
    untilMs: nowMs + ttl,
    plantId: normalizeId(plantId),
  });
  if (entries.size > MAX_ENTRIES) prune(nowMs);
}

function filterCoolingStealLands(gid, landIds, plantIdByLand = null) {
  const list = Array.isArray(landIds) ? landIds : [];
  if (list.length === 0) return [];
  const nowMs = Date.now();
  return list.filter((landId) => {
    const plantId = plantIdByLand ? Number(plantIdByLand.get(landId) || 0) : 0;
    return !isStealLandCooling(gid, landId, plantId, nowMs);
  });
}

function resetStealGoneCache() {
  entries.clear();
}

function getStealGoneCacheSize() {
  return entries.size;
}

module.exports = {
  isStealLandCooling,
  markStealLandGone,
  filterCoolingStealLands,
  resetStealGoneCache,
  getStealGoneCacheSize,
};
