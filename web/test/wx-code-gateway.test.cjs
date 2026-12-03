const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const webRoot = path.join(__dirname, '..')

test('wx code gateway composable targets the admin API with sequence guards and visibility-aware polling', () => {
  const source = fs.readFileSync(path.join(webRoot, 'src/composables/useWxCodeGateway.ts'), 'utf8')
  assert.match(source, /\/api\/admin\/wx-code-gateway'/)
  assert.match(source, /\/api\/admin\/wx-code-gateway\/token/)
  assert.match(source, /seq !== loadSeq/)
  assert.match(source, /document\.hidden/)
  assert.match(source, /visibilitychange/)
  assert.match(source, /clearInterval\(pollTimer\)/)
  // 按 openid 开放，账号删除重加后不会残留失效的账号 ID 阻断保存
  assert.match(source, /openids: openids\.value/)
  assert.doesNotMatch(source, /accountIds/)
  assert.match(source, /orphanOpenids/)
  // 组件自行提示错误，避免与全局拦截器重复弹出"请求失败"
  assert.equal((source.match(/skipErrorToast: true/g) || []).length, 3)
  // 白名单 AppID 校验与后端保持一致
  assert.match(source, /WX_APP_ID_PATTERN = \/\^wx\[0-9a-f\]\{16\}\$\/i/)
})

test('wx code gateway card lives in the admin system panel and guards token rotation', () => {
  const card = fs.readFileSync(path.join(webRoot, 'src/components/admin/AdminWxCodeGatewayCard.vue'), 'utf8')
  assert.match(card, /微信 Code 网关/)
  assert.match(card, /再次点击确认重置/)
  assert.match(card, /navigator\.clipboard\.writeText/)
  assert.doesNotMatch(card, /execCommand/)

  const panel = fs.readFileSync(path.join(webRoot, 'src/components/admin/AdminManagementSystemPanel.vue'), 'utf8')
  assert.match(panel, /<AdminWxCodeGatewayCard \/>/)
})
