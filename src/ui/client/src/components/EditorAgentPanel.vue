<template>
  <!--
    文件空间右侧的 g ai 对话面板。
    - 够宽（≥680px，判据同「智能体」视图）：左边一列会话历史 + 右边对话，历史**直接摆在那儿**，
      不用先点按钮翻过去；不够宽就折成两页，头部按钮来回翻
    - 输入框常驻底部：ChatContainer 传 show-input=false，输入框拆出来自己摆在面板最下方。
      于是两种形态、两个页面都有输入框 —— 列表页也能直接开聊，翻页时草稿与附件都不丢
    - 复用的都是组件库的独立导出：ConversationList（列表）+ ChatContainer（气泡区）+ ChatInput（输入框）
    - "当前打开的文档"通过请求级注入告知模型（sendMessage 的 openFilePath 选项）；
      它修饰的是**这一条消息的上下文**，所以做成附件卡片、搬进输入框内部（见 contextSlot）
    - 自己持有一个 useAgentChat 实例：runs/refs 与「对话」Tab 隔离，互不打断
  -->
  <!--
    全屏对话：盖住整个编辑区（左栏文件树不动）。父级负责把分隔条藏掉。
    absolute 而不是改 flex-basis —— Monaco 留在原地、状态不重建。
  -->
  <div ref="rootRef" class="editor-agent-panel" :class="{ 'is-fullscreen': fullscreen }">
    <div class="agent-panel-header">
      <!-- 窄屏的列表页：整条 header 让给「返回对话 + 标题」 -->
      <template v-if="narrow && page === 'list'">
        <button
          class="agent-panel-icon-btn agent-panel-back-btn"
          :title="$t('@EDITOR:返回对话')"
          :aria-label="$t('@EDITOR:返回对话')"
          @click="page = 'chat'"
        >
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <line x1="19" y1="12" x2="5" y2="12"/><polyline points="12 19 5 12 12 5"/>
          </svg>
        </button>
        <span class="agent-panel-title">{{ $t('@EDITOR:会话列表') }}</span>
      </template>

      <template v-else>
        <span class="agent-panel-title">{{ $t('@EDITOR:g ai 对话') }}</span>
      </template>

      <div class="agent-panel-spacer" />
      <!-- 本轮静默：与「智能体」页、主 Agent 控制台同一枚（等回答时不算静默） -->
      <ChatSilenceBadge
        v-if="!narrow || page === 'chat'"
        class="agent-panel-silence"
        :silent-ms="silentMs"
        :streaming="isStreaming && !questionPanel"
      />
      <!-- 引擎切换：与「智能体」视图同一套（同一个 AgentEngineSelector）。
           宽屏左边摆着历史，对话区一直在，所以常驻；窄屏只在对话页出现 ——
           列表页没有正在跑的对话，摆这儿只会挤占标题。 -->
      <AgentEngineSelector
        v-if="!narrow || page === 'chat'"
        class="agent-panel-engine"
        :engine="displayEngine"
        :locked="isEngineLocked"
        @select="onEngineSelect"
      />
      <!-- 「复制会话」在会话列表条目 hover 的「更多」（三个点）菜单里（见 conversationMoreActions）：
           列表里任何一条都能复制，不用先点开 —— 这里不再单独摆一枚按钮 -->
      <!-- 会话列表按钮：只有"列表是独立一页"时才需要它（宽屏列表就在旁边） -->
      <button
        v-if="narrow && page === 'chat'"
        class="agent-panel-icon-btn agent-panel-list-btn"
        :title="$t('@EDITOR:会话列表')"
        :aria-label="$t('@EDITOR:会话列表')"
        @click="page = 'list'"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
          <line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/>
          <line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/>
        </svg>
      </button>
      <button
        class="agent-panel-icon-btn agent-panel-fullscreen-btn"
        :title="fullscreen ? $t('@EDITOR:退出全屏对话') : $t('@EDITOR:全屏对话')"
        :aria-label="fullscreen ? $t('@EDITOR:退出全屏对话') : $t('@EDITOR:全屏对话')"
        @click="emit('toggle-fullscreen')"
      >
        <!-- 展开：四角朝外；收起：四角朝内（Tabler maximize / minimize） -->
        <svg v-if="!fullscreen" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M4 8V5a1 1 0 0 1 1-1h3"/><path d="M16 4h3a1 1 0 0 1 1 1v3"/>
          <path d="M20 16v3a1 1 0 0 1-1 1h-3"/><path d="M8 20H5a1 1 0 0 1-1-1v-3"/>
        </svg>
        <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M5 9h3a1 1 0 0 0 1-1V5"/><path d="M15 5v3a1 1 0 0 0 1 1h3"/>
          <path d="M19 15h-3a1 1 0 0 0-1 1v3"/><path d="M9 19v-3a1 1 0 0 0-1-1H5"/>
        </svg>
      </button>
      <button
        class="agent-panel-icon-btn"
        :title="$t('@EDITOR:关闭对话')"
        @click="emit('close')"
      >
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
          <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
        </svg>
      </button>
    </div>

    <div class="agent-panel-body" :class="{ 'is-wide': !narrow, 'is-convs-collapsed': convsCollapsed }">
      <!-- 会话历史：宽屏是常驻左列（可收起），窄屏是独享整页。
           搜索框的正文检索靠冒泡到这个容器的 @input —— 见 useAgentChat 的 onConversationSearchInput -->
      <div
        v-show="!narrow || page === 'list'"
        class="agent-panel-convs"
        @input="onConversationSearchInput"
      >
        <ConversationList
          :show-search="true"
          :items="conversationItems"
          :active-id="currentSessionId"
          :loading="sessionsLoading || sessionSearchLoading"
          :labels="conversationLabels"
          :more-actions="conversationMoreActions"
          :color-theme="configStore.ui.colorTheme"
          :collapsible="!narrow"
          :collapsed="convsCollapsed"
          @update:collapsed="setConvListCollapsed"
          @select="onSelectSession"
          @new="onNewSession"
          @rename="renameSession"
          @delete="onDeleteSession"
          @more-action="handleConversationMoreAction"
        />
      </div>

      <!-- 气泡区：输入框已经不在这里了（show-input=false），见下面常驻的那一条 -->
      <div v-show="!narrow || page === 'chat'" ref="chatHostRef" class="agent-panel-chat">
        <ChatContainer
          ref="chatRef"
          :show-input="false"
          :messages="displayMessages"
          :assistant-name="assistantName"
          :assistant-avatar="assistantAvatar"
          :theme="chatTheme"
          :color-theme="configStore.ui.colorTheme"
          :question="questionPanel"
          :question-submitting="answeringQuestion"
          :question-labels="questionLabels"
          :file-changes-labels="fileChangeLabels"
          :file-changes-default-collapsed="true"
          :summary-config="summaryConfig"
          :plan-config="{ labels: { title: $t('@AGENT:计划'), raw: $t('@AGENT:原始参数') } }"
          :message-rail-config="MESSAGE_RAIL_CONFIG"
          :message-meta-config="MESSAGE_META_CONFIG"
          @answer="answerQuestion"
          @retry="retryTurn"
        />
      </div>

      <!--
        输入框常驻：两种形态、两个页面都在最下方（与演示页同一套做法）。
        它被拆到 ChatContainer 外面，所以 acu-root 与 data-theme 得自己套上：
        库把盒模型重置限定在 .acu-root 子树里，而 ChatInput 根节点是 div（不是 button），
        少了它就会退回 content-box、横着溢出面板。

        v-if="width > 0"：**等量到本面板的宽度再挂载输入框**。库的 ChatInput 只在
        onMounted 里量一次 scrollHeight，量到的宽度不对就再也纠不回来 —— 实测首帧挂载时
        容器还没宽度，占位文案被折成十几行，textarea 直接顶到 200px 上限并一直卡在那里。
        宽度是 useNarrowPane 在 onMounted 里同步量到的，所以这里晚的只是一次重渲染。
      -->
      <div
        v-if="width > 0"
        ref="composerRef"
        class="agent-panel-composer acu-root"
        :data-theme="chatTheme"
      >
        <ChatInput
          ref="inputRef"
          :generating="currentSessionGenerating"
          :color-theme="configStore.ui.colorTheme"
          :allow-queue="true"
          :queued="queuedMessages"
          :queue-paused="queuePaused"
          :queue-labels="queueLabels"
          :placeholder="isStreaming ? $t('@AGENT:生成中，发送后会排队，等本轮跑完自动接上…') : $t('@AGENT:输入消息，Enter 发送')"
          :upload-config="{ accept: AGENT_UPLOAD_ACCEPT }"
          :context-usage="inputContextUsage"
          :git-branch="gitStore.currentBranch || undefined"
          :model="inputModelName || undefined"
          :model-icon="inputModelIcon || undefined"
          @send="onSend"
          @stop="stop"
          @unqueue="removeQueuedMessage"
          @edit-queued="onEditQueuedMessage"
          @flush-queued="flushQueued"
        />

        <!--
          当前文档：**和添加的附件同处一行、同一副样子**。
          组件库的 ChatContainer / ChatInput 没有任何插槽（dist 里 `slots` 出现 0 次），
          没法声明式地往输入框里放东西，所以：
            · 往 `.acu-input-wrap` 插一个锚点，再把卡片 Teleport 进去（节点仍是 Vue 渲染的）；
            · **有附件行（.acu-input-attachments）时锚点住进它内部** —— 卡片因此成为那一行的
              flex item，与附件并排、共用同一套 gap/wrap。只插在输入框最前面是不行的：
              Vue 更新输入框时会用自己的锚点 `insertBefore`，把外来节点挤到后面去。
        -->
        <Teleport v-if="contextSlot" :to="contextSlot">
          <div v-if="showContextCard" class="agent-context-att" :title="activeFilePath || ''">
            <svg class="agent-context-att-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/>
              <polyline points="14 3 14 8 19 8"/>
            </svg>
            <span class="agent-context-att-name">{{ activeFileName }}</span>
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
        </Teleport>
      </div>
    </div>
  </div>
