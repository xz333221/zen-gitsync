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
  智能体视图：顶部 Tab 切换「对话 / 定时任务 / Skill 广场 / MCP 广场 / 设置」。
  - 对话：左侧会话列表 + 右侧使用 zen-ai-chat-ui 的 ChatContainer 渲染对话
  - 两个广场：按来源展示可安装的 Skill / MCP，装到当前项目或 g ai 智能体
  - 设置：提示词设置（g ai 默认提示词 + 派发任务的提示词，见 AgentPromptSettings.vue）
  - SSE 流式：thinking + content + tool_call + tool_result
  - 会话持久化：后端自动保存到 ~/.zen-gitsync/agent-sessions/
-->
<script setup lang="ts">
import { ref, computed, watch, nextTick, onMounted, onBeforeUnmount, defineComponent, h } from 'vue'
import { $t } from '@/lang/static'
import { ElIcon } from 'element-plus'
import { LoaderCircle as Loading, TriangleAlert as Warning } from 'kubai-icons-vue/line'
import { ChatContainer, ConversationList } from 'zen-ai-chat-ui'
import type { ConversationItem, ConversationMoreAction, PresetQuestion, FileSpaceOption } from 'zen-ai-chat-ui'
import 'zen-ai-chat-ui/style.css'
import { useConfigStore } from '@/stores/configStore'
import { useGitStore } from '@/stores/gitStore'
import { useWorkspaceFocusStore } from '@/stores/workspaceFocus'
import { useChatModelOverrideStore } from '@/stores/chatModelOverride'
import { useToolsStore } from '@/stores/toolsStore'
import { useAgentActivityStore } from '@/stores/agentActivity'
import type { ProjectFocusMode } from '@/stores/workspaceFocus'
import { parseTaskReceipt, buildReceiptSummaryMarkdown, pathBasename, type TaskReceiptInfo } from '@/utils/taskReceipt'
import TaskReceiptActions from '@/components/TaskReceiptActions.vue'
import { useAgentChat, AGENT_UPLOAD_ACCEPT } from '@/composables/useAgentChat'
import { useSessionDrafts } from '@/composables/useSessionDrafts'
import {
  buildConversationItems,
  filterSessionsBySource,
  formatSessionDate,
  agentConversationLabels,
  agentQuestionLabels,
  agentQueueLabels,
  agentFileChangeLabels,
  agentSummaryConfig,
  MESSAGE_RAIL_CONFIG,
  MESSAGE_META_CONFIG,
  SESSION_SOURCE_OPTIONS,
  type SessionSourceFilter,
  type AgentSessionLike,
} from '@/utils/agentConversations'
import { cleanSessionTitle } from '@/utils/agentSessionTitle'
import { useAgentIdentity } from '@/composables/useAgentIdentity'
import { useAssistantIdentity } from '@/composables/useAssistantIdentity'
import { usePeerAvatars } from '@/composables/usePeers'
import { useAgentFileSpaces, agentFileSpaceLabels } from '@/utils/agentFileSpaces'
import { resolveAgentPresets, type AgentPresetPrompt } from '@/utils/agentPresets'
import { subscribeScheduleEvents } from '@/utils/scheduleApi'
import { subscribeAgentSessionEvents } from '@/utils/agentSessionEvents'
import { agentEngineName, isExternalAgentEngine, type AgentEngineId } from '@/utils/agentEngine'
import { modelLogoUrlForModel, providerLogoUrlForBaseURL, providerNameForBaseURL } from '@/utils/providerLogo'
import { useNarrowPane } from '@/composables/useNarrowPane'
import { useConvListCollapse } from '@/composables/useConvListCollapse'
import MarketplacePanel from '@/components/MarketplacePanel.vue'
import SchedulePanel from '@/components/SchedulePanel.vue'
import AgentPromptSettings from '@/components/AgentPromptSettings.vue'
import DispatchSettings from '@/components/DispatchSettings.vue'
import AgentEngineSelector from '@/components/AgentEngineSelector.vue'
import TaskExecutorPicker from '@/components/TaskExecutorPicker.vue'
import { useTaskExecutorSelection } from '@/composables/useTaskExecutorSelection'
import { taskExecutorName } from '@/utils/taskExecutor'
import { copyAgentSession } from '@/utils/agentSessionCopy'
import ChatSilenceBadge from '@/components/ChatSilenceBadge.vue'

const props = defineProps<{
  /**
   * dock 传入：编辑器当前激活文件路径（绝对或相对都行，服务端会归一化）。
   * 整合前这是 EditorAgentPanel 的 activeFilePath —— 文件空间的对话靠它把
   * 「当前打开的文档」带给模型；入口收拢到右下角 dock 后由这里接管。
   */
  contextFilePath?: string
  /** 当前激活文件名（只用于输入区那张上下文小卡） */
  contextFileName?: string
  /**
   * 视图级补充上下文说明（如思维导图视图的「你在导图视图 + 当前打开的导图是 X」）。
   * 与 openFilePath 一起随每轮请求注入（docNote）—— 导图文件常在项目根之外，
   * openFilePath 那条注入会被服务端按「项目外」丢掉，文本说明才是可靠通道。
   * 用户点掉上下文卡（✕）时一并停止注入，语义同「移除一个附件」。
   */
  contextNote?: string
  /**
   * 强制窄屏单页（会话列表页 ↔ 对话页），压过 ResizeObserver 的实测宽度。
   *
   * 2026-11-02 起 dock **不再传**它：面板默认宽度提到 860~1240，扣掉 280 的会话列后
   * 聊天区仍有 ≥580，默认就进两栏（用户要的是「一打开就能看到左边的对话列表」）。
   * 能力保留 —— 把 AgentView 塞进已知很窄、又不想等测量的容器时还能用。
   *
   * 历史坑（别再退回那套）：旧面板宽 560~1120，按 680 阈值自动折行会出现
   * 「窗口变大、聊天区反而变窄」的区间（691px 面板 → 侧栏 + 聊天只剩 411，
   * 比 560 单页还挤），当年才用 forceNarrow 把 dock 钉成恒单页。
   * 这次是靠**把面板调宽**消掉那个区间，而不是禁用两栏。
   */
  forceNarrow?: boolean
  /**
   * 当前所在板块（App 的 activeView：git / console / editor / monitor …）。
   *
   * 只影响欢迎页那组预设提示词 —— 同一个浮窗在任何板块都能唤起，但"查看项目结构"
   * 摆在「系统运行状态」页就很突兀，那一刻用户想问的是 CPU / 内存 / 端口。
   * 用户在设置里自定义过预设时这条不起作用（自定义是全局一份明确的用户意图）。
   */
  view?: string
}>()

const configStore = useConfigStore()
const gitStore = useGitStore()
// 派发执行器：配了优先级就按链上第一个"已安装"的算（ui.dispatchExecutorPriority），
// 否则沿用与工作台指令栏 / 看板卡片共用的那份全局选择（ui.lastTaskExecutor）。
const { dispatchTarget, hasPriority, priority, noExecutorInstalled } = useTaskExecutorSelection()
// 底栏只读态的 title：把整条链摊开，面板窄的时候不至于挤成一行
const priorityChainTitle = computed(() =>
  priority.value.map(id => taskExecutorName(id)).join(' → ')
)

// ── 从派发栏直达「助手设置 → 派发设置」──────────────────────────────
// 底栏那句 hint 原来写死"去「设置」里调整"，用户得自己去翻 Tab（而且根本不知道
// 要翻到哪一块）。2026-12-31 改成可点的链接：切到设置 tab，等面板挂载后把
// 「派发设置」那块（.dps）滚进视口并短暂高亮一下，给一个"到了"的反馈。
// 注意设置面板是 v-if 挂载的，必须 nextTick + 帧稳定后才能量到 .dps 的位置。
const dispatchHighlight = ref(false)
let dispatchHighlightTimer: number | null = null
async function openDispatchSettings() {
  activeTab.value = 'settings'
  await nextTick()
  await new Promise<void>(resolve => requestAnimationFrame(() => resolve()))
  // 刚切过来时面板可能还在加载（.aps 已挂但 .dps 还没渲染出高度）——
  // 用 rAF 再等一帧，随即滚动；找不到节点就只切 tab，不报错。
  const root = rootRef.value
  const dps = root?.querySelector('.dps') as HTMLElement | null
  if (dps) {
    dps.scrollIntoView({ block: 'start', behavior: 'smooth' })
    dispatchHighlight.value = true
    if (dispatchHighlightTimer !== null) window.clearTimeout(dispatchHighlightTimer)
    dispatchHighlightTimer = window.setTimeout(() => {
      dispatchHighlight.value = false
      dispatchHighlightTimer = null
    }, 1600)
  }
}
onBeforeUnmount(() => {
  if (dispatchHighlightTimer !== null) {
    window.clearTimeout(dispatchHighlightTimer)
    dispatchHighlightTimer = null
  }
})

// ── 面板宽度：够窄就把「会话列表」和「对话」折成两个页面 ──────────
// 量的是这个视图容器自己的宽度（窄屏下拖动侧栏 / 分屏都会变；视口宽度反映不了）。
const rootRef = ref<HTMLElement | null>(null)
const { width, narrow: measuredNarrow } = useNarrowPane(rootRef)
// 显式强制优先于实测值（见 props.forceNarrow 的注释）
const narrow = computed(() => props.forceNarrow === true || measuredNarrow.value)
/**
 * Tab 行至少这么宽才摆「静默 x 秒」。量的是**聊天区**宽度（两栏时已扣掉会话列）。
 *
 * 这一行已经站着五个 Tab + 引擎选择器 + 复制按钮；再加一枚 ~90px 的徽标，
 * 900px 以下 Tab 文字就会被压得折行（导航条突然长高一倍，比少一条提示更糟）。
 */
const TABS_SILENCE_MIN_WIDTH = 900
/**
 * 再窄就把 Tab 行压成「图标 + tooltip」紧凑态：5 个文字 tab + 引擎选择器 + 复制按钮
 * 在 640px 以下放不下（文字会被压折行，导航条突然长高一倍）。
 */
const TABS_COMPACT_MAX_WIDTH = 640
/** 窄屏下的当前页。宽屏两栏并排时用不到它 */
const chatPage = ref<'list' | 'chat'>('chat')

// ── 顶部 Tab ─────────────────────────────────────────────
// 会话列表只在「对话」Tab 显示 —— 广场/定时任务/设置占满宽度更好浏览;
// 两个广场共用一个 MarketplacePanel 实例,切类型时组件内部自己重拉数据。
type AgentTab = 'chat' | 'schedule' | 'skill' | 'mcp' | 'settings'
const activeTab = ref<AgentTab>('chat')
const marketplaceType = computed(() => (activeTab.value === 'mcp' ? 'mcp' : 'skill'))

/** Tabler 图标（MIT）→ el-icon 可消费的组件（tabs 数组原来直接放 EP 图标组件，
 *  换成官方线稿后保持同一形态：`<component :is="tab.icon" />` 不用动） */
