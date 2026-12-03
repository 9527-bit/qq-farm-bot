<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import BaseButton from '@/components/ui/BaseButton.vue'
import BaseInput from '@/components/ui/BaseInput.vue'
import BaseSwitch from '@/components/ui/BaseSwitch.vue'
import {
  buildGatewayBaseUrl,
  useWxCodeGateway,
  WX_APP_ID_PATTERN,
  WX_CODE_GATEWAY_PRESETS,
} from '@/composables/useWxCodeGateway'
import { useToastStore } from '@/stores/toast'

const toast = useToastStore()
const {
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
  load,
  markDirty,
  addApp,
  removeApp,
  toggleOpenid,
  save,
  regenerateToken,
} = useWxCodeGateway({
  showAlert: (message, type) => (type === 'danger' ? toast.error(message) : toast.success(message)),
})

const showToken = ref(false)
const confirmRotate = ref(false)

const baseUrl = computed(() => buildGatewayBaseUrl(snapshot.value))
const maskedBaseUrl = computed(() => {
  const url = baseUrl.value
  const token = snapshot.value?.config.token || ''
  return token && !showToken.value ? url.replace(token, `${token.slice(0, 4)}••••••••`) : url
})
const listenText = computed(() => {
  const status = snapshot.value?.status
  if (!status?.configured)
    return '未配置监听端口'
  if (status.error)
    return `监听失败：${status.error}`
  return status.listening ? `${status.host}:${status.port}` : '启动中'
})
const listenOk = computed(() => !!snapshot.value?.status.listening)
const selectedOpenids = computed(() => openids.value)
const presetsToShow = computed(() => WX_CODE_GATEWAY_PRESETS
  .filter(preset => !apps.value.some(app => app.appId.toLowerCase() === preset.appId.toLowerCase())))

