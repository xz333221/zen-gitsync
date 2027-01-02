// AgentView 窄屏折行的回归测试。
//
// 这个视图有两套完全不同的骨架：
//   · 宽屏 —— 左侧 aside 会话列表 + 右侧对话区，两栏并排；
//   · 窄屏 —— 上面那栏收进 body，变成「会话列表页 ↔ 对话页」两个整页轮换。
// 最容易踩的坑是宽屏那套 aside 在窄屏"忘了删"（于是又出现并排），
// 以及窄屏点会话 / 新建之后没有真的翻到对话页（点了像没反应）。
//
// 窄屏开关由 useNarrowPane 决定，它依赖 ResizeObserver —— jsdom 里那是空实现，
// 永远量不到宽度、恒为宽屏。所以这里把 useNarrowPane 整体替成手动开关，
// 只测组件自己的折行逻辑；阈值与观察行为由 useNarrowPane.test.ts 单独守。
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick, computed } from 'vue'
import { mountWithSetup } from '@/test-utils/mount'

const pane = vi.hoisted(() => ({ refs: [] as { value: boolean }[], width: null as any }))
const agent = vi.hoisted(() => ({
  loadSession: null as any,
  newSession: null as any,
  loadSessions: null as any,
  // 发送：onSend 的 openFilePath 注入与 askQuestion 都要断到它身上
  sendMessage: null as any,
  setCurrentFileSpace: null as any,
  // 排队：条带上的移除 / 立即发送要真的转到 composable 上
  removeQueuedMessage: null as any,
  flushQueued: null as any,
  // 引擎选择：整块提到 hoisted 里，用例才能单独拨（默认 g ai / 未锁定）
  currentEngine: null as any,
  pendingEngine: null as any,
  currentEngineModel: null as any,
  modelSwitchNotice: null as any,
  isEngineLocked: null as any,
  pickEngine: null as any,
  messages: null as any,
  // 「当前会话在生成」开关（含飞书 / peer / 定时任务的服务端后台轮次）：
  // 输入框光圈动效读它，用例要能来回拨
  sessionGenerating: null as any,
  // 会话列表与来源筛选 / 首屏继续上次用例要能替换
  sessions: null as any,
  currentSessionId: null as any,
  currentFileSpace: null as any,
  sessionSearch: null as any,
  sessionSearchLoading: null as any,
  renameSession: null as any,
}))

// 「复制会话」菜单的落点：视图只负责把菜单 key / 会话 id 转成一次 copyAgentSession 调用，
// 真正的取消息与写剪贴板在 utils/agentSessionCopy（那边单独有测试）。
const copyAgentSessionSpy = vi.hoisted(() => ({ fn: null as any }))
vi.mock('@/utils/agentSessionCopy', () => ({
  copyAgentSession: (...args: any[]) => copyAgentSessionSpy.fn(...args),
}))

vi.mock('@/composables/useNarrowPane', async () => {
  const { ref } = await import('vue')
  return {
    // 与 useNarrowPane 的真实默认值保持一致（用例靠手动开关 narrow，这里只是别写歪）
    PANE_SPLIT_MIN_WIDTH: 680,
    useNarrowPane: () => {
      const narrow = ref(false)
      pane.refs.push(narrow as unknown as { value: boolean })
      // width 是真 ref（紧凑 Tab 用例要能拨它触发重渲染）；工厂只建一次
      if (!pane.width) pane.width = ref(1000)
      return { width: pane.width, narrow }
    },
  }
})

vi.mock('@/composables/useAgentChat', async () => {
  const { ref } = await import('vue')
  agent.loadSession = vi.fn().mockResolvedValue(undefined)
  agent.newSession = vi.fn()
  agent.loadSessions = vi.fn().mockResolvedValue(undefined)
  agent.sendMessage = vi.fn()
  agent.setCurrentFileSpace = vi.fn().mockResolvedValue(undefined)
  agent.removeQueuedMessage = vi.fn()
  agent.flushQueued = vi.fn()
  agent.currentEngine = ref('gai')
  agent.pendingEngine = ref('gai')
  agent.currentEngineModel = ref('')
  agent.modelSwitchNotice = ref(null)
  agent.isEngineLocked = ref(false)
  agent.pickEngine = vi.fn()
  agent.messages = ref([])
  agent.sessionGenerating = ref(false)
  agent.sessions = ref([
    { sessionId: 's1', title: '问候交流', updatedAt: '2026-09-27T10:00:00.000Z', messageCount: 2 },
  ])
  agent.currentSessionId = ref('s1')
  agent.currentFileSpace = ref('')
  agent.sessionSearch = ref(null)
  agent.sessionSearchLoading = ref(false)
  agent.renameSession = vi.fn()
  return {
    AGENT_UPLOAD_ACCEPT: 'image/*',
    useAgentChat: () => ({
      sessions: agent.sessions,
      sessionsLoading: ref(false),
      // 全文检索态：null = 没在检索（视图里直接透传给 buildConversationItems）
      sessionSearch: agent.sessionSearch,
      sessionSearchLoading: agent.sessionSearchLoading,
      onConversationSearchInput: vi.fn(),
      currentSessionId: agent.currentSessionId,
      currentFileSpace: agent.currentFileSpace,
      setCurrentFileSpace: agent.setCurrentFileSpace,
      messages: agent.messages,
      // 展示用（正文本机图片路径改写后的那份）；mock 形状同真实 store
      displayMessages: agent.messages,
      isStreaming: ref(false),
      sessionLoading: ref(false),
      pendingQuestion: ref(null),
      questionPanel: ref(null),
      answeringQuestion: ref(false),
      isSessionGenerating: () => false,
      currentSessionGenerating: agent.sessionGenerating,
      currentEngine: agent.currentEngine,
      pendingEngine: agent.pendingEngine,
      currentEngineModel: agent.currentEngineModel,
      modelSwitchNotice: agent.modelSwitchNotice,
      isEngineLocked: agent.isEngineLocked,
      pickEngine: agent.pickEngine,
      loadSessions: agent.loadSessions,
      loadSession: agent.loadSession,
      deleteSession: vi.fn(),
      renameSession: agent.renameSession,
      newSession: agent.newSession,
      sendMessage: agent.sendMessage,
      answerQuestion: vi.fn(),
      stop: vi.fn(),
      inputContextUsage: ref(null),
      queuedMessages: ref([]),
      queuePaused: ref(false),
      removeQueuedMessage: agent.removeQueuedMessage,
      flushQueued: agent.flushQueued,
    }),
  }
})

