// g ai 会话 → 组件库 ConversationList 的映射。
// 「对话」Tab 的侧栏与文件空间里的对话面板共用同一份：
// 两处的标题兜底、时间格式、生成中徽标、来源角标与文案保持一致，不会各自漂移。
import { $t } from '@/lang/static'
import feishuIcon from '@/assets/icons/feishu.png'
import speakerIcon from '@/assets/icons/svg/speaker.svg'
import gAiIcon from '@/assets/icons/svg/g-ai.svg'
import type { ConversationItem, ConversationListLabels, FileSpaceOption, MessageMetaConfig, MessageRailConfig, SummaryConfig } from 'zen-ai-chat-ui'
import { fileSpaceDisplayFor } from '@/utils/agentFileSpaces'
import { BUILTIN_ENGINE_NAME, isPeerEngineId, peerIdOfEngine } from '@/utils/agentEngine'
import { EXECUTOR_ICON_SRC } from '@/utils/executorIcons'
import { resolveAvatar } from '@/utils/peerAvatar'
import { isTaskExecutorId, taskExecutorName } from '@/utils/taskExecutor'
import { cleanSessionTitle } from '@/utils/agentSessionTitle'

/** 会话条目左侧图标（库的 ConversationItem.icon；不传就是库内默认的对话气泡） */
type ConversationItemIcon = NonNullable<ConversationItem['icon']>

/** 侧栏 / 面板里那份会话（字段来自服务端 SessionMeta，允许本地乐观标记） */
export interface AgentSessionLike {
  sessionId: string
  title?: string
  updatedAt?: string
  messageCount?: number
  /** 本地乐观标记：本轮 SSE 还在跑（服务端尚未落盘） */
  isGenerating?: boolean
  source?: string
  model?: string
  /** 会话级文件空间（空 / 缺省 = 未设定） */
  fileSpace?: string
  /** 会话绑定的引擎：'gai'（缺省/老会话）| 外部执行器 id | 'peer:<id>' */
  engine?: string
  /** 服务端从首条用户消息剥离系统说明头后的正文（仅跨机器 / 飞书入站会话附带，可选） */
  cleanTitle?: string
}

/**
 * 会话时间（按**本地日历日**差，不按 24 小时滚动窗）：
 *   · 同一天（含未来几分钟的时间偏差）→ HH:mm
 *   · 昨天 → 昨天 HH:mm
 *   · 2~6 天前 → N天前
 *   · ≥7 天前：当年 → MM-DD，跨年 → YYYY-MM-DD
 * 用各自本地 0 点 new Date(y, m, d) 相减除以 86400000 四舍五入，避免「昨晚 21:09 距现在 16:56
 * 只差 19.8 小时，被算成 0 天前」这类跨午夜误判（也顺带免疫夏令时 23/25 小时一天）。
 */
export function formatSessionDate(iso?: string): string {
  if (!iso) return ''
  try {
    const d = new Date(iso)
    if (Number.isNaN(d.getTime())) return iso
    const now = new Date()
    const pad = (n: number) => String(n).padStart(2, '0')
    const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`
    const dayStart = (dt: Date) => new Date(dt.getFullYear(), dt.getMonth(), dt.getDate()).getTime()
    const days = Math.round((dayStart(now) - dayStart(d)) / 86400000)
    if (days <= 0) return time
    if (days === 1) return $t('@AGENT:昨天 {time}', { time })
    if (days < 7) return `${days}${$t('@AGENT:天前')}`
    const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`
  } catch {
    return iso
  }
}

/** 侧栏全文检索的单条命中（服务端 GET /api/agent/sessions/search 的一项） */
export interface ConversationSearchHit {
  /** 这条会话里检索词出现的总次数（服务端封顶 999） */
  count: number
  /** 命中处前后的一小段上下文，已压成一行；只在标题命中时为空 */
  snippet?: string
}

