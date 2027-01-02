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
// useAgentChat 多会话并行回归：切换会话不再打断后台流，后台流写入自己的会话。
//
// 背景：早期实现把 messages / isStreaming / abortController 做成全局单例，
// 切换会话会先把流 abort 掉（UI 上弹「请先停止当前生成」）。改成按会话隔离的
// runs Map 后，这里守的就是「切走再切回，后台流仍在跑且内容连续」这条线。

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { ElMessage, ElMessageBox } from 'element-plus'
import { useConfigStore } from '@/stores/configStore'
import { useAgentActivityStore } from '@/stores/agentActivity'
import { convertSessionToMessages, useAgentChat } from './useAgentChat'

// 提示链路单独测（utils/agentTurnNotify.test.ts），这里只守"什么该提示、什么不该提示"
const notice = vi.hoisted(() => ({ calls: [] as any[], questions: 0 }))

vi.mock('@/utils/agentTurnNotify', () => ({
  announceAgentTurn: (opts: any) => {
    notice.calls.push(opts)
    return true
  },
  // ask_user 到帧时响的那一声：只数次数，出声与否是 taskSound 的事
  announceAgentQuestion: () => {
    notice.questions += 1
    return true
  },
}))

// $t 按文件覆盖成「最小插值」桩：全局桩（vitest.setup.ts）是恒等函数，params 直接
// 丢弃，而本文件有一条断言要看「原文经 {reason} 插槽落进气泡」（SSE 被浏览器掐断
// 那条用例）—— 恒等桩下原文永远不可见，用例从落笔起就必红。实现抄仓库既有先例
// （RecentDirectoriesList.test.ts 等几处同款 $tInterp）。
const { $tInterp } = vi.hoisted(() => ({
  $tInterp: (key: string, params?: Record<string, unknown>) =>
    params
      ? key.replace(/\{(\w+)\}/g, (_m, k) => String((params as Record<string, unknown>)[k] ?? `{${k}}`))
      : key,
}))

vi.mock('@/lang/static', () => ({ $t: $tInterp }))

interface SseStream {
  stream: ReadableStream<Uint8Array>
  send: (obj: Record<string, unknown>) => void
  close: () => void
  error: (err: unknown) => void
}

