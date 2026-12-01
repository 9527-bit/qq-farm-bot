const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const process = require('node:process');
const { getDataFile } = require('../../config/runtime-paths');
const { isWxPlatform } = require('./constants');

const DEFAULT_EXPIRES_IN_SECONDS = 7200;

function asRecord(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function safeNumber(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed >= 0 ? Math.floor(parsed) : fallback;
}

function storageError(action, filePath, error) {
  const detail = error && error.message ? error.message : String(error || 'unknown error');
  return new Error(`${action}微信凭据文件失败 (${filePath}): ${detail}`);
}

/** 凭据身份只由长凭据本身计算：新扫码改变身份后，旧的「明确失效」阻断自动解除。 */
function credentialFingerprint(record) {
  const src = asRecord(record);
  const digest = crypto.createHash('sha256')
    .update(JSON.stringify([
      String(src.openid || ''),
      String(src.loginBuffer || ''),
      String(src.refreshToken || ''),
      safeNumber(src.observedAt),
    ]))
    .digest('hex');
  return digest.slice(0, 24);
}

function buildRecord(raw, previous, now) {
  const merged = { ...(previous || {}), ...asRecord(raw) };
  const openid = String(merged.openid || '').trim();
  const loginBuffer = String(merged.loginBuffer || '').trim();
  if (!openid || !loginBuffer) return null;
  const expiresIn = safeNumber(merged.expiresIn, DEFAULT_EXPIRES_IN_SECONDS) || DEFAULT_EXPIRES_IN_SECONDS;
  const hasExplicitExpiresAt = merged.expiresAt !== undefined && merged.expiresAt !== null && merged.expiresAt !== '';
  const explicitExpiresAt = safeNumber(merged.expiresAt, 0);
  const base = {
    openid,
    loginBuffer,
    refreshToken: String(merged.refreshToken ?? merged.refreshtoken ?? '').trim(),
    accessToken: String(merged.accessToken ?? merged.accesstoken ?? '').trim(),
    loginType: String(merged.loginType || 'WX').trim() || 'WX',
    expiresAt: hasExplicitExpiresAt ? explicitExpiresAt : now + expiresIn * 1000,
    expiresIn,
    observedAt: safeNumber(merged.observedAt, now),
    fingerprint: '',
    blocked: merged.blocked === true,
    blockedFingerprint: String(merged.blockedFingerprint || ''),
    lastSuccessAt: safeNumber(merged.lastSuccessAt),
    updatedAt: now,
  };
  base.fingerprint = credentialFingerprint(base);
  return base;
}

function ensureSecureParentDir(filePath) {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
}

function createWxCredentialStore(options = {}) {
  const filePath = String(options.filePath || getDataFile('wx-credentials.json'));
  const now = typeof options.now === 'function' ? options.now : () => Date.now();
  const accounts = Object.create(null);
  let loaded = false;

  function load() {
    if (loaded) return accounts;
    loaded = true;
    if (!fs.existsSync(filePath)) return accounts;
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch (error) {
      throw storageError('读取', filePath, error);
    }
    const source = asRecord(asRecord(parsed).accounts);
    const timestamp = now();
    for (const [id, value] of Object.entries(source)) {
      const key = String(id || '').trim();
      if (!key) continue;
      const record = buildRecord(value, null, timestamp);
      if (record) accounts[key] = record;
    }
    try {
      fs.chmodSync(filePath, 0o600);
    } catch (chmodErr) {
      process.stderr.write(`[wx-credentials] 无法设置凭据文件权限 (${filePath}): ${(chmodErr && chmodErr.message) || chmodErr}\n`);
    }
    return accounts;
  }

  function persist() {
    ensureSecureParentDir(filePath);
    const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, accounts }, null, 2), { encoding: 'utf8', mode: 0o600 });
      fs.renameSync(tmpPath, filePath);
      try {
        fs.chmodSync(filePath, 0o600);
      } catch {
        // Windows / 只读挂载忽略 chmod
      }
    } catch (error) {
      throw storageError('保存', filePath, error);
    } finally {
      try {
        if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
      } catch {
        // ignore cleanup error
      }
    }
  }

  function keyOf(accountId) {
    return String(accountId || '').trim();
  }

  function get(accountId) {
    const record = load()[keyOf(accountId)];
    return record ? { ...record } : null;
  }

  function set(accountId, credential) {
    const key = keyOf(accountId);
    if (!key) return null;
    const timestamp = now();
    const record = buildRecord({
      ...asRecord(credential),
      blocked: false,
      blockedFingerprint: '',
      lastSuccessAt: timestamp,
    }, null, timestamp);
    if (!record) return null;
    load()[key] = record;
    persist();
    return { ...record };
  }

  function update(accountId, patch) {
    const key = keyOf(accountId);
    const data = load();
    const previous = data[key];
    if (!previous) return null;
    const record = buildRecord(patch, previous, now());
    if (!record) return null;
    data[key] = record;
    persist();
    return { ...record };
  }

  function deleteCredential(accountId) {
    const key = keyOf(accountId);
    const data = load();
    if (!data[key]) return false;
    delete data[key];
    persist();
    return true;
  }

  function isBlocked(accountId) {
    const record = get(accountId);
    if (!record || !record.blocked) return false;
    return record.blockedFingerprint === record.fingerprint;
  }

  function markBlocked(accountId) {
    const record = get(accountId);
    if (!record) return false;
    update(accountId, { blocked: true, blockedFingerprint: record.fingerprint });
    return true;
  }

  function clearBlocked(accountId) {
    if (!get(accountId)) return false;
    update(accountId, { blocked: false, blockedFingerprint: '' });
    return true;
  }

  function describe(accountId) {
    const record = get(accountId);
    return {
      bound: !!record,
      blocked: isBlocked(accountId),
      credentialReady: !!record && !!record.loginBuffer && !!record.refreshToken,
      expiresAt: record ? record.expiresAt : 0,
      lastSuccessAt: record ? record.lastSuccessAt : 0,
    };
  }

  function listAccountIds() {
    return Object.keys(load());
  }

  /**
   * 从旧版 accounts.json 迁移微信长凭据到独立的 0600 wx-credentials.json，
   * 避免已扫码的现有账号在升级后被迫重新扫码；expiresAt 置 0 以触发首次迁移续期拿到准确过期时间。
   */
  function migrateFromAccounts(accountList, onMigrated) {
    const list = Array.isArray(accountList) ? accountList : [];
    const data = load();
    const migratedIds = [];
    let dirty = false;
    const timestamp = now();

    for (const acc of list) {
      if (!acc || !acc.id || !isWxPlatform(acc.platform)) continue;
      const key = keyOf(acc.id);
      const openid = String(acc.wxid || '').trim();
      const loginBuffer = String(acc.loginBuffer || '').trim();
      const refreshToken = String(acc.refreshtoken || acc.refreshToken || '').trim();
      const accessToken = String(acc.accesstoken || acc.accessToken || '').trim();
      if (!openid || !loginBuffer) continue;

      if (!data[key]) {
        const record = buildRecord({
          openid,
          loginBuffer,
          refreshToken,
          accessToken,
          loginType: 'WX',
          // 旧数据没有服务端 expires_in 记录，置 0 让保活服务在启动后 2~8 秒做一次迁移续期。
          expiresAt: 0,
          expiresIn: DEFAULT_EXPIRES_IN_SECONDS,
          observedAt: timestamp,
          blocked: false,
          blockedFingerprint: '',
          lastSuccessAt: timestamp,
        }, null, timestamp);
        if (record) {
          data[key] = record;
          dirty = true;
        }
      }
      migratedIds.push(key);
    }

    if (dirty) persist();
    if (typeof onMigrated === 'function') {
      for (const id of migratedIds) {
        onMigrated(id);
      }
    }
    return migratedIds;
  }

  return {
    filePath,
    get,
    set,
    update,
    delete: deleteCredential,
    isBlocked,
    markBlocked,
    clearBlocked,
    describe,
    listAccountIds,
    migrateFromAccounts,
  };
}

const wxCredentialStore = createWxCredentialStore();

module.exports = {
  createWxCredentialStore,
  wxCredentialStore,
  credentialFingerprint,
};