const tablerIcon = (...paths: string[]) => defineComponent({
  render: () => h('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  }, paths.map((d) => h('path', { d }))),
})

const tabs = computed(() => [
  { id: 'chat' as const, label: $t('@AGENT:对话'), icon: tablerIcon(
    'M12 11v.01', 'M8 11v.01', 'M16 11v.01',
    'M18 4a3 3 0 0 1 3 3v8a3 3 0 0 1-3 3h-5l-5 3v-3h-2a3 3 0 0 1-3-3v-8a3 3 0 0 1 3-3l12 0',
  ) },
  { id: 'schedule' as const, label: $t('@AGENT:定时任务'), icon: tablerIcon(
    'M5 13a7 7 0 1 0 14 0a7 7 0 0 0-14 0', 'M14.5 10.5l-2.5 2.5', 'M17 8l1-1', 'M14 3h-4',
  ) },
  { id: 'skill' as const, label: $t('@AGENT:Skill 广场'), icon: tablerIcon(
    'M6.331 8h11.339a2 2 0 0 1 1.977 2.304l-1.255 8.152a3 3 0 0 1-2.966 2.544h-6.852a3 3 0 0 1-2.965-2.544l-1.255-8.152a2 2 0 0 1 1.977-2.304',
    'M9 11v-5a3 3 0 0 1 6 0v5',
  ) },
  { id: 'mcp' as const, label: $t('@AGENT:MCP 广场'), icon: tablerIcon(
    'M7 12l5 5l-1.5 1.5a3.536 3.536 0 1 1-5-5l1.5-1.5', 'M17 12l-5-5l1.5-1.5a3.536 3.536 0 1 1 5 5l-1.5 1.5',
    'M3 21l2.5-2.5', 'M18.5 5.5l2.5-2.5', 'M10 11l-2 2', 'M13 14l-2 2',
  ) },
  // 「助手设置」放最后：它是配置项，不是日常入口（2026-12-31 从「设置」改名：
  // 右上角齿轮已叫「设置」（全局 7 个 tab），这里只放助手相关内容 —— 提示词、
  // 派发设置、跨机器、模型中心连接，见 AgentPromptSettings.vue —— 两个「设置」
  // 并排出现时用户分不清哪个管全局、哪个管助手）。
  { id: 'settings' as const, label: $t('@AGENT:助手设置'), icon: tablerIcon(
    'M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37c1 .608 2.296.07 2.572-1.065',
    'M9 12a3 3 0 1 0 6 0a3 3 0 0 0-6 0',
  ) },
])

const {
  sessions,
  sessionsLoading,
  // 全文检索（正文在服务端）：检索态喂给列表映射、"请求在路上"喂给 loading、输入事件绑在列表外层
  sessionSearch,
  sessionSearchLoading,
  onConversationSearchInput,
  currentSessionId,
  messages,
  // 文件空间：当前会话选定的工作区（'' = 不设定，由 Agent 自行查找）+ 切换函数
  currentFileSpace,
  setCurrentFileSpace,
  // 展示用：正文里嵌的本机图片路径已改写成会话图片端点（见 useAgentChat 的注释）。
  // 「复制会话」那边仍传原始 messages —— 导出要的是模型写的原文，不是端点 URL。
  displayMessages,
  isStreaming,
  sessionLoading,
  loadSessions,
  loadSession,
  deleteSession,
  renameSession,
  newSession,
  sendMessage,
  retryTurn,
  questionPanel,
  answeringQuestion,
  answerQuestion,
  isSessionGenerating,
  // 输入框光圈动效的判定：含飞书 / peer / 定时任务在服务端后台跑的那一轮
  // （口径与左栏「正在生成中...」徽标一致，见 useAgentChat 里的注释）
  currentSessionGenerating,
  currentEngine,
  pendingEngine,
  currentEngineModel,
  // 本会话最近一次「主模型失败 → 自动切换到备用模型」的记录；提示条 / 模型片 / footer 都读它
  modelSwitchNotice,
  isEngineLocked,
  pickEngine,
  stop,
  inputContextUsage,
  queuedMessages,
  queuePaused,
  removeQueuedMessage,
  takeQueuedMessage,
  flushQueued,
  // 本轮静默时长（毫秒）；头部那枚「静默 x 秒」读它，口径见 ChatSilenceBadge
  silentMs,
  // 外部写入（任务完成通知的后台轮次 / 远端 peer）的事件入口：拉列表 + 静默刷新当前会话
  handleExternalSessionsChanged
} = useAgentChat()

// ── 引擎选择 ──────────────────────────────────────────────
// 展示哪个：已有会话显示它自己的引擎，没有会话显示"下次新建会用哪个"。
// 下拉本体、可用性映射、未安装→安装弹窗都收口在 AgentEngineSelector 里
//（文件空间 g ai 面板同一处消费，免得同一套实现抄两遍）。
const displayEngine = computed(() => (isEngineLocked.value ? currentEngine.value : pendingEngine.value))
/** 外部 CLI 引擎没有内置 dispatch_task，派发走 g mcp（服务端会把调用方式写进提示词） */
const usesMcpDispatch = computed(() => displayEngine.value !== 'gai')

function handleEngineSelect(id: AgentEngineId) {
  // 已落盘的会话不允许中途换引擎（服务端也会拦），要换必须新建会话
  if (isEngineLocked.value) return
  pickEngine(id)
}

// ── 主题 ──────────────────────────────────────────────────
const chatTheme = computed(() => configStore.resolvedTheme)

// ── 模型选择（g ai 与外部引擎共用一个下拉） ────────────────
// · 内置 g ai：每轮请求都带 model 字段，服务端按它挑模型（不走网关也能选）。
// · 外部 CLI（目前是 claude）：模型中心网关可用时，服务端注入 ANTHROPIC_* env 打到网关，
//   模型可以按引擎单独选。
// 选项来自 configStore.models（显示 name，值用 model），下拉里顺带标出供应商名与
// 供应商 logo（按模型的 baseURL 认，见 utils/providerLogo）。
// 选择持久化在 config.json 的 ui.externalEngineModels（key = 引擎 id，g ai 记在 'gai'）。
const isGaiEngine = computed(() => displayEngine.value === 'gai')
/**
 * 「跟随 CLI 自带模型」的哨兵值：外部 CLI 本来就有自己的模型配置（登录态 / config 文件），
 * 选这一项表示**不注入模型中心网关**，让 CLI 跑它自己的模型。
 * 与后端 executorGateway.js 的 FOLLOW_OWN_MODEL 同一字面量，改动要同步。
 */
const FOLLOW_OWN_MODEL = '__cli_own__'
const externalGatewayReady = computed(() =>
  isExternalAgentEngine(displayEngine.value) && configStore.modelHubAvailable === true
)
/** 这个引擎能不能选模型：g ai 恒可；外部引擎要模型中心网关可用 */
const modelPickerReady = computed(() => isGaiEngine.value || externalGatewayReady.value)
// 「跟随 CLI 自带模型」时这个 CLI 实际在用什么模型：读它自己的配置 / 最近使用
// （后端 executorModels.js 已按各家 CLI 的格式探测好，工作台那边消费的是同一份数据）。
// 还没拉回来是空串，CLI 没在配置里写模型是「未在配置中指定」—— 都不猜。
const toolsStore = useToolsStore()
const ownCliModelText = computed(() =>
  isGaiEngine.value ? '' : toolsStore.executorModelText(displayEngine.value)
)
const ownCliModelDetail = computed(() =>
  isGaiEngine.value ? '' : toolsStore.executorModelDetail(displayEngine.value)
)
/** 「跟随 CLI 自带模型」的显示文案：探到模型就把它摆出来，没探到才退回原文案 */
const ownCliTriggerLabel = computed(() =>
  ownCliModelText.value
    ? $t('@AGENT:自带 · {name}', { name: ownCliModelText.value })
    : $t('@AGENT:跟随 CLI 自带模型')
)
// 切到外部引擎时顺手拉一次（store 有 10 分钟 TTL + 并发去重，不会打多余请求）
watch(
  () => (isGaiEngine.value ? '' : displayEngine.value),
  (engine) => { if (engine) void toolsStore.fetchExecutorModels() },
  { immediate: true }
)
const externalModelOptions = computed(() => {
  const seen = new Set<string>()
  const out: { id: string; value: string; label: string; provider: string; logo: string; familyLogo: string; ownCli?: boolean; ownModel?: string; ownModelDetail?: string }[] = []
  // 外部 CLI 自带模型配置：给一条「跟随 CLI 自带模型」的选项（g ai 没有自带模型，不给）。
  // 选它 = 不注入模型中心网关（后端 FOLLOW_OWN_MODEL），不能用「空值」表示 —— 空值在后端
  // 是「没指定 → 回落默认模型」的老口径，所以用一个哨兵字符串。
  if (!isGaiEngine.value) {
    out.push({
      id: FOLLOW_OWN_MODEL,
      value: FOLLOW_OWN_MODEL,
      label: $t('@AGENT:跟随 CLI 自带模型'),
      provider: $t('@AGENT:不注入模型中心'),
      logo: '',
      familyLogo: '',
      ownCli: true,
      // 这个 CLI 自己配置的模型（探到才有值；下拉行里把它显示出来）
      ownModel: ownCliModelText.value,
      ownModelDetail: ownCliModelDetail.value,
    })
  }
  const models = configStore.models || []
  for (let index = 0; index < models.length; index += 1) {
    const m: any = models[index]
    const value = String(m?.model || '').trim()
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = String(m?.name || value)
    out.push({
      // 与后端 aiModelStore 的 stringIdOf 同一口径：连通性检测结果按这个 key 缓存
      id: String(m?.id || '').trim() || `${String(m?.baseURL || '').trim()}|${value}|${index}`,
      value,
      label,
      provider: providerNameForBaseURL(m?.baseURL),
      logo: providerLogoUrlForBaseURL(m?.baseURL, chatTheme.value),
      familyLogo:
        modelLogoUrlForModel(label, m?.baseURL, chatTheme.value)
        || modelLogoUrlForModel(value, m?.baseURL, chatTheme.value),
    })
  }
  return out
})
const defaultModelValue = computed(() => {
  const models = configStore.models || []
  const m = models.find((x: any) => x.isDefault) || models[0]
  return String(m?.model || '').trim()
})
const externalModelSelection = computed(() => {
  const opts = externalModelOptions.value
  const has = (v: unknown) => typeof v === 'string' && opts.some(o => o.value === v)
  // 已落盘的外部引擎会话：引擎锁死，显示它自己落定的模型（续聊沿用同一个）
  // g ai 会话允许中途换模型（每轮请求都带 model），不走这条锁定分支
  if (isEngineLocked.value && !isGaiEngine.value && has(currentEngineModel.value)) {
    return currentEngineModel.value
  }
  const saved = configStore.ui?.externalEngineModels?.[String(displayEngine.value || '')]
  if (has(saved)) return saved as string
  if (has(defaultModelValue.value)) return defaultModelValue.value
  return opts[0]?.value || ''
})
const showExternalModelPicker = computed(() =>
  modelPickerReady.value && externalModelOptions.value.length > 0
)
function onExternalModelSelect(value: string) {
  const engine = displayEngine.value
  if (!value) return
  // 外部引擎落盘后模型锁死（续聊沿用）；g ai 会话允许中途换模型
  if (isEngineLocked.value && !isGaiEngine.value) return
  if (!isGaiEngine.value && !isExternalAgentEngine(engine)) return
  // 用户手动改选模型：上一条「已自动切换」的提示（提示条 + footer 覆盖）就此作废
  modelSwitchNotice.value = null
  const save = (configStore as any).setExternalEngineModel
  if (typeof save === 'function') {
    void save.call(configStore, engine, value)
    return
  }
  if (configStore.ui) {
    configStore.ui.externalEngineModels = {
      ...(configStore.ui.externalEngineModels || {}),
      [engine]: value,
    }
  }
}

// ── 下拉选项的连通性 / 延迟 ────────────────────────────────
// 设置 → AI 模型配置（SavedModelList）测过之后，后端按模型 id 缓存最近一次结果；
// 打开下拉时先读缓存，未检测或超过 5 分钟的再按需补测（限并发，避免打爆限流），
// 结果逐条回填到选项上。
type ModelHealthStatus = {
  ok: boolean
  latencyMs: number | null
  message?: string
  testedAt?: number
}
const MODEL_HEALTH_FRESH_MS = 5 * 60 * 1000
const MODEL_HEALTH_CONCURRENCY = 4
const modelHealth = ref<Record<string, ModelHealthStatus>>({})
const modelProbing = ref<Record<string, boolean>>({})
const modelHealthProbes = new Map<string, Promise<void>>()

function normalizeModelHealth(raw: any): ModelHealthStatus | null {
  if (!raw || typeof raw !== 'object') return null
  const latency = Number(raw.latencyMs)
  const testedAt = Number(raw.testedAt)
  return {
    ok: Boolean(raw.ok),
    latencyMs: raw.latencyMs != null && Number.isFinite(latency) ? latency : null,
    message: typeof raw.message === 'string' ? raw.message : '',
    testedAt: Number.isFinite(testedAt) ? testedAt : undefined,
  }
}

function setModelHealth(key: string, status: ModelHealthStatus) {
  const prev = modelHealth.value[key]
  // 并发测试时别让更旧的结果盖掉更新的那条
  if (prev?.testedAt && status.testedAt && prev.testedAt > status.testedAt) return
  modelHealth.value = { ...modelHealth.value, [key]: status }
}

function isModelHealthFresh(status?: ModelHealthStatus): boolean {
  if (!status?.testedAt) return false
  return Date.now() - status.testedAt < MODEL_HEALTH_FRESH_MS
}

function formatModelLatency(ms: number | null | undefined): string {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return ''
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms)}ms`
}

function modelHealthView(id: string) {
  if (modelProbing.value[id]) {
    return { text: $t('@AGENT:检测中'), latency: '', title: $t('@AGENT:检测中') }
  }
  const status = modelHealth.value[id]
  if (!status) {
    return { text: $t('@AGENT:未检测'), latency: '', title: $t('@AGENT:未检测') }
  }
  const verdict = status.ok ? $t('@AGENT:已连通') : $t('@AGENT:未连通')
  const latency = formatModelLatency(status.latencyMs)
  const titleParts = [verdict]
  if (latency) titleParts.push(latency)
  if (!status.ok && status.message) titleParts.push(status.message)
  return {
    text: verdict,
    latency,
    title: titleParts.join(' · '),
  }
}
/** 连通状态对应的库内状态点级别（外观由组件库画） */
function modelHealthLevel(id: string): 'ok' | 'fail' | 'probing' | 'idle' {
  if (modelProbing.value[id]) return 'probing'
  const status = modelHealth.value[id]
  if (!status) return 'idle'
  return status.ok ? 'ok' : 'fail'
}

function probeModelHealth(key: string): Promise<void> {
  const existing = modelHealthProbes.get(key)
  if (existing) return existing
  modelProbing.value = { ...modelProbing.value, [key]: true }
  const task = (async () => {
    try {
      const res = await fetch(`/api/ai-model/models/${encodeURIComponent(key)}/test`, { method: 'POST' })
      const data = await res.json().catch(() => null)
      if (!res.ok || !data) {
        setModelHealth(key, { ok: false, latencyMs: null, message: '检测失败', testedAt: Date.now() })
        return
      }
      const status = normalizeModelHealth(data)
      if (status) setModelHealth(key, status)
    } catch (err) {
      setModelHealth(key, {
        ok: false,
        latencyMs: null,
        message: (err as any)?.message || '检测失败',
        testedAt: Date.now(),
      })
    } finally {
      modelHealthProbes.delete(key)
      const next = { ...modelProbing.value }
      delete next[key]
      modelProbing.value = next
    }
  })()
  modelHealthProbes.set(key, task)
  return task
}

async function refreshModelHealth() {
  const seen = new Set<string>()
  const targets: string[] = []
  for (const opt of externalModelOptions.value) {
    if (opt.ownCli) continue
    if (seen.has(opt.value)) continue
    seen.add(opt.value)
    targets.push(opt.id)
  }
  if (!targets.length) return
  try {
    const res = await fetch('/api/ai-model/models/status')
    if (res.ok) {
      const data = await res.json().catch(() => null)
      const statuses = data && typeof data.statuses === 'object' && data.statuses ? data.statuses : {}
      for (const [key, raw] of Object.entries(statuses)) {
        const status = normalizeModelHealth(raw)
        if (status) setModelHealth(key, status)
      }
    }
  } catch {
    // 取不到缓存就按未检测处理，继续走补测
  }
  const pending = targets.filter(key => !modelHealthProbes.has(key) && !isModelHealthFresh(modelHealth.value[key]))
  let cursor = 0
  const worker = async () => {
    while (cursor < pending.length) {
      const key = pending[cursor]
      cursor += 1
      await probeModelHealth(key)
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(MODEL_HEALTH_CONCURRENCY, pending.length) }, () => worker())
  )
}

function onModelDropdownVisible(visible: boolean) {
  if (visible) {
    void refreshModelHealth()
    // 打开下拉时强刷一次「CLI 自带模型」（用户可能刚改过 CLI 的配置）——
    // 只读几个小文件，比让用户对着旧模型名困惑划算
    void toolsStore.fetchExecutorModels(true)
  }
}
/** 发送时带给服务端的 model 字段（选不了模型时不带，保持旧请求体） */
const sendModelOption = computed(() => (
  showExternalModelPicker.value && externalModelSelection.value
    ? { model: externalModelSelection.value }
    : {}
))

// ── 输入框工具条上的「分支 + 模型」展示片 ──────────────────
// 与工作台 g ai 面板（AgentChatSurface）、App.vue 底栏同一口径：
// 分支读 gitStore.currentBranch（App 首次加载已强制拉取，切目录时 DirectorySelector 会刷新），
// 模型：选得了模型时（g ai / 外部引擎 + 网关）显示选中的那个，否则读设置里标了「默认」的那一条，
// 让用户一眼知道这轮是谁在跑；读不到就传 undefined —— 工具条那一片不渲染，
// 不显示"未知"占位（库的 prop 默认空串同样不渲染）。
// 本会话模型被自动切换过（主模型失败 → 服务端换备用模型继续）：
// 实际在用的是那个备用模型 —— 它就是 configStore.models 里 model 字段对得上的那条。
// g ai 专用；外部 CLI 会话的模型是锁死的，不走这条。
const switchedModel = computed(() => {
  if (!isGaiEngine.value) return null
  const n = modelSwitchNotice.value
  if (!n?.toModel) return null
  const models = configStore.models || []
  return models.find((x: any) => String(x?.model || '').trim() === n.toModel && String(x?.name || '').trim() === n.to)
    || models.find((x: any) => String(x?.model || '').trim() === n.toModel)
    || null
})
const switchedModelLabel = computed(() => {
  if (!isGaiEngine.value || !modelSwitchNotice.value) return ''
  const m: any = switchedModel.value
  return String(m?.name || m?.model || modelSwitchNotice.value.to || '')
})
// 底栏（App.vue footer）不知道对话里切了模型 —— 通过 store 告诉它「现在实际在用的是谁」；
// 切会话 / 新建会话 / 手动改选模型后清掉，footer 回到「默认模型」。
const chatModelOverrideStore = useChatModelOverrideStore()
watch(
  () => {
    const label = switchedModelLabel.value
    if (!label) return null
    const m: any = switchedModel.value
    return {
      label,
      model: String(m?.model || modelSwitchNotice.value?.toModel || ''),
      baseURL: String(m?.baseURL || ''),
    }
  },
  (v) => { if (v) chatModelOverrideStore.set(v); else chatModelOverrideStore.clear() },
  { immediate: true }
)
onBeforeUnmount(() => chatModelOverrideStore.clear())

const inputModel = computed(() => {
  // 模型被自动切换过：模型片显示**实际在用的那个**（不再是原来选的 / 默认的）
  if (switchedModel.value) return switchedModel.value
  if (showExternalModelPicker.value) {
    const value = externalModelSelection.value
    // 选了「跟随 CLI 自带模型」：模型片显示这条（探到 CLI 自己的模型就把它带出来），
    // 不冒充成某个模型中心的模型
    if (value === FOLLOW_OWN_MODEL) {
      return { name: ownCliTriggerLabel.value, model: FOLLOW_OWN_MODEL, baseURL: '' } as any
    }
    const chosen = (configStore.models || []).find((x: any) => String(x?.model || '').trim() === value)
    if (chosen) return chosen
  }
  return configStore.models.find((x: any) => x.isDefault)
})
const inputModelName = computed(() => {
  const m = inputModel.value
  if (!m) return ''
  const name = m.name || m.model || ''
  // 实际模型不是用户原来选的那个：加个「自动切换」标注，一眼看得出来被换了
  return switchedModel.value ? $t('@AGENT:{name}（自动切换）', { name }) : name
})
// 模型片左侧的服务商品牌标：按模型的接口地址认（与底栏「默认模型」同一份映射）。
// 认不出返回空串 → 组件回落成通用星标，不会留个破图。
const inputModelIcon = computed(() =>
  providerLogoUrlForBaseURL(inputModel.value?.baseURL, chatTheme.value)
)
// 模型选择器由组件库（zen-ai-chat-ui）内置：宿主只传 options / 选中值 / 禁用态，
// 触发器胶囊、下拉面板、ellipsis、键盘与点击外部关闭、状态点全部归库管 —— 宿主不再
// 往工具条 DOM 里插锚点，也不再画 el-select。
// · 平时只传 modelValue，触发器文案由库按选中 option 的 label 显示；
// · 模型被自动切换过（实际在用的不是选中的那个）时传 model 文案覆盖，显示实际模型并标注；
// · 选不了模型（外部引擎且模型中心网关不可用）时不传 modelOptions，回退库的只读模型牌。
const inputModelProp = computed(() => {
  if (!showExternalModelPicker.value) return inputModelName.value
  if (switchedModel.value && switchedModelLabel.value) {
    return $t('@AGENT:{name}（自动切换）', { name: switchedModelLabel.value })
  }
  return ''
})
const inputModelIconProp = computed(() => {
  if (!showExternalModelPicker.value) return inputModelIcon.value
  if (switchedModel.value) {
    return providerLogoUrlForBaseURL((switchedModel.value as any).baseURL, chatTheme.value)
  }
  return ''
})
const modelSelectOptions = computed(() => {
  if (!showExternalModelPicker.value) return undefined
  return externalModelOptions.value.map((opt) => {
    if (opt.ownCli) {
      return {
        value: opt.value,
        label: opt.label,
        hint: opt.ownModel || undefined,
        hintTitle: opt.ownModelDetail || undefined,
      }
    }
    const health = modelHealthView(opt.id)
    // 不传 title：触发器的 title 由库用 label（+ hint）拼；状态详情挂在 statusTitle 上
    return {
      value: opt.value,
      label: opt.label,
      icon: opt.logo || undefined,
      badgeIcon: opt.familyLogo || undefined,
      provider: opt.provider || undefined,
      status: modelHealthLevel(opt.id),
      statusText: health.text,
      statusTitle: health.title,
      latency: health.latency,
    }
  })
})
const modelSelectLabels = computed(() => ({
  title: $t('@AGENT:选择模型'),
}))
const modelSelectDisabled = computed(() => isEngineLocked.value && !isGaiEngine.value)

/**
 * 触发器被点击时刷新一次连通性（有缓存与并发去重，不会重复打爆后端）。
 * 注意：模板上必须挂 **capture**（`@click.capture`）—— 组件库模型选择器的外层
 * `.acu-input-model` 带 `@click.stop`（拦冒泡），冒泡阶段的委托收不到触发器上的点击，
 * 连通性就永远停在「未检测」。
 */
function onModelPickerTriggerClick(event: Event) {
  if (!showExternalModelPicker.value) return
  const target = event.target as HTMLElement | null
  if (target && typeof target.closest === 'function' && target.closest('.acu-input-model')) {
    onModelDropdownVisible(true)
  }
}

// ── 文件空间（会话级可选工作区）────────────────────────────
// 候选清单来自 /api/workbench/projects（与工作台 / 最近项目同一份清单）；
// 当前值由 useAgentChat 持有，选择后写回会话元数据（新会话随首次发送带给服务端）。
const { fileSpaces, ensureLoaded: ensureFileSpacesLoaded } = useAgentFileSpaces()
const fileSpaceLabels = computed(() => agentFileSpaceLabels())
function onFileSpaceChange(value: string) {
  void setCurrentFileSpace(value)
}

// ── 会话列表数据（喂给组件库的 ConversationList，映射逻辑与文件空间面板共用） ──
// 对端头像表：跨机器提问的会话用那台对端自己的头像做图标（见 usePeerAvatars）
const peerAvatars = usePeerAvatars()
// 本机 g ai 头像：g ai 引擎的会话图标用用户在「跨机器」设置里设的头像，没设回落产品图标
const { avatar: localAgentAvatar } = useAgentIdentity()
// ── 会话来源筛选（全部 / 本机 / 跨机器 / 飞书） ──
// 与组件库搜索框（sessionSearch）叠加：先按来源过滤 sessions，再交给 buildConversationItems
// 做全文命中裁剪与字段映射（全文命中的二次防筛契约在 buildConversationItems 内保持原样）。
const sessionSourceFilter = ref<SessionSourceFilter>('all')
const sourceFilterOptions = computed(() =>
  SESSION_SOURCE_OPTIONS.map(o => ({ value: o.value, label: $t(o.labelKey) }))
)
const sourceFilteredSessions = computed(() => filterSessionsBySource(sessions.value, sessionSourceFilter.value))
// 「只看生成中」：由左栏「生成中」按钮或点 ActivityBar 上的角标数字打开（复审 A5）；
// 与服务端 isGenerating 或本窗口正在流式任一命中即可，与会话列表「正在生成中」文案同口径。
const onlyRunningFilter = ref(false)
const agentActivityStore = useAgentActivityStore()
const visibleSessions = computed(() =>
  onlyRunningFilter.value
    ? sourceFilteredSessions.value.filter(s => s.isGenerating || isSessionGenerating(s.sessionId))
    : sourceFilteredSessions.value
)
watch(() => agentActivityStore.runningFilterRequests, () => {
  onlyRunningFilter.value = true
  sessionSourceFilter.value = 'all'
  activeTab.value = 'chat'
  setConvListCollapsed(false)
})
const conversationItems = computed(() =>
  buildConversationItems(visibleSessions.value, isSessionGenerating, sessionSearch.value, fileSpaces.value, peerAvatars, localAgentAvatar.value)
)
const conversationLabels = agentConversationLabels()

/**
 * 会话列表条目「更多」（三个点）菜单的动作项。
 * 「复制会话」原来挂在 Tab 栏那枚按钮上（带精简 / 全量两个范围），现在整条搬进列表菜单 ——
 * 鼠标停在任意一条会话上就能复制，不必先把它点开。
 */
const conversationMoreActions = computed<ConversationMoreAction[]>(() => [
  { key: 'copy-brief', label: $t('@AGENT:复制会话'), title: $t('@AGENT:精简：对话正文') },
  { key: 'copy-full', label: $t('@AGENT:复制会话（全量）'), title: $t('@AGENT:全量：对话正文 + 思考 + 工具调用') }
])

/**
 * 列表「更多」菜单点了某项：目前只有复制会话（精简 / 全量）。
 * 当前打开的那条直接吃内存里的 messages（流式内容接口里还没有）；
 * 其它会话交给 copyAgentSession 现拉详情 —— 列表里任何一条都能复制，不用先点开。
 */
function handleConversationMoreAction(key: string, sessionId: string, item: ConversationItem) {
  if (key !== 'copy-brief' && key !== 'copy-full') return
  const isCurrent = sessionId === currentSessionId.value
  void copyAgentSession({
    sessionId,
    scope: key === 'copy-full' ? 'full' : 'brief',
    messages: isCurrent ? messages.value : undefined,
    title: item.title,
    engine: isCurrent ? agentEngineName(displayEngine.value) : undefined,
    assistantName: assistantName.value
  })
}

/** 窄屏对话页顶部返回条上的标题：直接取当前会话在列表里的那条（标题兜底/截断规则与列表一致） */
const currentSessionTitle = computed(
  () => conversationItems.value.find(i => i.id === currentSessionId.value)?.title || $t('@AGENT:对话')
)

// ── 欢迎区品牌图标 ─────────────────────────────────────
// 组件库把欢迎区 logo 写死成内联 SVG（没有 prop / 插槽可换），只能把那个 div
// 改造成图片盒子，背景图走这里。SVG 被 vite 内联成 data URI，而它内部含单引号
// （xmlns='...'），所以外层必须用**双引号**包 url() —— 用单引号会被 data URI
// 里的第一个单引号截断，整条 background 声明作废（实测 bgImage=none，图标空白）。
// 昵称 + 头像：本机引擎用本机 g ai 的身份；引擎是跨机器对端（peer:<id>）时换成**那台对端**
// 的昵称 + 头像（气泡、欢迎页、复制会话都读这一份，见 useAssistantIdentity）
const {
  isPeer: peerEngine,
  peer: activePeer,
  name: assistantName,
  avatar: assistantAvatar
} = useAssistantIdentity(displayEngine)
const welcomeAvatarStyle = computed(() => ({ '--welcome-avatar': `url("${assistantAvatar.value}")` }))
// 欢迎页文案：跨机器对端时不再摆本机「智能体助手」那一套，改显示对端昵称 + 跨机器对话说明
const welcomeTitle = computed(() => (peerEngine.value
  ? (activePeer.value?.name || $t('@AGENT:跨机器 g ai'))
  : $t('@AGENT:智能体助手')))
const welcomeDescription = computed(() => (peerEngine.value
  ? $t('@AGENT:跨机器对话：你的消息会交给对方电脑上的 g ai 处理，直接输入你的问题开始。')
  : $t('@AGENT:我可以帮你阅读代码、执行命令、修改文件。选择下方话题或直接输入你的问题。')))

// ── 当前文档上下文卡：锚点插进库输入框容器，和附件同处一行 ────────
// 与 EditorAgentPanel 同一套形状（那里是文件空间面板的常住实现）：组件库的
// ChatContainer / ChatInput 没有任何插槽，只能往 `.acu-input-wrap` 插一个空锚点，
// 再把卡片 Teleport 进去（节点仍由 Vue 渲染）。锚点是动态创建的、没有 scoped 属性，
// 定位规则走 :deep()（见 <style>）。dock 在编辑器视图激活时经 props 传入当前文件。
const chatHostRef = ref<HTMLElement | null>(null)
const contextSlot = ref<HTMLElement | null>(null)
/** 用户点了卡片上的 ✕：本轮不把当前文档带给模型（切换文档时恢复） */
const contextDismissed = ref(false)
let slotObserver: MutationObserver | null = null

const showContextCard = computed(() => !!props.contextFileName && !contextDismissed.value)

/** 库里真附件行的容器（.acu-input-attachments）—— 没有附件时库不渲染它 */
function findAttachmentsHost(wrap: HTMLElement): HTMLElement | null {
  return (Array.from(wrap.children).find(c =>
    (c as HTMLElement).classList?.contains('acu-input-attachments')
  ) as HTMLElement | undefined) ?? null
}

/**
 * 让锚点落到正确的宿主里（两种形态与 EditorAgentPanel 一致）：
 *   · 有附件行 → 住进 `.acu-input-attachments`，卡片就是那一行的 flex item，与附件并排；
 *   · 没附件行 → 自己待在输入框最前面（样式复刻成同一行的样子）。
 * ChatContainer 自带输入框，锚点在 .agent-chat-host 里找 `.acu-input-wrap`。
 */
function syncContextSlot() {
  const wrap = chatHostRef.value?.querySelector('.acu-input-wrap') as HTMLElement | null | undefined
  if (!wrap) return

  const existing = wrap.querySelector('.agent-context-slot') as HTMLElement | null

  // 锚点常驻（复审 C1）：即使没有「当前打开的文档」卡，也要在这一行并列显示
  // 「项目 B ×」和「文件空间 未指定」，让项目上下文与文件空间的区别一眼可见、可关可换。
  let slot = contextSlot.value && wrap.contains(contextSlot.value) ? contextSlot.value : existing
  if (!slot) {
    slot = document.createElement('div')
    slot.className = 'agent-context-slot'
  }

  const attachments = findAttachmentsHost(wrap)
  const host = attachments ?? wrap
  if (slot.parentElement !== host) {
    host.insertBefore(slot, attachments ? attachments.firstChild : wrap.firstChild)
  }

  contextSlot.value = slot
}

// ── 首屏空态「继续上次」快捷区：锚点插进欢迎页预设下方 ────────
// 与上下文卡同一原因：ChatContainer / WelcomeScreen 没有任何插槽，只能往
// `.acu-welcome-inner` 末尾插一个空锚点再 Teleport。放在欢迎页内部的好处是：
// 跟着 `.acu-welcome` 自身的滚动容器走（矮屏可滚到），不会浮起来挡住输入框。
const continueSlot = ref<HTMLElement | null>(null)

/** 首屏空态判据：对话 Tab、没在加载会话、没有任何展示消息、也没有在生成 */
const isWelcomeEmptyState = computed(() =>
  !sessionLoading.value
  && activeTab.value === 'chat'
  && displayMessages.value.length === 0
  && !isStreaming.value
  && !currentSessionGenerating.value
)

/** 最近会话：最多 3 条其他会话（排除当前会话与一条消息都没有的空会话），清洗标题 + 时间 */
const recentContinueSessions = computed(() =>
  sessions.value
    .filter(s => s.sessionId !== currentSessionId.value && s.messageCount !== 0)
    .slice(0, 3)
    .map(s => ({
      sessionId: s.sessionId,
      // SessionMeta 由 useAgentChat 内部声明（未列 cleanTitle），这里按 AgentSessionLike 读可选字段
      title: cleanSessionTitle(s.title, (s as AgentSessionLike).cleanTitle) || $t('@AGENT:无标题'),
      timeText: formatSessionDate(s.updatedAt),
    }))
)

/**
 * 常用项目：最多 4 个文件空间候选（复用 useAgentFileSpaces 已拉好的 /api/workbench/projects，不加后端接口）。
 * 排序口径（简单稳定、纯前端）：最近会话里设定过的 fileSpace 优先（按出现先后）→ 当前项目目录 → 其余候选原顺序。
 */
const frequentContinueProjects = computed(() => {
  const out: Array<{ value: string; label: string; title?: string }> = []
  const seen = new Set<string>()
  const push = (value?: string, label?: string, title?: string) => {
    const v = String(value || '').trim()
    if (!v || seen.has(v) || out.length >= 4) return
    seen.add(v)
    out.push({ value: v, label: String(label || '').trim() || v, ...(title ? { title } : {}) })
  }
  const spaces = fileSpaces.value || []
  for (const s of sessions.value) {
    if (!s.fileSpace) continue
    const hit = spaces.find(p => p.value === s.fileSpace)
    if (hit) push(hit.value, hit.label, hit.title || hit.value)
  }
  const cur = String(configStore.currentDirectory || '').trim()
  if (cur) {
    const hit = spaces.find(p => p.value === cur)
    if (hit) push(hit.value, hit.label, hit.title || hit.value)
  }
  for (const p of spaces) push(p.value, p.label, p.title || p.value)
  return out
})

/** 两组内容至少有一组非空才展示「继续上次」区块，避免空标题占位 */
const showContinueLast = computed(() =>
  isWelcomeEmptyState.value
  && (recentContinueSessions.value.length > 0 || (!peerEngine.value && frequentContinueProjects.value.length > 0))
)

function onContinueSession(sessionId: string) {
  if (!sessionId) return
  activeTab.value = 'chat'
  selectSession(sessionId)
}

/** 聚焦库渲染的输入框（ChatContainer expose 里没有 focus()，只能聚焦 textarea DOM） */
function focusChatInput() {
  const el = chatHostRef.value?.querySelector('.acu-input-textarea') as HTMLTextAreaElement | null
  el?.focus()
}

async function onContinueProject(value: string) {
  if (!value) return
  // 优先用现有的会话文件空间设定函数 setCurrentFileSpace（与 AI 建议卡 / 空间选择器同一状态管理），
  // 不改现有 store；随后把焦点交回输入框让用户直接接着干活。
  if (value !== currentFileSpace.value) await setCurrentFileSpace(value)
  await nextTick()
  focusChatInput()
}

function syncContinueSlot() {
  const host = chatHostRef.value
  if (!host) return
  const welcomeInner = host.querySelector('.acu-welcome-inner') as HTMLElement | null
  const existing = (welcomeInner || host).querySelector('.agent-continue-slot') as HTMLElement | null

  if (!showContinueLast.value || !welcomeInner) {
    if (!existing) return
    continueSlot.value = null
    nextTick(() => existing.remove())
    return
  }

  let slot = continueSlot.value && welcomeInner.contains(continueSlot.value) ? continueSlot.value : existing
  if (!slot) {
    slot = document.createElement('div')
    slot.className = 'agent-continue-slot'
  }
  // 放在欢迎页末尾（预设卡片 / 更多建议按钮之下）
  if (slot.parentElement !== welcomeInner || slot !== welcomeInner.lastElementChild) {
    welcomeInner.appendChild(slot)
  }
  continueSlot.value = slot
}

function syncChatSlots() {
  syncContextSlot()
  syncContinueSlot()
  syncReceiptSlots()
}

// ── C1 输入框旁的项目上下文 chip（跟随看板 / 固定到本会话 / 不指定） ──
const workspaceFocusStore = useWorkspaceFocusStore()
const sessionFocusKey = computed(() => currentSessionId.value || '__draft__')
const projectFocusMode = computed(() => workspaceFocusStore.getMode(sessionFocusKey.value))
const effectiveWorkspaceFocus = computed(() => workspaceFocusStore.effectiveFor(sessionFocusKey.value))
const projectMenuOpen = ref(false)

const boardFocusPath = computed(() => workspaceFocusStore.project?.path || '')
const boardFocusName = computed(() => workspaceFocusStore.project?.name || (boardFocusPath.value ? pathBasename(boardFocusPath.value) : ''))
const projectFocusDisplayName = computed(() => {
  // 三种「没项目」要分清：会话里显式关掉 → 不指定项目；跟随看板但看板没选中 → 未选项目
  if (projectFocusMode.value === 'none') return $t('@AGENT:不指定项目')
  const f = effectiveWorkspaceFocus.value
  if (!f?.path) return $t('@AGENT:未选项目')
  return f.name || pathBasename(f.path)
})
const fileSpaceDisplayLabel = computed(() => {
  const v = currentFileSpace.value
  if (!v) return $t('@WORKBENCH:未指定')
  return fileSpaces.value?.find(p => p.value === v)?.label || v
})
function setProjectFocusMode(mode: ProjectFocusMode) {
  projectMenuOpen.value = false
  if (mode === 'pinned') {
    const p = effectiveWorkspaceFocus.value || workspaceFocusStore.project
    workspaceFocusStore.setMode(sessionFocusKey.value, 'pinned', p ? { path: p.path, name: p.name } : null)
    return
  }
  workspaceFocusStore.setMode(sessionFocusKey.value, mode)
}

// ── C2 任务回执：模型读服务端原始全文，前端只显示摘要 + 状态卡按钮 ──
const receiptById = computed<Map<string, TaskReceiptInfo>>(() => {
  const map = new Map<string, TaskReceiptInfo>()
  for (const m of displayMessages.value) {
    if (m.role !== 'user' || !m.content || m.content.charCodeAt(0) !== 0x3010) continue
    const r = parseTaskReceipt(m.content)
    if (r) map.set(m.id, r)
  }
  return map
})
const receiptTaskProjects = ref<Record<string, string>>({})
let receiptTasksLoaded = false
const receiptProjectsLoading = ref(false)
async function ensureReceiptTaskProjects() {
  if (receiptTasksLoaded || receiptProjectsLoading.value || receiptById.value.size === 0) return
  receiptProjectsLoading.value = true
  try {
    const res = await fetch('/api/workbench/tasks', { cache: 'no-store' }).then(r => r.json()).catch(() => null)
    const list = Array.isArray(res?.tasks) ? res.tasks : (Array.isArray(res) ? res : [])
    const map: Record<string, string> = {}
    for (const t of list) if (t?.id && t?.projectPath) map[String(t.id)] = String(t.projectPath)
    receiptTaskProjects.value = map
    receiptTasksLoaded = true
  } finally {
    receiptProjectsLoading.value = false
  }
}
watch(receiptById, (m) => { if (m.size) void ensureReceiptTaskProjects() }, { immediate: true })

const chatMessages = computed(() => {
  const map = receiptById.value
  if (!map.size) return displayMessages.value
  let changed = false
  const out = displayMessages.value.map(m => {
    const r = map.get(m.id)
    if (!r) return m
    const projPath = receiptTaskProjects.value[r.taskId] || ''
    const summary = buildReceiptSummaryMarkdown(r, projPath ? pathBasename(projPath) : '')
    if (m.content === summary) return m
    changed = true
    return { ...m, content: summary }
  })
  return changed ? out : displayMessages.value
})

const receiptSlots = ref<Array<{ id: string; el: HTMLElement; receipt: TaskReceiptInfo }>>([])
function syncReceiptSlots() {
  const host = chatHostRef.value
  const map = receiptById.value
  if (!host || !map.size) {
    if (receiptSlots.value.length) receiptSlots.value = []
    host?.querySelectorAll('[data-receipt-slot-for]').forEach(el => el.remove())
    return
  }
  const keep: Array<{ id: string; el: HTMLElement; receipt: TaskReceiptInfo }> = []
  const rows = Array.from(host.querySelectorAll('[data-msg-id]')) as HTMLElement[]
  for (const [msgId, receipt] of map) {
    const row = rows.find(el => el.getAttribute('data-msg-id') === msgId)
    if (!row || !row.parentElement) continue
    const parent = row.parentElement
    const next = row.nextElementSibling as HTMLElement | null
    let anchor: HTMLElement | null = next
      && next.classList?.contains('wb-receipt-slot')
      && next.getAttribute('data-receipt-slot-for') === msgId ? next : null
    if (!anchor) {
      anchor = (host.querySelector(`[data-receipt-slot-for="${msgId.replace(/"/g, '')}"]`) as HTMLElement | null)
      if (!anchor) {
        anchor = document.createElement('div')
        anchor.className = 'wb-receipt-slot'
        anchor.setAttribute('data-receipt-slot-for', msgId)
      }
    }
    if (row.nextSibling !== anchor) parent.insertBefore(anchor, row.nextSibling)
    keep.push({ id: msgId, el: anchor, receipt })
  }
  for (const old of receiptSlots.value) {
    if (!keep.some(k => k.id === old.id)) old.el.remove()
  }
  host.querySelectorAll('[data-receipt-slot-for]').forEach(el => {
    const rid = (el as HTMLElement).getAttribute('data-receipt-slot-for') || ''
    if (!map.has(rid)) el.remove()
  })
  // 没变化就别换数组：syncReceiptSlots 挂在 MutationObserver 上，每次赋新数组都会让
  // <Teleport v-for> 重渲染一次，白跑还可能自激（DOM 变动 → 观察器 → 再赋值）。
  const same = receiptSlots.value.length === keep.length
    && keep.every((k, i) => receiptSlots.value[i]?.id === k.id
      && receiptSlots.value[i]?.el === k.el
      && receiptSlots.value[i]?.receipt === k.receipt)
  if (!same) receiptSlots.value = keep
}
watch(chatMessages, () => { nextTick(syncReceiptSlots) })

