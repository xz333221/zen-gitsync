<!--
  ~ Copyright 2026 xz333221
  ~
  ~ Licensed under the Apache License, Version 2.0 (the "License");
  ~ you may not use this file except in compliance with the License.
  ~ You may obtain a copy of the License at
  ~
  ~     http://www.apache.org/licenses/LICENSE-2.0
  ~
  ~ Unless required by applicable law or agreed to in writing, software
  ~ distributed under the License is distributed on an "AS IS" BASIS,
  ~ WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  ~ See the License for the specific language governing permissions and
  ~ limitations under the License.
  -->

<!--
  设置 → 智能体设置 →「模型中心连接」面板。

  交互与 PeerSettingsPanel 一致：分区用平铺 + 分隔线，不做「单层边框 + 圆角」的卡片。
  读取 /api/cloud-relay/status；绑定走 /api/cloud-relay/bind（绑定码换令牌由服务端完成，
  令牌只落本机 config.json，界面接口永不回显）。
-->
<script setup lang="ts">
import { computed, onMounted, onUnmounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { $t } from '@/lang/static'

interface CloudRelayStatus {
  bound: boolean
  url: string
  hubUrl?: string
  deviceId: string
  name: string
  defaultName?: string
  platform?: string
  state: string
  connected: boolean
  connecting?: boolean
  error: string
  reconnectAttempt?: number
  lastConnectedAt?: number
  unbound?: boolean
}

const status = reactive<CloudRelayStatus>({
  bound: false,
  url: 'https://ai.flowdash.cn',
  hubUrl: 'https://ai.flowdash.cn',
  deviceId: '',
  name: '',
  defaultName: '',
  state: 'disconnected',
  connected: false,
  connecting: false,
  error: '',
})

const hubUrlInput = ref('https://ai.flowdash.cn')
const nameInput = ref('')
const bindCode = ref('')
const loaded = ref(false)
const loading = ref(false)
const busy = ref(false)
const loadError = ref('')
let timer: ReturnType<typeof setInterval> | null = null
let hydratedInputs = false

const bound = computed(() => status.bound === true)
const nameDirty = computed(() => {
  const next = nameInput.value.trim()
  return Boolean(next) && next !== String(status.name || '')
})
const defaultName = computed(() => status.defaultName || '')

function applyStatus(info: Partial<CloudRelayStatus> | null | undefined, { hydrate = false } = {}) {
  if (!info) return
  Object.assign(status, info)
  if (!status.hubUrl) status.hubUrl = status.url || 'https://ai.flowdash.cn'
  if (hydrate || !hydratedInputs) {
    hubUrlInput.value = status.url || 'https://ai.flowdash.cn'
    nameInput.value = status.name || status.defaultName || ''
    hydratedInputs = true
  } else if (status.bound && !nameInput.value.trim()) {
    nameInput.value = status.name || ''
  }
  if (!status.bound && !status.name && !nameInput.value.trim()) {
    nameInput.value = status.defaultName || ''
  }
}

function stateLabel(): string {
  if (status.state === 'connected' && status.connected) return $t('@CLOUD:已连接')
  if (status.state === 'connecting') return $t('@CLOUD:连接中…')
  if (status.state === 'auth_failed') return $t('@CLOUD:令牌失效')
  if (status.state === 'unbound') return $t('@CLOUD:已解绑')
  return $t('@CLOUD:未连接')
}

function stateClass(): string {
  if (status.state === 'connected' && status.connected) return 'is-on'
  if (status.state === 'connecting') return 'is-pending'
  if (status.state === 'auth_failed') return 'is-error'
  return 'is-off'
}

async function readJson(res: Response) {
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || data.success === false) {
    throw new Error(data?.error || data?.message || `HTTP ${res.status}`)
  }
  return data
}

async function refresh({ silent = false } = {}) {
  if (loading.value) return
  loading.value = true
  if (!silent) loadError.value = ''
  try {
    const data = await readJson(await fetch('/api/cloud-relay/status'))
    applyStatus(data?.status || data, { hydrate: !hydratedInputs })
    loaded.value = true
  } catch (err: any) {
    if (!silent) loadError.value = String(err?.message || err)
  } finally {
    loading.value = false
  }
}

async function bind() {
  const code = bindCode.value.trim()
  if (!code) {
    ElMessage.warning($t('@CLOUD:请填写绑定码'))
    return
  }
  busy.value = true
  loadError.value = ''
  try {
    const data = await readJson(await fetch('/api/cloud-relay/bind', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        hubUrl: hubUrlInput.value.trim() || 'https://ai.flowdash.cn',
        name: nameInput.value.trim() || defaultName.value || undefined,
        code,
      }),
    }))
    applyStatus(data?.status)
    bindCode.value = ''
    ElMessage.success($t('@CLOUD:绑定成功，正在连接模型中心'))
    await refresh({ silent: true })
  } catch (err: any) {
    const message = String(err?.message || err)
    loadError.value = message
    ElMessage.error(message)
  } finally {
    busy.value = false
  }
}