/**
 * 侧栏检索态。
 *
 * `hits === null` 表示**检索中**（请求还没回来）—— 此时列表清空、由调用方把
 * loading 打开，组件库会显示「加载会话中...」而不是「未找到匹配的会话」。
 *
 * `query` 存的是输入框里的**原文**（不 trim、不改大小写）：组件库拿它自己的
 * `d.value` 再对 title+searchText 筛一遍，两边必须是同一个串，否则正文命中的
 * 条目会被它自己筛掉。
 */
export interface ConversationSearchView {
  query: string
  hits: Map<string, ConversationSearchHit> | null
}

/**
 * 是不是组件库那枚「搜索会话」输入框（侧栏的 input 事件会冒泡到列表外层容器）。
 *
 * 判据用 `type === 'search'` 而不是 class：同一条会话里「重命名」也是 `<input>`，
 * 库给搜索框的是 `type="search"`、重命名的是 text。这是宿主与库之间唯一的 DOM 契约，
 * 库改了这里会静默失效（表现 = 搜索退回只搜标题/模型），升级库版本时顺手验一下。
 */
export function isConversationSearchInput(target: EventTarget | null): target is HTMLInputElement {
  const el = target as HTMLInputElement | null
  return !!el && el.tagName === 'INPUT' && el.type === 'search'
}

/** 飞书消息会话的标题前缀（见 peer/feishuRuntime.js 的 FEISHU_HUMAN_PREFIX） */
const FEISHU_TITLE_PREFIX = '〔飞书消息'
/** 跨机器提问会话的标题前缀（见 peer/core.js 的 buildPeerQuestionPrefix） */
const PEER_TITLE_PREFIX = '〔跨机器提问'

/**
 * 「音箱对话」的对端：小爱音箱的语音网关（xiaoai-gateway）提问时 from 填的是
 * `xiaoai-speaker`，会话标题里就是「…来自另一台机器「xiaoai-speaker」…」。
 * 这类会话不用通用的 🌐，单独给一枚音箱图标（用户要求）。
 */
const SPEAKER_PEER_RE = /xiaoai[\s_-]*speaker|^speaker$|小爱|音箱/i

function isSpeakerPeer(name: string): boolean {
  return !!name && SPEAKER_PEER_RE.test(name)
}

/**
 * 会话条目左侧图标（渠道类型优先于对端头像）：
 *   · 飞书消息 → 飞书图标
 *   · 小爱音箱 → 音箱图标（即使对端配了自定义头像也用音箱图标，一眼认出是音箱渠道）
 *   · 其余跨机器提问 → 那台对端自己的头像（「跨机器」里设的动物图 / 上传图 / emoji），
 *     拿不到（对端离线、老会话）回落通用 🌐
 *   · 其余会话 → 按绑定的引擎出品牌标（外部执行器用各自产品标；g ai 优先用用户
 *     在「跨机器」设置里设的本机头像，没设回落内置标；title 是产品名；认不出的
 *     engine 回落 undefined = 组件库默认气泡）
 */