function formatTime(ts: number) {
  if (!ts)
    return '-'
  const d = new Date(ts)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

function maskOpenid(openid: string) {
  return openid.length > 10 ? `${openid.slice(0, 6)}…${openid.slice(-4)}` : openid
}

async function copyText(text: string, label: string) {
  if (!text)
    return
  try {
    await navigator.clipboard.writeText(text)
    toast.success(`${label}已复制`)
  }
  catch {
    toast.error('复制失败，请手动选中文本复制')
  }
}

async function handleRotate() {
  if (!confirmRotate.value) {
    confirmRotate.value = true
    setTimeout(() => {
      confirmRotate.value = false
    }, 5000)
    return
  }
  confirmRotate.value = false
  await regenerateToken()
}

onMounted(() => {
  void load(true)
})
</script>

<template>
  <div class="border border-gray-200 rounded-lg bg-white p-4 dark:border-gray-700 dark:bg-gray-800">
    <div class="mb-3 flex flex-wrap items-center justify-between gap-2">
      <h4 class="flex items-center gap-2 text-base text-gray-900 font-bold dark:text-gray-100">
        <div class="i-carbon-api-1" />
        微信 Code 网关
      </h4>
      <BaseButton variant="secondary" size="sm" :loading="loading" @click="load()">
        <span class="i-carbon-renew" />
        刷新
      </BaseButton>
    </div>

    <div v-if="loadError && !snapshot" class="rounded-lg bg-red-50 px-4 py-3 text-sm text-red-700 dark:bg-red-900/20 dark:text-red-200">
      {{ loadError }}
    </div>
    <div v-else-if="!snapshot" class="px-4 py-6 text-center text-sm text-gray-500 dark:text-gray-400">
      加载中…
    </div>

    <template v-else>
      <div class="grid mb-3 gap-3 sm:grid-cols-3">
        <div class="rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            网关状态
          </div>
          <div class="mt-1 font-semibold" :class="snapshot.config.enabled ? 'text-green-600 dark:text-green-400' : ''">
            {{ snapshot.config.enabled ? '已开启' : '已关闭' }}
          </div>
        </div>
        <div class="rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            内网监听
          </div>
          <div class="mt-1 break-all font-semibold" :class="listenOk ? 'text-green-600 dark:text-green-400' : 'text-amber-600 dark:text-amber-400'">
            {{ listenText }}
          </div>
        </div>
        <div class="rounded-lg bg-gray-50 px-4 py-3 text-sm text-gray-700 dark:bg-gray-900/40 dark:text-gray-200">
          <div class="text-xs text-gray-500 dark:text-gray-400">
            开放范围
          </div>
          <div class="mt-1 font-semibold">
            {{ snapshot.config.openids.length }} 个微信 · {{ snapshot.config.apps.length }} 个 AppID
          </div>
        </div>
      </div>

      <div v-if="!snapshot.status.configured" class="mb-3 rounded-lg bg-amber-50 px-4 py-3 text-xs text-amber-800 dark:bg-amber-900/20 dark:text-amber-200">
        部署环境未设置 WX_CODE_GATEWAY_PORT，网关端口不会监听。
      </div>

      <div class="mb-3 rounded-lg bg-gray-50 px-4 py-3 text-xs text-gray-600 leading-relaxed dark:bg-gray-900/40 dark:text-gray-300">
        兼容 yyb_go 的 <code>GET /accounts</code> 与 <code>POST /wxapp/getCode</code>，仅接受内网来源；
        每个账号对单个 AppID 每小时最多 {{ snapshot.limits.perAppHourly }} 次，账号合计每小时最多 {{ snapshot.limits.perAccountHourly }} 次。
        外部脚本与农场共用同一份微信凭据，任何一方触发风控都可能影响另一方。
      </div>

      <div class="text-sm space-y-4">
        <BaseSwitch v-model="enabled" label="开启 Code 网关" @update:model-value="markDirty" />

        <div>
          <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <span class="text-sm text-gray-700 font-medium dark:text-gray-300">网关地址（wx_server_url）</span>
            <div class="flex gap-2">
              <BaseButton variant="text" size="sm" @click="showToken = !showToken">
                {{ showToken ? '隐藏 Token' : '显示 Token' }}
              </BaseButton>
              <BaseButton variant="secondary" size="sm" @click="copyText(baseUrl, '网关地址')">
                <span class="i-carbon-copy" />
                复制
              </BaseButton>
            </div>
          </div>
          <input
            :value="maskedBaseUrl"
            readonly
            aria-label="网关地址"
            class="w-full border border-gray-200 rounded-lg bg-gray-50 px-3 py-2 text-xs text-gray-700 font-mono dark:border-gray-700 dark:bg-gray-900/40 dark:text-gray-200"
          >
          <div class="mt-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-gray-500 dark:text-gray-400">
            <span>主机名按 Docker 共享网络中的农场容器名填写；Token 泄露后请立即重置。</span>
            <BaseButton :variant="confirmRotate ? 'danger' : 'secondary'" size="sm" :loading="rotating" @click="handleRotate">
              {{ confirmRotate ? '再次点击确认重置' : '重置 Token' }}
            </BaseButton>
          </div>
        </div>

        <div>
          <div class="mb-1.5 flex flex-wrap items-center justify-between gap-2">
            <span class="text-sm text-gray-700 font-medium dark:text-gray-300">AppID 白名单</span>
            <div class="flex flex-wrap gap-2">
              <BaseButton
                v-for="preset in presetsToShow"
                :key="preset.appId"
                variant="secondary"
                size="sm"
                @click="addApp(preset)"
              >
                + {{ preset.name }}
              </BaseButton>
              <BaseButton variant="secondary" size="sm" @click="addApp()">
                <span class="i-carbon-add" />
                添加
              </BaseButton>
            </div>
          </div>
          <div v-if="!apps.length" class="border border-gray-200 rounded-lg border-dashed px-4 py-3 text-center text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
            白名单为空时拒绝所有 AppID
          </div>
          <div v-for="(app, index) in apps" :key="index" class="mb-2 flex flex-wrap items-start gap-2 sm:flex-nowrap">
            <BaseInput
              v-model="app.appId"
              type="text"
              placeholder="wx 开头的 AppID"
              class="min-w-0 flex-1 font-mono"
              :error="app.appId && !WX_APP_ID_PATTERN.test(app.appId.trim()) ? 'AppID 格式不正确' : ''"
              @update:model-value="markDirty"
            />
            <BaseInput
              v-model="app.name"
              type="text"
              placeholder="备注名称"
              class="min-w-0 flex-1"
              @update:model-value="markDirty"
            />
            <BaseButton variant="ghost" size="sm" aria-label="移除该 AppID" @click="removeApp(index)">
              <span class="i-carbon-trash-can" />
            </BaseButton>
          </div>
        </div>

        <div>
          <div class="mb-1.5 text-sm text-gray-700 font-medium dark:text-gray-300">
            开放给网关的微信账号
          </div>
          <div v-if="!snapshot.accounts.length" class="border border-gray-200 rounded-lg border-dashed px-4 py-3 text-center text-xs text-gray-500 dark:border-gray-700 dark:text-gray-400">
            暂无微信扫码账号
          </div>
          <div class="grid gap-2 sm:grid-cols-2">
            <label
              v-for="account in snapshot.accounts"
              :key="account.id"
              class="flex items-start gap-3 border border-gray-200 rounded-lg px-3 py-2 dark:border-gray-700"
              :class="[
                account.openid && openids.includes(account.openid) ? 'bg-green-50/60 dark:bg-green-900/10' : '',
                account.openid ? 'cursor-pointer' : 'cursor-not-allowed opacity-60',
              ]"
            >
              <input
                type="checkbox"
                class="mt-1"
                :disabled="!account.openid"
                :checked="!!account.openid && openids.includes(account.openid)"
                @change="toggleOpenid(account.openid, ($event.target as HTMLInputElement).checked)"
              >
              <div class="min-w-0 flex-1">
                <div class="flex flex-wrap items-center gap-2">
                  <span class="truncate text-gray-900 font-medium dark:text-gray-100">{{ account.name || account.id }}</span>
                  <span
                    class="rounded px-1.5 py-0.5 text-[11px]"
                    :class="account.blocked
                      ? 'bg-red-100 text-red-700 dark:bg-red-900/30 dark:text-red-300'
                      : account.credentialReady
                        ? 'bg-green-100 text-green-700 dark:bg-green-900/30 dark:text-green-300'
                        : 'bg-gray-100 text-gray-600 dark:bg-gray-700 dark:text-gray-300'"
                  >
                    {{ account.blocked ? '授权失效' : account.credentialReady ? '凭据可用' : '无凭据' }}
                  </span>
                </div>
                <div class="mt-0.5 flex items-center gap-1 text-xs text-gray-500 font-mono dark:text-gray-400">
                  <span class="truncate">{{ account.openid ? maskOpenid(account.openid) : '未记录 openid' }}</span>
                  <button
                    v-if="account.openid"
                    type="button"
                    class="i-carbon-copy flex-none hover:text-gray-700 dark:hover:text-gray-200"
                    aria-label="复制 openid"
                    @click.prevent="copyText(account.openid, 'openid')"
                  />
                </div>
              </div>
            </label>
            <label
              v-for="openid in orphanOpenids"
              :key="`orphan-${openid}`"
              class="flex cursor-pointer items-start gap-3 border border-amber-200 rounded-lg border-dashed px-3 py-2 dark:border-amber-800"
            >
              <input
                type="checkbox"
                class="mt-1"
                checked
                @change="toggleOpenid(openid, ($event.target as HTMLInputElement).checked)"
              >
              <div class="min-w-0 flex-1">
                <div class="text-amber-700 font-medium dark:text-amber-300">
                  账号已删除
                </div>
                <div class="mt-0.5 truncate text-xs text-gray-500 font-mono dark:text-gray-400">
                  {{ maskOpenid(openid) }} · 重新扫码添加后自动恢复开放
                </div>
              </div>
            </label>
          </div>
          <div v-if="selectedOpenids.length" class="mt-2 flex flex-wrap items-center gap-2 text-xs text-gray-500 dark:text-gray-400">
            <span>已选 openid（sf_openid 等变量，用 &amp; 分隔）</span>
            <BaseButton variant="text" size="sm" @click="copyText(selectedOpenids.join('&'), 'openid 列表')">
              复制
            </BaseButton>
          </div>
        </div>
      </div>

      <div class="mt-3 flex flex-wrap items-center justify-end gap-2">
        <span v-if="dirty" class="text-xs text-amber-600 dark:text-amber-400">有未保存的修改</span>
        <BaseButton variant="primary" size="sm" :loading="saving" @click="save">
          保存
        </BaseButton>
      </div>

      <div class="mt-4">
        <div class="mb-1.5 text-sm text-gray-700 font-medium dark:text-gray-300">
          最近调用
        </div>
        <div v-if="!snapshot.recentCalls.length" class="rounded-lg bg-gray-50 px-4 py-3 text-center text-xs text-gray-500 dark:bg-gray-900/40 dark:text-gray-400">
          暂无调用记录（服务重启后清空）
        </div>
        <ul v-else class="max-h-64 overflow-y-auto border border-gray-200 rounded-lg text-xs divide-y divide-gray-100 dark:border-gray-700 dark:divide-gray-700">
          <li v-for="(call, index) in snapshot.recentCalls" :key="`${call.ts}-${index}`" class="flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2">
            <span class="text-gray-500 font-mono dark:text-gray-400">{{ formatTime(call.ts) }}</span>
            <span :class="call.ok ? 'text-green-600 dark:text-green-400' : 'text-red-600 dark:text-red-400'">
              {{ call.ok ? '成功' : '失败' }}
            </span>
            <span class="text-gray-800 dark:text-gray-200">{{ call.appName || call.appId || '-' }}</span>
            <span class="text-gray-600 dark:text-gray-300">{{ call.accountName || call.accountId || '-' }}</span>
            <span class="text-gray-500 dark:text-gray-400">{{ (call.durationMs / 1000).toFixed(1) }}s{{ call.coalesced ? ' · 合并' : '' }}</span>
            <span v-if="!call.ok && call.error" class="basis-full break-all text-red-600 dark:text-red-400">{{ call.error }}</span>
          </li>
        </ul>
      </div>
    </template>
  </div>
</template>