async function saveName() {
  if (!nameDirty.value) return
  busy.value = true
  try {
    const data = await readJson(await fetch('/api/cloud-relay/name', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: nameInput.value.trim() }),
    }))
    applyStatus(data?.status)
    ElMessage.success($t('@CLOUD:设备名已保存'))
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  } finally {
    busy.value = false
  }
}

async function unbind() {
  try {
    await ElMessageBox.confirm(
      $t('@CLOUD:确定解绑？本机会断开模型中心连接并清除设备令牌。'),
      $t('@CLOUD:解除绑定'),
      { type: 'warning' }
    )
  } catch {
    return
  }
  busy.value = true
  try {
    const data = await readJson(await fetch('/api/cloud-relay/unbind', { method: 'POST' }))
    applyStatus(data?.status)
    ElMessage.success($t('@CLOUD:已解绑并清除本机令牌'))
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  } finally {
    busy.value = false
  }
}

onMounted(async () => {
  await refresh()
  timer = setInterval(() => {
    void refresh({ silent: true })
  }, 3000)
})

onUnmounted(() => {
  if (timer) clearInterval(timer)
  timer = null
})
</script>

<template>
  <div class="cr-panel">
    <div v-if="loadError" class="cr-error">
      <span>{{ $t('@CLOUD:操作失败：{msg}', { msg: loadError }) }}</span>
      <button class="cr-btn" type="button" @click="refresh()">{{ $t('@CLOUD:重试') }}</button>
    </div>

    <div class="cr-state-row">
      <span class="cr-state" :class="stateClass()">
        <span class="cr-dot" />
        {{ stateLabel() }}
      </span>
      <span v-if="bound && status.deviceId" class="cr-device-id">{{ $t('@CLOUD:设备 ID') }} {{ status.deviceId }}</span>
      <button class="cr-btn cr-btn--ghost cr-refresh" type="button" :disabled="loading" @click="refresh()">
        {{ loading ? $t('@CLOUD:刷新中…') : $t('@CLOUD:刷新') }}
      </button>
    </div>

    <div class="cr-form">
      <div class="cr-field">
        <label class="cr-label" for="cloud-relay-url">{{ $t('@CLOUD:网站地址') }}</label>
        <input
          id="cloud-relay-url"
          v-model="hubUrlInput"
          class="cr-input"
          placeholder="https://ai.flowdash.cn"
          :disabled="busy"
        />
      </div>

      <div class="cr-field">
        <label class="cr-label" for="cloud-relay-name">{{ $t('@CLOUD:设备名') }}</label>
        <input
          id="cloud-relay-name"
          v-model="nameInput"
          class="cr-input"
          maxlength="100"
          :placeholder="defaultName || $t('@CLOUD:默认使用本机主机名')"
          :disabled="busy"
        />
      </div>

      <div v-if="!bound" class="cr-field cr-field--full">
        <label class="cr-label" for="cloud-relay-code">{{ $t('@CLOUD:绑定码') }}</label>
        <input
          id="cloud-relay-code"
          v-model="bindCode"
          class="cr-input cr-input--code"
          maxlength="32"
          autocomplete="off"
          :placeholder="$t('@CLOUD:在网站「我的 AI」里添加设备生成的一次性绑定码')"
          :disabled="busy"
          @keyup.enter="bind"
        />
      </div>
    </div>

    <div class="cr-actions">
      <template v-if="!bound">
        <button class="cr-btn cr-btn--primary" type="button" :disabled="busy || !bindCode.trim()" @click="bind">
          {{ busy ? $t('@CLOUD:绑定中…') : $t('@CLOUD:绑定并连接') }}
        </button>
      </template>
      <template v-else>
        <button class="cr-btn cr-btn--primary" type="button" :disabled="busy || !nameDirty" @click="saveName">
          {{ busy ? $t('@CLOUD:保存中…') : $t('@CLOUD:保存设备名') }}
        </button>
        <button class="cr-btn cr-btn--danger" type="button" :disabled="busy" @click="unbind">
          {{ $t('@CLOUD:解绑') }}
        </button>
      </template>
      <span v-if="status.state === 'auth_failed'" class="cr-hint-inline cr-hint-inline--error">
        {{ $t('@CLOUD:令牌失效，请重新绑定') }}
      </span>
    </div>

    <div v-if="bound" class="cr-info">
      <span class="cr-info-item">
        <span class="cr-label">{{ $t('@CLOUD:Hub 地址') }}</span>
        <code class="cr-code">{{ status.hubUrl || status.url }}</code>
      </span>
      <span class="cr-info-item">
        <span class="cr-label">{{ $t('@CLOUD:设备名') }}</span>
        <span class="cr-info-value">{{ status.name }}</span>
      </span>
    </div>

    <p v-if="status.error && bound" class="cr-inline-error">{{ status.error }}</p>

    <p class="cr-hint">
      {{ $t('@CLOUD:在网站「我的 AI」登录后添加设备，生成一次性绑定码填在这里；连接后手机网页即可查看本机会话并继续聊天。') }}
    </p>
  </div>
</template>