export function conversationIconOf(
  session: AgentSessionLike,
  peerAvatars: Record<string, string> = {},
  gaiAvatar = ''
): ConversationItemIcon | undefined {
  const title = String(session.title || '')
  if (title.startsWith(FEISHU_TITLE_PREFIX)) {
    return { src: feishuIcon, title: $t('@AGENT:飞书消息') }
  }
  // 会话被重命名后标题前缀会消失，engine=peer:<id> 仍要按跨机器处理，不能退回 g ai 图标
  if (
    title.startsWith(PEER_TITLE_PREFIX) ||
    session.source === 'peer' ||
    isPeerEngineId(session.engine)
  ) {
    // peerName 优先取标题「来自另一台机器「…」」里的名字（兼容 /「([^」]+)」/ 提取不到时的兜底）
    const peerName = /来自另一台机器「([^」]+)」/.exec(title)?.[1]
      || /「([^」]+)」/.exec(title)?.[1]
      || ''
    // 会话被重命名后标题里的「昵称」就没了，但 engine 还是 peer:<对端 id> ——
    // 先按 id 查，再按昵称查；只按昵称查的话，重命名过的跨机器会话永远只剩一个 🌐
    // （用户反馈：会话列表里那条 hi 认不出是谁发的）。
    // 这张表里 id 与昵称都是键（见 composables/usePeers.ts）。
    const peerId = peerIdOfEngine(session.engine)
    // 小爱音箱的判断必须在头像分支之前：渠道类型优先于对端自定义头像
    if (isSpeakerPeer(peerName) || isSpeakerPeer(peerId)) {
      return { src: speakerIcon, title: $t('@AGENT:小爱音箱') }
    }
    const tip = peerName ? $t('@AGENT:来自 {name}', { name: peerName }) : $t('@AGENT:跨机器提问')
    const avatar = (peerId && peerAvatars[peerId]) || (peerName ? peerAvatars[peerName] : '')
    if (avatar) {
      const resolved = resolveAvatar(avatar)
      if (resolved.kind === 'image') return { src: resolved.src, title: tip }
      if (resolved.kind === 'text') return { text: resolved.text, title: tip }
    }
    return { text: '🌐', title: tip }
  }
  const engine = session.engine || 'gai'
  if (engine === 'gai') return { src: gaiAvatar || gAiIcon, title: BUILTIN_ENGINE_NAME }
  if (isTaskExecutorId(engine)) {
    return { src: EXECUTOR_ICON_SRC[engine], title: taskExecutorName(engine) }
  }
  return undefined
}

/** 会话来源筛选值：全部 / 本机 / 跨机器 / 飞书 */
export type SessionSourceFilter = 'all' | 'local' | 'peer' | 'feishu'

/** 来源分段控件的 4 个选项（labelKey 用字面量，便于 verify-i18n-keys.mjs 静态提取） */
export const SESSION_SOURCE_OPTIONS: ReadonlyArray<{ value: SessionSourceFilter; labelKey: string }> = [
  { value: 'all', labelKey: '@AGENT:全部' },
  { value: 'local', labelKey: '@AGENT:本机' },
  { value: 'peer', labelKey: '@AGENT:跨机器' },
  { value: 'feishu', labelKey: '@AGENT:飞书' },
]

/**
 * 按来源筛选会话（纯函数，与搜索框的 sessionSearch 叠加：先按来源过滤再交给 buildConversationItems）。
 * 分类口径（顺序不能换）：
 *   · 飞书：title 以 `〔飞书消息` 开头（飞书入站也带 source='peer'，必须先判飞书）
 *   · 跨机器：非飞书，且（source === 'peer' 或 engine 是 peer:<id> 或 title 以 `〔跨机器提问` 开头），含小爱音箱
 *   · 本机：其余
 */
export function filterSessionsBySource<T extends AgentSessionLike>(
  sessions: T[],
  source: SessionSourceFilter
): T[] {
  if (!source || source === 'all') return sessions.slice()
  return sessions.filter(s => {
    const title = String(s.title || '').trimStart()
    const isFeishu = title.startsWith(FEISHU_TITLE_PREFIX)
    if (source === 'feishu') return isFeishu
    const isPeer = !isFeishu && (
      s.source === 'peer'
      || isPeerEngineId(s.engine)
      || title.startsWith(PEER_TITLE_PREFIX)
    )
    if (source === 'peer') return isPeer
    return !isFeishu && !isPeer
  })
}

