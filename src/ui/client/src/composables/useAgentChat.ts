// useAgentChat — 智能体对话 composable
//
// 职责：
//   1. 会话列表 CRUD（加载 / 删除 / 重命名）
//   2. SSE 流式聊天（thinking / content / tool_call / tool_result / done / error）
//   3. 后端 OpenAI 格式消息 → zen-ai-chat-ui ChatMessage 格式转换
//   4. 取消正在进行的请求
//   5. 生成中排队：发送先入队，本轮正常跑完自动接下一条；被停止 / 报错则暂停等人续
//      （队列按会话各持一份，UI 在库的输入框条带里，见 queuedMessages / flushQueued）

import { computed, getCurrentScope, onScopeDispose, reactive, ref, watch } from 'vue'
import type { ChatMessage, ToolCall, ChatAttachment, SelectedFile, QueuedMessage, MessageTimelineSegment, TokenUsage, SummaryItem } from 'zen-ai-chat-ui'
import { ElMessage, ElMessageBox } from 'element-plus'
import { uid } from 'zen-ai-chat-ui'
import { extractThinkSegments } from 'zen-ai-chat-ui'
// 计划类工具的预览与渲染判定统一走组件库那份解析（浏览器端与服务端各有一份是刻意的边界）
import { parsePlanArgs, planProgress } from 'zen-ai-chat-ui'
import { $t } from '@/lang/static'
import { useConfigStore } from '@/stores/configStore'
import { useAgentActivityStore } from '@/stores/agentActivity'
import { announceAgentQuestion, announceAgentTurn, type AgentTurnKind } from '@/utils/agentTurnNotify'
import {
  isAgentEngineId,
  isPeerEngineId,
  type AgentEngineId,
} from '@/utils/agentEngine'
// 正文内嵌图片：模型写 `![](c:\…\a.png)` 这类本机路径时，浏览器直接裂图 ——
// 改写成会话图片端点 URL 才能真显示（规则与任务对话的 resolveLocalImages 同一份，
// 见 utils/localImageSrc.ts；服务端端点在 agentRoutes.js）。
import { resolveAgentImages } from '@/utils/localImageSrc'
import type { ConversationSearchView } from '@/utils/agentConversations'
import { isConversationSearchInput } from '@/utils/agentConversations'
import { useAppRole } from '@/composables/useAppRole'

// ── 附件口径 ──────────────────────────────────────────────
// 图片走多模态（转 dataURL 随请求发给模型）；**非图片只在服务端落盘，把绝对路径写进
// 请求副本的 system 提示**，模型需要时自己用 read / grep 读（见 server/utils/agentAttachments.js）。
// 所以这里的 accept 不再是 'image/*' —— 图片之外的类型也能选。
export const AGENT_UPLOAD_ACCEPT = [
  'image/*',
  '.pdf', '.txt', '.md', '.json', '.csv', '.log', '.yml', '.yaml', '.xml', '.toml', '.ini',
  '.html', '.css', '.js', '.ts', '.tsx', '.vue', '.py', '.java', '.go', '.rs', '.sql', '.sh'
].join(',')
/** 单个附件上限（与 server/utils/agentAttachments.js 的 MAX_ATTACHMENT_BYTES 对齐） */
export const MAX_AGENT_ATTACHMENT_BYTES = 10 * 1024 * 1024
/** 单轮附件数量与合计上限（服务端另有同口径校验，这里是为了提前给出提示） */
export const MAX_AGENT_ATTACHMENTS = 10
export const MAX_AGENT_ATTACHMENT_TOTAL_BYTES = 20 * 1024 * 1024

// ── 类型 ──────────────────────────────────────────────────
interface SessionMeta {
  sessionId: string
  title: string
  /** 服务端从首条 user 消息解出的干净标题（剥掉跨机器/飞书系统说明头），供列表展示使用；title 仍保留原值 */
  cleanTitle?: string
  source: string
  cwd: string
  /** 会话级文件空间（空串 / 缺省 = 不设定，由 Agent 自行查找） */
  fileSpace?: string
  model: string
  // 跑这个会话的引擎：'gai'（内置，默认）| 'claude' | 'opencode' | 'codex'
  engine?: string
  // 外部引擎的会话级模型（hub 模型名，config.models 里的 model 字段）
  engineModel?: string
  createdAt: string
  updatedAt: string
  messageCount: number
  size: number
  // 本地乐观标记：本轮 SSE 还在跑（服务端尚未落盘）。仅存在于前端内存，
  // 流结束后 loadSessions() 会用服务端数据整体覆盖。
  isGenerating?: boolean
}

export interface PendingAgentQuestion {
  interactionId: string
  question: string
  options: string[]
  allowFreeText: boolean
  /** 多选：勾选后提交；单选点选项即提交 */
  multiple: boolean
}

/**
 * 一轮问答在页面上留下的痕迹**不在宿主这一侧**：
 *
 * 答完之后的留档由组件库从消息流里的 `ask_user` 工具调用还原 —— 它本来就带着
 * 问题（arguments）和用户答了什么（result），库把它渲染成只读的「已回答」块，
 * 跟着对话一起滚。宿主只需要在**等回答**时把 `pendingQuestion` 喂给面板。
 */

/**
 * sendMessage 的第三个参数：这一轮的**请求级**上下文（都不落会话历史）。
 *
 * 队列里存的就是这份快照 —— 排队时界面上选着的引擎 / 打开的文件 / 派发开关，
 * 到真正发出去那一刻可能已经变了，重算一遍等于把用户的意图改掉。
 */
export interface AgentSendOptions {
  /** 文件空间对话：当前打开的文档路径（请求副本的 system 注入） */
  openFilePath?: string
  /**
   * 宿主补充的"当前上下文"说明（请求副本的 system 注入，不落会话历史）。
   * 给那些 openFilePath 说不清的场景用 —— 思维导图页靠它交代导图文件与生成约定
   * （导图多落在项目外，openFilePath 那条注入会按"项目外忽略"直接丢掉）。
   */
  docNote?: string
  /** 引擎覆盖：只在新建会话时生效（已有会话由服务端按落盘引擎接管） */
  engine?: AgentEngineId
  /** 外部引擎的模型（hub 模型名，config.models 的 model 字段）：新建会话时落定 */
  model?: string
  /**
   * 这一轮的所属项目目录（请求体 cwd）：新建会话时服务端用它落定归属，重试也沿用。
   * 排队项在**入队那一刻**快照下来 —— 用户排队后切去别的项目，出队发的这条仍属于原项目。
   */
  cwd?: string
  /** 常用目录对话：那批目录的 Git 状态 */
  dirStatus?: unknown[]
  /** 常用目录对话：界面上那段自动解读 */
  dirSummary?: string
  /** 主 Agent 控制台：这一轮是否允许调用 dispatch_task 派发任务 */
  allowDispatch?: boolean
  /** 派发用的执行器 */
  dispatchExecutor?: string
  /** 派发时是否附上编排台的预设提示词 */
  dispatchUseDefaultPrompt?: boolean
  /**
   * 这一轮使用的文件空间（会话级可选工作目录；'' = 不设定，由 Agent 自行查找）。
   * 传了空串也是有效快照（会把会话的文件空间清掉），所以用 !== undefined 判断是否进入请求体。
   */
  fileSpace?: string
  /**
   * 编排台左栏此刻选中的项目（请求级注入，不进会话历史）。
   *
   * 主 Agent 控制台的会话 cwd 是进程启动目录（hub 上是 `C:\Users\xuze`，非 Git 仓库），
   * 跟左栏点谁无关；用户说「这个项目 / 这儿」时指的却是选中的那一个。
   * 写者只有 WorkbenchBoard，读的是 AgentView 发送时取一次（见 stores/workspaceFocus.ts）。
   */
  workspaceFocus?: { path: string; name?: string }
  /**
   * 内部标记：本次发送要落到哪个会话（默认 = 当前会话）。
   * 队列接棒时必须带上它：用户可能已经切到别的会话，而排队那条是**原会话**的事 ——
   * 不指定的话 sendMessage 会按"当前会话"去找 run，把消息发进别人家的会话。
   */
  targetKey?: string
  /**
   * 内部标记：队列接棒发起的后台轮次。
   * 与用户手发的那一轮有两处不同 —— 落到指定会话（targetKey）、不抢当前视图
   * （用户可能正在看别的会话）。**不进请求体**，服务端看不到它。
   */
  background?: boolean
}

/**
 * 排队中的一条消息：本轮还在跑时用户发的，等这一轮完了再发。
 *
 * 附件存 **File 本体**、请求参数存**发送那一刻的快照**：排队时先转 dataURL /
 * 先落盘的话，用户把这条从队列里删掉就会留下一份孤儿；快照则是为了防止
 * 「排队时选着 A 引擎，轮到它时已经切成 B 引擎」这种悄悄改意图的事。
 */
export interface QueuedAgentMessage {
  id: string
  text: string
  files: SelectedFile[]
  options: AgentSendOptions
}

/**
 * 一次「主模型失败 → 自动切换到备用模型」的记录（服务端 model_switched 事件的形状）。
 * 它只是展示用：不进请求体、不进会话历史。
 */
export interface ModelSwitchNotice {
  /** 失败的主模型展示名 */
  from: string
  /** 实际接手的备用模型展示名 */
  to: string
  /** 失败的主模型 model 字段（config.models[].model） */
  fromModel: string
  /** 实际接手的备用模型 model 字段 */
  toModel: string
  /** 失败原因（截断过的错误文案） */
  reason: string
}

// 后端 session 完整数据
interface AgentSession {
  version: number
  sessionId: string
  title: string
  source: string
  cwd: string
  fileSpace?: string
  model: string
  // 引擎在会话建立时锁死，中途不可换（服务端会拦 ENGINE_LOCKED）
  engine?: string
  // 外部引擎的会话级模型（hub 模型名）
  engineModel?: string
  // 外部 CLI 自己的续聊标识；g ai 用不到
  engineSessionId?: string
  createdAt: string
  updatedAt: string
  messages: AgentMsg[]
  /** 每轮用时（服务端与 CLI 两个写入方共用，见 cli/ai/sessionStore.js 的 recordTurnTiming） */
  turnTimings?: AgentTurnTiming[]
}

/** 服务端记账形状的 token 用量（cli/ai/telemetry.js normalizeUsage 的字段名） */
interface AgentTurnUsage {
  inputTokens?: number | null
  outputTokens?: number | null
  totalTokens?: number | null
  cachedTokens?: number | null
  reasoningTokens?: number | null
}

/**
 * 一轮对话的用时记录。
 *
 * `turnIndex` = 这一轮的 user 消息是会话里的第几条 user 消息（0 基），不是消息数组下标
 * —— 数组还在长，下标会漂。同一序号后写的覆盖先写的（失败轮次会把 user 消息弹掉，
 * 废记录会被复用同一序号的下一轮顶掉）。
 */
interface AgentTurnTiming {
  turnIndex: number
  durationMs: number
  finishedAt?: string
  usage?: AgentTurnUsage
}

/** 服务端 usage → 组件库 TokenUsage（只放有值的字段；没有可用字段返回 undefined） */
function toTokenUsage(raw: unknown): TokenUsage | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const u = raw as AgentTurnUsage
  const out: TokenUsage = {}
  const put = (key: keyof TokenUsage, v: unknown) => {
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v
  }
  put('prompt', u.inputTokens)
  put('completion', u.outputTokens)
  put('total', u.totalTokens)
  put('cached', u.cachedTokens)
  put('reasoning', u.reasoningTokens)
  return Object.keys(out).length > 0 ? out : undefined
}

// OpenAI 兼容的消息格式
interface AgentMsg {
  role: 'system' | 'user' | 'assistant' | 'tool'
  content: string | null | Array<{ type: string; text?: string; image_url?: { url: string } }>
  // 思考过程。服务端 withReasoning 落盘（cli/ai/agentChat.js）；历史回放要读回来
  reasoning_content?: string | null
  tool_calls?: Array<{
    id: string
    type: string
    function: { name: string; arguments: string }
  }>
  tool_call_id?: string
  name?: string
}

// ── 常量 ──────────────────────────────────────────────────
const MAX_LOG_DISPLAY = 64 * 1024

/** 阶段摘要工具名（对应后端 tools.js 的 REPORT_SUMMARY_TOOL_NAME；浏览器端单独留一份常量） */
export const SUMMARY_TOOL_NAME = 'report_summary'

/** 从 report_summary 的 arguments JSON 里提取摘要条目；空摘要 / 坏 JSON 返回 null */
export function parseSummaryFromToolArgs(rawArgs: string): SummaryItem | null {
  try {
    const args = JSON.parse(rawArgs || '{}')
    const text = String(args?.summary ?? '').trim()
    return text ? { text } : null
  } catch {
    return null
  }
}

// 新会话在服务端 meta 事件返回真实 sessionId 之前使用的本地临时 key 前缀
const LOCAL_KEY_PREFIX = 'local-'

// 每个 useAgentChat 实例一个序号：起流登记令牌里必须能区分是**哪个实例**起的
// —— 四个入口各持一份独立的 runs，同一个 sessionId 完全可能同时在两处跑。
let instanceSeed = 0

// ── 后端消息 → ChatMessage 转换 ──────────────────────────
// 把 OpenAI 格式的消息数组转换为 zen-ai-chat-ui 的 ChatMessage[]
// system 消息被跳过（不展示给用户）
// 一次 AI 回合（工具循环会产生多条 assistant + tool 记录）→ 合并为一条
// assistant 消息：各轮正文拼接，tool_calls 汇总为 ToolCall[]，tool 结果
// 附加到对应 toolCall 的 result
export interface ConvertSessionOptions {
  /**
   * 是否把一轮里的思考 / 工具 / 正文合并展示（默认 true，与历史行为一致）。
   * 传 false 时额外产出 `timeline`，由 MessageBubble 按发生顺序分段渲染。
   */
  mergeTimeline?: boolean
}

/** 往 timeline 里追加一段文本：同类型相邻就拼接，避免切得稀碎 */
function pushTimelineText(
  timeline: MessageTimelineSegment[],
  kind: 'reasoning' | 'content',
  text: string
) {
  if (!text) return
  const last = timeline[timeline.length - 1]
  if (last && last.kind !== 'tools' && last.kind === kind) {
    last.text += text
    return
  }
  timeline.push({ kind, text })
}

/** 工具调用段：相邻的工具调用归为一段（与实时流式的事件顺序一致） */
function pushTimelineTools(timeline: MessageTimelineSegment[], toolCalls: ToolCall[]) {
  if (toolCalls.length === 0) return
  const last = timeline[timeline.length - 1]
  if (last && last.kind === 'tools') {
    last.toolCalls.push(...toolCalls)
    return
  }
  timeline.push({ kind: 'tools', toolCalls: [...toolCalls] })
}

