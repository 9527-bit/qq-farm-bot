const { createScheduler } = require('../services/scheduler');
const { TARGET_APP_ID, isWxPlatform } = require('../services/wx-login/constants');
const {
  isDefinitiveWxCredentialError,
  isLoginBufferStageError,
  shouldRefreshForCodeError,
  sanitizeWxCredentialError,
} = require('../services/wx-login/credential-errors');
const {
  DEFAULT_WX_KICKOUT_RELOGIN,
  normalizeWxKickoutRelogin,
  resolveKickoutDelayMs,
  isCustomDelayActive,
  isReloginBudgetExhausted,
} = require('../services/wx-login/reconnect-config');

const KEEPALIVE_AHEAD_MIN_MS = 35 * 60_000;
const KEEPALIVE_AHEAD_MAX_MS = 45 * 60_000;
const KEEPALIVE_MIGRATION_MIN_MS = 2_000;
const KEEPALIVE_MIGRATION_MAX_MS = 8_000;
const KEEPALIVE_RETRY_BASE_MS = 5 * 60_000;
const KEEPALIVE_RETRY_MAX_MS = 20 * 60_000;
const CREDENTIAL_NEAR_EXPIRY_MS = KEEPALIVE_AHEAD_MAX_MS;

function createWxKickoutRecoveryService(deps) {
  const {
    store,
    credentialStore,
    startWorker,
    restartWorker,
    isAccountRunning,
    issueCode,
    refreshLoginBuffer,
  } = deps;

  const scheduler = deps.scheduler || createScheduler('wx_kickout_recovery');
  const now = typeof deps.now === 'function' ? deps.now : () => Date.now();
  const random = typeof deps.random === 'function' ? deps.random : () => Math.random();
  const log = typeof deps.log === 'function' ? deps.log : () => {};
  const addAccountLog = typeof deps.addAccountLog === 'function' ? deps.addAccountLog : () => {};

  const recoveryState = new Map();
  const generations = new Map();
  const reloginEpochs = new Map();
  const pending = new Map();
  // 自动连回、启动前换码与手动刷新共用同一条 singleflight，避免并发签出两份 Code。
  const codeRefreshInFlight = new Map();
  const appCodeInFlight = new Map();
  const credentialLocks = new Map();
  const keepaliveFailures = new Map();

  function safeLog(tag, msg, extra = {}) {
    try { log(tag, msg, extra); } catch {}
  }

  function safeAccountLog(action, msg, accountId, accountName, extra = {}) {
    try { addAccountLog(action, msg, accountId, accountName, extra); } catch {}
  }

  function keyOf(accountId) {
    return String(accountId || '').trim();
  }

  function getConfig(accountId) {
    const key = keyOf(accountId);
    let raw = null;
    try {
      if (typeof store.getWxKickoutRelogin === 'function') {
        raw = store.getWxKickoutRelogin(key);
      }
    } catch {}
    return normalizeWxKickoutRelogin(raw || DEFAULT_WX_KICKOUT_RELOGIN);
  }

  function findAccount(accountId) {
    const key = keyOf(accountId);
    try {
      const data = store.getAccounts();
      const accounts = Array.isArray(data && data.accounts) ? data.accounts : [];
      return accounts.find(item => String((item && item.id) || '') === key) || null;
    } catch {
      return null;
    }
  }

  function getRecovery(accountId) {
    const key = keyOf(accountId);
    const date = new Date(now()).toISOString().slice(0, 10);
    const current = recoveryState.get(key);
    if (!current || current.date !== date) {
      const fresh = { date, attempts: 0, failures: 0 };
      recoveryState.set(key, fresh);
      return fresh;
    }
    return current;
  }

  /** 只读查看当日预算，避免状态轮询不断往 recoveryState 写条目。 */
  function peekRecovery(accountId) {
    const key = keyOf(accountId);
    const date = new Date(now()).toISOString().slice(0, 10);
    const current = recoveryState.get(key);
    return current && current.date === date ? current : { date, attempts: 0, failures: 0 };
  }

  function reloginEpochOf(accountId) {
    return reloginEpochs.get(keyOf(accountId)) || 0;
  }

  function bumpReloginEpoch(accountId) {
    const key = keyOf(accountId);
    const next = reloginEpochOf(key) + 1;
    reloginEpochs.set(key, next);
    return next;
  }

  function isReloginCurrent(accountId, epoch) {
    return reloginEpochOf(accountId) === epoch && getConfig(accountId).enabled;
  }

  function generation(accountId) {
    return generations.get(keyOf(accountId)) || 0;
  }

  function bumpGeneration(accountId) {
    const key = keyOf(accountId);
    const next = generation(key) + 1;
    generations.set(key, next);
    return next;
  }

  function isCurrent(accountId, value) {
    return generation(accountId) === value;
  }

  function reloginTaskName(accountId) {
    return `relogin_${keyOf(accountId)}`;
  }

  function keepaliveTaskName(accountId) {
    return `wx_keepalive_${keyOf(accountId)}`;
  }

  function isBlocked(accountId) {
    try {
      return credentialStore.isBlocked(accountId) === true;
    } catch {
      return false;
    }
  }

  function clearRelogin(accountId) {
    scheduler.clear(reloginTaskName(accountId));
    pending.delete(keyOf(accountId));
  }

  function blockCredential(accountId, accountName = '') {
    const key = keyOf(accountId);
    try { credentialStore.markBlocked(key); } catch {}
    scheduler.clear(reloginTaskName(key));
    scheduler.clear(keepaliveTaskName(key));
    pending.delete(key);
    bumpGeneration(key);
    safeAccountLog('wx_credential_blocked', '微信授权已明确失效，请重新扫码后再启用自动连回', key, accountName);
  }

  function randomBetween(minMs, maxMs) {
    const low = Math.max(0, Math.floor(minMs));
    const high = Math.max(low, Math.floor(maxMs));
    const ratio = Math.max(0, Math.min(1, Number(random()) || 0));
    return low + Math.floor(ratio * (high - low + 1));
  }

  function keepaliveDelayMs(record, mode) {
    if (mode === 'retry') {
      const failures = Math.max(1, keepaliveFailures.get(keyOf(record && record.accountId)) || 1);
      const base = Math.min(KEEPALIVE_RETRY_MAX_MS, KEEPALIVE_RETRY_BASE_MS * (2 ** Math.min(2, failures - 1)));
      return base + randomBetween(0, 60_000);
    }
    const expiresAt = Number(record && record.expiresAt) || 0;
    if (expiresAt <= 0) return randomBetween(KEEPALIVE_MIGRATION_MIN_MS, KEEPALIVE_MIGRATION_MAX_MS);
    const delay = expiresAt - now() - randomBetween(KEEPALIVE_AHEAD_MIN_MS, KEEPALIVE_AHEAD_MAX_MS);
    return delay > 0 ? Math.floor(delay) : randomBetween(KEEPALIVE_MIGRATION_MIN_MS, KEEPALIVE_MIGRATION_MAX_MS);
  }

  function withCredentialLock(accountId, operation) {
    const key = keyOf(accountId);
    const previous = credentialLocks.get(key) || Promise.resolve();
    const current = previous.catch(() => undefined).then(operation);
    credentialLocks.set(key, current);
    return current.finally(() => {
      if (credentialLocks.get(key) === current) credentialLocks.delete(key);
    });
  }

  /** 只刷新长凭据，不申请游戏 Code、不启动 Worker。 */
  async function refreshCredentialRecord(accountId, stillCurrent) {
    return withCredentialLock(accountId, async () => {
      const key = keyOf(accountId);
      const original = credentialStore.get(key);
      if (!original || !original.loginBuffer || !original.refreshToken) {
        throw new Error('缺少微信刷新凭证（refreshtoken），请重新扫码登录');
      }
      let lastFingerprint = String(original.fingerprint || '');
      const persistCheckpoint = (checkpoint) => {
        if (!checkpoint) return;
        const current = credentialStore.get(key);
        if (!current || String(current.fingerprint || '') !== lastFingerprint) return;
        const patch = {
          openid: checkpoint.openid,
          refreshToken: checkpoint.refreshToken,
          accessToken: checkpoint.accessToken,
          loginType: checkpoint.loginType,
          expiresAt: checkpoint.expiresAt,
          expiresIn: checkpoint.expiresIn,
          observedAt: checkpoint.observedAt,
        };
        if (checkpoint.loginBuffer && checkpoint.loginBuffer !== current.loginBuffer) {
          patch.loginBuffer = checkpoint.loginBuffer;
        }
        const updated = credentialStore.update(key, patch);
        if (updated) lastFingerprint = String(updated.fingerprint || '');
      };
      let result;
      try {
        result = await refreshLoginBuffer(original, {
          shouldContinue: stillCurrent,
          onCredentialsRefreshed: async (checkpoint) => {
            persistCheckpoint(checkpoint);
          },
        });
      } catch (error) {
        if (error && error.rotatedCredential) persistCheckpoint(error.rotatedCredential);
        throw error;
      }
      if (!stillCurrent()) return null;
      persistCheckpoint(result);
      return credentialStore.get(key);
    });
  }

  /**
   * 换 Code 前刷新长凭据。refresh_token 已成功轮换（新 token 已由 checkpoint 落盘）、
   * 仅 login_buffer 阶段瞬时失败时，沿用已保存的 loginBuffer 继续尝试换 Code，
   * 不因这一步的临时抖动放弃整次自动连回。
   */
  async function refreshForCode(accountId, stillCurrent) {
    try {
      return await refreshCredentialRecord(accountId, stillCurrent);
    } catch (error) {
      const message = (error && error.message) || error;
      if (error && error.rotatedCredential && isLoginBufferStageError(message) && !isDefinitiveWxCredentialError(message)) {
        return credentialStore.get(keyOf(accountId));
      }
      throw error;
    }
  }

  /** 长凭据保活独立于被踢自动连回开关与运行状态：停服或关开关后仍保持凭据不过期。 */
  function armKeepalive(accountId, mode = 'normal') {
    const key = keyOf(accountId);
    const taskName = keepaliveTaskName(key);
    scheduler.clear(taskName);
    if (isBlocked(key)) return false;
    let record;
    try { record = credentialStore.get(key); } catch { return false; }
    if (!record || !record.loginBuffer || !record.refreshToken) return false;
    const expectedGeneration = generation(key);
    const stillCurrent = () => isCurrent(key, expectedGeneration);
    const delayMs = keepaliveDelayMs({ ...record, accountId: key }, mode);
    scheduler.setTimeoutTask(taskName, delayMs, async () => {
      if (!stillCurrent()) return;
      try {
        const updated = await refreshCredentialRecord(key, stillCurrent);
        if (!updated || !stillCurrent()) return;
        credentialStore.update(key, { lastSuccessAt: now() });
        keepaliveFailures.delete(key);
        armKeepalive(key, 'normal');
      } catch (error) {
        if (!stillCurrent()) return;
        const message = sanitizeWxCredentialError(error);
        if (isDefinitiveWxCredentialError((error && error.message) || error)) {
          const account = findAccount(key);
          blockCredential(key, (account && account.name) || '');
          return;
        }
        const failures = (keepaliveFailures.get(key) || 0) + 1;
        keepaliveFailures.set(key, failures);
        const account = findAccount(key);
        safeAccountLog('wx_credential_refresh_failed', `微信凭据续期失败: ${message}`, key, (account && account.name) || '', { failures });
        armKeepalive(key, 'retry');
      }
    });
    return true;
  }

  function formatDelay(ms) {
    const minutes = Math.max(1, Math.round(ms / 60_000));
    return minutes >= 60 ? `${Math.round((minutes / 60) * 10) / 10} 小时` : `${minutes} 分钟`;
  }

  async function runCodeRefresh(accountId, reason, mode) {
    const key = keyOf(accountId);
    const failed = { ok: false, account: null, started: false, error: '' };
    const cfg = getConfig(key);
    const epoch = reloginEpochOf(key);
    if (mode === 'relogin' && !cfg.enabled) return failed;

    const account = findAccount(key);
    if (!account || !isWxPlatform(account.platform)) {
      return { ...failed, error: '账号不是微信账号' };
    }
    if (mode === 'relogin' && typeof isAccountRunning === 'function' && isAccountRunning(key)) {
      return failed;
    }

    let record;
    try { record = credentialStore.get(key); } catch { return { ...failed, error: '读取微信凭据失败' }; }
    if (!record || !record.loginBuffer) {
      return { ...failed, error: '缺少可复用的微信登录凭据，请重新扫码登录' };
    }
    if (isBlocked(key)) {
      return { ...failed, error: '微信授权已失效，请重新扫码登录' };
    }

    const expectedGeneration = generation(key);
    const stillCurrent = () => isCurrent(key, expectedGeneration)
      && (mode !== 'relogin' || isReloginCurrent(key, epoch));
    const recovery = mode === 'relogin' ? getRecovery(key) : null;
    if (recovery && isReloginBudgetExhausted(cfg, recovery)) {
      safeAccountLog('auto_relogin_blocked', '自动连回已达每日上限或连续失败熔断，请检查网络或重新扫码', key, account.name, {
        reason,
        attempts: recovery.attempts,
        failures: recovery.failures,
        dailyLimit: cfg.dailyLimit,
      });
      return failed;
    }
    if (recovery) recovery.attempts += 1;

    let refreshed = false;
    try {
      const nearExpiry = !record.expiresAt || Number(record.expiresAt) <= now() + CREDENTIAL_NEAR_EXPIRY_MS;
      if (nearExpiry && record.refreshToken) {
        const updated = await refreshForCode(key, stillCurrent);
        if (!stillCurrent()) return failed;
        if (updated) {
          record = updated;
          refreshed = true;
        }
      }

      let code = '';
      try {
        code = String(await issueCode(record.loginBuffer, TARGET_APP_ID) || '').trim();
      } catch (error) {
        const rawMsg = String((error && error.message) || error || '');
        if (!refreshed && record.refreshToken && shouldRefreshForCodeError(rawMsg)) {
          const updated = await refreshForCode(key, stillCurrent);
          if (!stillCurrent()) return failed;
          if (updated) {
            record = updated;
            refreshed = true;
          }
          code = String(await issueCode(record.loginBuffer, TARGET_APP_ID) || '').trim();
        } else {
          throw error;
        }
      }

      if (!stillCurrent()) return failed;
      if (!code) throw new Error('微信未返回新的 Code');
      if (code === String(account.code || '')) {
        throw new Error('微信返回的 Code 与一次性旧 Code 相同');
      }

      const accountPatch = mode === 'startup'
        ? { id: key, code }
        : { id: key, code, autoStart: true };
      store.addOrUpdateAccount(accountPatch);
      const persisted = findAccount(key);
      if (!persisted || String(persisted.code || '') !== code) {
        throw new Error('账号 Code 保存失败');
      }
      credentialStore.update(key, { lastSuccessAt: now() });
      armKeepalive(key, 'normal');

      if (mode === 'relogin') {
        if (typeof isAccountRunning === 'function' && isAccountRunning(key)) return failed;
        if (!stillCurrent()) return failed;
        const started = startWorker(persisted);
        if (started === false) throw new Error('账号启动被拒绝');
        if (recovery) recovery.failures = 0;
        keepaliveFailures.delete(key);
        clearRelogin(key);
        safeAccountLog('auto_relogin', `自动换取新 Code 并重新连接成功: ${account.name}`, key, account.name, { reason });
        safeLog('系统', `账号 ${account.name} 已自动连回`, { accountId: key, accountName: account.name, reason });
        return { ok: true, account: persisted, started: true, error: '' };
      }

      if (mode === 'manual') {
        if (!stillCurrent()) return failed;
        clearRelogin(key);
        const running = typeof isAccountRunning === 'function' && isAccountRunning(key);
        if (running && typeof restartWorker === 'function') {
          restartWorker(persisted);
        } else {
          const started = startWorker(persisted);
          if (started === false) throw new Error('账号启动被拒绝');
        }
        const state = recoveryState.get(key);
        if (state) state.failures = 0;
        keepaliveFailures.delete(key);
        safeAccountLog('auto_code_refresh', `手动换取新 Code 并重启账号成功: ${account.name}`, key, account.name, { reason });
        safeLog('系统', `账号 ${account.name} 手动刷新 Code 成功`, { accountId: key, accountName: account.name, reason });
        return { ok: true, account: persisted, started: true, error: '' };
      }

      safeAccountLog('startup_code_refresh', `启动前已自动换取新 Code: ${account.name}`, key, account.name);
      return { ok: true, account: persisted, started: false, error: '' };
    } catch (error) {
      const message = sanitizeWxCredentialError(error);
      if (mode === 'relogin') {
        if (!isReloginCurrent(key, epoch)) return failed;
        if (isDefinitiveWxCredentialError((error && error.message) || error)) {
          blockCredential(key, account.name);
          safeAccountLog('auto_relogin_blocked', '微信授权已明确失效，请重新扫码后再继续自动连回', key, account.name, { reason });
          return { ...failed, error: message };
        }
        if (!stillCurrent()) return failed;
        if (recovery) recovery.failures += 1;
        safeAccountLog('auto_relogin_failed', `自动连回失败: ${message}`, key, account.name, {
          reason,
          attempt: (recovery && recovery.attempts) || 0,
          failures: (recovery && recovery.failures) || 0,
        });
        safeLog('错误', `账号 ${account.name} 自动连回失败: ${message}`, { accountId: key, accountName: account.name, reason });
        if (recovery && isReloginBudgetExhausted(cfg, recovery)) {
          safeAccountLog('auto_relogin_blocked', '自动连回已达每日上限或连续失败熔断，请检查网络或重新扫码', key, account.name, {
            reason,
            attempts: recovery.attempts,
            failures: recovery.failures,
            dailyLimit: cfg.dailyLimit,
          });
        }
        return { ...failed, error: message };
      }

      if (isDefinitiveWxCredentialError((error && error.message) || error)) {
        blockCredential(key, account.name);
      }
      const action = mode === 'manual' ? 'auto_code_refresh_failed' : 'startup_code_refresh_failed';
      const prefix = mode === 'manual' ? '手动刷新 Code 失败' : '启动前自动换 Code 失败';
      safeAccountLog(action, `${prefix}: ${message}`, key, account.name);
      safeLog('错误', `账号 ${account.name} ${prefix}: ${message}`, {
        accountId: key,
        accountName: account.name,
      });
      return { ...failed, error: message };
    }
  }

  function withCodeRefresh(accountId, reason, mode) {
    const key = keyOf(accountId);
    const running = codeRefreshInFlight.get(key);
    if (running) return running;
    const task = runCodeRefresh(key, reason, mode);
    codeRefreshInFlight.set(key, task);
    return task.finally(() => {
      if (codeRefreshInFlight.get(key) === task) codeRefreshInFlight.delete(key);
    });
  }

  async function refreshAccountCode(accountId, reason = 'manual_relogin') {
    const result = await withCodeRefresh(accountId, reason, 'relogin');
    return result.ok && result.started;
  }

  async function refreshAccountCodeNow(accountId, reason = 'manual') {
    const result = await withCodeRefresh(accountId, reason, 'manual');
    return {
      ok: !!(result.ok && result.started),
      error: result.error || '',
    };
  }

  async function refreshCodeForStartup(accountId) {
    const result = await withCodeRefresh(accountId, 'startup_recovery', 'startup');
    return result.ok ? result.account : null;
  }

  function codeIssueError(message, status = 400, cause = null) {
    const error = new Error(message);
    error.status = status;
    if (cause) error.cause = cause;
    return error;
  }

  /**
   * 为外部小程序 AppID 签发一次性 wx.login Code（供内部 Code 网关使用）。
   * 只读复用长凭据：不写回账号的游戏 Code、不启动或重启 Worker；凭据临近过期或换码提示授权异常时
   * 与农场共用同一把凭据锁滚动续期，明确失效时与农场一致地阻断凭据。
   */
  async function runIssueCodeForApp(key, appId, options = {}) {
    const account = findAccount(key);
    if (!account || !isWxPlatform(account.platform)) {
      throw codeIssueError('账号不存在或不是微信账号', 404);
    }
    let record;
    try { record = credentialStore.get(key); } catch { record = null; }
    if (!record || !record.loginBuffer) {
      throw codeIssueError('缺少可复用的微信登录凭据，请在面板重新扫码登录', 409);
    }
    if (isBlocked(key)) {
      throw codeIssueError('微信授权已失效，请在面板重新扫码登录', 409);
    }

    const expectedGeneration = generation(key);
    const stillCurrent = () => isCurrent(key, expectedGeneration);
    const issueOptions = Number(options.timeoutMs) > 0 ? { timeoutMs: Number(options.timeoutMs) } : {};
    let refreshed = false;
    try {
      const nearExpiry = !record.expiresAt || Number(record.expiresAt) <= now() + CREDENTIAL_NEAR_EXPIRY_MS;
      if (nearExpiry && record.refreshToken) {
        const updated = await refreshCredentialRecord(key, stillCurrent);
        if (updated) {
          record = updated;
          refreshed = true;
        }
      }

      let code = '';
      try {
        code = String(await issueCode(record.loginBuffer, appId, issueOptions) || '').trim();
      } catch (error) {
        const rawMsg = String((error && error.message) || error || '');
        if (!refreshed && record.refreshToken && shouldRefreshForCodeError(rawMsg)) {
          const updated = await refreshCredentialRecord(key, stillCurrent);
          if (updated) {
            record = updated;
            refreshed = true;
          }
          code = String(await issueCode(record.loginBuffer, appId, issueOptions) || '').trim();
        } else {
          throw error;
        }
      }
      if (!code) throw new Error('微信未返回 Code');

      credentialStore.update(key, { lastSuccessAt: now() });
      if (refreshed) {
        keepaliveFailures.delete(key);
        armKeepalive(key, 'normal');
      }
      return {
        code,
        openid: String(record.openid || ''),
        accountId: key,
        accountName: String(account.name || ''),
      };
    } catch (error) {
      if (isDefinitiveWxCredentialError((error && error.message) || error)) {
        blockCredential(key, account.name);
      }
      throw codeIssueError(sanitizeWxCredentialError(error), 502, error);
    }
  }

  function issueCodeForApp(accountId, appId, options = {}) {
    const key = keyOf(accountId);
    const app = String(appId || '').trim();
    if (!key) return Promise.reject(codeIssueError('缺少账号', 400));
    if (!/^wx[0-9a-f]{16}$/i.test(app)) return Promise.reject(codeIssueError('AppID 格式不正确', 400));
    // 同一账号同一 AppID 的并发请求（如调用方超时重试）共享同一次换码，避免重复 ManualAuth 登录。
    const flightKey = `${key}\n${app.toLowerCase()}`;
    const running = appCodeInFlight.get(flightKey);
    if (running) return running.then(result => ({ ...result, coalesced: true }));
    const task = runIssueCodeForApp(key, app, options);
    appCodeInFlight.set(flightKey, task);
    return task.finally(() => {
      if (appCodeInFlight.get(flightKey) === task) appCodeInFlight.delete(flightKey);
    });
  }

  function scheduleKickoutRelogin(accountId, reason, details = {}) {
    const key = keyOf(accountId);
    const cfg = getConfig(key);
    if (!cfg.enabled) return false;
    const account = findAccount(key);
    if (!account || !isWxPlatform(account.platform)) return false;
    let record;
    try { record = credentialStore.get(key); } catch { return false; }
    if (!record || !record.loginBuffer) {
      safeAccountLog('auto_relogin_unavailable', '该账号没有可复用的微信凭据，请重新扫码一次后再启用自动连回', key, account.name);
      return false;
    }
    if (isBlocked(key)) {
      safeAccountLog('auto_relogin_blocked', '微信授权已失效，无法自动连回，请在面板重新扫码登录', key, account.name, { reason });
      return false;
    }
    if (codeRefreshInFlight.has(key)) return true;
    if (pending.has(key) && typeof scheduler.has === 'function' && scheduler.has(reloginTaskName(key))) {
      return true;
    }

    const recovery = getRecovery(key);
    if (isReloginBudgetExhausted(cfg, recovery)) {
      safeAccountLog('auto_relogin_blocked', '自动连回已达每日上限或连续失败熔断，请检查网络或重新扫码', key, account.name, {
        reason,
        attempts: recovery.attempts,
        failures: recovery.failures,
        dailyLimit: cfg.dailyLimit,
      });
      return false;
    }

    const delayMs = resolveKickoutDelayMs(cfg, recovery.attempts, now());
    const custom = isCustomDelayActive(cfg, now());
    const expectedGeneration = generation(key);
    const stillCurrent = () => isCurrent(key, expectedGeneration);
    const epoch = reloginEpochOf(key);

    scheduler.clear(reloginTaskName(key));
    pending.set(key, { reason, details });
    scheduler.setTimeoutTask(reloginTaskName(key), delayMs, async () => {
      pending.delete(key);
      if (!stillCurrent() || !isReloginCurrent(key, epoch)) return;
      if (typeof isAccountRunning === 'function' && isAccountRunning(key)) {
        safeAccountLog('auto_relogin_skipped', '账号仍在运行，已跳过本次自动连回', key, account.name, { reason });
        return;
      }
      try {
        const ok = await refreshAccountCode(key, reason);
        if (!ok && stillCurrent() && isReloginCurrent(key, epoch) && !isBlocked(key)) {
          scheduleKickoutRelogin(key, reason, details);
        }
      } catch {
        if (stillCurrent() && isReloginCurrent(key, epoch) && !isBlocked(key)) {
          scheduleKickoutRelogin(key, reason, details);
        }
      }
    });

    armKeepalive(key, 'normal');
    const delayText = `${custom ? '自定义 ' : ''}${formatDelay(delayMs)}`;
    safeAccountLog('kickout_relogin_scheduled', `被踢下线或登录态失效，${delayText}后自动连回（今日第 ${recovery.attempts + 1} 次）`, key, account.name, {
      reason,
      delayMs,
      attempt: recovery.attempts + 1,
      custom,
    });
    safeLog('系统', `账号 ${account.name} ${delayText}后自动尝试连回`, {
      accountId: key,
      accountName: account.name,
      reason,
      delayMs,
      attempt: recovery.attempts + 1,
    });
    return true;
  }

  function onTerminalEvent(accountId, kind, payload = {}) {
    const key = keyOf(accountId);
    if (kind === 'kickout') return scheduleKickoutRelogin(key, 'kickout', payload);
    // 仅 WS 400 登录态被拒与被踢触发自动连回；普通网络断线保持既有停止策略。
    if (kind === 'ws_400') return scheduleKickoutRelogin(key, 'ws_400', payload);
    return false;
  }

  function bindCredential(accountId) {
    const key = keyOf(accountId);
    bumpGeneration(key);
    clearRelogin(key);
    scheduler.clear(keepaliveTaskName(key));
    keepaliveFailures.delete(key);
    recoveryState.delete(key);
    try { credentialStore.clearBlocked(key); } catch {}
    armKeepalive(key, 'normal');
    const account = findAccount(key);
    safeAccountLog('wx_credential_bound', '已保存微信自动连回凭据', key, (account && account.name) || '');
    return getStatus(key);
  }

  function onManualStart(accountId) {
    const key = keyOf(accountId);
    bumpGeneration(key);
    clearRelogin(key);
    armKeepalive(key, 'normal');
  }

  function onManualStop(accountId) {
    const key = keyOf(accountId);
    bumpGeneration(key);
    clearRelogin(key);
    // 手动停止只取消自动连回排程；长凭据继续静默保活，避免停用几天后必须重扫。
    armKeepalive(key, 'normal');
  }

  function onAccountConfigChanged(accountId) {
    const key = keyOf(accountId);
    if (!key) return;
    const cfg = getConfig(key);
    if (!cfg.enabled) {
      bumpReloginEpoch(key);
      clearRelogin(key);
    }
    const account = findAccount(key);
    if (account && isWxPlatform(account.platform) && !isBlocked(key)) {
      armKeepalive(key, 'normal');
    }
  }

  function forgetAccount(accountId) {
    const key = keyOf(accountId);
    bumpGeneration(key);
    bumpReloginEpoch(key);
    clearRelogin(key);
    scheduler.clear(keepaliveTaskName(key));
    keepaliveFailures.delete(key);
    recoveryState.delete(key);
    try { credentialStore.delete(key); } catch {}
  }

  function allTrackedIds() {
    const ids = new Set([
      ...recoveryState.keys(),
      ...pending.keys(),
      ...generations.keys(),
      ...reloginEpochs.keys(),
    ]);
    try {
      for (const id of credentialStore.listAccountIds()) ids.add(id);
    } catch {}
    return ids;
  }

  function rescheduleAll() {
    let count = 0;
    let ids = [];
    try { ids = credentialStore.listAccountIds(); } catch { return 0; }
    for (const id of ids) {
      const cfg = getConfig(id);
      if (!cfg.enabled) {
        bumpReloginEpoch(id);
        clearRelogin(id);
      }
      const account = findAccount(id);
      if (!account || !isWxPlatform(account.platform) || isBlocked(id)) continue;
      if (armKeepalive(id, 'normal')) count += 1;
    }
    return count;
  }

  function getStatus(accountId) {
    const key = keyOf(accountId);
    const cfg = getConfig(key);
    const recovery = peekRecovery(key);
    let credentialStatus = {
      bound: false,
      blocked: false,
      credentialReady: false,
      expiresAt: 0,
      lastSuccessAt: 0,
    };
    try { credentialStatus = credentialStore.describe(key); } catch {}
    let nextRunAt = 0;
    try {
      const snapshot = typeof scheduler.getSnapshot === 'function' ? scheduler.getSnapshot() : null;
      const task = snapshot && Array.isArray(snapshot.tasks)
        ? snapshot.tasks.find(item => item.name === reloginTaskName(key))
        : null;
      nextRunAt = Number(task && task.nextRunAt) || 0;
    } catch {}
    return {
      enabled: cfg.enabled,
      ...credentialStatus,
      pending: pending.has(key),
      nextRunAt,
      attempts: recovery.attempts,
      failures: recovery.failures,
      delayMinutes: cfg.delayMinutes,
      dailyLimit: cfg.dailyLimit,
      validUntil: cfg.validUntil,
      customDelayActive: isCustomDelayActive(cfg, now()),
    };
  }

  function shutdown() {
    for (const id of allTrackedIds()) {
      bumpReloginEpoch(id);
      clearRelogin(id);
      scheduler.clear(keepaliveTaskName(id));
    }
    pending.clear();
  }

  return {
    onTerminalEvent,
    scheduleKickoutRelogin,
    refreshAccountCode,
    refreshAccountCodeNow,
    refreshCodeForStartup,
    issueCodeForApp,
    bindCredential,
    onManualStart,
    onManualStop,
    onAccountConfigChanged,
    forgetAccount,
    rescheduleAll,
    getStatus,
    shutdown,
  };
}

module.exports = { createWxKickoutRecoveryService };
