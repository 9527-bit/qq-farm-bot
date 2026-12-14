const assert = require('node:assert/strict')
const fs = require('node:fs')
const vm = require('node:vm')
const test = require('node:test')
const ts = require('typescript')

function setup(fetch) {
  const exports = {}
  const source = ts.transpileModule(fs.readFileSync(`${__dirname}/../src/stores/wx-login.ts`, 'utf8'), {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  }).outputText
  vm.runInNewContext(source, {
    exports, fetch, TypeError,
    localStorage: { getItem: () => '' },
    require: name => name === 'vue' ? { ref: value => ({ value }) } : { defineStore: (_, setup) => setup },
  })
  const store = exports.useWxLoginStore()
  store.uuid.value = 'original'
  store.status.value = 'confirming'
  return store
}

const response = data => ({ ok: true, json: async () => data })

test('interrupted check preserves confirmation and next poll succeeds', async () => {
  let calls = 0
  const store = setup(async () => {
    if (++calls === 1) throw new TypeError('Load failed')
    return response({ code: 0, data: { wxid: 'wx-user' } })
  })
  await store.checkLogin()
  assert.equal(store.status.value, 'confirming')
  assert.equal(store.errorMessage.value, '')
  assert.equal((await store.checkLogin()).wxid, 'wx-user')
})

test('HTTP and business failures remain terminal', async () => {
  for (const result of [{ ok: false, status: 401 }, response({ code: 500, msg: 'expired' })]) {
    const store = setup(async () => result)
    await store.checkLogin()
    assert.equal(store.status.value, 'error')
    assert.equal(store.statusMessage.value, '二维码登录失败，请刷新二维码后重试')
    assert.ok(store.errorMessage.value)
  }
})

test('old request cannot overwrite a reset session', async () => {
  let finish
  const store = setup(() => new Promise(resolve => { finish = resolve }))
  const pending = store.checkLogin()
  store.resetState()
  finish(response({ code: 0, data: { wxid: 'stale' } }))
  assert.equal((await pending).success, false)
  assert.equal(store.status.value, 'idle')
  assert.equal(store.wxid.value, '')
})


test('QR acquisition failure shows a retryable terminal message', async () => {
  const store = setup(async () => ({ ok: false, status: 403 }))
  assert.equal(await store.getQRCode(), false)
  assert.equal(store.status.value, 'error')
  assert.equal(store.statusMessage.value, '二维码获取失败，请重试')
  assert.match(store.errorMessage.value, /HTTP 403/)
})

test('callback rejection removes the QR, preserves the diagnostic and ignores late success', async () => {
  let finish
  let calls = 0
  const message = '微信授权回调被拒绝（HTTP 403，业务码 -107），本次二维码已失效'
  const store = setup(async () => {
    if (++calls === 1) return new Promise(resolve => { finish = resolve })
    return response({ Success: false, ErrorCode: 'WX_CALLBACK_DENIED', Message: message })
  })
  store.qrCode.value = 'fixture-old-image'
  store.qrCreatedAt.value = 100
  const pending = store.checkLogin()
  assert.equal((await store.checkLogin()).success, false)
  assert.equal(store.qrCode.value, null)
  assert.equal(store.qrCreatedAt.value, 0)
  assert.equal(store.uuid.value, '')
  finish(response({ code: 0, data: { wxid: 'stale' } }))
  assert.equal((await pending).success, false)
  assert.equal((await store.checkLogin()).success, false)
  assert.equal(calls, 2)
  assert.equal(store.wxid.value, '')
  assert.equal(store.status.value, 'error')
  assert.equal(store.errorMessage.value, message)
  assert.doesNotMatch(store.statusMessage.value, /刷新|重试/)
})

test('an HTTP 403 from the panel is distinct from a callback rejection', async () => {
  const store = setup(async () => ({ ok: false, status: 403 }))
  await store.checkLogin()
  assert.equal(store.status.value, 'error')
  assert.equal(store.uuid.value, 'original')
  assert.match(store.errorMessage.value, /HTTP 403/)
  assert.doesNotMatch(store.errorMessage.value, /授权回调/)
})
