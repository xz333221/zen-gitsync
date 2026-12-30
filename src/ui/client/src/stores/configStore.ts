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
import { $t } from '@/lang/static'
import { defineStore } from 'pinia'
import { ref, computed, watch, onScopeDispose } from 'vue'
import { DEFAULT_COLOR_THEME, normalizeColorTheme, type ColorTheme } from '@/utils/colorTheme'
import { ElMessage } from 'element-plus'
import type { SupportLocale } from '@/locales'
import { setLocale } from '@/locales'
import { isTaskExecutorId, normalizeExecutorPriority, type TaskExecutorId } from '@/utils/taskExecutor'
import { isAgentEngineId, type AgentEngineId } from '@/utils/agentEngine'
import type { AgentPresetPrompt, AgentPresetsByView } from '@/utils/agentPresets'
import { AGENT_PRESET_VIEW_IDS } from '@/utils/agentPresets'
import { useLocaleStore } from './localeStore'
import {
  applyMarkdownTheme,
  DEFAULT_MARKDOWN_THEME,
  MARKDOWN_THEMES,
} from '@/utils/markdownTheme'

// AI 模型配置
export interface ModelInfo {
  id: string
  name: string
  baseURL: string
  model: string
  isDefault: boolean
  apiKey: string
  /**
   * 请求用的 temperature（可选）：
   * 没有这个字段 = 不传 temperature（交给供应商默认）；
   * 填了 = 发这个值（0~2）；kimi-k3.2-flash 恒为 1（设置页锁死，后端也强制）。
   */
  temperature?: number
}

// 联网搜索配置（全局配置，CLI `g ai` 与 Web 智能体共用）。
// 形状必须与 src/config.js 的 normalizeWebSearch / defaultConfig.webSearch 一致。
export interface WebSearchSettings {
  enabled: boolean
  provider: string
  apiKeys: Record<string, string>
  baseUrls: Record<string, string>
  proxy: string
}

// 默认值必须与 src/config.js 的 defaultConfig.webSearch 逐字一致（读取配置前的首屏兜底）。
export const DEFAULT_WEB_SEARCH: WebSearchSettings = {
  enabled: true,
  provider: 'firecrawl',
  apiKeys: { firecrawl: '', tavily: '', exa: '', searxng: '' },
  baseUrls: { firecrawl: '', tavily: '', exa: '', searxng: '' },
  proxy: '',
}

// 节点输出引用类型
export interface NodeOutputRef {
  nodeId: string      // 引用的节点 ID
  outputKey: string   // 输出键名（如 'stdout', 'version' 等）
}

// 节点输入配置类型
export interface NodeInput {
  paramName: string      // 参数名
  inputType: 'reference' | 'manual'  // 引用或手动输入
  required?: boolean     // 是否必填（默认 false）
  // 引用模式
  referenceNodeId?: string
  referenceOutputKey?: string
  // 手动输入模式
  manualValue?: string
}

export interface CodeNodeInput {
  name: string
  source: 'reference' | 'manual'
  required?: boolean     // 是否必填（默认 false）
  manualValue?: string
  ref?: NodeOutputRef
}

export interface UserInputParam {
  name: string
  source: 'reference' | 'manual'
  required?: boolean     // 是否必填（默认 false）
  // 手动输入模式：默认值
  defaultValue?: string
  // 引用模式
  ref?: NodeOutputRef
}

export interface CodeNodeOutputParam {
  key: string
  type?: 'String' | 'Number' | 'Boolean' | 'JSON'
  desc?: string
}

export type ConditionOperator =
  | '=='
  | '!='
  | '>'
  | '>='
  | '<'
  | '<='
  | 'contains'
  | 'not_contains'
  | 'isEmpty'
  | 'isNotEmpty'

export interface ConditionRule {
  left: NodeOutputRef
  op: ConditionOperator
  right?: string
}

export interface ConditionBranch {
  id: string
  name: string
  handleId: string
  priority: number
  combine: 'all' | 'any'
  rules: ConditionRule[]
  isDefault?: boolean
}

// 编排步骤类型
export interface OrchestrationStep {
  id: string
  nodeId?: string  // 流程图中的节点 ID（用于节点间引用）
  type: 'command' | 'wait' | 'version' | 'confirm' | 'code' | 'condition' | 'user_input'
  displayName?: string  // 节点自定义名称（用于显示与引用）
  enabled?: boolean  // 是否启用该步骤（默认 true），禁用的步骤不会执行
  useTerminal?: boolean  // 是否在新终端窗口中执行（仅对 command 类型有效）
  restartExistingTerminal?: boolean  // 终端执行时：是否重启现存的同命令同目录终端会话（仅对 command 类型有效）
  // 对于 command 类型
  commandId?: string  // 引用的自定义命令 ID
  commandName?: string  // 命令名称（用于显示）
  inputs?: NodeInput[]  // 命令输入参数配置（用于替换命令中的变量）
  // 对于 wait 类型
  waitSeconds?: number  // 等待的秒数
  // 对于 version 类型
  versionBump?: 'patch' | 'minor' | 'major'  // 版本号增量类型
  packageJsonPath?: string  // package.json 文件路径（可选，默认当前目录）
  versionTarget?: 'version' | 'dependency'  // 修改目标：version字段还是dependency
  dependencyName?: string  // 要修改的依赖包名称
  dependencyVersion?: string  // 依赖包的新版本号（手动输入模式）
  dependencyVersionBump?: 'patch' | 'minor' | 'major'  // 依赖版本号增量类型（自动递增模式）
  dependencyType?: 'dependencies' | 'devDependencies' | 'peerDependencies'  // 依赖类型
  // 版本节点输入配置（同代码节点）：可用于配置 version / dependencyVersion 等参数
  versionInputs?: CodeNodeInput[]
  // 节点输入输出功能
  inputRef?: NodeOutputRef  // 引用其他节点的输出（当版本号模式为 'reference' 时使用）
  versionSource?: 'bump' | 'manual' | 'reference' | 'input'  // 版本号来源：自动递增 / 手动输入 / 引用其他节点输出 / 引用本节点输入
  extractVersionFromRefOutput?: boolean  // 引用输出时是否自动提取版本号（默认 true）

  // 当 versionSource='input' 时：从本节点输入参数中取值
  versionInputKey?: string
  dependencyVersionInputKey?: string

  // 对于 code 类型
  codeScript?: string
  codeInputs?: CodeNodeInput[]
  codeOutputParams?: CodeNodeOutputParam[]
  codeOutputKeys?: string[]

  commandOutputParams?: Array<{ key: string; desc?: string }>

  // 对于 condition 类型
  conditionBranches?: ConditionBranch[]

  // 对于 user_input 类型
  userInputParams?: UserInputParam[]
}

// 文件空间左侧文件树栏的宽度范围（px）。拖拽时夹紧和读盘 sanitize 共用这一套边界，
// 免得手改 config.json 塞进一个把编辑区挤没（或挤压成一条缝）的宽度。
export const EDITOR_SIDEBAR_MIN_WIDTH = 140
export const EDITOR_SIDEBAR_MAX_WIDTH = 400
export const EDITOR_SIDEBAR_DEFAULT_WIDTH = 220