function onReceiptOpenTask(taskId: string) {
  if (!taskId) return
  window.dispatchEvent(new CustomEvent('zen-gitsync:open-workbench-task', {
    detail: { taskId, projectPath: receiptTaskProjects.value[taskId] || '' }
  }))
}

/** 上下文卡锚点住在输入框里、继续上次锚点住在欢迎页里，盯着宿主 DOM：库增删节点时锚点跟着归位 */
function watchChatDom() {
  const host = chatHostRef.value
  if (!host || typeof MutationObserver === 'undefined') return
  slotObserver?.disconnect()
  slotObserver = new MutationObserver(() => {
    syncChatSlots()
  })
  slotObserver.observe(host, { childList: true, subtree: true })
}

onMounted(() => {
  // 文件空间候选随页面挂载拉一次（模块级缓存 30s，各入口共用）
  void ensureFileSpacesLoaded()
  nextTick(() => {
    syncChatSlots()
    watchChatDom()
  })
})

onBeforeUnmount(() => {
  slotObserver?.disconnect()
  slotObserver = null
  // 锚点是插进库 DOM 的，随组件一起卸载；这里只清引用，别去 remove
  contextSlot.value = null
  continueSlot.value = null
})

// 换了个打开的文档 → 之前点掉的 ✕ 作废，新的文档要重新带上下文
watch(() => props.contextFilePath, () => {
  contextDismissed.value = false
})