</template>

<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { $t } from '@/lang/static'
import { ChatContainer, ChatInput, ConversationList } from 'zen-ai-chat-ui'
import type { ConversationItem, ConversationMoreAction } from 'zen-ai-chat-ui'
// 组件库的样式表必须由**每个消费方自己引**：Vite 只会随各自的异步 chunk 按需注入，
// 而 AgentView / WorkbenchView / JobLogDetails 都是懒加载的 —— 从文件空间直接打开本面板时
// 那三个 chunk 一个都没加载过，漏了这行就是整块面板无样式裸奔（2026-09-27 用户实测报过）。
import 'zen-ai-chat-ui/style.css'
import { useAgentChat, AGENT_UPLOAD_ACCEPT } from '@/composables/useAgentChat'
import { useSessionDrafts } from '@/composables/useSessionDrafts'
import { useConfigStore } from '@/stores/configStore'
import { useGitStore } from '@/stores/gitStore'
import { useThemeObserver } from '@/composables/useThemeObserver'
import { useNarrowPane } from '@/composables/useNarrowPane'
import { useConvListCollapse } from '@/composables/useConvListCollapse'
import { subscribeAgentSessionEvents } from '@/utils/agentSessionEvents'
import { agentEngineName, type AgentEngineId } from '@/utils/agentEngine'
import { providerLogoUrlForBaseURL } from '@/utils/providerLogo'
import {
  buildConversationItems,
  agentConversationLabels,
  agentQuestionLabels,
  agentQueueLabels,
  agentFileChangeLabels,
  agentSummaryConfig,
  MESSAGE_RAIL_CONFIG,
  MESSAGE_META_CONFIG,
} from '@/utils/agentConversations'
import { useAssistantIdentity } from '@/composables/useAssistantIdentity'
import { useAgentIdentity } from '@/composables/useAgentIdentity'
import { usePeerAvatars } from '@/composables/usePeers'
import AgentEngineSelector from '@/components/AgentEngineSelector.vue'
import { copyAgentSession } from '@/utils/agentSessionCopy'
import ChatSilenceBadge from '@/components/ChatSilenceBadge.vue'

