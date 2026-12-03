const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const webRoot = path.join(__dirname, '..')

test('UpdateLogModal renders bundled UPDATE_LOG_MARKDOWN instead of placeholder text', () => {
  const modal = fs.readFileSync(path.join(webRoot, 'src/components/login/UpdateLogModal.vue'), 'utf8')
  assert.match(modal, /import \{ UPDATE_LOG_MARKDOWN \} from '@\/constants\/changelog'/)
  assert.doesNotMatch(modal, /暂无更新日志/)

  const changelog = fs.readFileSync(path.join(webRoot, 'src/constants/changelog.ts'), 'utf8')
  assert.match(changelog, /## 2026-12-04/)
  assert.match(changelog, /## 2026-12-03/)
  assert.match(changelog, /口令兑换/)
  assert.match(changelog, /以薯换福/)
})