// 没打开文档 / 又打开了 → 让锚点跟着来去（MutationObserver 只负责"位置"，不负责"有没有"）
watch(showContextCard, (show) => {
  if (show) nextTick(syncContextSlot)
})

// 首屏空态切换（打开会话 / 发出首条消息 / 加载完成）→ 同步「继续上次」锚点
watch([showContinueLast, activeTab, sessionLoading], () => {
  nextTick(syncContinueSlot)
})

// ── 预设问题 ──────────────────────────────────────────────
// 两种来源（设置 → AI 模型配置 → 预设提示词 里切换）：
//   · 默认：内容可配（按板块 / 通用 / 内置），见 resolveAgentPresets；
//   · Agent 生成：进入欢迎页时调 /api/agent/preset-suggestions，根据最近对话 + 项目清单
//     生成带文件空间的快捷卡片；失败 / 没模型时静默退回默认提示词。
// 只给内置提示词补图标，自定义提示词保留组件库的通用图标。
const presetIcons: Record<string, string> = {
  p1: 'layers', p2: 'code', p3: 'edit', p4: 'plan', p5: 'tools'
}
const builtinPresetQuestions = computed(() => resolveAgentPresets(
  configStore.agentPresetPrompts,
  props.view,
  configStore.agentPresetPromptsByView
).map(q => ({ ...q, icon: presetIcons[q.id] })))

interface AiPresetCard extends AgentPresetPrompt { fileSpace?: FileSpaceOption }
const AI_PRESET_ICONS = ['layers', 'code', 'edit', 'plan', 'tools']
const isAiPresetMode = computed(() => configStore.agentPresetMode === 'ai')
const aiPresetItems = ref<AiPresetCard[]>([])
const aiPresetLoading = ref(false)
let aiPresetSig = ''
let aiPresetNonce = 0

/** 影响 AI 建议内容的输入指纹：最近 8 条会话 + 语言（变了才重新生成） */
const aiPresetSourceSignature = computed(() => {
  const locale = String(configStore.locale || 'zh-CN').startsWith('en') ? 'en' : 'zh'
  const recent = sessions.value.slice(0, 8)
    .map(s => `${s.sessionId}:${s.updatedAt}:${s.messageCount}`).join('|')
  return `${locale}|${recent}`
})

async function ensureAiPresetSuggestions(force = false) {
  if (!isAiPresetMode.value) return
  if (messages.value.length > 0) return
  // 跨机器对端：AI 建议是按**本机**最近会话 + 本机项目清单生成的，对那台对端没意义
  if (peerEngine.value) return
  const sig = aiPresetSourceSignature.value
  if (!force && aiPresetSig === sig && aiPresetItems.value.length) return
  const nonce = ++aiPresetNonce
  aiPresetLoading.value = true
  try {
    const locale = String(configStore.locale || 'zh-CN').startsWith('en') ? 'en' : 'zh'
    const res = await fetch('/api/agent/preset-suggestions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ locale })
    }).then(r => r.json())
    if (nonce !== aiPresetNonce) return
    if (res?.success && Array.isArray(res.suggestions) && res.suggestions.length) {
      aiPresetItems.value = res.suggestions.map((x: any): AiPresetCard => ({
        id: String(x?.id || ''),
        label: String(x?.label || ''),
        prompt: String(x?.prompt || ''),
        ...(x?.fileSpace?.value ? {
          fileSpace: {
            value: String(x.fileSpace.value),
            label: String(x.fileSpace.label || x.fileSpace.value),
            ...(x.fileSpace.title ? { title: String(x.fileSpace.title) } : {}),
            ...(x.fileSpace.icon ? { icon: String(x.fileSpace.icon) } : {})
          }
        } : {})
      })).filter((x: AiPresetCard) => x.id && x.label && x.prompt)
      aiPresetSig = aiPresetItems.value.length ? sig : ''
    } else {
      aiPresetItems.value = []
      aiPresetSig = ''
      if (res?.error) console.warn('[agent-presets] AI 建议生成失败，回退默认提示词:', res.error)
    }
  } catch (err: any) {
    if (nonce !== aiPresetNonce) return
    aiPresetItems.value = []
    aiPresetSig = ''
    console.warn('[agent-presets] AI 建议请求失败，回退默认提示词:', err?.message || err)
  } finally {
    if (nonce === aiPresetNonce) aiPresetLoading.value = false
  }
}

