const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const webRoot = path.join(__dirname, '..')

test('Personal view mounts GiftCodeRedeemPanel under the 口令兑换 tab', () => {
  const personal = fs.readFileSync(path.join(webRoot, 'src/views/Personal.vue'), 'utf8')
  assert.match(personal, /import GiftCodeRedeemPanel from '@\/components\/GiftCodeRedeemPanel\.vue'/)
  assert.match(personal, /'giftcode'/)
  assert.match(personal, /口令兑换/)
  assert.match(personal, /i-carbon-gift/)
})

test('GiftCodeRedeemPanel calls POST /api/giftcode/redeem and handles outcomeUnknown and multi-account selection', () => {
  const panel = fs.readFileSync(path.join(webRoot, 'src/components/GiftCodeRedeemPanel.vue'), 'utf8')
  assert.match(panel, /\/api\/giftcode\/redeem/)
  assert.match(panel, /accountIds/)
  assert.match(panel, /outcomeUnknown/)
  assert.match(panel, /submitting/)
  assert.match(panel, /全选/)
  assert.match(panel, /仅当前账号/)
})

test('AccountModal and WxLoginModal surface backend identity relogin and duplicateName feedback', () => {
  const accountModal = fs.readFileSync(path.join(webRoot, 'src/components/AccountModal.vue'), 'utf8')
  assert.match(accountModal, /res\.data\.relogin/)
  assert.match(accountModal, /res\.data\.duplicateName/)

  const wxModal = fs.readFileSync(path.join(webRoot, 'src/components/WxLoginModal.vue'), 'utf8')
  assert.match(wxModal, /saved\?\.relogin/)
  assert.match(wxModal, /saved\?\.duplicateName/)

  const accountStore = fs.readFileSync(path.join(webRoot, 'src/stores/account.ts'), 'utf8')
  assert.match(accountStore, /return res\.data/)
})