// 组件库与广场都只关心"在不在"，给个能查的壳就够
// （排队的几个 prop 要声明出来 —— 桩不声明就只当普通 attribute 落下去，props() 读不到）
vi.mock('zen-ai-chat-ui', async () => {
  const { ref } = await import('vue')
  return {
    // agentAvatar / useAssistantIdentity 需要它解析品牌头像键（真实现返回 data URL）
    resolveAvatar: (key: string) => `data:image/svg+xml;mock-${key}`,
    ChatContainer: {
      name: 'ChatContainer',
      props: ['messages', 'generating', 'disabled', 'allowQueue', 'queued', 'queuePaused', 'queueLabels', 'placeholder', 'theme', 'showInput', 'presetQuestions', 'fileSpace', 'fileSpaces', 'fileSpaceLabels', 'presetLoading', 'presetLoadingText', 'model', 'modelIcon', 'modelOptions', 'modelValue', 'modelDisabled', 'modelLabels'],
      emits: ['update:modelValue'],
      // 受控草稿：面板一旦被卸载重建，这份状态就归零 ——
      // 「切 Tab 不丢草稿」的回归用例靠它判"确实没被卸载"（不是靠对象引用巧合）。
      setup(props: any) {
        return {
          draft: ref(''),
          // 对齐库里模型选择器的显示口径：model 文案覆盖优先，否则取选中 option 的 label
          modelDisplayText: computed(() => {
            if (props.model) return props.model
            const hit = (props.modelOptions || []).find((o: any) => o.value === props.modelValue)
            return hit ? hit.label : ''
          }),
        }
      },
      // 库里真输入框的根节点类名：上下文卡的锚点要住进 .acu-input-wrap。
      // 工具条内部节点顺序对齐真实 ChatInput：spacer → 上下文占用圆环 → 模型选择器 / 只读模型牌 → 发送按钮。
      template:
        '<div class="stub-chat">'
        // 对齐库 ChatContainer：messages 为空时渲染 WelcomeScreen（.acu-welcome > .acu-welcome-inner）
        + '<div v-if="!messages || !messages.length" class="acu-welcome">'
        + '<div class="acu-welcome-inner"><div class="acu-welcome-hero"><div class="acu-welcome-title">welcome</div></div></div>'
        + '</div>'
        + '<div class="acu-input-wrap">'
        + '<textarea class="acu-input-textarea" />'
        + '<div class="acu-input-toolbar">'
        + '<div class="acu-input-toolbar-spacer" />'
        + '<div class="acu-input-usage" />'
        // 库里的模型选择器外层 .acu-input-model 带 @click.stop（拦冒泡、点面板外才关），
        // 桩照抄这一点：宿主若用冒泡阶段的委托就收不到触发器点击，连通性补测永不触发、
        // 下拉整列停在「未检测」（真实 bug 的复现点，别把 @click.stop 去掉）
        + '<span v-if="modelOptions && modelOptions.length" class="acu-input-model" @click.stop>{{ modelDisplayText }}</span>'
        + '<span v-else-if="model" class="acu-input-chip is-model">{{ model }}</span>'
        + '<button class="acu-input-send" />'
        + '</div>'
        + '</div>'
        + '<input class="stub-chat-input" v-model="draft" />'
        + '</div>',
      methods: { scrollToBottom() {} },
    },
    ConversationList: {
      name: 'ConversationList',
      props: ['items', 'activeId', 'loading', 'labels', 'compact', 'showSearch', 'moreActions'],
      emits: ['more-action'],
      template: '<div class="stub-conv" />',
    },
  }
})

vi.mock('@/components/MarketplacePanel.vue', () => ({
  default: { name: 'MarketplacePanel', template: '<div class="stub-marketplace" />' },
}))

// 定时任务面板同样只关心"在不在"——真实组件会发 fetch 拉任务列表，桩掉。
vi.mock('@/components/SchedulePanel.vue', () => ({
  default: {
    name: 'SchedulePanel',
    emits: ['open-session'],
    template: '<div class="stub-schedule" />',
  },
}))

// 定时任务事件源：只留一个能被用例手动触发的回调（真实实现在 utils/scheduleApi.test.ts 里守）。
// 其余导出保持真实，免得别处 import 到 undefined。
const sched = vi.hoisted(() => ({ handler: null as null | ((evt: any) => void), disposed: 0 }))
vi.mock('@/utils/scheduleApi', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/utils/scheduleApi')>()
  return {
    ...actual,
    subscribeScheduleEvents: (onEvent: (evt: any) => void) => {
      sched.handler = onEvent
      return () => { sched.disposed += 1 }
    },
  }
})

// configStore 可变桩：预设提示词用例要按例切换 agentPresetPrompts。
// （computed 读的是普通对象字段，直接赋值不会触发响应式 —— 用例改完值重新 mount 即可。）
const configState = vi.hoisted(() => ({
  theme: 'light' as const,
  currentDirectory: '/tmp/proj',
  // AgentView 的 inputModelName（输入框工具条「默认模型」）读 configStore.models；
  // 桩里缺这个字段时挂载即炸（TypeError: reading 'find'），整文件 20 例全红。
  // 真实 store 初始值就是空数组（ref<ModelInfo[]>([])），形状保持一致。
  models: [] as { id?: string; name?: string; model?: string; isDefault?: boolean; baseURL?: string }[],
  // 模型中心网关可用性（模型选择器 / 模型标签是否走外部引擎选中模型）
  modelHubAvailable: false,
  agentPresetPrompts: [] as { id: string; label: string; prompt: string }[],
  agentPresetPromptsByView: {} as Record<string, { id: string; label: string; prompt: string }[]>,
  agentPresetMode: 'default' as 'default' | 'ai',
  locale: 'zh-CN',
  // 派发设置（底栏只读链条 / 派发开关都读它）。缺这一段会在渲染时炸。
  ui: {
    dispatchExecutorPriority: [] as string[],
    agentProactiveDispatch: true,
    lastTaskExecutor: null as string | null,
    externalEngineModels: {} as Record<string, string>,
  },
  // 持久化外部引擎模型选择（真实实现走 save-ui-settings；测试里只更新本地状态）
  setExternalEngineModel: null as any,
}))

vi.mock('@stores/configStore', () => ({
  useConfigStore: () => configState,
}))

import AgentView from './AgentView.vue'

/**
 * 模型切换器的落点：组件库内置在输入框工具条里的模型选择器（.acu-input-model），
 * 不再是宿主自己 Teleport 进工具条的 el-select，也不在顶部 Tab 栏。
 */
function modelPickerSlot(w: any) {
  return w.find('.acu-input-model')
}
/** 宿主传给组件库的模型选择器 props（在 ChatContainer 上断言） */
function modelPickerChat(w: any) {
  return w.findComponent({ name: 'ChatContainer' })
}

/** 模型切换器是 Teleport 进工具条锚点的（anchor 在 mounted 之后插、插入后再渲染一遍）：多等几个 tick */
async function flushDom() {
  for (let i = 0; i < 3; i += 1) await nextTick()
}

function mountView(props: Record<string, unknown> = {}) {
  pane.refs.length = 0
  // width 的 ref 由 useNarrowPane 的 mock 工厂在首次挂载时创建；此前调用只是置位
  if (pane.width) pane.width.value = 1000
  return mountWithSetup(AgentView, {
    props,
    global: { stubs: { 'el-icon': { template: '<i><slot /></i>' } } },
  })
}

/** 把当前挂载实例的窄屏开关拨到指定值 */
async function setNarrow(value: boolean) {
  pane.refs.forEach(r => (r.value = value))
  await nextTick()
}

beforeEach(() => {
  pane.refs.length = 0
  if (pane.width) pane.width.value = 1000
  agent.currentEngine.value = 'gai'
  agent.pendingEngine.value = 'gai'
  agent.currentEngineModel.value = ''
  agent.modelSwitchNotice.value = null
  agent.isEngineLocked.value = false
  agent.pickEngine.mockClear()
  agent.sendMessage.mockClear()
  agent.messages.value = []
  agent.sessionGenerating.value = false
  agent.sessions.value = [
    { sessionId: 's1', title: '问候交流', updatedAt: '2026-09-27T10:00:00.000Z', messageCount: 2 },
  ]
  agent.currentSessionId.value = 's1'
  agent.currentFileSpace.value = ''
  agent.sessionSearch.value = null
  agent.sessionSearchLoading.value = false
  agent.loadSession.mockClear()
  agent.renameSession.mockClear()
  agent.setCurrentFileSpace.mockClear()
  configState.models = []
  configState.modelHubAvailable = false
  configState.ui.externalEngineModels = {}
  configState.setExternalEngineModel = vi.fn(async (engine: string, model: string) => {
    configState.ui.externalEngineModels = { ...configState.ui.externalEngineModels, [engine]: model }
  })
  configState.agentPresetPrompts = []
  configState.agentPresetPromptsByView = {}
  configState.agentPresetMode = 'default'
  sched.handler = null
  sched.disposed = 0
  copyAgentSessionSpy.fn = vi.fn()
})