const presetQuestions = computed<PresetQuestion[]>(() => {
  // 跨机器对端：本机预设提示词 / 基于本机最近对话的 AI 建议都对它没意义 ——
  // 首页不摆本机话题卡片（用户反馈 2026-12-25：连「xz的服务器」时还挂着本机的待办话题）
  if (peerEngine.value) return []
  if (isAiPresetMode.value) {
    if (aiPresetItems.value.length) {
      return aiPresetItems.value.map((q, i) => ({
        id: q.id,
        label: q.label,
        prompt: q.prompt,
        icon: q.fileSpace ? AI_PRESET_ICONS[i % AI_PRESET_ICONS.length] : 'chat',
        ...(q.fileSpace ? { fileSpace: q.fileSpace } : {})
      }))
    }
    // 首次生成中：先给空数组让欢迎页展示骨架；不要拿默认提示词先闪一下再跳走
    if (aiPresetLoading.value) return []
  }
  return builtinPresetQuestions.value
})

const presetLoading = computed(() =>
  !peerEngine.value && isAiPresetMode.value && activeTab.value === 'chat' && messages.value.length === 0
  && aiPresetLoading.value && !aiPresetItems.value.length
)
const presetLoadingText = computed(() => $t('@AGENT:正在根据最近对话生成建议…'))

// 进入欢迎页（对话 Tab 且还没有消息）时按需生成；失败静默回退默认提示词
watch(
  () => [configStore.agentPresetMode, activeTab.value, messages.value.length, aiPresetSourceSignature.value] as const,
  () => {
    if (!peerEngine.value && isAiPresetMode.value && activeTab.value === 'chat' && messages.value.length === 0) {
      void ensureAiPresetSuggestions()
    }
  },
  { immediate: true }
)

// ── 发送消息 ──────────────────────────────────────────────
// 编辑器视图激活时把「当前打开的文档」一起发给服务端（请求级注入，不落会话历史，
// 与旧文件空间面板同口径）。点过上下文卡上的 ✕ 就不带 —— 与"移除一个附件"同义。
async function onSend(payload: { text: string; files: any[] }) {
  // 发送后输入框自己会清空草稿 —— 缓存里这条会话的旧草稿也一并丢掉，
  // 否则下次新建会话 / 切回来还会把已经发出去的内容填回输入框。
  sessionDrafts.clearCurrent()
  const openFilePath = contextDismissed.value ? undefined : (props.contextFilePath || undefined)
  const docNote = contextDismissed.value ? undefined : (props.contextNote || undefined)
  const ctx = {
    ...(openFilePath ? { openFilePath } : {}),
    ...(docNote ? { docNote } : {}),
    // 工作台项目上下文按本会话选择（跟随看板 / 固定 / 不指定）：输入框旁 chip 同步显示与开关（复审 C1）。
    ...(effectiveWorkspaceFocus.value ? { workspaceFocus: effectiveWorkspaceFocus.value } : {}),
    // 本会话选定的文件空间（空串 = 不设定，由 Agent 自行查找）：随这一轮带给服务端
    fileSpace: currentFileSpace.value,
    // 派活能力：内置 g ai 走内置工具 dispatch_task；外部 CLI 引擎通过 g mcp call
    // workbench_dispatch 派发（服务端把调用方式写进提示词）。两种都要求 allowDispatch === true
    // 才注入派活策略；executor / useDefaultPrompt 与工作台指令栏共用同一份全局选择。
    allowDispatch: true,
    // 具体 id 由前端算好（可用性只有前端有）；优先级生效时服务端会忽略模型自选的那个
    dispatchExecutor: dispatchTarget.value,
    dispatchUseDefaultPrompt: true,
    // 外部引擎 + 模型中心网关可用时带上选中的模型（新建会话时落定 session.engineModel）
    ...sendModelOption.value,
  }
  await sendMessage(payload.text, payload.files, ctx)
  await nextTick()
  scrollToBottom()
}

// ── 预设问题点击 ──────────────────────────────────────────
async function onSelectPreset(q: PresetQuestion) {
  // AI 建议卡自带文件空间：点它先把当前会话的空间切过去，再发自带的那条 prompt
  const targetFileSpace = q.fileSpace?.value ?? currentFileSpace.value
  if (q.fileSpace?.value && q.fileSpace.value !== currentFileSpace.value) {
    await setCurrentFileSpace(q.fileSpace.value)
  }
  await sendMessage(q.prompt, [], { fileSpace: targetFileSpace, ...sendModelOption.value })
  await nextTick()
  scrollToBottom()
}

// ── 提问面板文案（面板 UI 在 zen-ai-chat-ui 里，这里只负责翻译；与文件空间面板共用映射） ──
const questionLabels = agentQuestionLabels()
const fileChangeLabels = agentFileChangeLabels()
const summaryConfig = agentSummaryConfig()

// ── ChatContainer ref ────────────────────────────────────
const chatContainerRef = ref<InstanceType<typeof ChatContainer> | null>(null)

// ── 会话级输入框草稿 ──────────────────────────────────────
// 输入框是整个页面共用的一个实例，草稿不按会话分开的话，
// 新建会话里打的字切到别的会话还挂在输入框上（用户 2026-12-26 截图指出）。
// 切走收起来、切回填回去，见 useSessionDrafts。
const sessionDrafts = useSessionDrafts({ sessionId: currentSessionId, inputRef: chatContainerRef })

// ── 排队条带文案（与主 Agent 控制台 / 文件空间面板共用同一份映射） ──
const queueLabels = agentQueueLabels()

function scrollToBottom(smooth = true) {
  chatContainerRef.value?.scrollToBottom(smooth)
}

/**
 * 排队条带上的「编辑」：把该条从队列取回来，正文与附件一起填进输入框。
 * 取回 = 撤回排队（否则编辑完再发会变成两条），复用输入框的 fillDraft。
 */
function onEditQueuedMessage(id: string) {
  const item = takeQueuedMessage(id)
  if (!item) return
  chatContainerRef.value?.fillDraft(item.text, item.files)
}

// 监听消息变化自动滚动到底部
watch(() => messages.value.length, () => {
  nextTick(() => scrollToBottom(false))
})

// ── 选中会话 ──────────────────────────────────────────────
// 可随时切换：正在生成的会话在后台继续跑，切回来能看到实时进度。
// 窄屏下顺带切到对话页 —— 在列表页点了会话却停在原地，等于没反应。
function selectSession(sessionId: string) {
  loadSession(sessionId)
  chatPage.value = 'chat'
}

// ── 定时任务面板「查看会话」────────────────────────────────
// 切回对话 Tab 并打开该任务的专属会话 —— 执行结果都在那里面，这是看结果的唯一入口。
// 窄屏顺带切到对话页（否则还停在列表页）。
function handleScheduleOpenSession(sessionId: string) {
  if (!sessionId) return
  activeTab.value = 'chat'
  selectSession(sessionId)
}

// ── 新建会话 ──────────────────────────────────────────────
function handleNewSession() {
  newSession()
  chatPage.value = 'chat'
}

/** 删会话时清掉它的输入框草稿 —— 但必须等服务端真删掉了才清（取消/失败都保留草稿，复审 A4） */
function handleDeleteSession(sessionId: string) {
  return deleteSession(sessionId).then(ok => {
    if (ok) sessionDrafts.drop(sessionId)
    return ok
  })
}

// ── 侧边栏宽度拖拽 ────────────────────────────────────────
const sidebarWidth = ref(280)
const isResizing = ref(false)

/**
 * 会话列表收起 / 展开。收起时左栏只剩组件库那条收纳条（宽度见 CONV_RAIL_WIDTH），
 * 拖拽分隔条随之隐藏 —— 40px 的收纳条没有可拖的余地，留着只会误触。
 * 状态与主 Agent 控制台、文件空间 g ai 面板共用一份（见 useConvListCollapse）。
 */
const { convListCollapsed, setConvListCollapsed } = useConvListCollapse()
/**
 * 收起时的列宽：收纳条（图标 + 竖排文案）在 40px 里放得下，再窄就只剩图标。
 * 与另两个入口（主 Agent 控制台 / 文件空间面板）的 `.is-convs-collapsed` 取同一个数 ——
 * 三处是同一个控件，宽度不一样会显得像两个东西。
 */
const CONV_RAIL_WIDTH = 40

/**
 * Tab 行真正能用的宽度：宽屏两栏时要扣掉左侧会话列。
 *
 * 不扣会误判 —— 920px 的面板看着远超 640 的紧凑阈值，实际 Tab 行只有 640
 * （920 - 280 会话列），5 个文字 Tab 正好卡在这一档折行。
 * 非「对话」Tab（广场 / 定时 / 设置）和单页态都没有左栏，直接吃满容器。
 */
const chatAreaWidth = computed(() => {
  const sidebar = narrow.value || activeTab.value !== 'chat'
    ? 0
    : (convListCollapsed.value ? CONV_RAIL_WIDTH : sidebarWidth.value)
  return Math.max(0, width.value - sidebar)
})
const tabsCompact = computed(() => chatAreaWidth.value > 0 && chatAreaWidth.value < TABS_COMPACT_MAX_WIDTH)

function startResize(e: MouseEvent) {
  if (convListCollapsed.value) return
  isResizing.value = true
  const startX = e.clientX
  const startWidth = sidebarWidth.value

  const onMove = (ev: MouseEvent) => {
    const delta = ev.clientX - startX
    const newWidth = Math.max(200, Math.min(500, startWidth + delta))
    sidebarWidth.value = newWidth
  }

  const onUp = () => {
    isResizing.value = false
    document.removeEventListener('mousemove', onMove)
    document.removeEventListener('mouseup', onUp)
  }

  document.addEventListener('mousemove', onMove)
  document.addEventListener('mouseup', onUp)
}

// ── 变宽后回到对话页 ──────────────────────────────────────
// 两栏重新出现时列表已经能同时看到，没必要再停在列表页 ——
// 否则下次变窄会莫名其妙地「一进来就是列表」。
watch(narrow, (isNarrow) => {
  if (!isNarrow) chatPage.value = 'chat'
})

// ── 项目切换:会话列表按项目隔离 ──────────────────────────
// currentDirectory 变化(socket 推送 / 启动后异步就绪)时重新拉取;
// 流式生成期间不打断，结束后再次检查并清掉不属于新项目的旧会话。
// 注意: 流式刚结束时也要先 await loadSessions() 再做清理判断——
// 新会话的 meta 事件在流式期间就把 currentSessionId 置上了, 若不先
// 刷新列表, sessions 还是旧的(不含新会话), 会误判"当前会话不属于本项目"
// 把刚回答完的对话直接清掉(新建会话发第一条消息后被自动关闭的根因)。
//
// 2026-11-02 用户报"发完消息什么都没了"：判据里混进了"这一轮跑完了"这条 ——
// 而 ① 服务端只有在**跑成功**时才 writeSession，一轮因为没配模型 / 连接中断 /
// 项目不一致而失败时磁盘上根本没有这条会话；② 写盘常常晚于这次刷新。
// 两种情况下 sessions 里都没有它，于是一失败就把用户刚打的字连同错误气泡一起
// 抹掉（连错误内容都看不到，只能看到欢迎页）。清理只该由"项目真的换了"触发：
// 会话不在列表里 ≠ 它属于别的项目。
watch(() => [configStore.currentDirectory, isStreaming.value] as const, async ([cwd, streaming], previous) => {
  const dirChanged = !previous || cwd !== previous[0]
  const streamJustFinished = !!previous && previous[1] === true && !streaming
  if (dirChanged || streamJustFinished) await loadSessions()
  if (dirChanged && currentSessionId.value && !isStreaming.value &&
      !sessions.value.some(s => s.sessionId === currentSessionId.value)) {
    newSession()
  }
}, { immediate: true })

// ── 定时任务跑完 → 顺手刷新会话列表 ────────────────────────
// 调度器在后台把这一轮写进任务的会话（专属会话续写；sessionMode=new 则每次新建一条），
// 前端这边一条通知都没有 —— 左栏会一直停在打开页面时那份，用户得手动刷新才看得见新会话。
// 复用定时任务面板那个事件源（/api/schedules/events），跑完就重拉一次。
// 只认 task_finished：task_started 那一刻会话还没落盘，拉了也是旧数据。
let disposeScheduleEvents: (() => void) | null = null
// ── 会话目录变了 → 重拉列表（静默） ────────────────────────
// 会话文件是整机共享的：远端 peer 提问、另一个 g ui 窗口、CLI 都会往里写，而这些
// 写入方在本窗口里留不下任何痕迹。服务端盯目录（/api/agent/events）推一条"变了"，
// 这里就重拉一次 —— 于是另一台电脑问完话，这台机器的左栏会自己冒出新会话。
//
// 静默：一轮对话中途有检查点落盘，若每次都用 loading 态重拉，左栏会跟着闪。
let disposeSessionEvents: (() => void) | null = null
onMounted(() => {
  disposeScheduleEvents = subscribeScheduleEvents((evt) => {
    if (evt.type === 'task_finished') loadSessions().catch(() => {})
  })
  disposeSessionEvents = subscribeAgentSessionEvents(() => {
    // 先拉列表、再刷新当前会话 —— 两步必须串行（见 useAgentChat 里同名函数的注释）
    handleExternalSessionsChanged().catch(() => {})
  })
})
onBeforeUnmount(() => {
  disposeScheduleEvents?.()
  disposeScheduleEvents = null
  disposeSessionEvents?.()
  disposeSessionEvents = null
})

/**
 * 外部入口（目前只有 Git 视图「AI 项目状态解读」下面的追问 chips）：把问题发进对话。
 * 与服务端口径同旧追问区：问题卡的 prompt 与用户手输的文本没有区别，
 * 带 dirStatus/dirSummary 时固定 g ai 引擎 + 目录上下文。
 */
defineExpose({
  async askQuestion(text: string, ctx?: { dirStatus?: unknown[]; dirSummary?: string }) {
    activeTab.value = 'chat'
    chatPage.value = 'chat'
    await sendMessage(text, [], ctx
      ? { engine: 'gai', dirStatus: ctx.dirStatus, dirSummary: ctx.dirSummary }
      : undefined)
    await nextTick()
    scrollToBottom()
  },
})
</script>

