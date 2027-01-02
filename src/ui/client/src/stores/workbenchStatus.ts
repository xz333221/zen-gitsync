// Copyright 2026 xz333221
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
import { defineStore } from 'pinia'
import { computed, ref } from 'vue'

// 跨组件共享的 Workbench「活跃执行」数：ActivityBar 读它显示工作台图标角标。
//
// **有两个写者、同一口径**：
//   1. useWorkbenchBadgeWatch（App.vue 全局常驻，5s 轮询 /api/workbench/running-count）——
//      不依赖工作台视图是否打开过，左栏角标从页面启动时就跟着跑；
//   2. useOrchestrator.loadOrchestrator()（WorkbenchBoard 挂载/激活时轮询 /api/workbench/orchestrator）
//      写 running.length —— 与第 1 条同源同值，工作台打开时两边写同一个数，不冲突。
// 这一个数就是看板表头那个「活跃执行」——服务端 buildRunningAgents 的口径（running | pending，
// 含别的 g ui 实例正在跑的 job），所以左栏角标与表头永远同源同值。
//
// 以前这里是"客户端本地 jobs 数组里 status === 'running' 的条数"，与表头差三处：
// 漏 pending、漏别的实例起的 job（SSE 的 bus 是进程内的）、且只在打开工作台那一刻取过一次快照。
// 2026-10-04 用户截图里左栏 2 / 表头 3 就是这么来的 —— 别再往回改成本地数。
export const useWorkbenchStatusStore = defineStore('workbenchStatus', () => {
  const runningCount = ref(0)

  function setRunning(n: number) {
    runningCount.value = Math.max(0, n | 0)
  }

  const hasRunning = computed(() => runningCount.value > 0)

  // ── 「有任务已完成、但用户还没点进工作台看过」的未读计数（2026-12-31） ──
  //
  // 为什么另起一个数而不是并进 runningCount：
  //   · runningCount 是服务端活跃执行快照（轮询写），完成后就归零 —— 任务跑完那一刻
  //     如果用户正看着别的面板，左栏的绿角标直接消失，等于什么都没提醒到；
  //   · 这个数只由客户端事件（useTaskNotifier 看到 running → done 跃迁）累加，
  //     用户切到工作台视图即清零（App.vue 的 activeView watch + ActivityBar 点击），
  //     是一个"看过就算了"的轻量未读提示，不写服务端、不弹窗。
  // 页面刷新会丢（没落盘）：本来就只是提醒"刚才跑完的那条"，历史已完成任务在工作台里
  // 一直都看得到，不值得为它再扩接口/写 localStorage。
  const doneUnseenCount = ref(0)

  function markDoneUnseen(n = 1) {
    doneUnseenCount.value = Math.min(999, doneUnseenCount.value + Math.max(0, n | 0))
  }

  function clearDoneUnseen() {
    doneUnseenCount.value = 0
  }

  const hasDoneUnseen = computed(() => doneUnseenCount.value > 0)

  // ── 「从别处跳到工作台某条任务」（2027-01-01，复审 C2 回执按钮「打开任务」）──
  //
  // g ai 对话里的任务回执卡点了「打开任务」：AgentView 派发 window 事件 → App.vue 切到
  // 工作台视图并把请求写在这里 → WorkbenchView（KeepAlive 常驻）看到 nonce 变化就
  // openTaskFromBoard 打开那条任务。nonce 递增是为了「同一条任务连点两次」也能再触发。
  const pendingOpenTask = ref<{ taskId: string; projectPath: string; nonce: number } | null>(null)
  let openTaskNonce = 0

  function requestOpenTask(taskId: string, projectPath = '') {
    const id = String(taskId || '').trim()
    if (!id) return
    openTaskNonce += 1
    pendingOpenTask.value = { taskId: id, projectPath: String(projectPath || ''), nonce: openTaskNonce }
  }

  function clearPendingOpenTask(nonce?: number) {
    if (!pendingOpenTask.value) return
    if (nonce !== undefined && pendingOpenTask.value.nonce !== nonce) return
    pendingOpenTask.value = null
  }

  return {
    runningCount,
    hasRunning,
    setRunning,
    doneUnseenCount,
    hasDoneUnseen,
    markDoneUnseen,
    clearDoneUnseen,
    pendingOpenTask,
    requestOpenTask,
    clearPendingOpenTask,
  }
})