export function convertSessionToMessages(
  session: AgentSession | null,
  options: ConvertSessionOptions = {}
): ChatMessage[] {
  const mergeTimeline = options.mergeTimeline !== false
  if (!session || !Array.isArray(session.messages)) return []
  const result: ChatMessage[] = []
  const msgCount = session.messages.length

  // 每轮用时按"第几条 user 消息"对齐（见 AgentTurnTiming）。同一序号后写的覆盖先写的
  // —— 与服务端 recordTurnTiming 的覆盖规则一致，别一边覆盖一边取第一条。
  const turnTimings = new Map<number, AgentTurnTiming>()
  for (const t of session.turnTimings || []) {
    if (typeof t?.turnIndex !== 'number' || !Number.isFinite(t?.durationMs)) continue
    turnTimings.set(t.turnIndex, t)
  }
  // 已经走过的 user 消息条数 - 1 = 当前这一轮的序号
  let turnIndex = -1

  for (let i = 0; i < msgCount; i++) {
    const m = session.messages[i]

    if (m.role === 'system') continue

    if (m.role === 'user') {
      // 序号在"是否渲染这条气泡"之前就递增：服务端数的是会话里的 user 消息条数，
      // 而**内容为空、不渲染气泡的那条同样占一轮** —— 漏算它后面全错位。
      turnIndex += 1
      let text = ''
      let attachments: ChatAttachment[] | undefined
      if (typeof m.content === 'string') {
        text = m.content
      } else if (Array.isArray(m.content)) {
        text = m.content.filter(p => p?.type === 'text').map(p => p.text || '').join(' ')
        // 多模态消息里的 image_url 部件还原为附件，历史里也能看到当时发的图
        const imageAtts = m.content
          .filter(p => p?.type === 'image_url' && typeof p.image_url?.url === 'string')
          .map((p, idx) => ({
            id: `att-${i}-${idx}`,
            name: 'image',
            size: 0,
            type: mimeFromDataUrl(p.image_url?.url || '') || 'image/*',
            preview: p.image_url?.url
          }))
        if (imageAtts.length > 0) attachments = imageAtts
      }
      if (text || attachments) {
        result.push({
          id: `msg-${i}`,
          role: 'user',
          content: text,
          attachments,
          status: 'done',
          createdAt: Date.now()
        })
      }
    } else if (m.role === 'assistant') {
      // 工具循环的每一轮都会落成一条独立 assistant 记录（紧随其后是该轮的
      // role:'tool' 结果）。展示时合并到同一条 ChatMessage，才能和实时流式
      // 一致 —— 流式时所有轮次都累加在同一个占位消息上；历史若不合并，
      // 每个工具调用会渲染成独立气泡。
      // 合并范围：从当前 assistant 直到下一个 user/system 消息之前的连续记录。
      const id = `msg-${i}`
      let content = ''
      // 历史里每条 assistant 记录都带 reasoning_content（服务端 withReasoning 落盘）。
      // 以前这里只合并 content / toolCalls，重开旧会话时思考块会整个消失。
      let reasoning = ''
      const timeline: MessageTimelineSegment[] = []
      const toolCalls: ToolCall[] = []
      const summaries: SummaryItem[] = []

      let j = i
      while (j < msgCount) {
        const cur = session.messages[j]
        if (cur.role !== 'assistant' && cur.role !== 'tool') break

        if (cur.role === 'assistant') {
          if (typeof cur.content === 'string') content += cur.content
          const recReasoning = typeof cur.reasoning_content === 'string' ? cur.reasoning_content : ''
          if (recReasoning) {
            reasoning = reasoning ? `${reasoning}\n\n${recReasoning}` : recReasoning
            if (!mergeTimeline) pushTimelineText(timeline, 'reasoning', recReasoning)
          }
          if (!mergeTimeline && typeof cur.content === 'string') {
            pushTimelineText(timeline, 'content', cur.content)
          }
          if (cur.tool_calls && cur.tool_calls.length > 0) {
            const recTools: ToolCall[] = []
            for (const tc of cur.tool_calls) {
              const toolName = tc.function?.name || ''
              const rawArgs = tc.function?.arguments || ''
              // 阶段摘要走独立「阶段摘要」区，不进工具卡片（实时 SSE 也没为它发 tool_call_start）
              if (toolName === SUMMARY_TOOL_NAME) {
                const item = parseSummaryFromToolArgs(rawArgs)
                if (item) {
                  summaries.push(item)
                  if (!mergeTimeline) timeline.push({ kind: 'summary', text: item.text })
                }
                continue
              }
              const call: ToolCall = {
                id: tc.id || toolName || uid(),
                name: toolName,
                arguments: rawArgs,
                argsPreview: summarizeToolArgs(toolName, rawArgs),
                status: 'done',
                result: ''
              }
              toolCalls.push(call)
              recTools.push(call)
            }
            if (!mergeTimeline) pushTimelineTools(timeline, recTools)
          }
        } else {
          // 工具结果挂到对应 toolCall 的 result 上
          const toolCallId = cur.tool_call_id || cur.name || ''
          const tc = toolCalls.find(t => t.id === toolCallId)
          if (tc) {
            // read_image 的 tool 消息是多模态数组(文本 + image_url)。历史里只还原
            // 文本部分 —— 图片本体已经在会话记录里,但对话流的气泡不适合再塞一张
            // base64 大图,而且用户当时是看着模型回答的,不需要回看原图。
            let toolResult: string
            if (typeof cur.content === 'string') toolResult = cur.content
            else if (Array.isArray(cur.content)) {
              toolResult = cur.content
                .filter(p => p?.type === 'text')
                .map(p => p.text || '')
                .join('\n') || '(non-text result)'
            } else toolResult = '(non-text result)'
            if (toolResult.length > MAX_LOG_DISPLAY) {
              toolResult = `…（前文已截断）\n${toolResult.slice(-MAX_LOG_DISPLAY)}`
            }
            tc.result = toolResult
          }
        }
        j++
      }
      // 已合并的记录一并跳过，外层 i++ 后指向下一条未消费消息
      i = j - 1

      // 截断过长内容
      if (content.length > MAX_LOG_DISPLAY) {
        content = `…（前文已截断）\n${content.slice(-MAX_LOG_DISPLAY)}`
      }

      const hasContent = !!content
      const hasReasoning = !!reasoning
      const hasToolCalls = toolCalls.length > 0
      const hasSummaries = summaries.length > 0
      if (hasContent || hasToolCalls || hasReasoning || hasSummaries) {
        // 这一轮的用时（工具循环的多条记录合并成一条气泡，仍然是**同一轮**，
        // 与实时流式期间那个占位消息的口径一致）。
        // 时间戳一并补上：历史消息原先写的是 Date.now()（"翻译时刻"而不是"发送时刻"），
        // 有真值就用真值 —— 库优先取 meta.durationMs，其余两个只影响将来可能的展示。
        const timing = turnTimings.get(turnIndex)
        const finishedAt = timing?.finishedAt ? Date.parse(timing.finishedAt) : NaN
        const historyUsage = timing ? toTokenUsage(timing.usage) : undefined
        result.push({
          id,
          role: 'assistant',
          content,
          reasoning: hasReasoning ? reasoning : undefined,
          reasoningStatus: hasReasoning ? 'done' : undefined,
          toolCalls: hasToolCalls ? toolCalls : undefined,
          summaries: hasSummaries ? summaries : undefined,
          timeline: !mergeTimeline && timeline.length > 0 ? timeline : undefined,
          status: 'done',
          createdAt: Number.isFinite(finishedAt) && timing
            ? finishedAt - timing.durationMs
            : Date.now(),
          finishedAt: Number.isFinite(finishedAt) ? finishedAt : undefined,
          meta: timing
            ? { durationMs: timing.durationMs, ...(historyUsage ? { usage: historyUsage } : {}) }
            : undefined
        })
      }
    }
  }

  return result
}

// 工具参数简短摘要
function summarizeToolArgs(name: string, argsStr: string): string {
  try {
    const args = JSON.parse(argsStr)
    switch (name) {
      case 'run_command': return (args.run_in_background ? '[后台] ' : '') + String(args.command || '').slice(0, 200)
      case 'background_task': {
        const action = String(args.action || 'read')
        if (action === 'list') return '列出后台任务'
        if (action === 'kill') return `停止 ${args.id || '?'}`
        const wait = Number(args.wait_seconds) || 0
        return `${args.id || '?'}${wait ? ` · 等 ${wait}s` : ''}`
      }
      case 'read_file':
      case 'write_file':
      case 'edit_file': return String(args.path || '')
      case 'list_files': return String(args.path || '.')
      case 'search_text': return String(args.pattern || '')
      case 'update_plan': {
        // 计划类:预览用「完成数/总数」而不是 JSON —— 摘要行的定位就是"扫一眼"
        const steps = parsePlanArgs(argsStr, 'update_plan')
        if (!steps) return ''
        const { total, done } = planProgress(steps)
        const why = String(args.explanation || '').replace(/\s+/g, ' ').trim()
        return [`${done}/${total}`, why].filter(Boolean).join(' — ').slice(0, 200)
      }
      default: return JSON.stringify(args).slice(0, 200)
    }
  } catch {
    return argsStr.slice(0, 200)
  }
}

// File → base64 dataURL（图片随聊天请求发给后端）
function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onload = () => resolve(String(reader.result || ''))
    reader.onerror = () => reject(reader.error || new Error('FileReader failed'))
    reader.readAsDataURL(file)
  })
}

// 从 dataURL 解析 MIME（data:image/png;base64,... → image/png）
function mimeFromDataUrl(u: string): string {
  const m = /^data:([^;,]+)/.exec(u)
  return m ? m[1] : ''
}

// ── 单个会话的运行时状态 ─────────────────────────────────
// 每个会话各持一份：后台流写自己的 run，切换会话只改 currentSessionId 指向，
// 不再打断正在跑的流，也不会把增量写进别的会话。

/**
 * 上下文占用（服务端 measureContextUsage 的形状，见 cli/ai/context.js）。
 *
 * `estTokens` 是**估算** —— 请求发出去之前算的（provider 的真实 usage 还没回来）。
 * `actualInputTokens` 是 provider 报回来的真实输入 token，响应到达后才有。
 * UI 优先用真的，没有才退回估算。
 *
 * 为什么要有 `droppedMessages` / `transcriptMessages`：这两个数一起才说得清
 * "为什么会失忆"——磁盘上存着 1766 条，这次请求只带了 39 条，剩下的不是丢了，
 * 是按预算被摘成了梗概。少了它们，进度条满格 100% 反而会让人以为全带上了。
 */
export interface AgentContextUsage {
  /** 请求副本的字符数（附带信息，闸门与显示主口径都是 token） */
  chars: number
  /** 请求副本的 token 估算 —— 主口径 */
  tokens: number
  messages: number
  images: number
  estTokens: number
  maxTokens: number
  maxChars: number
  maxMessages: number
  /** token 占用比0~1（UI 画环用） */
  tokenRatio: number
  messageRatio: number
  transcriptMessages: number
  transcriptChars: number
  droppedMessages: number
  actualInputTokens?: number | null
}

interface SessionRun {
  key: string
  sessionId: string | null
  title: string
  messages: ChatMessage[]
  isStreaming: boolean
  abortController: AbortController | null
  nonce: number
  pendingQuestion: PendingAgentQuestion | null
  answeringQuestion: boolean
  /** 本会话最近一次请求的上下文占用；还没发过消息时为 null */
  contextUsage: AgentContextUsage | null
  /** 排队中的消息：生成中发出的先落在这儿，等本轮结束依次发 */
  queue: QueuedAgentMessage[]
  /**
   * 队列暂停：用户按了「停止」或本轮报错 → 内容原样留着但**不自动发**，
   * 条带上出现「立即发送」等用户拍板（只由它解除）。
   */
  queuePaused: boolean
  /**
   * 本轮流里**最后一次收到任何 SSE 事件**的时刻（ms）。
   *
   * 静默计时唯一的数据源（阈值与显示样式见 ChatSilenceBadge）。不能用 startedAt：
   * 那一轮可能已经跑了 8 分钟、每秒都在吐字，不能因此被当成"静默 8 分钟"。
   * `null` = 还没开跑（或老一轮留下的空值）→ 界面不显示静默。
   * 服务端的 `: keep-alive` 注释行不算：它只证明连接活着，不证明模型还在产出。
   */
  lastEventAt: number | null
  /**
   * 本会话最近一次发送的请求级参数（引擎 / 打开的文档 / 派发开关…）。
   * 重试上一轮时原样复用 —— 用户在报错到点重试之间可能改过界面上的选择，
   * 重算一遍等于把那一轮发出去时的东西换掉（与队列存快照同理）。
   */
  lastSendOptions?: AgentSendOptions
  /**
   * 本地缓冲与服务端磁盘**对齐到的版本**（会话文件的 updatedAt，服务端时钟）。
   *
   * 外部写入检测（任务完成通知触发的后台轮次、远端 peer、CLI）全靠它：列表刷新时
   * 拿 meta.updatedAt 与这里比，更新了才重拉会话正文。两个值同源（都是服务端写的
   * ISO 串），可以安全比较；`undefined` = 从没对过账（老状态 / 刚被外部创建）。
   */
  loadedUpdatedAt?: string
}

