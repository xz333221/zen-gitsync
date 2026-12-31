// 阶段摘要（report_summary）链路测试：
// 工具定义/执行器校验、Web SSE 独立 summary 事件（不进工具卡片但落 OpenAI 配对历史）、
// 超时提醒附在工具结果里且不额外调模型、本轮已汇报时不重复催促。
//
// 必须在动态 import agentChat.js / config 之前把 USERPROFILE/HOME 指到沙箱。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SANDBOX = mkdtempSync(path.join(os.tmpdir(), 'zen-agent-summary-'))
process.env.USERPROFILE = SANDBOX
process.env.HOME = SANDBOX
delete process.env.HOMEDRIVE
delete process.env.HOMEPATH

const event = data => `data: ${JSON.stringify(data)}\n\n`
const sse = chunks => new Response(new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder()
    chunks.forEach(chunk => controller.enqueue(bytes.encode(chunk)))
    controller.close()
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } })

const model = { model: 'test', name: 'test', baseURL: 'https://example.invalid/v1', apiKey: 'test' }

function toolStream(id, name, argsObj) {
  return sse([
    event({ choices: [{ delta: { tool_calls: [{ index: 0, id, type: 'function', function: { name, arguments: JSON.stringify(argsObj) } }] } }] }),
    event({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
    'data: [DONE]\n\n',
  ])
}

function textStream(text) {
  return sse([
    event({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }),
    'data: [DONE]\n\n',
  ])
}

const newSession = () => ({
  sessionId: 'ag-summary-test',
  cwd: SANDBOX,
  messages: [{ role: 'system', content: 'rules' }],
})

async function runWithResponses(responses, extra = {}) {
  const { runAgentTurn } = await import('./agentChat.js')
  const { streamChatOnce } = await import('../../../../cli/ai/transport.js')
  const events = []
  const bodies = []
  let idx = 0
  const original = globalThis.fetch
  globalThis.fetch = async (_url, init) => {
    bodies.push(JSON.parse(init.body))
    const r = responses[idx++] || textStream('默认收尾回答')
    return typeof r === 'function' ? await r() : r
  }
  try {
    const session = extra.session || newSession()
    const result = await runAgentTurn({
      session,
      model,
      userMessage: '做一个长任务',
      cwd: SANDBOX,
      locale: extra.locale || 'zh-CN',
      signal: new AbortController().signal,
      send: e => events.push(e),
      streamFn: opts => streamChatOnce({ ...opts, maxRetries: 0 }),
      summaryRemindMs: extra.summaryRemindMs,
    })
    return { events, bodies, session, result }
  } finally {
    globalThis.fetch = original
  }
}

test('report_summary 工具定义与执行器：非空校验 + 纯展示确认', async () => {
  const { TOOL_DEFINITIONS, executeTool, GUI_ONLY_TOOL_NAMES } = await import('../../../../cli/ai/tools.js')
  const def = TOOL_DEFINITIONS.find(t => t.function?.name === 'report_summary')
  assert.ok(def, '工具表里要有 report_summary')
  assert.deepEqual(def.function.parameters.required, ['summary'])
  assert.ok(!GUI_ONLY_TOOL_NAMES.includes('report_summary'), '不要混入依赖 GUI 回调的 GUI_ONLY 名单')

  const okText = await executeTool('report_summary', { summary: '  已完成第一步  ' }, { cwd: SANDBOX })
  assert.match(okText, /已展示|已记录/)
  const errText = await executeTool('report_summary', { summary: '   ' }, { cwd: SANDBOX })
  assert.match(errText, /错误/)
})

test('Web 流式：report_summary 发独立 summary 事件、不进工具卡片，且 tool 历史完整配对', async () => {
  const { events, bodies, session, result } = await runWithResponses([
    toolStream('sum-1', 'report_summary', { summary: '已完成模块定位，正在修改核心逻辑' }),
    textStream('全部改完并验证通过了'),
  ])

  const summaries = events.filter(e => e.type === 'summary')
  assert.equal(summaries.length, 1)
  assert.equal(summaries[0].summary, '已完成模块定位，正在修改核心逻辑')
  assert.equal(typeof summaries[0].at, 'number')

  assert.ok(!events.some(e => (e.type === 'tool_call_start' || e.type === 'tool_result') && e.name === 'report_summary'),
    'report_summary 不能渲染成普通工具卡片')
  assert.ok(!bodiesHaveToolCards(events), '不混入其他工具气泡事件')

  // OpenAI 协议配对：assistant.tool_calls 里有它，紧跟的 role:'tool' 也有对应 tool_call_id
  const asstIdx = session.messages.findIndex(m => m.role === 'assistant' && m.tool_calls?.some(t => t.function?.name === 'report_summary'))
  assert.ok(asstIdx >= 0, 'assistant 消息里的 tool_calls 必须保留（模型后续轮次需要）')
  const callId = session.messages[asstIdx].tool_calls[0].id
  const toolMsg = session.messages[asstIdx + 1]
  assert.equal(toolMsg.role, 'tool')
  assert.equal(toolMsg.tool_call_id, callId)

  // 请求里的工具列表带上了 report_summary，且系统提示词工具总数与实际下发一致
  const req = bodies[0]
  assert.ok(req.tools.some(t => t.function?.name === 'report_summary'))
  assert.equal(result.failed, undefined)
  assert.equal(session.messages[session.messages.length - 1].content, '全部改完并验证通过了')
})

function bodiesHaveToolCards(events) {
  return events.some(e => e.type === 'tool_result' && !e.toolCallId)
}

test('超时提醒：超过间隔未汇报时在工具结果附提醒；已汇报或间隔未到则不提醒', async () => {
  const slowListFiles = async () => {
    await new Promise(r => setTimeout(r, 30))
    return toolStream('ls-1', 'list_files', { path: '.' })
  }

  // 1) 超时且本轮没汇报 → 工具结果末尾带上提醒（给模型看，引导它调 report_summary）
  const overdue = await runWithResponses([slowListFiles, textStream('完成')], { summaryRemindMs: 1 })
  const overdueToolMsgs = overdue.session.messages.filter(m => m.role === 'tool' && m.name === 'list_files')
  assert.equal(overdueToolMsgs.length, 1)
  assert.match(overdueToolMsgs[0].content, /\[系统提醒\]/)
  assert.match(overdueToolMsgs[0].content, /report_summary/)

  // 2) 间隔未到期（默认 2 分钟） → 不提醒
  const fresh = await runWithResponses([toolStream('ls-2', 'list_files', { path: '.' }), textStream('完成')])
  const freshToolMsg = fresh.session.messages.find(m => m.role === 'tool' && m.name === 'list_files')
  assert.ok(freshToolMsg && !String(freshToolMsg.content).includes('[系统提醒]'), '未超时不应附提醒')

  // 3) 间隔已超，但模型本轮已经主动调了 report_summary → 不再啰嗦提醒
  const delayedSummary = async () => {
    await new Promise(r => setTimeout(r, 20))
    return toolStream('sum-d', 'report_summary', { summary: '阶段性进展已同步给用户' })
  }
  const reported = await runWithResponses([delayedSummary, textStream('完成')], { summaryRemindMs: 1 })
  const sumToolMsg = reported.session.messages.find(m => m.role === 'tool' && m.name === 'report_summary')
  assert.ok(sumToolMsg, '摘要工具结果应落历史')
  assert.ok(!String(sumToolMsg.content).includes('[系统提醒]'), '本轮已汇报就不应追加超时提醒')
})