<style scoped>
/* 与 PeerSettingsPanel 同一套平铺语言：分区之间靠留白 + 分隔线，不套圆角描边卡片 */
.cr-panel {
  display: flex;
  flex-direction: column;
  gap: 12px;
  min-width: 0;
  color: var(--text-primary);
  container-type: inline-size;
}

.cr-error {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 9px 12px;
  font-size: 12px;
  color: var(--role-error-ink, #e5484d);
  background: color-mix(in srgb, var(--role-error-ink, #e5484d) 8%, transparent);
  border-radius: var(--radius-md);
}

.cr-state-row {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.cr-state {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 2px 9px;
  border-radius: var(--radius-pill, 999px);
  background: var(--bg-subtle);
  font-size: 11.5px;
  line-height: 1.6;
  color: var(--text-meta);
}

.cr-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.8;
}

.cr-state.is-on {
  color: var(--role-done-ink, #3f9d5a);
  background: color-mix(in srgb, var(--role-done-ink, #3f9d5a) 10%, transparent);
}

.cr-state.is-pending {
  color: var(--role-active-ink, var(--color-primary));
  background: color-mix(in srgb, var(--role-active-ink, var(--color-primary)) 10%, transparent);
}

.cr-state.is-error {
  color: var(--role-error-ink, #e5484d);
  background: color-mix(in srgb, var(--role-error-ink, #e5484d) 10%, transparent);
}

.cr-device-id {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-meta);
}

.cr-refresh {
  margin-left: auto;
}

.cr-form {
  display: grid;
  grid-template-columns: minmax(0, 1.2fr) minmax(0, 1fr);
  gap: 10px 14px;
  align-items: start;
}

.cr-field {
  display: flex;
  flex-direction: column;
  gap: 5px;
  min-width: 0;
}

.cr-field--full {
  grid-column: 1 / -1;
}

@container (max-width: 420px) {
  .cr-form {
    grid-template-columns: minmax(0, 1fr);
  }
  .cr-field--full {
    grid-column: auto;
  }
}

.cr-label {
  font-size: 12px;
  font-weight: 500;
  line-height: 1.4;
  color: var(--text-secondary);
}

.cr-input {
  width: 100%;
  height: 34px;
  box-sizing: border-box;
  padding: 0 10px;
  font-size: 12.5px;
  font-family: inherit;
  color: var(--text-primary);
  background: var(--bg-input);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  outline: none;
  transition: border-color var(--transition-fast) var(--ease-custom),
    box-shadow var(--transition-fast) var(--ease-custom);
}

.cr-input::placeholder {
  color: var(--text-meta);
}

.cr-input:hover {
  border-color: var(--border-input-hover);
}

.cr-input:focus {
  border-color: var(--color-primary);
  box-shadow: 0 0 0 3px var(--tint-primary-12);
}

.cr-input:disabled {
  opacity: 0.65;
  cursor: not-allowed;
}

.cr-input--code {
  font-family: var(--font-mono, monospace);
  letter-spacing: 0.08em;
  text-transform: uppercase;
}

.cr-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
}

.cr-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  height: 30px;
  padding: 0 11px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-primary);
  font-size: 12px;
  font-family: inherit;
  line-height: 1;
  cursor: pointer;
  white-space: nowrap;
  transition: background-color var(--transition-fast) var(--ease-custom),
    border-color var(--transition-fast) var(--ease-custom),
    color var(--transition-fast) var(--ease-custom);
}

.cr-btn:hover:not(:disabled) {
  background: var(--bg-hover);
  border-color: var(--border-input-hover);
}

.cr-btn:disabled {
  opacity: 0.5;
  cursor: not-allowed;
}

.cr-btn--primary {
  border-color: var(--color-primary);
  background: var(--color-primary);
  color: #fff;
}

.cr-btn--primary:hover:not(:disabled) {
  background: color-mix(in srgb, var(--color-primary) 88%, #fff);
  border-color: var(--color-primary);
}

.cr-btn--danger {
  color: var(--role-error-ink, #e5484d);
  border-color: color-mix(in srgb, var(--role-error-ink, #e5484d) 35%, var(--border-color));
}

.cr-btn--danger:hover:not(:disabled) {
  background: color-mix(in srgb, var(--role-error-ink, #e5484d) 8%, transparent);
}

.cr-btn--ghost {
  border-color: transparent;
  color: var(--text-secondary);
}

.cr-hint-inline {
  font-size: 11.5px;
  color: var(--text-meta);
}

.cr-hint-inline--error {
  color: var(--role-error-ink, #e5484d);
}

.cr-info {
  display: flex;
  flex-wrap: wrap;
  gap: 6px 16px;
  padding-top: 10px;
  border-top: 1px solid var(--border-color);
}

.cr-info-item {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.cr-code {
  padding: 1px 6px;
  border-radius: var(--radius-base);
  background: var(--bg-subtle);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-meta);
  word-break: break-all;
}

.cr-info-value {
  font-size: 12px;
  color: var(--text-primary);
}

.cr-inline-error {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--role-error-ink, #e5484d);
}

.cr-hint {
  margin: 0;
  font-size: 11.5px;
  line-height: 1.65;
  color: var(--text-meta);
}
</style>
