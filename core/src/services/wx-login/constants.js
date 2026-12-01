const TARGET_APP_ID = 'wx5306c5978fdb76e4';

function isWxPlatform(platform) {
  const normalized = String(platform || '').trim().toLowerCase();
  return normalized === 'wx' || normalized === 'wechat';
}

module.exports = {
  TARGET_APP_ID,
  isWxPlatform,
};