const props = defineProps<{
  /** 当前打开的文档路径（绝对或相对都行，服务端会归一化到项目根目录） */
  activeFilePath?: string | null
  /** 当前打开的文档名（只用于输入框里那张卡片） */
  activeFileName?: string
  /**
   * 宿主补充的"当前上下文"说明（请求级注入，不落会话历史）。
   * 文件空间用不到（它靠 activeFilePath）；思维导图页用它交代导图格式与生成约定 ——
   * 导图多半在项目根之外，openFilePath 那条注入会被服务端按"项目外"直接丢掉。
   */
  contextNote?: string
  /** 面板是否可见：v-show 隐藏时收不到通知，靠它在重新可见时贴底并刷新会话列表 */
  active?: boolean
  /** 全屏对话：父级这一档下会把分隔条藏掉，本组件只负责铺满编辑区 */
  fullscreen?: boolean
}>()

const emit = defineEmits<{
  (e: 'close'): void
  (e: 'toggle-fullscreen'): void
  /**
   * 一轮跑完（成功 / 报错 / 停止 / 重试 / 队列接棒都算）时把最后一条助手回答的正文
   * 交给宿主。宿主自己想认格式（思维导图页从里面抠 ```mindmap 草稿）—— 面板不认识
   * 任何业务格式，只负责"这一轮说完了"这个信号。
   */
  (e: 'assistant-done', payload: { text: string }): void
}>()

