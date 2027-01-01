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
// 左栏「工作台」图标角标（.wb-running-badge）的全局常驻数源。
//
// 为什么必须在 App 层全局跑，而不是只靠工作台视图里的 useOrchestrator：
//   useOrchestrator.loadOrchestrator() 只被 WorkbenchBoard 在挂载/激活时轮询调用，
//   用户没打开过工作台视图（例如只从 g ai 对话里 dispatch_task 派了一条任务）
//   就没人往 useWorkbenchStatusStore 写数 —— 左栏角标永远是 0，直到点进工作台。
//   所以这里做成与 activeView 无关的常驻轮询：每 5s 取一次活跃执行数写进 store。
//
// 为什么不直接复用 /api/workbench/orchestrator：
//   那个接口实测 217KB（52 条指令 + 110 条活动流），5 秒一轮地全局轮询太浪费；
//   角标只要一个数字，走新开的轻量接口 /api/workbench/running-count（口径与
//   orchestrator 的 running.length 完全一致，服务端复用同一个 buildRunningAgents）。
//
// 兼容老服务端（进程还没重启到带新接口的代码）：轻量接口 404 / 返回体缺少 success
// 时退回到轮询 /api/workbench/orchestrator 取 running.length，节奏放慢到 10s
// （别每 5s 拖 200KB）；每轮回退前都会先探一次轻量接口，服务端更新后自动切回来。
//
// 请求失败（网络错误 / success 不为 true）时保留上一次的值，不要清零 —— 与
// useOrchestrator 同口径，别把角标闪没。

import { useWorkbenchStatusStore } from '@/stores/workbenchStatus'

/** 轻量接口轮询节奏（与 WorkbenchBoard 的 POLL_MS 一致） */
export const BADGE_POLL_MS = 5000
/** 回退到重接口 /orchestrator 时的节奏：放慢，避免频繁拖 200KB */
export const BADGE_LEGACY_POLL_MS = 10000

type LightResult = 'ok' | 'unavailable' | 'failed'

export function useWorkbenchBadgeWatch() {
  let timer: ReturnType<typeof setInterval> | null = null
  let inFlight = false
  let mode: 'light' | 'legacy' = 'light'
  let lastLegacyAt = 0
  let visibilityBound = false

  async function fetchLight(): Promise<LightResult> {
    const store = useWorkbenchStatusStore()
    try {
      const r = await fetch('/api/workbench/running-count', { cache: 'no-store' })
      // 404 = 老服务端没有这条路由 → 走回退
      if (r && r.status === 404) return 'unavailable'
      let body: any
      try {
        body = await r.json()
      } catch {
        // 老服务端可能把未匹配路径返回成非 JSON 文本
        return 'unavailable'
      }
      // 返回体不是 success（老服务端没这条路由 / 返回的不是新接口结构）→ 走回退
      if (!body || body.success !== true) return 'unavailable'
      const count = Number(body.count)
      if (!Number.isFinite(count)) return 'failed'
      store.setRunning(count)
      return 'ok'
    } catch {
      return 'failed'
    }
  }

  async function fetchLegacy() {
    const store = useWorkbenchStatusStore()
    try {
      const body: any = await fetch('/api/workbench/orchestrator', { cache: 'no-store' }).then(r => r.json())
      if (!body || body.success !== true) return
      const running = Array.isArray(body.running) ? body.running : []
      store.setRunning(running.length)
    } catch {
      // 保留上一次的值，下一轮再试
    }
  }

  async function pollOnce() {
    if (inFlight) return
    if (typeof document !== 'undefined' && document.hidden) return
    if (mode === 'legacy' && Date.now() - lastLegacyAt < BADGE_LEGACY_POLL_MS) return
    inFlight = true
    try {
      const result = await fetchLight()
      if (result === 'ok') {
        mode = 'light'
        return
      }
      if (result === 'unavailable') {
        mode = 'legacy'
        lastLegacyAt = Date.now()
        await fetchLegacy()
      }
      // 'failed'：保留上一次的值，下一轮再试
    } finally {
      inFlight = false
    }
  }

  function onVisibilityChange() {
    if (!document.hidden) void pollOnce()
  }

  function start() {
    // 幂等：重复 start 不重复起 timer / 监听
    if (timer !== null) return
    if (typeof document !== 'undefined' && !visibilityBound) {
      document.addEventListener('visibilitychange', onVisibilityChange)
      visibilityBound = true
    }
    void pollOnce()
    timer = setInterval(() => {
      void pollOnce()
    }, BADGE_POLL_MS)
  }

  function stop() {
    if (timer !== null) {
      clearInterval(timer)
      timer = null
    }
    if (typeof document !== 'undefined' && visibilityBound) {
      document.removeEventListener('visibilitychange', onVisibilityChange)
      visibilityBound = false
    }
  }

  return { start, stop, pollOnce }
}