function makeSseStream(): SseStream {
  let controller!: ReadableStreamDefaultController<Uint8Array>
  const stream = new ReadableStream<Uint8Array>({
    start(c) { controller = c }
  })
  const encoder = new TextEncoder()
  return {
    stream,
    send: (obj) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(obj)}\n\n`)),
    close: () => controller.close(),
    error: (err) => controller.error(err)
  }
}

const json = (body: unknown) =>
  new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } })

const flush = () => new Promise((r) => setTimeout(r, 0))

// jsdom 的 FileReader 回调时机不可靠（附件要先转 dataURL 才发请求，早了就会读不到流），
// 这里换成确定性的假实现：内容不重要，只要 result 是合法的 dataURL 即可。
class FakeFileReader {
  result: string | null = null
  error: unknown = null
  onload: (() => void) | null = null
  onerror: (() => void) | null = null
  readAsDataURL(file: Blob) {
    const type = (file as unknown as { type?: string }).type || 'application/octet-stream'
    this.result = `data:${type};base64,eA==` // 'x' 的 base64
    Promise.resolve().then(() => this.onload?.())
  }
}

function sessionMeta(sessionId: string, title: string) {
  return {
    sessionId,
    title,
    source: 'web',
    cwd: 'C:/proj',
    model: '',
    createdAt: '2026-09-01T00:00:00.000Z',
    updatedAt: '2026-09-01T00:00:00.000Z',
    messageCount: 1,
    size: 0
  }
}


// ── 文件空间（会话级可选工作区）────────────────────────────────
describe('useAgentChat 文件空间', () => {
  function metaWithSpace(sessionId: string, fileSpace = '') {
    return {
      sessionId,
      title: '会话 ' + sessionId,
      source: 'web',
      cwd: 'C:/proj',
      fileSpace,
      model: '',
      createdAt: '2026-09-01T00:00:00.000Z',
      updatedAt: '2026-09-01T00:00:00.000Z',
      messageCount: 1,
      size: 0
    }
  }

  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
  })

  test('新会话：默认未设定；选择后记草稿并随首次发送进请求体', async () => {
    const streams: SseStream[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) return json({ success: true, sessions: [] })
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        streams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))

    const chat = useAgentChat()
    chat.newSession()
    expect(chat.currentFileSpace.value).toBe('')
    await chat.setCurrentFileSpace('D:/ws/blog')
    expect(chat.currentFileSpace.value).toBe('D:/ws/blog')

    const sendPromise = chat.sendMessage('你好', [], { fileSpace: chat.currentFileSpace.value })
    await flush()
    streams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    streams[0].send({ type: 'done', content: '好' })
    streams[0].close()
    await sendPromise

    const call = vi.mocked(fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect(body.fileSpace).toBe('D:/ws/blog')
    // meta 回来后本地乐观条目也带上文件空间（左栏徽标立刻有值）
    expect(chat.sessions.value.find(x => x.sessionId === 'A')?.fileSpace).toBe('D:/ws/blog')
  })

  test('已有会话：setCurrentFileSpace 乐观更新并 PUT {fileSpace}；失败回滚', async () => {
    let failPut = false
    const putBodies: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [metaWithSpace('A', '')] })
      }
      if (url === '/api/agent/sessions/A' && (!init || !init.method || init.method === 'GET')) {
        return json({ success: true, session: { ...metaWithSpace('A', ''), version: 1, messages: [] } })
      }
      if (url === '/api/agent/sessions/A' && init?.method === 'PUT') {
        const body = JSON.parse(String(init.body))
        putBodies.push(body)
        if (failPut) return json({ success: false, error: 'disk full' })
        return json({ success: true, session: { ...metaWithSpace('A', body.fileSpace) } })
      }
      return json({ success: true })
    }))

    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')
    expect(chat.currentFileSpace.value).toBe('')

    await chat.setCurrentFileSpace('D:/ws/blog')
    expect(putBodies[0]).toEqual({ fileSpace: 'D:/ws/blog' })
    expect(chat.currentFileSpace.value).toBe('D:/ws/blog')

    // 保存失败要回滚界面值（不然列表显示新空间、服务器还是旧的）
    failPut = true
    await chat.setCurrentFileSpace('D:/ws/other')
    expect(chat.currentFileSpace.value).toBe('D:/ws/blog')
  })
})

describe('useAgentChat parallel sessions', () => {
  let chatStreams: SseStream[]

  beforeEach(() => {
    chatStreams = []
    notice.calls = []
    notice.questions = 0
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
    vi.stubGlobal('FileReader', FakeFileReader)

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [sessionMeta('A', '会话 A'), sessionMeta('B', '会话 B')] })
      }
      if (url === '/api/agent/sessions/A') {
        return json({ success: true, session: { ...sessionMeta('A', '会话 A'), version: 1, messages: [] } })
      }
      if (url === '/api/agent/sessions/B') {
        return json({ success: true, session: { ...sessionMeta('B', '会话 B'), version: 1, messages: [] } })
      }
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))
  })

  test('切换会话不打断后台流，切回能看到连续内容', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    expect(chat.sessions.value.map((s) => s.sessionId)).toEqual(['A', 'B'])

    await chat.loadSession('A')
    expect(chat.currentSessionId.value).toBe('A')

    const sendPromise = chat.sendMessage('第一个问题')
    await flush()
    expect(chatStreams).toHaveLength(1)

    // 服务端推 meta：会话 A 开始流式
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'content', delta: '你好' })
    await flush()

    expect(chat.isStreaming.value).toBe(true)
    expect(chat.isSessionGenerating('A')).toBe(true)
    expect(chat.messages.value[chat.messages.value.length - 1]?.content).toBe('你好')

    // 切到 B：A 的流必须继续，B 自己不是流式状态
    await chat.loadSession('B')
    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.isStreaming.value).toBe(false)
    expect(chat.isSessionGenerating('A')).toBe(true)

    // 切走后 A 的服务端仍在推内容
    chatStreams[0].send({ type: 'content', delta: '，世界' })
    await flush()

    // 切回 A：命中后台实时缓冲，内容连续（没有被 abort 掉）
    await chat.loadSession('A')
    expect(chat.currentSessionId.value).toBe('A')
    expect(chat.isStreaming.value).toBe(true)
    expect(chat.messages.value[chat.messages.value.length - 1]?.content).toBe('你好，世界')

    chatStreams[0].send({ type: 'done', content: '你好，世界' })
    chatStreams[0].close()
    await sendPromise
    await flush()

    expect(chat.isStreaming.value).toBe(false)
    expect(chat.isSessionGenerating('A')).toBe(false)
  })

  test('stop 只中止当前激活会话的流', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('停下来')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'content', delta: '处理中' })
    await flush()
    expect(chat.isStreaming.value).toBe(true)

    chat.stop()
    chatStreams[0].error(new DOMException('aborted', 'AbortError'))
    await sendPromise
    await flush()

    expect(chat.isStreaming.value).toBe(false)
    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.content).toContain('处理中')
    expect(last?.status).toBe('done')
  })

  // 关掉「时间线合并」后，实时流也要按发生顺序记录分段：
  // 思考 → 正文 → 工具 → 再思考 → 正文，供 MessageBubble 交错渲染。
  test('关闭时间线合并后，实时消息产出按顺序分段的 timeline', async () => {
    const store = useConfigStore()
    store.aiMergeTurnTimeline = false

    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑一下')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'attempt', attempt: 1 })
    chatStreams[0].send({ type: 'thinking', delta: '想一想' })
    chatStreams[0].send({ type: 'content', delta: '先说一句' })
    chatStreams[0].send({
      type: 'tool_call_start',
      toolCallId: 'c1',
      name: 'read_file',
      argsPreview: 'a.vue',
      arguments: '{"path":"a.vue"}'
    })
    chatStreams[0].send({ type: 'tool_result', toolCallId: 'c1', result: '文件内容' })
    chatStreams[0].send({ type: 'attempt', attempt: 2 })
    chatStreams[0].send({ type: 'thinking', delta: '再想一下' })
    chatStreams[0].send({ type: 'content', delta: '结论' })
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.timeline?.map(seg => seg.kind)).toEqual([
      'reasoning', 'content', 'tools', 'reasoning', 'content'
    ])
    expect(last?.timeline?.[0]).toMatchObject({ kind: 'reasoning', text: '想一想' })
    expect(last?.timeline?.[1]).toMatchObject({ kind: 'content', text: '先说一句' })
    const tools = last?.timeline?.[2]
    if (tools?.kind === 'tools') {
      expect(tools.toolCalls[0].result).toBe('文件内容')
    } else {
      throw new Error('第三段应该是工具段')
    }
    expect(last?.timeline?.[3]).toMatchObject({ kind: 'reasoning', text: '再想一下' })
    expect(last?.timeline?.[4]).toMatchObject({ kind: 'content', text: '结论' })

    chatStreams[0].send({ type: 'done', content: '先说一句结论' })
    chatStreams[0].close()
    await sendPromise
    await flush()
  })

  // 自动重试：时间线必须跟着 attempt 断点回退，失败那次吐的半截思考/正文不能留下。
  test('分段模式下自动重试会回退时间线到 attempt 断点', async () => {
    const store = useConfigStore()
    store.aiMergeTurnTimeline = false

    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('重试一下')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'attempt', attempt: 1 })
    chatStreams[0].send({ type: 'thinking', delta: '失败前的思考' })
    chatStreams[0].send({ type: 'content', delta: '半截答案' })
    chatStreams[0].send({ type: 'retry', attempt: 1, maxRetries: 1, reason: '流中断' })
    chatStreams[0].send({ type: 'thinking', delta: '重来的思考' })
    chatStreams[0].send({ type: 'content', delta: '完整答案' })
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.timeline?.map(seg => seg.kind)).toEqual(['reasoning', 'content'])
    expect(last?.timeline?.[0]).toMatchObject({ kind: 'reasoning', text: '重来的思考' })
    expect(last?.timeline?.[1]).toMatchObject({ kind: 'content', text: '完整答案' })

    chatStreams[0].send({ type: 'done', content: '完整答案' })
    chatStreams[0].close()
    await sendPromise
    await flush()
  })

  // 本轮用时：服务端在 done 之后补一条 turn_done 才收尾，前端拿它给这条回答定格。
  // 用服务端那个数、而不是前端自己再减一遍 —— 刷新后从会话文件读出来的是同一个值，
  // 两份各算一遍必然差出几秒，同一轮就成了两个用时。
  test('turn_done 给本轮回答定格用时', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑一个长任务')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'thinking', delta: '先想一会儿' })
    await flush()

    // 跑的过程中还没有定格值：库靠 createdAt 实时跳
    let last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.meta?.durationMs).toBeUndefined()
    expect(typeof last?.createdAt).toBe('number')

    chatStreams[0].send({ type: 'done', content: '跑完了' })
    chatStreams[0].send({ type: 'turn_done', turnIndex: 0, durationMs: 489_000 })
    chatStreams[0].close()
    await sendPromise
    await flush()

    last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.status).toBe('done')
    expect(last?.meta?.durationMs).toBe(489_000)
    expect(typeof last?.finishedAt).toBe('number')
  })

  test('turn_done 给本轮回答定格用时，并把累计 usage 映射进 meta.usage', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑一个长任务')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '跑完了' })
    chatStreams[0].send({
      type: 'turn_done', turnIndex: 0, durationMs: 489_000,
      usage: {
        inputTokens: 12_345, outputTokens: 678, totalTokens: 13_023,
        cachedTokens: 100, reasoningTokens: 20
      }
    })
    chatStreams[0].close()
    await sendPromise
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.meta?.durationMs).toBe(489_000)
    expect(last?.meta?.usage).toEqual({
      prompt: 12_345, completion: 678, total: 13_023, cached: 100, reasoning: 20
    })
  })

  test('turn_done 没有 usage（老服务端 / 外部引擎未上报）→ 不写 usage，不留占位', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑一个长任务')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '跑完了' })
    chatStreams[0].send({ type: 'turn_done', turnIndex: 0, durationMs: 3200, usage: null })
    chatStreams[0].close()
    await sendPromise
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.meta?.durationMs).toBe(3200)
    expect(last?.meta?.usage).toBeUndefined()
  })

  // 被停止的轮次同样有值。分两种到达情况：
  //   · 服务端的 turn_done 已经收到（假流里能控制顺序）→ 用服务端那个数
  //   · 真浏览器里点「停止」会把 fetch 掐断，turn_done 根本到不了 → 本地计时兜底，
  //     否则用户在最想知道用时的时刻恰恰什么都看不到
  test('停止的那一轮：服务端 turn_done 先到就用它的数', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('太慢了')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'thinking', delta: '还在想' })
    await flush()

    chat.stop()
    chatStreams[0].send({ type: 'error', error: '已取消' })
    chatStreams[0].send({ type: 'turn_done', turnIndex: 0, durationMs: 42_000 })
    // 先让读循环把这两条消费掉：stream.error() 会丢掉还没被取走的排队分片
    await flush()
    chatStreams[0].error(new DOMException('aborted', 'AbortError'))
    await sendPromise
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.status).toBe('done')
    expect(last?.meta?.durationMs).toBe(42_000)
  })

  test('停止的那一轮：turn_done 到不了（fetch 被掐断）也要有本地兜底的用时', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('太慢了')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'content', delta: '写了一半' })
    await flush()

    chat.stop()
    chatStreams[0].error(new DOMException('aborted', 'AbortError'))
    await sendPromise
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.status).toBe('done')
    expect(last?.content).toContain('已停止')
    expect(typeof last?.meta?.durationMs).toBe('number')
    expect(last!.meta!.durationMs!).toBeGreaterThanOrEqual(0)
    expect(last?.finishedAt).toBeGreaterThanOrEqual(last!.createdAt!)
  })

  // 流被**浏览器**掐断（Firefox 断开 text/event-stream 时，reader 收到的就是
  // TypeError: Error in input stream）。两条契约：
  //   · 气泡给人话 + 原文（原文不能占满整条，用户看不懂也不知道还能续跑）；
  //   · 思考块同时定格 —— 这条 catch 分支不重置 reasoningStatus 的话，断了之后
  //     它会一直显示"思考中"并实时跳秒（服务端 error 事件那条路本来就会定格）。
  test('流被浏览器掐断：白话语保留原文，思考块同时定格', async () => {
    // 这条 catch 会弹一条 ElMessage.error：桩掉它，别让用例去动真实 DOM
    const toast = vi.spyOn(ElMessage, 'error').mockImplementation(() => ({} as any))
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑个长命令')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'thinking', delta: '先看看目录' })
    await flush()

    chatStreams[0].error(new TypeError('Error in input stream'))
    await sendPromise
    await flush()

    const last = chat.messages.value[chat.messages.value.length - 1]
    expect(last?.status).toBe('error')
    expect(last?.reasoningStatus).toBe('done')
    expect(last?.error).toContain('Error in input stream')
    expect(last?.error).not.toBe('Error in input stream')
    expect(toast).toHaveBeenCalled()
  })


  // 之前的实现直接以服务端列表覆盖，左栏这一条就消失了（用户报的"一停止任务就没了"）。
  test('停止后服务端列表还没这条会话时，左栏条目要保留', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()

    // 新会话首轮：meta 事件才带回真实 sessionId
    const sendPromise = chat.sendMessage('请列出当前项目的目录结构')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'N1', title: '请列出当前项目的目录结构' })
    chatStreams[0].send({ type: 'content', delta: '正在看目录' })
    await flush()
    expect(chat.sessions.value.map((s) => s.sessionId)).toEqual(['N1', 'A', 'B'])

    chat.stop()
    chatStreams[0].error(new DOMException('aborted', 'AbortError'))
    await sendPromise
    await flush()

    // beforeEach 的列表桩里没有 N1：这次刷新拿不到它，但条目不能被吞掉
    const kept = chat.sessions.value.find((s) => s.sessionId === 'N1')
    expect(kept).toBeTruthy()
    expect(kept?.isGenerating).toBe(false)
    expect(kept?.title).toBe('请列出当前项目的目录结构')

    // 服务端落盘后再刷新：同一条 sessionId 只有一条，且完全以服务端数据为准
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [sessionMeta('N1', '服务端标题'), sessionMeta('A', '会话 A')] })
      }
      return json({ success: true })
    }))
    await chat.loadSessions()
    const n1 = chat.sessions.value.filter((s) => s.sessionId === 'N1')
    expect(n1).toHaveLength(1)
    expect(n1[0].title).toBe('服务端标题')
  })

  // ── 输入框光圈动效：当前会话是否「正在生成中」（含服务端后台轮次） ────────
  // 飞书 / 远端 peer 提问 / 定时任务在服务端环回跑的那一轮，本窗口根本没有那条 SSE
  // （isStreaming 恒 false），只有服务端会话列表上的 isGenerating（agentRoutes 的
  // isSessionBusy）。输入框光圈若只认 isStreaming，就会「左栏写着正在生成中、
  // 右边输入框毫无反应」（用户 2027-01-01 反馈）—— 所以两个口径必须合一。
  test('currentSessionGenerating：本窗口没 SSE 但服务端标了 isGenerating → 为真', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({
          success: true,
          sessions: [
            { ...sessionMeta('A', '会话 A'), isGenerating: true },
            { ...sessionMeta('B', '会话 B'), isGenerating: false },
          ],
        })
      }
      if (url === '/api/agent/sessions/A') {
        return json({ success: true, session: { ...sessionMeta('A', '会话 A'), version: 1, messages: [] } })
      }
      if (url === '/api/agent/sessions/B') {
        return json({ success: true, session: { ...sessionMeta('B', '会话 B'), version: 1, messages: [] } })
      }
      return json({ success: true })
    }))
    const chat = useAgentChat()
    await chat.loadSessions()

    await chat.loadSession('A')
    expect(chat.isStreaming.value).toBe(false)
    expect(chat.currentSessionGenerating.value).toBe(true)

    // 切到没在生成的那条：光圈跟着灭
    await chat.loadSession('B')
    expect(chat.currentSessionGenerating.value).toBe(false)
  })

  test('currentSessionGenerating：本窗口自己那一轮流式时同样为真（不等服务端列表）', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')
    expect(chat.currentSessionGenerating.value).toBe(false)

    const sendPromise = chat.sendMessage('跑个长命令')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'content', delta: '写了一半' })
    await flush()
    expect(chat.currentSessionGenerating.value).toBe(true)

    chatStreams[0].send({ type: 'done' })
    chatStreams[0].close()
    await sendPromise
    await flush()
    expect(chat.currentSessionGenerating.value).toBe(false)
  })

  // ── 定时任务「查看会话」：按 id 打开的会话，列表里未必有 ──────────
  // 这条会话的 cwd 属于别的项目 —— 列表接口按当前项目过滤，服务端永远不会返回它。
  function stubFetchWithForeignSession() {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [sessionMeta('A', '会话 A'), sessionMeta('B', '会话 B')] })
      }
      if (url === '/api/agent/sessions/X') {
        return json({
          success: true,
          session: {
            ...sessionMeta('X', '每日拉代码'),
            cwd: 'C:/other-proj',
            engine: 'gai',
            version: 1,
            messages: [],
          },
        })
      }
      return json({ success: true })
    }))
  }

  test('打开列表里没有的会话（定时任务「查看会话」）→ 左栏立刻有这一条，刷新也不会弄丢', async () => {
    stubFetchWithForeignSession()
    const chat = useAgentChat()
    await chat.loadSessions()
    expect(chat.sessions.value.map((s) => s.sessionId)).toEqual(['A', 'B'])

    await chat.loadSession('X')
    expect(chat.sessions.value.map((s) => s.sessionId)).toContain('X')
    expect(chat.sessions.value.find((s) => s.sessionId === 'X')?.title).toBe('每日拉代码')
    // 引擎选择器要认出它已经落盘，否则会放行中途换引擎（服务端再拦一次，用户白点）
    expect(chat.isEngineLocked.value).toBe(true)

    // 定时任务跑完会触发一次刷新：服务端还是不返回它，但左栏不能把它弄丢
    await chat.loadSessions()
    expect(chat.sessions.value.map((s) => s.sessionId)).toContain('X')
  })

  test('换到别的项目后不再补那条会话（左栏仍按项目隔离）', async () => {
    stubFetchWithForeignSession()
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('X')
    expect(chat.sessions.value.map((s) => s.sessionId)).toContain('X')

    useConfigStore().setCurrentDirectory('D:/other')
    await chat.loadSessions()
    expect(chat.sessions.value.map((s) => s.sessionId)).not.toContain('X')
  })

  test('删掉补进列表的那条会话后，下一次刷新不能把它又接回来', async () => {
    stubFetchWithForeignSession()
    const confirm = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as any)
    try {
      const chat = useAgentChat()
      await chat.loadSessions()
      await chat.loadSession('X')
      await chat.deleteSession('X')
      expect(chat.sessions.value.map((s) => s.sessionId)).not.toContain('X')

      await chat.loadSessions()
      expect(chat.sessions.value.map((s) => s.sessionId)).not.toContain('X')
    } finally {
      confirm.mockRestore()
    }
  })

  // 复用同一套 fetch/SSE mock:命令执行中的 tool_output 要能在运行期间看到,
  // 结束时被 tool_result(带 exit code 的最终结果)整体覆盖
  test('命令实时输出：tool_output 执行中累加，tool_result 到达后覆盖', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑个安装')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'tool_call_start', toolCallId: 't1', name: 'run_command', argsPreview: 'npm install' })
    chatStreams[0].send({ type: 'tool_output', toolCallId: 't1', chunk: 'added 10 packages\n' })
    await flush()

    const running = chat.messages.value[chat.messages.value.length - 1]
    expect(running.toolCalls?.[0].status).toBe('running')
    expect(running.toolCalls?.[0].result).toBe('added 10 packages\n')

    chatStreams[0].send({ type: 'tool_output', toolCallId: 't1', chunk: 'added 20 packages\n' })
    await flush()
    expect(running.toolCalls?.[0].result).toBe('added 10 packages\nadded 20 packages\n')

    chatStreams[0].send({ type: 'tool_result', toolCallId: 't1', name: 'run_command', result: '$ npm install\n(exit 0)\nadded 20 packages' })
    await flush()
    expect(running.toolCalls?.[0].status).toBe('done')
    expect(running.toolCalls?.[0].result).toContain('(exit 0)')
    expect(running.toolCalls?.[0].result).not.toContain('added 10 packages')

    chatStreams[0].send({ type: 'done', content: '装好了' })
    chatStreams[0].close()
    await sendPromise
  })

  // 后台命令和普通命令的关键差别：这一轮的工具调用已经返回了（模型能接着干活），
  // 但进程还活着。所以状态必须是 background 而不是 done —— 绿勾会让用户以为
  // dev server 已经跑完了；而且先到的实时输出不能被这张"启动信息"覆盖掉。
  test('后台命令：tool_result 带 status=background 不算完成，日志追加而不是覆盖', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('起个 dev server')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'tool_call_start', toolCallId: 'b1', name: 'run_command', argsPreview: '[后台] npm run dev' })
    chatStreams[0].send({ type: 'tool_output', toolCallId: 'b1', chunk: 'VITE v5 ready\n' })
    await flush()

    chatStreams[0].send({
      type: 'tool_result', toolCallId: 'b1', name: 'run_command',
      result: '$ npm run dev\n(后台运行 · id bg_1 · pid 4242)', status: 'background',
    })
    await flush()

    const msg = chat.messages.value[chat.messages.value.length - 1]
    const card = msg.toolCalls?.[0]
    expect(card?.status).toBe('background')
    expect(card?.result).toContain('VITE v5 ready')
    expect(card?.result).toContain('bg_1')

    // 之后的日志继续往上追加（这正是"看得到后台命令在跑"的核心）
    chatStreams[0].send({ type: 'tool_output', toolCallId: 'b1', chunk: 'Local: http://localhost:5544\n' })
    await flush()
    expect(card?.result).toContain('Local: http://localhost:5544')

    chatStreams[0].send({ type: 'done', content: '起来了' })
    chatStreams[0].close()
    await sendPromise
  })

  test('后台任务收尾：endsBackground 把对应那张卡从 background 改成 done', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('看看 dev server 还活着吗')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'tool_call_start', toolCallId: 'b1', name: 'run_command', argsPreview: '[后台] npm run dev' })
    chatStreams[0].send({
      type: 'tool_result', toolCallId: 'b1', name: 'run_command',
      result: '(后台运行 · id bg_7 · pid 4242)', status: 'background',
    })
    await flush()

    // 模型下一轮去 read，读到进程已经退出
    chatStreams[0].send({ type: 'tool_call_start', toolCallId: 'b2', name: 'background_task', argsPreview: 'bg_7' })
    chatStreams[0].send({
      type: 'tool_result', toolCallId: 'b2', name: 'background_task',
      result: '[bg_7] 已退出(exit 0)', endsBackground: 'bg_7',
    })
    await flush()

    const cards = chat.messages.value.flatMap(m => m.toolCalls || [])
    expect(cards.find(c => c.id === 'b1')?.status).toBe('done')
    expect(cards.find(c => c.id === 'b2')?.status).toBe('done')

    chatStreams[0].send({ type: 'done', content: '已经退出了' })
    chatStreams[0].close()
    await sendPromise
  })

  // 工具块的两副面孔：收起态那行副标题用 argsPreview(截断摘要)，展开后的
  // 「参数」框用 arguments(全文)。服务端现在每种工具都发 arguments，前端必须
  // 优先用它 —— 退回摘要就等于展开后看到的还是那 200 字。
  test('tool_call_start：arguments 优先于 argsPreview，缺了才退回摘要', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('跑个长命令')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    const fullArgs = JSON.stringify({ command: 'powershell -NoProfile ' + 'x'.repeat(300) })
    chatStreams[0].send({
      type: 'tool_call_start', toolCallId: 't1', name: 'run_command',
      argsPreview: fullArgs.slice(0, 200), arguments: fullArgs,
    })
    chatStreams[0].send({ type: 'tool_call_start', toolCallId: 't2', name: 'run_command', argsPreview: 'npm install' })
    await flush()

    const msg = chat.messages.value[chat.messages.value.length - 1]
    expect(msg.toolCalls?.[0].arguments).toBe(fullArgs)
    expect(msg.toolCalls?.[0].argsPreview).toHaveLength(200)
    expect(msg.toolCalls?.[1].arguments).toBe('npm install')

    chatStreams[0].send({ type: 'done', content: '好了' })
    chatStreams[0].close()
    await sendPromise
  })

  // 提问面板：ask_user 带 multiple 时，提交给服务端的 answer 是数组
  // （多选序列化成 JSON 数组字符串、拼进 tool 结果是服务端的事）
  test('ask_user 多选：提交数组给 /api/agent/respond', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('问我几个问题')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({
      type: 'ask_user',
      interactionId: 'q1',
      question: '要改哪几个文件？',
      options: ['A.ts', 'B.ts', 'C.ts'],
      allowFreeText: true,
      multiple: true
    })
    await flush()

    expect(chat.pendingQuestion.value?.multiple).toBe(true)
    expect(chat.pendingQuestion.value?.options).toEqual(['A.ts', 'B.ts', 'C.ts'])

    await chat.answerQuestion(['A.ts', 'C.ts'])
    // 作答后面板立刻让位：留档不归宿主管 —— 库从消息流里的 ask_user 工具调用还原
    // （问题在 arguments、答案在 result），那块跟着对话滚，见库的 utils/askUser
    expect(chat.pendingQuestion.value).toBeNull()
    expect(chat.questionPanel.value).toBeNull()

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/respond')
    expect(call).toBeTruthy()
    expect(JSON.parse(String((call![1] as RequestInit).body))).toEqual({
      sessionId: 'A',
      interactionId: 'q1',
      answer: ['A.ts', 'C.ts']
    })

    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise
  })

  // 守的是：点选后 pendingQuestion 立刻清空（收尾提示 / 队列接棒靠它判断），
  // 面板也跟着下去；模型接着问下一轮时再顶上来。
  test('ask_user 作答后面板让位，下一轮提问再接上', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('选一个')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({
      type: 'ask_user',
      interactionId: 'q1',
      question: '选哪个？',
      options: ['A', 'B'],
      allowFreeText: false,
      multiple: false
    })
    await flush()

    await chat.answerQuestion(['B'])
    expect(chat.pendingQuestion.value).toBeNull()
    expect(chat.questionPanel.value).toBeNull()

    // 模型接着问下一个：面板切回可交互的新问题
    chatStreams[0].send({
      type: 'ask_user',
      interactionId: 'q2',
      question: '那再选一个？',
      options: ['C', 'D'],
      allowFreeText: false,
      multiple: false
    })
    await flush()
    expect(chat.questionPanel.value?.question).toBe('那再选一个？')

    await chat.answerQuestion(['C'])
    expect(chat.questionPanel.value).toBeNull()

    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise
    await flush()

    // 新一轮开始：面板本来就是空的
    const next = chat.sendMessage('继续')
    await flush()
    expect(chat.questionPanel.value).toBeNull()
    chatStreams[1].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[1].send({ type: 'done', content: '好' })
    chatStreams[1].close()
    await next
  })

  // 提示音：模型提问的那一刻响一声（用户可能正看着别的窗口 / 别的会话）
  test('ask_user 到帧响一声提示音；作答本身不响', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('选一个')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({
      type: 'ask_user',
      interactionId: 'q1',
      question: '选哪个？',
      options: ['A', 'B'],
      allowFreeText: false,
      multiple: false
    })
    await flush()
    expect(notice.questions).toBe(1)

    await chat.answerQuestion(['B'])
    expect(notice.questions).toBe(1)

    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise
  })

  // 文件空间对话：把"当前打开的文档"随请求带给服务端（服务端只在请求副本里注入上下文）
  test('sendMessage 的 openFilePath 选项会进请求体', async () => {    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('这个文件是干嘛的', [], { openFilePath: 'src/ui/client/src/App.vue' })
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    expect(call).toBeTruthy()
    expect(JSON.parse(String((call![1] as RequestInit).body)).openFilePath).toBe('src/ui/client/src/App.vue')
  })

  // 常用目录对话（「切换工作目录」弹窗里的追问区）：
  //   · dirStatus / dirSummary 随请求带给服务端（它只进请求副本的 system 提示）
  //   · engine 覆盖：那个入口固定用内置 g ai，不该被用户在别处选的 claude/codex 带走
  test('sendMessage 的 dirStatus / dirSummary / engine 选项会进请求体', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const dirStatus = [{ path: 'C:\\ws\\a', exists: true, git: { isGitRepo: true, behind: 3 } }]
    const sendPromise = chat.sendMessage('先处理哪个', [], {
      engine: 'gai',
      dirStatus,
      dirSummary: '这 1 个目录里有 1 个需要处理。'
    })
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect(body.engine).toBe('gai')
    expect(body.dirStatus).toEqual(dirStatus)
    expect(body.dirSummary).toBe('这 1 个目录里有 1 个需要处理。')
  })

  test('没传 dirStatus / dirSummary 时请求体里没有这两个字段（老调用点不受影响）', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('随便问问', [])
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect('dirStatus' in body).toBe(false)
    expect('dirSummary' in body).toBe(false)
    // engine 不传时仍按"当前选择"走（这里的 fixture 默认是 'gai'）
    expect(body.engine).toBe('gai')
  })

  // ── 附件：图片走多模态，非图片走"落盘 + 只给路径" ──────────────
  // 口径见 useAgentChat 顶部注释与 server/utils/agentAttachments.js：
  // images[] 里是 dataURL（模型直接看），attachments[] 里是 { name, dataUrl }（服务端落盘后
  // 只把绝对路径写进请求副本的 system 提示），两者可以同轮共存。
  const pickedFile = (name: string, type: string, id = name) =>
    ({ id, file: new File(['x'], name, { type }) }) as any

  test('图片进 images[]、非图片进 attachments[]，两者同轮共存', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('看下这两个', [
      pickedFile('shot.png', 'image/png'),
      pickedFile('错误日志.log', 'text/plain')
    ])
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect(body.images).toHaveLength(1)
    expect(body.images[0]).toMatch(/^data:image\/png;base64,/)
    expect(body.attachments).toHaveLength(1)
    expect(body.attachments[0].name).toBe('错误日志.log')
    expect(body.attachments[0].dataUrl).toMatch(/^data:/)
  })

  test('只有附件、没有文字也能发出', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('', [pickedFile('a.md', 'text/markdown')])
    await flush()
    // 纯附件消息不该被"内容不能为空"挡下
    expect(chatStreams).toHaveLength(1)
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    expect(JSON.parse(String((call![1] as RequestInit).body)).attachments).toHaveLength(1)
  })

  test('超过单文件上限的附件被忽略并提示，其余照常发送', async () => {
    const warn = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({} as any))
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const oversize = { id: 'big', file: { name: 'big.bin', type: 'application/octet-stream', size: 11 * 1024 * 1024 } } as any
    const sendPromise = chat.sendMessage('看下', [oversize, pickedFile('small.log', 'text/plain')])
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    const call = vi.mocked(globalThis.fetch).mock.calls.find(([url]) => url === '/api/agent/chat')
    const body = JSON.parse(String((call![1] as RequestInit).body))
    expect(body.attachments.map((a: any) => a.name)).toEqual(['small.log'])
    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('big.bin')
    warn.mockRestore()
  })

  // ── 全局活动计数（左侧机器人图标徽标的数据源）────────────────────
  // 口径：此刻真的在流式输出的轮数，**跨实例**累计。切走视图后后台还在跑的那几轮
  // 也算数 —— 那正是从别的视图切回时唯一能看见"它还忙"的信号。
  test('起流登记、结束销号；后台轮次与别的实例都各算一份', async () => {
    const activity = useAgentActivityStore()
    expect(activity.runningCount).toBe(0)

    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p1 = chat.sendMessage('第一个问题')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    await flush()
    expect(activity.runningCount).toBe(1)

    // 切到 B 再起一轮：A 在后台继续跑 → 两条
    await chat.loadSession('B')
    const p2 = chat.sendMessage('第二个问题')
    await flush()
    chatStreams[1].send({ type: 'meta', sessionId: 'B', title: '会话 B' })
    await flush()
    expect(activity.runningCount).toBe(2)

    // 另一个 useAgentChat 实例（另一个入口）再起一轮 → 三条
    const other = useAgentChat()
    const p3 = other.sendMessage('第三个问题')
    await flush()
    chatStreams[2].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    await flush()
    expect(activity.runningCount).toBe(3)

    // 逐条收尾，每条只减自己那一个
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await p1
    await flush()
    expect(activity.runningCount).toBe(2)

    chatStreams[1].send({ type: 'done', content: '好' })
    chatStreams[1].close()
    await p2
    await flush()
    expect(activity.runningCount).toBe(1)

    chatStreams[2].send({ type: 'done', content: '好' })
    chatStreams[2].close()
    await p3
    await flush()
    expect(activity.runningCount).toBe(0)
  })

  test('被中止的轮次也要销号（不能留下永久幽灵计数）', async () => {
    const activity = useAgentActivityStore()
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('停下来')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    await flush()
    expect(activity.runningCount).toBe(1)

    chat.stop()
    chatStreams[0].error(new DOMException('aborted', 'AbortError'))
    await p
    await flush()
    expect(activity.runningCount).toBe(0)
  })

  // ── 轮次结束提示 ──────────────────────────────────────────────────────
  // 守的是"什么时候该提示"：跑完一轮要提示，人自己按的停止不提示，
  // 模型 ask_user 在等你回答时这一轮**还没结束**，更不能提示。
  test('一轮正常跑完 → 提示一次，带上会话标题与最后一行输出', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('改一下')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'content', delta: '先看文件\n\n改完了' })
    chatStreams[0].send({ type: 'done', content: '先看文件\n\n改完了' })
    chatStreams[0].close()
    await p
    await flush()

    expect(notice.calls).toHaveLength(1)
    expect(notice.calls[0].kind).toBe('done')
    expect(notice.calls[0].title).toBe('会话 A')
    // 原文整段交出去，"取最后一行 + 截断"是 agentTurnNotify 内部的活（那边单独测）
    expect(notice.calls[0].detail).toBe('先看文件\n\n改完了')
    // 出错那条 catch 里已经弹过 ElMessage.error，完成这条没有"已提示过"的重复
    expect(notice.calls[0].alreadyToast).toBe(false)
  })

  test('用户自己按的停止不提示（人就在页面上点的那一下）', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('先别跑')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    await flush()

    chat.stop()
    chatStreams[0].error(new DOMException('aborted', 'AbortError'))
    await p
    await flush()

    expect(notice.calls).toHaveLength(0)
  })

  test('模型在等用户回答（ask_user）时不提示 —— 这一轮还没结束', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('你选一个')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({
      type: 'ask_user',
      interactionId: 'i1',
      question: '选哪个',
      options: ['A', 'B'],
      allowFreeText: true,
      multiple: false
    })
    chatStreams[0].close()
    await p
    await flush()

    // 这一轮没收尾（服务端 SSE 还挂着等回答），只是没人提示
    expect(notice.calls).toHaveLength(0)
  })

  test('出错：提示里标 error，并声明"应用内已提示过"（不弹第二遍）', async () => {
    vi.spyOn(ElMessage, 'error').mockImplementation(() => ({} as any))
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('跑一下')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'error', error: '模型不可用' })
    chatStreams[0].close()
    await p
    await flush()

    expect(notice.calls).toHaveLength(1)
    expect(notice.calls[0].kind).toBe('error')
    expect(notice.calls[0].detail).toBe('模型不可用')
    expect(notice.calls[0].alreadyToast).toBe(true)
  })
})

// 历史回放：一次 AI 回合（工具循环多轮）在服务端是多条 assistant + tool 记录，
// 转换时必须合并成一条 ChatMessage —— 否则每个工具调用会渲染成独立气泡，
// 与实时流式（所有轮次累加在同一条占位消息上）的观感不一致。
describe('convertSessionToMessages 合并一次 AI 回合', () => {
  const toSession = (messages: unknown[]) =>
    ({ messages } as unknown as Parameters<typeof convertSessionToMessages>[0])

  test('多轮 assistant + tool 记录合并为一条消息', () => {
    const msgs = convertSessionToMessages(toSession([
      { role: 'user', content: '帮我改一下卡片样式' },
      {
        role: 'assistant',
        content: '先找相关代码',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'search_text', arguments: '{"pattern":"repo-card"}' } },
          { id: 'c2', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.vue"}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'c1', name: 'search_text', content: '命中 2 处' },
      { role: 'tool', tool_call_id: 'c2', name: 'read_file', content: 'a.vue 内容' },
      {
        role: 'assistant',
        content: '找到了，开始修改',
        tool_calls: [
          { id: 'c3', type: 'function', function: { name: 'edit_file', arguments: '{"path":"a.vue"}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'c3', name: 'edit_file', content: '已修改' },
      { role: 'assistant', content: '改好了' },
      { role: 'user', content: '再调整一下' },
      { role: 'assistant', content: '好的' }
    ]))

    // 两条 user 各自之后的 assistant 记录被合并成一条
    expect(msgs.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])

    const merged = msgs[1]
    expect(merged.content).toBe('先找相关代码找到了，开始修改改好了')
    expect(merged.toolCalls?.map(t => t.name)).toEqual(['search_text', 'read_file', 'edit_file'])
    expect(merged.toolCalls?.map(t => t.result)).toEqual(['命中 2 处', 'a.vue 内容', '已修改'])

    // 下一个 user 之后的 assistant 单独成条
    expect(msgs[3].content).toBe('好的')
    expect(msgs[3].toolCalls).toBeUndefined()
  })

  // 历史里每条 assistant 记录都带 reasoning_content（服务端 withReasoning 落盘）。
  // 以前转换只合并 content / toolCalls，磁盘上明明存着思考，重开旧会话却看不到。
  test('历史回放恢复 reasoning_content（默认合并模式也保留思考）', () => {
    const msgs = convertSessionToMessages(toSession([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '先想一下', reasoning_content: '思考 A' },
      { role: 'assistant', content: '结论', reasoning_content: '思考 B' }
    ]))

    expect(msgs[1].reasoning).toBe('思考 A\n\n思考 B')
    expect(msgs[1].reasoningStatus).toBe('done')
    // 默认合并模式不产出 timeline —— 布局与历史行为一致
    expect(msgs[1].timeline).toBeUndefined()
  })

  // 关掉「时间线合并」后，历史同样要给出按发生顺序排布的分段：
  // 思考 → 正文 → 工具 → 再思考 → 正文，而不是全部汇总到各自字段。
  test('关闭合并时历史回放产出按发生顺序的 timeline', () => {
    const msgs = convertSessionToMessages(toSession([
      { role: 'user', content: '帮我改一下卡片样式' },
      {
        role: 'assistant',
        content: '先找相关代码',
        reasoning_content: '想第一步',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'search_text', arguments: '{"pattern":"repo-card"}' } }
        ]
      },
      { role: 'tool', tool_call_id: 'c1', name: 'search_text', content: '命中 2 处' },
      { role: 'assistant', content: '再想想', reasoning_content: '想第二步' },
      { role: 'assistant', content: '改好了' }
    ]), { mergeTimeline: false })

    const timeline = msgs[1].timeline
    expect(timeline?.map(seg => seg.kind)).toEqual([
      'reasoning', 'content', 'tools', 'reasoning', 'content'
    ])
    expect(timeline?.[0]).toMatchObject({ kind: 'reasoning', text: '想第一步' })
    expect(timeline?.[1]).toMatchObject({ kind: 'content', text: '先找相关代码' })
    const tools = timeline?.[2]
    expect(tools?.kind).toBe('tools')
    if (tools?.kind === 'tools') {
      expect(tools.toolCalls.map(t => t.name)).toEqual(['search_text'])
      // 工具结果挂回时间线里那个 ToolCall 对象（不是另起一份）
      expect(tools.toolCalls[0].result).toBe('命中 2 处')
    }
    expect(timeline?.[3]).toMatchObject({ kind: 'reasoning', text: '想第二步' })
    // 相邻的两段正文拼在一起（第三、四条 assistant 记录之间没有别的段）
    expect(timeline?.[4]).toMatchObject({ kind: 'content', text: '再想想改好了' })
  })

  // read_image 的 tool 消息是多模态数组(text + image_url)。历史里要只还原文本部分:
  // 以前这里只认字符串,数组会整条塌成 "(non-text result)" —— 用户回看历史时
  // 看到的是"这个工具啥也没干",而不是"它读了一张图"。
  test('read_image 的多模态 tool 消息在历史里还原成文本', () => {
    const msgs = convertSessionToMessages(toSession([
      { role: 'user', content: '看下 shot.png' },
      {
        role: 'assistant',
        content: '读一下',
        tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'read_image', arguments: '{"path":"shot.png"}' } }
        ]
      },
      {
        role: 'tool',
        tool_call_id: 'c1',
        name: 'read_image',
        content: [
          { type: 'text', text: '已读取图片 shot.png(1.2 KB)' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AAAA' } }
        ]
      },
      { role: 'assistant', content: '左红，右蓝' }
    ]))

    const call = msgs[1].toolCalls?.[0]
    expect(call?.name).toBe('read_image')
    expect(call?.result).toBe('已读取图片 shot.png(1.2 KB)')
    // 图片本体不进对话流气泡(base64 大图塞进去没有意义,用户当时是看着回答的)
    expect(call?.result).not.toContain('base64')
  })

  // 每轮用时（session.turnTimings）：服务端/CLI 两个写入方都按"第几条 user 消息"
  // 对齐（见 cli/ai/sessionStore.js）。这里守两件事：
  //   ① 用时落在这一轮**合并后**的那条 assistant 气泡上（工具循环多轮也只算一轮）；
  //   ② 序号错位不能发生 —— 中间那条空 user 消息（服务端照样占一轮）也要计入。
  test('turnTimings 落到对应的 assistant 气泡上（含工具循环与空 user 消息）', () => {
    const session = {
      messages: [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: '' },
        { role: 'user', content: '第二轮' },
        {
          role: 'assistant',
          content: '先看代码',
          tool_calls: [{ id: 'c1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.vue"}' } }]
        },
        { role: 'tool', tool_call_id: 'c1', name: 'read_file', content: '内容' },
        { role: 'assistant', content: '看完了' }
      ],
      turnTimings: [
        { turnIndex: 0, durationMs: 6_000, finishedAt: '2026-10-09T01:00:06.000Z' },
        // 第 2 轮（空消息那轮）失败后重来 —— 同序号后写的覆盖先写的
        { turnIndex: 2, durationMs: 9_000, finishedAt: '2026-10-09T01:01:00.000Z' },
        { turnIndex: 1, durationMs: 3_000, finishedAt: '2026-10-09T01:00:30.000Z' },
        { turnIndex: 2, durationMs: 489_000, finishedAt: '2026-10-09T01:08:09.000Z' }
      ]
    } as unknown as Parameters<typeof convertSessionToMessages>[0]

    const msgs = convertSessionToMessages(session)
    // 内容为空的那条 user 消息不渲染气泡，但它照样占掉 0-based 的第 1 轮 ——
    // 序号按"第几条 user 消息"数，不是按气泡数
    expect(msgs.map(m => m.role)).toEqual(['user', 'assistant', 'user', 'assistant'])
    expect(msgs[1].meta?.durationMs).toBe(6_000)
    expect(msgs[3].meta?.durationMs).toBe(489_000)
    expect(msgs[3].content).toBe('先看代码看完了')
    // 有真值就别用翻译时刻：createdAt 由 finishedAt - durationMs 反推出来
    expect(msgs[3].finishedAt).toBe(Date.parse('2026-10-09T01:08:09.000Z'))
    expect(msgs[3].createdAt).toBe(Date.parse('2026-10-09T01:08:09.000Z') - 489_000)
  })

  test('turnTimings 带 usage 时映射进 meta.usage（老数据没有该字段则不带）', () => {
    const session = {
      messages: [
        { role: 'user', content: '第一轮' },
        { role: 'assistant', content: '好的' },
        { role: 'user', content: '第二轮' },
        { role: 'assistant', content: '另一个' }
      ],
      turnTimings: [
        {
          turnIndex: 0, durationMs: 6_000, finishedAt: '2026-10-09T01:00:06.000Z',
          usage: { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedTokens: 50, reasoningTokens: 10 }
        },
        { turnIndex: 1, durationMs: 3_000, finishedAt: '2026-10-09T01:00:30.000Z' }
      ]
    } as unknown as Parameters<typeof convertSessionToMessages>[0]

    const msgs = convertSessionToMessages(session)
    expect(msgs[1].meta).toEqual({
      durationMs: 6_000,
      usage: { prompt: 1000, completion: 200, total: 1200, cached: 50, reasoning: 10 }
    })
    expect(msgs[3].meta).toEqual({ durationMs: 3_000 })
    expect(msgs[3].meta?.usage).toBeUndefined()
  })

  test('没有 turnTimings 的老会话：气泡照常，只是不带用时', () => {
    const msgs = convertSessionToMessages(toSession([
      { role: 'user', content: 'hi' },
      { role: 'assistant', content: '在' }
    ]))
    expect(msgs[1].meta).toBeUndefined()
    expect(msgs[1].finishedAt).toBeUndefined()
    expect(Number.isFinite(msgs[1].createdAt)).toBe(true)
  })
})

// ── 生成中排队（2026-10-07） ──────────────────────────────────────────
// 口径（与产品确认过）：
//   · 生成中发送 = 入队，不打断当前这一轮、也不多发请求
//   · **只有本轮正常跑完**才自动接棒；被停止 / 本轮报错 → 队列暂停在原处
//     （内容一条不丢，条带上的「立即发送」手动续）
//   · 队列跟着会话走：后台会话的接棒不抢当前视图
describe('useAgentChat 生成中排队', () => {
  let chatStreams: SseStream[]
  let chatBodies: Record<string, any>[]

  beforeEach(() => {
    chatStreams = []
    chatBodies = []
    notice.calls = []
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
    vi.stubGlobal('FileReader', FakeFileReader)

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [sessionMeta('A', '会话 A'), sessionMeta('B', '会话 B')] })
      }
      if (url === '/api/agent/sessions/A') {
        return json({ success: true, session: { ...sessionMeta('A', '会话 A'), version: 1, messages: [] } })
      }
      if (url === '/api/agent/sessions/B') {
        return json({ success: true, session: { ...sessionMeta('B', '会话 B'), version: 1, messages: [] } })
      }
      if (url === '/api/agent/chat') {
        chatBodies.push(JSON.parse(String(init?.body || '{}')))
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))
  })

  /** 起一轮并推到真正在流式的状态（meta + 首个 content 分片） */
  async function startTurn(chat: ReturnType<typeof useAgentChat>, text: string) {
    const promise = chat.sendMessage(text)
    await flush()
    const stream = chatStreams[chatStreams.length - 1]
    stream.send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    stream.send({ type: 'content', delta: '正在处理' })
    await flush()
    return { promise, stream }
  }

  /** 让某一轮的流正常收尾 */
  async function finishTurn(turn: { promise: Promise<unknown>; stream: SseStream }, content = '答完了') {
    turn.stream.send({ type: 'done', content })
    turn.stream.close()
    await turn.promise
    await flush()
  }

  test('生成中发送进队列不发请求；本轮正常跑完后按顺序自动接棒', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const t1 = await startTurn(chat, '第一轮')
    expect(chat.isStreaming.value).toBe(true)

    // 空消息不排队（和空闲时同一口径：没内容就什么都不做）
    await chat.sendMessage('   ')

    await chat.sendMessage('排队一')
    await chat.sendMessage('排队二')
    await flush()

    // 一条请求都没多发；两条都在队列里，形状是给组件库条带用的那份
    expect(chatStreams).toHaveLength(1)
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['排队一', '排队二'])
    expect(chat.queuePaused.value).toBe(false)

    // 第一轮正常跑完 → 自动接上「排队一」
    await finishTurn(t1)
    expect(chatStreams).toHaveLength(2)
    expect(chatBodies[1].userMessage).toBe('排队一')
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['排队二'])
    expect(chat.isStreaming.value).toBe(true)

    // 第二轮跑完 → 再接下「排队二」，队列排空
    await finishTurn({ promise: Promise.resolve(), stream: chatStreams[1] })
    expect(chatStreams).toHaveLength(3)
    expect(chatBodies[2].userMessage).toBe('排队二')
    expect(chat.queuedMessages.value).toHaveLength(0)

    await finishTurn({ promise: Promise.resolve(), stream: chatStreams[2] })
    expect(chatStreams).toHaveLength(3)
    expect(chat.isStreaming.value).toBe(false)
  })

  test('停止：队列暂停在原处不自动发，「立即发送」手动续并恢复自动接棒', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const t1 = await startTurn(chat, '第一轮')
    await chat.sendMessage('排队一')
    await chat.sendMessage('排队二')

    chat.stop()
    t1.stream.error(new DOMException('aborted', 'AbortError'))
    await t1.promise
    await flush()

    // 停止 = 队列暂停：一条都没发出去，两条内容都还在
    expect(chat.queuePaused.value).toBe(true)
    expect(chatStreams).toHaveLength(1)
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['排队一', '排队二'])

    // 「立即发送」：解除暂停 + 发队首；剩下的等这一轮跑完自动接
    chat.flushQueued()
    await flush()
    expect(chatStreams).toHaveLength(2)
    expect(chatBodies[1].userMessage).toBe('排队一')
    expect(chat.queuePaused.value).toBe(false)
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['排队二'])

    await finishTurn({ promise: Promise.resolve(), stream: chatStreams[1] })
    expect(chatStreams).toHaveLength(3)
    expect(chatBodies[2].userMessage).toBe('排队二')
    expect(chat.queuedMessages.value).toHaveLength(0)
  })

  test('本轮报错：同样只暂停，不自动往下发', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const t1 = await startTurn(chat, '第一轮')
    await chat.sendMessage('排队一')

    t1.stream.send({ type: 'error', error: '网关炸了' })
    t1.stream.close()
    await t1.promise
    await flush()

    expect(chat.queuePaused.value).toBe(true)
    expect(chatStreams).toHaveLength(1)
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['排队一'])
  })

  test('移除队列项；清空后暂停标记复位', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const t1 = await startTurn(chat, '第一轮')
    await chat.sendMessage('甲')
    await chat.sendMessage('乙')
    chat.stop()
    t1.stream.error(new DOMException('aborted', 'AbortError'))
    await t1.promise
    await flush()
    expect(chat.queuePaused.value).toBe(true)

    chat.removeQueuedMessage(chat.queuedMessages.value[0].id)
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['乙'])
    expect(chat.queuePaused.value).toBe(true)

    chat.removeQueuedMessage(chat.queuedMessages.value[0].id)
    expect(chat.queuedMessages.value).toHaveLength(0)
    expect(chat.queuePaused.value).toBe(false)
    expect(chatStreams).toHaveLength(1)
  })

  // 编辑排队消息：要把完整快照（正文 + File 本体）交回宿主填进输入框，
  // 只删不返回的话附件就回不去了（条带里只有文件名）。
  test('takeQueuedMessage 取出指定排队项并返回正文/附件快照', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    await startTurn(chat, '第一轮')
    const file = new File(['x'], 'note.txt', { type: 'text/plain' })
    await chat.sendMessage('要改的排队消息', [{ file, id: 'f-edit' }])
    await chat.sendMessage('留下的')

    const item = chat.takeQueuedMessage(chat.queuedMessages.value[0].id)
    expect(item?.text).toBe('要改的排队消息')
    expect(item?.files.map((f) => f.file.name)).toEqual(['note.txt'])
    // 只取走点的那一条，其余留在队里
    expect(chat.queuedMessages.value.map((q) => q.text)).toEqual(['留下的'])

    // 不存在 / 已取走的 id 返回 null，不误删别的
    expect(chat.takeQueuedMessage('missing')).toBeNull()
    expect(chat.queuedMessages.value).toHaveLength(1)
  })

  test('后台接棒不抢当前视图：切到别的会话，队列仍在原会话里发出去', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const t1 = await startTurn(chat, '第一轮')
    await chat.sendMessage('排队一')
    expect(chat.queuedMessages.value).toHaveLength(1)

    // 切到 B：队列是会话的，不是"当前页的"
    await chat.loadSession('B')
    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.queuedMessages.value).toHaveLength(0)

    await finishTurn(t1)
    // A 在后台接棒发了下一轮，但当前会话必须还停在 B（没被抢走）；
    // 而且这一轮必须真的落回 A —— 只按"当前会话"找 run 的话，用户切走后
    // 排队那条会发进 B（首版就是这么错的，所以会话 id 也要断言）
    expect(chatStreams).toHaveLength(2)
    expect(chatBodies[1].userMessage).toBe('排队一')
    expect(chatBodies[1].sessionId).toBe('A')
    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.isSessionGenerating('A')).toBe(true)
    expect(chat.isSessionGenerating('B')).toBe(false)
  })

  test('排队带着的附件在真正发出去那一刻才随请求走', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const t1 = await startTurn(chat, '第一轮')
    const file = new File(['x'], 'note.txt', { type: 'text/plain' })
    await chat.sendMessage('带附件排队', [{ file, id: 'f1' }])

    // 条带里只给"文件名"这一件渲染要用的信息
    expect(chat.queuedMessages.value[0].attachmentNames).toEqual(['note.txt'])
    expect(chatStreams).toHaveLength(1)

    await finishTurn(t1)
    expect(chatStreams).toHaveLength(2)
    expect(chatBodies[1].userMessage).toBe('带附件排队')
    expect(chatBodies[1].attachments?.[0]?.name).toBe('note.txt')
  })
})

describe('复审回归：队列暂停与归属隔离（A1/A2）、删除保留（A4）、重试项目（C1）', () => {
  let chatStreams: SseStream[]
  let chatBodies: Record<string, any>[]
  let deleteMode: 'ok' | 'fail'
  let deleteCalls: string[]

  beforeEach(() => {
    chatStreams = []
    chatBodies = []
    deleteMode = 'ok'
    deleteCalls = []
    notice.calls = []
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
    vi.stubGlobal('FileReader', FakeFileReader)

    const metaA = { ...sessionMeta('A', '会话 A'), engine: 'gai' }
    const metaB = { ...sessionMeta('B', '会话 B'), engine: 'codex' }

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deleteCalls.push(String(url))
        return json(deleteMode === 'ok' ? { success: true } : { success: false, error: '删除被拒' })
      }
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [metaA, metaB] })
      }
      if (url === '/api/agent/sessions/A') {
        return json({ success: true, session: { ...metaA, version: 1, messages: [] } })
      }
      if (url === '/api/agent/sessions/B') {
        return json({ success: true, session: { ...metaB, version: 1, messages: [] } })
      }
      if (url === '/api/agent/chat') {
        chatBodies.push(JSON.parse(String(init?.body || '{}')))
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))
  })

  async function startTurn(chat: ReturnType<typeof useAgentChat>, text: string, options?: Record<string, unknown>) {
    const promise = chat.sendMessage(text, [], options)
    await flush()
    const stream = chatStreams[chatStreams.length - 1]
    stream.send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    stream.send({ type: 'content', delta: '正在处理' })
    await flush()
    return { promise, stream }
  }

  async function finishTurn(turn: { promise: Promise<unknown>; stream: SseStream }, content = '答完了') {
    turn.stream.send({ type: 'done', content })
    turn.stream.close()
    await turn.promise
    await flush()
    await flush()
  }

  /** 发一条第一轮 → 排一条旧指令 → 点停止并把流掐断，停在「队列已暂停」状态 */
  async function stopWithQueue(chat: ReturnType<typeof useAgentChat>) {
    const t1 = await startTurn(chat, '第一条')
    await chat.sendMessage('排队的旧指令')
    chat.stop()
    // 停止按下的当下（还没等流结束）队列就已经暂停
    expect(chat.queuePaused.value).toBe(true)
    t1.stream.error(new DOMException('aborted', 'AbortError'))
    await t1.promise
    await flush()
    expect(chat.queuePaused.value).toBe(true)
    expect(chat.queuedMessages.value.map(q => q.text)).toEqual(['排队的旧指令'])
  }

  test('A1：停止后手动发新问题并正常跑完，不会自动带出暂停的旧队列；立即发送才继续', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')
    await stopWithQueue(chat)

    expect(chatStreams).toHaveLength(1)
    const manual = chat.sendMessage('新问题')
    await flush()
    expect(chatBodies.map(b => b.userMessage)).toEqual(['第一条', '新问题'])
    await finishTurn({ promise: manual, stream: chatStreams[1] })

    // 新问题正常 done 了，但暂停的旧队列一条都不能被带出来
    expect(chatStreams).toHaveLength(2)
    expect(chatBodies.map(b => b.userMessage)).toEqual(['第一条', '新问题'])
    expect(chat.queuedMessages.value.map(q => q.text)).toEqual(['排队的旧指令'])
    expect(chat.queuePaused.value).toBe(true)

    chat.flushQueued()
    await flush()
    expect(chatBodies.map(b => b.userMessage)).toEqual(['第一条', '新问题', '排队的旧指令'])
  })

  test('A1：切到别的会话再切回来，暂停标记保留且不会自动出队', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')
    await stopWithQueue(chat)

    await chat.loadSession('B')
    await chat.loadSession('A')
    expect(chat.queuePaused.value).toBe(true)
    expect(chat.queuedMessages.value.map(q => q.text)).toEqual(['排队的旧指令'])

    // 切回来后手动发一条再跑完，同样不能带出
    const m = chat.sendMessage('切回来再问')
    await flush()
    await finishTurn({ promise: m, stream: chatStreams[chatStreams.length - 1] })
    expect(chatBodies.map(b => b.userMessage)).toEqual(['第一条', '切回来再问'])
    expect(chat.queuePaused.value).toBe(true)
  })

  test('A2：A(gai) 生成时排队，切到 B(codex) 并换项目后，A 出队仍用 A 的引擎与入队时项目', async () => {
    const store = useConfigStore()
    store.setCurrentDirectory('C:/projA')
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')
    expect(chat.currentEngine.value).toBe('gai')

    const t1 = await startTurn(chat, 'A 的第一轮')
    await chat.sendMessage('A 的排队消息', [], { fileSpace: 'C:/spaceA' })

    // 切到 B（Codex 引擎）并把当前项目改成 projB
    await chat.loadSession('B')
    expect(chat.currentEngine.value).toBe('codex')
    store.setCurrentDirectory('C:/projB')

    await finishTurn(t1)

    expect(chatBodies).toHaveLength(2)
    const second = chatBodies[1]
    expect(second.userMessage).toBe('A 的排队消息')
    expect(second.sessionId).toBe('A')
    expect(second.engine).toBe('gai')
    expect(second.cwd).toBe('C:/projA')
    expect(second.fileSpace).toBe('C:/spaceA')
    // 后台出队不抢当前视图
    expect(chat.currentSessionId.value).toBe('B')
  })

  test('A4：删除失败保留消息与列表项；取消确认不删也不清缓冲；成功后才移除', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')
    const t1 = await startTurn(chat, '会保留的一轮')
    await finishTurn(t1)
    const msgCountBefore = chat.messages.value.length
    expect(msgCountBefore).toBeGreaterThan(0)

    // 1) 服务端删除失败 → 消息缓冲与列表项都在
    deleteMode = 'fail'
    const spyFail = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as any)
    await chat.deleteSession('A')
    expect(deleteCalls).toHaveLength(1)
    expect(chat.messages.value.length).toBe(msgCountBefore)
    expect(chat.sessions.value.some(s => s.sessionId === 'A')).toBe(true)
    expect(chat.currentSessionId.value).toBe('A')
    spyFail.mockRestore()

    // 2) 用户取消确认 → 连 DELETE 都不发，缓冲保留
    const spyCancel = vi.spyOn(ElMessageBox, 'confirm').mockRejectedValue('cancel')
    await chat.deleteSession('A')
    expect(deleteCalls).toHaveLength(1)
    expect(chat.messages.value.length).toBe(msgCountBefore)
    spyCancel.mockRestore()

    // 3) 删除成功 → 移除缓冲与列表项
    deleteMode = 'ok'
    const spyOk = vi.spyOn(ElMessageBox, 'confirm').mockResolvedValue('confirm' as any)
    const ok = await chat.deleteSession('A')
    expect(ok).toBe(true)
    expect(deleteCalls).toHaveLength(2)
    expect(chat.sessions.value.some(s => s.sessionId === 'A')).toBe(false)
    expect(chat.messages.value).toHaveLength(0)
    spyOk.mockRestore()
  })

  test('C1：retryTurn 沿用失败那一轮的项目目录，不用点重试时的当前目录', async () => {
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj-original')
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('跑一轮')
    await flush()
    const s = chatStreams[0]
    s.send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    await flush()
    s.error(new Error('stream broke'))
    await p
    await flush()

    // 失败后用户切了项目再点「重试」
    store.setCurrentDirectory('C:/proj-other')
    // retryTurn 会一直 await 到流读完，先发起、等请求体发出并断言后再收尾这条流
    const rp = chat.retryTurn()
    await flush()
    await flush()
    const last = chatBodies[chatBodies.length - 1]
    expect(last.resume).toBe(true)
    expect(last.cwd).toBe('C:/proj-original')
    const retryStream = chatStreams[chatStreams.length - 1]
    retryStream.send({ type: 'done', content: '重试成功' })
    retryStream.close()
    expect(await rp).toBe(true)
  })
})

describe('复审回归 A3：模型提示与加载状态按会话隔离', () => {
  let chatStreams: SseStream[]
  let holdA = false
  let holdB = false
  let releaseA: (() => void) | null = null
  let releaseB: (() => void) | null = null

  beforeEach(() => {
    chatStreams = []
    holdA = false
    holdB = false
    releaseA = null
    releaseB = null
    notice.calls = []
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
    vi.stubGlobal('FileReader', FakeFileReader)

    const metaA = { ...sessionMeta('A', '会话 A'), engineModel: '' }
    const metaB = { ...sessionMeta('B', '会话 B'), engineModel: 'model-b' }

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [metaA, metaB] })
      }
      if (url === '/api/agent/sessions/A') {
        if (holdA) await new Promise<void>(res => { releaseA = res })
        return json({ success: true, session: { ...metaA, engineModel: 'model-a', version: 1, messages: [] } })
      }
      if (url === '/api/agent/sessions/B') {
        if (holdB) await new Promise<void>(res => { releaseB = res })
        return json({ success: true, session: { ...metaB, engineModel: 'model-b', version: 1, messages: [] } })
      }
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))
  })

  test('延迟的 A 详情晚于 B 返回：当前选中仍是 B，模型仍是 B 的 model-b，不被 A 的 model-a 覆盖', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    holdA = true
    const loadA = chat.loadSession('A')
    await flush()
    expect(chat.sessionLoading.value).toBe(true)

    // 切到 B 并先完成 B 的加载
    await chat.loadSession('B')
    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.sessionLoading.value).toBe(false)
    expect(chat.currentEngineModel.value).toBe('model-b')

    // A 的慢响应这才回来：不得改前台 B 的模型，也不得再动 B 的 loading
    holdA = false
    releaseA?.()
    await loadA
    await flush()

    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.currentEngineModel.value).toBe('model-b')
    expect(chat.sessionLoading.value).toBe(false)
  })

  test('后台会话 A 发出 model_switched：前台 B 的提示条不被写入；切回 A 能看到 A 自己的提示', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('跑 A')
    await flush()
    const stream = chatStreams[0]
    stream.send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    stream.send({ type: 'content', delta: 'working' })
    await flush()

    // A 还在后台流式时切到 B
    await chat.loadSession('B')
    stream.send({ type: 'model_switched', from: '主模型', to: '备用模型', fromModel: 'm1', toModel: 'm2', reason: '429' })
    await flush()
    await flush()

    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.modelSwitchNotice.value).toBe(null)
    // 底部当前引擎模型也不显示 A 换过去的外部模型
    expect(chat.currentEngineModel.value).toBe('model-b')

    // 切回 A：A 自己的切换提示还在
    await chat.loadSession('A')
    expect(chat.modelSwitchNotice.value?.to).toBe('备用模型')

    stream.send({ type: 'done', content: 'done' })
    stream.close()
    await p
  })

  test('B 加载很慢时切回正在生成的 A：立即挂载 A 的实时缓冲，加载页不再遮挡', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const p = chat.sendMessage('A 正在生成')
    await flush()
    const stream = chatStreams[0]
    stream.send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    stream.send({ type: 'content', delta: 'A 的内容' })
    await flush()

    // 切去 B（挂起详情请求）→ sessionLoading 在 B 下为真
    holdB = true
    const loadB = chat.loadSession('B')
    await flush()
    expect(chat.currentSessionId.value).toBe('B')
    expect(chat.sessionLoading.value).toBe(true)

    // 立即点回正在生成的 A：A 在本地有实时缓冲，不应进入加载态
    await chat.loadSession('A')
    expect(chat.currentSessionId.value).toBe('A')
    expect(chat.sessionLoading.value).toBe(false)
    expect(chat.messages.value.some(m => m.content.includes('A 的内容'))).toBe(true)

    // B 的请求最后才结束：不得把 A 的 loading 打开或把缓冲换掉
    releaseB?.()
    await loadB
    await flush()
    expect(chat.currentSessionId.value).toBe('A')
    expect(chat.sessionLoading.value).toBe(false)
    expect(chat.messages.value.some(m => m.content.includes('A 的内容'))).toBe(true)

    stream.send({ type: 'done', content: '完成' })
    stream.close()
    await p
  })
})

// ── displayMessages：正文本机图片改写（2026-10-12）───────────────────────
//
// 模型"展示一张图"最自然的写法是在正文里贴一条本机路径（`![说明](c:\ws\a.png)`），
// 而对话流是 markdown 渲染 —— 浏览器里那条地址永远是裂图。displayMessages 负责把
// 这类路径改写成 `/api/agent/sessions/:id/image?path=…`（服务端按会话 cwd 读盘）。
// 这里守三件事：
//   ① 历史回放与实时流式都覆盖（两条路径汇在同一个 computed 上）；
//   ② `messages` 保持模型原文不动 —— 「复制会话」导出要的是原文，端点 URL
//      离开本应用就是死链，还会把原路径搞丢；
//   ③ 新会话还没落盘（没有 sessionId）时不改写 —— 端点拼不出来，不如留着原路径。
describe('useAgentChat displayMessages：正文图片改写', () => {
  let chatStreams: SseStream[]

  beforeEach(() => {
    chatStreams = []
    notice.calls = []
    notice.questions = 0
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
    vi.stubGlobal('FileReader', FakeFileReader)

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [sessionMeta('A', '会话 A')] })
      }
      if (url === '/api/agent/sessions/A') {
        return json({
          success: true,
          session: {
            ...sessionMeta('A', '会话 A'),
            version: 1,
            messages: [
              { role: 'user', content: '给我看看刚才那张截图' },
              { role: 'assistant', content: '看这张：\n\n![浅色主题](c:\\ws\\repo\\docs\\a.png)' }
            ]
          }
        })
      }
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))
  })

  test('历史回放：本机路径改写成会话端点；原始 messages 保持模型原文', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const raw = chat.messages.value.find(m => m.role === 'assistant')
    // 原文一个字符不动（复制会话导出走的是这份）
    expect(raw?.content).toBe('看这张：\n\n![浅色主题](c:\\ws\\repo\\docs\\a.png)')

    const shown = chat.displayMessages.value.find(m => m.role === 'assistant')
    expect(shown?.content).toBe(
      '看这张：\n\n![浅色主题](/api/agent/sessions/A/image?path=c%3A%5Cws%5Crepo%5Cdocs%5Ca.png)'
    )
    // 没有图片语法的消息原对象复用（快路径，不触发下游无谓重渲染）
    const user = chat.displayMessages.value.find(m => m.role === 'user')
    expect(user).toBe(chat.messages.value.find(m => m.role === 'user'))
  })

  test('实时流式：meta 带来 sessionId 后自动补上改写（停止前也看得到图）', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()

    const promise = chat.sendMessage('看图')
    await flush()
    expect(chatStreams).toHaveLength(1)

    // 新会话还没落盘：没有 sessionId 拼不出端点，原样留着
    chatStreams[0].send({ type: 'content', delta: '![a](c:\\ws\\a.png)' })
    await flush()
    expect(chat.displayMessages.value[chat.displayMessages.value.length - 1]?.content).toBe('![a](c:\\ws\\a.png)')

    // meta 到达 → run 迁到真实 sessionId → computed 依赖变化，改写自动补上
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    await flush()
    expect(chat.displayMessages.value[chat.displayMessages.value.length - 1]?.content)
      .toBe('![a](/api/agent/sessions/A/image?path=c%3A%5Cws%5Ca.png)')
    // 流式累加的那份仍然是原文（attemptMark 断点回退按它的长度切片，不能动）
    expect(chat.messages.value[chat.messages.value.length - 1]?.content).toBe('![a](c:\\ws\\a.png)')

    chatStreams[0].send({ type: 'done', content: '![a](c:\\ws\\a.png)' })
    chatStreams[0].close()
    await promise
  })

  // ── 外部写入的静默重拉（任务完成通知 / 远端 peer / CLI 都不经过本窗口 SSE） ──
  test('外部写入：磁盘版本更新时静默重拉当前会话，版本对齐后不再拉', async () => {
    // 会话 A 的服务端内容做成可变的：模拟后台轮次往磁盘追加消息
    let sessionA = {
      ...sessionMeta('A', '会话 A'),
      version: 1,
      updatedAt: '2026-09-01T00:00:00.000Z',
      messages: [{ role: 'user', content: '第一句' }],
    }
    let detailFetches = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [{ ...sessionMeta('A', '会话 A'), updatedAt: sessionA.updatedAt }] })
      }
      if (url === '/api/agent/sessions/A') {
        detailFetches += 1
        return json({ success: true, session: sessionA })
      }
      return json({ success: true })
    }))

    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    // 版本没变：不拉
    await chat.refreshOpenSessionIfStale()
    expect(detailFetches).toBe(1) // 只有 loadSession 那一次

    // 后台轮次落盘：updatedAt 推进 + 多一条「任务完成」通知
    sessionA = {
      ...sessionA,
      updatedAt: '2026-09-01T00:05:00.000Z',
      messages: [
        { role: 'user', content: '第一句' },
        { role: 'user', content: '【系统通知】你派发的任务已执行结束：执行成功。' },
        { role: 'assistant', content: '任务完成了，结果如下……' },
      ],
    }
    await chat.loadSessions({ silent: true })
    await chat.refreshOpenSessionIfStale()
    expect(detailFetches).toBe(2)
    expect(chat.messages.value.map((m) => m.content)).toEqual([
      '第一句',
      '【系统通知】你派发的任务已执行结束：执行成功。',
      '任务完成了，结果如下……',
    ])

    // 版本已对齐：再来一次目录事件不重复拉（节流之外的第二道闸）
    await chat.refreshOpenSessionIfStale()
    expect(detailFetches).toBe(2)
  })

  test('外部写入：本地正在流式时绝不覆盖缓冲', async () => {
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('别打断我')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'content', delta: '生成中……' })
    await flush()

    await chat.refreshOpenSessionIfStale()
    // 流没结束：缓冲原样保留（不重拉、不覆盖）
    expect(chat.messages.value[chat.messages.value.length - 1]?.content).toBe('生成中……')

    chatStreams[0].send({ type: 'done', content: '生成完了' })
    chatStreams[0].close()
    await sendPromise
  })

  test('失败轮的错误块：外部静默重拉不得把它覆盖掉', async () => {
    // 会话 A 先有一轮成功历史；随后本轮失败，磁盘只留下 user/assistant 正文
    let sessionA = {
      ...sessionMeta('A', '会话 A'),
      version: 1,
      updatedAt: '2026-09-01T00:00:00.000Z',
      messages: [
        { role: 'user', content: '第一次提问' },
        { role: 'assistant', content: '第一次回答' },
      ],
    }
    let detailFetches = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) {
        return json({ success: true, sessions: [{ ...sessionMeta('A', '会话 A'), updatedAt: sessionA.updatedAt }] })
      }
      if (url === '/api/agent/sessions/A') {
        detailFetches += 1
        return json({ success: true, session: sessionA })
      }
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))

    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('这次会报 token 超限')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'error', error: 'API token 超出限制' })
    chatStreams[0].close()
    await sendPromise
    await flush()

    const failed = chat.messages.value[chat.messages.value.length - 1]
    expect(failed?.role).toBe('assistant')
    expect(failed?.status).toBe('error')
    expect(failed?.error).toContain('API token 超出限制')

    // 失败轮落盘（磁盘上没有 error 字段），目录事件触发静默重拉
    sessionA = {
      ...sessionA,
      updatedAt: '2026-09-01T00:10:00.000Z',
      messages: [
        { role: 'user', content: '第一次提问' },
        { role: 'assistant', content: '第一次回答' },
        { role: 'user', content: '这次会报 token 超限' },
      ],
    }
    await chat.loadSessions({ silent: true })
    const before = detailFetches
    await chat.refreshOpenSessionIfStale()
    // 守卫命中：不拉磁盘版本，红色错误块原样保留
    expect(detailFetches).toBe(before)
    const still = chat.messages.value[chat.messages.value.length - 1]
    expect(still?.status).toBe('error')
    expect(still?.error).toContain('API token 超出限制')
  })
})

// 额度用完 / 被限流 / 网关报错时服务端会换下一个候选模型继续本轮（见 agentChat.js）。
// 前端收到 model_switched 只负责告知切到了哪个 —— 不处理的话用户只会看到回答的模型
// 悄悄变了，完全不知道默认模型已经不可用。
describe('useAgentChat 模型自动切换提示', () => {
  let chatStreams: SseStream[]

  beforeEach(() => {
    chatStreams = []
    setActivePinia(createPinia())
    useConfigStore().setCurrentDirectory('C:/proj')
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) return json({ success: true, sessions: [sessionMeta('A', '会话 A')] })
      if (url === '/api/agent/sessions/A') {
        return json({ success: true, session: { ...sessionMeta('A', '会话 A'), version: 1, messages: [] } })
      }
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        chatStreams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))
  })

  test('收到 model_switched 时提示已自动切换到哪个模型', async () => {
    const warn = vi.spyOn(ElMessage, 'warning').mockImplementation(() => ({} as any))
    const chat = useAgentChat()
    await chat.loadSessions()
    await chat.loadSession('A')

    const sendPromise = chat.sendMessage('继续')
    await flush()
    chatStreams[0].send({ type: 'meta', sessionId: 'A', title: '会话 A' })
    chatStreams[0].send({ type: 'model_switched', from: '主模型', to: '备用模型', reason: 'HTTP 429' })
    chatStreams[0].send({ type: 'content', delta: '好' })
    chatStreams[0].send({ type: 'done', content: '好' })
    chatStreams[0].close()
    await sendPromise

    expect(warn).toHaveBeenCalledTimes(1)
    expect(String(warn.mock.calls[0][0])).toContain('主模型')
    expect(String(warn.mock.calls[0][0])).toContain('备用模型')
    // 换模型不影响本轮正文落地
    expect(chat.messages.value[chat.messages.value.length - 1]?.content).toContain('好')
    warn.mockRestore()
  })
})

// ── 引擎选择：跨机器 g ai 不写「默认主 Agent」─────────────────────
// 对端清单是运行期动态的，config.json 的 agentEngine 不收 peer:<id>
// （服务端 normalizeAgentEngineSetting 会回 400「agentEngine 非法」）。
// 选择器选了跨机器引擎时只能改面板里的待用引擎，不能去调 save-ai-settings ——
// 否则弹错 + 回滚，等于跨机器根本选不上。
describe('useAgentChat 引擎选择', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    useConfigStore().setCurrentDirectory('C:/proj')
  })

  test('选跨机器 g ai：只改 pendingEngine，不写默认主 Agent；选回静态引擎照旧落盘', async () => {
    const saved: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/config/save-ai-settings') {
        const body = JSON.parse(String(init?.body || '{}'))
        saved.push(body)
        // 照服务端口径：peer:<id> 一律 400
        if (typeof body.agentEngine === 'string' && body.agentEngine.startsWith('peer:')) {
          return new Response(JSON.stringify({ success: false, error: `agentEngine 非法: ${body.agentEngine}` }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          })
        }
        return json({ success: true, agentEngine: body.agentEngine })
      }
      return json({ success: true })
    }))

    const chat = useAgentChat()
    await chat.pickEngine('peer:node-ee203d22')
    expect(chat.pendingEngine.value).toBe('peer:node-ee203d22')
    expect(saved).toHaveLength(0)

    await chat.pickEngine('claude')
    expect(chat.pendingEngine.value).toBe('claude')
    expect(saved).toHaveLength(1)
    expect(saved[0].agentEngine).toBe('claude')
  })
})

describe('阶段摘要与多轮正文保留', () => {
  const toSession = (messages: unknown[]) =>
    ({ messages } as unknown as Parameters<typeof convertSessionToMessages>[0])

  beforeEach(() => {
    setActivePinia(createPinia())
    const store = useConfigStore()
    store.setCurrentDirectory('C:/proj')
  })

  test('历史回放：report_summary 进 summaries、不进 toolCalls，时间线模式产出 summary 段', () => {
    const session = toSession([
      { role: 'user', content: '跑一个长任务' },
      {
        role: 'assistant',
        content: null,
        tool_calls: [
          { id: 's1', type: 'function', function: { name: 'report_summary', arguments: JSON.stringify({ summary: '第一阶段：已完成代码定位' }) } }
        ]
      },
      { role: 'tool', tool_call_id: 's1', name: 'report_summary', content: '已展示阶段摘要' },
      {
        role: 'assistant',
        content: '中间说明。',
        tool_calls: [
          { id: 't1', type: 'function', function: { name: 'read_file', arguments: '{"path":"a.ts"}' } },
          { id: 's3', type: 'function', function: { name: 'report_summary', arguments: '{"summary":"第二阶段：修改完成"}' } }
        ]
      },
      { role: 'tool', tool_call_id: 't1', name: 'read_file', content: '文件内容' },
      { role: 'tool', tool_call_id: 's3', name: 'report_summary', content: 'ok' },
      { role: 'assistant', content: '最终结论' }
    ])

    const merged = convertSessionToMessages(session)
    expect(merged).toHaveLength(2)
    expect(merged[1].summaries).toEqual([
      { text: '第一阶段：已完成代码定位' },
      { text: '第二阶段：修改完成' }
    ])
    expect(merged[1].toolCalls?.map(t => t.name)).toEqual(['read_file'])

    const tl = convertSessionToMessages(session, { mergeTimeline: false })
    expect(tl[1].timeline?.some(seg => seg.kind === 'summary' && seg.text === '第二阶段：修改完成')).toBe(true)
  })

  test('实时 SSE：summary 事件进入 summaries；done 只覆盖最后一轮正文、不丢工具循环前段内容', async () => {
    const streams: SseStream[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.startsWith('/api/agent/sessions?')) return json({ success: true, sessions: [] })
      if (url === '/api/agent/chat') {
        const s = makeSseStream()
        streams.push(s)
        return new Response(s.stream as unknown as BodyInit, {
          status: 200,
          headers: { 'Content-Type': 'text/event-stream' }
        })
      }
      return json({ success: true })
    }))

    const chat = useAgentChat()
    chat.newSession()
    const sendPromise = chat.sendMessage('做一个多步任务')
    await flush()

    streams[0].send({ type: 'meta', sessionId: 'SUM1', title: '长任务' })
    streams[0].send({ type: 'attempt', attempt: 1 })
    streams[0].send({ type: 'content', delta: '先查一下现状。' })
    streams[0].send({ type: 'summary', summary: '已完成环境检查', at: 1000 })
    streams[0].send({ type: 'tool_call_start', toolCallId: 't1', name: 'read_file', argsPreview: 'a.ts', arguments: '{"path":"a.ts"}' })
    streams[0].send({ type: 'tool_result', toolCallId: 't1', name: 'read_file', result: 'ok' })
    streams[0].send({ type: 'attempt', attempt: 2 })
    streams[0].send({ type: 'content', delta: '最终结论：全部完成。' })
    streams[0].send({ type: 'done', content: '最终结论：全部完成。' })
    streams[0].close()
    await sendPromise

    const msgs = chat.messages.value
    const last = msgs[msgs.length - 1]
    expect(last.role).toBe('assistant')
    expect(last.summaries).toHaveLength(1)
    expect(last.summaries?.[0].text).toBe('已完成环境检查')
    expect(last.toolCalls?.map(t => t.name)).toEqual(['read_file'])
    expect(last.content).toBe('先查一下现状。最终结论：全部完成。')
    expect(last.status).toBe('done')
  })
})