const { theme } = useThemeObserver()
const chatTheme = computed<'light' | 'dark'>(() => (theme.value === 'dark' ? 'dark' : 'light'))

// 独立实例：与「对话」Tab 的 runs/refs 完全隔离（那边后台跑着的流不会被这里影响）
const {
  sessions,
  sessionsLoading,
  // 全文检索（正文在服务端）：检索态喂给列表映射、"请求在路上"喂给 loading、输入事件绑在列表外层
  sessionSearch,
  sessionSearchLoading,
  onConversationSearchInput,
  currentSessionId,
  messages,
  // 展示用：正文里嵌的本机图片路径已改写成会话图片端点（见 useAgentChat 的注释）。
  // 「复制会话」那边仍传原始 messages —— 导出要的是模型写的原文，不是端点 URL。
  displayMessages,
  isStreaming,
  questionPanel,
  answeringQuestion,
  isSessionGenerating,
  // 输入框光圈动效的判定（含服务端后台轮次），口径同 AgentView
  currentSessionGenerating,
  currentEngine,
  pendingEngine,
  isEngineLocked,
  pickEngine,
  loadSessions,
  loadSession,
  deleteSession,
  renameSession,
  newSession,
  sendMessage,
  retryTurn,
  answerQuestion,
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
  handleExternalSessionsChanged,
} = useAgentChat()

// ── 输入框工具条上的「当前分支 + 默认模型」两片 ────────────────
// 与「智能体」视图 / 工作台 g ai 面板同一口径（分支读 gitStore.currentBranch，
// 模型读设置里标了「默认」的那一条，见 App.vue 底栏）。读不到就传 undefined ——
// 库的约定是"不传则不渲染"，这里不许自己编占位（用户 2026-10-21 反馈文件空间里没有模型）。
const configStore = useConfigStore()
const gitStore = useGitStore()
const inputModelName = computed(() => {
  const m = configStore.models.find((x: any) => x.isDefault)
  if (!m) return ''
  return m.name || m.model || ''
})
// 模型片左侧的服务商品牌标：按默认模型的接口地址认（与智能体页 / 底栏同一份映射）
const inputModelIcon = computed(() =>
  providerLogoUrlForBaseURL(configStore.models.find((x: any) => x.isDefault)?.baseURL, chatTheme.value)
)

// ── 引擎：与「智能体」视图同一口径 ────────────────────────────
// 已有会话显示它自己的引擎（且锁定），没有会话显示"下次新建会用哪个"。
// 这条面板自己持有一个 useAgentChat 实例（见文件头注释），所以选择状态与
// 那边的「对话」Tab 天然隔离 —— 但用的一定是同一个 AgentEngineSelector。
const displayEngine = computed(() => (isEngineLocked.value ? currentEngine.value : pendingEngine.value))

// 昵称 + 头像：本机引擎用本机 g ai 的身份；跨机器对端（peer:<id>）用那台对端的
// 昵称 + 头像（见 useAssistantIdentity）—— 必须放在 displayEngine 之后
const { name: assistantName, avatar: assistantAvatar } = useAssistantIdentity(displayEngine)

function onEngineSelect(id: AgentEngineId) {
  if (isEngineLocked.value) return
  pickEngine(id)
}

// 对端头像表：跨机器提问的会话用那台对端自己的头像做图标（见 usePeerAvatars）
const peerAvatars = usePeerAvatars()
// 本机 g ai 头像：g ai 引擎的会话图标用用户设的头像，没设回落产品图标
const { avatar: localAgentAvatar } = useAgentIdentity()
const conversationItems = computed(() =>
  buildConversationItems(sessions.value, isSessionGenerating, sessionSearch.value, [], peerAvatars, localAgentAvatar.value)
)
const conversationLabels = agentConversationLabels()
const questionLabels = agentQuestionLabels()
const fileChangeLabels = agentFileChangeLabels()
const summaryConfig = agentSummaryConfig()
// 排队条带文案（与智能体页 / 主 Agent 控制台共用同一份映射）
const queueLabels = agentQueueLabels()

/**
 * 会话列表条目「更多」（三个点）菜单的动作项：复制会话分精简 / 全量两档
 * （原先是面板头部那枚 CopySessionButton 的两个范围）。
 */
const conversationMoreActions = computed<ConversationMoreAction[]>(() => [
  { key: 'copy-brief', label: $t('@AGENT:复制会话'), title: $t('@AGENT:精简：对话正文') },
  { key: 'copy-full', label: $t('@AGENT:复制会话（全量）'), title: $t('@AGENT:全量：对话正文 + 思考 + 工具调用') }
])