describe('AgentView 窄屏折行', () => {
  it('宽屏：左侧会话列表与对话区并排，不出现返回条', async () => {
    const w = mountView()
    await setNarrow(false)
    expect(w.find('.agent-sidebar').exists()).toBe(true)
    expect(w.find('.agent-sidebar .stub-conv').exists()).toBe(true)
    expect(w.find('.stub-chat').exists()).toBe(true)
    expect(w.find('.agent-page-bar').exists()).toBe(false)
    // body 里不该再多一份列表
    expect(w.find('.agent-list-page').exists()).toBe(false)
  })

  it('窄屏：默认落在对话页 —— 侧栏整块让位，只有返回条 + 对话', async () => {
    const w = mountView()
    await setNarrow(true)
    // 关键：宽屏那套并排骨架必须消失，否则又会挤成一团。
    // 2026-10 起侧栏从 v-if 改成 v-show（切到广场再回来滚动位置不丢）——
    // 节点还在 DOM 里，但 display:none 不占 flex 空间，布局契约不变。
    expect((w.find('.agent-sidebar').element as HTMLElement).style.display).toBe('none')
    expect((w.find('.sidebar-resizer').element as HTMLElement).style.display).toBe('none')

    expect(w.find('.agent-page-bar').exists()).toBe(true)
    // 返回条上显示当前会话的标题（取自会话列表那条，兜底规则一致）
    expect(w.find('.agent-page-title').text()).toBe('问候交流')
    expect(w.find('.stub-chat').exists()).toBe(true)
    expect(w.find('.agent-list-page').exists()).toBe(false)
  })

  it('窄屏：点返回箭头翻到会话列表页，对话整块让位', async () => {
    const w = mountView()
    await setNarrow(true)
    await w.find('.agent-page-back').trigger('click')

    expect(w.find('.agent-list-page').exists()).toBe(true)
    expect(w.find('.agent-list-page .stub-conv').exists()).toBe(true)
    expect(w.find('.stub-chat').exists()).toBe(false)
    expect(w.find('.agent-page-bar').exists()).toBe(false)
  })

  it('窄屏：列表页点会话 → 打开会话并翻回对话页', async () => {
    const w = mountView()
    await setNarrow(true)
    await w.find('.agent-page-back').trigger('click')
    expect(w.find('.agent-list-page').exists()).toBe(true)

    w.findComponent({ name: 'ConversationList' }).vm.$emit('select', 's1')
    await nextTick()

    expect(agent.loadSession).toHaveBeenCalledWith('s1')
    expect(w.find('.agent-list-page').exists()).toBe(false)
    expect(w.find('.stub-chat').exists()).toBe(true)
  })

  it('窄屏：列表页点新建 → 建完直接进对话页', async () => {
    const w = mountView()
    await setNarrow(true)
    await w.find('.agent-page-back').trigger('click')

    w.findComponent({ name: 'ConversationList' }).vm.$emit('new')
    await nextTick()

    expect(agent.newSession).toHaveBeenCalled()
    expect(w.find('.stub-chat').exists()).toBe(true)
    expect(w.find('.agent-list-page').exists()).toBe(false)
  })

  it('分屏拖宽后自动回到对话页，避免下次变窄"一进来就是列表"', async () => {
    const w = mountView()
    await setNarrow(true)
    await w.find('.agent-page-back').trigger('click')
    expect(w.find('.agent-list-page').exists()).toBe(true)

    await setNarrow(false)
    await setNarrow(true)
    expect(w.find('.agent-list-page').exists()).toBe(false)
    expect(w.find('.stub-chat').exists()).toBe(true)
  })

  it('窄屏停在列表页时切到广场，广场照常渲染（列表页状态不外溢）', async () => {
    const w = mountView()
    await setNarrow(true)
    await w.find('.agent-page-back').trigger('click')
    expect(w.find('.agent-list-page').exists()).toBe(true)

    // 切到 Skill 广场 —— 按文本定位，不按位置（Tab 会随迭代增删，位置索引会静默指偏）
    const skillTab = w.findAll('.agent-tab').find(t => t.text().includes('@AGENT:Skill 广场'))
    expect(skillTab).toBeTruthy()
    await skillTab!.trigger('click')
    expect(w.find('.stub-marketplace').exists()).toBe(true)
    // 2026-11 起对话面板改成 v-show（切 Tab 不丢草稿/附件）——节点仍在 DOM，
    // 但整块 display:none 不占空间，列表页那套状态不会外溢到广场上。
    // 读 inline style 而不是 isVisible()：jsdom 的 getComputedStyle 会按元素缓存 display，
    // 而被隐藏的是祖先（.agent-chat-pane），断内联值才是 v-show 的契约本身。
    expect((w.find('.agent-chat-pane').element as HTMLElement).style.display).toBe('none')
    expect(w.find('.agent-page-bar').exists()).toBe(false)
  })

  it('切到定时任务 Tab 渲染 SchedulePanel（与广场同级、同样占满宽度）', async () => {
    const w = mountView()
    await setNarrow(false)
    const scheduleTab = w.findAll('.agent-tab').find(t => t.text().includes('@AGENT:定时任务'))
    expect(scheduleTab).toBeTruthy()
    await scheduleTab!.trigger('click')
    expect(w.find('.stub-schedule').exists()).toBe(true)
    expect(w.find('.agent-engine').exists()).toBe(false)
  })

  // 回归：草稿与附件是 ChatInput 的内部状态，宿主没有持久化 ——
  // 早先对话面板用 v-if，切走就整块卸载，回来时输入框空空如也。
  // 现在改成 v-show 常驻挂载，这里用"受控 input 的值还在"证明它确实没被销毁。
  it('切到定时任务再切回对话：输入框草稿仍在（面板没被卸载）', async () => {
    const w = mountView()
    await setNarrow(false)

    const input = w.find('.stub-chat-input')
    expect(input.exists()).toBe(true)
    await input.setValue('还没发出去的草稿')
    expect((input.element as HTMLInputElement).value).toBe('还没发出去的草稿')

    const scheduleTab = w.findAll('.agent-tab').find(t => t.text().includes('@AGENT:定时任务'))
    expect(scheduleTab).toBeTruthy()
    await scheduleTab!.trigger('click')

    // 节点还在，只是整块隐藏（v-show 的契约是内联 display，不是从 DOM 里删掉）
    expect(w.find('.agent-chat-pane').exists()).toBe(true)
    expect((w.find('.agent-chat-pane').element as HTMLElement).style.display).toBe('none')
    expect(w.find('.stub-schedule').exists()).toBe(true)

    // 按 title 定位（紧凑态下 tab 文字为空，title 恒为 label）
    const chatTab = w.findAll('.agent-tab').find(t => t.attributes('title') === '@AGENT:对话')
    expect(chatTab).toBeTruthy()
    await chatTab!.trigger('click')

    expect((w.find('.agent-chat-pane').element as HTMLElement).style.display).not.toBe('none')
    expect((w.find('.stub-chat-input').element as HTMLInputElement).value).toBe('还没发出去的草稿')
  })
})

