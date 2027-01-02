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

// A5：角标按「本地生成中 ∪ 服务端生成中」会话 ID 并集去重，并单独标出等待回答的会话。
import { beforeEach, describe, expect, test } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useAgentActivityStore } from './agentActivity'

describe('agentActivity 角标并集口径（A5）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('本窗口 1 条流 + 服务端另一条会话生成中 → 并集角标为 2（本窗口 1，后台 1），原 runningCount 口径不变', () => {
    const s = useAgentActivityStore()
    s.begin('tok-1', 'A')
    s.setServerBusy('inst-1', ['C'])

    expect(s.runningCount).toBe(1) // 原有令牌口径不动（悬浮 mascot 等仍读它）
    expect(s.mergedRunningCount).toBe(2)
    expect(s.runningBreakdown).toEqual({ total: 2, local: 1, background: 1 })
  })

  test('同一会话既在本窗口流式又被服务端标 isGenerating → 只算 1 个（按会话 ID 去重）', () => {
    const s = useAgentActivityStore()
    s.begin('tok-1', 'A')
    s.setServerBusy('inst-1', ['A', 'C'])

    expect(s.mergedRunningCount).toBe(2)
    expect(s.runningBreakdown).toEqual({ total: 2, local: 1, background: 1 })
  })

  test('新会话首轮先用本地 key 登记，meta 回来 bindSession 换成真实 sessionId 后与服务端去重', () => {
    const s = useAgentActivityStore()
    s.begin('tok-1', 'local-123')
    s.setServerBusy('inst-1', ['real-A'])
    expect(s.mergedRunningCount).toBe(2)

    s.bindSession('tok-1', 'real-A')
    expect(s.mergedRunningCount).toBe(1)
    expect(s.runningBreakdown.local).toBe(1)
  })

  test('本窗口流结束销号后：若服务端仍报生成中保留角标；服务端也不报了才归零', () => {
    const s = useAgentActivityStore()
    s.begin('tok-1', 'A')
    s.setServerBusy('inst-1', ['A'])

    s.end('tok-1')
    expect(s.mergedRunningCount).toBe(1)
    expect(s.runningBreakdown.background).toBe(1)

    s.setServerBusy('inst-1', [])
    expect(s.mergedRunningCount).toBe(0)
    expect(s.mergedHasRunning).toBe(false)
  })

  test('不同 useAgentChat 实例（按项目过滤列表）各自上报互不覆盖，合并取并集', () => {
    const s = useAgentActivityStore()
    s.setServerBusy('inst-1', ['A'])
    s.setServerBusy('inst-2', ['B'])
    expect(s.mergedRunningCount).toBe(2)
  })

  test('等待回答单独计数与切换筛选信号', () => {
    const s = useAgentActivityStore()
    s.begin('tok-1', 'A')
    s.setAwaitingAnswer('A', true)
    expect(s.awaitingCount).toBe(1)
    expect(s.mergedRunningCount).toBe(1)

    s.setAwaitingAnswer('A', true)
    expect(s.awaitingCount).toBe(1)
    s.setAwaitingAnswer('A', false)
    expect(s.awaitingCount).toBe(0)

    expect(s.runningFilterRequests).toBe(0)
    s.requestRunningFilter()
    s.requestRunningFilter()
    expect(s.runningFilterRequests).toBe(2)
  })
})
