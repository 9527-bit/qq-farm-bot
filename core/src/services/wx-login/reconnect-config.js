const MINUTE_MS = 60_000;
const BACKOFF_STEPS_MS = [5 * MINUTE_MS, 30 * MINUTE_MS, 60 * MINUTE_MS, 3 * 60 * MINUTE_MS];
const MAX_DAILY_LIMIT = 999;
const MAX_DELAY_MINUTES = 4320;
const MAX_CONSECUTIVE_FAILURES = 3;

const DEFAULT_WX_KICKOUT_RELOGIN = {
  enabled: true,
  delayMinutes: 0,
  dailyLimit: 5,
  validUntil: '',
};

function clampInt(value, min, max, fallback) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.max(min, Math.min(max, Math.floor(parsed)));
}

function normalizeWxKickoutRelogin(input) {
  const src = input && typeof input === 'object' ? input : {};
  const enabled = typeof src.enabled === 'boolean' ? src.enabled : DEFAULT_WX_KICKOUT_RELOGIN.enabled;
  const validUntil = typeof src.validUntil === 'string' ? src.validUntil.trim().slice(0, 64) : '';
  const dailyLimit = src.dailyLimit === undefined || src.dailyLimit === null || src.dailyLimit === ''
    ? DEFAULT_WX_KICKOUT_RELOGIN.dailyLimit
    : clampInt(src.dailyLimit, 0, MAX_DAILY_LIMIT, DEFAULT_WX_KICKOUT_RELOGIN.dailyLimit);
  return {
    enabled,
    delayMinutes: clampInt(src.delayMinutes, 0, MAX_DELAY_MINUTES, DEFAULT_WX_KICKOUT_RELOGIN.delayMinutes),
    dailyLimit,
    validUntil,
  };
}

function kickoutBackoffMs(attemptIndex) {
  const index = Math.max(0, Math.floor(Number(attemptIndex) || 0));
  return BACKOFF_STEPS_MS[Math.min(index, BACKOFF_STEPS_MS.length - 1)];
}

/** 自定义延迟有效期必须带明确时区；无时区的本地时间字符串不按服务器时区猜测。 */
function isCustomDelayActive(cfg, now = Date.now()) {
  const delayMinutes = Number(cfg && cfg.delayMinutes) || 0;
  if (delayMinutes <= 0) return false;
  const raw = String((cfg && cfg.validUntil) || '').trim();
  if (!raw) return true;
  if (!/(?:Z|[+-]\d{2}:\d{2})$/.test(raw)) return false;
  const validUntil = Date.parse(raw);
  return Number.isFinite(validUntil) && validUntil > now;
}

function resolveKickoutDelayMs(cfg, attemptIndex, now = Date.now()) {
  return isCustomDelayActive(cfg, now)
    ? Math.max(1, Math.floor(Number(cfg.delayMinutes) || 0)) * MINUTE_MS
    : kickoutBackoffMs(attemptIndex);
}

function isReloginBudgetExhausted(cfg, recovery) {
  const limit = Number(cfg && cfg.dailyLimit) || 0;
  const attempts = Number(recovery && recovery.attempts) || 0;
  const failures = Number(recovery && recovery.failures) || 0;
  if (failures >= MAX_CONSECUTIVE_FAILURES) return true;
  if (limit <= 0) return false;
  return attempts >= limit;
}

module.exports = {
  DEFAULT_WX_KICKOUT_RELOGIN,
  BACKOFF_STEPS_MS,
  MAX_CONSECUTIVE_FAILURES,
  normalizeWxKickoutRelogin,
  kickoutBackoffMs,
  isCustomDelayActive,
  resolveKickoutDelayMs,
  isReloginBudgetExhausted,
};
