const TRAFFIC_BUCKET_MS = 1000;
const TRAFFIC_RETENTION_MS = 120000;
const TRAFFIC_TOP_METHODS = 6;
const TRAFFIC_STATS_LOG_INTERVAL_MS = 60000;

const REQUEST_CLASS_LABEL = {
  critical: '关键',
  foreground: '前台',
  farm: '农场',
  friend: '好友',
  background: '后台',
};

const SEGMENT_SEP = ' · ';

function emptyBucket(sec) {
  return { sec, outbound: 0, responseIn: 0, pushIn: 0, byClass: new Map(), byMethod: new Map() };
}

function mergeCount(target, key, delta) {
  target.set(key, (target.get(key) || 0) + delta);
}

function createTrafficMeter() {
  const bucketCount = Math.max(2, Math.ceil(TRAFFIC_RETENTION_MS / TRAFFIC_BUCKET_MS));
  const buckets = [];
  for (let i = 0; i < bucketCount; i++) buckets.push(emptyBucket(-1));

  function bucketFor(now) {
    const sec = Math.floor(now / TRAFFIC_BUCKET_MS);
    const slot = buckets[sec % bucketCount];
    if (slot.sec !== sec) {
      slot.sec = sec;
      slot.outbound = 0;
      slot.responseIn = 0;
      slot.pushIn = 0;
      slot.byClass.clear();
      slot.byMethod.clear();
    }
    return slot;
  }

  function bump(map, key) {
    map.set(key, (map.get(key) || 0) + 1);
  }

  function recordOutbound(requestClass, methodName, now = Date.now()) {
    const bucket = bucketFor(now);
    bucket.outbound += 1;
    bump(bucket.byClass, String(requestClass || 'foreground'));
    bump(bucket.byMethod, String(methodName || 'unknown'));
  }

  function recordInbound(kind, now = Date.now()) {
    const bucket = bucketFor(now);
    if (kind === 'push') bucket.pushIn += 1;
    else bucket.responseIn += 1;
  }

  function reset(now = Date.now()) {
    const sec = Math.floor(now / TRAFFIC_BUCKET_MS);
    for (const bucket of buckets) {
      bucket.sec = sec - bucketCount;
      bucket.outbound = 0;
      bucket.responseIn = 0;
      bucket.pushIn = 0;
      bucket.byClass.clear();
      bucket.byMethod.clear();
    }
  }

  function snapshot(windowMs, now = Date.now()) {
    const winSec = Math.max(1, Math.min(bucketCount, Math.ceil(Math.max(0, Number(windowMs) || 0) / TRAFFIC_BUCKET_MS)));
    const endSec = Math.floor(now / TRAFFIC_BUCKET_MS);
    const startSec = endSec - winSec + 1;
    const byClass = new Map();
    const byMethod = new Map();
    let outbound = 0;
    let responseIn = 0;
    let pushIn = 0;
    let peakRps = 0;
    let peakSec = 0;
    let coveredSec = 0;
    for (let sec = startSec; sec <= endSec; sec++) {
      const bucket = buckets[((sec % bucketCount) + bucketCount) % bucketCount];
      if (bucket.sec !== sec) continue;
      coveredSec += 1;
      outbound += bucket.outbound;
      responseIn += bucket.responseIn;
      pushIn += bucket.pushIn;
      if (bucket.outbound > peakRps) {
        peakRps = bucket.outbound;
        peakSec = sec;
      }
      for (const [k, v] of bucket.byClass) mergeCount(byClass, k, v);
      for (const [k, v] of bucket.byMethod) mergeCount(byMethod, k, v);
    }
    return {
      windowMs: winSec * TRAFFIC_BUCKET_MS,
      outbound,
      responseIn,
      pushIn,
      avgRps: Math.round((outbound / winSec) * 100) / 100,
      peakRps,
      peakSec,
      coveredSec,
      byClass: [...byClass.entries()].sort((a, b) => b[1] - a[1]),
      topMethods: [...byMethod.entries()].sort((a, b) => b[1] - a[1]).slice(0, TRAFFIC_TOP_METHODS),
    };
  }

  function formatHeadline(s, now) {
    const peakAgeSec = s.peakRps > 0 ? Math.max(0, Math.floor(now / TRAFFIC_BUCKET_MS) - s.peakSec) : -1;
    return `速率 ${s.avgRps}/s`
      + `${SEGMENT_SEP}峰值 ${s.peakRps}/s${peakAgeSec >= 0 ? `(${peakAgeSec}s前)` : ''}`
      + `${SEGMENT_SEP}发 ${s.outbound} 收 ${s.responseIn + s.pushIn}（回包 ${s.responseIn} 推送 ${s.pushIn}）`;
  }

  function formatSummary(windowMs, now = Date.now()) {
    return formatHeadline(snapshot(windowMs, now), now);
  }

  function formatWindow(windowMs, now = Date.now()) {
    const s = snapshot(windowMs, now);
    const classes = s.byClass.map(([k, v]) => `${REQUEST_CLASS_LABEL[k] || k}${v}`).join(' ');
    const methods = s.topMethods.map(([k, v]) => (v > 1 ? `${k}×${v}` : k)).join(' ');
    const parts = [formatHeadline(s, now)];
    if (classes) parts.push(`班次 ${classes}`);
    if (methods) parts.push(`方法 ${methods}`);
    return parts.join(SEGMENT_SEP);
  }

  return { recordOutbound, recordInbound, reset, snapshot, formatSummary, formatWindow };
}

module.exports = {
  TRAFFIC_BUCKET_MS,
  TRAFFIC_RETENTION_MS,
  TRAFFIC_STATS_LOG_INTERVAL_MS,
  createTrafficMeter,
};
