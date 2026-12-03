const activity = require('../services/activity');
const {
  getActivityUpdateState,
  runActivityUpdateScan,
  startActivityUpdateMonitor,
} = require('../services/activity-update-monitor');
const {
  findSourceAsset,
  resolveActivityCardImages,
  resolveActivityCdnImages,
} = require('../services/activity-cdn-resolver');

const MIN_EPOCH_TIMESTAMP_SEC = 1_000_000_000;

function isActivityEnded(item, nowSec = Math.floor(Date.now() / 1000)) {
  const endTime = Number(item?.endTime ?? item?.end_time ?? 0);
  return Number.isFinite(endTime) && endTime >= MIN_EPOCH_TIMESTAMP_SEC && endTime < nowSec;
}

function collectActivityEndTimes({ activities = [], activityWindows = [], groups = [] } = {}) {
  const endTimeById = new Map();
  const record = (id, endTime) => {
    const numId = Number(id);
    const numEnd = Number(endTime);
    if (!Number.isFinite(numId) || numId <= 0 || !Number.isFinite(numEnd) || numEnd < MIN_EPOCH_TIMESTAMP_SEC) return;
    const prev = endTimeById.get(numId) || 0;
    if (numEnd > prev) endTimeById.set(numId, numEnd);
  };
  const visitNode = (node, inheritedEnd = 0) => {
    if (!node || typeof node !== 'object') return;
    const ownEnd = Number(node.endTime ?? node.end_time ?? 0);
    const effectiveEnd = ownEnd >= MIN_EPOCH_TIMESTAMP_SEC ? ownEnd : inheritedEnd;
    record(node.id, effectiveEnd);
    for (const child of node.children || []) visitNode(child, effectiveEnd);
  };
  for (const item of activityWindows || []) record(item?.id, item?.endTime ?? item?.end_time);
  for (const item of activities || []) record(item?.id, item?.endTime ?? item?.end_time);
  for (const item of activities || []) {
    const id = Number(item?.id);
    const parentEnd = endTimeById.get(Number(item?.parentId));
    if (id > 0 && !endTimeById.has(id) && parentEnd) record(id, parentEnd);
  }
  for (const group of groups || []) visitNode(group, endTimeById.get(Number(group?.id)) || 0);
  return endTimeById;
}

function findUnknownActivities(activities, knownIds, options = {}) {
  const known = new Set((knownIds || []).map(Number));
  const ignoreEnded = options.ignoreEnded !== false;
  const nowSec = Number.isFinite(Number(options.nowSec)) ? Number(options.nowSec) : Math.floor(Date.now() / 1000);
  const endTimeById = options.endTimeById instanceof Map ? options.endTimeById : null;
  return (activities || []).filter(item => {
    const id = Number(item?.id);
    if (!Number.isFinite(id) || id <= 0 || known.has(id)) return false;
    if (ignoreEnded) {
      if (isActivityEnded(item, nowSec)) return false;
      const mappedEnd = endTimeById ? endTimeById.get(id) : 0;
      if (mappedEnd && mappedEnd >= MIN_EPOCH_TIMESTAMP_SEC && mappedEnd < nowSec) return false;
    }
    return true;
  });
}

function buildKnownActivityIds() {
  return [
    ...new Set([
      ...Object.entries(activity)
        .filter(([key, value]) => (key.endsWith('_ACTIVITY_ID') || key.endsWith('_GROUP_ID')) && Number.isFinite(Number(value)))
        .map(([, value]) => Number(value)),
      2026091000,
      2026091001,
      2026110100,
      2026110101,
      2026110102,
      2026110103,
      2026110104,
      2026111700,
      2026111702,
      2026111703,
      2026111704,
      2026111705,
      2026111707,
      2026111708,
      2026111709,
    ]),
  ];
}

