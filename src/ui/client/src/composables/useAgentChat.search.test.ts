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
// 侧栏全文检索的接线（2026-12-09）。
//
// 正文在服务端，前端这一半只有三段接线，每一段断了都**不报错**：
//   1. 冒泡上来的 input 事件里认出搜索框（判据是 type=search，重命名输入框是 text）
//   2. 防抖后带着当前项目 cwd 去打 /api/agent/sessions/search
//   3. 命中落进 sessionSearch（→ buildConversationItems 只留命中项）
// 所以这里从"真人输入"那一端驱动：造一个 input[type=search]，把事件喂给
// onConversationSearchInput，等防抖到点，再看请求和状态。

import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useConfigStore } from '@/stores/configStore'
import { useAgentChat } from './useAgentChat'
import { __setAppRoleForTest } from './useAppRole'

// 通知链路单独测，这里只要它别真的弹东西
vi.mock('@/utils/agentTurnNotify', () => ({
  announceAgentTurn: () => true,
  announceAgentQuestion: () => true,
}))

// $t 走最小插值桩：全局桩是恒等函数，这里不需要文案，只要不抛
vi.mock('@/lang/static', () => ({
  $t: (key: string, params?: Record<string, unknown>) =>
    params ? key.replace(/\{(\w+)\}/g, (_m, k) => String(params[k] ?? `{${k}}`)) : key,
}))

const json = (body: unknown) => ({ ok: true, status: 200, json: async () => body }) as unknown as Response

const meta = (sessionId: string, title: string) => ({
  sessionId, title, source: 'web', cwd: 'C:/proj', model: '', engine: 'gai',
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  messageCount: 3, size: 0,
})

/** 造一个输入框并把它的一次 input 事件喂给 composable */
function typeInto(chat: ReturnType<typeof useAgentChat>, value: string, type = 'search') {
  const input = document.createElement('input')
  input.type = type
  input.value = value
  chat.onConversationSearchInput({ target: input } as unknown as Event)
  return input
}

describe('useAgentChat · 会话全文检索', () => {
  let urls: string[]

  beforeEach(() => {
    urls = []
    setActivePinia(createPinia())
    useConfigStore().setCurrentDirectory('C:/proj')
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url))
      if (String(url).startsWith('/api/agent/sessions/search')) {
        return json({
          success: true,
          hits: [{ sessionId: 'A', count: 3, snippet: '…我来查一下统计口径…', where: 'assistant' }],
          total: 1,
          scanned: 2,
        })
      }
      // hub 不带 cwd 时请求的是裸路径 /api/agent/sessions（无问号）
      if (String(url) === '/api/agent/sessions') {
        return json({ success: true, sessions: [meta('A', '会话 A'), meta('B', '会话 B')] })
      }
      if (String(url).startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [meta('A', '会话 A'), meta('B', '会话 B')] })
      }
      return json({ success: true })
    }))
  })

  afterEach(() => {
    __setAppRoleForTest('project')
    vi.unstubAllGlobals()
  })

  test('输入即进入检索中，防抖到点后带当前项目 cwd 发请求，命中落进状态', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    urls = []   // 列表请求不算

    typeInto(chat, '统计口径')
    // 立刻切「检索中」：列表这时清空、loading 打开（组件库据此显示"加载会话中..."）
    expect(chat.sessionSearch.value).toEqual({ query: '统计口径', hits: null })
    expect(chat.sessionSearchLoading.value).toBe(true)
    expect(urls).toHaveLength(0)   // 防抖期不发请求

    await new Promise(resolve => setTimeout(resolve, 400))

    const searchUrl = urls.find(u => u.includes('/api/agent/sessions/search'))
    expect(searchUrl, '防抖结束后必须发检索请求').toBeTruthy()
    expect(searchUrl).toContain(`q=${encodeURIComponent('统计口径')}`)
    // cwd 要跟着带：检索范围必须和列表一致（当前项目 + 无 cwd 的会话）
    expect(searchUrl).toContain(`cwd=${encodeURIComponent('C:/proj')}`)

    expect(chat.sessionSearchLoading.value).toBe(false)
    expect(chat.sessionSearch.value?.query).toBe('统计口径')
    expect(chat.sessionSearch.value?.hits?.get('A')).toEqual({ count: 3, snippet: '…我来查一下统计口径…' })
  })

  test('重命名输入框（type=text）的输入不触发检索', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    urls = []

    typeInto(chat, '改个标题', 'text')
    await new Promise(resolve => setTimeout(resolve, 300))

    expect(chat.sessionSearch.value).toBeNull()
    expect(urls.some(u => u.includes('/api/agent/sessions/search'))).toBe(false)
  })

  test('清空搜索框：立刻回到普通列表，防抖里那次请求不再发出', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    urls = []

    typeInto(chat, '统计')
    typeInto(chat, '')            // 用户很快又清掉了
    expect(chat.sessionSearch.value).toBeNull()

    await new Promise(resolve => setTimeout(resolve, 400))
    expect(chat.sessionSearch.value).toBeNull()
    expect(urls.some(u => u.includes('/api/agent/sessions/search'))).toBe(false)
  })

  test('服务端失败：清掉检索态并提示，不留一个永远「检索中」的列表', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    vi.stubGlobal('fetch', vi.fn(async () => json({ success: false, error: 'boom' })))

    typeInto(chat, '统计')
    await new Promise(resolve => setTimeout(resolve, 400))

    expect(chat.sessionSearch.value).toBeNull()
    expect(chat.sessionSearchLoading.value).toBe(false)
  })

  // hub（5599）没有「当前项目」：会话列表 / 检索都要显示所有项目的对话，
  // 请求不带 cwd（服务端不过滤）。项目窗口的行为保持不变（上面的用例守着 cwd）。
  test('hub 角色：列表与检索都不带 cwd（全量会话）', async () => {
    __setAppRoleForTest('hub')
    const chat = useAgentChat()
    // hub 页面的当前目录来自进程 cwd（非空），仍然必须按全量去拉
    useConfigStore().setCurrentDirectory('C:/Users/000000')
    await chat.loadSessions()

    expect(urls).toContain('/api/agent/sessions')
    expect(urls.some(u => u.startsWith('/api/agent/sessions') && u.includes('cwd='))).toBe(false)
    expect(chat.sessions.value.map(s => s.sessionId)).toEqual(['A', 'B'])

    urls = []
    typeInto(chat, '统计口径')
    await new Promise(resolve => setTimeout(resolve, 400))

    const searchUrl = urls.find(u => u.includes('/api/agent/sessions/search'))
    expect(searchUrl, 'hub 下也要发检索请求').toBeTruthy()
    expect(searchUrl).toContain(`q=${encodeURIComponent('统计口径')}`)
    expect(searchUrl).not.toContain('cwd=')
    expect(chat.sessionSearch.value?.hits?.get('A')?.count).toBe(3)
  })

  test('hub 角色：没有当前目录也照样拉会话列表（不清空）', async () => {
    __setAppRoleForTest('hub')
    const chat = useAgentChat()
    useConfigStore().setCurrentDirectory('')
    await chat.loadSessions()

    expect(urls).toContain('/api/agent/sessions')
    expect(chat.sessions.value.map(s => s.sessionId)).toEqual(['A', 'B'])
  })
})