<template>
  <div ref="rootRef" class="agent-view">
    <!-- ═══ 宽屏：左侧会话列表（只在「对话」Tab 显示）═══
         窄屏时这一整块不渲染，会话列表改成 body 里的一个整页（见 .agent-list-page）。
         v-show 而非 v-if：切到定时/广场再回来，列表的滚动位置不丢（display:none
         不占 flex 空间，布局与 v-if 逐像素一致）。 -->
    <aside
      v-show="activeTab === 'chat' && !narrow"
      class="agent-sidebar"
      :class="{ 'is-convs-collapsed': convListCollapsed }"
      :style="{ width: (convListCollapsed ? CONV_RAIL_WIDTH : sidebarWidth) + 'px' }"
      @input="onConversationSearchInput"
    >
    <!-- 来源筛选条：放在 ConversationList 外部上方（固定高 28px，不遮挡库自己的搜索框、不随列表滚动跳动）。
         收起会话列表时一并隐藏，不占 40px 收纳条的位置。 -->
    <div
      v-show="!convListCollapsed"
      class="agent-source-filter"
      role="group"
      :aria-label="$t('@AGENT:按来源筛选')"
    >
      <button
        v-for="opt in sourceFilterOptions"
        :key="opt.value"
        type="button"
        class="agent-source-filter__btn"
        :class="{ active: sessionSourceFilter === opt.value }"
        :aria-pressed="sessionSourceFilter === opt.value"
        @click="sessionSourceFilter = opt.value"
      >{{ opt.label }}</button>
      <button
        type="button"
        class="agent-source-filter__btn"
        :class="{ active: onlyRunningFilter }"
        :aria-pressed="onlyRunningFilter"
        :title="$t('@AGENT:只显示正在生成的会话')"
        @click="onlyRunningFilter = !onlyRunningFilter"
      >{{ $t('@AGENT:生成中') }}</button>
    </div>
    <!-- 会话列表：UI 与交互都在组件库的 ConversationList 里（含收起 / 展开）。
         搜索框的正文检索靠冒泡到上面 aside 的 @input —— 见 onConversationSearchInput -->
    <ConversationList
      class="agent-conversations"
      :items="conversationItems"
      :active-id="currentSessionId"
      :loading="sessionsLoading || sessionSearchLoading"
      :labels="conversationLabels"
      :more-actions="conversationMoreActions"
      :color-theme="configStore.ui.colorTheme"
      collapsible
      :collapsed="convListCollapsed"
      @update:collapsed="setConvListCollapsed"
      @select="selectSession"
      @new="handleNewSession"
      @rename="renameSession"
      @delete="handleDeleteSession"
      @more-action="handleConversationMoreAction"
    />
    </aside>

    <!-- 拖拽分隔条（收起时藏起来：40px 的收纳条没有可拖的余地） -->
    <div
      v-show="activeTab === 'chat' && !narrow && !convListCollapsed"
      class="sidebar-resizer"
      @mousedown="startResize"
      :class="{ active: isResizing }"
    ></div>

    <!-- ═══ 右侧：Tab 栏 + 内容区 ═══ -->
    <main class="agent-chat-area">
      <nav class="agent-tabs" role="tablist">
        <button
          v-for="tab in tabs"
          :key="tab.id"
          type="button"
          class="agent-tab"
          :class="{ active: activeTab === tab.id }"
          role="tab"
          :aria-selected="activeTab === tab.id"
          :title="tab.label"
          :aria-label="tab.label"
          @click="activeTab = tab.id"
        >
          <el-icon><component :is="tab.icon" /></el-icon>
          <!-- 紧凑态（dock 默认 560px 面板）只留图标，文字进 tooltip；
               最大化后宽度 ≥680，恢复完整文字 tab -->
          <span v-if="!tabsCompact">{{ tab.label }}</span>
        </button>

        <!-- ═══ 引擎选择器 ═══
             与工作台执行器下拉同一套交互（点击展开、未安装标出来、点了直接开安装弹窗）。
             下拉本体收口在 AgentEngineSelector，文件空间 g ai 面板复用同一份实现。
             会话一旦落盘就置灰：引擎在会话建立时锁定（三家续聊标识互不通用），要换请新建。 -->
        <AgentEngineSelector
          v-if="activeTab === 'chat'"
          class="agent-engine"
          :engine="displayEngine"
          :locked="isEngineLocked"
          @select="handleEngineSelect"
        />

        <!-- 模型切换下拉由组件库内置在底部输入框工具条（传 modelOptions / modelValue 即可），
             Tab 栏右端只摆引擎选择器 / 静默徽标。
             「复制会话」已搬进左侧会话列表条目的「更多」（三个点）菜单 ——
             那里能复制任意一条会话，不用先点开它（见 conversationMoreActions）。 -->

        <!-- 本轮静默：挂在 Tab 行最右端（与引擎 / 复制同一条右对齐线）。
             等回答时不算静默 —— 那一轮挂着是在等用户点选项（见 ChatSilenceBadge 文件头）。
             紧凑态也显示：图标行的剩余宽度放得下这枚 ~90px 徽标，而「静默 N 秒」
             正是用户盯着面板时最需要的信号；TABS_SILENCE_MIN_WIDTH 那条门槛是给
             整行文字 tab 定的，紧凑行不适用。 -->
        <ChatSilenceBadge
          v-if="activeTab === 'chat' && (tabsCompact || chatAreaWidth >= TABS_SILENCE_MIN_WIDTH)"
          class="agent-silence"
          :silent-ms="silentMs"
          :streaming="isStreaming && !questionPanel"
        />
      </nav>

      <div class="agent-tab-body">
        <!-- ── 对话 ──
             这里必须 **常驻挂载、只切显隐**（v-show 而不是 v-if）：
             草稿文字与附件都是 ChatInput 的内部状态，宿主没有持久化，卸载就全丢；
             常驻还能让切 Tab 时进行中的流式渲染不断。
             代价是 v-show 不能参与 v-if / v-else-if 链 —— 所以下面三块各自独立 v-if。 -->
        <div v-show="activeTab === 'chat'" class="agent-chat-pane">
          <!-- 窄屏 · 会话列表页：列表独占整页。
               整页列表没有「收起」的去处，而库从 0.1.0-beta.30 起默认带收起按钮 —— 显式关掉 -->
          <div
            v-if="narrow && chatPage === 'list'"
            class="agent-list-page"
            @input="onConversationSearchInput"
          >
            <div class="agent-source-filter" role="group" :aria-label="$t('@AGENT:按来源筛选')">
              <button
                v-for="opt in sourceFilterOptions"
                :key="opt.value"
                type="button"
                class="agent-source-filter__btn"
                :class="{ active: sessionSourceFilter === opt.value }"
                :aria-pressed="sessionSourceFilter === opt.value"
                @click="sessionSourceFilter = opt.value"
              >{{ opt.label }}</button>
              <button
                type="button"
                class="agent-source-filter__btn"
                :class="{ active: onlyRunningFilter }"
                :aria-pressed="onlyRunningFilter"
                :title="$t('@AGENT:只显示正在生成的会话')"
                @click="onlyRunningFilter = !onlyRunningFilter"
              >{{ $t('@AGENT:生成中') }}</button>
            </div>
            <ConversationList
              class="agent-conversations"
              :items="conversationItems"
              :active-id="currentSessionId"
              :loading="sessionsLoading || sessionSearchLoading"
              :labels="conversationLabels"
              :more-actions="conversationMoreActions"
              :color-theme="configStore.ui.colorTheme"
              :collapsible="false"
              @select="selectSession"
              @new="handleNewSession"
              @rename="renameSession"
              @delete="handleDeleteSession"
              @more-action="handleConversationMoreAction"
            />
          </div>

          <!-- 对话页（窄屏时顶上多一条返回条；宽屏左侧就摆着列表，不需要） -->
          <template v-else>
            <div v-if="narrow" class="agent-page-bar">
              <button
                type="button"
                class="agent-page-back"
                :title="$t('@AGENT:返回会话列表')"
                :aria-label="$t('@AGENT:返回会话列表')"
                @click="chatPage = 'list'"
              >
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                  <line x1="19" y1="12" x2="5" y2="12" /><polyline points="12 19 5 12 12 5" />
                </svg>
              </button>
              <span class="agent-page-title">{{ currentSessionTitle }}</span>
            </div>

            <!--
              模型被自动切换过的常驻提示条。
              原先只在右下角弹一个几秒就消失的 ElMessage —— 用户根本看不出模型换了
              （2026-12-30 用户报）。这里贴在对话区顶部常驻；切会话 / 新建会话 /
              手动改选模型后消失（状态在 useAgentChat 的 modelSwitchNotice）。
            -->
            <div v-if="modelSwitchNotice" class="agent-model-switch-notice" role="status">
              <el-icon class="agent-model-switch-notice__icon"><Warning /></el-icon>
              <span class="agent-model-switch-notice__text">
                {{ $t('@AGENT:模型 {from} 调用失败，已自动切换到 {to}', {
                  from: modelSwitchNotice.from,
                  to: modelSwitchNotice.to
                }) }}
                <span v-if="modelSwitchNotice.reason" class="agent-model-switch-notice__reason">
                  （{{ modelSwitchNotice.reason }}）
                </span>
              </span>
              <button
                type="button"
                class="agent-model-switch-notice__close"
                :title="$t('@AGENT:关闭提示')"
                :aria-label="$t('@AGENT:关闭提示')"
                @click="modelSwitchNotice = null"
              >×</button>
            </div>

            <!--
              对话宿主：单独开一层裁剪边界。
              欢迎页在矮/窄窗口里会比可用高度还高，而它是垂直居中的 —— 溢出的部分
              会**向上**跑出 .acu-chat，盖到刚加的返回条上（把返回条的点击也一起吃掉，
              e2e 实测就是这个症状）。宿主的 overflow:hidden 把它裁在自己这一格里。
            -->
            <div
              class="agent-chat-host"
              ref="chatHostRef"
              :style="welcomeAvatarStyle"
              @click.capture="onModelPickerTriggerClick"
            >
              <!-- 加载中 -->
              <div v-if="sessionLoading" class="chat-loading">
                <el-icon class="is-loading" :size="32"><Loading /></el-icon>
                <span>{{ $t('@AGENT:加载会话中...') }}</span>
              </div>

              <!-- ChatContainer -->
              <ChatContainer
                v-else
                ref="chatContainerRef"
                :messages="chatMessages"
                :preset-questions="presetQuestions"
                :preset-loading="presetLoading"
                :preset-loading-text="presetLoadingText"
                :welcome-title="welcomeTitle"
                :welcome-description="welcomeDescription"
                :assistant-name="assistantName"
                :assistant-avatar="assistantAvatar"
                :theme="chatTheme"
                :color-theme="configStore.ui.colorTheme"
                :generating="currentSessionGenerating"
                :allow-queue="true"
                :queued="queuedMessages"
                :queue-paused="queuePaused"
                :queue-labels="queueLabels"
                :upload-config="{ accept: AGENT_UPLOAD_ACCEPT }"
                :context-usage="inputContextUsage"
                :git-branch="gitStore.currentBranch || undefined"
                :model="inputModelProp || undefined"
                :model-icon="inputModelIconProp || undefined"
                :model-options="modelSelectOptions"
                :model-value="showExternalModelPicker ? externalModelSelection : undefined"
                :model-disabled="modelSelectDisabled"
                :model-labels="modelSelectLabels"
                @update:model-value="onExternalModelSelect"
                :file-space="currentFileSpace"
                :file-spaces="fileSpaces"
                :file-space-labels="fileSpaceLabels"
                :placeholder="isStreaming ? $t('@AGENT:生成中，发送后会排队，等本轮跑完自动接上…') : $t('@AGENT:输入消息，Enter 发送')"
                :question="questionPanel"
                :question-submitting="answeringQuestion"
                :question-labels="questionLabels"
                :file-changes-labels="fileChangeLabels"
                :file-changes-default-collapsed="true"
                :summary-config="summaryConfig"
                :plan-config="{ labels: { title: $t('@AGENT:计划'), raw: $t('@AGENT:原始参数') } }"
                :message-rail-config="MESSAGE_RAIL_CONFIG"
                :message-meta-config="MESSAGE_META_CONFIG"
                @send="onSend"
                @select="onSelectPreset"
                @update:file-space="onFileSpaceChange"
                @stop="stop"
                @unqueue="removeQueuedMessage"
                @edit-queued="onEditQueuedMessage"
                @flush-queued="flushQueued"
                @answer="answerQuestion"
                @retry="retryTurn"
              >
              </ChatContainer>
            </div>
          </template>

          <!--
            当前文档上下文卡：与添加的附件同处一行、同一副样子。
            组件库的 ChatContainer / ChatInput 没有任何插槽，只能往 `.acu-input-wrap`
            插一个锚点（syncContextSlot 负责），再把卡片 Teleport 进去；
            有附件行时锚点住进它内部，卡片就是那一行的 flex item（详见 script 里那段）。
          -->
          <Teleport v-if="contextSlot" :to="contextSlot">
            <div v-if="showContextCard" class="agent-context-att" :title="props.contextFilePath || ''">
              <svg class="agent-context-att-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>
                <polyline points="14 3 14 8 19 8"/>
              </svg>
              <span class="agent-context-att-name">{{ props.contextFileName }}</span>
              <button
                type="button"
                class="agent-context-att-remove"
                :title="$t('@EDITOR:不引用当前文档')"
                :aria-label="$t('@EDITOR:不引用当前文档')"
                @click="contextDismissed = true"
              >
                <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" aria-hidden="true">
                  <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
                </svg>
              </button>
            </div>

            <!-- 项目上下文 chip：与「文件空间」并列，显示当前会带上的项目，可 × 掉或换来源（复审 C1） -->
            <div class="agent-project-focus-chip" :class="{ 'is-none': projectFocusMode === 'none' }" @keydown.esc="projectMenuOpen = false">
              <span class="agent-project-focus-chip__label">{{ $t('@AGENT:项目上下文') }}</span>
              <button
                type="button"
                class="agent-project-focus-chip__name"
                :title="$t('@AGENT:点击切换项目上下文来源（跟随看板 / 固定 / 不指定）')"
                @click="projectMenuOpen = !projectMenuOpen"
              >{{ projectFocusDisplayName }}</button>
              <button
                v-if="projectFocusMode !== 'none' && effectiveWorkspaceFocus?.path"
                type="button"
                class="agent-project-focus-chip__close"
                :title="$t('@AGENT:本次对话不带工作台项目上下文')"
                :aria-label="$t('@AGENT:不带项目上下文')"
                @click="setProjectFocusMode('none')"
              >×</button>
              <div v-if="projectMenuOpen" class="agent-project-focus-menu">
                <button
                  type="button"
                  :class="{ active: projectFocusMode === 'follow' }"
                  @click="setProjectFocusMode('follow')"
                >{{ $t('@AGENT:跟随看板') }}（{{ boardFocusName || $t('@AGENT:未选项目') }}）</button>
                <button
                  type="button"
                  :class="{ active: projectFocusMode === 'none' }"
                  @click="setProjectFocusMode('none')"
                >{{ $t('@AGENT:不指定项目') }}</button>
                <button
                  v-if="effectiveWorkspaceFocus?.path"
                  type="button"
                  :class="{ active: projectFocusMode === 'pinned' }"
                  @click="setProjectFocusMode('pinned')"
                >{{ $t('@AGENT:固定到当前项目') }}（{{ projectFocusDisplayName }}）</button>
              </div>
            </div>
            <span class="agent-file-space-chip" :title="currentFileSpace || $t('@WORKBENCH:未指定')">
              {{ $t('@AGENT:文件空间') }} {{ fileSpaceDisplayLabel }}
            </span>
          </Teleport>

          <!-- 任务回执摘要下方的操作条（打开任务 / 查看输出 / 复制任务 ID），锚点贴在对应回执消息后（复审 C2） -->
          <Teleport v-for="item in receiptSlots" :key="item.id" :to="item.el">
            <TaskReceiptActions :receipt="item.receipt" @open-task="onReceiptOpenTask" />
          </Teleport>

          <!--
            首屏空态「继续上次」：保留库的简短欢迎语与现有预设，在预设下方追加一块扁平快捷区。
            只读现有 sessions / fileSpaces，不新增后端接口；点会话走 selectSession，点项目走 setCurrentFileSpace。
          -->
          <Teleport v-if="continueSlot" :to="continueSlot">
            <div v-if="showContinueLast" class="agent-continue-last">
              <div class="agent-continue-last__heading">{{ $t('@AGENT:继续上次') }}</div>
              <div v-if="recentContinueSessions.length" class="agent-continue-last__group">
                <div class="agent-continue-last__label">{{ $t('@AGENT:最近会话') }}</div>
                <ul class="agent-continue-last__list">
                  <li v-for="s in recentContinueSessions" :key="s.sessionId">
                    <button
                      type="button"
                      class="agent-continue-last__item"
                      :title="s.title"
                      @click="onContinueSession(s.sessionId)"
                    >
                      <span class="agent-continue-last__name">{{ s.title }}</span>
                      <span v-if="s.timeText" class="agent-continue-last__time">{{ s.timeText }}</span>
                    </button>
                  </li>
                </ul>
              </div>
              <div v-if="!peerEngine && frequentContinueProjects.length" class="agent-continue-last__group">
                <div class="agent-continue-last__label">{{ $t('@AGENT:常用项目') }}</div>
                <div class="agent-continue-last__projects">
                  <button
                    v-for="p in frequentContinueProjects"
                    :key="p.value"
                    type="button"
                    class="agent-continue-last__project"
                    :title="p.title || p.value"
                    @click="onContinueProject(p.value)"
                  >{{ p.label }}</button>
                </div>
              </div>
            </div>
          </Teleport>


          <!-- 派发执行器：dock 的对话就是"主 Agent"—— 聊着聊着可以直接把活派到看板
               （服务端按请求里的 allowDispatch 注入派发策略）。g ai 用内置 dispatch_task；
               外部 CLI 引擎通过 g mcp call workbench_dispatch 派发。这一行交代"派出去的
               活谁跑"，与工作台指令栏共用同一份全局选择；外部引擎跟随设置里的默认执行器，
               所以那里不摆选择器、只给一句说明。 -->
          <div class="agent-dispatch-foot">
            <p v-if="usesMcpDispatch" class="agent-dispatch-notice">
              {{ $t('@WORKBENCH:当前引擎「{name}」通过 g mcp 派发任务（执行器跟随设置里的默认值）', { name: agentEngineName(displayEngine) }) }}
            </p>
            <p v-else-if="noExecutorInstalled" class="agent-dispatch-notice agent-dispatch-notice--warn" role="status">
              <el-icon class="agent-dispatch-notice-icon"><Warning /></el-icon>
              <span>{{ $t('@WORKBENCH:未检测到本地可用的 CLI 执行器，无法派发任务') }}</span>
            </p>
            <template v-else>
              <span class="agent-dispatch-label">{{ $t('@WORKBENCH:派发执行器') }}</span>
              <TaskExecutorPicker
                :readonly="hasPriority"
                :value="dispatchTarget"
                :title="hasPriority
                  ? $t('@AGENT:按派发优先级挑选（{chain}）', { chain: priorityChainTitle })
                  : $t('@WORKBENCH:它派出去的任务由这个执行器跑（与执行按钮的临时切换共用）')"
              />
              <!-- 2026-12-31：原来这句写「按优先级挑，去「设置」里调整」——前面只读胶囊上
                   已经有一枚「按优先级」小标，这里再写一遍"按优先级"是重复，而且「去设置里调整」
                   还得用户自己去翻 Tab。现在把调整入口做成可点链接：直接切到「助手设置」
                   并滚到「派发设置」区块（见 openDispatchSettings）。 -->
              <span class="agent-dispatch-hint">
                <template v-if="hasPriority">
                  <button
                    type="button"
                    class="agent-dispatch-link"
                    @click="openDispatchSettings"
                  >{{ $t('@AGENT:去「助手设置」调整') }}</button>
                </template>
                <template v-else>{{ $t('@WORKBENCH:任务会落到看板，跑完有完成提示') }}</template>
              </span>
            </template>
          </div>
        </div>

        <!-- ── 定时任务 ── -->
        <SchedulePanel
          v-if="activeTab === 'schedule'"
          @open-session="handleScheduleOpenSession"
        />

        <!-- ── Skill 广场 / MCP 广场 ── -->
        <MarketplacePanel v-if="activeTab === 'skill' || activeTab === 'mcp'" :type="marketplaceType" />

        <!-- ── 助手设置（提示词设置 + 派发设置；2026-12-31 从「设置」改名以区别右上角齿轮）── -->
        <AgentPromptSettings v-if="activeTab === 'settings'" :class="{ 'is-dispatch-highlight': dispatchHighlight }">
          <DispatchSettings />
        </AgentPromptSettings>
      </div>
    </main>
  </div>
