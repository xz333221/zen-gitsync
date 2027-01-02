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

// 跨组件共享的「有多少条 g ai 对话正在生成」：
// useAgentChat 的每个消费方（右下角 g ai dock 的对话 / 思维导图 AI 面板 /
// 工作台主 Agent 控制台）各持一份独立实例，isStreaming 只活在自己那份 runs 里。
// 这些入口分散在各处，没有一个共同祖先拿得到任何一份 —— 想在悬浮 mascot 上显示
// "正在生成"的数字，就得有一处跨实例的登记处（口径与 workbenchStatus / terminalSessions 一致）。
//
// 两套口径并存（复审 A5 后）：
//   1. `runningCount`（原口径）= 本窗口登记的流令牌数。供悬浮 mascot 等原有消费方使用，不变。
//   2. `mergedRunningCount`（角标口径）= **本窗口生成中的会话 ID ∪ 服务端报告的生成中会话 ID**
//      去重后的会话数。以前角标只数本窗口令牌，于是「本窗口 1 条 + 服务端另一条后台在跑」时，
//      左栏会话列表标了 2 条「正在生成中」、导航角标却只有 1。
//   等待用户回答（ask_user）单独登记在 `awaitingSessionKeys`，角标旁单独标记，不混进生成中数字。
export const useAgentActivityStore = defineStore('agentActivity', () => {
  const activeTokens = ref<string[]>([])
  /** 令牌 → 会话标识（sessionId；首轮 meta 未回时先用 run.key，meta 到达后 bindSession 改写） */
  const tokenSessionMap = ref<Record<string, string>>({})
  /** 各 useAgentChat 实例最近一次从服务端会话列表读到的 isGenerating 会话 id（按实例分桶，互不覆盖） */
  const serverBusyByInstance = ref<Record<string, string[]>>({})
  /** 正在等待用户回答（ask_user）的会话标识（本窗口可见的部分） */
  const awaitingSessionKeys = ref<string[]>([])
  /** 点击角标数字请求「只看生成中」的信号（递增计数，AgentView 监听它打开筛选） */
  const runningFilterRequests = ref(0)

  /** 一轮流开始时登记。返回是否真的新增（同一令牌重复登记返回 false） */
  function begin(token: string, sessionKey?: string) {
    if (sessionKey) tokenSessionMap.value = { ...tokenSessionMap.value, [token]: sessionKey }
    if (!token || activeTokens.value.includes(token)) return false
    activeTokens.value = [...activeTokens.value, token]
    return true
  }

  /** 一轮流结束时销号。返回是否真的移除（重复销号返回 false，不会把别人的轮次减掉） */
  function end(token: string) {
    if (tokenSessionMap.value[token] !== undefined) {
      const next = { ...tokenSessionMap.value }
      delete next[token]
      tokenSessionMap.value = next
    }
    if (!activeTokens.value.includes(token)) return false
    activeTokens.value = activeTokens.value.filter(t => t !== token)
    return true
  }

  /** 新会话首轮 meta 回来拿到真实 sessionId 后，把令牌的会话归属改到真实 id（与服务端列表同口径去重） */
  function bindSession(token: string, sessionId: string) {
    if (!token || !sessionId) return
    tokenSessionMap.value = { ...tokenSessionMap.value, [token]: sessionId }
  }

  /** 某个 useAgentChat 实例上报服务端会话列表里的生成中会话 id */
  function setServerBusy(instanceKey: string, sessionIds: string[]) {
    serverBusyByInstance.value = {
      ...serverBusyByInstance.value,
      [instanceKey]: Array.from(new Set((sessionIds || []).filter(Boolean)))
    }
  }

  function setAwaitingAnswer(sessionKey: string, on: boolean) {
    if (!sessionKey) return
    const has = awaitingSessionKeys.value.includes(sessionKey)
    if (on && !has) awaitingSessionKeys.value = [...awaitingSessionKeys.value, sessionKey]
    else if (!on && has) awaitingSessionKeys.value = awaitingSessionKeys.value.filter(k => k !== sessionKey)
  }

  function requestRunningFilter() {
    runningFilterRequests.value += 1
  }

  const runningCount = computed(() => activeTokens.value.length)
  const hasRunning = computed(() => runningCount.value > 0)

  /** 本窗口正在生成会话的 id 去重列表 */
  const localSessionKeys = computed(() => {
    const ids = new Set<string>()
    for (const t of activeTokens.value) {
      const k = tokenSessionMap.value[t] || t
      if (k) ids.add(k)
    }
    return Array.from(ids)
  })

  /** 服务端各实例报告的生成中会话 id 并集 */
  const serverSessionKeys = computed(() => {
    const ids = new Set<string>()
    for (const list of Object.values(serverBusyByInstance.value)) {
      for (const id of list) if (id) ids.add(id)
    }
    return Array.from(ids)
  })

  /** 本地 ∪ 服务端会话 id 并集（与左栏会话列表「正在生成中」的判据一致） */
  const mergedSessionKeys = computed(() =>
    Array.from(new Set([...localSessionKeys.value, ...serverSessionKeys.value]))
  )
  const mergedRunningCount = computed(() => mergedSessionKeys.value.length)
  const mergedHasRunning = computed(() => mergedRunningCount.value > 0)

  /** 角标悬停分解：「本窗口 X 个，后台 Y 个」（后台 = 不是本窗口发起、由服务端/其它入口在跑的会话） */
  const runningBreakdown = computed(() => {
    const localSet = new Set(localSessionKeys.value)
    const local = mergedSessionKeys.value.filter(id => localSet.has(id)).length
    const total = mergedRunningCount.value
    return { total, local, background: Math.max(0, total - local) }
  })

  const awaitingCount = computed(() => awaitingSessionKeys.value.length)

  return {
    activeTokens,
    runningCount,
    hasRunning,
    begin,
    end,
    bindSession,
    setServerBusy,
    setAwaitingAnswer,
    requestRunningFilter,
    awaitingSessionKeys,
    awaitingCount,
    runningFilterRequests,
    localSessionKeys,
    serverSessionKeys,
    mergedSessionKeys,
    mergedRunningCount,
    mergedHasRunning,
    runningBreakdown,
  }
})