// ── 定时任务跑完 → 会话列表联动 ──────────────────────────────
// 调度器在后台把这一轮写进任务的会话（专属会话续写 / sessionMode=new 每次新建一条），
// 前端一条通知都没有：左栏会一直停在打开页面时那份，用户得手动刷新才看得见新会话。
describe('AgentView 定时任务联动会话列表', () => {
  it('task_finished 自动重拉会话列表；开跑那一刻不拉（会话还没落盘）', async () => {
    const w = mountView()
    expect(sched.handler).toBeTruthy()
    agent.loadSessions.mockClear()

    sched.handler!({ type: 'task_started', taskId: 'sch-1' })
    expect(agent.loadSessions).not.toHaveBeenCalled()

    sched.handler!({ type: 'task_finished', taskId: 'sch-1', status: 'ok' })
    expect(agent.loadSessions).toHaveBeenCalledTimes(1)

    // 组件卸载要退订，否则每进一次智能体页就多挂一个 EventSource
    w.unmount()
    expect(sched.disposed).toBe(1)
  })
})

// ── 引擎选择器 ────────────────────────────────────────────
// 只钉"用户能看见的契约"：默认显示什么、什么时候置灰、什么时候不该出现。
// 下拉菜单本体是 el-dropdown 的 teleport 弹层，jsdom 里选不稳；可用性映射与
// 「未安装 → 安装弹窗」的判定逻辑由 utils/agentEngine.test.ts 覆盖。
describe('AgentView 引擎选择器', () => {
  it('对话 Tab 上常驻显示当前引擎（默认 g ai）', async () => {
    const w = mountView()
    await setNarrow(false)
    expect(w.find('.agent-engine').exists()).toBe(true)
    expect(w.find('.agent-engine__name').text()).toBe('g ai')
  })

  // 每个引擎都要显示自己的图标 —— 这条是一个真实回归：初版刻意让 g ai 留空格，
  // 用户看下来只觉得"图标没加载出来"（下面三家都有，只有它空着）。
  // 两种机制都钉住：内置走 sprite 的 <svg-icon>，外部三家走 TaskExecutorIcon 的 <img>。
  it('内置 g ai 显示 sprite 图标（不是空格子）', async () => {
    const w = mountView()
    await setNarrow(false)
    const btn = w.find('.agent-engine__btn')
    expect(btn.find('svg.svg-icon').exists()).toBe(true)
    expect(btn.find('img.task-executor-icon').exists()).toBe(false)
    // 不能是个空的 <svg>：sprite 的 icon-class 必须真的传到 <use> 上。
    // 不断言属性名（xlink:href / href 随 vue 版本与命名空间写法会变），只看目标 id。
    expect(btn.html()).toContain('icon-g-ai')
  })

  it('外部引擎显示各自的品牌图标，且不再是 sprite', async () => {
    agent.isEngineLocked.value = true
    agent.currentEngine.value = 'claude'
    const w = mountView()
    await setNarrow(false)
    await nextTick()
    const btn = w.find('.agent-engine__btn')
    expect(btn.find('img.task-executor-icon').exists()).toBe(true)
    expect(btn.find('svg.svg-icon').exists()).toBe(false)
  })

  it('引擎没锁定时可点：按钮不禁用', async () => {
    const w = mountView()
    await setNarrow(false)
    expect(w.find('.agent-engine__btn').attributes('disabled')).toBeUndefined()
  })

  it('会话已落盘（引擎锁死）→ 按钮禁用，且显示的是这条会话自己的引擎', async () => {
    agent.isEngineLocked.value = true
    agent.currentEngine.value = 'claude'
    // 故意让 pendingEngine 停在别的值：锁定时必须显示 currentEngine，不能显示"下次新建用的"
    agent.pendingEngine.value = 'codex'
    const w = mountView()
    await setNarrow(false)
    await nextTick()
    expect(w.find('.agent-engine__btn').attributes('disabled')).toBeDefined()
    expect(w.find('.agent-engine__name').text()).toBe('Claude Code')
  })

  it('未锁定（新建会话）→ 显示的是"下次新建会用哪个"', async () => {
    agent.isEngineLocked.value = false
    agent.currentEngine.value = 'claude'
    agent.pendingEngine.value = 'codex'
    const w = mountView()
    await setNarrow(false)
    await nextTick()
    expect(w.find('.agent-engine__name').text()).toBe('Codex')
  })

  it('非对话 Tab（广场）不显示引擎选择器 —— 那里没在跑智能体', async () => {
    const w = mountView()
    await setNarrow(false)
    const skillTab = w.findAll('.agent-tab').find(t => t.text().includes('@AGENT:Skill 广场'))
    expect(skillTab).toBeTruthy()
    await skillTab!.trigger('click')
    await nextTick()
    expect(w.find('.agent-engine').exists()).toBe(false)
  })
})

describe('AgentView 生成中排队（接线）', () => {
  // 判定「什么时候入队 / 接棒 / 暂停」在 composables/useAgentChat.test.ts；
  // 「条带长什么样」在库里（playground 探针）。这里只守一件事：
  // 这几个 prop / 事件真的接到了库的 ChatContainer 上，别哪天接线掉了还没人发现。
  it('排队 props 传给库的 ChatContainer，生成中不再 disable 输入框', async () => {
    const w = mountView()
    await setNarrow(false)
    await nextTick()

    const chat = w.findComponent({ name: 'ChatContainer' })
    expect(chat.props('allowQueue')).toBe(true)
    expect(chat.props('queued')).toEqual([])
    expect(chat.props('queuePaused')).toBe(false)
    // 关键：生成中不再把输入框整个禁掉 —— 能打字才是排队的前提
    expect(chat.props('disabled')).toBeUndefined()
  })

  it('条带上的「移除 / 立即发送」转发给 useAgentChat（用真库接线那份形状）', async () => {
    const w = mountView()
    await setNarrow(false)
    await nextTick()

    const chat = w.findComponent({ name: 'ChatContainer' })
    chat.vm.$emit('unqueue', 'q1')
    chat.vm.$emit('flush-queued')
    await nextTick()

    expect(agent.removeQueuedMessage).toHaveBeenCalledWith('q1')
    expect(agent.flushQueued).toHaveBeenCalledTimes(1)
  })
})

describe('AgentView 输入框光圈动效（当前会话正在生成）', () => {
  // 组件库 ChatInput 的 `.acu-input-ring` 只在 `.acu-input-wrap.is-generating` 下点亮，
  // 也就是 `generating` prop 为真才转。飞书 / 远端 peer 提问 / 定时任务在服务端环回跑的
  // 那一轮，本窗口没有那条 SSE（isStreaming 恒 false），只喂 isStreaming 的话
  // 左栏写着「正在生成中...」而输入框毫无反应（用户 2027-01-01 反馈）。
  it('currentSessionGenerating 为真时 generating prop 跟着亮，占位符仍走 isStreaming', async () => {
    agent.sessionGenerating.value = true
    const w = mountView()
    await setNarrow(false)
    await nextTick()

    const chat = w.findComponent({ name: 'ChatContainer' })
    expect(chat.props('generating')).toBe(true)
    // 后台轮次里从网页发消息会撞服务端的闸（SESSION_BUSY），不能骗用户说「会排队」
    expect(chat.props('placeholder')).toBe('@AGENT:输入消息，Enter 发送')
  })

  it('没有在生成时 generating 为假（光圈不转）', async () => {
    const w = mountView()
    await setNarrow(false)
    await nextTick()

    expect(w.findComponent({ name: 'ChatContainer' }).props('generating')).toBe(false)
  })
})

