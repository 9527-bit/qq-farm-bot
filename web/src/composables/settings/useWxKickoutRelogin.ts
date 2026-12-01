import type { Ref } from 'vue'
import { onUnmounted, ref, watch } from 'vue'
import api from '@/api'

export interface WxKickoutReloginConfig {
  enabled: boolean
  delayMinutes: number
  dailyLimit: number
  validUntil: string
}

export interface WxKickoutReloginStatus {
  enabled: boolean
  bound: boolean
  blocked: boolean
  credentialReady: boolean
  pending: boolean
  nextRunAt: number
  attempts: number
  failures: number
  expiresAt: number
  lastSuccessAt: number
  delayMinutes: number
  dailyLimit: number
  validUntil: string
  customDelayActive?: boolean
}

const DEFAULT_CONFIG: WxKickoutReloginConfig = {
  enabled: true,
  delayMinutes: 0,
  dailyLimit: 5,
  validUntil: '',
}

const DEFAULT_STATUS: WxKickoutReloginStatus = {
  enabled: true,
  bound: false,
  blocked: false,
  credentialReady: false,
  pending: false,
  nextRunAt: 0,
  attempts: 0,
  failures: 0,
  expiresAt: 0,
  lastSuccessAt: 0,
  delayMinutes: 0,
  dailyLimit: 5,
  validUntil: '',
}

const STATUS_POLL_MS = 60_000
/**
 * 换码需走微信 MMTLS 多节点探测，常见耗时 20~40 秒，明显超过全局 20 秒超时。
 * 取 90 秒：留足协议重试时间，同时低于 Cloudflare Tunnel 等反向代理约 100 秒的源站响应上限。
 */
export const WX_CODE_REFRESH_TIMEOUT_MS = 90_000
/** 前端等待超时后后端通常仍在换码，稍后再拉一次状态以反映最终结果。 */
const REFRESH_TIMEOUT_STATUS_RECHECK_MS = 15_000

export function isRequestTimeoutError(error: any) {
  return error?.code === 'ECONNABORTED'
    || error?.code === 'ETIMEDOUT'
    || /timeout of \d+ms exceeded/i.test(String(error?.message || ''))
}

interface Options {
  currentAccountId: Ref<any>
  showAlert: (message: string, type?: 'primary' | 'danger') => void
}

function clampInt(value: unknown, min: number, max: number, fallback: number) {
  const parsed = Number(value)
  return Number.isFinite(parsed)
    ? Math.max(min, Math.min(max, Math.floor(parsed)))
    : fallback
}

export function normalizeWxKickoutReloginConfig(raw: any): WxKickoutReloginConfig {
  const source = raw && typeof raw === 'object' ? raw : {}
  return {
    enabled: typeof source.enabled === 'boolean' ? source.enabled : DEFAULT_CONFIG.enabled,
    delayMinutes: clampInt(source.delayMinutes, 0, 4320, DEFAULT_CONFIG.delayMinutes),
    dailyLimit: clampInt(source.dailyLimit, 0, 999, DEFAULT_CONFIG.dailyLimit),
    validUntil: typeof source.validUntil === 'string' ? source.validUntil : '',
  }
}