/** 会话列表数据：搜索/新建/重命名/删除的交互都在组件里，这里只映射字段 */
export function buildConversationItems(
  sessions: AgentSessionLike[],
  isSessionGenerating: (sessionId: string) => boolean,
  search?: ConversationSearchView | null,
  fileSpaces: FileSpaceOption[] = [],
  peerAvatars: Record<string, string> = {},
  gaiAvatar = ''
): ConversationItem[] {
  const items: ConversationItem[] = sessions.map(s => {
    const fileSpace = fileSpaceDisplayFor(s.fileSpace, fileSpaces)
    const icon = conversationIconOf(s, peerAvatars, gaiAvatar)
    const title = cleanSessionTitle(s.title, s.cleanTitle) || $t('@AGENT:无标题')
    return {
      id: s.sessionId,
      title,
      meta: `${formatSessionDate(s.updatedAt)} · ${s.messageCount ?? 0} ${$t('@AGENT:条')}`,
      ...(fileSpace ? { fileSpace } : {}),
      ...(icon ? { icon } : {}),
      generatingText:
        s.isGenerating || isSessionGenerating(s.sessionId) ? $t('@AGENT:正在生成中...') : '',
      // peer：另一台机器问过来的对话（不属于任何项目，见服务端 agentRoutes 的 peerAsk）。
      // 不给它一个角标，用户只会看到一条标题像问题的会话凭空出现、也不知道为什么每条
      // 项目里都有它。
      badge: s.source === 'cli' ? 'CLI' : s.source === 'peer' ? $t('@AGENT:远端') : '',
      // 展示标题剥掉了系统前缀，但原始 title（含「飞书」「跨机器」「来自另一台机器「xx」」）
      // 仍要参与库的本地过滤（库搜的是 title + ' ' + searchText），所以拼进 searchText。
      searchText: [s.title || '', s.cleanTitle || '', s.model || ''].filter(Boolean).join(' '),
    }
  })

  // 没在检索（或检索框是空串）→ 原样返回，组件库自己的本地过滤照旧按标题/模型走。
  if (!search) return items
  const query = search.query.trim() ? search.query : ''
  if (!query) return items
  // 检索中：清空列表（调用方同时把 loading 打开，见 ConversationSearchView 的注释）
  const hits = search.hits
  if (!hits) return []

  return items
    .filter(item => hits.has(item.id))
    .map(item => {
      const hit = hits.get(item.id)!
      const label = $t('@AGENT:命中 {n} 处', { n: hit.count })
      return {
        ...item,
        // 命中位置比时间有用得多：一条摘要 + 命中次数，时间是浏览时的信息、检索时不是
        meta: hit.snippet ? `${label} · ${hit.snippet}` : label,
        // 正文命中的会话，标题里往往没有这个词 —— 组件库还会拿输入框原串对
        // title+searchText 再筛一遍。把原串塞进 searchText（该字段"参与匹配但不展示"）
        // 等于告诉它"这条是服务端判定的命中，别再筛掉"。
        searchText: query,
      }
    })
}

/**
 * 会话列表文案（走 app 的 i18n）。
 *
 * 末两条是「收起 / 展开」：既是那两枚按钮的 title / aria-label，也是收起后收纳条上的
 * 竖排文字（库只认这一份文案，没有单独的短文案字段）—— 所以英文也刻意取得短
 * （"Collapse list"），长句子竖排下来会把收纳条撑出列外。
 */
export function agentConversationLabels(): Partial<ConversationListLabels> {
  return {
    newConversation: $t('@AGENT:新建会话'),
    searchPlaceholder: $t('@AGENT:搜索会话...'),
    empty: $t('@AGENT:暂无会话'),
    emptyHint: $t('@AGENT:点击上方按钮开始对话'),
    noResult: $t('@AGENT:未找到匹配的会话'),
    loading: $t('@AGENT:加载会话中...'),
    rename: $t('@AGENT:重命名'),
    delete: $t('@AGENT:删除'),
    untitled: $t('@AGENT:无标题'),
    collapse: $t('@AGENT:收起会话列表'),
    expand: $t('@AGENT:展开会话列表'),
  }
}

// 昵称与头像不再是常量：改由 composables/useAgentIdentity 提供（用户能在「跨机器」里
// 改昵称和头像，写死成 'g ai' + 固定图标就永远改不动了）。

