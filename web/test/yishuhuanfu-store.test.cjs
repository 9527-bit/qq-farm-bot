const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const { createPinia, disposePinia, setActivePinia } = require('pinia')
const ts = require('typescript')
const { reactive } = require('vue')

function deferred() {
  let resolve
  let reject
  const promise = new Promise((yes, no) => {
    resolve = yes
    reject = no
  })
  return { promise, resolve, reject }
}

function loadTsModule(relPath, extraImports = {}) {
  const source = fs.readFileSync(path.join(__dirname, '..', relPath), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  new Function('require', 'module', 'exports', js)(id => extraImports[id] || require(id), mod, mod.exports)
  return mod.exports
}

function createHarness(t, api) {
  const pinia = createPinia()
  setActivePinia(pinia)
  t.after(() => disposePinia(pinia))
  const account = reactive({ currentAccount: { id: 'a' } })
  const mod = loadTsModule('src/stores/yishuhuanfu.ts', {
    '@/api': { __esModule: true, default: api },
    '@/stores/account': { useAccountStore: () => account },
  })
  return { account, store: mod.useYishuHuanfuStore(pinia) }
}

test('yishuhuanfu activity window matches backend inclusive timestamps', () => {
  const { YISHU_HUANFU_ACTIVITY_WINDOW, isWithinActivityWindowMs } = loadTsModule('src/constants/activity-windows.ts')
  assert.equal(YISHU_HUANFU_ACTIVITY_WINDOW.startMs, 1795564800000)
  assert.equal(YISHU_HUANFU_ACTIVITY_WINDOW.endMs, 1796860799000)
  assert.equal(isWithinActivityWindowMs(YISHU_HUANFU_ACTIVITY_WINDOW, 1795564800000 - 1), false)
  assert.equal(isWithinActivityWindowMs(YISHU_HUANFU_ACTIVITY_WINDOW, 1795564800000), true)
  assert.equal(isWithinActivityWindowMs(YISHU_HUANFU_ACTIVITY_WINDOW, 1796860799000), true)
  assert.equal(isWithinActivityWindowMs(YISHU_HUANFU_ACTIVITY_WINDOW, 1796860799000 + 1), false)
})

test('yishuhuanfu store discards stale responses after account switch and locks writes on failure until refreshed', async (t) => {
  const firstLoad = deferred()
  let postCount = 0
  let failPost = true
  const h = createHarness(t, {
    get: async (url, opts) => {
      if (url === '/api/activity-center/yishuhuanfu' && opts.headers['x-account-id'] === 'a')
        return firstLoad.promise
      if (url === '/api/activity-center/yishuhuanfu') {
        return {
          data: {
            ok: true,
            data: {
              groupId: '2026111707',
              activityId: '2026111708',
              name: '以薯换福',
              active: true,
              sweetPotato: { id: '1032', balance: '200', balanceKnown: true },
              luckCoin: { id: '1033', balance: '50000', balanceKnown: true },
              shop: { gid: '20002', price: '100', bonus: '50', estimatedPrice: '150', priceKnown: true, quotaCap: '8000' },
              daily: { dateKey: '2026-12-01', seedClaimed: false, shared: false, shareKeySaved: false },
              actions: {
                claimSeed: { enabled: true, available: true, availabilityKnown: true },
                sell: { enabled: true, available: true, availabilityKnown: true },
                share: { enabled: true, available: true, availabilityKnown: true },
                exchange: { enabled: true, available: true, availabilityKnown: true },
              },
            },
          },
        }
      }
      if (url.endsWith('/catalog'))
        return { data: { ok: true, data: { catalog: [{ index: 2, name: '福气金豆礼包', nameKnown: true, price: '60000', limit: '28', exchanged: '13', remaining: '15', exchangeable: true }] } } }
      return { data: { ok: true, data: {} } }
    },
    post: async () => {
      postCount += 1
      if (failPost)
        throw new Error('network error')
      return { data: { ok: true, data: {} } }
    },
  })

  const stalePromise = h.store.load('a')
  h.account.currentAccount = { id: 'b' }
  const freshOk = await h.store.load('b')
  assert.equal(freshOk, true)
  firstLoad.resolve({ data: { ok: true, data: { name: 'STALE_A', active: true } } })
  await stalePromise
  assert.equal(h.store.state?.name, '以薯换福')
  assert.equal(h.store.sweetPotatoCount, 200)

  // 失败后锁定 needsRefresh，阻止重复写入，直到 load 刷新解除
  assert.equal(await h.store.operate('sell', { count: 10 }, 'b'), false)
  assert.equal(h.store.needsRefresh, true)
  assert.equal(await h.store.operate('sell', { count: 10 }, 'b'), false)
  assert.equal(postCount, 1)

  failPost = false
  assert.equal(await h.store.load('b', true), true)
  assert.equal(h.store.needsRefresh, false)
  assert.equal(await h.store.operate('sell', { count: 10 }, 'b'), true)
  assert.equal(postCount, 2)
})