export function useWxKickoutRelogin(options: Options) {
  const config = ref<WxKickoutReloginConfig>({ ...DEFAULT_CONFIG })
  const status = ref<WxKickoutReloginStatus | null>(null)
  const statusError = ref('')
  const saving = ref(false)
  const refreshing = ref(false)
  let statusRequest: Promise<void> | null = null
  let statusSeq = 0
  let pollTimer: ReturnType<typeof setInterval> | null = null
  let recheckTimer: ReturnType<typeof setTimeout> | null = null

  function getAccountId() {
    return String((options.currentAccountId.value as any) ?? '').trim()
  }

  function syncConfigFromSettings(raw: any) {
    config.value = normalizeWxKickoutReloginConfig(raw)
  }

  async function loadStatus(force = false, syncConfig = false): Promise<void> {
    const accountId = getAccountId()
    if (!accountId) {
      status.value = null
      statusError.value = ''
      return
    }
    if (!force && statusRequest)
      return statusRequest
    const seq = ++statusSeq
    const request = (async () => {
      try {
        const { data } = await api.get('/api/settings/wx-reconnect/status', {
          headers: { 'x-account-id': accountId },
        })
        if (seq !== statusSeq)
          return
        if (data?.ok) {
          const merged = { ...DEFAULT_STATUS, ...(data.data || {}) }
          status.value = merged
          statusError.value = ''
          if (syncConfig) {
            config.value = normalizeWxKickoutReloginConfig(merged)
          }
        }
      }
      catch (error: any) {
        if (seq !== statusSeq)
          return
        status.value = null
        statusError.value = error?.response?.data?.error || error?.message || '读取自动连回状态失败'
      }
      finally {
        if (seq === statusSeq)
          statusRequest = null
      }
    })()
    statusRequest = request
    return request
  }

  async function save() {
    const accountId = getAccountId()
    if (!accountId || saving.value)
      return
    saving.value = true
    try {
      const payload = normalizeWxKickoutReloginConfig(config.value)
      const { data } = await api.post('/api/settings/wx-reconnect', payload, {
        headers: { 'x-account-id': accountId },
      })
      if (!data?.ok)
        throw new Error(data?.error || '保存失败')
      config.value = normalizeWxKickoutReloginConfig(data.data?.wxKickoutRelogin || payload)
      if (data.data?.status) {
        status.value = { ...DEFAULT_STATUS, ...data.data.status }
        statusError.value = ''
      }
      else {
        await loadStatus(true)
      }
      options.showAlert('微信被踢自动连回设置已保存')
    }
    catch (error: any) {
      options.showAlert(error?.response?.data?.error || error?.message || '保存微信自动连回设置失败', 'danger')
    }
    finally {
      saving.value = false
    }
  }

  async function runRefreshNow() {
    const accountId = getAccountId()
    if (!accountId || refreshing.value)
      return
    refreshing.value = true
    try {
      const { data } = await api.post('/api/settings/auto-code-refresh/run', {}, {
        headers: { 'x-account-id': accountId },
        timeout: WX_CODE_REFRESH_TIMEOUT_MS,
        skipErrorToast: true,
      } as any)
      if (!data?.ok)
        throw new Error(data?.error || '刷新失败')
      await loadStatus(true)
      options.showAlert('已换取新 Code 并重新连接账号', 'primary')
    }
    catch (error: any) {
      if (isRequestTimeoutError(error)) {
        // 浏览器停止等待不代表后端失败：后端会继续换码并在成功后重启账号。
        options.showAlert('换码耗时较长，后台仍在处理，请稍后查看账号状态与日志', 'primary')
        if (recheckTimer)
          clearTimeout(recheckTimer)
        recheckTimer = setTimeout(() => {
          recheckTimer = null
          if (getAccountId() === accountId)
            void loadStatus(true)
        }, REFRESH_TIMEOUT_STATUS_RECHECK_MS)
      }
      else {
        options.showAlert(error?.response?.data?.error || error?.message || '换码重连失败', 'danger')
      }
    }
    finally {
      refreshing.value = false
    }
  }

  watch(options.currentAccountId, () => {
    status.value = null
    statusError.value = ''
    void loadStatus(true, true)
  })

  const canPoll = typeof document !== 'undefined'
  function onVisibilityChange() {
    if (!document.hidden && getAccountId())
      void loadStatus(true)
  }

  if (canPoll) {
    pollTimer = setInterval(() => {
      if (!document.hidden && getAccountId())
        void loadStatus()
    }, STATUS_POLL_MS)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }

  onUnmounted(() => {
    if (pollTimer)
      clearInterval(pollTimer)
    if (recheckTimer)
      clearTimeout(recheckTimer)
    if (canPoll)
      document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return {
    wxKickoutReloginConfig: config,
    wxKickoutReloginStatus: status,
    wxKickoutReloginError: statusError,
    wxKickoutReloginSaving: saving,
    wxKickoutReloginRefreshing: refreshing,
    syncWxKickoutReloginConfig: syncConfigFromSettings,
    loadWxKickoutReloginStatus: loadStatus,
    saveWxKickoutRelogin: save,
    runWxKickoutRefreshNow: runRefreshNow,
  }
}