/**
 * 消息侧边条（zen-ai-chat-ui 的 MessageRail）：对话流左边缘一列短横条，
 * **一轮问答一根**，条宽反映这一轮的篇幅；悬停浮出「提问 + 回答摘要」、点击跳到该轮提问。
 *
 * 库默认**关闭**（会话不长时它只是视觉噪音，要接入方显式打开）。这里统一打开：
 * g ai 的会话动辄几十轮、工作台一条任务也会攒出十几轮，正是它有用的场景。
 *
 * 五个对话容器（智能体页 / 主 Agent 控制台 / 编辑器 g ai 面板 / 常用目录弹窗 /
 * 工作台任务对话流）共用这一份 —— 各自写一份的后果不是"参数不一样"，而是**漏一处
 * 就那一页没有**（用户在截图里挨个指出来的就是这么回事）。
 * 只有 1 轮的对话库自己会隐藏（`bars.length > 1`），所以单轮场景无需另做判断。
 */
export const MESSAGE_RAIL_CONFIG: MessageRailConfig = { enable: true }

/**
 * 消息元信息行（zen-ai-chat-ui 的 MessageMeta）：与「g ai」同一行右端的「本轮用时」。
 *
 * 库默认**关闭**（它是新增的可见元素，默认打开会让既有布局多出一行）。这里统一打开：
 * 一轮 g ai 对话动辄跑几分钟（工具循环 + 长思考），"这轮跑了多久"是用户会盯着看的
 * 那个数 —— 流式期间由库按消息的 createdAt 实时跳，跑完用服务端给的 durationMs 定格
 * （见 useAgentChat 的 turn_done 分支）。
 *
 * 刻意的选择：
 *   · `visibility: 'hover'` —— 整行元信息（用时 / token 用量 / 结束时间）跟操作栏一样
 *     "悬停才淡入"：平时不占视线，鼠标移到这条消息上（或键盘聚焦）才出现。
 *     2026-12-27 用户指出"对话下边的消耗一直显示着、不是 hover 才显示" —— 之前是
 *     'always' 常显 + 只有 time 单列 hoverItems，tokens 挂在那里太抢眼，改回整行 hover。
 *     触摸设备（@media (hover: none)）上库会退化成常显，没有 hover 动作也看得到。
 *   · `items: ['duration', 'tokens', 'time']` —— 用时 + token 用量 + 对话结束时间。
 *     tokens 只读 provider 报回来的真实 usage（由服务端本轮累计并写入 turnTimings /
 *     turn_done，见 useAgentChat 的 meta.usage 映射）；没有 usage 的轮次库自己不渲染
 *     该项，不会留占位符。time 项只对 assistant 显示（showForUser 默认 false），
 *     取的是**对话结束时刻**（库取 message.finishedAt，没有才退回 createdAt）。
 *   · 不再单配 hoverItems —— visibility:'hover' 已经把整行（含 tokens / time）都按
 *     悬停管住了，再列单项是重复；用时项钉在头部是**位置**，显隐同样跟着整行走。
 *   · **位置：用时钉在气泡头部，token 用量 + 时间留在气泡下方操作栏那一行** ——
 *     操作栏左侧是复制/重新生成按钮，meta 行紧跟其右；只把 `.acu-meta-item.is-duration`
 *     绝对定位到气泡本体右上角（用户 2026-10-09 定的头部钉位），其余两项回到 footer
 *     的 inline flex 流里。定位基准得**钉住宽度**：库的 `.acu-bubble-main` 只给了
 *     max-width，是 shrink-to-fit 的 —— 内容一短，右缘就缩到名字旁边，用时会跟着跑到
 *     左边去（用户 2026-10-09 第二次截图）。四个容器各有一份同名规则，见 AgentView
 *     里的注释。
 *
 * 与 MESSAGE_RAIL_CONFIG 同一条约束：四个 g ai 对话容器（智能体页·对话 Tab / 主 Agent
 * 控制台 / 编辑器 g ai 面板 / 常用目录弹窗）共用这一份，漏一处就那一页没有。
 * 拿不到用时 / usage 的消息（老会话、没落盘的轮次）库那边什么都不显示，不会出现占位符。
 */