/** 列表「更多」点了某项：当前会话用内存里的 messages，其它会话现拉详情（见 copyAgentSession） */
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

const chatRef = ref<InstanceType<typeof ChatContainer> | null>(null)
const inputRef = ref<InstanceType<typeof ChatInput> | null>(null)

// 会话级输入框草稿：面板的输入框常驻且只有一个实例，切会话时按会话 id 存取，
// 免得 A 会话打的字跟着跑到 B 会话（见 useSessionDrafts）。
const sessionDrafts = useSessionDrafts({ sessionId: currentSessionId, inputRef })
const chatHostRef = ref<HTMLElement | null>(null)
const composerRef = ref<HTMLElement | null>(null)

/** 排队条带上的「编辑」：取回队列项，正文 + 附件一起填回输入框（取回即撤回排队） */
function onEditQueuedMessage(id: string) {
  const item = takeQueuedMessage(id)
  if (!item) return
  inputRef.value?.fillDraft(item.text, item.files)
}

// ── 版面：够宽就左列表右对话，不够宽折成两页 ──────────────────
// 量的是这块面板自己的宽度（跟 Monaco 分空间、用户拖动分隔条都会变；视口宽度反映不了）。
// 判据与「智能体」视图共用一份（useNarrowPane）：280 列表 + 400 对话 ≈ 680。
//
// 为什么不"列表压在上面 + 对话在下面"：那种堆叠无论面板多宽都在抢对话的高度，
// 列表一开就只剩两三行对话。所以这里只有两种形态 —— 并排，或者分页，永不堆叠。
const rootRef = ref<HTMLElement | null>(null)
// width 也留着用：输入框要等量到宽度再挂载（见模板里的 v-if，原因写在那一行上面）
const { width, narrow } = useNarrowPane(rootRef)
/** 窄屏下的当前页。宽屏两栏并排时用不到它 */
const page = ref<'list' | 'chat'>('chat')

/**
 * 会话列表的收起 / 展开。宽屏才成立 —— 窄屏时列表是独立一页，没有"旁边那一列"可收。
 * 状态与智能体视图、主 Agent 控制台共用一份（见 useConvListCollapse）。
 */
const { convListCollapsed, setConvListCollapsed } = useConvListCollapse()
/** 宽屏 + 已收起：左列从 240px 收到 40px（数值见下面的 .is-convs-collapsed） */
const convsCollapsed = computed(() => !narrow.value && convListCollapsed.value)

// ── 当前文档卡片：锚点插进库的输入框容器，和附件同处一行 ────────
// 锚点是个空 div，样式靠 `:deep()` 从父级选择器下发（动态创建的元素没有 scoped 属性，
// 普通 scoped 规则命中不了它）。Teleport 的内容才是真正的卡片，由 Vue 渲染。
const contextSlot = ref<HTMLElement | null>(null)
/** 用户点了卡片上的 ✕：本轮不把当前文档带给模型（切换文档 / 重开面板时恢复） */
const contextDismissed = ref(false)
let slotObserver: MutationObserver | null = null

const showContextCard = computed(() => !!props.activeFileName && !contextDismissed.value)

/** 库里真附件行的容器（.acu-input-attachments）—— 没有附件时库不渲染它 */
function findAttachmentsHost(wrap: HTMLElement): HTMLElement | null {
  return (Array.from(wrap.children).find(c =>
    (c as HTMLElement).classList?.contains('acu-input-attachments')
  ) as HTMLElement | undefined) ?? null
}

/**
 * 让锚点落到正确的宿主里。两种形态：
 *   · 有附件行 → 住进 `.acu-input-attachments`，卡片就是那一行的 flex item，与附件并排；
 *   · 没附件行 → 自己待在输入框最前面（样式复刻成同一行的样子，见 <style>）。
 *
 * 为什么不干脆固定插在 `.acu-input-wrap` 最前：**位置保不住**。Vue 更新输入框时
 * 用自己的锚点 `insertBefore` 插入 `.acu-input-attachments`，会把外来的兄弟节点挤到后面 ——
 * 上一版就是因此在有附件时掉到了附件行的下面（用户截图）。住进容器内部才是稳的。
 */