</template>

<style scoped lang="scss">
.agent-view {
  display: flex;
  height: 100%;
  min-height: 0;
  background: var(--bg-container);
}

/* ── 左侧侧边栏 ─────────────────────────────────── */
.agent-sidebar {
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-panel);
  border-right: 1px solid var(--border-color);
  overflow: hidden;
  /* 收起 / 展开的收放动画（与主 Agent 控制台折叠同一条曲线）。
     拖动分隔条那一路没有过渡 —— 它直接改 sidebarWidth，慢半拍会像拽橡皮筋。 */
  transition: width var(--transition-base) var(--ease-custom);
}

/* 来源筛选条：28px 高的紧凑分段控件，扁平风（激活浅色底 + 主色文字，无描边卡片）。
   放在列表外上方固定位置，布局不跳动、不遮挡库内的搜索框与新建按钮。 */
.agent-source-filter {
  flex: none;
  display: flex;
  align-items: center;
  gap: 2px;
  height: 28px;
  margin: 8px 12px 0;
  padding: 2px;
  background: var(--bg-panel);
  border-radius: var(--radius-sm, 6px);
}
.agent-source-filter__btn {
  flex: 1 1 0;
  min-width: 0;
  height: 24px;
  padding: 0 6px;
  border: none;
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--font-size-xs);
  line-height: 1;
  white-space: nowrap;
  cursor: pointer;
  transition: var(--transition-ui-fast);

  &:hover {
    color: var(--text-primary);
    background: var(--bg-hover);
  }
  &.active {
    background: var(--tint-primary-10);
    color: var(--color-primary);
    font-weight: 600;
  }
  &:focus-visible {
    outline: var(--focus-outline);
    outline-offset: -1px;
  }
}

/* 会话列表用组件库的 ConversationList（搜索/新建/重命名/删除/收起都在组件里） */
.agent-conversations {
  flex: 1;
  min-height: 0;
  padding: 10px 12px 10px;
}

/* 2026-12-25 间距：库的 `.acu-conv-item + .acu-conv-item` 是 3px，会话条目之间贴得
   只剩一道缝；这里抬到 6px。`:not(.is-compact)` 是让库自己的紧凑态（is-compact 时
   显式 0）不被这条覆盖 —— 紧凑态仍归库管。 */
.agent-sidebar :deep(.acu-conv:not(.is-compact) .acu-conv-item + .acu-conv-item) {
  margin-top: 6px;
}

/* 会话列表图标随会话引擎切换（见 utils/agentConversations 的 conversationIconOf）：
   组件库把 icon.title 输出成 .acu-conv-icon--custom 的 title 属性，用产品名（不随语言变）
   匹配 —— 深色下 codex 纯黑标要反相成白，opencode 暗色方砖补一圈极窄浅色描边
   （口径同 styles/dark-theme.scss 的 .icon-invert-dark / .icon-outline-dark）。 */
html[data-theme="dark"] .agent-view :deep(.acu-conv-icon--custom[title="Codex"] img) {
  filter: invert(1);
}
html[data-theme="dark"] .agent-view :deep(.acu-conv-icon--custom[title="OpenCode"] img) {
  filter: drop-shadow(0 0 0.7px rgba(255, 255, 255, 0.65));
}

/* 收起态：40px 的收纳条 —— 常态那份「左 12 右 6」的内边距得让开，
   否则收纳条只剩 22px，竖排文案会被裁掉（数值见 CONV_RAIL_WIDTH 的注释） */
.agent-sidebar.is-convs-collapsed .agent-conversations {
  padding: 10px 4px 8px;
}

/* ── 拖拽分隔条 ─────────────────────────────────── */
.sidebar-resizer {
  width: 4px;
  flex-shrink: 0;
  cursor: var(--cursor-col-resize);
  background: transparent;
  transition: background var(--transition-fast) ease;

  &:hover,
  &.active {
    background: var(--color-primary);
    opacity: 0.3;
  }
}

/* ── 右侧对话区 ─────────────────────────────────── */
.agent-chat-area {
  container-type: inline-size;
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  position: relative;
  overflow: hidden;
}

/* ── 顶部 Tab 栏 ────────────────────────────────── */
/* ── 引擎选择器 ───────────────────────────────────────────────
   放 Tab 行右端：常驻可见、不挤占对话区、也不用改组件库的 ChatContainer。
   （按钮自身样式收口在 AgentEngineSelector，这里只管它在 Tab 行里的位置） */
.agent-engine {
  margin-left: auto;
}

/* 模型选择器的触发器、下拉与状态点样式全部在组件库（.acu-input-model / .acu-model-*）里，宿主不再单独维护 */

.agent-silence { margin-left: 6px; }

.agent-tabs {
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 9px 14px;
  flex-shrink: 0;
  flex-wrap: wrap;
  background: var(--bg-container);
  box-shadow: inset 0 -1px var(--border-color-light);
}

.agent-tab {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  border: 0;
  border-radius: var(--radius-lg);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-mid);
  font-family: inherit;
  white-space: nowrap;
  cursor: pointer;
  transition: var(--transition-ui-fast);

  &:hover { background: var(--bg-hover); }
  &:focus-visible { outline: var(--focus-outline); }
  &.active {
    color: var(--color-primary);
    background: var(--tint-primary-10);
    font-weight: 600;
  }
}

@container (max-width: 620px) {
  .agent-tabs { gap: 2px; padding: 6px 8px; }
  .agent-tab { padding: 7px 8px; gap: 4px; }
}

.agent-tab-body {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 对话 Pane 保持原有的纵向布局 */
.agent-chat-pane {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  position: relative;
  overflow: hidden;
}

/* 广场面板占满剩余空间 */
.agent-tab-body > :deep(.marketplace-panel) {
  flex: 1;
  min-height: 0;
}

.chat-loading {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  color: var(--text-meta);
  font-size: var(--font-size-base);
}

/* ── 窄屏：会话列表页 / 对话页 ─────────────────────────
   面板放不下并排两栏时（阈值见 useNarrowPane，默认 680px），
   改成两个整页轮换：点会话进对话、左上角返回箭头回列表。 */
.agent-list-page {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background: var(--bg-panel);

  .agent-source-filter {
    margin: 10px 14px 0;
  }

  /* 独占整页了，左右不用再迁就窄栏，给足留白 */
  .agent-conversations {
    padding: 10px 12px 10px 14px;
  }
}

.agent-page-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
  height: 34px;
  padding: 0 12px 0 6px;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-panel);
}

.agent-page-back {
  position: relative;
  width: 24px;
  height: 24px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--text-meta);
  cursor: pointer;
  transition: var(--transition-ui-fast);

  &:hover {
    background: var(--bg-hover);
    color: var(--text-secondary);
  }

  /* 2026-12-31 a11y：24px 返回按钮 → 命中区扩到 --hit-target-min（28px） */
  &::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: max(100%, var(--hit-target));
    height: max(100%, var(--hit-target));
    transform: translate(-50%, -50%);
  }
}

.agent-page-title {
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-mid);
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 对话宿主：自己开一层裁剪边界。
   欢迎页在矮/窄窗口里比可用高度还高、又是垂直居中的，溢出的部分会向上跑出
   .acu-chat 盖住返回条（连返回条的点击一起吃掉）。顺带给 .acu-chat 的
   height: 100% 一个明确的参照高度。 */
.agent-chat-host {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

/* 模型已自动切换的常驻提示条：贴在对话区顶部，切会话 / 新建 / 手动改选模型后消失。
   用 --role-active（琥珀）语义色铺一块 flat 的 tinted 底 + 左侧 3px 竖条，
   不做「圆角 + 单边框」（用户明确不喜欢那种样式）。 */
.agent-model-switch-notice {
  flex: none;
  display: flex;
  align-items: flex-start;
  gap: 8px;
  margin: 8px 14px 0;
  padding: 6px 8px 6px 10px;
  background: var(--role-active-surface);
  border-left: 3px solid var(--role-active-ink);
  color: var(--text-primary);
  font-size: var(--font-size-sm);
  line-height: 1.5;
}

.agent-model-switch-notice__icon {
  flex: none;
  margin-top: 1px;
  color: var(--role-active-ink);
  font-size: var(--font-size-base);
}

.agent-model-switch-notice__text {
  flex: 1;
  min-width: 0;
  word-break: break-word;
}

.agent-model-switch-notice__reason {
  color: var(--text-secondary);
}

.agent-model-switch-notice__close {
  flex: none;
  width: 20px;
  height: 20px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-md);
  line-height: 1;
  cursor: pointer;

  &:hover {
    color: var(--text-primary);
  }
}

/* g ai 头像是仓库自有的彩色标识（自带底色），不要再套组件库那层浅色圆底 ——
   它的背景是透明的，叠上去会在图标后面露出一个灰圈。 */
.agent-chat-host :deep(.acu-avatar--left) {
  background: transparent;
}

/* 派发执行器行：贴在输入框下方，交代"派出去的活谁跑"。
   保持平铺（不加分隔线/底色）—— 它是输入区的脚注，不是独立区块。 */
.agent-dispatch-foot {
  flex: none;
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
  padding: 6px 16px 10px;
  background: var(--bg-container);
  justify-content: center;
  font-size: var(--font-size-xs);
  line-height: 1.5;
  color: var(--text-meta);
}

.agent-dispatch-label {
  color: var(--text-secondary);
}

