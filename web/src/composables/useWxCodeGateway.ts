import { computed, onUnmounted, ref } from 'vue'
import api from '@/api'

export interface WxCodeGatewayApp {
  appId: string
  name: string
}

export interface WxCodeGatewayAccount {
  id: string
  name: string
  username: string
  openid: string
  credentialReady: boolean
  blocked: boolean
}

export interface WxCodeGatewayCall {
  ts: number
  appId: string
  appName: string
  accountId?: string
  accountName?: string
  ok: boolean
  error: string
  durationMs: number
  ip: string
  coalesced?: boolean
}

export interface WxCodeGatewaySnapshot {
  config: {
    enabled: boolean
    token: string
    apps: WxCodeGatewayApp[]
    /** 按微信 openid 开放：账号删除后重新扫码添加，openid 不变，开放状态自动保留。 */
    openids: string[]
    updatedAt: number
  }
  status: {
    configured: boolean
    listening: boolean
    host: string
    port: number
    error: string
  }
  limits: {
    perAppHourly: number
    perAccountHourly: number
    issueTimeoutMs: number
  }
  accounts: WxCodeGatewayAccount[]
  recentCalls: WxCodeGatewayCall[]
}

/** 常用小程序预设，仅用于一键填入白名单，不会自动开放。 */
export const WX_CODE_GATEWAY_PRESETS: WxCodeGatewayApp[] = [
  { appId: 'wxd4185d00bf7e08ac', name: '顺丰速运' },
]

export const WX_APP_ID_PATTERN = /^wx[0-9a-f]{16}$/i
/** 部署说明中 Docker 共享网络里农场容器的默认服务名。 */
const DEFAULT_GATEWAY_HOSTNAME = 'qq-farm-bot'
const RECENT_POLL_MS = 30_000

interface Options {
  showAlert: (message: string, type?: 'primary' | 'danger') => void
}

export function buildGatewayBaseUrl(snapshot: WxCodeGatewaySnapshot | null, hostname = DEFAULT_GATEWAY_HOSTNAME) {
  if (!snapshot)
    return ''
  const port = snapshot.status.port || 3009
  return `http://${hostname}:${port}/yyb/${snapshot.config.token}`
}

export function useWxCodeGateway(options: Options) {
  const snapshot = ref<WxCodeGatewaySnapshot | null>(null)
  const loading = ref(false)
  const saving = ref(false)
  const rotating = ref(false)
  const loadError = ref('')
  const enabled = ref(false)
  const apps = ref<WxCodeGatewayApp[]>([])
  const openids = ref<string[]>([])
  const dirty = ref(false)
  let loadSeq = 0
  let loadRequest: Promise<void> | null = null
  let pollTimer: ReturnType<typeof setInterval> | null = null

  function applySnapshot(data: WxCodeGatewaySnapshot, syncForm: boolean) {
    snapshot.value = data
    if (syncForm || !dirty.value) {
      enabled.value = data.config.enabled
      apps.value = data.config.apps.map(app => ({ ...app }))
      openids.value = [...(data.config.openids || [])]
      dirty.value = false
    }
  }

  async function load(syncForm = false) {
    if (loadRequest && !syncForm)
      return loadRequest
    const seq = ++loadSeq
    loading.value = true
    const request = (async () => {
      try {
        const { data } = await api.get('/api/admin/wx-code-gateway', { skipErrorToast: true } as any)
        if (seq !== loadSeq)
          return
        if (!data?.ok)
          throw new Error(data?.error || '读取 Code 网关配置失败')
        applySnapshot(data.data, syncForm)
        loadError.value = ''
      }
      catch (error: any) {
        if (seq !== loadSeq)
          return
        loadError.value = error?.response?.data?.error || error?.message || '读取 Code 网关配置失败'
      }
      finally {
        if (seq === loadSeq) {
          loading.value = false
          loadRequest = null
        }
      }
    })()
    loadRequest = request
    return request
  }

  function markDirty() {
    dirty.value = true
  }

  function addApp(app: WxCodeGatewayApp = { appId: '', name: '' }) {
    if (app.appId && apps.value.some(item => item.appId.toLowerCase() === app.appId.toLowerCase()))
      return
    apps.value = [...apps.value, { ...app }]
    markDirty()
  }

  function removeApp(index: number) {
    apps.value = apps.value.filter((_, i) => i !== index)
    markDirty()
  }

  function toggleOpenid(openid: string, checked: boolean) {
    if (!openid)
      return
    const set = new Set(openids.value)
    if (checked)
      set.add(openid)
    else
      set.delete(openid)
    openids.value = [...set]
    markDirty()
  }

  /** 已开放但当前没有对应账号的 openid（账号被删除且尚未重新扫码），需要单独展示以便取消开放。 */
  const orphanOpenids = computed(() => {
    const known = new Set((snapshot.value?.accounts || []).map(account => account.openid).filter(Boolean))
    return openids.value.filter(openid => !known.has(openid))
  })

  const invalidApps = computed(() => apps.value
    .map((app, index) => ({ app, index }))
    .filter(({ app }) => !WX_APP_ID_PATTERN.test(app.appId.trim())))

  async function save() {
    if (saving.value)
      return
    if (invalidApps.value.length) {
      options.showAlert('请修正格式不正确的 AppID（wx 开头加 16 位十六进制）', 'danger')
      return
    }
    saving.value = true
    try {
      const { data } = await api.post('/api/admin/wx-code-gateway', {
        enabled: enabled.value,
        apps: apps.value.map(app => ({ appId: app.appId.trim(), name: app.name.trim() })),
        openids: openids.value,
      }, { skipErrorToast: true } as any)
      if (!data?.ok)
        throw new Error(data?.error || '保存失败')
      applySnapshot(data.data, true)
      options.showAlert('Code 网关设置已保存', 'primary')
    }
    catch (error: any) {
      options.showAlert(error?.response?.data?.error || error?.message || '保存 Code 网关设置失败', 'danger')
    }
    finally {
      saving.value = false
    }
  }

  async function regenerateToken() {
    if (rotating.value)
      return
    rotating.value = true
    try {
      const { data } = await api.post('/api/admin/wx-code-gateway/token', {}, { skipErrorToast: true } as any)
      if (!data?.ok)
        throw new Error(data?.error || '重置失败')
      applySnapshot(data.data, false)
      options.showAlert('已生成新 Token，旧地址立即失效，请同步更新面板变量', 'primary')
    }
    catch (error: any) {
      options.showAlert(error?.response?.data?.error || error?.message || '重置 Token 失败', 'danger')
    }
    finally {
      rotating.value = false
    }
  }

  const canPoll = typeof document !== 'undefined'
  function onVisibilityChange() {
    if (!document.hidden)
      void load()
  }
  if (canPoll) {
    pollTimer = setInterval(() => {
      if (!document.hidden && snapshot.value?.config.enabled)
        void load()
    }, RECENT_POLL_MS)
    document.addEventListener('visibilitychange', onVisibilityChange)
  }
  onUnmounted(() => {
    loadSeq += 1
    if (pollTimer)
      clearInterval(pollTimer)
    if (canPoll)
      document.removeEventListener('visibilitychange', onVisibilityChange)
  })

  return {
    snapshot,
    loading,
    saving,
    rotating,
    loadError,
    enabled,
    apps,
    openids,
    orphanOpenids,
    dirty,
    invalidApps,
    load,
    markDirty,
    addApp,
    removeApp,
    toggleOpenid,
    save,
    regenerateToken,
  }
}