export const MESSAGE_META_CONFIG: MessageMetaConfig = {
  enable: true,
  items: ['duration', 'tokens', 'time'],
  visibility: 'hover',
}

/**
 * 提问面板文案（走 app 的 i18n）。
 *
 * 同一份文案喂两处：等回答时钉在输入框上方的可交互面板，以及答完之后留在
 * 消息流里的只读问答留档（库从 ask_user 工具调用还原，见库的 utils/askUser）。
 * 两处必须是同一套说法 —— 不然同一个面板在答前答后叫两个名字。
 */
export function agentQuestionLabels() {
  return {
    title: $t('@AGENT:等待你的回答'),
    placeholder: $t('@AGENT:输入回答'),
    submit: $t('@AGENT:提交回答'),
    answered: $t('@AGENT:已回答'),
    expand: $t('@AGENT:展开完整问答'),
    collapse: $t('@AGENT:收起完整问答'),
  }
}

/**
 * 文件改动清单文案（走 app 的 i18n）。
 *
 * 库从工具调用参数里解析出「这一轮改了哪些文件」，默认**挂在每条回复末尾**、标题行可折叠
 * （beta.35 起；之前是整段会话汇总到列表末尾）。想改回汇总口径就传
 * `file-changes-position="session"`，两种位置的折叠行为一致。
 * 点一行从右侧抽屉看 diff（行号 + 增删底色 + 语法高亮）。
 * 库的默认文案是中文，非中文界面要在这里覆盖 —— 与上面两份一样，一处定义、四个对话入口共用。
 */
export function agentFileChangeLabels() {
  return {
    title: $t('@AGENT:文件改动'),
    files: $t('@AGENT:个文件'),
    added: $t('@AGENT:新增行'),
    removed: $t('@AGENT:删除行'),
    expand: $t('@AGENT:查看改动'),
    collapse: $t('@AGENT:收起改动'),
    writeHint: $t('@AGENT:整体写入'),
    empty: $t('@AGENT:无可预览的差异'),
    close: $t('@AGENT:关闭'),
  }
}

/**
 * 阶段摘要展示配置（zen-ai-chat-ui 的 SummaryBlock，库默认文案是中文，这里按界面语言覆盖）。
 * 位置与折叠行为由库固定：工具调用下方、正式回答上方；最新一条展开，更早的折叠可点开。
 */
export function agentSummaryConfig(): SummaryConfig {
  return {
    labels: {
      title: $t('@AGENT:阶段摘要'),
      formatEarlier: (count: number) => $t('@AGENT:此前 {n} 条摘要', { n: count }),
      expand: $t('@AGENT:展开此前摘要'),
      collapse: $t('@AGENT:收起此前摘要'),
    },
  }
}

/**
 * 排队条带文案（走 app 的 i18n）。
 *
 * 与上面两份同一套路：四个 g ai 入口（智能体页 / 主 Agent 控制台 / 文件空间面板 /
 * 常用目录弹窗）与工作台的任务执行页共用这一份 —— 同一件事在五个地方显示成五种说法，
 * 比文案本身不好更要命。库的默认值是中文，这里逐字段覆盖成当前的界面语言。
 */
export function agentQueueLabels() {
  return {
    title: $t('@AGENT:排队中'),
    hint: $t('@AGENT:本轮结束后依次发送'),
    pausedHint: $t('@AGENT:已暂停，点「立即发送」继续'),
    send: $t('@AGENT:加入队列'),
    flush: $t('@AGENT:立即发送'),
    edit: $t('@AGENT:编辑'),
    remove: $t('@AGENT:移出队列'),
  }
}
