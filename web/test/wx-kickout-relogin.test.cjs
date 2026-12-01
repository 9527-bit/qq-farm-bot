const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const webRoot = path.join(__dirname, '..')

test('useWxKickoutRelogin uses per-account headers, visibility polling, and sequence guards', () => {
  const source = fs.readFileSync(
    path.join(webRoot, 'src/composables/settings/useWxKickoutRelogin.ts'),
    'utf8',
  )
  assert.match(source, /\/api\/settings\/wx-reconnect\/status/)
  assert.match(source, /\/api\/settings\/wx-reconnect/)
  assert.match(source, /x-account-id/)
  assert.match(source, /document\.hidden/)
  assert.match(source, /visibilitychange/)
  assert.match(source, /seq !== statusSeq/)
})

test('WxKickoutReloginCard converts custom delay deadline to ISO and sits in non-admin notification tab', () => {
  const card = fs.readFileSync(
    path.join(webRoot, 'src/components/settings/WxKickoutReloginCard.vue'),
    'utf8',
  )
  assert.match(card, /toISOString\(\)/)
  assert.match(card, /微信被踢自动连回/)
  assert.match(card, /立即换码重连/)

  const settingsView = fs.readFileSync(
    path.join(webRoot, 'src/views/Settings.vue'),
    'utf8',
  )
  assert.match(settingsView, /<WxKickoutReloginCard/)
  assert.doesNotMatch(settingsView, /<AutoCodeRefreshCard/)
})
