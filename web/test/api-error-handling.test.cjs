const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')
const vm = require('node:vm')
const ts = require('typescript')

const webRoot = path.join(__dirname, '..')

function loadTsModule(relPath) {
  const source = fs.readFileSync(path.join(webRoot, relPath), 'utf8')
  const js = ts.transpileModule(source, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true },
  }).outputText
  const mod = { exports: {} }
  vm.runInNewContext(js, { require, module: mod, exports: mod.exports })
  return mod.exports
}

test('formatBackendErrorMessage formats Tencent gateway business errors cleanly', () => {
  const { formatBackendErrorMessage } = loadTsModule('src/utils/api-error.ts')

  assert.equal(
    formatBackendErrorMessage('gamepb.plantpb.PlantService.RemovePlant 错误: code=1001059 今日铲除次数已达上限'),
    '今日铲除次数已达上限（错误码 1001059）',
  )
  assert.equal(
    formatBackendErrorMessage('gamepb.plantpb.PlantService.RemovePlant 错误: code=1001059 '),
    '游戏服务拒绝操作（错误码 1001059）',
  )
  assert.equal(
    formatBackendErrorMessage('缺少土地ID'),
    '缺少土地ID',
  )
  assert.equal(formatBackendErrorMessage(''), '')
})

test('resolveApiErrorToastMessage surfaces backend errors and preserves silent timeout/stopped errors', () => {
  const { resolveApiErrorToastMessage } = loadTsModule('src/utils/api-error.ts')

  assert.equal(
    resolveApiErrorToastMessage({
      response: {
        status: 500,
        statusText: '',
        data: { ok: false, error: 'gamepb.plantpb.PlantService.RemovePlant 错误: code=1001059 今日铲除次数已达上限' },
      },
    }),
    '今日铲除次数已达上限（错误码 1001059）',
  )

  assert.equal(
    resolveApiErrorToastMessage({
      response: { status: 500, statusText: '', data: { ok: false, error: '账号未运行' } },
    }),
    null,
  )
  assert.equal(
    resolveApiErrorToastMessage({
      response: { status: 500, statusText: '', data: { ok: false, error: 'API Timeout' } },
    }),
    null,
  )
  assert.equal(
    resolveApiErrorToastMessage({
      response: { status: 500, statusText: '', data: {} },
    }),
    '服务器错误 500',
  )
  assert.equal(
    resolveApiErrorToastMessage({
      response: { status: 400, statusText: 'Bad Request', data: { ok: false, error: '缺少土地ID' } },
    }),
    '缺少土地ID',
  )
})

test('api interceptor, main.ts, and FarmPanel prevent swallowed or duplicate Axios error toasts', () => {
  const apiSource = fs.readFileSync(path.join(webRoot, 'src/api/index.ts'), 'utf8')
  assert.match(apiSource, /resolveApiErrorToastMessage/)

  const mainSource = fs.readFileSync(path.join(webRoot, 'src/main.ts'), 'utf8')
  assert.match(mainSource, /app\.config\.errorHandler[\s\S]*isAxiosError/)

  const farmPanelSource = fs.readFileSync(path.join(webRoot, 'src/components/FarmPanel.vue'), 'utf8')
  assert.match(farmPanelSource, /async function executeOperate[\s\S]*catch\s*\{/)
  assert.match(farmPanelSource, /occupiedByMaster\s*&&\s*config\.land\.masterLandId/)
})