export const useConfigStore = defineStore('config', () => {
  // 配置状态
  const defaultCommitMessage = ref('')
  const descriptionTemplates = ref<string[]>([])
  const scopeTemplates = ref<string[]>([])
  const messageTemplates = ref<string[]>([])
  const commandTemplates = ref<string[]>([])
  const lockedFiles = ref<string[]>([])
  const customCommands = ref<Array<{id: string, name: string, description?: string, directory: string, command: string}>>([])
  const orchestrations = ref<Array<{id: string, name: string, description?: string, flowData?: any}>>([])
  const startupItems = ref<Array<{id: string, type: 'command' | 'workflow', refId: string, createdAt: number, enabled: boolean}>>([])
  const startupAutoRun = ref(false)
  const afterQuickPushAction = ref<{ enabled: boolean; type: 'command' | 'workflow'; refId: string }>({
    enabled: false,
    type: 'command',
    refId: ''
  })
  const isLoading = ref(false)
  const isLoaded = ref(false)
  // 系统配置文件异常（JSON损坏等）
  const configLoadError = ref('')
  const configFilePath = ref('')
  // 当前工作目录
  const currentDirectory = ref('')
  // 当前项目的图标地址（顶栏目录选择器用；服务端 /api/current_directory 一起给的）。
  // 空串 = 没有图标 → 顶栏退回文件夹字形。见 setCurrentDirectory。
  const currentIconUrl = ref('')
  // Push完成后自动关闭进度弹窗（从文件配置加载，默认true；用户在 设置→提交设置 可单独关闭）
  const autoClosePushModal = ref(true)
  // 自动设置默认提交信息（从文件配置加载，默认false）
  const autoSetDefaultMessage = ref(false)
  // 标准化提交（从文件配置加载，默认true）
  const isStandardCommit = ref(true)
  // 跳过钩子检查（从文件配置加载，默认false）
  const skipHooks = ref(false)
  // 回车自动一键提交（从文件配置加载，默认false）
  const autoQuickPushOnEnter = ref(false)
  // 推送前自动拉取远程更新（从文件配置加载，默认true）
  const pullBeforePush = ref(true)
  // 主题设置（从文件配置加载，默认light）
  const theme = ref<'light' | 'dark' | 'auto'>('light')
  // 语言设置（从文件配置加载，默认zh-CN）
  const locale = ref<SupportLocale>('zh-CN')
  // AI 模型列表
  const models = ref<ModelInfo[]>([])
  // AI 智能体单轮最大工具调用次数（全局配置，CLI `g ai` 与 Web 智能体共用）
  // 默认值必须与 src/config.js 的 aiMaxToolIterations 一致，配置读取前的首屏也靠它兜底。
  const aiMaxToolIterations = ref(1000)
  // AI 智能体单轮请求的上下文预算（**token**；全局配置，CLI `g ai` 与 Web 智能体共用）。
  // 默认值必须与 src/config.js 的 aiMaxRequestTokens 一致（800,000），首屏兜底。
  const aiMaxRequestTokens = ref(800000)
  // 智能体视图欢迎页的「预设提示词」快捷卡片（全局配置，只有 Web 端消费）。
  // 空数组 = 使用内置默认（utils/agentPresets 的 builtinAgentPresets，随界面语言）；
  // 非空 = 用户自定义全量。后端 loadConfig 已归一化，这里只收合法数组。
  const agentPresetPrompts = ref<AgentPresetPrompt[]>([])
  // 按板块的「预设提示词」：{ [viewId]: 该板块专属的一套 }。只存配过的板块。
  // 优先级见 utils/agentPresets 的 resolveAgentPresets（本板块 > 通用 > 板块内置 > 通用内置）。
  const agentPresetPromptsByView = ref<AgentPresetsByView>({})
  // g ai 智能体的默认提示词（全局配置，跨项目共享，'' = 不注入）。
  // 和 g ai 对话时每一轮都会拼进系统提示词（服务端 chatPrompts.js 现读现拼，
  // 不落进会话历史 —— 所以改完这里下一次发消息就生效，不用新开会话）。
  const agentDefaultPrompt = ref('')
  // 欢迎页快捷提示词来源（全局配置，只有 Web 端消费）：
  //   'default' = 上面的预设提示词（内置 / 自定义）
  //   'ai'      = 按最近对话 + 项目清单由模型现场生成（每条带对应文件空间）
  const agentPresetMode = ref<'default' | 'ai'>('default')
  // 思考 / 工具调用 / 正文是否合并展示（全局配置，只有 Web 端消费）。
  // 默认值必须与 src/config.js 的 defaultConfig 一致（true = 合并，历史行为）；
  // 关闭后历史回放与实时流都会产出 timeline，按发生顺序分段渲染。
  const aiMergeTurnTimeline = ref(true)
  // 后端解析后的请求预算（GET /api/config/getConfig 的派生字段 + 保存回执，见
  // routes/config.js）。超长输入预警读它 —— 解析公式只在后端一处（resolveRequestBudget），
  // 前端绝不重算，避免"界面按旧线报警、服务端按新线截断"的口径分叉。
  const aiRequestBudget = ref<{ maxTokens: number; maxChars: number; maxMessages: number; maxUserChars: number } | null>(null)
  // 工作台任务执行器**默认值**（全局配置）：claude | opencode | codex。
  // 只在「设置 → 通用设置 → 任务执行器」里改。执行入口旁的临时切换记在 ui.lastTaskExecutor，
  // 两者分开存 —— 前者是"配好的默认"，后者是"上次用的"，互相覆盖就没有各自的意义了。
  const taskExecutor = ref<TaskExecutorId>('claude')
  // 默认主 Agent 引擎（全局配置，跨项目共享）：新建智能体会话使用的引擎。
  // 'gai' 内置 | 外部 CLI id（claude/codex/opencode/...）；默认与 src/config.js 一致：gai。
  // 与「面板里上次选的引擎」(localStorage) 分开：那是本机覆盖，这里是全局默认。
  const agentEngine = ref<AgentEngineId>('gai')
  // GUI 启动端口策略（全局配置，下次启动 g ui 生效；默认值与 src/config.js 一致：
  // sequential + 4000-6000 含两端。默认顺序起端口 → 端口稳定，浏览器通知授权不会每次重弹）
  const startupPortMode = ref<'sequential' | 'random'>('sequential')
  const startupPortMin = ref(4000)
  const startupPortMax = ref(6000)
  // Worktree 隔离的全局总开关（全局配置，默认开，与 src/config.js 的 defaultConfig 一致）。
  // 关掉后**所有**任务直接在项目目录执行，任务上的三态隔离开关（WorkbenchView 的按钮）
  // 也随之隐藏 —— 看板卡片上的「隔离」徽标仍是事实展示（那轮真跑在了 worktree 里）。
  const worktreeIsolation = ref(true)
  // 任务/对话结束提示的三个通道（全局配置），三者**平级且互相独立**。
  // 默认值必须与 src/config.js 的 defaultConfig 一致，配置读取前的首屏也靠它们兜底。
  //
  // 页面提示（默认开）：结束时弹一条应用内提示条。
  // 浏览器通知（**默认开**，2026-12-09 起）：页面在后台/别的窗口时发系统通知。它要申请
  //   通知权限，但申请时机不是"一开 GUI 就弹"（那正是 2026-10-05 用户反馈的主诉），
  //   而是首次用户手势时申请一次（见 App.vue 的 armNotifyPermissionPrompt）；
  //   拒绝过的浏览器不再弹，设置页如实标注。
  // 提示音（默认开）：跑完 / 出错各响一声，主动停止不响（见 utils/taskSound）。
  const notifyPageOnTaskDone = ref(true)
  const notifyBrowserOnTaskDone = ref(true)
  const notifySoundOnTaskDone = ref(true)
  // 联网搜索（web_search / web_fetch 工具，全局配置）。默认值与 defaultConfig.webSearch 一致。
  const webSearch = ref<WebSearchSettings>({ ...DEFAULT_WEB_SEARCH, apiKeys: { ...DEFAULT_WEB_SEARCH.apiKeys } })

  // ============================================================
  // UI 状态（持久化到 ~/.zen-gitsync/config.json 的顶层 ui 字段）
  // ============================================================
  // 之前散落在 localStorage 里的视图模式/分割比例/控制台状态/布局比例
  // 因随机端口启动而失效，迁到文件持久化。
  type UiLayout = {
    leftRatio: number
    midRatio: number
    rightRatio: number
    topRatio: number
  }

  type UiCommandConsole = {
    expanded: boolean
    useTerminal: boolean
    showTerminalSessions: boolean
    splitPercent: number
  }

  // 文件空间的工作区快照：记住"文件树展开了哪些目录 + 开了哪些文件 + 当前看的是哪个"。
  // 只记路径不记内容 —— 恢复时按盘上最新内容重开，未保存的改动不跨会话保留
  // （那份内容只活在 Monaco model 里，落盘就等于替用户做了保存决定）。
  type UiEditorWorkspace = {
    /** 已展开目录的绝对路径。上限与后端 /api/browse_directory_tree 的 expand 上限对齐 */
    expandedDirs: string[]
    /** 已打开文件的绝对路径，数组顺序即标签顺序 */
    tabs: string[]
    /** 当前激活标签的绝对路径；不在 tabs 里时按 null 存（避免恢复到不存在的标签） */
    activeTab: string | null
  }

  // 单项目快照的上限：标签页开几十个已经远超正常使用，树展开到 200 个目录也够深了。
  // 超出的部分直接截断，避免一份脏配置把启动时的恢复请求撑爆。
  const MAX_WORKSPACE_TABS = 40
  const MAX_WORKSPACE_EXPANDED_DIRS = 200

  type UiSettings = {
    layout: UiLayout
    // 按项目隔离的布局比例镜像,key = 项目绝对路径(cwd),value = 该项目的 layout。
    // 未命中当前项目的项目用 layout 字段(全局默认)兜底,首次拖拽后写入对应条目。
    // layout 字段保留作为"未隔离前的全局默认" + "新项目首次进入的兜底值",
    // 不再被 layout watch 复写(避免一个项目拖完覆盖另一项目)。
    layoutsByProject: Record<string, UiLayout>
    // AI 差异说明按项目开关,key = 项目绝对路径；未配置的项目默认开启。
    aiDiffSummaryByProject: Record<string, boolean>
    fileListViewMode: 'list' | 'tree'
    fileDiffSplitPercent: number
    /** 差异 + 文件预览面板上下分割比例(顶部差异,百分比) */
    diffPreviewSplitPercent?: number
    commandConsole: UiCommandConsole
    editorAutoSave: boolean
    /** 文件空间的文件树是否定时静默刷新（捕获编辑器/外部工具产生的改动） */
    fileTreeAutoRefresh: boolean
    /** 文件空间左侧文件树栏的宽度（px）。**全局一份**，不按项目隔离 ——
     *  面板宽度是界面偏好，切项目时跳一下宽度只会让人以为没记住。 */
    editorSidebarWidth: number
    /** 思维导图目录列表（多根聚合，每个目录只列本级 *.mindmap.json） */
    mindmapDirs: string[]
    /** @deprecated 旧的单目录字段，仅作为迁移输入保留，不再写入 */
    mindmapDir: string
    /** 顶栏工具图标中隐藏的工具 id（未勾选的收进「更多」菜单） */
    headerToolsHidden: string[]
    /** 工作台任务执行器「上次用过/选过的那个」（claude | opencode | codex）。
     *  null = 还没选过，回落顶层 taskExecutor（设置里配的默认值）。
     *  2026-09-30 从 localStorage 迁来：GUI 每次启动都换一个随机端口，origin 一变
     *  localStorage 就是另一个桶，"记住上次"从来没生效过（详见 src/config.js 同名字段）。 */
    lastTaskExecutor: TaskExecutorId | null
    /** 外部 CLI 引擎各自选中的模型（key = 引擎 id，value = config.models 里的 model 字段）。
     *  模型中心网关可用时，外部引擎对话用它决定 ANTHROPIC_MODEL（见 executorGateway.js）。 */
    externalEngineModels: Record<string, string>
    /** g ai 派活时的执行器优先级（有序，第一个"已安装"的被选中）。空数组 = 不启用，
     *  派发沿用 lastTaskExecutor / 设置里的默认值。存 ui 段而不是顶层：
     *  顶层未知键会被 config.js 的 saveConfig 随 `...projectConfig` 吞进项目级配置。 */
    dispatchExecutorPriority: TaskExecutorId[]
    /** 每个执行器各自配置的模型：{ [executorId]: m.model }，空串 = 未配置 / 跟随模型中心默认。
     *  派发时服务端按「本任务显式指定 > 执行器配置 > 默认」取值（见 executorModel.js）。 */
    dispatchExecutorModels: Record<string, string>
    /** 允许 g ai 主动派活（不等用户说"派发"，遇到要实施的活自己派出去）。
     *  关闭时服务端注入的是**反向**约束 —— 工具一直在工具表里，少注入一段等于没约束。 */
    agentProactiveDispatch: boolean
    /** 目录/文件选择弹窗(local-file-picker)打开时是否默认开启「全局」搜索。
     *  存的是上次用过的选择，打开弹窗时回传给 defaultGlobalSearch 就是"记住上次"。 */
    pickerGlobalSearch: boolean
    /** Markdown 预览主题：flowdash-md-preview 的预设名(如 github / vuepress / phycat-forest)。
     *  全局唯一一份 —— 文件预览、差异预览、AI 差异说明共用同一套配色。 */
    markdownTheme: string
    colorTheme: ColorTheme
    /** 文件空间工作区快照，key = 项目绝对路径(cwd)：树展开态 + 打开的标签页 + 激活标签。
     *  和 layoutsByProject 同一个套路 —— 按项目隔离，切项目各记各的。 */
    editorWorkspaceByProject: Record<string, UiEditorWorkspace>
  }

  const defaultUiSettings: UiSettings = {
    layout: { leftRatio: 0.25, midRatio: 0.375, rightRatio: 0.375, topRatio: 0.5 },
    layoutsByProject: {},
    aiDiffSummaryByProject: {},
    fileListViewMode: 'list',
    fileDiffSplitPercent: 35,
    diffPreviewSplitPercent: 55,
    commandConsole: {
      expanded: true,
      useTerminal: true,
      showTerminalSessions: true,
      splitPercent: 25,
    },
    // 默认开启：文件空间是"随手改完就走"的场景，忘了 Ctrl+S 会丢改动；
    // 自动保存只写当前文件，且有未保存标记可见，代价远小于丢失编辑内容。
    // 只影响没显式存过该项的配置 —— 用户手动关过就在 config.json 里留着 false，不会被这条默认值翻回去。
    editorAutoSave: true,
    fileTreeAutoRefresh: true,
    editorSidebarWidth: EDITOR_SIDEBAR_DEFAULT_WIDTH,
    mindmapDirs: [],
    mindmapDir: '',
    headerToolsHidden: [],
    lastTaskExecutor: null,
    dispatchExecutorPriority: [],
    dispatchExecutorModels: {},
    externalEngineModels: {},
    // 默认开：用户装这个功能就是为了"别什么事都让主 agent 干"。
    // 想收回就一个开关 —— 关掉后服务端注入反向约束（只在明确要求时派）。
    agentProactiveDispatch: true,
    pickerGlobalSearch: false,
    markdownTheme: DEFAULT_MARKDOWN_THEME,
    colorTheme: DEFAULT_COLOR_THEME,
    editorWorkspaceByProject: {},
  }

  /** 模型中心网关是否可用：只看 url && apiKey（不看 enabled，与服务端 executorGateway 同口径）。
   *  前端不保留 apiKey，只留一个布尔值。 */
  const modelHubAvailable = ref(false)

  /** 外部 CLI 引擎各自选中的模型：只收字符串值，脏数据丢掉 */
  function normalizeExternalEngineModels(value: unknown): Record<string, string> {
    const out: Record<string, string> = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return out
    for (const [engine, model] of Object.entries(value as Record<string, unknown>)) {
      if (typeof engine !== 'string' || !engine.trim()) continue
      if (typeof model !== 'string' || !model.trim()) continue
      out[engine.trim()] = model.trim()
    }
    return out
  }

  /** 派发执行器各自的模型：只收字符串值（保留空串 = 未配置/跟随默认），非字符串丢弃 */
  function normalizeDispatchExecutorModels(value: unknown): Record<string, string> {
    const out: Record<string, string> = {}
    if (!value || typeof value !== 'object' || Array.isArray(value)) return out
    for (const [executorId, model] of Object.entries(value as Record<string, unknown>)) {
      if (typeof executorId !== 'string' || !executorId.trim()) continue
      if (typeof model !== 'string') continue
      out[executorId.trim()] = model.trim()
    }
    return out
  }

  /** 外部 CLI 引擎各自选中的模型（key = 引擎 id，value = config.models 里的 model 字段） */

  // 浅拷贝默认值（避免外部 mutate 到 defaultUiSettings）
  const ui = ref<UiSettings>(JSON.parse(JSON.stringify(defaultUiSettings)))
  // UI 配置是否已从文件加载（防止 loadConfig 期间回写造成脏数据）
  const isUiLoaded = ref(false)

  // 设置当前目录
  //
  // iconUrl 可选：顶栏目录选择器上那枚「当前项目图标」的地址（服务端 /api/current_directory
  // 一起给的，与左栏项目行、常用目录卡片同一枚图）。跟目录**同时**写，两者才不会错位
  // —— 有目录、图标却停在上一个项目是最难看的一种不一致。不传就是「没有图标」，
  // 顶栏退回文件夹字形。
  function setCurrentDirectory(dir: string, iconUrl = '') {
    currentDirectory.value = dir || ''
    currentIconUrl.value = iconUrl || ''
  }

  const aiDiffSummaryEnabled = computed(() => {
    const cwd = currentDirectory.value
    if (!cwd) return false
    return ui.value.aiDiffSummaryByProject[cwd] !== false
  })

  // 为当前项目挑选应使用的布局比例,写回 ui.layout(工作副本)。
  // 优先级:
  //   1. layoutsByProject[cwd] —— 已存项目布局
  //   2. ui.layout legacy 兜底 —— 老 config 文件遗留的全局 layout(未隔离前的共享值)
  //   3. defaultUiSettings.layout
  // 命中后更新 ui.value.layout; 调用方(App.vue loadLayoutRatios)对外只读 ui.value.layout 即可,
  // 不必感知 per-project 抽象。watch(ui.value.layout) 负责把这个工作副本写回 layoutsByProject[cwd]。
  function applyProjectLayoutToRef() {
    const cwd = currentDirectory.value
    if (cwd && ui.value.layoutsByProject?.[cwd]) {
      ui.value.layout = { ...ui.value.layoutsByProject[cwd] }
      return
    }
    // fallback: 保持 ui.value.layout 当前值(loadConfig 已合并 legacy ui.layout 或 default)。
    // 不主动再写,避免触发不必要的 layout watch。
  }

  const systemTheme = window.matchMedia?.('(prefers-color-scheme: dark)')
  const systemDark = ref(systemTheme?.matches ?? false)
  const resolvedTheme = computed(() => theme.value === 'auto'
    ? (systemDark.value ? 'dark' : 'light')
    : theme.value)

  function onSystemThemeChange(event: MediaQueryListEvent) {
    systemDark.value = event.matches
  }

  systemTheme?.addEventListener?.('change', onSystemThemeChange)
  onScopeDispose(() => systemTheme?.removeEventListener?.('change', onSystemThemeChange))

  function applyTheme(mode: 'light' | 'dark' | 'auto') {
    const dark = mode === 'dark' || (mode === 'auto' && systemDark.value)
    if (dark) document.documentElement.setAttribute('data-theme', 'dark')
    else document.documentElement.removeAttribute('data-theme')
  }

  watch(resolvedTheme, applyTheme, { immediate: true, flush: 'sync' })
  watch(() => ui.value.colorTheme, value => {
    document.documentElement.dataset.palette = value
  }, { immediate: true, flush: 'sync' })

  // 快速连选时只保存最近一次选择。外观即时预览，写入失败回到最近成功的值。
  type Appearance = { theme?: typeof theme.value; colorTheme?: ColorTheme }
  let pendingAppearance: Appearance = {}
  let savingAppearance = false

  async function changeAppearance(change: Appearance) {
    if (!isUiLoaded.value) return
    let savedTheme = theme.value
    let savedColor = ui.value.colorTheme
    if (change.theme) theme.value = change.theme
    if (change.colorTheme) ui.value.colorTheme = change.colorTheme
    Object.assign(pendingAppearance, change)
    if (savingAppearance) return

    savingAppearance = true
    try {
      while (pendingAppearance.theme || pendingAppearance.colorTheme) {
        const current = pendingAppearance
        pendingAppearance = {}
        if (await saveGeneralSettings(current, false)) {
          savedTheme = current.theme ?? savedTheme
          savedColor = current.colorTheme ?? savedColor
        } else {
          if (current.theme && !pendingAppearance.theme) theme.value = savedTheme
          if (current.colorTheme && !pendingAppearance.colorTheme) ui.value.colorTheme = savedColor
        }
      }
    } finally {
      savingAppearance = false
    }
  }

  function setThemeMode(mode: typeof theme.value) {
    return changeAppearance({ theme: mode })
  }

  function setColorTheme(color: ColorTheme) {
    return changeAppearance({ colorTheme: color })
  }

  // 添加 computed 属性返回完整配置
  const config = computed(() => {
    return {
      defaultCommitMessage: defaultCommitMessage.value,
      descriptionTemplates: descriptionTemplates.value,
      scopeTemplates: scopeTemplates.value,
      messageTemplates: messageTemplates.value,
      commandTemplates: commandTemplates.value,
      lockedFiles: lockedFiles.value,
      customCommands: customCommands.value,
      orchestrations: orchestrations.value,
      startupItems: startupItems.value,
      startupAutoRun: startupAutoRun.value,
      afterQuickPushAction: afterQuickPushAction.value,
      currentDirectory: currentDirectory.value
    }
  })

  const hasConfigLoadError = computed(() => {
    return Boolean(configLoadError.value && configLoadError.value.trim())
  })

  async function openSystemConfigFile() {
    try {
      const response = await fetch('/api/config/open-file', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      })
      const result = await response.json().catch(() => ({} as any))
      if (response.ok && result?.success) {
        ElMessage.success($t('@D50BB:已打开系统配置文件'))
        return true
      }
      ElMessage.error(`${$t('@D50BB:打开系统配置文件失败: ')}${result?.error || ''}`)
      return false
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:打开系统配置文件失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 加载配置（可强制刷新）
  // options.waitFor：调用方传一个前置 Promise（首屏的当前目录请求）。配置 fetch 与它并行发出，
  // 但状态写入（尤其是按项目套用布局 applyProjectLayoutToRef）要等它落地后再做 ——
  // 否则 currentDirectory 还是空串，按项目保存的布局会被漏掉。
  async function loadConfig(force = false, options: { waitFor?: Promise<unknown> } = {}) {
    // 如果已经加载过且未强制刷新，则不再重复加载
    if (!force && isLoaded.value && !isLoading.value) {
      console.log($t('@D50BB:使用缓存的配置信息'))
      return config.value
    }

    isLoading.value = true
    try {
      isLoading.value = true
      console.log($t('@D50BB:加载配置信息...'))
      const response = await fetch('/api/config/getConfig')
      const configData = await response.json().catch(() => ({} as any))

      if (!response.ok || (configData && configData.success === false)) {
        const errMsg = String(configData?.error || $t('@D50BB:加载配置失败'))
        const configPath = String(configData?.configPath || '')
        const hint = configPath ? `\n${$t('@D50BB:配置文件')}: ${configPath}` : ''
        ElMessage.error(`${$t('@D50BB:加载配置失败: ')}${errMsg}${hint}`)

        // 记录异常状态供Header提示
        configLoadError.value = errMsg
        configFilePath.value = configPath
        return null
      }

      // 读取成功，清空异常状态
      configLoadError.value = ''
      configFilePath.value = ''

      // 首屏并行场景：等当前目录先落地再写配置（applyProjectLayoutToRef 依赖 currentDirectory）
      if (options.waitFor) {
        try { await options.waitFor } catch { /* 目录请求自带兜底；失败也继续应用配置 */ }
      }
      
      // 更新状态
      defaultCommitMessage.value = configData.defaultCommitMessage || ''
      descriptionTemplates.value = configData.descriptionTemplates || []
      scopeTemplates.value = configData.scopeTemplates || []
      messageTemplates.value = configData.messageTemplates || []
      commandTemplates.value = configData.commandTemplates || []
      lockedFiles.value = configData.lockedFiles || []
      customCommands.value = configData.customCommands || []
      orchestrations.value = configData.orchestrations || []
      startupItems.value = (configData.startupItems || []).map((it: any) => ({
        id: String(it?.id ?? ''),
        type: (it?.type === 'workflow' ? 'workflow' : 'command') as 'command' | 'workflow',
        refId: String(it?.refId ?? it?.commandId ?? ''),
        createdAt: Number(it?.createdAt ?? Date.now()),
        enabled: typeof it?.enabled === 'boolean' ? it.enabled : true
      })).filter((it: any) => it.id && it.refId)
      startupAutoRun.value = configData.startupAutoRun || false
      afterQuickPushAction.value = {
        enabled: Boolean(configData?.afterQuickPushAction?.enabled),
        type: configData?.afterQuickPushAction?.type === 'workflow' ? 'workflow' : 'command',
        refId: String(configData?.afterQuickPushAction?.refId || '').trim()
      }
      
      // 加载提交设置
      if (configData.isStandardCommit !== undefined) isStandardCommit.value = Boolean(configData.isStandardCommit)
      if (configData.skipHooks !== undefined) skipHooks.value = Boolean(configData.skipHooks)
      if (configData.autoQuickPushOnEnter !== undefined) autoQuickPushOnEnter.value = Boolean(configData.autoQuickPushOnEnter)
      if (configData.autoSetDefaultMessage !== undefined) autoSetDefaultMessage.value = Boolean(configData.autoSetDefaultMessage)
      if (configData.autoClosePushModal !== undefined) autoClosePushModal.value = Boolean(configData.autoClosePushModal)
      if (configData.pullBeforePush !== undefined) pullBeforePush.value = Boolean(configData.pullBeforePush)

      // 加载模型配置
      if (Array.isArray(configData.models)) {
        models.value = configData.models
      }
      // 模型中心网关可用性（只看 url + apiKey，不看 enabled）
      const hub = configData.modelHub
      modelHubAvailable.value = Boolean(
        hub && typeof hub === 'object'
        && typeof hub.url === 'string' && hub.url.trim()
        && typeof hub.apiKey === 'string' && hub.apiKey.trim()
      )

      // 加载 AI 智能体运行时设置（后端 loadConfig 已规范化，这里只做防御性校验）
      if (Number.isFinite(Number(configData.aiMaxToolIterations)) && Number(configData.aiMaxToolIterations) > 0) {
        aiMaxToolIterations.value = Math.floor(Number(configData.aiMaxToolIterations))
      }
      // 请求上下文预算：原始值 + 后端解析后的三参数（getConfig 的派生字段）
      if (Number.isFinite(Number(configData.aiMaxRequestTokens)) && Number(configData.aiMaxRequestTokens) > 0) {
        aiMaxRequestTokens.value = Math.floor(Number(configData.aiMaxRequestTokens))
      }
      // 时间线合并开关：后端 loadConfig 已规范化，非布尔值不接收（保住首屏默认）
      if (typeof configData.aiMergeTurnTimeline === 'boolean') {
        aiMergeTurnTimeline.value = configData.aiMergeTurnTimeline
      }
      if (Number.isFinite(Number(configData?.aiRequestBudget?.maxUserChars)) && Number(configData.aiRequestBudget.maxUserChars) > 0) {
        aiRequestBudget.value = {
          maxTokens: Math.floor(Number(configData.aiRequestBudget.maxTokens) || 0),
          maxChars: Math.floor(Number(configData.aiRequestBudget.maxChars) || 0),
          maxMessages: Math.floor(Number(configData.aiRequestBudget.maxMessages) || 0),
          maxUserChars: Math.floor(Number(configData.aiRequestBudget.maxUserChars)),
        }
      }
      // 联网搜索配置：后端 loadConfig 已归一化（缺键会补默认），这里整体接收并做防御映射
      if (configData.webSearch && typeof configData.webSearch === 'object') {
        const ws = configData.webSearch as any
        const keys = (ws.apiKeys && typeof ws.apiKeys === 'object') ? ws.apiKeys : {}
        const baseUrls = (ws.baseUrls && typeof ws.baseUrls === 'object') ? ws.baseUrls : {}
        webSearch.value = {
          enabled: typeof ws.enabled === 'boolean' ? ws.enabled : true,
          provider: typeof ws.provider === 'string' ? ws.provider : 'firecrawl',
          apiKeys: {
            firecrawl: String(keys.firecrawl ?? ''),
            tavily: String(keys.tavily ?? ''),
            exa: String(keys.exa ?? ''),
            searxng: String(keys.searxng ?? ''),
          },
          baseUrls: {
            firecrawl: String(baseUrls.firecrawl ?? ''),
            tavily: String(baseUrls.tavily ?? ''),
            exa: String(baseUrls.exa ?? ''),
            searxng: String(baseUrls.searxng ?? ''),
          },
          proxy: typeof ws.proxy === 'string' ? ws.proxy : '',
        }
      }

      // 预设提示词（智能体视图欢迎页快捷卡片）：后端归一化保证每项 {id, label, prompt}
      // 都是非空字符串；这里仍做一遍防御性映射（与 startupItems 同一习惯）。
      // 空数组保持空数组 —— 语义是"用内置默认"，由 resolveAgentPresets 决定展示什么。
      if (Array.isArray(configData.agentPresetPrompts)) {
        agentPresetPrompts.value = (configData.agentPresetPrompts as any[])
          .filter(x => x && typeof x.label === 'string' && typeof x.prompt === 'string')
          .map(x => ({ id: String(x.id ?? ''), label: x.label, prompt: x.prompt }))
      }
      // 按板块的预设：后端已按白名单归一化（只留非空板块），这里同样做一遍防御性映射
      if (configData.agentPresetPromptsByView && typeof configData.agentPresetPromptsByView === 'object'
        && !Array.isArray(configData.agentPresetPromptsByView)) {
        const byView: AgentPresetsByView = {}
        for (const [view, list] of Object.entries(configData.agentPresetPromptsByView as Record<string, any>)) {
          if (!(AGENT_PRESET_VIEW_IDS as readonly string[]).includes(view)) continue
          if (!Array.isArray(list)) continue
          const cleaned = list
            .filter(x => x && typeof x.label === 'string' && typeof x.prompt === 'string')
            .map(x => ({ id: String(x.id ?? ''), label: x.label, prompt: x.prompt }))
          if (cleaned.length > 0) byView[view] = cleaned
        }
        agentPresetPromptsByView.value = byView
      }
      // 加载工作台任务执行器默认值（后端已规范化为 claude | opencode | codex）
      if (isTaskExecutorId(configData.taskExecutor)) {
        taskExecutor.value = configData.taskExecutor
      }
      // 加载默认主 Agent 引擎（后端已规范化为 gai | 外部 CLI；老配置缺字段 → 保持默认 gai）
      if (isAgentEngineId(configData.agentEngine)) {
        agentEngine.value = configData.agentEngine as AgentEngineId
      }
      // 加载启动端口策略（后端已规范化；老配置缺字段 → 保留默认 sequential 4000-6000）
      if (configData.startupPortMode === 'sequential' || configData.startupPortMode === 'random') {
        startupPortMode.value = configData.startupPortMode
      }
      {
        const portMin = Number(configData.startupPortMin)
        const portMax = Number(configData.startupPortMax)
        if (Number.isInteger(portMin) && Number.isInteger(portMax)
          && portMin >= 1024 && portMax <= 65535 && portMin <= portMax) {
          startupPortMin.value = portMin
          startupPortMax.value = portMax
        } else {
          startupPortMin.value = 4000
          startupPortMax.value = 6000
        }
      }
      // g ai 默认提示词：后端保证是字符串（'' = 没设），这里只防字段缺失
      if (typeof configData.agentDefaultPrompt === 'string') {
        agentDefaultPrompt.value = configData.agentDefaultPrompt
      }
      agentPresetMode.value = configData.agentPresetMode === 'ai' ? 'ai' : 'default'
      // 任务/对话结束提示的三个通道开关（老配置里没有这些字段 → 保持上面的默认值，
      // 旧总开关 notifyOnTaskDone 的迁移在后端 resolveNotifySwitches 里做完了）
      if (typeof configData.notifyPageOnTaskDone === 'boolean') {
        notifyPageOnTaskDone.value = configData.notifyPageOnTaskDone
      }
      if (typeof configData.notifyBrowserOnTaskDone === 'boolean') {
        notifyBrowserOnTaskDone.value = configData.notifyBrowserOnTaskDone
      }
      if (typeof configData.notifySoundOnTaskDone === 'boolean') {
        notifySoundOnTaskDone.value = configData.notifySoundOnTaskDone
      }
      // Worktree 隔离全局总开关（老配置里没有这个字段 → 保持上面的默认值 true）
      if (typeof configData.worktreeIsolation === 'boolean') {
        worktreeIsolation.value = configData.worktreeIsolation
      }

      // 加载通用设置
      if (configData.theme && ['light', 'dark', 'auto'].includes(configData.theme)) {
        theme.value = configData.theme
      }
      if (configData.locale && ['zh-CN', 'en-US'].includes(configData.locale)) {
        locale.value = configData.locale
        // 同步更新 localeStore 和 i18n
        setLocale(configData.locale)
        const localeStore = useLocaleStore()
        localeStore.currentLocale = configData.locale
      }
      
      // 若后端返回当前目录，更新
      if (configData.currentDirectory) {
        currentDirectory.value = configData.currentDirectory
      }

      // ============================================================
      // 加载 UI 状态
      // ============================================================
      // 一次性迁移：若文件 ui 字段从未写入过，从 localStorage 旧键搬过来
      // 搬完即清空 localStorage 旧键，避免下次再触发
      if (configData.ui == null) {
        const ls = (k: string) => {
          try { return localStorage.getItem(k) } catch { return null }
        }
        const legacy: Partial<UiSettings> = {}

        // 布局比例
        const lLeft = ls('zen-gitsync-layout-left-ratio')
        const lMid = ls('zen-gitsync-layout-mid-ratio')
        const lRight = ls('zen-gitsync-layout-right-ratio')
        const lTop = ls('zen-gitsync-layout-top-ratio')
        if (lLeft || lMid || lRight || lTop) {
          const num = (s: string | null, fallback: number) => {
            const v = s == null ? NaN : parseFloat(s)
            return Number.isFinite(v) ? v : fallback
          }
          legacy.layout = {
            leftRatio: num(lLeft, defaultUiSettings.layout.leftRatio),
            midRatio: num(lMid, defaultUiSettings.layout.midRatio),
            rightRatio: num(lRight, defaultUiSettings.layout.rightRatio),
            topRatio: num(lTop, defaultUiSettings.layout.topRatio),
          }
        }

        // 文件列表视图模式
        const lView = ls('zen-gitsync-file-list-view-mode')
        if (lView === 'list' || lView === 'tree') {
          legacy.fileListViewMode = lView
        }

        // 文件差异分割比例（兼容 fileDiff.splitPercent 旧键）
        const lDiff = ls('zen-gitsync-filediff-ratio') ?? ls('fileDiff.splitPercent')
        if (lDiff != null) {
          const v = parseFloat(lDiff)
          if (Number.isFinite(v)) legacy.fileDiffSplitPercent = Math.min(85, Math.max(15, v))
        }

        // 命令控制台 4 个字段
        const lUse = ls('useTerminal')
        const lExp = ls('isConsoleExpanded')
        const lShow = ls('showTerminalSessions')
        const lSplit = ls('zen-gitsync-commandconsole-ratio')
        if (lUse !== null || lExp !== null || lShow !== null || lSplit != null) {
          const split = lSplit != null ? parseFloat(lSplit) : NaN
          legacy.commandConsole = {
            useTerminal: lUse !== 'false',
            expanded: lExp !== 'false',
            showTerminalSessions: lShow == null ? true : lShow === 'true',
            splitPercent: Number.isFinite(split) ? Math.min(85, Math.max(15, split)) : defaultUiSettings.commandConsole.splitPercent,
          }
        }

        // 编辑器自动保存
        const lAuto = ls('zen-gitsync-editor-auto-save')
        if (lAuto != null) {
          legacy.editorAutoSave = lAuto === 'true'
        }

        // 合并到 ref（先于保存，保证内存里就是迁移后的值）
        if (Object.keys(legacy).length > 0) {
          ui.value = { ...ui.value, ...legacy } as UiSettings
        }

        // 立即落盘（不等防抖）
        if (Object.keys(legacy).length > 0) {
          saveUiSettings(legacy, { immediate: true }).catch((e) => {
            console.error('迁移 UI 设置到文件失败:', e)
          })
        }

        // 清空所有旧 localStorage 键（一次性清理）
        try {
          ;[
            'zen-gitsync-theme', 'zen-gitsync-locale', 'zen-gitsync-editor-auto-save',
            'zen-gitsync-file-list-view-mode', 'zen-gitsync-filediff-ratio', 'fileDiff.splitPercent',
            'isConsoleExpanded', 'useTerminal', 'showTerminalSessions',
            'zen-gitsync-commandconsole-ratio',
            'zen-gitsync-layout-left-ratio', 'zen-gitsync-layout-mid-ratio',
            'zen-gitsync-layout-right-ratio', 'zen-gitsync-layout-top-ratio',
            'locale',
          ].forEach((k) => localStorage.removeItem(k))
        } catch (e) {
          // localStorage 不可用时静默忽略
        }
      } else {
        // 已有 ui 字段：从响应合并到 ref（缺字段走默认值补齐）
        // layoutsByProject: 按项目隔离的布局镜像。sanitize 成合法 map<string, UiLayout>。
        const rawLayoutsByProject = (configData.ui.layoutsByProject && typeof configData.ui.layoutsByProject === 'object' && !Array.isArray(configData.ui.layoutsByProject))
          ? configData.ui.layoutsByProject
          : {}
        const sanitizedLayoutsByProject: Record<string, UiLayout> = {}
        for (const [projPath, projLayout] of Object.entries(rawLayoutsByProject)) {
          if (projLayout && typeof projLayout === 'object' && !Array.isArray(projLayout)) {
            const p = projLayout as Partial<UiLayout>
            sanitizedLayoutsByProject[projPath] = {
              leftRatio: Number.isFinite(Number(p.leftRatio)) ? Number(p.leftRatio) : defaultUiSettings.layout.leftRatio,
              midRatio: Number.isFinite(Number(p.midRatio)) ? Number(p.midRatio) : defaultUiSettings.layout.midRatio,
              rightRatio: Number.isFinite(Number(p.rightRatio)) ? Number(p.rightRatio) : defaultUiSettings.layout.rightRatio,
              topRatio: Number.isFinite(Number(p.topRatio)) ? Number(p.topRatio) : defaultUiSettings.layout.topRatio,
            }
          }
        }

        const rawAiDiffSummaryByProject = (configData.ui.aiDiffSummaryByProject && typeof configData.ui.aiDiffSummaryByProject === 'object' && !Array.isArray(configData.ui.aiDiffSummaryByProject))
          ? configData.ui.aiDiffSummaryByProject
          : {}
        const aiDiffSummaryByProject: Record<string, boolean> = {}
        for (const [projPath, enabled] of Object.entries(rawAiDiffSummaryByProject)) {
          if (typeof enabled === 'boolean') aiDiffSummaryByProject[projPath] = enabled
        }

        // 文件空间工作区快照：逐项目 sanitize。任何非法字段都退化成"没记住"，
        // 恢复逻辑那边就不用再防一遍脏数据。
        const rawWorkspaceByProject = (configData.ui.editorWorkspaceByProject && typeof configData.ui.editorWorkspaceByProject === 'object' && !Array.isArray(configData.ui.editorWorkspaceByProject))
          ? configData.ui.editorWorkspaceByProject
          : {}
        const editorWorkspaceByProject: Record<string, UiEditorWorkspace> = {}
        const strList = (v: unknown): string[] =>
          Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x.length > 0) : []
        for (const [projPath, rawWs] of Object.entries(rawWorkspaceByProject)) {
          if (!rawWs || typeof rawWs !== 'object' || Array.isArray(rawWs)) continue
          const ws = rawWs as Partial<UiEditorWorkspace>
          const wsTabs = strList(ws.tabs).slice(0, MAX_WORKSPACE_TABS)
          editorWorkspaceByProject[projPath] = {
            expandedDirs: strList(ws.expandedDirs).slice(0, MAX_WORKSPACE_EXPANDED_DIRS),
            tabs: wsTabs,
            // 激活标签必须真在 tabs 里：手改过配置 / 标签被截断时，宁可回落到"第一个标签"
            activeTab: typeof ws.activeTab === 'string' && wsTabs.includes(ws.activeTab) ? ws.activeTab : null,
          }
        }

        // 思维导图目录列表: 多根聚合(每个目录只列本级 *.mindmap.json)。
        // 归一化只做 trim + 去空 + 小写比较去重(Windows 不区分大小写,展示保留原串),
        // 尾部分隔符/绝对路径的规范化由 mindmapStore.addDirs 负责。
        // 旧的单目录字段 mindmapDir 仅作迁移输入: mindmapDirs 为空时迁移为单元素数组。
        const legacyMindmapDir = typeof configData.ui.mindmapDir === 'string' ? configData.ui.mindmapDir.trim() : ''
        const mindmapDirs: string[] = []
        const seenMindmapDirs = new Set<string>()
        const rawMindmapDirs = Array.isArray(configData.ui.mindmapDirs) ? configData.ui.mindmapDirs : []
        for (const entry of rawMindmapDirs) {
          if (typeof entry !== 'string') continue
          const dir = entry.trim()
          if (!dir) continue
          const key = dir.toLowerCase()
          if (seenMindmapDirs.has(key)) continue
          seenMindmapDirs.add(key)
          mindmapDirs.push(dir)
        }
        if (mindmapDirs.length === 0 && legacyMindmapDir) {
          mindmapDirs.push(legacyMindmapDir)
        }

        // layout 字段: 全局默认兜底值(legacy 也指它)。保留 configData.ui.layout 原值,
        // 不再被按项目覆盖写,所以 ref 里的 layout 仅作为"新项目进入时的初值"。
        const globalLayout: UiLayout = { ...defaultUiSettings.layout, ...(configData.ui.layout || {}) }

        ui.value = {
          layout: globalLayout,
          colorTheme: normalizeColorTheme(configData.ui.colorTheme),
          layoutsByProject: sanitizedLayoutsByProject,
          aiDiffSummaryByProject,
          fileListViewMode: configData.ui.fileListViewMode === 'tree' ? 'tree' : 'list',
          fileDiffSplitPercent: Number.isFinite(Number(configData.ui.fileDiffSplitPercent))
            ? Math.min(85, Math.max(15, Number(configData.ui.fileDiffSplitPercent)))
            : defaultUiSettings.fileDiffSplitPercent,
          diffPreviewSplitPercent: Number.isFinite(Number(configData.ui.diffPreviewSplitPercent))
            ? Math.min(85, Math.max(25, Number(configData.ui.diffPreviewSplitPercent)))
            : defaultUiSettings.diffPreviewSplitPercent,
          commandConsole: {
            expanded: typeof configData.ui.commandConsole?.expanded === 'boolean' ? configData.ui.commandConsole.expanded : defaultUiSettings.commandConsole.expanded,
            useTerminal: typeof configData.ui.commandConsole?.useTerminal === 'boolean' ? configData.ui.commandConsole.useTerminal : defaultUiSettings.commandConsole.useTerminal,
            showTerminalSessions: typeof configData.ui.commandConsole?.showTerminalSessions === 'boolean' ? configData.ui.commandConsole.showTerminalSessions : defaultUiSettings.commandConsole.showTerminalSessions,
            splitPercent: Number.isFinite(Number(configData.ui.commandConsole?.splitPercent))
              ? Math.min(85, Math.max(15, Number(configData.ui.commandConsole.splitPercent)))
              : defaultUiSettings.commandConsole.splitPercent,
          },
          editorAutoSave: typeof configData.ui.editorAutoSave === 'boolean' ? configData.ui.editorAutoSave : defaultUiSettings.editorAutoSave,
          fileTreeAutoRefresh: typeof configData.ui.fileTreeAutoRefresh === 'boolean'
            ? configData.ui.fileTreeAutoRefresh
            : defaultUiSettings.fileTreeAutoRefresh,
          // 左栏宽度：非数字/越界都夹回合法区间。旧配置里没这一项时落回默认宽度，
          // 正好等于升级前写死的 220。
          editorSidebarWidth: Number.isFinite(Number(configData.ui.editorSidebarWidth))
            ? Math.min(EDITOR_SIDEBAR_MAX_WIDTH, Math.max(EDITOR_SIDEBAR_MIN_WIDTH, Number(configData.ui.editorSidebarWidth)))
            : defaultUiSettings.editorSidebarWidth,
          mindmapDirs,
          mindmapDir: legacyMindmapDir,
          headerToolsHidden: Array.isArray(configData.ui.headerToolsHidden)
            ? configData.ui.headerToolsHidden.filter((id: unknown): id is string => typeof id === 'string')
            : [],
          // 白名单校验：手改配置 / 旧包遗留的脏值都当"没选过"，回落到设置里的默认值
          lastTaskExecutor: isTaskExecutorId(configData.ui.lastTaskExecutor)
            ? configData.ui.lastTaskExecutor
            : defaultUiSettings.lastTaskExecutor,
          // 派发优先级：白名单 + 去重 + 保序（顺序就是用户的成本意图，排序会把它弄丢）
          dispatchExecutorPriority: normalizeExecutorPriority(configData.ui.dispatchExecutorPriority),
          dispatchExecutorModels: normalizeDispatchExecutorModels(configData.ui.dispatchExecutorModels),
          externalEngineModels: normalizeExternalEngineModels(configData.ui.externalEngineModels),
          // 只认布尔：手改配置写个字符串不该把"主动派活"变成真值
          agentProactiveDispatch: typeof configData.ui.agentProactiveDispatch === 'boolean'
            ? configData.ui.agentProactiveDispatch
            : defaultUiSettings.agentProactiveDispatch,
          pickerGlobalSearch: typeof configData.ui.pickerGlobalSearch === 'boolean'
            ? configData.ui.pickerGlobalSearch
            : defaultUiSettings.pickerGlobalSearch,
          // Markdown 预览主题：白名单校验，未知名字(手改配置/旧包主题被移除)回退默认
          markdownTheme: typeof configData.ui.markdownTheme === 'string' && MARKDOWN_THEMES.includes(configData.ui.markdownTheme)
            ? configData.ui.markdownTheme
            : defaultUiSettings.markdownTheme,
          editorWorkspaceByProject,
        }
      }

      // ============================================================
      // 按项目隔离布局比例
      // ============================================================
      // 优先级:layoutsByProject[currentDirectory] > legacy layoutsByProject 兜底 >
      // global ui.layout(legacy 全局值,迁移为当前项目条目) > 默认值。
      // 命中后直接把项目布局写进 ui.layout(ref),App.vue loadLayoutRatios 会读这同一个 ref。
      // 老用户首次升级:原 ui.layout 全局值会被迁移为当前项目的条目,不破坏既有体验。
      applyProjectLayoutToRef()

      // Markdown 预览主题：读盘后立刻把选中的那套 CSS 注入 document.head，
      // 之后所有 .md-preview 容器共用它（组件自身不再带排版样式）。
      applyMarkdownTheme(ui.value.markdownTheme)

      // 标记 UI 配置已加载（启动防抖写入的 watch）
      isUiLoaded.value = true

      // 标记为已加载
      isLoaded.value = true
      
      console.log($t('@D50BB:配置信息加载完成'))
      return config.value
    } catch (error) {
      console.error('加载配置失败:', error)
      ElMessage.error(`${$t('@D50BB:加载配置失败: ')}${(error as Error).message}`)

      // 记录异常状态供Header提示
      configLoadError.value = (error as Error).message
      return null
    } finally {
      isLoading.value = false
    }
  }

  // 保存提交设置到文件配置
  async function saveCommitSettings() {
    try {
      await fetch('/api/config/save-commit-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          isStandardCommit: isStandardCommit.value,
          skipHooks: skipHooks.value,
          autoQuickPushOnEnter: autoQuickPushOnEnter.value,
          autoSetDefaultMessage: autoSetDefaultMessage.value,
          autoClosePushModal: autoClosePushModal.value,
          pullBeforePush: pullBeforePush.value
        })
      })
    } catch (error) {
      console.error('保存提交设置失败:', error)
    }
  }

  // 监听提交设置变化，自动保存到文件配置
  watch([isStandardCommit, skipHooks, autoQuickPushOnEnter, autoSetDefaultMessage, autoClosePushModal, pullBeforePush], () => {
    if (isLoaded.value) saveCommitSettings()
  })

  // ============================================================
  // UI 状态自动持久化（防抖 + 浅合并 partial body）
  // ============================================================
  // 多个 ui 子字段可能同时变化（拖拽布局时尤其），合并到一次请求避免抖动
  let _uiSaveTimer: ReturnType<typeof setTimeout> | null = null
  let _uiSavePending: Record<string, any> = {}
  const UI_SAVE_DEBOUNCE_MS = 300

  async function flushUiSaveNow() {
    if (_uiSaveTimer) {
      clearTimeout(_uiSaveTimer)
      _uiSaveTimer = null
    }
    if (Object.keys(_uiSavePending).length === 0) return
    const partial = _uiSavePending
    _uiSavePending = {}
    try {
      await fetch('/api/config/save-ui-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(partial)
      })
    } catch (e) {
      console.error('保存 UI 设置失败:', e)
    }
  }

  /**
   * 持久化 UI 状态的一部分到文件
   * @param partial 顶层 ui 字段的浅合并片段，例如 { fileListViewMode: 'tree' } 或 { commandConsole: {...} }
   * @param options.immediate 立即发送请求（用于一次性操作如 resetUiLayout、迁移），跳过防抖
   */
  async function saveUiSettings(partial: Record<string, any>, options: { immediate?: boolean } = {}) {
    if (!isUiLoaded.value) return // 未加载完前不要回写
    if (options.immediate) {
      // 合并 pending（防止与正在排队的防抖请求冲突）
      Object.assign(_uiSavePending, partial)
      await flushUiSaveNow()
      return
    }
    Object.assign(_uiSavePending, partial)
    if (_uiSaveTimer) clearTimeout(_uiSaveTimer)
    _uiSaveTimer = setTimeout(() => { flushUiSaveNow() }, UI_SAVE_DEBOUNCE_MS)
  }

  /**
   * 记下「工作台下一次默认选中哪个执行器」，立刻落文件。
   *
   * 为什么必须落文件而不是 localStorage：GUI 每次启动都换一个随机端口
   * （utils/startServerOnAvailablePort.js —— 端口被占就往后找一个），
   * 而浏览器按 origin（协议 + 主机 + **端口**）隔离 localStorage，
   * 于是每开一次应用就是一个新桶，"记住上次"永远记不住。
   * 本 ui 段其它字段（视图模式 / 分割比例 / 控制台展开态）早就为此迁了过来。
   *
   * 与顶层 taskExecutor 分开：后者是"设置里配的默认值"，这里记的是"上次用的"，
   * 互相覆盖就没有各自的意义了。取值链见 resolvedTaskExecutor。
   *
   * immediate：这是**一次性**的用户动作（不是拖拽那种每帧都变），走防抖的话
   * 选完立刻关窗口就丢了 —— 而"记住上次"正是这个功能的全部意义。
   */
  async function setLastTaskExecutor(id: TaskExecutorId) {
    if (!isTaskExecutorId(id)) return
    if (ui.value.lastTaskExecutor === id) return
    ui.value.lastTaskExecutor = id
    await saveUiSettings({ lastTaskExecutor: id }, { immediate: true })
  }

  /**
   * 保存「派发设置」：执行器优先级 + 主动派活开关。
   *
   * 只走 save-ui-settings（按 key 浅合并），**不要**经过 saveConfig ——
   * 后者是 `raw.ui = ui` 整段覆盖，别处一份旧的 ui 快照顺手保存就会把这里刚存的
   * 优先级盖回去（那种失效不报错，只是设置某天自己变回去了）。
   *
   * 一次用户动作（点保存 / 拨开关），不是每帧都变，所以 immediate。
   */
  async function saveDispatchSettings(patch: {
    dispatchExecutorPriority?: TaskExecutorId[]
    dispatchExecutorModels?: Record<string, string>
    agentProactiveDispatch?: boolean
  }) {
    const payload: Record<string, unknown> = {}
    if (patch.dispatchExecutorPriority !== undefined) {
      const list = normalizeExecutorPriority(patch.dispatchExecutorPriority)
      payload.dispatchExecutorPriority = list
      ui.value.dispatchExecutorPriority = list
    }
    if (patch.dispatchExecutorModels !== undefined) {
      const map = normalizeDispatchExecutorModels(patch.dispatchExecutorModels)
      payload.dispatchExecutorModels = map
      ui.value.dispatchExecutorModels = map
    }
    if (typeof patch.agentProactiveDispatch === 'boolean') {
      payload.agentProactiveDispatch = patch.agentProactiveDispatch
      ui.value.agentProactiveDispatch = patch.agentProactiveDispatch
    }
    if (Object.keys(payload).length === 0) return
    await saveUiSettings(payload, { immediate: true })
  }

  /**
   * 记下某个外部 CLI 引擎选中的模型（写 config.json 的 ui.externalEngineModels）。
   * 一次性用户动作，immediate 落盘；只走 save-ui-settings 按 key 浅合并。
   */
  async function setExternalEngineModel(engine: string, model: string) {
    const id = String(engine || '').trim()
    const value = String(model || '').trim()
    if (!id || !value) return
    const next = { ...(ui.value.externalEngineModels || {}), [id]: value }
    if (ui.value.externalEngineModels?.[id] === value) return
    ui.value.externalEngineModels = next
    await saveUiSettings({ externalEngineModels: next }, { immediate: true })
  }

  /**
   * 执行入口该用哪个执行器：上次用过 > 设置里配的默认值。
   * （再往下的兜底交给 taskExecutor —— 它加载时已白名单校验过，非法的回落 'claude'）
   */
  const resolvedTaskExecutor = computed<TaskExecutorId>(() =>
    isTaskExecutorId(ui.value.lastTaskExecutor) ? ui.value.lastTaskExecutor : taskExecutor.value
  )

  /**
   * 重置布局比例到默认（应用到 DOM + 立即落盘）。
   * 含义:把当前项目的布局条目显式写成默认值,使得:
   *  - 立刻在 DOM 上看到默认比例
   *  - 重新加载此项目时仍读到默认比例(reset 在跨会话生效)
   *  - 其它已存项目条目不受影响
   */
  async function resetUiLayout() {
    ui.value.layout = { ...defaultUiSettings.layout }
    const cwd = currentDirectory.value
    if (cwd) {
      ui.value.layoutsByProject = { ...ui.value.layoutsByProject, [cwd]: { ...ui.value.layout } }
    }
    await saveUiSettings({ layoutsByProject: ui.value.layoutsByProject }, { immediate: true })
    return ui.value.layout
  }

  async function setAiDiffSummaryEnabled(enabled: boolean) {
    const cwd = currentDirectory.value
    if (!cwd) return
    ui.value.aiDiffSummaryByProject = {
      ...ui.value.aiDiffSummaryByProject,
      [cwd]: enabled,
    }
    await saveUiSettings(
      { aiDiffSummaryByProject: { [cwd]: enabled } },
      { immediate: true },
    )
  }

  /**
   * 记住文件空间左侧文件树栏的宽度。
   * 拖拽结束时调一次即可（不是每帧都写）—— 拖拽过程中宽度只活在 EditorView 的本地 ref 里，
   * 落盘的是松手那一刻的终值。
   */
  async function setEditorSidebarWidth(width: number) {
    if (!Number.isFinite(width)) return
    const clamped = Math.min(EDITOR_SIDEBAR_MAX_WIDTH, Math.max(EDITOR_SIDEBAR_MIN_WIDTH, width))
    ui.value.editorSidebarWidth = clamped
    await saveUiSettings({ editorSidebarWidth: clamped })
  }

  /**
   * 记住当前项目的文件空间工作区（文件树展开态 + 打开的标签页 + 激活标签）。
   * 只覆盖当前项目那一条，其它项目条目由服务端深合并保留（同 layoutsByProject）。
   * 由 EditorView 在标签/展开态变化时调用，走防抖落盘 + beforeunload 兜底 flush。
   */
  function saveEditorWorkspace(snapshot: UiEditorWorkspace) {
    const cwd = currentDirectory.value
    if (!cwd) return
    const tabs = snapshot.tabs.slice(0, MAX_WORKSPACE_TABS)
    ui.value.editorWorkspaceByProject = {
      ...ui.value.editorWorkspaceByProject,
      [cwd]: {
        expandedDirs: snapshot.expandedDirs.slice(0, MAX_WORKSPACE_EXPANDED_DIRS),
        tabs,
        // 激活标签必须在快照内：闭到最后一个标签时 activeTab 可能已经指向已关闭的文件
        activeTab: snapshot.activeTab && tabs.includes(snapshot.activeTab) ? snapshot.activeTab : null,
      },
    }
    saveUiSettings({ editorWorkspaceByProject: ui.value.editorWorkspaceByProject })
  }

  /** 取某个项目（默认当前项目）记住的工作区快照；没记过返回 null */
  function getEditorWorkspace(projectPath?: string): UiEditorWorkspace | null {
    const key = projectPath ?? currentDirectory.value
    if (!key) return null
    return ui.value.editorWorkspaceByProject[key] ?? null
  }

  // 监听 ui 子字段变化，自动落盘
  watch(() => ui.value.fileListViewMode, (v) => { if (isUiLoaded.value) saveUiSettings({ fileListViewMode: v }) })
  watch(() => ui.value.fileDiffSplitPercent, (v) => { if (isUiLoaded.value) saveUiSettings({ fileDiffSplitPercent: v }) })
  watch(() => ui.value.diffPreviewSplitPercent, (v) => { if (isUiLoaded.value && v != null) saveUiSettings({ diffPreviewSplitPercent: v }) })
  watch(() => ui.value.editorAutoSave, (v) => { if (isUiLoaded.value) saveUiSettings({ editorAutoSave: v }) })
  watch(() => ui.value.fileTreeAutoRefresh, (v) => { if (isUiLoaded.value) saveUiSettings({ fileTreeAutoRefresh: v }) })
  watch(() => ui.value.headerToolsHidden, (v) => { if (isUiLoaded.value && Array.isArray(v)) saveUiSettings({ headerToolsHidden: v }) })
  // 思维导图目录列表(多根聚合)：增删目录后自动落盘
  watch(() => ui.value.mindmapDirs, (v) => { if (isUiLoaded.value && Array.isArray(v)) saveUiSettings({ mindmapDirs: v }) })
  // 选择弹窗的「全局」搜索开关：用户在弹窗里拨一下就落盘，下次打开弹窗按这个值开局。
  watch(() => ui.value.pickerGlobalSearch, (v) => { if (isUiLoaded.value) saveUiSettings({ pickerGlobalSearch: v }) })

  // ---------------- Markdown 预览主题（全局唯一） ----------------
  /** 当前 markdown 主题名，设置面板用它做双向绑定 */
  const markdownTheme = computed(() => ui.value.markdownTheme)

  /**
   * 切换 Markdown 预览主题：写 ref（样式 watch 会同步注入）+ 立即落盘。
   * 未知名字回退默认主题，避免配置被手改成乱码后预览彻底失去配色。
   */
  async function setMarkdownTheme(themeValue: string) {
    const name = MARKDOWN_THEMES.includes(themeValue) ? themeValue : defaultUiSettings.markdownTheme
    ui.value.markdownTheme = name
    applyMarkdownTheme(name)
    await saveUiSettings({ markdownTheme: name }, { immediate: true })
    return name
  }

  // 主题变化即生效：同步把 CSS 注入 document，并防抖落盘（外部直接写 ui.markdownTheme 也覆盖到）
  watch(() => ui.value.markdownTheme, (v) => {
    if (!isUiLoaded.value || typeof v !== 'string' || !v) return
    applyMarkdownTheme(v)
    saveUiSettings({ markdownTheme: v })
  })
  // layout 是当前项目的工作副本。变化时把当前项目的 layoutsByProject 条目更新为该值,
  // 同时持久化整张 layoutsByProject map(服务端对这个 key 做深合并,保留其它项目)。
  // 不再写全局 ui.layout(否则一个项目拖完会被另一个项目读到),保持 layout 字段为静态默认。
  // 切项目时由 DirectorySelector 在 loadConfig(true) 后派发 ui-layout-reset 事件给 App.vue 重应用 DOM,
  // 这里不做 currentDirectory 的 watch(applyProjectLayoutToRef 已在 loadConfig 内把工作副本拼好)。
  watch(() => ui.value.layout, (v) => {
    if (!isUiLoaded.value) return
    const cwd = currentDirectory.value
    if (!cwd) return
    ui.value.layoutsByProject = { ...ui.value.layoutsByProject, [cwd]: v }
    saveUiSettings({ layoutsByProject: ui.value.layoutsByProject })
  }, { deep: true })
  watch(() => ui.value.commandConsole, (v) => { if (isUiLoaded.value) saveUiSettings({ commandConsole: v }) }, { deep: true })

  // 页面卸载时强制 flush 待发送的请求，避免拖拽松手后立刻关闭导致丢数据
  if (typeof window !== 'undefined') {
    window.addEventListener('beforeunload', () => { flushUiSaveNow() })
  }

  // 保存默认提交信息
  async function saveDefaultMessage(message: string) {
    try {
      const response = await fetch('/api/config/saveDefaultMessage', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ defaultCommitMessage: message })
      })
      
      const result = await response.json()
      if (result.success) {
        defaultCommitMessage.value = message
        ElMessage.success($t('@D50BB:默认提交信息已保存'))
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:保存失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:保存失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function saveAfterQuickPushAction(action: { enabled: boolean; type: 'command' | 'workflow'; refId: string }) {
    try {
      const response = await fetch('/api/config/save-after-quick-push-action', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          afterQuickPushAction: {
            enabled: Boolean(action?.enabled),
            type: action?.type === 'workflow' ? 'workflow' : 'command',
            refId: String(action?.refId || '').trim()
          }
        })
      })

      const result = await response.json()
      if (result.success) {
        afterQuickPushAction.value = {
          enabled: Boolean(action?.enabled),
          type: action?.type === 'workflow' ? 'workflow' : 'command',
          refId: String(action?.refId || '').trim()
        }
        return true
      } else {
        ElMessage.error(`保存提交后启动项失败: ${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`保存提交后启动项失败: ${(error as Error).message}`)
      return false
    }
  }

  // 保存模板
  async function saveTemplate(template: string, type: 'description' | 'scope' | 'message' | 'command') {
    try {
      const response = await fetch('/api/config/save-template', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ template, type })
      })
      
      const result = await response.json()
      if (result.success) {
        // 更新本地模板列表
        if (type === 'description') {
          if (!descriptionTemplates.value.includes(template)) {
            descriptionTemplates.value.push(template)
          }
        } else if (type === 'scope') {
          if (!scopeTemplates.value.includes(template)) {
            scopeTemplates.value.push(template)
          }
        } else if (type === 'message') {
          if (!messageTemplates.value.includes(template)) {
            messageTemplates.value.push(template)
          }
        } else if (type === 'command') {
          if (!commandTemplates.value.includes(template)) {
            commandTemplates.value.push(template)
          }
        }
        
        ElMessage.success($t('@D50BB:模板已保存'))
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:保存模板失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:保存模板失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 删除模板
  async function deleteTemplate(template: string, type: 'description' | 'scope' | 'message' | 'command') {
    try {
      const response = await fetch('/api/config/delete-template', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ template, type })
      })
      
      const result = await response.json()
      if (result.success) {
        // 更新本地模板列表
        if (type === 'description') {
          descriptionTemplates.value = descriptionTemplates.value.filter(t => t !== template)
        } else if (type === 'scope') {
          scopeTemplates.value = scopeTemplates.value.filter(t => t !== template)
        } else if (type === 'message') {
          messageTemplates.value = messageTemplates.value.filter(t => t !== template)
        } else if (type === 'command') {
          commandTemplates.value = commandTemplates.value.filter(t => t !== template)
        }
        
        ElMessage.success($t('@D50BB:模板已删除'))
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:删除模板失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:删除模板失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 更新模板
  async function updateTemplate(oldTemplate: string, newTemplate: string, type: 'description' | 'scope' | 'message' | 'command') {
    try {
      const response = await fetch('/api/config/update-template', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ oldTemplate, newTemplate, type })
      })
      
      const result = await response.json()
      if (result.success) {
        // 更新本地模板列表
        if (type === 'description') {
          const index = descriptionTemplates.value.indexOf(oldTemplate)
          if (index !== -1) {
            descriptionTemplates.value[index] = newTemplate
          }
        } else if (type === 'scope') {
          const index = scopeTemplates.value.indexOf(oldTemplate)
          if (index !== -1) {
            scopeTemplates.value[index] = newTemplate
          }
        } else if (type === 'message') {
          const index = messageTemplates.value.indexOf(oldTemplate)
          if (index !== -1) {
            messageTemplates.value[index] = newTemplate
          }
        } else if (type === 'command') {
          const index = commandTemplates.value.indexOf(oldTemplate)
          if (index !== -1) {
            commandTemplates.value[index] = newTemplate
          }
        }
        
        ElMessage.success($t('@D50BB:模板已更新'))
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:更新模板失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:更新模板失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 置顶模板
  async function pinTemplate(template: string, type: 'description' | 'scope' | 'message' | 'command') {
    try {
      const response = await fetch('/api/config/pin-template', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ template, type })
      })
      
      const result = await response.json()
      if (result.success) {
        // 更新本地模板列表，将置顶的模板移到第一位
        if (type === 'description') {
          descriptionTemplates.value = descriptionTemplates.value.filter(t => t !== template)
          descriptionTemplates.value.unshift(template)
        } else if (type === 'scope') {
          scopeTemplates.value = scopeTemplates.value.filter(t => t !== template)
          scopeTemplates.value.unshift(template)
        } else if (type === 'message') {
          messageTemplates.value = messageTemplates.value.filter(t => t !== template)
          messageTemplates.value.unshift(template)
        } else if (type === 'command') {
          commandTemplates.value = commandTemplates.value.filter(t => t !== template)
          commandTemplates.value.unshift(template)
        }
        
        ElMessage.success($t('@D50BB:模板已置顶'))
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:置顶模板失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:置顶模板失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 锁定文件相关函数
  async function loadLockedFiles() {
    try {
      const response = await fetch('/api/locked-files')
      const result = await response.json()

      if (result.success) {
        lockedFiles.value = result.lockedFiles || []
        return result.lockedFiles
      } else {
        ElMessage.error(`${$t('@D50BB:加载锁定文件列表失败: ')}${result.error}`)
        return []
      }
    } catch (error) {
      console.error('加载锁定文件列表失败:', error)
      ElMessage.error(`${$t('@D50BB:加载锁定文件列表失败: ')}${(error as Error).message}`)
      return []
    }
  }

  async function lockFile(filePath: string) {
    try {
      const response = await fetch('/api/lock-file', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ filePath })
      })

      const result = await response.json()

      if (result.success) {
        // 重新加载锁定文件列表
        await loadLockedFiles()
        ElMessage.success(`${$t('@D50BB:文件已锁定: ')}${filePath}`)
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:锁定文件失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      console.error('锁定文件失败:', error)
      ElMessage.error(`${$t('@D50BB:锁定文件失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function unlockFile(filePath: string) {
    try {
      const response = await fetch('/api/unlock-file', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ filePath })
      })

      const result = await response.json()

      if (result.success) {
        // 重新加载锁定文件列表
        await loadLockedFiles()
        ElMessage.success(`${$t('@D50BB:文件已解锁: ')}${filePath}`)
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:解锁文件失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      console.error('解锁文件失败:', error)
      ElMessage.error(`${$t('@D50BB:解锁文件失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function isFileLocked(filePath: string) {
    try {
      const response = await fetch('/api/check-file-lock', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ filePath })
      })

      const result = await response.json()

      if (result.success) {
        return result.isLocked
      } else {
        console.error('检查文件锁定状态失败:', result.error)
        return false
      }
    } catch (error) {
      console.error('检查文件锁定状态失败:', error)
      return false
    }
  }

  // 自定义命令管理函数
  async function saveCustomCommand(command: { name: string; description?: string; directory: string; command: string; params?: any[] }) {
    try {
      const response = await fetch('/api/config/save-custom-command', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ command })
      })
      
      const result = await response.json()
      if (result.success) {
        // 重新加载配置获取最新的命令列表
        await loadConfig(true)
        ElMessage.success($t('@CMD01:命令已保存'))
        return true
      } else {
        ElMessage.error(`${$t('@CMD01:保存命令失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@CMD01:保存命令失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function deleteCustomCommand(id: string) {
    try {
      const response = await fetch('/api/config/delete-custom-command', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id })
      })
      
      const result = await response.json()
      if (result.success) {
        // 重新加载配置以确保数据同步
        await loadConfig(true)
        ElMessage.success($t('@CMD01:命令已删除'))
        return true
      } else {
        ElMessage.error(`${$t('@CMD01:删除命令失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@CMD01:删除命令失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function updateCustomCommand(id: string, command: { name: string; description?: string; directory: string; command: string; params?: any[] }) {
    try {
      const response = await fetch('/api/config/update-custom-command', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id, command })
      })
      
      const result = await response.json()
      if (result.success) {
        // 重新加载配置以确保数据同步
        await loadConfig(true)
        ElMessage.success($t('@CMD01:命令已更新'))
        return true
      } else {
        ElMessage.error(`${$t('@CMD01:更新命令失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@CMD01:更新命令失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function pinCustomCommand(id: string) {
    try {
      const response = await fetch('/api/config/pin-custom-command', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id })
      })
      const result = await response.json()
      if (result.success) {
        await loadConfig(true)
        return true
      } else {
        ElMessage.error(result.error)
        return false
      }
    } catch (error) {
      ElMessage.error((error as Error).message)
      return false
    }
  }

  // 指令编排管理函数
  async function saveOrchestration(orchestration: { name: string; description?: string; flowData?: any }) {
    try {
      const response = await fetch('/api/config/save-orchestration', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ orchestration })
      })
      
      const result = await response.json()
      if (result.success) {
        await loadConfig(true)
        ElMessage.success($t('@ORCH:编排已保存'))
        return result.orchestration || null
      } else {
        ElMessage.error(`${$t('@ORCH:保存编排失败: ')}${result.error}`)
        return null
      }
    } catch (error) {
      ElMessage.error(`${$t('@ORCH:保存编排失败: ')}${(error as Error).message}`)
      return null
    }
  }

  async function deleteOrchestration(id: string) {
    try {
      const response = await fetch('/api/config/delete-orchestration', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id })
      })
      
      const result = await response.json()
      if (result.success) {
        await loadConfig(true)
        ElMessage.success($t('@ORCH:编排已删除'))
        return true
      } else {
        ElMessage.error(`${$t('@ORCH:删除编排失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@ORCH:删除编排失败: ')}${(error as Error).message}`)
      return false
    }
  }

  async function updateOrchestration(id: string, orchestration: { name: string; description?: string; flowData?: any }) {
    try {
      const response = await fetch('/api/config/update-orchestration', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ id, orchestration })
      })
      
      const result = await response.json()
      if (result.success) {
        await loadConfig(true)
        ElMessage.success($t('@ORCH:编排已更新'))
        return true
      } else {
        ElMessage.error(`${$t('@ORCH:更新编排失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@ORCH:更新编排失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 保存项目启动项
  async function saveStartupItems(items: Array<{id: string, type: 'command' | 'workflow', refId: string, createdAt: number, enabled: boolean}>, autoRun?: boolean) {
    try {
      const response = await fetch('/api/config/save-startup-items', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ 
          startupItems: items,
          startupAutoRun: autoRun !== undefined ? autoRun : startupAutoRun.value
        })
      })
      
      const result = await response.json()
      if (result.success) {
        startupItems.value = items
        if (autoRun !== undefined) {
          startupAutoRun.value = autoRun
        }
        return true
      } else {
        ElMessage.error(`保存启动项失败: ${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`保存启动项失败: ${(error as Error).message}`)
      return false
    }
  }

  // 保存 AI 智能体运行时设置（单轮最大工具调用次数 / 单轮请求上下文预算 / 预设提示词 /
  // g ai 默认提示词 / 时间线合并）。各键可选：只传要改的那个，其它不动（后端同样"没传的不动"）。
  async function saveAiSettings(settings: { aiMaxToolIterations?: number; aiMaxRequestTokens?: number; aiMergeTurnTimeline?: boolean; agentPresetPrompts?: AgentPresetPrompt[]; agentPresetPromptsByView?: AgentPresetsByView; agentDefaultPrompt?: string; agentPresetMode?: 'default' | 'ai'; agentEngine?: AgentEngineId }): Promise<boolean> {
    try {
      const response = await fetch('/api/config/save-ai-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...(settings.aiMaxToolIterations !== undefined ? { aiMaxToolIterations: settings.aiMaxToolIterations } : {}),
          ...(settings.aiMaxRequestTokens !== undefined ? { aiMaxRequestTokens: settings.aiMaxRequestTokens } : {}),
          // 布尔值两个方向都发（false 也是有效值），所以判断 undefined 而不是真假
          ...(settings.aiMergeTurnTimeline !== undefined ? { aiMergeTurnTimeline: settings.aiMergeTurnTimeline } : {}),
          // 空数组也发（= 恢复内置默认），所以判断 undefined 而不是 length —— 与后端同一语义
          ...(settings.agentPresetPrompts !== undefined ? { agentPresetPrompts: settings.agentPresetPrompts } : {}),
          // 空对象也发（= 所有板块都不单独配置），同一套判断
          ...(settings.agentPresetPromptsByView !== undefined ? { agentPresetPromptsByView: settings.agentPresetPromptsByView } : {}),
          // 空串也发（= 清除），同一套判断
          ...(settings.agentDefaultPrompt !== undefined ? { agentDefaultPrompt: settings.agentDefaultPrompt } : {}),
          // 预设提示词来源：两个值都发（default 也是有效值）
          ...(settings.agentPresetMode !== undefined ? { agentPresetMode: settings.agentPresetMode } : {}),
          // 默认主 Agent 引擎
          ...(settings.agentEngine !== undefined ? { agentEngine: settings.agentEngine } : {}),
        })
      })
      const result = await response.json()
      if (result.success) {
        // 后端会把越界值夹取到合法区间，回写夹取后的结果，避免输入框显示与磁盘不一致
        if (result.aiMaxToolIterations !== undefined) {
          aiMaxToolIterations.value = Number(result.aiMaxToolIterations) || settings.aiMaxToolIterations || aiMaxToolIterations.value
        }
        if (result.aiMaxRequestTokens !== undefined) {
          aiMaxRequestTokens.value = Number(result.aiMaxRequestTokens) || settings.aiMaxRequestTokens || aiMaxRequestTokens.value
        }
        // 时间线合并：以回执为准（后端只存布尔值，false 也照收）
        if (typeof result.aiMergeTurnTimeline === 'boolean') {
          aiMergeTurnTimeline.value = result.aiMergeTurnTimeline
        }
        // 后端按**最终落盘值**解析的预算：照单收下并立刻生效（超长输入预警用）
        if (result.aiRequestBudget && Number(result.aiRequestBudget.maxUserChars) > 0) {
          aiRequestBudget.value = {
            maxTokens: Math.floor(Number(result.aiRequestBudget.maxTokens) || 0),
            maxChars: Math.floor(Number(result.aiRequestBudget.maxChars) || 0),
            maxMessages: Math.floor(Number(result.aiRequestBudget.maxMessages) || 0),
            maxUserChars: Math.floor(Number(result.aiRequestBudget.maxUserChars)),
          }
        }
        // 预设提示词以**回执里的归一化结果**为准（服务端可能补了 id 或截断超长），
        // 空数组也照收 —— 它是"已恢复内置默认"的有效状态
        if (Array.isArray(result.agentPresetPrompts)) {
          agentPresetPrompts.value = result.agentPresetPrompts
        }
        // 按板块的那份同理：回执里是归一化后的对象（丢掉白名单外的键、空板块不落），
        // 空对象照收 = 已全部恢复内置
        if (result.agentPresetPromptsByView && typeof result.agentPresetPromptsByView === 'object' && !Array.isArray(result.agentPresetPromptsByView)) {
          agentPresetPromptsByView.value = result.agentPresetPromptsByView
        }
        // g ai 默认提示词同样以回执为准（服务端会截断到上限），空串照收 = 已清除
        if (typeof result.agentDefaultPrompt === 'string') {
          agentDefaultPrompt.value = result.agentDefaultPrompt
        }
        if (result.agentPresetMode === 'ai' || result.agentPresetMode === 'default') {
          agentPresetMode.value = result.agentPresetMode
        }
        // 默认主 Agent 以回执为准（后端归一化后的值）
        if (isAgentEngineId(result.agentEngine)) {
          agentEngine.value = result.agentEngine as AgentEngineId
        }
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:保存 AI 设置失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:保存 AI 设置失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 保存联网搜索配置（全局）。前端始终传**完整对象**（enabled/provider/apiKeys/baseUrls/proxy），
  // 后端归一化后把最终值放回回执，这里以回执为准（避免输入框显示与磁盘不一致）。
  async function saveWebSearchSettings(next: WebSearchSettings): Promise<boolean> {
    try {
      const response = await fetch('/api/config/save-ai-settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ webSearch: next })
      })
      const result = await response.json()
      if (result.success) {
        if (result.webSearch && typeof result.webSearch === 'object') {
          const ws = result.webSearch as any
          const keys = (ws.apiKeys && typeof ws.apiKeys === 'object') ? ws.apiKeys : next.apiKeys
          const baseUrls = (ws.baseUrls && typeof ws.baseUrls === 'object') ? ws.baseUrls : next.baseUrls
          webSearch.value = {
            enabled: typeof ws.enabled === 'boolean' ? ws.enabled : next.enabled,
            provider: typeof ws.provider === 'string' ? ws.provider : next.provider,
            apiKeys: {
              firecrawl: String(keys.firecrawl ?? ''),
              tavily: String(keys.tavily ?? ''),
              exa: String(keys.exa ?? ''),
              searxng: String(keys.searxng ?? ''),
            },
            baseUrls: {
              firecrawl: String(baseUrls.firecrawl ?? ''),
              tavily: String(baseUrls.tavily ?? ''),
              exa: String(baseUrls.exa ?? ''),
              searxng: String(baseUrls.searxng ?? ''),
            },
            proxy: typeof ws.proxy === 'string' ? ws.proxy : next.proxy,
          }
        } else {
          webSearch.value = next
        }
        return true
      }
      ElMessage.error(`${$t('@D50BB:保存 AI 设置失败: ')}${result.error}`)
      return false
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:保存 AI 设置失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 保存模型配置
  async function saveModels(updatedModels: ModelInfo[]): Promise<boolean> {
    try {
      const response = await fetch('/api/config/save-models', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ models: updatedModels })
      })
      const result = await response.json()
      if (result.success) {
        models.value = updatedModels
        return true
      } else {
        ElMessage.error(`${$t('@D50BB:保存模型失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@D50BB:保存模型失败: ')}${(error as Error).message}`)
      return false
    }
  }

  // 保存通用设置
  async function saveGeneralSettings(settings: { colorTheme?: ColorTheme, theme?: 'light' | 'dark' | 'auto', locale?: SupportLocale, taskExecutor?: TaskExecutorId, notifyPageOnTaskDone?: boolean, notifyBrowserOnTaskDone?: boolean, notifySoundOnTaskDone?: boolean, worktreeIsolation?: boolean, startupPortMode?: 'sequential' | 'random', startupPortMin?: number, startupPortMax?: number }, applyAppearance = true) {
    try {
      const response = await fetch('/api/config/save-general-settings', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(settings)
      })

      const result = await response.json()
      if (result.success) {
        if (applyAppearance && settings.theme) theme.value = settings.theme
        if (applyAppearance && settings.colorTheme) ui.value.colorTheme = settings.colorTheme
        if (settings.locale) {
          locale.value = settings.locale
          // 同步更新 i18n 和 localeStore
          setLocale(settings.locale)
          const localeStore = useLocaleStore()
          localeStore.currentLocale = settings.locale
        }
        if (isTaskExecutorId(settings.taskExecutor)) {
          taskExecutor.value = settings.taskExecutor
        }
        if (typeof settings.notifyPageOnTaskDone === 'boolean') {
          notifyPageOnTaskDone.value = settings.notifyPageOnTaskDone
        }
        if (typeof settings.notifyBrowserOnTaskDone === 'boolean') {
          notifyBrowserOnTaskDone.value = settings.notifyBrowserOnTaskDone
        }
        if (typeof settings.notifySoundOnTaskDone === 'boolean') {
          notifySoundOnTaskDone.value = settings.notifySoundOnTaskDone
        }
        if (typeof settings.worktreeIsolation === 'boolean') {
          worktreeIsolation.value = settings.worktreeIsolation
        }
        if (settings.startupPortMode === 'sequential' || settings.startupPortMode === 'random') {
          startupPortMode.value = settings.startupPortMode
        }
        if (typeof settings.startupPortMin === 'number' && typeof settings.startupPortMax === 'number') {
          startupPortMin.value = settings.startupPortMin
          startupPortMax.value = settings.startupPortMax
        }
        return true
      } else {
        ElMessage.error(`保存通用设置失败: ${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`保存通用设置失败: ${(error as Error).message}`)
      return false
    }
  }

  return {
    // 状态
    models,
    modelHubAvailable,
    aiMaxToolIterations,
    aiMaxRequestTokens,
    aiMergeTurnTimeline,
    agentPresetPrompts,
    agentPresetPromptsByView,
    agentDefaultPrompt,
    agentPresetMode,
    agentEngine,
    webSearch,
    aiRequestBudget,
    taskExecutor,
    resolvedTaskExecutor,
    startupPortMode,
    startupPortMin,
    startupPortMax,
    setLastTaskExecutor,
    saveDispatchSettings,
    setExternalEngineModel,
    notifyPageOnTaskDone,
    notifyBrowserOnTaskDone,
    notifySoundOnTaskDone,
    worktreeIsolation,
    defaultCommitMessage,
    descriptionTemplates,
    scopeTemplates,
    messageTemplates,
    commandTemplates,
    lockedFiles,
    customCommands,
    orchestrations,
    startupItems,
    startupAutoRun,
    afterQuickPushAction,
    isLoading,
    isLoaded,
    configLoadError,
    configFilePath,
    hasConfigLoadError,
    currentDirectory,
    currentIconUrl,
    config,
    autoClosePushModal,
    autoSetDefaultMessage,
    isStandardCommit,
    skipHooks,
    autoQuickPushOnEnter,
    pullBeforePush,
    theme,
    locale,
    ui,
    isUiLoaded,
    aiDiffSummaryEnabled,
    markdownTheme,

    // 方法
    loadConfig,
    setCurrentDirectory,
    openSystemConfigFile,
    saveTemplate,
    saveModels,
    saveAiSettings,
    saveWebSearchSettings,
    saveGeneralSettings,
    saveUiSettings,
    setAiDiffSummaryEnabled,
    setEditorSidebarWidth,
    saveEditorWorkspace,
    getEditorWorkspace,
    setMarkdownTheme,
    resetUiLayout,
    applyTheme,
    resolvedTheme,
    setColorTheme,
    setThemeMode,
    saveDefaultMessage,
    deleteTemplate,
    updateTemplate,
    pinTemplate,
    loadLockedFiles,
    lockFile,
    unlockFile,
    isFileLocked,
    saveCustomCommand,
    deleteCustomCommand,
    updateCustomCommand,
    pinCustomCommand,
    saveOrchestration,
    deleteOrchestration,
    updateOrchestration,
    saveStartupItems,
    saveAfterQuickPushAction,
    saveCommitSettings
  }
}) 
