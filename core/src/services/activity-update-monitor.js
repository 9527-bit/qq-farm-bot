const fs = require('node:fs');
const { getDataFile } = require('../config/runtime-paths');
const { scanActivityUpdates } = require('./activity-update-scanner');

const DEFAULT_INTERVAL_MS = 3 * 60 * 60 * 1000;
const MIN_INTERVAL_MS = 60 * 1000;
const MIN_EPOCH_TIMESTAMP_SEC = 1_000_000_000;
const STATE_FILE = getDataFile('activity-update-report.json');

let timer = null;
let running = false;
let report = null;
let knownActivityIds = [];
let intervalMs = DEFAULT_INTERVAL_MS;
let nextScanAt = 0;
let onlineScanner = null;
let localScanEnabled = false;

function emptyLocalReport() {
  return {
    scannedAt: Date.now(),
    appId: '1112386029',
    source: null,
    candidateCount: 0,
    incompleteCandidates: [],
    detectedActivityIds: [],
    unknownActivityIds: [],
    caches: [],
    warnings: [],
    localScanEnabled: false,
  };
}

function readSavedReport() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
  } catch {
    return null;
  }
}

function writeSavedReport(value) {
  try {
    fs.mkdirSync(require('node:path').dirname(STATE_FILE), { recursive: true });
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(value, null, 2)}\n`);
  } catch (error) {
    console.warn(`[活动更新] 保存分析结果失败: ${error.message}`);
  }
}

function collectOnlineEndTimes(online) {
  const endTimeById = new Map();
  if (!online || typeof online !== 'object') return endTimeById;
  const record = (id, endTime) => {
    const numId = Number(id);
    const numEnd = Number(endTime);
    if (!Number.isFinite(numId) || numId <= 0 || !Number.isFinite(numEnd) || numEnd < MIN_EPOCH_TIMESTAMP_SEC) return;
    const prev = endTimeById.get(numId) || 0;
    if (numEnd > prev) endTimeById.set(numId, numEnd);
  };
  const visit = (node, inheritedEnd = 0) => {
    if (!node || typeof node !== 'object') return;
    const ownEnd = Number(node.endTime ?? node.end_time ?? 0);
    const effectiveEnd = ownEnd >= MIN_EPOCH_TIMESTAMP_SEC ? ownEnd : inheritedEnd;
    record(node.id, effectiveEnd);
    for (const child of node.children || []) visit(child, effectiveEnd);
  };
  for (const item of online.activityWindows || []) record(item?.id, item?.endTime ?? item?.end_time);
  for (const item of online.activities || []) record(item?.id, item?.endTime ?? item?.end_time);
  for (const item of online.activities || []) {
    const id = Number(item?.id);
    const parentEnd = endTimeById.get(Number(item?.parentId));
    if (id > 0 && !endTimeById.has(id) && parentEnd) record(id, parentEnd);
  }
  for (const group of online.groups || []) visit(group, endTimeById.get(Number(group?.id)) || 0);
  return endTimeById;
}

function collectLiveActivityIds(online) {
  const liveIds = new Set();
  if (!online || typeof online !== 'object') return liveIds;
  for (const item of online.activities || []) {
    const id = Number(item?.id);
    if (Number.isFinite(id) && id > 0) liveIds.add(id);
  }
  const visitGroup = (node) => {
    if (!node || typeof node !== 'object') return;
    const id = Number(node.id);
    const hasDetails = Boolean(node.children?.length || node.payload || node.discoverySource === 'GetGroup probe');
    if (Number.isFinite(id) && id > 0 && hasDetails) liveIds.add(id);
    for (const child of node.children || []) visitGroup(child);
  };
  for (const group of online.groups || []) visitGroup(group);
  return liveIds;
}

function filterActiveUnknownIds(ids, online, knownIds = [], nowSec = Math.floor(Date.now() / 1000)) {
  const known = new Set((knownIds || []).map(Number));
  const endTimeById = collectOnlineEndTimes(online);
  const liveIds = collectLiveActivityIds(online);
  const hasLiveSnapshot = liveIds.size > 0;
  return [...new Set((ids || []).map(Number))]
    .filter((id) => {
      if (!Number.isFinite(id) || id <= 0 || known.has(id)) return false;
      if (hasLiveSnapshot && !liveIds.has(id)) return false;
      const endTime = endTimeById.get(id) || 0;
      return !(endTime >= MIN_EPOCH_TIMESTAMP_SEC && endTime < nowSec);
    })
    .sort((a, b) => b - a);
}

function buildCandidateGroups(candidateIds) {
  const groups = new Map();
  for (const id of candidateIds) {
    const date = String(id).slice(0, 8);
    const items = groups.get(date) || [];
    items.push(id);
    groups.set(date, items);
  }
  return [...groups.entries()].map(([date, ids]) => ({ date, ids }));
}

function pruneReportUnknownActivities(targetReport, knownIds = knownActivityIds, nowSec = Math.floor(Date.now() / 1000)) {
  if (!targetReport || typeof targetReport !== 'object') return targetReport;
  const online = targetReport.online || null;
  const rawIds = online?.unknownActivityIds || targetReport.unknownActivityIds || [];
  const candidateIds = filterActiveUnknownIds(rawIds, online, knownIds, nowSec);
  const nextOnline = online ? { ...online, unknownActivityIds: candidateIds } : online;
  return {
    ...targetReport,
    status: !targetReport.source && !nextOnline?.available
      ? 'unavailable'
      : candidateIds.length ? 'update-found' : 'up-to-date',
    unknownActivityIds: candidateIds,
    online: nextOnline,
    analysis: {
      ...(targetReport.analysis || {}),
      candidateGroups: buildCandidateGroups(candidateIds),
      requiresProtocolSample: candidateIds.length > 0,
      safeToAutoApply: false,
      summary: candidateIds.length
        ? `发现 ${candidateIds.length} 个候选活动 ID，已自动读取在线活动列表和只读活动分组`
        : nextOnline?.available
          ? '在线活动列表未发现尚未登记的新活动'
          : '在线分析等待已连接账号',
    },
  };
}

function analyzeReport(scanned, previous, online = null, options = {}) {
  // 服务刚启动时账号通常尚未连接。此时保留上次成功的在线目录，避免一次
  // “暂不可用”扫描把已经持久化的活动、分组和历史时间窗全部清空。
  const previousOnline = previous?.online;
  const hasPreviousOnlineSnapshot = previousOnline?.available
    || previousOnline?.stale && (
      previousOnline.activities?.length
      || previousOnline.activityWindows?.length
      || previousOnline.groups?.length
    );
  const effectiveOnline = online?.available === false && hasPreviousOnlineSnapshot
    ? {
        ...previousOnline,
        available: false,
        error: online.error || '在线扫描暂不可用',
        stale: true,
        lastSuccessfulScannedAt: previousOnline.lastSuccessfulScannedAt || previousOnline.scannedAt || 0,
      }
    : online;
  // 正式候选必须得到在线接口确认，并实时剔除已适配或已过期的历史活动。
  const nowSec = Number.isFinite(Number(options.nowSec)) ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const activeKnownIds = Array.isArray(options.knownActivityIds) ? options.knownActivityIds : knownActivityIds;
  const candidateIds = filterActiveUnknownIds(effectiveOnline?.unknownActivityIds || [], effectiveOnline, activeKnownIds, nowSec);
  const normalizedOnline = effectiveOnline
    ? { ...effectiveOnline, unknownActivityIds: candidateIds }
    : effectiveOnline;
  const previousVersion = previous?.source?.version || '';
  return {
    ...scanned,
    status: !scanned.source && !normalizedOnline?.available
      ? 'unavailable'
      : candidateIds.length ? 'update-found' : 'up-to-date',
    unknownActivityIds: candidateIds,
    online: normalizedOnline,
    localEvidence: {
      enabled: scanned.localScanEnabled === true,
      unknownActivityIds: scanned.unknownActivityIds || [],
      detectedActivityIds: scanned.detectedActivityIds || [],
      source: scanned.source || null,
      caches: scanned.caches || [],
      warnings: scanned.warnings || [],
    },
    sourceChanged: !!previousVersion && previousVersion !== scanned.source?.version,
    previousSourceVersion: previousVersion || null,
    analysis: {
      candidateGroups: buildCandidateGroups(candidateIds),
      requiresProtocolSample: candidateIds.length > 0,
      safeToAutoApply: false,
      summary: candidateIds.length
        ? `发现 ${candidateIds.length} 个候选活动 ID，已自动读取在线活动列表和只读活动分组`
        : normalizedOnline?.available
          ? '在线活动列表未发现尚未登记的新活动'
          : '在线分析等待已连接账号',
    },
  };
}

async function runActivityUpdateScan() {
  if (running) return report;
  running = true;
  try {
    const previous = report || readSavedReport();
    const scanned = localScanEnabled
      ? { ...scanActivityUpdates({ knownActivityIds }), localScanEnabled: true }
      : emptyLocalReport();
    let online = null;
    if (typeof onlineScanner === 'function') {
      try {
        online = await onlineScanner(knownActivityIds, scanned);
      } catch (error) {
        online = { available: false, error: error.message || String(error), activities: [], groups: [], unknownActivityIds: [] };
      }
    }
    report = analyzeReport(scanned, previous, online);
    writeSavedReport(report);
    return report;
  } finally {
    running = false;
    nextScanAt = Date.now() + intervalMs;
  }
}

function scheduleNextScan() {
  if (timer) clearTimeout(timer);
  nextScanAt = Date.now() + intervalMs;
  timer = setTimeout(async () => {
    try {
      await runActivityUpdateScan();
    } catch (error) {
      console.warn(`[活动更新] 定时分析失败: ${error.message}`);
    } finally {
      scheduleNextScan();
    }
  }, intervalMs);
  timer.unref?.();
}

function startActivityUpdateMonitor(options = {}) {
  knownActivityIds = (options.knownActivityIds || []).map(Number);
  onlineScanner = typeof options.onlineScanner === 'function' ? options.onlineScanner : null;
  localScanEnabled = options.localScanEnabled === true
    || String(process.env.ACTIVITY_LOCAL_SCAN_ENABLED || '').toLowerCase() === 'true';
  intervalMs = Math.max(MIN_INTERVAL_MS, Number(options.intervalMs) || Number(process.env.ACTIVITY_UPDATE_INTERVAL_MS) || DEFAULT_INTERVAL_MS);
  report = report || readSavedReport();
  scheduleNextScan();
  setImmediate(() => runActivityUpdateScan().catch(error => {
    console.warn(`[活动更新] 初始分析失败: ${error.message}`);
  }));
}

function getActivityUpdateState() {
  const current = report || readSavedReport();
  return {
    running,
    intervalMs,
    nextScanAt,
    report: pruneReportUnknownActivities(current, knownActivityIds),
  };
}

module.exports = {
  DEFAULT_INTERVAL_MS,
  analyzeReport,
  filterActiveUnknownIds,
  getActivityUpdateState,
  pruneReportUnknownActivities,
  runActivityUpdateScan,
  startActivityUpdateMonitor,
};