describe('AgentView 文件空间（文件空间选择与 AI 建议卡）', () => {
  it('透传 fileSpace / fileSpaces / 文案；选择后调用 setCurrentFileSpace', async () => {
    const w = mountView()
    await nextTick()
    const chat = w.findComponent({ name: 'ChatContainer' })
    expect(chat.props('fileSpace')).toBe('')
    expect(Array.isArray(chat.props('fileSpaces'))).toBe(true)
    await chat.vm.$emit('update:fileSpace', 'D:\\ws\\blog')
    expect(agent.setCurrentFileSpace).toHaveBeenCalledWith('D:\\ws\\blog')
  })

  it('Agent 生成模式：欢迎页拿到带 fileSpace 的 AI 建议卡', async () => {
    configState.agentPresetMode = 'ai'
    const fetchMock = vi.fn(async (url: string) => {
      const payload = String(url).includes('/api/agent/preset-suggestions')
        ? {
            success: true,
            suggestions: [
              {
                id: 'ai-1',
                label: '补博客测试',
                prompt: '给博客补一轮回归测试',
                fileSpace: { value: 'D:\\ws\\blog', label: 'blog', title: 'D:\\ws\\blog' }
              }
            ]
          }
        : { success: true, projects: [] }
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', fetchMock)
    try {
      const w = mountView()
      await nextTick()
      await new Promise(r => setTimeout(r, 0))
      await nextTick()
      const chat = w.findComponent({ name: 'ChatContainer' })
      const qs = chat.props('presetQuestions') as Array<{ id: string; label: string; fileSpace?: { value: string; label: string } }>
      expect(qs).toHaveLength(1)
      expect(qs[0].label).toBe('补博客测试')
      expect(qs[0].fileSpace).toEqual({ value: 'D:\\ws\\blog', label: 'blog', title: 'D:\\ws\\blog' })
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })
})

describe('AgentView 预设提示词（可配置）', () => {
  // 卡片数据源已从视图内硬编码改为 utils/agentPresets 的共享模块：
  // 配置里有自定义用自定义，否则回落内置默认。这里只守"接线"：
  // store 的值真的到了库的 ChatContainer 的 preset-questions 上。
  function presetProps(w: ReturnType<typeof mountView>) {
    const chat = w.findComponent({ name: 'ChatContainer' })
    return chat.props('presetQuestions') as Array<{ id: string; label: string; prompt: string }>
  }

  it('配置为空时用内置默认（5 条，id = p1..p5）', async () => {
    const w = mountView()
    await nextTick()

    const qs = presetProps(w)
    expect(qs.length).toBe(5)
    expect(qs.map(q => q.id)).toEqual(['p1', 'p2', 'p3', 'p4', 'p5'])
  })

  it('配置有自定义时原样用自定义（顺序与字段都不加工）', async () => {
    configState.agentPresetPrompts = [
      { id: 'u2', label: '第二条', prompt: '做点别的' },
      { id: 'u1', label: '第一条', prompt: '跑测试' },
    ]
    const w = mountView()
    await nextTick()

    expect(presetProps(w)).toEqual([
      { id: 'u2', label: '第二条', prompt: '做点别的' },
      { id: 'u1', label: '第一条', prompt: '跑测试' },
    ])
  })
})

// ── 右下角 dock 集成后新增的三组行为 ───────────────────────────
// AgentView 从「活动栏 tab 的 pane」搬进悬浮面板，多出三条对接口：
// defineExpose 的 askQuestion（Git 视图追问 chips 经 bus 发问）、
// props 传入的编辑器上下文（原 EditorAgentPanel 的 openFilePath 注入）、
// 以及 560px 窄面板下的紧凑 Tab。

describe('AgentView 外部发问（defineExpose askQuestion）', () => {
  it('带目录上下文时固定 g ai 引擎，把问题发进对话', async () => {
    const w = mountView()
    await w.vm.askQuestion('哪些项目落后远端？', { dirStatus: [{ path: 'x' }], dirSummary: '解读原文' })

    expect(agent.sendMessage).toHaveBeenCalledWith('哪些项目落后远端？', [], {
      engine: 'gai',
      dirStatus: [{ path: 'x' }],
      dirSummary: '解读原文',
    })
  })

  it('不带上下文时原样发送，不硬塞引擎覆盖', async () => {
    const w = mountView()
    await w.vm.askQuestion('你好')

    expect(agent.sendMessage).toHaveBeenCalledWith('你好', [], undefined)
  })
})

describe('AgentView 紧凑 Tab（判据是聊天区宽度，不是容器宽度）', () => {
  it('宽度 <640 时 tab 只留图标，文字进 title', async () => {
    const w = mountView()
    // mountView 会把 width 复位成 1000，紧凑态要在挂载后拨出来
    pane.width.value = 560
    await setNarrow(true)
    await nextTick()

    const chatTab = w.findAll('.agent-tab')[0]
    expect(chatTab.attributes('title')).toBe('@AGENT:对话')
    expect(chatTab.text()).toBe('')
  })

  it('容器够宽但扣掉会话列后不够 → 仍走紧凑态（两栏下 tab 行只有剩余那段）', async () => {
    const w = mountView()
    pane.width.value = 900 // mountView 会把 width 复位成 1000，必须挂载后再拨；900 > 640 但减去 280 会话列只剩 620
    await nextTick()

    const chatTab = w.findAll('.agent-tab')[0]
    expect(chatTab.text()).toBe('')
  })

  it('宽度足够（最大化）时恢复完整文字 tab', async () => {
    agent.messages.value = [{ role: 'assistant', content: 'hi' }]
    pane.width.value = 1000
    const w = mountView()
    await nextTick()

    const chatTab = w.findAll('.agent-tab')[0]
    expect(chatTab.text()).toContain('@AGENT:对话')
  })
})

// 「复制会话」不再挂在 Tab 栏（见 conversationMoreActions）：它现在是会话列表条目
// hover 的「更多」（三个点）菜单里的一项 —— 精简 / 全量两档，列表里任何一条都能复制。
describe('AgentView「复制会话」菜单（会话列表 moreActions）', () => {
  it('给会话列表传了两档复制动作（精简 / 全量）', async () => {
    const w = mountView()
    await nextTick()

    const list = w.findComponent({ name: 'ConversationList' })
    const actions = list.props('moreActions') as { key: string; label: string }[]
    expect(actions.map(a => a.key)).toEqual(['copy-brief', 'copy-full'])
    expect(actions[0].label).toBe('@AGENT:复制会话')
  })

  it('复制当前会话：直接用内存里的 messages；复制别的会话：不带 messages（现拉详情）', async () => {
    agent.messages.value = [{ role: 'user', content: '你好' }]
    const w = mountView()
    await nextTick()

    const list = w.findComponent({ name: 'ConversationList' })
    list.vm.$emit('more-action', 'copy-full', 's1', { id: 's1', title: '问候交流' })
    expect(copyAgentSessionSpy.fn).toHaveBeenLastCalledWith(expect.objectContaining({
      sessionId: 's1',
      scope: 'full',
      messages: agent.messages.value,
      title: '问候交流',
    }))

    list.vm.$emit('more-action', 'copy-brief', 's2', { id: 's2', title: '别的会话' })
    const arg = copyAgentSessionSpy.fn.mock.calls.at(-1)[0]
    expect(arg).toMatchObject({ sessionId: 's2', scope: 'brief', title: '别的会话' })
    expect(arg.messages).toBeUndefined()
    expect(arg.engine).toBeUndefined()
  })

  it('菜单里不认识的 key 直接忽略，不去复制', async () => {
    const w = mountView()
    await nextTick()

    copyAgentSessionSpy.fn.mockClear()
    const list = w.findComponent({ name: 'ConversationList' })
    list.vm.$emit('more-action', 'whatever', 's1', { id: 's1', title: '问候交流' })
    expect(copyAgentSessionSpy.fn).not.toHaveBeenCalled()
  })
})

describe('AgentView 当前文档上下文卡（dock 编辑器上下文）', () => {
  const fileProps = { contextFilePath: 'd:/repo/a.ts', contextFileName: 'a.ts' }

  it('传入文件名 → 输入框里出现上下文卡，点 ✕ 后消失', async () => {
    const w = mountView(fileProps)
    await nextTick()
    await nextTick()

    const card = w.find('.agent-context-att')
    expect(card.exists()).toBe(true)
    expect(card.text()).toContain('a.ts')

    await w.find('.agent-context-att-remove').trigger('click')
    await nextTick()
    await nextTick()
    expect(w.find('.agent-context-att').exists()).toBe(false)
  })

  it('发送时把当前文件路径带给服务端；点过 ✕ 之后不带', async () => {
    const w = mountView(fileProps)
    await nextTick()
    await nextTick()
    const chat = w.findComponent({ name: 'ChatContainer' })

    await chat.vm.$emit('send', { text: '看看这个文件', files: [] })
    // 2026-10-25：dock 的对话现在就是「主 Agent」，发送时会带上派活开关与执行器
    expect(agent.sendMessage).toHaveBeenCalledWith(
      '看看这个文件',
      [],
      expect.objectContaining({ openFilePath: 'd:/repo/a.ts', allowDispatch: true }),
    )

    agent.sendMessage.mockClear()
    await w.find('.agent-context-att-remove').trigger('click')
    await nextTick()
    await chat.vm.$emit('send', { text: '第二个问题', files: [] })
    const sent = agent.sendMessage.mock.calls[0][2]
    expect(sent.allowDispatch).toBe(true)
    expect(sent.openFilePath).toBeUndefined()
  })
})

describe('AgentView 外部引擎派发（走 g mcp，不再禁用派发）', () => {
  it('切到外部引擎：底栏提示改为 g mcp 派发，发送时仍带 allowDispatch', async () => {
    agent.isEngineLocked.value = true
    agent.currentEngine.value = 'claude'
    const w = mountView()
    await nextTick()
    await nextTick()

    const foot = w.find('.agent-dispatch-foot')
    expect(foot.exists()).toBe(true)
    expect(foot.text()).toContain('@WORKBENCH:当前引擎「{name}」通过 g mcp 派发任务')
    // 外部引擎的执行器由设置默认值决定，不摆选择器
    expect(foot.findComponent({ name: 'TaskExecutorPicker' }).exists()).toBe(false)

    const chat = w.findComponent({ name: 'ChatContainer' })
    await chat.vm.$emit('send', { text: '派个任务', files: [] })
    const sent = agent.sendMessage.mock.calls[0][2]
    expect(sent.allowDispatch).toBe(true)
  })
})

// ── 外部引擎模型选择（模型中心网关可用时） ────────────────────────────
describe('AgentView 外部引擎模型选择', () => {
  const MODELS = [
    { name: 'DeepSeek Flash', model: 'deepseek-flash', isDefault: true, baseURL: 'https://a.example/v1' },
    { name: 'Agnes 3.0', model: 'agnes-3.0-flash', isDefault: false, baseURL: 'https://b.example/v1' },
  ]

  it('网关不可用：不出现模型选择器，模型标签仍是 g ai 默认模型', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = false
    agent.pendingEngine.value = 'claude'
    const w = mountView()
    await flushDom()
    expect(modelPickerSlot(w).exists()).toBe(false)
    // 摆不了下拉时不传 modelOptions，由组件库的只读模型牌兜底
    const chat = modelPickerChat(w)
    expect(chat.props('modelOptions')).toBeUndefined()
    expect(chat.props('model')).toBe('DeepSeek Flash')
  })

  it('外部引擎 + 网关可用：出现选择器，默认选中默认模型，标签跟着显示', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = true
    agent.pendingEngine.value = 'claude'
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelValue')).toBe('deepseek-flash')
    // 选择器由组件库画在输入框工具条里（模型牌那一格），触发器上写着模型名
    expect(modelPickerSlot(w).exists()).toBe(true)
    expect(modelPickerSlot(w).text()).toContain('DeepSeek Flash')
    // 库那颗只读模型牌让位（不然工具条里并排两份模型）：不传 model 覆盖文案、不传空 labels 之外的东西
    expect(chat.props('model')).toBeUndefined()
    expect(chat.props('modelDisabled')).toBe(false)
  })

  it('持久化的引擎选择优先生效：显示并发送 ui.externalEngineModels.claude', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = true
    configState.ui.externalEngineModels = { claude: 'agnes-3.0-flash' }
    agent.pendingEngine.value = 'claude'
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelValue')).toBe('agnes-3.0-flash')
    expect(modelPickerSlot(w).text()).toContain('Agnes 3.0')

    await chat.vm.$emit('send', { text: '你好', files: [] })
    const sent = agent.sendMessage.mock.calls[0][2]
    expect(sent.model).toBe('agnes-3.0-flash')
  })

  it('切换模型：调用 setExternalEngineModel 持久化，重挂载后标签与选择保持', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = true
    agent.pendingEngine.value = 'claude'
    const w = mountView()
    await flushDom()
    modelPickerChat(w).vm.$emit('update:modelValue', 'agnes-3.0-flash')
    await nextTick()
    expect(configState.setExternalEngineModel).toHaveBeenCalledWith('claude', 'agnes-3.0-flash')

    const w2 = mountView()
    await flushDom()
    expect(modelPickerChat(w2).props('modelValue')).toBe('agnes-3.0-flash')
    expect(modelPickerSlot(w2).text()).toContain('Agnes 3.0')
  })

  it('已落盘的会话引擎锁死：显示会话自己的 engineModel 且选择器禁用', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = true
    agent.isEngineLocked.value = true
    agent.currentEngine.value = 'claude'
    agent.currentEngineModel.value = 'agnes-3.0-flash'
    configState.ui.externalEngineModels = { claude: 'deepseek-flash' }
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelValue')).toBe('agnes-3.0-flash')
    expect(chat.props('modelDisabled')).toBe(true)
    expect(modelPickerSlot(w).text()).toContain('Agnes 3.0')
  })

  it('外部引擎下拉带「跟随 CLI 自带模型」：选它持久化哨兵，重挂载后显示并随请求发送哨兵', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = true
    agent.pendingEngine.value = 'codex'
    const w = mountView()
    await flushDom()
    const opts = modelPickerChat(w).props('modelOptions') as any[]
    expect(opts.length).toBe(MODELS.length + 1)
    expect(opts[0].value).toBe('__cli_own__')
    expect(opts[0].label).toContain('跟随 CLI 自带模型')

    // configState 是普通对象（非响应式），赋值后重新挂载才看得到 —— 与既有模型切换用例同一写法
    modelPickerChat(w).vm.$emit('update:modelValue', '__cli_own__')
    await nextTick()
    expect(configState.setExternalEngineModel).toHaveBeenCalledWith('codex', '__cli_own__')

    const w2 = mountView()
    await flushDom()
    const chat2 = modelPickerChat(w2)
    expect(chat2.props('modelValue')).toBe('__cli_own__')
    expect(modelPickerSlot(w2).text()).toContain('跟随 CLI 自带模型')

    await chat2.vm.$emit('send', { text: '你好', files: [] })
    expect(agent.sendMessage.mock.calls[0][2].model).toBe('__cli_own__')
  })

  it('g ai 下拉没有「跟随 CLI 自带模型」选项（g ai 没有自带模型，必须选）', async () => {
    configState.models = MODELS
    const w = mountView()
    await flushDom()
    const opts = modelPickerChat(w).props('modelOptions') as any[]
    expect(opts.length).toBe(MODELS.length)
    expect(opts.map(o => o.value)).not.toContain('__cli_own__')
  })

  it('已落盘会话的 engineModel 是「跟随自带」哨兵：原样显示且选择器禁用', async () => {
    configState.models = MODELS
    configState.modelHubAvailable = true
    agent.isEngineLocked.value = true
    agent.currentEngine.value = 'codex'
    agent.currentEngineModel.value = '__cli_own__'
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelValue')).toBe('__cli_own__')
    expect(chat.props('modelDisabled')).toBe(true)
    expect(modelPickerSlot(w).text()).toContain('跟随 CLI 自带模型')
  })
})

