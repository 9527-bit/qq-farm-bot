const assert = require('node:assert/strict')
const fs = require('node:fs')
const path = require('node:path')
const test = require('node:test')

const WEB_ROOT = path.resolve(__dirname, '..')

function readWebFile(relPath) {
  return fs.readFileSync(path.join(WEB_ROOT, relPath), 'utf8')
}

test('P0-B UI: Dashboard disabled countdown and BaseSelect Teleport to body', () => {
  const dashboard = readWebFile('src/views/Dashboard.vue')
  assert.match(dashboard, /helpDisabled|stealDisabled/)
  assert.match(dashboard, /已关闭/)

  const baseSelect = readWebFile('src/components/ui/BaseSelect.vue')
  assert.match(baseSelect, /<Teleport\s+to="body">/)
  assert.match(baseSelect, /@wheel|onWheel/)
})

test('P1-A UI: Solar term inline quiz and Rare Shop tab + panel + settings sync', () => {
  const heluPanel = readWebFile('src/components/activity/HeluSolarTermsPanel.vue')
  const solarWrapper = readWebFile('src/components/activity/SolarTermsActivityPanel.vue')
  assert.match(heluPanel, /answer/)
  assert.match(solarWrapper, /@answer=/)

  const rarePanel = readWebFile('src/components/shop/RareShopPanel.vue')
  const shopToolbar = readWebFile('src/components/shop/ShopTabToolbar.vue')
  const shopView = readWebFile('src/views/Shop.vue')
  assert.match(rarePanel, /稀有商店/)
  assert.match(shopToolbar, /rare/)
  assert.match(shopView, /RareShopPanel/)

  const featureSettings = readWebFile('src/components/settings/AccountFeatureSettings.vue')
  const autoSettings = readWebFile('src/components/settings/AutomationSettingsTab.vue')
  for (const key of ['rare_shop_auto_refresh', 'rare_shop_allow_gold', 'rare_shop_allow_diamond', 'rare_shop_purchase_notify']) {
    assert.ok(featureSettings.includes(key), `AccountFeatureSettings should include ${key}`)
    assert.ok(autoSettings.includes(key), `AutomationSettingsTab should include ${key}`)
  }
})

test('P1-B UI: CloseFriendPanel, Steal Blacklist tab/button, narrow-screen tab scroll, and settings', () => {
  const closeFriendPanel = readWebFile('src/components/friends/CloseFriendPanel.vue')
  assert.match(closeFriendPanel, /\/friend-assets\/badge-heart\.png/)
  assert.match(closeFriendPanel, /claimReward/)
  assert.match(closeFriendPanel, /markInteractionsViewed/)

  const friendsView = readWebFile('src/views/Friends.vue')
  const friendsTabs = readWebFile('src/components/friends/FriendsTabs.vue')
  const friendsList = readWebFile('src/components/friends/FriendsFriendList.vue')
  assert.match(friendsView, /stealblacklist/)
  assert.match(friendsView, /closefriends/)
  assert.match(friendsView, /CloseFriendPanel/)
  assert.match(friendsTabs, /overflow-x-auto/)
  assert.match(friendsTabs, /whitespace-nowrap/)
  assert.match(friendsList, /toggleStealBlacklist/)
  assert.match(friendsList, /不偷此好友/)

  const featureSettings = readWebFile('src/components/settings/AccountFeatureSettings.vue')
  const autoSettings = readWebFile('src/components/settings/AutomationSettingsTab.vue')
  for (const key of ['skip_auto_social_cleanup', 'close_friend_auto_enabled', 'stealMatureDelayMinutes']) {
    assert.ok(featureSettings.includes(key), `AccountFeatureSettings should include ${key}`)
    assert.ok(autoSettings.includes(key), `AutomationSettingsTab should include ${key}`)
  }
})

test('P1-B UI: FarmPanel scene/list toggle, FarmLandList 2x2 merge, and 2026-12-11 changelog', () => {
  const farmPanel = readWebFile('src/components/FarmPanel.vue')
  const farmLandList = readWebFile('src/components/FarmLandList.vue')
  assert.match(farmPanel, /FarmLandList/)
  assert.match(farmPanel, /farm_land_view_mode/)
  assert.match(farmPanel, /farm_land_card_size/)
  assert.match(farmPanel, /cleanOwnFarmPlacementItems/)
  assert.match(farmLandList, /!land\.occupiedByMaster/)
  assert.match(farmLandList, /2x2/)

  const changelog = readWebFile('src/constants/changelog.ts')
  assert.match(changelog, /^[\s\S]*## 2026-12-11/m)
})