function registerAdminActivityUpdateRoutes({ app, provider, requireAdminToken }) {
  const knownActivityIds = buildKnownActivityIds();
  const buildDateProbeIds = (days = 3, slots = 10) => {
    const ids = [];
    const now = new Date();
    for (let offset = 0; offset <= days; offset += 1) {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() + offset);
      const prefix = `${date.getFullYear()}${String(date.getMonth() + 1).padStart(2, '0')}${String(date.getDate()).padStart(2, '0')}`;
      for (let slot = 0; slot < slots; slot += 1) ids.push(Number(`${prefix}${String(slot).padStart(2, '0')}`));
    }
    return ids;
  };
  const scanOnlineActivities = async (knownIds, localReport = null) => {
    const accounts = provider.getAccounts()?.accounts || [];
    const account = accounts.find((item) => {
      if (!item.running || !provider.isAccountRunning(item.id)) return false;
      const status = provider.getStatus(item.id);
      return !!status?.connection?.connected;
    });
    if (!account) {
      return {
        available: false,
        error: '没有已连接账号，暂时无法调用 ActivityService.List',
        activities: [],
        activityWindows: [],
        groups: [],
        unknownActivityIds: [],
      };
    }

    const discovery = await provider.getActivityDiscoverySnapshot(account.id);
    const activities = discovery.activities || [];
    const activityWindows = discovery.activityWindows || [];
    const nowSec = Math.floor(Date.now() / 1000);
    const endTimeById = collectActivityEndTimes({ activities, activityWindows });
    const known = new Set((knownIds || []).map(Number));
    const unknown = findUnknownActivities(activities, knownIds, { nowSec, endTimeById });
    const unknownWindows = findUnknownActivities(activityWindows, knownIds, { nowSec, endTimeById });
    const groups = [];
    for (const item of unknown.slice(0, 20)) {
      try {
        groups.push(await provider.getActivityGroupSnapshot(account.id, item.id, ''));
      } catch (error) {
        groups.push({ id: item.id, title: item.title, error: error.message || String(error) });
      }
    }
    const listedIds = new Set(activities.map(item => Number(item.id)));
    const probeIds = [...new Set([
      ...buildDateProbeIds(),
      ...(localReport?.unknownActivityIds || []).map(Number),
    ])].filter(id => id > 0 && !known.has(id) && !listedIds.has(id));
    const probeGroups = [];
    for (const id of probeIds.slice(0, 50)) {
      try {
        const snapshot = await provider.getActivityGroupSnapshot(account.id, id, '');
        if (Number(snapshot?.id) === id && (snapshot.title || snapshot.children?.length)) {
          probeGroups.push({ ...snapshot, discoverySource: 'GetGroup probe' });
        }
      } catch {
        // 未发布 ID 返回业务错误属于正常探测结果。
      }
    }
    const probeById = new Map(probeGroups.map(item => [Number(item.id), { ...item, children: [...(item.children || [])] }]));
    const probeRoots = [];
    for (const item of probeById.values()) {
      const parent = probeById.get(Number(item.parentId));
      if (parent) {
        if (!parent.children.some(child => Number(child.id) === Number(item.id))) parent.children.push(item);
      } else {
        probeRoots.push(item);
      }
    }
    groups.push(...probeRoots);
    const directoryGroups = [];
    const resolvedGroupIds = new Set(groups.map(item => Number(item?.id)));
    for (const item of activityWindows.slice(0, 60)) {
      const id = Number(item?.id);
      if (!id || resolvedGroupIds.has(id)) continue;
      try {
        const snapshot = await provider.getActivityGroupSnapshot(account.id, id, '');
        if (snapshot?.id) {
          directoryGroups.push(snapshot);
          resolvedGroupIds.add(id);
        }
      } catch {
        // 历史活动可能已无法通过 GetGroup 读取，保留无图卡片回退样式。
      }
    }
    const activeProbeRoots = probeRoots.filter(item => !isActivityEnded(item, nowSec));
    const finalEndTimeById = collectActivityEndTimes({ activities, activityWindows, groups });
    const unknownIds = [...new Set([
      ...unknown.map(item => Number(item.id)),
      ...unknownWindows.map(item => Number(item.id)),
      ...activeProbeRoots.map(item => Number(item.id)),
    ])].filter((id) => {
      if (known.has(id)) return false;
      const endTime = finalEndTimeById.get(id) || 0;
      return !(endTime >= MIN_EPOCH_TIMESTAMP_SEC && endTime < nowSec);
    });
    let officialCardImages = new Map();
    try {
      await resolveActivityCdnImages({ activities, groups, directoryGroups });
      officialCardImages = await resolveActivityCardImages(activityWindows);
    } catch (error) {
      console.warn(`[活动更新] CDN 图片解析失败: ${error.message}`);
    }
    const enrichedActivityWindows = activityWindows.map(item => ({
      ...item,
      imageUrl: officialCardImages.get(Number(item.id))
        || '',
    }));
    return {
      available: true,
      accountName: account.name || account.nick || '在线账号',
      scannedAt: Date.now(),
      activities,
      activityWindows: enrichedActivityWindows,
      groups,
      probes: {
        attempted: probeIds.slice(0, 50).length,
        matched: probeGroups.length,
        activityGroups: probeRoots.length,
      },
      unknownActivityIds: unknownIds,
    };
  };
  startActivityUpdateMonitor({
    knownActivityIds,
    onlineScanner: scanOnlineActivities,
    localScanEnabled: String(process.env.ACTIVITY_LOCAL_SCAN_ENABLED || '').toLowerCase() === 'true',
  });

  app.get('/api/activity/source-asset/:bundle/:filename', (req, res) => {
    const sourceFile = findSourceAsset(req.params.bundle, req.params.filename);
    if (!sourceFile) return res.sendStatus(404);
    res.setHeader('Cache-Control', 'private, max-age=3600');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return res.sendFile(sourceFile);
  });

  app.get('/api/activity/update/status', requireAdminToken, (req, res) => {
    res.json({ ok: true, ...getActivityUpdateState() });
  });

  app.get('/api/activity/directory', (req, res) => {
    const state = getActivityUpdateState();
    const online = state.report?.online;
    res.json({
      ok: true,
      scannedAt: online?.scannedAt || state.report?.scannedAt || 0,
      activities: online?.activities || [],
      activityWindows: online?.activityWindows || [],
      groups: online?.groups || [],
      unknownActivityIds: online?.unknownActivityIds || [],
    });
  });

  app.post('/api/activity/update/scan', requireAdminToken, async (req, res) => {
    try {
      const report = await runActivityUpdateScan();
      res.json({ ok: true, report, ...getActivityUpdateState() });
    } catch (error) {
      res.status(500).json({ ok: false, error: error.message || '活动更新扫描失败' });
    }
  });
}

module.exports = {
  buildKnownActivityIds,
  collectActivityEndTimes,
  findUnknownActivities,
  isActivityEnded,
  registerAdminActivityUpdateRoutes,
};
