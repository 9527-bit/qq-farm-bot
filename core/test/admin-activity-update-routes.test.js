const assert = require('node:assert/strict');
const test = require('node:test');
const {
  buildKnownActivityIds,
  collectActivityEndTimes,
  findUnknownActivities,
} = require('../src/controllers/admin-activity-update-routes');

test('在线活动分析检查所有未登记 ID，不依赖 ID 大于最大已知值', () => {
  const activities = [
    { id: 2026070300, title: '较小 ID 的新活动' },
    { id: 2026081802, title: '已知活动' },
    { id: 2026081900, title: '较大 ID 的新活动' },
  ];

  assert.deepEqual(
    findUnknownActivities(activities, [2026081802]),
    [activities[0], activities[2]],
  );
});

test('已适配活动的组 ID 与赛季 ID 均应被识别为已知活动，避免误报红点', () => {
  const activity = require('../src/services/activity');
  const knownIds = new Set([
    ...Object.entries(activity)
      .filter(([key, value]) => (key.endsWith('_ACTIVITY_ID') || key.endsWith('_GROUP_ID')) && Number.isFinite(Number(value)))
      .map(([, value]) => Number(value)),
    2026091000,
    2026091001,
  ]);

  const activeActivities = [
    { id: 2026092400, title: '秋祈良愿组' },
    { id: 2026092401, title: '秋祈良愿' },
    { id: 2026092500, title: '快乐不独享组' },
    { id: 2026092501, title: '快乐不独享' },
    { id: 2026091000, title: 'S3 萌宠窗口' },
    { id: 2026090100, title: '萌宠日记组' },
    { id: 2026090101, title: '萌宠日记' },
  ];

  assert.deepEqual(findUnknownActivities(activeActivities, [...knownIds]), []);
});

test('已过期未适配活动不进入 unknownActivityIds，奶茶/牧歌/以薯换福全部在已知列表内', () => {
  const nowSec = Math.floor(Date.parse('2026-12-03T23:40:00+08:00') / 1000);
  const knownIds = buildKnownActivityIds();
  for (const id of [2026110100, 2026110101, 2026110102, 2026110103, 2026110104, 2026111700, 2026111707, 2026111708, 2026111709]) {
    assert.ok(knownIds.includes(id), `knownActivityIds should include ${id}`);
  }

  const activityWindows = [
    { id: 2026031201, title: '洛克联动', startTime: nowSec - 86400 * 100, endTime: nowSec - 86400 * 90 },
    { id: 2026110100, title: '奶茶热销中', startTime: nowSec - 86400 * 30, endTime: nowSec - 86400 * 10 },
    { id: 2026120500, title: '新上线未适配活动', startTime: nowSec - 3600, endTime: nowSec + 86400 * 7 },
  ];
  const activities = [
    { id: 2026031202, parentId: 2026031201, title: '洛克子活动' },
    { id: 2026120501, parentId: 2026120500, title: '新活动子节点' },
  ];
  const endTimeById = collectActivityEndTimes({ activities, activityWindows });

  assert.deepEqual(
    findUnknownActivities(activityWindows, knownIds, { nowSec, endTimeById }).map(item => item.id),
    [2026120500],
  );
  assert.deepEqual(
    findUnknownActivities(activities, knownIds, { nowSec, endTimeById }).map(item => item.id),
    [2026120501],
  );
});

