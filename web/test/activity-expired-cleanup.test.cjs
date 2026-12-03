const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const webRoot = path.join(__dirname, '..')

test('Sidebar activity reminder filters expired unknown IDs and only shows matching active titles', () => {
  const sidebar = fs.readFileSync(path.join(webRoot, 'src/components/Sidebar.vue'), 'utf8')
  assert.match(sidebar, /endTimeById/)
  assert.match(sidebar, /titleById/)
  assert.match(sidebar, /ids\.map\(\(id: number\) => titleById\.get\(id\)/)
  assert.doesNotMatch(sidebar, /groups\.map\(\(item: any\) => String\(item\?\.title/)
})

test('Activity view skips live Muge RPC when ended, suppresses unavailable banner, and hides pending badge on ended cards', () => {
  const activity = fs.readFileSync(path.join(webRoot, 'src/views/Activity.vue'), 'utf8')
  assert.match(activity, /isMugeWindowEnded/)
  assert.match(activity, /活动数据暂不可用\|尚未开始或已经结束/)
  assert.match(activity, /const directoryMuge = source\.find/)
  assert.match(activity, /pending:\s*status !== 'ended' && !adapted/)
  assert.match(activity, /liveDirectoryActivityIds/)
})