// ── composable ───────────────────────────────────────────
export function useAgentChat() {
  const configStore = useConfigStore()
  // hub 角色没有「当前项目」：会话列表 / 检索按全量（不带 cwd 过滤），
  // 项目窗口仍按当前项目隔离（见 loadSessions / runSessionSearch）。
  const { role: appRole } = useAppRole()
  const isHubRole = () => appRole.value === 'hub'
  /** 列表 / 检索的归属范围键（hub = 全部会话）：与请求参数的取法一一对应 */
  const HUB_SCOPE_KEY = '__all_sessions__'
  const sessionScopeKey = () => (isHubRole() ? HUB_SCOPE_KEY : (configStore.currentDirectory || ''))
  // 全局活动计数（左侧机器人图标徽标读它）：本实例起的流在起流/收流时登记/销号
  const agentActivity = useAgentActivityStore()
  const instanceId = ++instanceSeed

  // 会话列表
  const sessions = ref<SessionMeta[]>([])
  const sessionsLoading = ref(false)

  // 侧栏全文检索。正文在服务端（GET /api/agent/sessions/search），前端只拿
  // "哪条命中 + 命中几次 + 一小段摘要"—— 会话文件合计上百 MB，正文不可能下发。
  // null = 没在检索；hits 为 null = 请求在路上（列表清空 + loading，见 ConversationSearchView）。
  const sessionSearch = ref<ConversationSearchView | null>(null)
  const sessionSearchLoading = computed(() => !!sessionSearch.value && !sessionSearch.value.hits)
  let sessionSearchTimer: ReturnType<typeof setTimeout> | null = null
  let sessionSearchNonce = 0
  /** 发起检索时的项目路径：切项目后旧命中不再适用，得重检 */
  let sessionSearchCwd = ''
  /** 输入停顿多久才发请求：敲字期间不发，但别太长（切到「检索中」的空白也已经看得见） */
  const SESSION_SEARCH_DEBOUNCE_MS = 220

  // ── 引擎选择 ──────────────────────────────────────────────
  // `pendingEngine` 是"下一次新建会话用哪个引擎" —— 唯一真相源是设置里的
  // 「默认主 Agent」（configStore.agentEngine ↔ config.json 的 agentEngine）。
  // 设置页下拉与面板顶部选择器改的是同一份，不再有 localStorage 覆盖层。
  // 已有会话**不用它** —— 引擎在会话建立时锁死，服务端也会拦中途切换（ENGINE_LOCKED）。
  const pendingEngine = ref<AgentEngineId>(isAgentEngineId(configStore.agentEngine) ? configStore.agentEngine : 'gai')
  async function pickEngine(id: AgentEngineId) {
    if (!isAgentEngineId(id)) return
    if (pendingEngine.value === id) return
    const prev = pendingEngine.value
    // 先乐观更新，保存失败（断网 / 老后端）再回滚，避免下拉看起来"点了没变"
    pendingEngine.value = id
    // 跨机器 g ai（peer:<对端 id>）**不能**写进 config.json 的「默认主 Agent」：
    // 对端清单是运行期动态的，服务端的 normalizeAgentEngineSetting 不接收它
    // （save-ai-settings 会回 400 agentEngine 非法，之前选跨机器就弹这条错）。
    // 它只是"这个面板下一次新建会话用谁"的临时选择 —— 留在内存里，选回静态引擎时才落盘。
    if (isPeerEngineId(id)) return
    const save = configStore.saveAiSettings
    if (typeof save !== 'function') return
    try {
      const ok = await save.call(configStore, { agentEngine: id })
      if (ok === false) pendingEngine.value = prev
    } catch {
      pendingEngine.value = prev
    }
  }
  // 配置加载完 / 在设置里改了默认主 Agent → 面板里"新建会话使用的引擎"立刻跟着走
  watch(() => configStore.agentEngine, (engine) => {
    if (!isAgentEngineId(engine)) return
    if (pendingEngine.value !== engine) pendingEngine.value = engine
  })

  // 打开过的会话的运行时状态，按 key（真实 sessionId / 未落盘时的本地临时 key）索引
  const runs = reactive(new Map<string, SessionRun>())

  // 当前激活的会话 key
  const currentSessionId = ref<string | null>(null)
  // 详情加载中标记按会话记（键 = sessionId）：A 的详情慢、B 已加载完时，互不影响；
  // B 加载很慢时点回正在生成的 A，A 不在加载中 → 立即露出对话与输入框（复审 A3）。
  const sessionLoadingById = reactive<Record<string, boolean>>({})
  const sessionLoading = computed(() =>
    currentSessionId.value ? Boolean(sessionLoadingById[currentSessionId.value]) : false
  )
  /** 同一 sessionId 多次 loadSession 时的请求序号，丢弃旧请求晚到的响应 */
  const sessionDetailLoadSeq = new Map<string, number>()

  // 会话列表请求计数（防止乱序响应覆盖）；各会话 SSE 用 run.nonce 各自独立
  let sessionsRequestNonce = 0
  let localKeySeed = 0

  // 刚被"停止"、服务端 writeSession 可能还没写完盘的会话：列表刷新时先保留它的条目，
  // 等某次刷新在服务端列表里看到它再交回给服务端数据（见 mergeGeneratingSessions）
  const pendingPersistIds = new Set<string>()

  // 用户显式打开过、但服务端列表**不会**返回的会话。两种来路：
  //   · 定时任务面板的「查看会话」按 id 直接打开，而这条会话的 cwd 属于别的项目
  //     （列表接口按项目过滤，服务端永远不返回它）；
  //   · 列表还是打开页面时那份，这条会话是之后才落盘的（调度器在后台跑的）。
  // 两种情况下左栏都没有它，用户看到的是"对话打开了、左边没有这一条、也没有高亮"，
  // 还会连带两处误判：isEngineLocked 认不出它已落盘、切项目时的清理判断把它当成陌生会话。
  // 键 = sessionId；值记着**在哪个项目下打开的** —— 离开那个项目就不再补（与左栏按项目
  // 隔离同一口径，切项目时的旧行为不变）。
  const pinnedSessions = new Map<string, { meta: SessionMeta; cwd: string }>()

  // ── 运行时状态存取 ─────────────────────────────────────
  function createRun(key: string): SessionRun {
    return {
      key,
      sessionId: key.startsWith(LOCAL_KEY_PREFIX) ? null : key,
      title: '',
      messages: [],
      isStreaming: false,
      abortController: null,
      nonce: 0,
      pendingQuestion: null,
      answeringQuestion: false,
      contextUsage: null,
      queue: [],
      queuePaused: false,
      lastEventAt: null
    }
  }

  function ensureRun(key: string): SessionRun {
    let run = runs.get(key)
    if (!run) {
      runs.set(key, createRun(key))
      // 必须从 map 取回(响应式代理),否则新建的这一条拿到的还是原始对象，
      // 之后 push 消息/改 isStreaming 都不会触发视图更新
      run = runs.get(key)!
    }
    return run
  }

  // 当前激活会话的派生视图
  const activeRun = computed<SessionRun | null>(() =>
    currentSessionId.value ? runs.get(currentSessionId.value) ?? null : null
  )

  // ── 文件空间（当前会话可选的工作区目录）──
  // 新会话 / 尚未拿到真实 sessionId 时先记在这份草稿里，随首次发送带给服务端；
  // 已有会话直接读列表里的 session.fileSpace（PUT 成功后本地已经是新值）。
  const draftFileSpace = ref('')
  const currentFileSpace = computed<string>(() => {
    const id = currentSessionId.value
    if (!id || id.startsWith(LOCAL_KEY_PREFIX)) return draftFileSpace.value
    const meta = sessions.value.find(s => s.sessionId === id)
    return meta?.fileSpace || ''
  })

  /**
   * 切换当前会话的文件空间。
   *   · 新会话（还没落盘）：只记草稿，首次发消息时随 chat 请求带给服务端；
   *   · 已有会话：先乐观更新列表项，再 PUT 会话（只改 fileSpace，不动标题）；
   *     失败回滚并提示。
   * 会话正在生成中也允许改：排队里的消息各自带着发送那一刻的快照（见 AgentSendOptions）。
   */
  async function setCurrentFileSpace(value: string): Promise<void> {
    const next = String(value || '').trim()
    const id = currentSessionId.value
    if (!id || id.startsWith(LOCAL_KEY_PREFIX)) {
      draftFileSpace.value = next
      return
    }
    const meta = sessions.value.find(s => s.sessionId === id)
    const prev = meta?.fileSpace || ''
    if (prev === next) return
    if (meta) meta.fileSpace = next
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(id)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileSpace: next })
      }).then(r => r.json())
      if (!res?.success) {
        if (meta) meta.fileSpace = prev
        ElMessage.error(res?.error || $t('@AGENT:设置文件空间失败'))
        return
      }
      if (meta && typeof res.session?.fileSpace === 'string') meta.fileSpace = res.session.fileSpace
    } catch (err: any) {
      if (meta) meta.fileSpace = prev
      ElMessage.error($t('@AGENT:设置文件空间失败') + ': ' + (err?.message || err))
    }
  }
  const messages = computed<ChatMessage[]>(() => activeRun.value?.messages ?? [])
  /**
   * 每条消息的图片路径改写结果缓存。
   *
   * displayMessages 在流式期间每来一个 token 都会重算一次；没有缓存时要把**整段会话**
   * 的正文重新 `includes('![')` 一遍（长会话 = 每次吐字扫几 MB）。这里按消息对象缓存
   * 「输入正文 → 改写结果」，未变的消息只做一次字符串引用比较，成本与总字数无关。
   * （流式只改最后一条，其余消息永远命中缓存。）
   */
  const displayCache = new WeakMap<ChatMessage, { sessionId: string; source: string; out: ChatMessage }>()

  /**
   * 喂给 ChatContainer 的**展示用**消息列表：正文里嵌的本机图片路径改写成
   * `/api/agent/sessions/:id/image?path=…`（服务端按会话 cwd 读盘，见 agentRoutes.js）。
   *
   * 为什么单开一份而不改 `messages` 本体：
   *   · `messages` 是会话的原始内容，「复制会话」导出（CopySessionButton →
   *     agentSessionExport）要的正是模型写的原文 —— 端点 URL 离开本应用就是死链，
   *     还把原路径搞丢了；
   *   · 历史回放（loadSession → convertSessionToMessages）与实时流式（content 增量）
   *     走的是同一个 computed，两边自动都覆盖，不用在流式处理器里再插一刀 ——
   *     那里还挂着 attemptMark 断点回退（按 content 长度切片），不能动。
   *
   * 没有 sessionId（新会话还没落盘）时原样返回：那之后端点为空的图只会是 404，
   * 等 meta 事件带来真实 id，computed 依赖变化自然补上。
   */
  const displayMessages = computed<ChatMessage[]>(() => {
    const list = messages.value
    const sessionId = activeRun.value?.sessionId ?? null
    if (!sessionId) return list
    let changed = false
    const out = list.map((m) => {
      const cached = displayCache.get(m)
      if (cached && cached.sessionId === sessionId && cached.source === m.content) {
        if (cached.out !== m) changed = true
        return cached.out
      }
      // 快路径：绝大多数消息没有图片语法，原对象复用（不触发下游重渲染）
      const content =
        m.content && m.content.includes('![') ? resolveAgentImages(m.content, sessionId) : m.content
      const rendered = content === m.content ? m : { ...m, content }
      displayCache.set(m, { sessionId, source: m.content, out: rendered })
      if (rendered !== m) changed = true
      return rendered
    })
    return changed ? out : list
  })
  const isStreaming = computed(() => activeRun.value?.isStreaming ?? false)

  /**
   * 当前会话这一轮已经静默多久（毫秒）；不在跑 / 还没收到过事件 → null。
   *
   * 为什么单独养一个每秒跳的 `silenceNow`，而不是直接在模板里 Date.now()：
   * computed 只认响应式依赖，没有一个会变的数它就不重算，"静默 12 秒"会一直停在
   * 首帧那个值上。定时器只在有流的时候跑（流结束立刻清掉），不会常驻空转。
   *
   * 口径与看板「静默 x 分」一致：都是"距最后一次产出多久"，**不含**连接心跳
   * （服务端的 keep-alive 是注释行，解析循环只认 `data:` 事件）。
   * 该不该显示、什么颜色由 ChatSilenceBadge 决定（阈值是展示策略，不放在这里）。
   */
  const silenceNow = ref(Date.now())
  let silenceTimer: ReturnType<typeof setInterval> | null = null
  const silentMs = computed<number | null>(() => {
    const run = activeRun.value
    if (!run || !run.isStreaming || !run.lastEventAt) return null
    return Math.max(0, silenceNow.value - run.lastEventAt)
  })
  watch(isStreaming, (streaming) => {
    if (streaming) {
      silenceNow.value = Date.now()
      if (!silenceTimer) {
        silenceTimer = setInterval(() => { silenceNow.value = Date.now() }, 1000)
      }
    } else if (silenceTimer) {
      clearInterval(silenceTimer)
      silenceTimer = null
    }
  }, { immediate: true })
  // 组件卸载时要收掉：composable 在 setup 里调用，作用域销毁后这个 interval 没人管
  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (silenceTimer) {
        clearInterval(silenceTimer)
        silenceTimer = null
      }
    })
  }

  // 上下文占用：随会话走（切换会话时进度条跟着切，不留在上一个会话的数字上）
  const contextUsage = computed<AgentContextUsage | null>(() => activeRun.value?.contextUsage ?? null)

  /**
   * 喂给组件库 `ChatInput.contextUsage` 的形状。
   *
   * 库刻意**不替你算占用率**（见 zen-ai-chat-ui 的 `ContextUsage` 类型注释）——
   * 怎么算取决于业务口径，写死在库里等于逼每个宿主绕开它。所以这一步是
   * 「把自家字段翻译成库的通用形状」，一个字段对一个字段，没有计算。
   *
   * `ratio` 取字符与条数占用的**较大者**：两条是独立闸门，任一撞满都���开始裁剪。
   * 只看字符会漏掉「字符还很空但条数已满」——那正是旧默认值 80k/40 条的形态。
   *
   * 显示用字符（`unit: ''`）而不是 token：预算是按字符定义的，
   * token 只是估算。真实 token 在 hover 的 `detail` 里，不占主视觉。
   */
  const inputContextUsage = computed(() => {
    const u = contextUsage.value
    if (!u) return null
    return {
      ratio: Math.min(Math.max(u.tokenRatio, u.messageRatio), 1),
      current: u.tokens,
      total: u.maxTokens,
      unit: 'K',
      suffix: '上下文已使用',
      detail: [
        `${u.messages} / ${u.maxMessages} 条消息`,
        typeof u.actualInputTokens === 'number' && u.actualInputTokens > 0
          ? `实测 ${u.actualInputTokens.toLocaleString()} token`
          : `估算 ${Math.round(u.estTokens).toLocaleString()} token`,
        u.droppedMessages > 0
          ? `会话共 ${u.transcriptMessages} 条，本次只带入 ${u.messages} 条（其余已摘成梗概）`
          : '',
      ].filter(Boolean).join('\n'),
    }
  })

  // 当前会话用的引擎。已有会话取它自己落盘的那个；没有会话（或还没落盘的新会话）
  // 取用户选的默认值 —— 这样"新建会话用 g ai，切到 claude 后再新建就是 claude"。
  const currentEngine = computed<AgentEngineId>(() => {
    const meta = sessions.value.find(s => s.sessionId === currentSessionId.value)
    return isAgentEngineId(meta?.engine) ? meta!.engine as AgentEngineId : pendingEngine.value
  })

  /**
   * 本会话最近一次「主模型调用失败 → 自动切换到备用模型」的记录（null = 本会话没切过）。
   * 服务端在 model_switched 事件里给了 from/to/fromModel/toModel/reason。
   * 界面拿它出两处可见提示：对话区一条常驻提示条 + 底部模型片 / footer 显示实际在用的模型
   * （2026-12-30 用户报：只在右下角弹一下就消失的 ElMessage 根本看不出模型被换了）。
   */
  const DRAFT_NOTICE_KEY = '__draft__'
  const modelSwitchNoticeByKey = reactive<Record<string, ModelSwitchNotice | null>>({})
  const engineModelByKey = reactive<Record<string, string>>({})
  const currentNoticeKey = computed(() => currentSessionId.value || DRAFT_NOTICE_KEY)
  // 对外仍是「可读写 ref 形状」的 computed（AgentView 里 `modelSwitchNotice = null` 关闭提示照旧可用），
  // 但读写都落在**当前会话**那一格：后台 A 的自动换模型只写 A 的格子，前台 B 的提示条纹丝不动（复审 A3）。
  const modelSwitchNotice = computed<ModelSwitchNotice | null>({
    get: () => modelSwitchNoticeByKey[currentNoticeKey.value] ?? null,
    set: (v) => { modelSwitchNoticeByKey[currentNoticeKey.value] = v }
  })

  /** 当前会话落盘的外部引擎模型（hub 模型名）；新会话 / g ai 会话为空串（按当前会话派生，切走不残留） */
  const currentEngineModel = computed<string>(() => {
    const id = currentSessionId.value
    if (!id) return ''
    const meta = sessions.value.find(s => s.sessionId === id)
    return meta?.engineModel || engineModelByKey[id] || ''
  })

  /**
   * 引擎是否已被锁死（不能在当前会话里改）。
   *
   * 判据：这条会话**已经落盘过**（左栏列表里存在）。落盘意味着它至少跑过一轮，
   * 而三家的续聊标识互不通用、历史消息格式也不同，中途换引擎只会把上下文搅乱。
   * 此时选择器置灰，要换就新建会话 —— 服务端也做同样的拦截。
   */
  const isEngineLocked = computed(() =>
    sessions.value.some(s => s.sessionId === currentSessionId.value)
  )

  /**
   * 某条会话 run 当前应该用的引擎（**按会话取，不看此刻用户在看哪条会话**）。
   *
   * 优先级：会话落盘引擎（meta.engine）→ 这一轮已经用过的引擎（lastSendOptions.engine）
   * → 选项里显式指定的引擎 → 只有「就是当前正在看的新会话」才用选择器 currentEngine，
   * 后台其它会话的 run 退回新会话默认引擎 pendingEngine，绝不借用前台会话的引擎。
   */
  function engineForRun(run: SessionRun, explicit?: AgentSendOptions['engine']): AgentEngineId {
    const sid = run.sessionId || (run.key.startsWith(LOCAL_KEY_PREFIX) ? '' : run.key)
    const metaEngine = sid ? sessions.value.find(s => s.sessionId === sid)?.engine : undefined
    if (isAgentEngineId(metaEngine)) return metaEngine as AgentEngineId
    if (run.lastSendOptions?.engine) return run.lastSendOptions.engine
    if (explicit) return explicit
    if (run.key === currentSessionId.value) return currentEngine.value
    return pendingEngine.value
  }
  const pendingQuestion = computed<PendingAgentQuestion | null>(() => activeRun.value?.pendingQuestion ?? null)
  const answeringQuestion = computed(() => activeRun.value?.answeringQuestion ?? false)
  /**
   * 喂给组件库 `ChatContainer.question` 的问题：**只有正在等回答时才有值**。
   *
   * 答完之后面板就该让位 —— 这一轮问答的留档由库从消息流里的 `ask_user` 工具调用
   * 还原（问答跟着对话一起滚，见 utils/askUser），宿主不再拿它钉在输入框上方。
   * `pendingQuestion` 的"只表示还在等人答"语义也照旧给收尾提示 / 队列判据用。
   */
  const questionPanel = computed<PendingAgentQuestion | null>(() =>
    activeRun.value?.pendingQuestion ?? null
  )

  // ── 排队（生成中继续发） ─────────────────────────────────
  // 队列本体按会话各持一份（见 SessionRun.queue），这里只把当前会话那份翻给 UI。
  const queuePaused = computed(() => activeRun.value?.queuePaused ?? false)

  /**
   * 喂给组件库 `ChatInput.queued` 的形状。
   *
   * 与 `inputContextUsage` 同一个套路：**只翻译，不加逻辑** —— 附件在条带里只需要
   * 文件名（队列本体里的 File 不外给），其余字段一一对应。翻译放这里而不是各个消费方
   * 各写一遍，是为了四个入口（智能体页 / 主 Agent 控制台 / 文件空间面板 / 常用目录弹窗）
   * 显示出来永远一致。
   */
  const queuedMessages = computed<QueuedMessage[]>(() =>
    (activeRun.value?.queue ?? []).map(q => ({
      id: q.id,
      text: q.text,
      attachmentNames: q.files.map(f => f.file.name)
    }))
  )

  /** 从队里移除一条（条带上的 ✕）；队列清空顺带把暂停标记复位 */
  function removeQueuedMessage(id: string) {
    const run = activeRun.value
    if (!run) return
    const i = run.queue.findIndex(q => q.id === id)
    if (i < 0) return
    run.queue.splice(i, 1)
    if (run.queue.length === 0) run.queuePaused = false
  }

  /**
   * 取出并移除一条排队消息（条带上的「编辑」）。
   *
   * 与 removeQueuedMessage 的区别只有返回值：编辑要把正文 / 附件 / 发送选项原样
   * 交回宿主填进输入框，所以必须给完整快照（含 File 本体）。队列清空时同样复位暂停标记。
   */
  function takeQueuedMessage(id: string): QueuedAgentMessage | null {
    const run = activeRun.value
    if (!run) return null
    const i = run.queue.findIndex(q => q.id === id)
    if (i < 0) return null
    const [item] = run.queue.splice(i, 1)
    if (run.queue.length === 0) run.queuePaused = false
    return item
  }

  /**
   * 队列接棒（自动）：把队首发出去，只在「没在跑**且未暂停**」时动手。
   *
   * 暂停期间任何自动路径都不得出队 —— 典型场景：点「停止」后队列已置暂停，用户随后
   * 手动发了一条新问题，那条正常跑完时收尾也会走到接棒，若不查 queuePaused 就会把
   * 早前暂停的旧指令带出去（复审 A1）。解除暂停只走用户显式的 `flushQueued()`（立即发送）。
   *
   * 出队即发送 —— 发失败的那一条已经进了对话（能看见错误气泡与重试），不该再压回
   * 队里；它后面那些则因为暂停标记停在原处（见 sendMessage 收尾处的判定）。
   */
  function flushNextQueued(run: SessionRun) {
    if (run.isStreaming || run.queuePaused) return
    const next = run.queue.shift()
    if (!next) return
    // targetKey 把消息送回它排队的那个会话（用户可能已经看着别的会话了）；
    // background 则保证这一轮不把视图抢过去（见 AgentSendOptions 里两段的说明）
    void sendMessage(next.text, next.files, { ...next.options, targetKey: run.key, background: true })
  }

  /** 用户点了条带上的「立即发送」（暂停态才有）：解除暂停并把队首发出去 */
  function flushQueued() {
    const run = activeRun.value
    if (!run || run.isStreaming || run.queue.length === 0) return
    run.queuePaused = false
    flushNextQueued(run)
  }

  // 供会话列表判断某个会话是否正在生成（含后台生成）
  function isSessionGenerating(sessionId: string): boolean {
    return Boolean(runs.get(sessionId)?.isStreaming)
  }

  /**
   * 当前会话是否「正在生成中」—— 给输入框的光圈动效用（组件库 ChatInput 的 `generating`）。
   *
   * 口径必须与左栏那条「正在生成中...」徽标一致（agentConversations 里
   * `s.isGenerating || isSessionGenerating(id)`），也就是**含后台轮次**：
   * 飞书 / 远端 peer 提问 / 定时任务在服务端环回跑的那一轮，本窗口并没有那条 SSE，
   * `isStreaming` 永远是 false —— 早先只把 isStreaming 喂给 `generating`，
   * 于是出现「左栏写着正在生成中、右边输入框毫无反应」（用户 2027-01-01 反馈）。
   *
   * 服务端会话列表已经把闸里的忙碌状态带在 isGenerating 上（agentRoutes 的
   * isSessionBusy），轮次开跑/结束时由会话事件触发 loadSessions 刷新，这里直接读它。
   */
  const currentSessionGenerating = computed<boolean>(() => {
    if (isStreaming.value) return true
    const id = currentSessionId.value
    if (!id) return false
    return Boolean(sessions.value.find(s => s.sessionId === id)?.isGenerating)
  })

  // ── 加载会话列表(按当前项目隔离) ─────────────────────
  // 服务端只返回已落盘的会话；正在后台流式、以及刚被停止但还没写完盘的会话要补回列表，
  // 否则并发/切会话/点停止时刷新列表会把还在生成的那条"吞掉"。
  function mergeGeneratingSessions(server: SessionMeta[]): SessionMeta[] {
    const merged = [...server]
    for (const run of runs.values()) {
      if (!run.sessionId) continue
      const idx = merged.findIndex(s => s.sessionId === run.sessionId)
      if (idx !== -1) {
        // 服务端已落盘：撤掉待落盘标记，之后完全以服务端数据为准
        pendingPersistIds.delete(run.sessionId)
        if (run.isStreaming) {
          merged[idx] = {
            ...merged[idx],
            isGenerating: true,
            ...(run.lastSendOptions?.fileSpace && !merged[idx].fileSpace
              ? { fileSpace: run.lastSendOptions.fileSpace }
              : {})
          }
        }
        continue
      }
      // 停止后的这次刷通常早于服务端 writeSession —— 列表里还没有这条时不能直接丢弃，
      // 否则用户看到的就是"一停止，左栏这条会话就没了"。保留到服务端列表出现为止。
      if (!run.isStreaming && !pendingPersistIds.has(run.sessionId)) continue
      const nowIso = new Date().toISOString()
      merged.unshift({
        sessionId: run.sessionId,
        title: run.title || $t('@AGENT:无标题'),
        source: 'web',
        cwd: configStore.currentDirectory || '',
        fileSpace: run.lastSendOptions?.fileSpace || '',
        model: '',
        engine: pendingEngine.value,
        createdAt: nowIso,
        updatedAt: nowIso,
        messageCount: run.messages.filter(m => m.role === 'user').length || 1,
        size: 0,
        isGenerating: run.isStreaming
      })
    }
    return merged
  }

  // ── 打开过、但服务端列表里没有的会话（见 pinnedSessions）─────

  /** 列表排序：与服务端同一口径（updatedAt 倒序），补进来的条目才落在它该在的位置 */
  function byUpdatedDesc(a: SessionMeta, b: SessionMeta): number {
    return (b.updatedAt || '').localeCompare(a.updatedAt || '')
  }

  /**
   * 把"服务端列表里没有"的这条会话补进左栏（loadSession 成功后调）。
   * 已经在列表里的直接返回 —— 服务端那份是权威，不拿刚读到的会话去覆盖它。
   */
  function rememberOpenedSession(session: AgentSession) {
    if (!session?.sessionId) return
    if (sessions.value.some(s => s.sessionId === session.sessionId)) return
    const meta: SessionMeta = {
      sessionId: session.sessionId,
      title: session.title || $t('@AGENT:无标题'),
      source: session.source || 'web',
      cwd: session.cwd || '',
      fileSpace: session.fileSpace || '',
      model: session.model || '',
      engine: session.engine,
      createdAt: session.createdAt || '',
      updatedAt: session.updatedAt || '',
      messageCount: Array.isArray(session.messages) ? session.messages.length : 0,
      size: 0
    }
    // 存的就是上面这个对象（列表里那份是它的响应式代理）—— 重命名改的是同一个 title，
    // 不需要再往这里同步一遍。
    pinnedSessions.set(session.sessionId, { meta, cwd: configStore.currentDirectory || '' })
    sessions.value = [...sessions.value, meta].sort(byUpdatedDesc)
  }

  /**
   * 刷新列表之后把补过的条目接回去。两种情况下就地撤掉：
   * 服务端已经给了这条（补只是为了撑到它落进列表）、或者当前项目已经不是打开它的那个了。
   */
  function restorePinnedSessions() {
    if (pinnedSessions.size === 0) return
    const cwd = configStore.currentDirectory || ''
    const extra: SessionMeta[] = []
    for (const [id, pin] of [...pinnedSessions]) {
      if (pin.cwd !== cwd || sessions.value.some(s => s.sessionId === id)) {
        pinnedSessions.delete(id)
        continue
      }
      extra.push(pin.meta)
    }
    if (extra.length) sessions.value = [...sessions.value, ...extra].sort(byUpdatedDesc)
  }

  /**
   * 拉会话列表。
   *
   * silent：不动 loading 态。给"服务端推来一条变更、后台顺手重拉"用 —— 那类刷新
   * 用户没有发起任何操作，让左栏闪一下骨架等于凭空制造抖动（一轮对话中途还有
   * 检查点落盘，会在生成期间反复触发）。
   */
  async function loadSessions(options: { silent?: boolean } = {}) {
    const requestNonce = ++sessionsRequestNonce
    const isHub = isHubRole()
    const cwd = configStore.currentDirectory || ''
    if (!isHub && !cwd) {
      agentActivity.setServerBusy(`inst-${instanceId}`, [])
      sessions.value = []
      sessionsLoading.value = false
      // 没有当前项目就没有列表，检索态也得跟着作废（否则会停在「检索中」的骨架上）
      sessionSearchNonce += 1
      sessionSearch.value = null
      return
    }
    const showLoading = !options.silent
    if (showLoading) sessionsLoading.value = true
    try {
      // hub 没有当前项目概念：不带 cwd（服务端不过滤，返回全量会话）。
      // 项目窗口仍带当前项目 cwd，按项目隔离。
      const url = isHub
        ? '/api/agent/sessions'
        : `/api/agent/sessions?cwd=${encodeURIComponent(cwd)}`
      // no-store：会话列表要的是"这一刻的真实列表"，任何缓存副本都是错的。
      // 服务端已经关掉 ETag 并对 /api 发了 Cache-Control: no-store（见 index.js），
      // 这里再显式声明一次，是为了绕开**改之前就已经存在**于浏览器里的旧副本 ——
      // 那份副本带着旧的 ETag，不绕开的话第一次仍可能拿到 304 + 空 body
      // （表现为"会话出不来"，2026-11-02 用户另一台机器就是这么撞上的）。
      const res = await fetch(url, { cache: 'no-store' }).then(r => r.json())
      if (requestNonce !== sessionsRequestNonce) return
      if (!res.success) {
        ElMessage.error(res.error || $t('@AGENT:加载会话列表失败'))
        return
      }
      const server = Array.isArray(res.sessions) ? res.sessions : []
      sessions.value = mergeGeneratingSessions(server)
      agentActivity.setServerBusy(`inst-${instanceId}`, server.filter((s: any) => s?.isGenerating).map((s: any) => s.sessionId))
      restorePinnedSessions()
      refreshSessionSearchAfterListLoad()
    } catch (err: any) {
      if (requestNonce !== sessionsRequestNonce) return
      ElMessage.error($t('@AGENT:加载会话列表失败') + ': ' + (err?.message || err))
    } finally {
      if (requestNonce === sessionsRequestNonce && showLoading) sessionsLoading.value = false
    }
  }

  // 运行角色是异步取回的（useAppRole 的 /api/app-role）：hub 首屏可能先按 project
  // 角色带着当前 cwd 拉了一份过滤后的列表。角色到齐并切成 hub 后必须重拉成「全部
  // 会话」，否则 hub 页面会一直停在只看到某个目录的样子。
  if (getCurrentScope()) {
    watch(appRole, () => {
      if (isHubRole()) loadSessions({ silent: true }).catch(() => {})
    })
  }

  // ── 会话全文检索（侧栏搜索框） ────────────────────────────
  //
  // 搜索框本体在组件库里（ConversationList），它只会在本地对 title+searchText 做
  // includes —— 而正文在服务端。所以这里做两件事：
  //   ① 从冒泡上来的 input 事件里拿到检索串（唯一可控的接缝，见下面的判据）；
  //   ② 拿到服务端命中后，把列表切成"只有命中的那几条"（见 buildConversationItems）。
  // 组件库自己的本地过滤仍会跑一遍，靠给 searchText 塞原串保证它不会二次筛掉命中项。

  /**
   * 侧栏搜索框的 input 事件（绑在列表外层容器上，靠冒泡收）。
   *
   * 判据收在 isConversationSearchInput 里（同时也是与组件库唯一的 DOM 契约）：
   * 条目内「重命名」也是一个 <input>，库给搜索框的是 type="search"。
   */
  function onConversationSearchInput(event: Event) {
    if (!isConversationSearchInput(event.target)) return
    const el = event.target
    const raw = el.value
    if (sessionSearchTimer) {
      clearTimeout(sessionSearchTimer)
      sessionSearchTimer = null
    }
    // 任何一次击键都让在途请求作废：它带回来的结果对应的是上一串字符，
    // 落地会把列表换成"用旧串命中、被新串筛掉"的空结果（闪一下未找到）。
    sessionSearchNonce += 1
    if (!raw.trim()) {
      sessionSearch.value = null
      return
    }
    // 立刻切成「检索中」：不这么做的话，每敲一个字都会先被库本地过滤成空，
    // 闪一下「未找到匹配的会话」再变回结果。
    sessionSearch.value = { query: raw, hits: null }
    sessionSearchTimer = setTimeout(() => {
      sessionSearchTimer = null
      runSessionSearch(raw).catch(() => {})
    }, SESSION_SEARCH_DEBOUNCE_MS)
  }

  async function runSessionSearch(raw: string) {
    const nonce = ++sessionSearchNonce
    const isHub = isHubRole()
    const cwd = configStore.currentDirectory || ''
    sessionSearchCwd = sessionScopeKey()
    try {
      // 范围与列表同口径：hub 不带 cwd（全量），项目窗口带当前项目
      const url = isHub
        ? `/api/agent/sessions/search?q=${encodeURIComponent(raw)}`
        : `/api/agent/sessions/search?cwd=${encodeURIComponent(cwd)}&q=${encodeURIComponent(raw)}`
      const res = await fetch(url, { cache: 'no-store' }).then(r => r.json())
      if (nonce !== sessionSearchNonce) return
      if (!res.success) {
        ElMessage.error(res.error || $t('@AGENT:搜索会话失败'))
        sessionSearch.value = null
        return
      }
      const hits = new Map<string, { count: number; snippet?: string }>()
      for (const hit of Array.isArray(res.hits) ? res.hits : []) {
        if (!hit?.sessionId) continue
        hits.set(String(hit.sessionId), { count: Number(hit.count) || 1, snippet: String(hit.snippet || '') })
      }
      sessionSearch.value = { query: raw, hits }
    } catch (err: any) {
      if (nonce !== sessionSearchNonce) return
      ElMessage.error($t('@AGENT:搜索会话失败') + ': ' + (err?.message || err))
      sessionSearch.value = null
    }
  }

  /**
   * 列表重拉之后让检索结果跟上。
   *
   * 只在**项目换了**（含切到没有项目的 hub）时重检：同一项目的静默刷新（后台落盘、
   * 别的机器写会话）不重跑 —— 检索期间十几秒就重检一次没必要，命中集合也不会因为
   * 一条新会话而改变用户当前在看的结果。
   */
  function refreshSessionSearchAfterListLoad() {
    const active = sessionSearch.value
    if (!active || !active.query.trim()) return
    if (sessionSearchTimer) return   // 防抖还没到点，等那次请求
    if (sessionSearchCwd === sessionScopeKey()) return
    sessionSearch.value = { query: active.query, hits: null }
    runSessionSearch(active.query).catch(() => {})
  }

  if (getCurrentScope()) {
    onScopeDispose(() => {
      if (sessionSearchTimer) {
        clearTimeout(sessionSearchTimer)
        sessionSearchTimer = null
      }
    })
  }

  // ── 外部写入的静默重拉（当前打开的会话） ─────────────────
  // 会话文件是整机共享的：任务完成通知触发的后台轮次、远端 peer、CLI 都会往里写，
  // 而这些写入方不会经过本窗口的任何一次 SSE。没有这一步，用户正看着的对话里
  // "任务完成了"那条通知和汇报永远不出现，得切走再切回来。
  //
  // 三道闸，缺一道都会出事：
  //   · 本地正在流式 → 不能覆盖缓冲（isStreaming / pendingQuestion）；
  //   · 版本没变 → 不拉（meta.updatedAt === loadedUpdatedAt，两个都是服务端写的）；
  //   · 节流 → 后台轮次的检查点每 2s 落盘一次，SSE 会跟着连响，别每响一次拉一遍
  //     整个会话（大会话几 MB，10s 一次是更新感与开销的折中）。
  let lastExternalRefreshAt = 0
  // 节流窗内又来事件时，不直接丢 —— 排一个"窗过期就补拍"的定时器。不然检查点
  // 连发时最后一条写入会被吞到下一次事件才有机会进来（实测：用户看到的滞后
  // 不是 10 秒，而是"直到下次有人写这条会话为止"）。
  let pendingExternalRefreshTimer: ReturnType<typeof setTimeout> | null = null

  async function refreshOpenSessionIfStale() {
    const sessionId = currentSessionId.value
    if (!sessionId) return
    const run = runs.get(sessionId)
    if (run?.isStreaming || run?.pendingQuestion) return
    // 失败轮的红色错误块只存在于前端：会话文件里没有 status/error 字段。
    // 若最后一条 assistant 仍是错误态，静默重拉会用磁盘版本把它覆盖掉 ——
    // 用户刚看到的报错会「自己消失」（2026-12-07 用户反馈）。
    // 等重试 / 下一条消息把这条错误顶掉后，再恢复正常的外部重拉。
    const lastAssistant = run
      ? [...run.messages].reverse().find(m => m.role === 'assistant')
      : null
    if (lastAssistant?.status === 'error') return
    const meta = sessions.value.find(s => s.sessionId === sessionId)
    if (!meta?.updatedAt) return
    if (run?.loadedUpdatedAt && meta.updatedAt <= run.loadedUpdatedAt) return
    const now = Date.now()
    const sinceLast = now - lastExternalRefreshAt
    if (sinceLast < 10_000) {
      if (!pendingExternalRefreshTimer) {
        pendingExternalRefreshTimer = setTimeout(() => {
          pendingExternalRefreshTimer = null
          refreshOpenSessionIfStale().catch(() => {})
        }, 10_000 - sinceLast + 50)
      }
      return
    }
    lastExternalRefreshAt = Date.now()
    try {
      const resp = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`)
      const res = await resp.json()
      // 等响应的窗口里状态可能全变了：不是当前会话 / 本地开跑了 / 版本又更新了都放弃
      if (!res.success || currentSessionId.value !== sessionId) return
      const fresh = runs.get(sessionId)
      if (fresh?.isStreaming || fresh?.pendingQuestion) return
      const serverUpdatedAt = res.session?.updatedAt || ''
      if (fresh?.loadedUpdatedAt && serverUpdatedAt && serverUpdatedAt <= fresh.loadedUpdatedAt) return
      const target = ensureRun(sessionId)
      target.messages = convertSessionToMessages(res.session, { mergeTimeline: configStore.aiMergeTurnTimeline })
      if (res.session?.title) target.title = res.session.title
      target.loadedUpdatedAt = serverUpdatedAt
    } catch {
      // 静默：外部刷新失败不打扰用户，下一次目录事件自然会再试
    }
  }

  /**
   * 外部变更事件（sessions_changed SSE）的统一入口：先重拉列表，**等它完成**
   * 再做当前会话的外部刷新。
   *
   * 两步必须串行 —— 刷新的"版本变了没"判据读的就是刚拉回来的列表；并行跑的话
   * 第一次事件时列表还是旧的，meta.updatedAt == 已加载版本，重拉被当成"没变化"
   * 吞掉，用户看到的就是"通知要等下一次事件才冒出来"。
   */
  async function handleExternalSessionsChanged() {
    await loadSessions({ silent: true })
    await refreshOpenSessionIfStale()
  }

  // ── 乐观插入会话(流式期间让左栏立刻出现这一条) ─────────
  // 服务端要等整轮回答跑完才 writeSession(),前端也只在流结束后 loadSessions(),
  // 中间这几分钟左栏完全静止。meta 事件已经带了 sessionId + 自动标题,
  // 这里先本地插一条标记 isGenerating 的条目占位,流结束后由 loadSessions() 覆盖。
  function upsertGeneratingSession(sessionId: string, title: string, fileSpace = '') {
    const nowIso = new Date().toISOString()
    const existing = sessions.value.find(s => s.sessionId === sessionId)
    if (existing) {
      // 老会话续聊：只打生成标记，不新建条目、不改标题(标题永远取自首条 user 消息)
      existing.isGenerating = true
      existing.updatedAt = nowIso
      if (fileSpace) existing.fileSpace = fileSpace
      return
    }
    sessions.value = [
      {
        sessionId,
        title: title || $t('@AGENT:无标题'),
        source: 'web',
        cwd: configStore.currentDirectory || '',
        fileSpace,
        model: '',
        engine: pendingEngine.value,
        createdAt: nowIso,
        updatedAt: nowIso,
        messageCount: 1,
        size: 0,
        isGenerating: true
      },
      ...sessions.value
    ]
  }

  // 清除乐观标记(流结束/出错/中止都要清，否则徽章一直转)
  function clearGeneratingSession(sessionId: string) {
    const s = sessions.value.find(s => s.sessionId === sessionId)
    if (s) s.isGenerating = false
  }

  // ── 清掉一条只活在左栏的会话（服务端磁盘上没有） ──────────────
  // 四处状态一起清：待落盘标记 / 固定条目 / 运行态 / 列表。
  // 漏掉 pendingPersistIds 的话，下一次 mergeGeneratingSessions 又会把它补回来，
  // 用户会看到"清了又出现"。
  function dropGhostSession(sessionId: string) {
    pendingPersistIds.delete(sessionId)
    pinnedSessions.delete(sessionId)
    runs.delete(sessionId)
    delete modelSwitchNoticeByKey[sessionId]
    delete engineModelByKey[sessionId]
    delete sessionLoadingById[sessionId]
    sessions.value = sessions.value.filter(s => s.sessionId !== sessionId)
    if (currentSessionId.value === sessionId) currentSessionId.value = null
  }

  // ── 加载会话详情 ────────────────────────────────────────
  async function loadSession(sessionId: string) {
    // 该会话正在后台流式：直接挂载它的实时缓冲，别用磁盘(尚未落盘)内容覆盖
    const existing = runs.get(sessionId)
    if (existing?.isStreaming) {
      delete sessionLoadingById[sessionId]
      currentSessionId.value = sessionId
      return
    }
    const loadSeq = (sessionDetailLoadSeq.get(sessionId) || 0) + 1
    sessionDetailLoadSeq.set(sessionId, loadSeq)
    sessionLoadingById[sessionId] = true
    currentSessionId.value = sessionId
    // 模型切换提示按会话各自保存：切到 B 只显示 B 的，切回 A 仍是 A 的，互不串台。
    try {
      const resp = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`)
      const res = await resp.json()
      // 这条会话后来又被发起了更新的加载 → 本次旧响应直接丢弃，不碰任何状态
      if (sessionDetailLoadSeq.get(sessionId) !== loadSeq) return
      if (!res.success) {
        // 404 = 这条只活在左栏。典型成因：新会话第一轮还没跑完后端就重启了 ——
        // 旧版写盘只发生在轮次结束，文件从没生成，而前端"点过停止"会把它记进
        // pendingPersistIds 一直补在列表里，于是变成点开必报错的死链。
        // 服务端已改成新会话先落一次盘（agentRoutes 的预落盘），这里的清理是兜底：
        // 老数据 / 极端情况（落盘本身失败）不会再留一条打不开的条目。
        if (resp.status === 404) dropGhostSession(sessionId)
        ElMessage.error(res.error || $t('@AGENT:加载会话失败'))
        return
      }
      const run = ensureRun(sessionId)
      run.sessionId = sessionId
      // 等待响应期间本会话已经在本地开跑了（比如点了立即发送/队列接棒）→ 绝不用磁盘旧快照
      // 盖掉正在流式的缓冲，只补充标题与模型信息（复审 A3「已在本地生成的会话应立即恢复」）。
      if (!run.isStreaming) {
        run.messages = convertSessionToMessages(res.session, { mergeTimeline: configStore.aiMergeTurnTimeline })
      }
      if (res.session?.title) run.title = res.session.title
      // 服务端可能是刚被另一个入口改了 fileSpace：以详情为准同步列表项
      if (typeof res.session?.fileSpace === 'string') {
        const meta = sessions.value.find(s => s.sessionId === sessionId)
        if (meta) meta.fileSpace = res.session.fileSpace
      }
      if (typeof res.session?.engineModel === 'string') {
        engineModelByKey[sessionId] = res.session.engineModel
        const meta = sessions.value.find(s => s.sessionId === sessionId)
        if (meta) meta.engineModel = res.session.engineModel
      }
      // 对齐版本号：外部变更检测的基准（见 SessionRun.loadedUpdatedAt）
      run.loadedUpdatedAt = res.session?.updatedAt || ''
      // 服务端列表里没有这条（跨项目 / 列表还没刷新）→ 补进左栏，别出现"打开了却不在列表里"
      rememberOpenedSession(res.session)
    } catch (err: any) {
      if (sessionDetailLoadSeq.get(sessionId) !== loadSeq) return
      ElMessage.error($t('@AGENT:加载会话失败') + ': ' + (err?.message || err))
    } finally {
      // 只清本 sessionId 的加载标记：晚回来的 A 响应不会把还在加载的 B 标成「已加载完」，
      // 也不会去动当前前台会话的 loading（复审 A3）。
      if (sessionDetailLoadSeq.get(sessionId) === loadSeq) {
        delete sessionLoadingById[sessionId]
      }
    }
  }

  // ── 删除会话 ────────────────────────────────────────────
  // 返回是否真的删掉了（false = 用户取消或删除失败）：调用方据此决定动不动草稿。
  async function deleteSession(sessionId: string): Promise<boolean> {
    try {
      await ElMessageBox.confirm($t('@AGENT:确认删除该会话'), $t('@AGENT:删除后无法恢复'), { type: 'warning' })
    } catch {
      return false
    }
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'DELETE'
      }).then(r => r.json())
      if (!res.success) {
        // 删除失败：本地缓冲 / 草稿 / 正在生成的流一律保留原样，只弹错误（复审 A4）
        ElMessage.error(res.error || $t('@AGENT:删除失败'))
        return false
      }
      // 服务端确认删除后才动本地：先中止后台流避免删完还继续写，再清缓冲与列表项
      const run = runs.get(sessionId)
      if (run?.abortController) {
        try { run.abortController.abort() } catch {}
      }
      runs.delete(sessionId)
      delete modelSwitchNoticeByKey[sessionId]
      delete engineModelByKey[sessionId]
      delete sessionLoadingById[sessionId]
      sessions.value = sessions.value.filter(s => s.sessionId !== sessionId)
      // 补进列表的那条也要一起忘掉，否则下一次刷新（定时任务跑完就会触发一次）把它又接回来
      pinnedSessions.delete(sessionId)
      if (currentSessionId.value === sessionId) {
        currentSessionId.value = null
        draftFileSpace.value = ''
      }
      ElMessage.success($t('@AGENT:已删除'))
      return true
    } catch (err: any) {
      ElMessage.error($t('@AGENT:删除失败') + ': ' + (err?.message || err))
      return false
    }
  }

  // ── 重命名会话 ──────────────────────────────────────────
  async function renameSession(sessionId: string, title: string) {
    try {
      const res = await fetch(`/api/agent/sessions/${encodeURIComponent(sessionId)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ title })
      }).then(r => r.json())
      if (!res.success) {
        ElMessage.error(res.error || $t('@AGENT:重命名失败'))
        return
      }
      const s = sessions.value.find(s => s.sessionId === sessionId)
      if (s) s.title = title
      const run = runs.get(sessionId)
      if (run) run.title = title
      ElMessage.success($t('@AGENT:已重命名'))
    } catch (err: any) {
      ElMessage.error($t('@AGENT:重命名失败') + ': ' + (err?.message || err))
    }
  }

  // ── 新建会话（切到一个空白会话，首次发消息时后端自动创建） ──
  // 不再清空其它会话状态：后台正在生成的会话保持继续。
  function newSession() {
    currentSessionId.value = null
    draftFileSpace.value = ''
    modelSwitchNoticeByKey[DRAFT_NOTICE_KEY] = null
  }

  // ── 发送消息（SSE 流式，按会话隔离，可后台并行） ────────
  // options.engine：**只在新建会话时生效**的引擎覆盖。默认用当前选择（currentEngine），
  //   传它的是「切换工作目录」弹窗里那块 g ai 追问 —— 那个入口固定用内置 g ai
  //   （见 components/RecentDirectoriesChat.vue），不该被用户在别处选的 claude/codex 带走。
  //   ⚠️ 已有会话仍以服务端落盘的引擎为准，传进来只会被 ENGINE_LOCKED 拦下（本来也不该传）。
  // options.dirStatus / dirSummary：「常用目录」那批目录的 Git 状态与界面上那段自动解读，
  //   服务端只把它注进**本轮请求副本**的 system 提示（不落会话历史，见
  //   server/routes/workbench/agentChat.js 的 injectRequestContext）。
  async function sendMessage(text: string, files: SelectedFile[] = [], options: AgentSendOptions = {}) {
    // 图片 → 多模态 dataURL（模型直接"看"）；
    // 非图片 → 字节交给服务端落盘，模型拿到的是**绝对路径**，需要时自己 read。
    const imageFiles = files.filter(f => f?.file?.type?.startsWith('image/'))
    const otherFiles = files.filter(f => !f?.file?.type?.startsWith('image/'))

    // 先按上限筛一遍：超限的当场告知，别让用户以为附件已经发出去了。
    // （排队那条路径也走这遍筛选 —— 入队时就给结论，出队时才说"附件被丢了"更莫名其妙）
    const attachable: SelectedFile[] = []
    let attachTotal = 0
    for (const f of otherFiles) {
      const size = f.file.size || 0
      if (size > MAX_AGENT_ATTACHMENT_BYTES) continue
      if (attachable.length >= MAX_AGENT_ATTACHMENTS) break
      if (attachTotal + size > MAX_AGENT_ATTACHMENT_TOTAL_BYTES) break
      attachTotal += size
      attachable.push(f)
    }
    const skipped = otherFiles.filter(f => !attachable.includes(f))
    if (skipped.length > 0) {
      ElMessage.warning(
        `${$t('@AGENT:以下附件超过大小或数量上限，已忽略：')}${skipped.map(f => f.file.name).join('、')}`
      )
    }

    // 目标会话：已有会话用其 id；全新会话先用本地临时 key，等 meta 回来再迁移。
    // `options.targetKey` 是队列接棒给的（见 AgentSendOptions.targetKey）——
    // 那种时刻"当前会话"是用户眼睛正看着的那个，未必是这条消息该去的那个。
    const runKey = options.targetKey || currentSessionId.value || `${LOCAL_KEY_PREFIX}${Date.now()}-${++localKeySeed}`
    const run = ensureRun(runKey)
    // 只在"当前激活会话"层面拦截重复发送，不影响其它会话后台继续
    if (!text.trim() && imageFiles.length === 0 && attachable.length === 0) return

    // 生成中：不打断这一轮，把这条原样排进队列 —— 本轮结束后由 flushNextQueued 发。
    // 附件留 File 本体、参数留快照（见 QueuedAgentMessage 的注释）；这条不算"发出去"，
    // 所以连 currentSessionId 都不用动（队列本来就是当前会话的）。
    if (run.isStreaming) {
      // 排队快照：把此刻不写在 options 里、真正发送时才去读全局状态的字段（引擎 / 项目目录 /
      // 会话模型）一并定死在这份快照里。否则 A 会话排完队用户切到 B（引擎 Codex、项目 Y），
      // 轮到 A 出队时会拿 B 的 currentEngine 发请求 → 服务端报 ENGINE_LOCKED（复审 A2）。
      const meta = sessions.value.find(s => s.sessionId === (run.sessionId || (run.key.startsWith(LOCAL_KEY_PREFIX) ? '' : run.key)))
      const queuedOptions: AgentSendOptions = {
        ...options,
        engine: engineForRun(run, options.engine),
        cwd: options.cwd ?? (configStore.currentDirectory || ''),
        model: options.model ?? meta?.engineModel ?? run.lastSendOptions?.model ?? ''
      }
      run.queue.push({ id: uid(), text, files: [...imageFiles, ...attachable], options: queuedOptions })
      return
    }

    // 图片 File → base64 dataURL，随请求发给后端组装多模态 content
    const settled = await Promise.allSettled(imageFiles.map(f => fileToDataUrl(f.file)))
    const images = settled
      .map(r => (r.status === 'fulfilled' ? r.value : ''))
      .filter(u => u.startsWith('data:image/'))

    // 非图片同样转 dataURL 上传，但服务端只拿它落盘，内容**不进消息体**（只把路径给模型）
    const attachSettled = await Promise.allSettled(attachable.map(async f => ({
      name: f.file.name || 'file',
      dataUrl: await fileToDataUrl(f.file)
    })))
    const attachments = attachSettled
      .map(r => (r.status === 'fulfilled' ? r.value : null))
      .filter((a): a is { name: string; dataUrl: string } => !!a && typeof a.dataUrl === 'string' && a.dataUrl.startsWith('data:'))

    // 切到这条会话(新会话从 null 切到本地 key)，让乐观消息立刻可见。
    // 队列接棒的**后台轮次**不抢视图：用户可能正在别处看着别的会话，替他把屏幕
    // 搬到一个不是他刚操作的地方，是最容易被当成 bug 的那类行为。
    if (!options.background) currentSessionId.value = run.key

    run.nonce += 1
    const myNonce = run.nonce
    run.abortController = new AbortController()
    const myController = run.abortController
    run.pendingQuestion = null
    agentActivity.setAwaitingAnswer(run.sessionId || run.key, false)
    run.answeringQuestion = false

    // 乐观推入 user 消息（图片显示缩略图，非图片显示文件名 chip）
    const userMsg: ChatMessage = {
      id: uid(),
      role: 'user',
      content: text,
      status: 'done',
      createdAt: Date.now()
    }
    const chips = [...imageFiles, ...attachable]
    if (chips.length > 0) {
      userMsg.attachments = chips.map(f => ({
        id: f.id,
        name: f.file.name || 'image',
        size: f.file.size || 0,
        type: f.file.type || '',
        preview: f.preview
      }))
    }
    run.messages.push(userMsg)

    // 占位 assistant 消息
    // 注意:必须用 reactive() 包装,否则 push 进 run.messages 后,
    // assistantMsg 变量指向原始 plain object,SSE 循环里的
    // `assistantMsg.content += delta` 修改的是 plain object,
    // 而 Vue 渲染看到的是 reactive Proxy(初始 content=''),
    // 内容永远不变,loading dots 一直不消失。
    const assistantMsg = reactive<ChatMessage>({
      id: uid(),
      role: 'assistant',
      content: '',
      status: 'pending',
      createdAt: Date.now(),
      // 关掉「时间线合并」时按发生顺序记录分段（思考 / 工具 / 正文交错），
      // 渲染由 MessageBubble 的 timeline 分支负责；开（默认）时不产出，走合并布局。
      ...(configStore.aiMergeTurnTimeline ? {} : { timeline: [] as MessageTimelineSegment[] })
    })
    run.messages.push(assistantMsg)

    run.isStreaming = true
    // 静默计时从"请求发出去"这一下起算：服务端准备上下文 / 首包到达之前也算静默，
    // 否则用户会看到一段既没有"生成中"计时又没有静默提示的空白。
    run.lastEventAt = Date.now()
    // 记住这一轮的请求参数：重试时要原样再来一遍（引擎 / 项目目录 / 打开的文档 / 派发开关…），
    // 见 retryTurn。存快照而不是重算 —— 用户在这中间可能改了界面上的选择。
    // 引擎 / 项目目录在这里就把实际生效值算好存进去，重试不会退回当时的全局选择（复审 C1）。
    run.lastSendOptions = {
      ...options,
      engine: options.engine ?? engineForRun(run, options.engine),
      cwd: options.cwd ?? (configStore.currentDirectory || '')
    }

    // 登记到全局活动计数（ActivityBar 左侧机器人图标上的数字读它）。
    // 令牌 = 实例 + 目标会话 + 本会话第几轮：三者都带上才不会与另一实例 / 另一轮撞号；
    // runStream 的 finally 里销号，重复销号幂等，被下一轮顶掉时也只减自己那一个。
    const turnToken = `${instanceId}:${runKey}:${myNonce}`
    agentActivity.begin(turnToken, run.sessionId || run.key)

    await runStream(run, myNonce, myController, assistantMsg, turnToken, {
      sessionId: run.sessionId || '',
      userMessage: text,
      // 新建会话时服务端用它确定项目归属(已有会话沿用其落盘 cwd)；队列接棒用入队时的项目快照
      cwd: options.cwd ?? (configStore.currentDirectory || ''),
      // 会话级文件空间：'' = 不设定（显式清掉）；未传 = 沿用会话已有值（老调用点不变）
      ...(options.fileSpace !== undefined ? { fileSpace: String(options.fileSpace || '').trim() } : {}),
      // 引擎：按目标会话取（已有会话是它落盘的引擎，新会话取选择器/快照），不取前台会话的引擎。
      engine: options.engine ?? engineForRun(run, options.engine),
      // 外部引擎的模型（hub 模型名）：新建会话时服务端用它落定 session.engineModel；
      // 已有会话沿用落盘值，服务端会忽略这里的值。
      ...(options.model ? { model: String(options.model) } : {}),
      ...(images.length > 0 ? { images } : {}),
      // 非图片附件：服务端落到数据目录后，只把绝对路径写进请求副本的 system 提示
      ...(attachments.length > 0 ? { attachments } : {}),
      // 文件空间对话：把"当前打开的文档"带给服务端（请求级注入上下文，不落会话历史）
      ...(options.openFilePath ? { openFilePath: options.openFilePath } : {}),
      // 宿主补充的当前上下文说明（思维导图页：导图格式 + 生成约定）
      ...(options.docNote ? { docNote: options.docNote } : {}),
      // 常用目录对话：把"那批目录的状态 + 界面上那段解读"带给服务端（同样只进请求副本）
      ...(options.dirStatus?.length ? { dirStatus: options.dirStatus } : {}),
      ...(options.dirSummary ? { dirSummary: options.dirSummary } : {}),
      // 编排台左栏选中的项目：用户说"这个项目 / 这儿"时模型要对得上号。
      // 没选中（"全部项目"）就不带 —— 其它入口的请求体与改造前逐字节一致。
      ...(options.workspaceFocus?.path
        ? {
          workspaceFocus: {
            path: options.workspaceFocus.path,
            name: options.workspaceFocus.name || ''
          }
        }
        : {}),
      // 主 Agent 控制台：允许这一轮对话调用 dispatch_task 派发工作台任务，
      // 并把界面上选好的执行器 / 预设提示词勾选一并带上（服务端拿它当工具的默认值）。
      // 只在显式开启时才出现在请求体里 —— 其它入口（智能体页、编辑器面板）的请求
      // 与改造前逐字节一致，它们没有派发能力。
      ...(options.allowDispatch
        ? {
          allowDispatch: true,
          dispatchExecutor: options.dispatchExecutor || '',
          dispatchUseDefaultPrompt: options.dispatchUseDefaultPrompt !== false
        }
        : {})
    })
  }

  /**
   * 一次流式请求的执行体 —— 新的一轮（sendMessage）与重试上一轮（retryTurn）共用。
   *
   * 两者只有"请求体里带什么"不同：读 SSE、按事件更新那条 assistant 气泡、
   * 收尾（活动计数 / 提示音 / 队列接棒 / 刷新会话列表）逐字一样。
   * 抄第二份的话迟早只改一处 —— 本仓库 agentParity.test.js 就是为这类分叉立的规矩。
   *
   * @param requestBody  POST /api/agent/chat 的请求体（`{ resume: true }` 表示接着上一轮跑）
   */
  async function runStream(
    run: SessionRun,
    myNonce: number,
    myController: AbortController,
    assistantMsg: ChatMessage,
    turnToken: string,
    requestBody: Record<string, unknown>
  ) {
    const userText = String(requestBody.userMessage || '')
    // 当前 assistant 消息的工具调用列表（实时更新）
    let currentToolCalls: ToolCall[] = []

    // 本轮实际落盘的会话 ID（meta 事件到达后才有值）
    let streamSessionId: string | null = run.sessionId
    // 本轮是否被用户"停止"中止（中止后的列表刷新要保留条目，见 pendingPersistIds）
    let stoppedByUser = false
    // 本次尝试的断点：服务端 attempt 事件给的"这一刻气泡里已经有多少内容"。
    // 自动重试时按它回退，只丢掉失败那次尝试吐的字（见 'retry' 分支）。
    let attemptMark: { content: number; reasoning: number; tools: number } | null = null
    // 当前这次 LLM 请求开始前，前面几轮工具调用已经吐出的正文长度（done 只回最后一轮正文，合并时不能把它抹掉）
    let attemptContentStart = 0
    // 分段模式（设置里关掉「时间线合并」时，assistantMsg.timeline 已在创建时初始化）。
    // attempt 同样要给 timeline 记断点：自动重试时要连思考 / 正文段一起回退，
    // 否则界面上会留下失败那次吐的半截内容。
    const timelineEnabled = Array.isArray(assistantMsg.timeline)
    let timelineMark: MessageTimelineSegment[] | null = null

    try {
      const resp = await fetch('/api/agent/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
        body: JSON.stringify(requestBody),
        signal: myController.signal
      })

      if (myNonce !== run.nonce) return

      if (!resp.ok || !resp.body) {
        const errText = await resp.text().catch(() => '')
        throw new Error(errText || `HTTP ${resp.status}`)
      }

      const reader = resp.body.getReader()
      const decoder = new TextDecoder('utf-8')
      let buf = ''

      while (true) {
        const { value, done } = await reader.read()
        if (myNonce !== run.nonce) return
        if (done) break
        buf += decoder.decode(value, { stream: true })
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''

        for (const line of lines) {
          const trimmed = line.trim()
          if (!trimmed.startsWith('data:')) continue
          const payload = trimmed.slice(5).trim()
          if (!payload) continue
          let evt: any
          try { evt = JSON.parse(payload) } catch { continue }

          // 收到**任何一条** data 事件都算"它还在动"：静默计时归零（见 silentMs）。
          // 放在 switch 之前，新加事件类型不用记得补这一行。
          run.lastEventAt = Date.now()

          switch (evt.type) {
            // 上下文占用：每次请求发出前服务端都会发一条（工具循环里每轮都发，
            // 因为上下文在持续增长）。响应回来后可能补一条带 actualInputTokens 的 ——
            // 那是 provider 报的真实输入 token，比估算准，UI 优先显示它。
            case 'context':
              if (evt.usage) run.contextUsage = { ...(run.contextUsage || {}), ...evt.usage }
              break

            case 'meta':
              if (evt.sessionId) {
                const realId = String(evt.sessionId)
                streamSessionId = realId
                agentActivity.bindSession(turnToken, realId)
                // 新会话：把 run 从本地临时 key 迁移到服务端真实 sessionId，
                // 这样后台继续跑的同时左栏/切换都能按真实 id 找到它
                if (run.sessionId !== realId) {
                  const oldKey = run.key
                  run.sessionId = realId
                  run.key = realId
                  if (oldKey !== realId) {
                    runs.delete(oldKey)
                    runs.set(realId, run)
                    if (currentSessionId.value === oldKey) currentSessionId.value = realId
                  }
                }
                // 服务端 autoTitle 已按首条 user 消息算好标题；为空(纯图片消息等)
                // 时退回本地文本，保证左栏不会出现空白行
                const optimisticTitle = String(evt.title || '').trim() ||
                  userText.trim().split('\n')[0].trim().slice(0, 40) ||
                  $t('@AGENT:无标题')
                if (!run.title) run.title = optimisticTitle
                upsertGeneratingSession(realId, optimisticTitle, run.lastSendOptions?.fileSpace || '')
              }
              break

            // 一次 LLM 请求开始（工具循环里每轮一次，自动重试也算新的一次）。
            // 记下"这一刻气泡里已经有多少字 / 多少个工具块"当断点 —— 传输层自动重试时
            // 按它回退，只丢掉失败那次尝试吐的字，本轮前面几轮说过的话、跑过的工具留着。
            case 'attempt':
              attemptMark = {
                content: (assistantMsg.content || '').length,
                reasoning: (assistantMsg.reasoning || '').length,
                tools: assistantMsg.toolCalls?.length ?? 0
              }
              attemptContentStart = attemptMark.content
              if (timelineEnabled && assistantMsg.timeline) {
                timelineMark = assistantMsg.timeline.map(seg =>
                  seg.kind === 'tools' ? { ...seg, toolCalls: [...seg.toolCalls] } : { ...seg }
                )
              }
              break

            // 传输层正在自动重试（最多 10 次，见 cli/ai/transport.js）：
            // 回退到断点、回到"生成中"，等服务端下一次尝试的增量。
            // 不做这件事的后果是界面上出现"半截答案 + 重来一遍"拼在一起的两段话。
            case 'retry': {
              if (attemptMark) {
                assistantMsg.content = (assistantMsg.content || '').slice(0, attemptMark.content)
                if (assistantMsg.reasoning) {
                  assistantMsg.reasoning = assistantMsg.reasoning.slice(0, attemptMark.reasoning)
                }
                if (assistantMsg.toolCalls && assistantMsg.toolCalls.length > attemptMark.tools) {
                  assistantMsg.toolCalls.length = attemptMark.tools
                  currentToolCalls = [...assistantMsg.toolCalls]
                }
              }
              // 时间线同样回退到断点（快照里的工具段引用的是同一批 ToolCall 对象，
              // 失败那次新起的调用不在快照里，自然一起丢掉）
              if (timelineMark && assistantMsg.timeline) {
                assistantMsg.timeline = timelineMark.map(seg =>
                  seg.kind === 'tools' ? { ...seg, toolCalls: [...seg.toolCalls] } : { ...seg }
                )
              }
              assistantMsg.status = 'pending'
              assistantMsg.error = ''
              assistantMsg.finishedAt = undefined
              if (assistantMsg.reasoningStatus === 'streaming') {
                assistantMsg.reasoningStatus = 'done'
              }
              // 服务端自己会重试，这条只是让用户知道"它在自愈"，不是要他再点一次
              ElMessage.info($t('@AGENT:连接中断，正在自动重试（{attempt}/{max}）：{reason}', {
                attempt: Number(evt.attempt) || 0,
                max: Number(evt.maxRetries) || 0,
                reason: String(evt.reason || '')
              }))
              break
            }

            // 默认模型调用失败（额度用完 / 被限流 / 网关报错），服务端已切换备用模型继续本轮。
            // 断点不用回退 —— 换模型只发生在还没吐出任何内容时。
            // 除了 toast，还要记进 modelSwitchNotice：对话区出常驻提示条，底部的模型片 / footer
            // 也要改成实际在用的那个模型（否则界面上看着还是原来那个，用户根本不知道换了）。
            case 'model_switched': {
              const notice: ModelSwitchNotice = {
                from: String(evt.from || ''),
                to: String(evt.to || ''),
                fromModel: String(evt.fromModel || ''),
                toModel: String(evt.toModel || ''),
                reason: String(evt.reason || '').slice(0, 240)
              }
              // 写进**这条流所属会话**的格子：后台会话 A 触发自动换模型时，前台 B 的提示条不变（复审 A3）
              modelSwitchNoticeByKey[run.sessionId || run.key] = notice
              ElMessage.warning($t('@AGENT:模型 {from} 调用失败，已自动切换到 {to}', {
                from: notice.from,
                to: notice.to
              }))
              break
            }

            case 'thinking':
              if (!assistantMsg.reasoning) {
                assistantMsg.reasoning = ''
                assistantMsg.reasoningStatus = 'streaming'
              }
              // 思考段计时：第一个分片记起点，之后每个分片把终点往前推。
              // ThinkingBlock 靠这两个时间戳在标题右侧显示「思考中 3.2s」，
              // 流式期间实时跳、结束后定格（见 zen-ai-chat-ui 的「思考过程」一节）
              if (typeof assistantMsg.reasoningStartedAt !== 'number') {
                assistantMsg.reasoningStartedAt = Date.now()
              }
              assistantMsg.reasoningEndedAt = Date.now()
              assistantMsg.reasoning += String(evt.delta || '')
              // 分段模式：思考增量按发生顺序落到 timeline（与正文 / 工具交错）
              if (timelineEnabled && assistantMsg.timeline) {
                pushTimelineText(assistantMsg.timeline, 'reasoning', String(evt.delta || ''))
              }
              // 错误态不要被迟到的思考分片顶掉：红色错误块的渲染条件是
              // status === 'error'，这里无条件改 streaming 会让它凭空消失。
              // 真要重试时，retry / attempt 事件会先显式清掉 error。
              if (assistantMsg.status !== 'error') {
                assistantMsg.status = 'streaming'
              }
              break

            case 'summary': {
              const summaryText = String(evt.summary || '').trim()
              if (!summaryText) break
              if (!assistantMsg.summaries) assistantMsg.summaries = []
              assistantMsg.summaries.push({
                text: summaryText,
                createdAt: typeof evt.at === 'number' ? evt.at : Date.now()
              })
              if (timelineEnabled && assistantMsg.timeline) {
                assistantMsg.timeline.push({ kind: 'summary', text: summaryText })
              }
              if (assistantMsg.status === 'pending') {
                assistantMsg.status = 'streaming'
              }
              break
            }

            case 'content':
              if (assistantMsg.status === 'pending') {
                assistantMsg.status = 'streaming'
              }
              {
                const delta = String(evt.delta || '')
                assistantMsg.content += delta
                // 分段模式：正文增量按发生顺序落到 timeline。这里存**原始增量**
                //（可能含 <think> 标签）—— 时间线要的是模型实际吐出的顺序，
                // 标签交给 MarkdownRenderer 的 think 块规则渲染，别再二次抽取。
                if (timelineEnabled && assistantMsg.timeline) {
                  pushTimelineText(assistantMsg.timeline, 'content', delta)
                }
                // 模型常把 <think>…</think> 直接写在 content 流里
                // (典型如 MiniMax-M3、DeepSeek)。已闭合段立即抽到
                // reasoning，剩余未闭合段继续留在 content，下一次
                // chunk 增长时由 extractThinkSegments 重试。
                const split = extractThinkSegments(assistantMsg.content)
                if (split.reasoning) {
                  if (!assistantMsg.reasoning) {
                    assistantMsg.reasoning = ''
                    assistantMsg.reasoningStatus = 'streaming'
                  }
                  // 整段替换 reasoning，避免重复累加
                  assistantMsg.reasoning = split.reasoning
                  assistantMsg.content = split.content
                }
              }
              break

            case 'tool_call_start': {
              // 注意:必须用 reactive() 包装,否则 tool_result 事件里
              // 修改 tc.status/tc.result 时 Vue 看不到(plain object vs Proxy),
              // 工具块一直停在 'running' 转圈。跟 assistantMsg 是同一个根因。
              const tc = reactive<ToolCall>({
                id: evt.toolCallId || uid(),
                name: evt.name || '',
                argsPreview: evt.argsPreview || '',
                // 服务端每种工具都发完整 arguments(见 agentChat.js 的 tool_call_start
                // 注释);这里兜底退回摘要,只为老会话 / 字段缺失时不至于空着
                arguments: evt.arguments || evt.argsPreview || '',
                status: 'running',
                result: ''
              })
              currentToolCalls.push(tc)
              if (!assistantMsg.toolCalls) {
                assistantMsg.toolCalls = []
              }
              assistantMsg.toolCalls.push(tc)
              // 分段模式：工具块落在当前时间线位置（下次思考 / 正文会另起一段）
              if (timelineEnabled && assistantMsg.timeline) {
                pushTimelineTools(assistantMsg.timeline, [tc])
              }
              if (assistantMsg.status === 'pending') {
                assistantMsg.status = 'streaming'
              }
              break
            }

            // 命令执行中的实时输出：先累加到 toolCall.result 上，界面在运行期间
            // 就能看到命令进度；tool_result 到达后再用带 exit code 的最终结果覆盖
            case 'tool_output': {
              const tc = currentToolCalls.find(t => t.id === evt.toolCallId)
              if (tc) {
                const next = `${tc.result || ''}${String(evt.chunk || '')}`
                tc.result = next.length > MAX_LOG_DISPLAY
                  ? `…（前文已截断）\n${next.slice(-MAX_LOG_DISPLAY)}`
                  : next
              }
              break
            }

            case 'tool_result': {
              const tc = currentToolCalls.find(t => t.id === evt.toolCallId)
              if (tc) {
                const text = String(evt.result || '')
                // 后台命令：先到的实时输出(tool_output)不能被这张"启动信息"覆盖掉
                tc.result = evt.status === 'background' && tc.result ? `${tc.result}\n${text}` : text
                // 后台进程还活着 → 不是 done。绿勾会让人以为 dev server 已经跑完了
                tc.status = evt.status === 'background' ? 'background' : 'done'
                if (tc.name === 'ask_user') run.pendingQuestion = null
 agentActivity.setAwaitingAnswer(run.sessionId || run.key, false)
              }
              // 后台任务刚结束(自己退出 / 被 kill)：把对应那张"运行中"的卡收尾。
              // 靠结果里的 bg_N 匹配 —— run_command 的结果里写着 id，标识够用且不用扩协议。
              if (evt.endsBackground) {
                const bg = currentToolCalls.find(t => t.status === 'background' && String(t.result || '').includes(evt.endsBackground))
                if (bg) bg.status = 'done'
              }
              break
            }

            case 'ask_user':
              // 来了新问题：面板切回可交互（上一轮的留档在消息流里，不受影响）
              run.pendingQuestion = {
                interactionId: String(evt.interactionId || ''),
                question: String(evt.question || ''),
                options: Array.isArray(evt.options) ? evt.options.map((v: unknown) => String(v)) : [],
                allowFreeText: evt.allowFreeText !== false,
                multiple: evt.multiple === true,
              }
              // 响一声：这一轮挂起等回答，用户可能正看着别的窗口
              // （后台会话的问题同样要响 —— "它问话了"这件事与会话在不在前台无关）
              agentActivity.setAwaitingAnswer(run.sessionId || run.key, true)
              announceAgentQuestion()
              break

            case 'done': {
              // evt.content 只是最后一轮 LLM 请求的正文；工具循环里前几轮已输出的正文（若有）要保留前缀，不能被覆盖掉
              const finalContent = evt.content
                ? (attemptContentStart > 0 ? (assistantMsg.content || '').slice(0, attemptContentStart) : '') + String(evt.content)
                : (assistantMsg.content || '')
              // 最终落地时再剥一次 <think> 标签，确保历史落盘不含思考标签
              const split = extractThinkSegments(finalContent)
              if (split.reasoning && !assistantMsg.reasoning) {
                assistantMsg.reasoning = split.reasoning
              }
              assistantMsg.content = split.content
              assistantMsg.status = 'done'
              if (assistantMsg.reasoningStatus === 'streaming') {
                assistantMsg.reasoningStatus = 'done'
              }
              break
            }

            // 本轮用时定格：服务端在这条之后才结束响应，所以它总是本轮**最后**到达的增量。
            // 用服务端这个数、而不是前端自己再减一遍 —— 刷新后从会话文件读出来的
            // 就是同一个值（见 convertSessionToMessages），否则同一轮会出现两个用时。
            case 'turn_done': {
              const ms = Number(evt.durationMs)
              if (!Number.isFinite(ms) || ms < 0) break
              if (assistantMsg.meta?.durationMs !== undefined) break
              assistantMsg.finishedAt = Date.now()
              const usage = toTokenUsage(evt.usage)
              assistantMsg.meta = {
                ...(assistantMsg.meta || {}),
                durationMs: ms,
                ...(usage ? { usage } : {})
              }
              break
            }

            case 'error':
              assistantMsg.status = 'error'
              assistantMsg.error = String(evt.error || $t('@AGENT:未知错误'))
              if (assistantMsg.reasoningStatus === 'streaming') {
                assistantMsg.reasoningStatus = 'done'
              }
              break
          }
        }
      }

      if (myNonce !== run.nonce) return

      // 如果 assistant 状态还是 pending（没有任何内容），标记为 done
      if (assistantMsg.status === 'pending') {
        assistantMsg.status = 'done'
      }
    } catch (err: any) {
      if (myNonce !== run.nonce) return
      if (err?.name === 'AbortError' || myController.signal.aborted) {
        stoppedByUser = true
        assistantMsg.content = (assistantMsg.content || '') + '\n\n[' + $t('@AGENT:已停止') + ']'
        // 分段模式：停止标记也要落在时间线末尾，否则界面上看不到"已停止"
        if (timelineEnabled && assistantMsg.timeline) {
          pushTimelineText(assistantMsg.timeline, 'content', `\n\n[${$t('@AGENT:已停止')}]`)
        }
        assistantMsg.status = 'done'
        if (assistantMsg.reasoningStatus === 'streaming') {
          assistantMsg.reasoningStatus = 'done'
        }
        // 用时的兜底：点「停止」会把 fetch 直接掐断，服务端随后补发的 turn_done
        // 根本到不了（响应已经没了）—— 而"这一轮到底跑了多久"正是停下那一刻最想知道的事。
        // 这里用前端自己量的值（发送 → 停止）顶上，与服务端口径只差请求往返那几十毫秒；
        // 重新打开这条会话时读到的是落盘那份。
        if (assistantMsg.meta?.durationMs === undefined) {
          assistantMsg.finishedAt = Date.now()
          assistantMsg.meta = {
            ...(assistantMsg.meta || {}),
            durationMs: assistantMsg.finishedAt - (assistantMsg.createdAt || assistantMsg.finishedAt)
          }
        }
      } else {
        assistantMsg.status = 'error'
        // 走到这里基本只剩"流被浏览器掐了"这一类：服务端自己报错走的是上面的
        // error 事件，那条文案带中文前缀。浏览器给的是英文原文（Firefox 断
        // text/event-stream 时就是 "Error in input stream"），用户既看不懂，
        // 也不知道这一轮其实还能接着跑。换成一句人话，原文降级成"原因"。
        // 服务端那一轮已经落过盘，点「重试」会带 resume 续跑，不会把活重干一遍。
        const detail = err?.message || String(err)
        assistantMsg.error = $t('@AGENT:连接中断，本轮进度已保留；点「重试」接着跑。原因：{reason}', { reason: detail })
        // 思考块必须跟着定格。这条 catch 分支不重置 reasoningStatus 的话，断开之后
        // 它一直停在 "思考中" 并**实时跳秒**（服务端 error 事件那条路本来就会定格），
        // 于是一个早就死掉的轮次看起来还在思考。
        if (assistantMsg.reasoningStatus === 'streaming') {
          assistantMsg.reasoningStatus = 'done'
        }
        ElMessage.error(assistantMsg.error || $t('@AGENT:对话失败'))
      }
    } finally {
      // 收尾提示的两个判据必须**在**清 pendingQuestion 之前取：模型 ask_user 时这一轮
      // 并没有结束（SSE 还挂着等回答，见服务端 agentRoutes 的 pendingInteractions），
      // 弹"已完成"是骗人。下面紧接着就把 pendingQuestion 清成 null 了。
      const awaitingAnswer = Boolean(run.pendingQuestion)
      const turnKind: AgentTurnKind = assistantMsg.status === 'error' ? 'error' : 'done'
      // 销号放在最前面、且不看 nonce：这一轮请求**确实**已经结束了（正常 / 出错 / 中止
      // 都走到这里），而同一会话的新一轮有它自己的令牌，不该由我这一轮的收尾去动它。
      agentActivity.end(turnToken)
      if (myNonce === run.nonce) {
        run.isStreaming = false
        run.pendingQuestion = null
        agentActivity.setAwaitingAnswer(run.sessionId || run.key, false)
        run.answeringQuestion = false
        run.abortController = null
        // 提示音 / 系统通知 / toast 的分流见 utils/agentTurnNotify。
        // 用户自己按的停止不问（人就在页面上点的那一下）；出错那条 catch 里已经弹过
        // ElMessage.error，所以 alreadyToast 传 true，不让同一条错误在页面上弹两遍。
        if (!stoppedByUser && !awaitingAnswer) {
          announceAgentTurn({
            kind: turnKind,
            title: run.title,
            detail: turnKind === 'error' ? (assistantMsg.error || assistantMsg.content) : assistantMsg.content,
            tag: `zen-gitsync-agent-${streamSessionId || run.key}`,
            alreadyToast: turnKind === 'error'
          })
        }
        // 队列接棒：**只有这一轮正常跑完**才自动发下一条。
        // 被用户停止 / 本轮报错 → 队列留在原处、置暂停标记：那种时刻用户要的是"别跑了"，
        // 自动接上下一句正好违背它；内容一条不丢，条带上的「立即发送」随时能续。
        if (run.queue.length > 0) {
          if (stoppedByUser || assistantMsg.status === 'error') {
            run.queuePaused = true
          } else if (!awaitingAnswer) {
            flushNextQueued(run)
          }
        }
      }
      // 清掉乐观徽章；成功路径的 loadSessions() 会拉到服务端真实数据，
      // 中止/出错路径靠这一步兜底，避免左栏一直显示"正在生成中..."
      if (streamSessionId) {
        // 被停止的轮次服务端仍会落盘，但 writeSession 往往晚于下面这次刷新：
        // 先标记保留这条，别让刚停止的会话从列表里消失
        if (stoppedByUser) pendingPersistIds.add(streamSessionId)
        clearGeneratingSession(streamSessionId)
      }
      // 刷新会话列表：并入仍在后台流的其它会话，并顺带清掉未落盘的幽灵条目
      loadSessions().then(() => {
        // 本地这轮的内容已经完整躺在缓冲里：把磁盘版本号记下来，外部变更检测
        // （refreshOpenSessionIfStale）才不会把同一条会话反复重拉。
        // 两个值都来自服务端，可安全比较；停止的轮次 writeSession 往往晚于这次
        // 刷新 —— 对不上就留给下一次外部事件再对账，不影响正确性。
        if (!streamSessionId) return
        const meta = sessions.value.find(s => s.sessionId === streamSessionId)
        const r = runs.get(streamSessionId)
        if (meta?.updatedAt && r && !r.isStreaming) r.loadedUpdatedAt = meta.updatedAt
      }).catch(() => {})
    }
  }

  /**
   * 重试失败的那一轮 —— 错误气泡里那颗「重试」（zen-ai-chat-ui 的 `retry` 事件）。
   *
   * 做法是**接着跑**（请求体 `resume: true`），不是把用户那句话重发一遍：
   * 失败十有八九发生在工具循环中途（比如第二轮请求超时），那时会话尾巴上是
   * "assistant(tool_calls) + 一批 tool 结果"，重发 user 会让模型看到两条同样的请求、
   * 还得把已经跑完的工具再跑一遍。服务端沿用它现有的会话状态，只把最后那次请求重来。
   *
   * 三条边界：
   *   · 只认**最后一轮** —— 服务端的会话状态就挂在这一轮尾巴上，
   *     重试中间的轮次要么重放不了、要么把后面的历史弄乱（库里那颗按钮按消息渲染，
   *     历史里若有旧错误气泡也会显示，这里明确挡掉并说明）。
   *   · 只认**内置 g ai** —— 外部 CLI 每轮都是新起一个进程，服务端手上没有
   *     中途状态可续（服务端也会回 ENGINE_NO_RETRY）。
   *   · 正在跑就不动（服务端另有同会话并发闸）。
   */
  async function retryTurn(message?: ChatMessage): Promise<boolean> {
    const run = activeRun.value
    if (!run || run.isStreaming) return false

    const lastAssistant = [...run.messages].reverse().find(m => m.role === 'assistant')
    const target = (message?.id ? run.messages.find(m => m.id === message.id) : null) || lastAssistant
    if (!target || target.role !== 'assistant') return false
    if (lastAssistant && target.id !== lastAssistant.id) {
      ElMessage.warning($t('@AGENT:只能重试最后一轮'))
      return false
    }

    // 续跑的对象是**服务端那条会话**：连 meta 都没回来过（例如"未配置模型"这种
    // 请求还没进循环就被挡掉的失败）就没有可续的会话，只能让用户重新发。
    if (!run.sessionId) {
      ElMessage.warning($t('@AGENT:这条会话还没在服务端建立，请重新发送消息'))
      return false
    }

    // 会话由哪个引擎跑以**会话**为准（引擎在会话建立时锁死，服务端会拦中途切换）；
    // 会话列表里还没有 meta 时退回这一轮自己记录的引擎，不借前台别的会话引擎。
    const sessionEngine = sessions.value.find(s => s.sessionId === run.sessionId)?.engine
      || run.lastSendOptions?.engine
    const engine = (sessionEngine || currentEngine.value) as AgentEngineId
    if (engine !== 'gai') {
      ElMessage.warning(isPeerEngineId(engine)
        ? $t('@AGENT:该会话由跨机器 g ai 运行，不支持重试上一轮，请重新发送')
        : $t('@AGENT:该会话由外部 CLI 引擎运行，不支持重试上一轮，请重新发送'))
      return false
    }

    // 回退到"这一轮开始前"：丢掉失败那次尝试吐的内容，保留已经跑过的工具块
    //（它们是这一轮真实干过的事，服务端的会话历史里也有）。
    target.content = ''
    target.reasoning = undefined
    target.reasoningStatus = undefined
    target.reasoningStartedAt = undefined
    target.reasoningEndedAt = undefined
    target.error = ''
    // 分段时间线按同一口径回退：丢掉失败那次吐的思考 / 正文，只保留工具段
    //（按当前开关重建 —— 用户可能是在失败之后才把「时间线合并」关掉的）。
    target.timeline = configStore.aiMergeTurnTimeline
      ? undefined
      : (target.toolCalls?.length
        ? [{ kind: 'tools', toolCalls: [...target.toolCalls] }]
        : [])
    target.status = 'pending'
    target.finishedAt = undefined
    // 用时也必须清掉：turn_done 那条有"已经有了就不覆盖"的保护，
    // 留着上一轮的值会让重试跑完的用时定格在失败那次上。
    if (target.meta) target.meta = { ...target.meta, durationMs: undefined, usage: undefined }

    run.nonce += 1
    const myNonce = run.nonce
    run.abortController = new AbortController()
    const myController = run.abortController
    run.pendingQuestion = null
    agentActivity.setAwaitingAnswer(run.sessionId || run.key, false)
    run.answeringQuestion = false
    run.isStreaming = true
    // 续跑同样从请求发出时起算静默（与 sendMessage 同一条口径）
    run.lastEventAt = Date.now()

    const turnToken = `${instanceId}:${run.key}:${myNonce}`
    agentActivity.begin(turnToken, run.sessionId || run.key)
    await runStream(run, myNonce, myController, target, turnToken, {
      sessionId: run.sessionId || '',
      // 服务端看到 resume 就不再压 user 消息，直接接着现有尾巴跑
      resume: true,
      // 沿用失败那一轮的项目目录（用户中间切了项目也不串到别的项目，复审 C1）
      cwd: run.lastSendOptions?.cwd || (configStore.currentDirectory || ''),
      engine,
      ...(run.lastSendOptions?.openFilePath ? { openFilePath: run.lastSendOptions.openFilePath } : {}),
      ...(run.lastSendOptions?.docNote ? { docNote: run.lastSendOptions.docNote } : {}),
      ...(run.lastSendOptions?.dirStatus?.length ? { dirStatus: run.lastSendOptions.dirStatus } : {}),
      ...(run.lastSendOptions?.dirSummary ? { dirSummary: run.lastSendOptions.dirSummary } : {}),
      ...(run.lastSendOptions?.fileSpace !== undefined ? { fileSpace: run.lastSendOptions.fileSpace } : {}),
      ...(run.lastSendOptions?.workspaceFocus?.path ? { workspaceFocus: run.lastSendOptions.workspaceFocus } : {}),
      ...(run.lastSendOptions?.allowDispatch
        ? {
          allowDispatch: true,
          dispatchExecutor: run.lastSendOptions.dispatchExecutor || '',
          dispatchUseDefaultPrompt: run.lastSendOptions.dispatchUseDefaultPrompt !== false
        }
        : {})
    })
    return true
  }

  async function answerQuestion(answers: string[]) {
    const run = activeRun.value
    const pending = run?.pendingQuestion
    const sessionId = run?.sessionId
    const values = (Array.isArray(answers) ? answers : [answers])
      .map(v => String(v ?? '').trim())
      .filter(Boolean)
    if (!run || !pending || !sessionId || !values.length || run.answeringQuestion) return false
    run.answeringQuestion = true
    try {
      const res = await fetch('/api/agent/respond', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sessionId,
          interactionId: pending.interactionId,
          // 单选发字符串、多选发数组；序列化成 JSON 数组字符串回喂模型是服务端的事
          answer: pending.multiple ? values : values[0],
        }),
      }).then(r => r.json())
      if (!res.success) throw new Error(res.error || $t('@AGENT:回答提交失败'))
      // 面板让位：留档由库从消息流里的 ask_user 工具调用还原（问题在 arguments、
      // 答案在 result），那块跟着对话滚；宿主这一侧不留状态
      run.pendingQuestion = null
      agentActivity.setAwaitingAnswer(run.sessionId || run.key, false)
      return true
    } catch (err: any) {
      ElMessage.error(err?.message || $t('@AGENT:回答提交失败'))
      return false
    } finally {
      run.answeringQuestion = false
    }
  }

  // ── 停止生成（只中止当前激活会话的流，其它后台会话不受影响） ──
  //
  // 本地 abort 只掐断"读流"，服务端那一轮其实不知情 —— 它唯一的感知是 socket 的
  // close 事件，走 dev 态 vite 代理时那段不一定传得下去。于是会出现"点了停止、
  // 界面已经显示已停止，再发却撞『该会话正在生成中』"：闸还被上一轮占着。
  // 这里补一条显式通知，让服务端真正 abort 这一轮并释放闸。
  //
  // 不 await、不看结果：停止按下去就该立刻生效，不能因为这条请求慢半拍让界面
  // 卡在"生成中"。keepalive 保证刷新/切走时也能发出去（服务端另有 3s 宽限兜底，
  // 见 sessionGate.requestSessionAbort）。
  function stop() {
    const run = activeRun.value
    if (!run) return
    // 按下停止的这一刻就把队列置暂停（不等流的收尾）：取消请求慢半拍或流被立即掐断时，
    // 队列也绝不会因任何随后的状态刷新自动发出（复审 A1）。只有「立即发送」解除它。
    if (run.queue.length > 0) run.queuePaused = true
    const sessionId = run.sessionId
    if (run.abortController) {
      run.abortController.abort()
      run.abortController = null
    }
    if (sessionId) {
      fetch('/api/agent/abort', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
        keepalive: true,
      }).catch(() => {})
    }
  }

  return {
    sessions,
    sessionsLoading,
    // 侧栏全文检索：检索态（喂给 buildConversationItems）、"请求在路上"（喂给 loading）、输入事件
    sessionSearch,
    sessionSearchLoading,
    onConversationSearchInput,
    currentSessionId,
    messages,
    // 展示用（正文本机图片路径已改写成会话图片端点）；「复制会话」导出请用上面的 messages
    displayMessages,
    isStreaming,
    // 本轮已经多久没有收到任何 SSE 事件（毫秒）；不在跑 → null。
    // 界面自己决定阈值 / 颜色（见 ChatSilenceBadge）—— 这里只给原始数字。
    silentMs,
    refreshOpenSessionIfStale,
    handleExternalSessionsChanged,
    sessionLoading,
    pendingQuestion,
    // 面板展示用：只有正在等回答时非空
    questionPanel,
    answeringQuestion,
    isSessionGenerating,
    // 当前会话是否在生成（含飞书 / peer / 定时任务的后台轮次）—— 输入框光圈动效读它
    currentSessionGenerating,
    // 上下文占用：当前会话最近一次请求的实测/估算值（服务端 measureContextUsage 的形状）
    contextUsage,
    // 组件库 ChatInput 的 `contextUsage` prop 形状（库不替你算，这里做翻译）
    inputContextUsage,
    // 排队：当前会话的队列（库 ChatInput 的 `queued` 形状）+ 暂停态 + 出队/移除/编辑取回
    queuedMessages,
    queuePaused,
    removeQueuedMessage,
    takeQueuedMessage,
    flushQueued,
    // 引擎选择：currentEngine 是"这次会用的"，isEngineLocked 决定选择器是否置灰
    currentEngine,
    pendingEngine,
    currentEngineModel,
    // 本会话最近一次自动切换模型的记录（null = 没切过）；驱动提示条 + 底部模型显示
    modelSwitchNotice,
    isEngineLocked,
    pickEngine,
    loadSessions,
    loadSession,
    deleteSession,
    renameSession,
    newSession,
    sendMessage,
    /** 当前会话的文件空间（'' = 不设定）与切换函数 */
    currentFileSpace,
    setCurrentFileSpace,
    // 重试失败的那一轮（组件库 ChatContainer 的 `retry` 事件 → 四个 g ai 对话入口共用）
    retryTurn,
    answerQuestion,
    stop
  }
}