// ── g ai 内置引擎的模型选择 + 下拉里的供应商信息 ──────────────────────
describe('AgentView g ai 模型选择', () => {
  const GAI_MODELS = [
    { name: 'deepseek-v4.1-flash-1214(百炼 Token Plan)', model: 'deepseek-v4.1-flash-1214', isDefault: true, baseURL: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1' },
    { name: 'Agnes 3.0', model: 'agnes-3.0-flash', isDefault: false, baseURL: 'https://apihub.agnes-ai.com/v1' },
  ]

  it('g ai 也能选模型：网关不可用也出现选择器，默认选中默认模型并随请求发送', async () => {
    configState.models = GAI_MODELS
    configState.modelHubAvailable = false
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelValue')).toBe('deepseek-v4.1-flash-1214')
    expect(modelPickerSlot(w).text()).toContain('deepseek-v4.1-flash-1214(百炼 Token Plan)')

    await chat.vm.$emit('send', { text: '你好', files: [] })
    expect(agent.sendMessage.mock.calls[0][2].model).toBe('deepseek-v4.1-flash-1214')
  })

  it('g ai 持久化选择生效：显示并发送 ui.externalEngineModels.gai', async () => {
    configState.models = GAI_MODELS
    configState.ui.externalEngineModels = { gai: 'agnes-3.0-flash' }
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelValue')).toBe('agnes-3.0-flash')
    expect(modelPickerSlot(w).text()).toContain('Agnes 3.0')
    await chat.vm.$emit('send', { text: '你好', files: [] })
    expect(agent.sendMessage.mock.calls[0][2].model).toBe('agnes-3.0-flash')
  })

  it('g ai 已落盘的会话仍可切换模型（不置灰）', async () => {
    configState.models = GAI_MODELS
    agent.isEngineLocked.value = true
    agent.currentEngine.value = 'gai'
    const w = mountView()
    await flushDom()
    const chat = modelPickerChat(w)
    expect(chat.props('modelDisabled')).toBe(false)
    chat.vm.$emit('update:modelValue', 'agnes-3.0-flash')
    await nextTick()
    expect(configState.setExternalEngineModel).toHaveBeenCalledWith('gai', 'agnes-3.0-flash')
  })

  it('选择器由组件库画在输入框工具条里（库原来摆模型牌的那一格），Tab 栏里不再有模型下拉', async () => {
    configState.models = GAI_MODELS
    const w = mountView()
    await flushDom()
    const slot = modelPickerSlot(w)
    expect(slot.exists()).toBe(true)
    // 顶部 Tab 行里没有模型下拉
    expect(w.find('.agent-tabs .acu-input-model').exists()).toBe(false)
    // 落点：上下文占用圆环之后、发送按钮之前
    const toolbar = w.find('.acu-input-toolbar').element
    const usage = toolbar.querySelector('.acu-input-usage')
    expect(usage?.nextElementSibling).toBe(slot.element)
    // 有下拉时库那颗只读模型牌不渲染（工具条里只有一份模型）
    expect(w.find('.acu-input-chip.is-model').exists()).toBe(false)
  })

  it('模型被自动切换过：触发器摆实际在用的那个并标注（与原来的模型牌同口径）', async () => {
    configState.models = GAI_MODELS
    agent.modelSwitchNotice.value = {
      from: 'deepseek-v4.1-flash-1214(百炼 Token Plan)',
      to: 'Agnes 3.0',
      fromModel: 'deepseek-v4.1-flash-1214',
      toModel: 'agnes-3.0-flash',
      reason: 'HTTP 500',
    }
    try {
      const w = mountView()
      await flushDom()
      // 测试环境的 $t 是直通桩，只会拿到 key 原文（与文件里其它断言 i18n 的写法一致）
      expect(modelPickerSlot(w).text()).toContain('@AGENT:{name}（自动切换）')
    } finally {
      agent.modelSwitchNotice.value = null
    }
  })

  it('下拉选项标出供应商名与 logo（按 baseURL 认）', async () => {
    configState.models = GAI_MODELS
    const w = mountView()
    await flushDom()
    const opts = modelPickerChat(w).props('modelOptions') as any[]
    expect(opts.length).toBe(2)
    expect(opts[0].provider).toContain('阿里云百炼 Token Plan')
    expect(opts[1].provider).toContain('Agnes AI')
    expect(typeof opts[0].icon).toBe('string')
  })

  it('下拉选项展示连通状态与延迟：点击触发器复用后端缓存，未测/过期的自动补测', async () => {
    const now = Date.now()
    configState.models = [
      { id: 'model-a', name: 'Model A', model: 'model-a', isDefault: true, baseURL: 'https://a.example/v1' },
      { id: 'model-b', name: 'Model B', model: 'model-b', isDefault: false, baseURL: 'https://b.example/v1' },
      { id: 'model-c', name: 'Model C', model: 'model-c', isDefault: false, baseURL: 'https://c.example/v1' },
    ]
    const calls: string[] = []
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push((init?.method || 'GET') + ' ' + url)
      let payload: unknown = {}
      if (String(url).endsWith('/models/status')) {
        payload = {
          ok: true,
          statuses: {
            'model-a': { ok: true, latencyMs: 860, message: '连接成功', testedAt: now },
            'model-c': { ok: false, latencyMs: 520, message: 'HTTP 401: unauthorized', testedAt: now },
          },
        }
      } else if (String(url).endsWith('/models/model-b/test')) {
        payload = { ok: true, latencyMs: 1234, message: '连接成功' }
      }
      return new Response(JSON.stringify(payload), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', fetchMock)
    try {
      const w = mountView()
      await flushDom()
      await modelPickerSlot(w).trigger('click')
      for (let i = 0; i < 4; i += 1) {
        await new Promise(r => setTimeout(r, 0))
        await nextTick()
      }
      const opts = modelPickerChat(w).props('modelOptions') as any[]
      expect(opts[0].status).toBe('ok')
      expect(opts[0].statusText).toContain('已连通')
      expect(opts[0].latency).toBe('860ms')
      expect(opts[1].status).toBe('ok')
      expect(opts[1].statusText).toContain('已连通')
      expect(opts[1].latency).toBe('1.2s')
      expect(opts[2].status).toBe('fail')
      expect(opts[2].statusText).toContain('未连通')
      expect(opts[2].latency).toBe('520ms')

      expect(calls).toContain('GET /api/ai-model/models/status')
      expect(calls).toContain('POST /api/ai-model/models/model-b/test')
      // 缓存里还新鲜的模型不重复测
      expect(calls.some(c => c.includes('/model-a/test'))).toBe(false)
      expect(calls.some(c => c.includes('/model-c/test'))).toBe(false)
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })
})

// ── 来源筛选条（全部 / 本机 / 跨机器 / 飞书） ─────────────────────────
describe('AgentView 会话来源筛选条', () => {
  function seedSessions() {
    agent.sessions.value = [
      { sessionId: 's1', title: '问候交流', source: 'web', engine: 'gai', updatedAt: '2027-01-02T10:00:00Z', messageCount: 2 },
      { sessionId: 'peer-1', title: '〔跨机器提问 · 来自另一台机器「七彩虹的agent」…', cleanTitle: '看下磁盘', source: 'peer', engine: 'gai', updatedAt: '2027-01-02T09:00:00Z', messageCount: 2 },
      { sessionId: 'fs-1', title: '〔飞书消息 · 用户正在飞书上给你发指令…', cleanTitle: '查下天气', source: 'peer', engine: 'gai', updatedAt: '2027-01-02T08:00:00Z', messageCount: 2 },
      { sessionId: 'peer-2', title: '重命名过的远端会话', source: 'web', engine: 'peer:node-7', updatedAt: '2027-01-02T07:00:00Z', messageCount: 2 },
    ]
  }

  it('宽屏侧栏渲染 4 个来源分段按钮，激活态切到「飞书」后传给 ConversationList 的 items 只剩飞书', async () => {
    seedSessions()
    const w = mountView()
    await nextTick()

    const filter = w.find('.agent-sidebar .agent-source-filter')
    expect(filter.exists()).toBe(true)
    const btns = filter.findAll('button.agent-source-filter__btn')
    // 4 个来源分段 + 第 5 个「生成中」（复审 A5 加的只看正在生成的会话开关）
    expect(btns).toHaveLength(5)
    expect(btns.map(b => b.text())).toEqual(['@AGENT:全部', '@AGENT:本机', '@AGENT:跨机器', '@AGENT:飞书', '@AGENT:生成中'])
    expect(btns[0].classes()).toContain('active')

    const list = () => w.find('.agent-sidebar').findComponent({ name: 'ConversationList' })
    expect(list().props('items').map((i: any) => i.id)).toEqual(['s1', 'peer-1', 'fs-1', 'peer-2'])
    // 标题已剥离系统前缀
    expect(list().props('items').map((i: any) => i.title)).toEqual([
      '问候交流', '看下磁盘', '查下天气', '重命名过的远端会话',
    ])

    await btns[3].trigger('click')
    expect(btns[3].classes()).toContain('active')
    expect(list().props('items').map((i: any) => i.id)).toEqual(['fs-1'])

    await btns[2].trigger('click')
    expect(list().props('items').map((i: any) => i.id)).toEqual(['peer-1', 'peer-2'])

    await btns[1].trigger('click')
    expect(list().props('items').map((i: any) => i.id)).toEqual(['s1'])

    await btns[0].trigger('click')
    expect(list().props('items')).toHaveLength(4)

    // 「生成中」开关：没有会话在生成时列表清空，再点一次恢复
    await btns[4].trigger('click')
    expect(btns[4].classes()).toContain('active')
    expect(list().props('items')).toHaveLength(0)
    await btns[4].trigger('click')
    expect(list().props('items')).toHaveLength(4)
  })

  it('与全文检索 sessionSearch 叠加：先按来源过滤，再在命中集里裁剪', async () => {
    seedSessions()
    const w = mountView()
    await nextTick()

    // 服务端全文命中 s1（本机）与 fs-1（飞书）
    agent.sessionSearch.value = {
      query: '天气',
      hits: new Map([
        ['s1', { count: 1, snippet: '' }],
        ['fs-1', { count: 2, snippet: '查下天气' }],
      ]),
    }
    await nextTick()
    const list = () => w.find('.agent-sidebar').findComponent({ name: 'ConversationList' })
    expect(list().props('items').map((i: any) => i.id)).toEqual(['s1', 'fs-1'])

    const btns = w.findAll('.agent-sidebar .agent-source-filter__btn')
    await btns[3].trigger('click') // 飞书
    expect(list().props('items').map((i: any) => i.id)).toEqual(['fs-1'])
    // 命中态 meta 仍是命中摘要而不是普通时间
    expect(list().props('items')[0].meta).toContain('查下天气')
  })

  it('窄屏列表页也有来源筛选条且同样生效', async () => {
    seedSessions()
    const w = mountView()
    await setNarrow(true)
    await w.find('.agent-page-back').trigger('click')
    expect(w.find('.agent-list-page').exists()).toBe(true)

    const btns = w.findAll('.agent-list-page .agent-source-filter__btn')
    // 4 个来源分段 + 「生成中」开关
    expect(btns).toHaveLength(5)
    await btns[2].trigger('click') // 跨机器
    const items = w.find('.agent-list-page').findComponent({ name: 'ConversationList' }).props('items') as any[]
    expect(items.map(i => i.id)).toEqual(['peer-1', 'peer-2'])
  })
})

// ── 首屏空态「继续上次」 ─────────────────────────────────────────────
describe('AgentView 首屏「继续上次」快捷区', () => {
  it('空态欢迎页下方展示最近的其他会话（最多 3 条、清洗标题）与常用项目（最多 4 个）', async () => {
    agent.currentSessionId.value = 'cur'
    agent.sessions.value = [
      { sessionId: 'cur', title: '当前会话', updatedAt: '2027-01-02T12:00:00Z', messageCount: 2, fileSpace: 'D:\\p1' },
      {
        sessionId: 'r1',
        title: '〔飞书消息 · 用户正在飞书上给你发指令…',
        cleanTitle: '飞书会话一',
        updatedAt: '2027-01-02T11:00:00Z',
        messageCount: 2,
        fileSpace: 'D:\\p1',
      },
      { sessionId: 'r2', title: '本机会话二', updatedAt: '2027-01-02T10:00:00Z', messageCount: 2, fileSpace: 'D:\\p2' },
      { sessionId: 'r3', title: '本机会话三', updatedAt: '2027-01-02T09:00:00Z', messageCount: 2 },
      { sessionId: 'r4', title: '本机会话四（不应出现）', updatedAt: '2027-01-02T08:00:00Z', messageCount: 2 },
    ]
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      success: true,
      projects: [
        { path: 'D:\\p1', name: '项目一' },
        { path: 'D:\\p2', name: '项目二' },
        { path: 'D:\\p3', name: '项目三' },
        { path: 'D:\\p4', name: '项目四' },
        { path: 'D:\\p5', name: '项目五（超出 4 个不显示）' },
      ],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }))
    const originalFetch = globalThis.fetch
    vi.stubGlobal('fetch', fetchMock)
    try {
      const w = mountView()
      await flushDom()
      await new Promise(r => setTimeout(r, 10))
      await flushDom()

      // 欢迎区本身还在（标题 + 描述），「继续上次」在 .acu-welcome-inner 内
      expect(w.find('.acu-welcome-inner').exists()).toBe(true)
      const box = w.find('.acu-welcome-inner .agent-continue-last')
      expect(box.exists()).toBe(true)
      expect(box.find('.agent-continue-last__heading').text()).toBe('@AGENT:继续上次')

      const items = box.findAll('.agent-continue-last__item')
      expect(items).toHaveLength(3)
      expect(items[0].text()).toContain('飞书会话一')
      expect(items[1].text()).toContain('本机会话二')
      expect(items[2].text()).toContain('本机会话三')
      expect(box.text()).not.toContain('本机会话四')

      // 点最近会话 → 调现有 selectSession（loadSession + 回到 chat 页）
      await items[1].trigger('click')
      expect(agent.loadSession).toHaveBeenCalledWith('r2')

      // 常用项目：按最近会话出现过的项目优先，最多 4 个
      const projects = box.findAll('.agent-continue-last__project')
      expect(projects).toHaveLength(4)
      expect(projects.map(p => p.text())).toEqual(['项目一', '项目二', '项目三', '项目四'])

      // 点项目 → 调现有 setCurrentFileSpace 并聚焦输入框
      await projects[1].trigger('click')
      await new Promise(r => setTimeout(r, 0))
      await flushDom()
      expect(agent.setCurrentFileSpace).toHaveBeenCalledWith('D:\\p2')

      w.unmount()
    } finally {
      vi.stubGlobal('fetch', originalFetch)
    }
  })

  it('已有消息（非首屏空态）时不显示「继续上次」', async () => {
    agent.messages.value = [{ role: 'user', content: 'hi' }]
    const w = mountView()
    await flushDom()
    expect(w.find('.agent-continue-last').exists()).toBe(false)
  })
})