function syncContextSlot() {
  // 输入框已经拆到 ChatContainer 外面自己摆了（见文件头），锚点要找那条常驻的 ChatInput：
  // 它的根节点就是 .acu-input-wrap。再往 ChatContainer 里找只会找到 null。
  const wrap = inputRef.value?.$el as HTMLElement | null | undefined
  if (!wrap) return

  const existing = wrap.querySelector('.agent-context-slot') as HTMLElement | null

  // 不该显示（没打开文档 / 用户点了 ✕）：把锚点摘干净，别在输入框里留一行空白
  if (!showContextCard.value) {
    if (!existing) return
    contextSlot.value = null          // 先让 Teleport 卸载卡片
    nextTick(() => existing.remove()) // 再摘锚点（等 Vue 把卡片节点收走）
    return
  }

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

function scrollToBottom(smooth = true) {
  chatRef.value?.scrollToBottom(smooth)
}

async function onSend(payload: { text: string; files: any[] }) {
  // 发送后输入框自己清空草稿 —— 缓存里这条会话的旧草稿一并丢掉
  sessionDrafts.clearCurrent()
  // 关键：把"当前打开的文档"一起发给服务端（请求级注入，不落会话历史）。
  // 点过卡片上的 ✕ 就不带 —— 与"移除一个附件"是同一种语义：这一条不要它。
  const openFilePath = contextDismissed.value ? undefined : (props.activeFilePath || undefined)
  await sendMessage(payload.text, payload.files, { openFilePath, docNote: props.contextNote || undefined })
  await nextTick()
  scrollToBottom()
}

function onSelectSession(sessionId: string) {
  loadSession(sessionId)
  // 点了会话要真的进对话页，否则停在列表页等于没反应
  page.value = 'chat'
}

function onNewSession() {
  newSession()
  page.value = 'chat'
}

/** 删会话时顺手清掉它的输入框草稿 */
function onDeleteSession(sessionId: string) {
  sessionDrafts.drop(sessionId)
  return deleteSession(sessionId)
}

watch(() => messages.value.length, () => {
  nextTick(() => scrollToBottom(false))
})

/**
 * 一轮跑完 → 把最后一条助手回答的正文交给宿主（见 emits 里那条注释）。
 * 挂在 isStreaming 的 true→false 上而不是某个具体事件上：正常结束、报错、点停止、
 * 重试、队列接棒都会落到"流停了"这一刻，漏一条就等于某种结束方式下草稿不出现。
 */
watch(isStreaming, (streaming, wasStreaming) => {
  if (!streaming && wasStreaming) emit('assistant-done', { text: lastAssistantText() })
})

/** 最后一条助手消息的正文（流式结束后它已经是完整的） */
function lastAssistantText(): string {
  const list = messages.value
  for (let i = list.length - 1; i >= 0; i--) {
    if (list[i]?.role === 'assistant') return String(list[i].content || '')
  }
  return ''
}

// 锚点住在那条常驻输入框里，盯着它：库在有/无附件时会动态增删附件行，
// 锚点得跟着搬进搬出（比在各个 watch 里到处补一遍可靠）。
function watchChatDom() {
  const host = composerRef.value
  if (!host || typeof MutationObserver === 'undefined') return
  slotObserver?.disconnect()
  slotObserver = new MutationObserver(() => syncContextSlot())
  slotObserver.observe(host, { childList: true, subtree: true })
}

// 面板重新可见时：回到对话页 + 贴底，并顺手刷新一次会话列表（另一处视图可能新建/删除了会话）
// 回到对话页是必要的：面板是「懒挂载 + v-show」保状态的（见 EditorView 的 v-if/v-show），
// 上次关面板时如果正停在列表页，直接复用挂载状态会让用户"点开 g ai 面板，看到的却是列表"。
watch(
  () => props.active,
  (visible) => {
    if (!visible) return
    page.value = 'chat'
    loadSessions().catch(() => {})
    nextTick(() => {
      syncContextSlot()
      scrollToBottom(false)
    })
  }
)

// 变宽后回到对话页：两栏并排时列表已经摆在旁边，没必要再停在列表页 ——
// 否则下次变窄会莫名其妙地「一进来就是列表」（与 AgentView 同一处置）。
watch(narrow, (isNarrow) => {
  if (!isNarrow) page.value = 'chat'
})

// 换了个打开的文档 → 之前点掉的 ✕ 作废，新的文档要重新带上下文
watch(() => props.activeFilePath, () => {
  contextDismissed.value = false
})

// 没打开文档 / 又打开了 → 让锚点跟着来去（MutationObserver 只负责"位置"，不负责"有没有"）
watch(showContextCard, (show) => {
  if (show) nextTick(syncContextSlot)
})

// 面板常驻（v-show 保状态）：别的窗口 / 远端 peer / CLI 刚落盘的会话不会自己进列表，
// 靠服务端的目录变更事件补上（口径与 AgentView 同一份，见 utils/agentSessionEvents）。
let disposeSessionEvents: (() => void) | null = null
onMounted(() => {
  loadSessions().catch(() => {})
  disposeSessionEvents = subscribeAgentSessionEvents(() => {
    // 先拉列表、再刷新当前会话 —— 两步必须串行（见 useAgentChat 里同名函数的注释）
    handleExternalSessionsChanged().catch(() => {})
  })
  nextTick(() => {
    syncContextSlot()
    watchChatDom()
  })
})

onBeforeUnmount(() => {
  disposeSessionEvents?.()
  disposeSessionEvents = null
  slotObserver?.disconnect()
  slotObserver = null
  // 锚点是插进库 DOM 的，随组件一起卸载（父级销毁时它自然没了），
  // 这里只清引用，别去 remove —— 那时 Teleport 内容还挂在里面。
  contextSlot.value = null
})
</script>

<style lang="scss" scoped>
.editor-agent-panel {
  display: flex;
  flex-direction: column;
  flex-grow: 1;
  flex-basis: 0;
  min-width: 200px;
  min-height: 0;
  overflow: hidden;
  background: var(--bg-panel);
  border-left: 1px solid var(--border-color);
}

/* 全屏：父级的 .editor-body 是定位基准，这里直接铺满。
   内联的 flex-basis（拖拽宽度）在 absolute 下不参与布局，不用特意覆盖。
   底色必须换成不透明的 --bg-container：常态那份 --bg-panel 在深色下是
   rgba(255,255,255,0.06)（靠下面的容器底色撑起来的），直接盖在 Monaco 上会透出代码。 */
.editor-agent-panel.is-fullscreen {
  position: absolute;
  inset: 0;
  z-index: 20;
  flex: none;
  border-left: none;
  background: var(--bg-container);
}

.agent-panel-header {
  display: flex;
  align-items: center;
  gap: 8px;
  height: 34px;
  padding: 0 6px 0 12px;
  flex-shrink: 0;
  border-bottom: 1px solid var(--border-color);
}

.agent-panel-title {
  font-size: var(--font-size-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-meta);
  white-space: nowrap;
  /* 面板跟 Monaco 抢宽度，天生很窄：标题给引擎下拉与图标让位，超了就省略号 */
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

.agent-panel-spacer {
  flex: 1;
}

/* 引擎切换：不参与压缩（引擎名是身份标识，挤扁了没法认），狭面板优先压标题 */
.agent-panel-engine {
  flex: none;
}
/* 静默提示：数字串不参与压缩（压窄会折行），与引擎选择器同一条右侧对齐线 */
.agent-panel-silence {
  flex: none;
  margin-right: 4px;
}

.agent-panel-icon-btn {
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
}

/*
  中间区用 grid 划三块：会话历史 / 气泡区 / 常驻输入框。
  窄屏只有一列 —— 历史与气泡区都落在 stage 上，靠 page 决定谁可见；
  宽屏两列两行 —— 历史整列贯通，右边上是气泡、右下是输入框，
  输入框因此只落在对话那一列里，不会伸到历史列表底下。
*/
.agent-panel-body {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  grid-template-rows: minmax(0, 1fr) auto;
  grid-template-areas:
    'stage'
    'composer';
}

.agent-panel-body.is-wide {
  grid-template-columns: 240px minmax(0, 1fr);
  grid-template-areas:
    'list chat'
    'list composer';
  /* 收起/展开时列宽平滑收放（与主 Agent 控制台折叠同一条曲线） */
  transition: grid-template-columns var(--transition-base) var(--ease-custom);
}

/* 收起态：左列只剩组件库那条收纳条，宽度收到 40px。
   内边距也要跟着收 —— 常态是 8px 10px，40px 里再扣掉左右各 10px 就只剩 20px。 */
.agent-panel-body.is-wide.is-convs-collapsed { grid-template-columns: 40px minmax(0, 1fr); }
.agent-panel-body.is-wide.is-convs-collapsed .agent-panel-convs { padding: 8px 4px; }

/* 会话历史：窄屏整页独占（行高正常 + 带搜索框），宽屏是左侧常驻一列 */
.agent-panel-convs {
  grid-area: stage;
  min-height: 0;
  padding: 8px 10px;
  overflow-y: auto;
}

.agent-panel-chat {
  grid-area: stage;
  min-height: 0;
  display: flex;
}

.agent-panel-body.is-wide .agent-panel-convs {
  grid-area: list;
}

.agent-panel-body.is-wide .agent-panel-chat {
  grid-area: chat;
}

/*
  常驻输入框条：留白与渐变对齐库的 .acu-chat-footer，拆出来之后视觉上不该有差别。
  两列版式下它住在 chat 那一格，所以不会横到会话历史下面去。
*/
.agent-panel-composer {
  grid-area: composer;
  padding: var(--acu-space-3) var(--acu-space-4) var(--acu-space-4);
  background: linear-gradient(to top, var(--bg-container) 70%, transparent);
}

/* 排队条带换成本项目「待处理」档的语义色 —— 与任务执行页那条（.wb-simple-chat__footer）同一副面孔。
   库给 --acu-queue-* 四个变量就是留给宿主做这件事的，所以这里只映射颜色，不碰它的 class。 */
.agent-panel-composer :deep(.acu-input-queue) {
  --acu-queue-edge: var(--role-pending-edge);
  --acu-queue-surface: var(--role-pending-surface);
  --acu-queue-ink: var(--role-pending-ink);
  --acu-queue-wash: var(--role-pending-wash);
}

/* 会话列图标：与智能体页同一口径（按 icon.title 的产品名匹配；深色下 codex 反相、
   opencode 暗色方砖补浅色描边），见 AgentView.vue / utils/agentConversations.ts。 */
html[data-theme="dark"] .editor-agent-panel :deep(.acu-conv-icon--custom[title="Codex"] img) {
  filter: invert(1);
}
html[data-theme="dark"] .editor-agent-panel :deep(.acu-conv-icon--custom[title="OpenCode"] img) {
  filter: drop-shadow(0 0 0.7px rgba(255, 255, 255, 0.65));
}

/* ChatContainer 根节点（.acu-chat）吃满剩余空间 */
.agent-panel-chat > :deep(.acu-chat) {
  flex: 1;
  min-width: 0;
}

/* g ai 头像是仓库自有的彩色标识（自带底色），不要再套组件库那层浅色圆底 ——
   它的背景是透明的，叠上去会在图标后面露出一个灰圈。 */
.agent-panel-chat :deep(.acu-avatar--left) {
  background: transparent;
}

/* 本轮元信息：用时钉气泡头部右端（与「g ai」那一行同排），token 用量 + 对话结束时间
   留在气泡下方操作栏那一行（紧挨复制/重新生成按钮右侧）。只把 .is-duration 项
   绝对定位；库的 MessageMetaConfig 没有单项定位、也没有插槽，只能盖样式。
   定位基准必须钉住宽度（库只给 max-width，这一列是 shrink-to-fit 的：内容一短右缘就
   缩到名字旁边、用时会跟着跑到左边，只钉 assistant 行）。
   各处容器（本面板 / 智能体页）规则一致，改一处记得都改。 */
.agent-panel-chat :deep(.acu-bubble-row.is-assistant .acu-bubble-main) {
  position: relative;
  width: var(--acu-bubble-max-width);
  max-width: var(--acu-bubble-max-width);
}
.agent-panel-chat :deep(.acu-bubble-row.is-assistant .acu-bubble) {
  align-self: flex-start;
}
.agent-panel-chat :deep(.acu-bubble-row.is-assistant .acu-meta-item.is-duration) {
  position: absolute;
  top: 0;
  right: 0;
}
/* 用时脱离流后 tokens 仍是第二个 DOM 项，隐藏库给的相邻分隔点 */
.agent-panel-chat :deep(.acu-meta-item.is-duration + .acu-meta-item::before) {
  content: none;
  margin: 0;
}

/* ── 当前文档卡片：和添加的附件同处一行、同一副样子 ─────────────
   锚点由 JS 插进库的输入框 DOM，动态创建的元素拿不到 scoped 属性，
   所以这些规则必须走 :deep()（编译成 `.agent-panel-chat[data-v-x] .agent-context-slot`，
   后代选择器部分不要求属性）。 */

/* 形态一：**没有真附件**。此时库不渲染 .acu-input-attachments，锚点自己当那一行 ——
   逐项复刻附件行的布局（flex + wrap + gap + 同样的内边距），视觉上无缝。 */
.agent-panel-composer :deep(.acu-input-wrap) > .agent-context-slot {
  display: flex;
  flex-wrap: wrap;
  gap: var(--acu-space-2, 8px);
  padding: var(--acu-space-2, 8px) var(--acu-space-2, 8px) 0;
}

/* 形态二：**有真附件**。锚点住在 .acu-input-attachments 里，自己是那一行的一个 flex item ——
   于是和附件卡片并排、共用同一套 gap/wrap，也就是"跟加附件一样"。 */
.agent-panel-composer :deep(.acu-input-attachments) > .agent-context-slot {
  display: inline-flex;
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
}
</style>
