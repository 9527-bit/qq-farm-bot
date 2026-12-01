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

test('manual code refresh outlives the global 20s timeout and treats browser timeout as still-pending', () => {
  const source = fs.readFileSync(
    path.join(webRoot, 'src/composables/settings/useWxKickoutRelogin.ts'),
    'utf8',
  )
  const timeoutMatch = source.match(/WX_CODE_REFRESH_TIMEOUT_MS\s*=\s*([\d_]+)/)
  assert.ok(timeoutMatch, 'WX_CODE_REFRESH_TIMEOUT_MS must be declared')
  const timeoutMs = Number(timeoutMatch[1].replace(/_/g, ''))
  assert.ok(timeoutMs > 20_000, 'must exceed the global axios timeout')
  assert.ok(timeoutMs < 100_000, 'must stay under the ~100s reverse-proxy origin limit')

  const runBlock = source.slice(source.indexOf('async function runRefreshNow'), source.indexOf('watch(options.currentAccountId'))
  assert.match(runBlock, /timeout:\s*WX_CODE_REFRESH_TIMEOUT_MS/)
  assert.match(runBlock, /skipErrorToast:\s*true/)
  assert.match(runBlock, /isRequestTimeoutError\(error\)/)
  assert.match(runBlock, /后台仍在处理/)
  assert.match(source, /clearTimeout\(recheckTimer\)/)

  const store = fs.readFileSync(path.join(webRoot, 'src/stores/setting.ts'), 'utf8')
  const storeBlock = store.slice(store.indexOf('async function runAutoCodeRefresh'))
  assert.match(storeBlock.slice(0, 600), /timeout:\s*90_000/)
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