/* 2026-12-31：hint 里的「去「助手设置」调整」—— 文字链接，不是按钮块 */
.agent-dispatch-link {
  padding: 0 2px;
  border: none;
  background: transparent;
  color: var(--color-primary);
  font: inherit;
  cursor: pointer;
  text-decoration: underline;
  text-underline-offset: 2px;
  text-decoration-color: color-mix(in srgb, var(--color-primary) 40%, transparent);
}
.agent-dispatch-link:hover {
  text-decoration-color: currentColor;
}
.agent-dispatch-link:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
  border-radius: var(--radius-xs);
}

/* 滚到派发设置后给一小段高亮，告诉用户"就是这块"（只闪底色，不画边框） */
.agent-view :deep(.aps.is-dispatch-highlight .dps) {
  animation: agent-dispatch-flash 1.6s var(--ease-custom);
}
@keyframes agent-dispatch-flash {
  0%, 30% { background: var(--tint-primary-12); }
  100% { background: transparent; }
}

.agent-dispatch-notice {
  margin: 0;
  color: var(--text-meta);
}

/* 本机一个执行器都没装：用警示胶囊说清原因，别把一个跑不了的默认名摆出来 */
.agent-dispatch-notice--warn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 3px 10px;
  border: 1px solid color-mix(in srgb, var(--color-warning, var(--color-warning-light)) 32%, transparent);
  background: color-mix(in srgb, var(--color-warning, var(--color-warning-light)) 8%, transparent);
  color: color-mix(in srgb, var(--color-warning, var(--color-warning-light)) 75%, var(--text-primary));
  border-radius: var(--radius-pill, 999px);
}

.agent-dispatch-notice-icon {
  flex: none;
  font-size: var(--font-size-sm);
}

/* ── 本轮元信息：用时钉气泡头部右端，token 用量 + 对话结束时间留在操作栏那一行 ──
   库把元信息行（用时 / tokens / 时间）渲染在气泡**下方**那行操作栏里。操作栏左侧的
   复制 / 重新生成按钮平时 opacity:0，若三项都挂右边会像掉队的一小段字（用户 2026-10-09
   截图指出）—— 所以只把**用时项**绝对定位到气泡本体右上角（与「g ai」那一行同排）；
   token 用量和对话结束时间留在 footer 的 inline flex 流里，紧挨操作按钮右侧。
 整行三项目前都是「悬停才淡入」（MESSAGE_META_CONFIG 的 visibility:'hover'，2026-12-27 起），
 库给行挂 is-meta-hover、非悬停时 .acu-message-meta opacity:0，钉在头部的用时会跟着整行一起隐。
   库的 MessageMetaConfig 没有单项定位能力、也没有插槽，只能盖样式。

   定位基准必须**钉住宽度**：库只给 max-width，这一列是 shrink-to-fit 的 —— 内容一短
   （pending 的三个点 / 一句「好的」）它的右缘就缩到名字旁边，`right: 0` 的用时会跟着跑到
   左边压在「g ai」上（用户 2026-10-09 第二次截图：同一屏里长回答的在右、短回答的在左）。
   钉成库自己那个上限后，用时的 x 就恒定了。**只钉 assistant 行**：user 行不显示 meta，
   而且它靠 `align-items: flex-end` 靠右，一并钉宽会把它的气泡挪到左边去。
   该规则必须成对存在 —— 只写 position: relative 是「页面照样渲染、只有位置不对」的
   静默失效，所以源码守卫按成对钉死（agentConversations.test.ts）。 */
.agent-chat-host :deep(.acu-bubble-row.is-assistant .acu-bubble-main) {
  position: relative;
  width: var(--acu-bubble-max-width);
  max-width: var(--acu-bubble-max-width);
}
/* 基准被钉宽后，气泡本体继续按内容收窄 —— 短回答的外观与改前逐像素一致
   （长回答的 max-content 本来就顶到上限，收不收都一样宽）。 */
.agent-chat-host :deep(.acu-bubble-row.is-assistant .acu-bubble) {
  align-self: flex-start;
}
/* 只把用时项脱离文档流钉到右上角；.acu-message-meta 回到 footer 的 inline 流里 */
.agent-chat-host :deep(.acu-bubble-row.is-assistant .acu-meta-item.is-duration) {
  position: absolute;
  top: 0;
  right: 0;
}
/* 用时脱离流后 tokens 仍是第二个 DOM 项，库的相邻分隔点会变成行首「· ↑…」 */
.agent-chat-host :deep(.acu-meta-item.is-duration + .acu-meta-item::before) {
  content: none;
  margin: 0;
}

/* 排队条带换成本项目「待处理」档的语义色 —— 与任务执行页那条（.wb-simple-chat__footer）同一副面孔。
   库给 --acu-queue-* 四个变量就是留给宿主做这件事的，所以这里只映射颜色，不碰它的 class。 */
.agent-chat-host :deep(.acu-input-queue) {
  --acu-queue-edge: var(--role-pending-edge);
  --acu-queue-surface: var(--role-pending-surface);
  --acu-queue-ink: var(--role-pending-ink);
  --acu-queue-wash: var(--role-pending-wash);
}

/* 欢迎页沿用用户设置的智能体头像，裁掉方形图片的底角。 */
.agent-chat-host :deep(.acu-welcome-logo) {
  width: 54px;
  height: 54px;
  border-radius: var(--radius-full);
  background: var(--welcome-avatar) center / cover no-repeat;
  box-shadow: 0 0 0 4px var(--acu-card-bg), var(--shadow-md);
}
.agent-chat-host :deep(.acu-welcome-logo > svg) { display: none; }
.agent-chat-host :deep(.acu-welcome-desc) {
  max-width: min(90%, 42em);
  text-wrap: pretty;
}

/* ── 输入框工具条减负：模型名完整可读 ───────────────────────
   库 beta.63 工具条里真实渲染的控件只有：附件按钮（uploadConfig.enabled 可关）、
   文件空间 chip（fileSpaces !== undefined 渲染）、git 分支展示片（gitBranch 非空渲染，
   保留以符合 verify-agent-input-facts.cjs 与既有分支展示契约）、上下文占用圆环
   （contextUsage 非空渲染）、模型选择器（modelOptions 非空）与发送/停止按钮 ——
   任务描述里的铃铛 / emoji / 导出 / 盾牌 / 回退 / ··· 在本库版本中并不存在。
   这里不用破坏性 CSS 隐藏任何按钮，只用 flex 优先级保证 1280px（扣 280 侧栏与内边距后
   聊天区约 950px）下模型名不被目录 chip 挤压成只剩箭头：模型选择器优先级最高、
   label 不收缩；目录 chip 在空间不足时先让位省略。 */
.agent-chat-host :deep(.acu-input-model) {
  flex: 0 0 auto;
  max-width: min(100%, 420px);
}
.agent-chat-host :deep(.acu-input-model .acu-input-chip.is-model-select) {
  max-width: 100%;
}
.agent-chat-host :deep(.acu-input-model .acu-input-chip-label) {
  flex: 0 1 auto;
  min-width: 0;
}
.agent-chat-host :deep(.acu-input-space) {
  flex: 0 1 auto;
  min-width: 0;
  max-width: 150px;
}

/* ── 首屏「继续上次」快捷区：扁平、无圆角描边卡片堆 ─────────────
   锚点 .agent-continue-slot 由 JS 动态创建（无 scoped 属性），容器规则走 :deep()；
   内部元素由本组件 Teleport 渲染、自带 scoped 属性，普通 class 规则即可命中。 */
.agent-chat-host :deep(.agent-continue-slot) {
  width: calc(100% - 32px);
  max-width: 860px;
  margin: 14px auto 4px;
}
.agent-continue-last {
  text-align: left;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}
.agent-continue-last__heading {
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--text-meta);
  letter-spacing: 0.04em;
  margin-bottom: 4px;
}
.agent-continue-last__group + .agent-continue-last__group {
  margin-top: 10px;
}
.agent-continue-last__label {
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  margin-bottom: 2px;
}
.agent-continue-last__list {
  list-style: none;
  margin: 0;
  padding: 0;
}
.agent-continue-last__item {
  display: flex;
  align-items: baseline;
  justify-content: space-between;
  gap: 12px;
  width: 100%;
  min-height: 28px;
  padding: 4px 8px;
  border: none;
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  color: var(--text-primary);
  font: inherit;
  text-align: left;
  cursor: pointer;

  &:hover {
    background: var(--bg-hover);
  }
  &:focus-visible {
    outline: var(--focus-outline);
    outline-offset: -2px;
  }
}
.agent-continue-last__name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-continue-last__time {
  flex: none;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
.agent-continue-last__projects {
  display: flex;
  flex-wrap: wrap;
  gap: 4px 14px;
}
.agent-continue-last__project {
  max-width: 220px;
  min-height: 28px;
  padding: 3px 6px;
  border: none;
  border-radius: var(--radius-xs, 4px);
  background: transparent;
  color: var(--color-primary);
  font: inherit;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  cursor: pointer;

  &:hover {
    background: var(--tint-primary-10);
  }
  &:focus-visible {
    outline: var(--focus-outline);
  }
}

/* ── 欢迎区预设卡片：末行自动铺满，不留孤零零的一张 ────────────────
   库里 .acu-welcome-grid 是 grid + repeat(auto-fit, minmax(280px, 1fr))，列数随面板
   宽度浮动（920px 上限下宽面板是 3 列）。5 条落进 3 列 = 3 + 1 + 1，而原来那条
   ":last-child 跨满整行"的规则会让落单的第 4 张留在第 2 行、第 5 张独占第 3 行拉满
   —— 排出来是「3 + 1 + 整行」，第 2 行右侧空两格，看着像漏了两张卡（实测症状）。

   改成 flex 换行：每张卡 flex-grow:1，于是**每一行**（含末行）都按行均分整行宽度，
   末行剩几张就分几份。宽面板 3+2、窄面板 2+2+1、单列，任何宽度下都不会留空洞，
   也不需要再写 nth-child 特例（预设条数变了也不会排歪）。 */
.agent-chat-host :deep(.acu-welcome-grid) {
  display: flex;
  flex-wrap: wrap;
}
.agent-chat-host :deep(.acu-welcome-grid > .acu-preset-q) {
  flex: 1 1 260px;
  min-width: 0;
}

/* ── 暗色主题适配 ───────────────────────────────── */
:global([data-theme='dark']) {
  .agent-sidebar {
    background: var(--bg-panel);
  }
}

/* ── 当前文档上下文卡：和添加的附件同处一行、同一副样子 ─────────
   锚点由 JS 插进库的输入框 DOM，动态创建的元素拿不到 scoped 属性，
   所以定位规则必须走 :deep()（卡片本体是 Teleport 进来的、带 scoped 属性，用普通规则）。
   形状逐项复刻 EditorAgentPanel 那份（同一个控件在两个宿主长得必须一样）。 */
.agent-chat-host :deep(.acu-input-wrap) > .agent-context-slot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--acu-space-2, 8px);
  padding: var(--acu-space-2, 8px) var(--acu-space-2, 8px) 0;
}
.agent-chat-host :deep(.acu-input-attachments) > .agent-context-slot {
  display: inline-flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
}

/* 项目上下文 chip 与文件空间标签：整块浅底色、无描边（复审 C1） */
.agent-project-focus-chip,
.agent-file-space-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  line-height: 1.5;
  padding: 2px 8px;
  border-radius: var(--radius-sm, 4px);
  background: var(--color-fill-secondary, rgba(0, 0, 0, 0.05));
  color: var(--text-secondary, #606266);
}
.agent-project-focus-chip {
  position: relative;
}
.agent-project-focus-chip.is-none {
  opacity: 0.8;
}
.agent-project-focus-chip__label {
  color: var(--text-tertiary, #909399);
}
.agent-project-focus-chip__name {
  border: none;
  background: transparent;
  padding: 0 2px;
  font-size: 12px;
  cursor: pointer;
  color: var(--text-primary, #303133);
  max-width: 200px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.agent-project-focus-chip__close {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--text-tertiary, #909399);
  font-size: 14px;
  line-height: 1;
  padding: 0 2px;
}
.agent-project-focus-chip__close:hover {
  color: var(--text-primary, #303133);
}
.agent-project-focus-menu {
  position: absolute;
  top: calc(100% + 4px);
  left: 0;
  z-index: 30;
  min-width: 200px;
  padding: 4px;
  background: var(--bg-container, #fff);
  box-shadow: 0 4px 16px rgba(0, 0, 0, 0.14);
  border-radius: var(--radius-sm, 4px);
  display: flex;
  flex-direction: column;
}
.agent-project-focus-menu button {
  border: none;
  background: transparent;
  text-align: left;
  padding: 6px 8px;
  font-size: 12px;
  cursor: pointer;
  color: var(--text-primary, #303133);
}
.agent-project-focus-menu button:hover,
.agent-project-focus-menu button.active {
  background: var(--color-fill-secondary, rgba(0, 0, 0, 0.06));
}

/* 卡片本体：逐项对齐库的 .acu-input-att-file（库的规则带 [data-v-...] 作用域，
   宿主侧用同名 class 命不中，只能复刻；颜色/圆角仍取库变量，跟随主题）。 */
.agent-context-att {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: var(--acu-space-2, 8px);
  max-width: 180px;
  padding: var(--acu-space-2, 8px) var(--acu-space-3, 12px);
  border: 1px solid var(--acu-border);
  border-radius: var(--acu-radius-sm, 8px);
  background: var(--acu-bg, var(--bg-container));
  color: var(--acu-text-secondary, var(--text-secondary));
  font-size: var(--acu-font-size-xs, 12px);
}

.agent-context-att-icon {
  flex-shrink: 0;
  opacity: 0.75;
}

.agent-context-att-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* 移除按钮：复刻库的 .acu-input-att-remove（悬在卡片右上角外边） */
.agent-context-att-remove {
  position: absolute;
  top: -6px;
  right: -6px;
  width: 18px;
  height: 18px;
  /* 2026-12-31 a11y：18px 移除按钮 → 命中区用 ::after 扩到 28px（视觉仍是小圆点，
     悬在卡片右上角，外扩后会盖住卡片右上角一小块，仍点得到卡片其他部分） */
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: var(--acu-radius-full, 999px);
  background: var(--acu-text, var(--text-primary));
  color: var(--acu-bg, var(--bg-container));
  cursor: pointer;
  box-shadow: var(--acu-shadow-sm, 0 1px 2px rgba(0, 0, 0, 0.2));
  transition: transform var(--acu-duration-fast, 0.15s) var(--acu-easing, ease);

  &:hover {
    transform: scale(1.12);
  }

  &:active {
    transform: scale(1.02);
  }

  &::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: max(100%, var(--hit-target));
    height: max(100%, var(--hit-target));
    transform: translate(-50%, -50%);
  }
}

/* 2026-12-31 a11y：会话列表行内操作（库 zen-ai-chat-ui 渲染的 23px 小按钮）用 :deep 扩命中区。
   库的按钮带 scoped data-v 属性，样式仍可命中；只加 ::after 不改视觉。 */
:deep(.acu-conv-action),
:deep(.acu-conv-more),
:deep(.acu-input-chip) {
  position: relative;
}
:deep(.acu-conv-action)::after,
:deep(.acu-conv-more)::after,
:deep(.acu-input-chip)::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
</style>
