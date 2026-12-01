<script setup lang="ts">
import type { WxKickoutReloginConfig, WxKickoutReloginStatus } from '@/composables/settings/useWxKickoutRelogin'
import { computed } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'

const props = defineProps<{
  currentAccountName: string | null
  currentAccountId: string | number | null | undefined
  saving: boolean
  refreshing: boolean
  status: WxKickoutReloginStatus | null
  error?: string | null
}>()

const emit = defineEmits<{
  save: []
  refresh: []
}>()

const config = defineModel<WxKickoutReloginConfig>('config', { required: true })

function toLocalInput(iso: string) {
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts))
    return ''
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function formatDateTime(ts: number) {
  if (!Number.isFinite(ts) || ts <= 0)
    return ''
  const date = new Date(ts)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
}

const validUntilInput = computed({
  get: () => toLocalInput(config.value.validUntil),
  set: (value: string) => {
    if (!value) {
      config.value.validUntil = ''
      return
    }
    const ts = Date.parse(value)
    config.value.validUntil = Number.isFinite(ts) ? new Date(ts).toISOString() : ''
  },
})

const nextRunText = computed(() => {
  const ts = Number(props.status?.nextRunAt) || 0
  return ts ? ` · 下次 ${formatDateTime(ts)}` : ''
})

const expiresAtText = computed(() => {
  const ts = Number(props.status?.expiresAt) || 0
  return ts ? formatDateTime(ts) : ''
})

const dailyUsageText = computed(() => {
  if (!props.status)
    return ''
  const attempts = Number(props.status.attempts) || 0
  const limit = Number(props.status.dailyLimit ?? config.value.dailyLimit) || 0
  return limit > 0 ? `今日已自动连回 ${attempts}/${limit} 次` : `今日已自动连回 ${attempts} 次（不限）`
})

const statusLabel = computed(() => {
  if (!props.currentAccountId)
    return '未选择账号'
  if (props.error)
    return '状态读取失败'
  if (props.status?.blocked)
    return '微信授权已失效，请重新扫码'
  if (props.status?.enabled === false)
    return '自动连回已关闭'
  if (!props.status)
    return '状态读取中'
  if (!props.status.bound || !props.status.credentialReady)
    return '尚未保存可复用凭据，重新扫码一次即可'
  if (props.status.pending)
    return `已排程自动连回${nextRunText.value}`
  return '自动连回已就绪'
})

const statusTone = computed(() => {
  if (!props.currentAccountId)
    return 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300'
  if (props.error || props.status?.blocked)
    return 'bg-red-50 text-red-700 dark:bg-red-900/30 dark:text-red-300'
  if (!props.status || props.status?.enabled === false)
    return 'bg-gray-100 text-gray-500 dark:bg-gray-700 dark:text-gray-300'
  if (!props.status.bound || !props.status.credentialReady)
    return 'bg-amber-50 text-amber-700 dark:bg-amber-900/30 dark:text-amber-300'
  return 'bg-green-50 text-green-700 dark:bg-green-900/30 dark:text-green-300'
})

function extendValidUntil(hours: number) {
  config.value.validUntil = new Date(Date.now() + hours * 60 * 60_000).toISOString()
}
</script>

<template>
  <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <div>
        <h4 class="flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
          <div class="i-carbon-renew" />
          微信被踢自动连回
          <span v-if="currentAccountName" class="text-sm text-gray-500 font-normal dark:text-gray-400">
            ({{ currentAccountName }})
          </span>
        </h4>
        <p class="mt-0.5 text-xs text-gray-500 dark:text-gray-400">
          按当前账号保存，仅微信扫码账号生效；平时仅在后台静默保活长凭据，不打断在线挂机。
        </p>
      </div>
      <span class="rounded-full px-2.5 py-1 text-xs font-medium" :class="statusTone">
        {{ statusLabel }}
      </span>
    </div>

    <div v-if="!currentAccountId" class="py-4 text-center text-sm text-gray-500 dark:text-gray-400">
      请先在账号管理中选择需要配置的账号
    </div>

    <div v-else class="space-y-3">
      <p v-if="error" class="text-xs text-red-600 dark:text-red-400">
        {{ error }}
      </p>

      <div
        v-if="status && status.bound"
        class="flex flex-wrap items-center gap-x-4 gap-y-1 rounded bg-gray-50 px-3 py-2 text-xs text-gray-600 dark:bg-gray-900/40 dark:text-gray-300"
      >
        <span>{{ dailyUsageText }}</span>
        <span v-if="expiresAtText">长凭据有效期至 {{ expiresAtText }}（到期前 35~45 分钟自动续期）</span>
      </div>

      <div class="flex flex-wrap items-center gap-3">
        <BaseSwitch v-model="config.enabled" label="启用被踢自动连回" />
        <p class="text-xs text-gray-500 dark:text-gray-400">
          被踢下线或登录态失效（WS 400）后按退避重新换取全新 Code 自动连回，不重放旧 Code；普通网络断线保持原停止策略。
        </p>
      </div>

      <div class="grid grid-cols-1 gap-3 md:grid-cols-2">
        <BaseInput
          v-model.number="config.delayMinutes"
          label="重登延迟 (分钟)"
          type="number"
          min="0"
          max="4320"
          placeholder="0=默认递增退避"
        />
        <BaseInput
          v-model.number="config.dailyLimit"
          label="每日自动连回次数"
          type="number"
          min="0"
          max="999"
          placeholder="0=不限"
        />
      </div>

      <div class="flex flex-wrap items-end gap-2">
        <label class="flex flex-col gap-1">
          <span class="text-xs text-gray-500 dark:text-gray-400">自定义延迟有效期至</span>
          <input
            v-model="validUntilInput"
            type="datetime-local"
            class="w-52 border border-gray-200 rounded bg-white px-2 py-1.5 text-sm dark:border-gray-600 dark:bg-gray-800 dark:text-white"
          >
        </label>
        <BaseButton variant="secondary" size="sm" @click="extendValidUntil(6)">
          +6 小时
        </BaseButton>
        <BaseButton variant="secondary" size="sm" @click="extendValidUntil(24)">
          +24 小时
        </BaseButton>
        <BaseButton variant="text" size="sm" @click="config.validUntil = ''">
          不限期
        </BaseButton>
      </div>

      <p class="text-xs text-gray-500 dark:text-gray-400">
        延迟为 0 时使用 5 分钟 → 30 分钟 → 1 小时 → 3 小时的递增退避；每日上限默认 5 次（按 UTC 日切，北京时间 08:00 重置），填 0 表示不限次数（连续失败 3 次仍会熔断）。微信授权明确失效后必须重新扫码。
      </p>

      <div class="flex flex-wrap items-center justify-end gap-2">
        <BaseButton
          variant="secondary"
          size="sm"
          :loading="refreshing"
          :disabled="saving || !status?.credentialReady || status?.blocked"
          @click="emit('refresh')"
        >
          <span class="i-carbon-renew mr-1" />
          立即换码重连
        </BaseButton>
        <BaseButton size="sm" :loading="saving" :disabled="refreshing" @click="emit('save')">
          保存自动连回设置
        </BaseButton>
      </div>
    </div>
  </div>
</template>
