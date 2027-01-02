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
  任务运行时才出现的浏览器通知授权入口（2026-01-02）。
  过去 App.vue 在任意第一次 pointerdown/keydown 时申请权限，点一下 Git 就弹授权框；
  现在改成任务跑起来时才给出「完成后通知我」这一行，用户点了才在手势里同步申请。
  任务没在跑、权限已定、或用户点过 / 关过之后都不再出现。
-->
<script setup lang="ts">
import { computed, ref, watch } from 'vue'
import { $t } from '@/lang/static'
import { useConfigStore } from '@stores/configStore'
import {
  hasNotifyOptInChoice,
  notificationPermission,
  rememberNotifyOptInChoice,
  requestNotificationPermission,
  shouldPromptNotifyPermission,
  type NotifyPermission,
} from '@/utils/taskNotify'

const props = defineProps<{
  /** 当前是否有任务正在运行（App.vue 从 useTaskNotifier 的只读状态传入） */
  running: boolean
}>()

const configStore = useConfigStore()

const permission = ref<NotifyPermission>(notificationPermission())
const decided = ref(hasNotifyOptInChoice())

// 每次任务开始跑时重读一次权限：用户可能刚在设置页或地址栏改过
watch(() => props.running, (running) => {
  if (running) permission.value = notificationPermission()
})

const visible = computed(() => shouldPromptNotifyPermission({
  running: props.running,
  prefEnabled: !!configStore.notifyBrowserOnTaskDone,
  permission: permission.value,
  decided: decided.value,
}))

function onEnable() {
  permission.value = notificationPermission()
  if (permission.value !== 'default') return
  // 记住了选择：无论授权成功还是被拒绝，之后都不再出现
  rememberNotifyOptInChoice()
  decided.value = true
  // ⚠️ 必须在 click 用户手势里同步调用，前面不能 await 任何东西
  // （否则 requestPermission 掉出用户手势，浏览器直接返回 default）
  requestNotificationPermission()
    .then((result) => {
      permission.value = result
    })
    .catch(() => {})
}

function onDismiss() {
  rememberNotifyOptInChoice()
  decided.value = true
}
</script>

<template>
  <div v-if="visible" class="task-notify-optin" role="status" aria-live="polite">
    <span class="task-notify-optin__text">{{ $t('@76A11:任务运行中 · 完成后通知我') }}</span>
    <button type="button" class="task-notify-optin__action" @click="onEnable">
      {{ $t('@76A11:通知我') }}
    </button>
    <button
      type="button"
      class="task-notify-optin__close"
      :aria-label="$t('@76A11:不再提示')"
      :title="$t('@76A11:不再提示')"
      @click="onDismiss"
    >×</button>
  </div>
</template>

<style scoped>
.task-notify-optin {
  position: fixed;
  left: 50%;
  bottom: 40px;
  transform: translateX(-50%);
  z-index: var(--z-menu-float);
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: 6px 8px 6px 12px;
  background: var(--bg-container);
  box-shadow: var(--shadow-md);
  border: none;
  border-radius: 0;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  line-height: 1.4;
  white-space: nowrap;
}

.task-notify-optin__text {
  color: var(--text-secondary);
}

.task-notify-optin__action {
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--color-primary);
  font: inherit;
  font-weight: 600;
  padding: 2px 6px;
  cursor: pointer;
}

.task-notify-optin__action:hover,
.task-notify-optin__action:focus-visible {
  background: var(--bg-container-hover);
  outline: none;
}

.task-notify-optin__close {
  border: none;
  border-radius: 0;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  font-size: 16px;
  line-height: 1;
  padding: 2px 6px;
  cursor: pointer;
}

.task-notify-optin__close:hover,
.task-notify-optin__close:focus-visible {
  color: var(--text-primary);
  background: var(--bg-container-hover);
  outline: none;
}
</style>
