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
  多项目编排台（L1）· 三栏骨架。

  · 左：项目列表（它下面原来还有一块「执行监控」，2026-09-29 删掉：列的项目 / 标题 /
    已运行时长与中间「进行中」卡片完全重合，唯一增量 PID 已并到卡片元信息行）
  · 中：选中项目的任务看板（「全部项目」时是全局视图）
  · 右：主 Agent 控制台（活动流 + 项目概览 + 指令派发）

  刷新策略刻意选了轮询而不是再开一条 SSE：
  现有 /api/workbench/events 那条流是编辑器在为 jobs/output-delta 用的，够重；
  看板需要的是"每几秒对齐一次全局快照"，5s 轮询 + 标签页隐藏时跳过就够，
  而且天然自愈（SSE 断了还要写重连逻辑，轮询下一次就自己好了）。
  Git 状态探测自带 15s TTL 缓存，轮询不会真的每 5s 起十几个 git 进程。

  顶栏右侧原来并排着「刷新」和「新建开发任务」两个按钮，2026-09-29 都去掉：
  · 刷新：5s 轮询 + 切回标签页立刻取一次，手动那一下几乎永远点不到"新"数据；
  · 新建开发任务：2026-09-29 从顶栏挪走后，入口一直在看板「待处理」列末尾；
    2026-11-06 待处理列改成"空就塌"之后搬回标题行右侧（.board__new-btn 那枚「+」），
    右栏调度台也能直接派发。
  2026-10-27 连顶栏本身（标题 + 四项统计）也整块移除了，见模板里的说明。
-->
<script setup lang="ts">
import { computed, nextTick, onActivated, onBeforeUnmount, onDeactivated, onMounted, reactive, ref, watch } from 'vue'
import { $t } from '@/lang/static'
import { ElMessage, ElMessageBox } from 'element-plus'
import type { Attachment, BoardTask, ProjectSummary } from '@/types/workbench'
import { canonicalProjectPath } from '@/utils/path'
import { taskPercentIndex } from '@/utils/progressReport'
import type { TaskExecutorId } from '@/utils/taskExecutor'
import { useIconFallback } from '@/composables/useIconFallback'
import { useTaskExecutorSelection } from '@/composables/useTaskExecutorSelection'
import { useWorkbenchProjects } from '@/composables/useWorkbenchProjects'
import { useOrchestrator } from '@/composables/useOrchestrator'
import { useWorkspaceFocusStore } from '@/stores/workspaceFocus'
import WorkbenchProjectPanel from './WorkbenchProjectPanel.vue'
import WorkbenchKanban from './WorkbenchKanban.vue'
import OrchestratorConsole from './OrchestratorConsole.vue'
import WorkbenchDefaultPromptDialog from './WorkbenchDefaultPromptDialog.vue'

const props = defineProps<{
  /** 用户从看板上点开过的任务 id（null = 还没点开过）。透传给看板，卡片据此取消 hover */
  openedTaskId: string | null
}>()

const emit = defineEmits<{
  /** 请求上层切到任务编辑器的某个任务（只由弹窗里的「打开编辑器」显式触发） */
  'open-task': [payload: { taskId: string; projectPath: string }]
  /**
   * 看板的「新建任务」→ 上层建一条空白任务并把编辑器顶起来（复用编辑器里那套组件）。
   *
   * 只递项目路径：新建表单已经没有了，字段全在编辑器里。路径取"看板当前选中的项目"，
   * 选中「全部项目」时是应用当前目录 —— 这样在某个项目的筛选下点新建，
   * 任务就落在那个项目，不用再问一次。
   */
  'create-task': [payload: { projectPath: string }]
  /**
   * 看板任务快照往上透一份（每次轮询拿到新数组就发一次）。
   *
   * 为什么让 L2 的编辑器也读这一份：卡片上的相对时间与「用时 x」就是按它渲染的，
   * 弹窗顶部细栏要显示**同一对值**（弹窗正盖在卡片上面，两串字会同时出现在屏幕上，
   * 差一个字都会被看出来）。编辑器自己再拉一次 /api/workbench/projects 会多一条 5s 轮询，
   * 两个快照还可能差几秒；拿本地 jobs 重算 column / lastDurationMs 更糟 ——
   * 那等于把后端 projectRegistry 的口径在前端再实现一遍，两处必然慢慢分叉。
   * 递上去的是同一个数组对象，两处显示的字因此逐字一致。
   */
  'board-tasks': [tasks: BoardTask[]]
  /**
   * 右栏报告卡上的「定位」：把这份报告讲的任务在看板上标记出来（is-opened）。
   *
   * 与 'open-task' 是两件事：那个是"点卡片 → 弹任务编辑器"，这个只是"让我看见
   * 它在哪"（2026-10-14 评审：右栏报告与中栏任务卡说的是同一批事，用定位消重）。
   */
  'locate-task': [taskId: string]
}>()

const {
  projects, boardTasks, currentProjectPath, loading, loaded,
  loadProjects, removeProject,
} = useWorkbenchProjects()

// 看板任务一变就往上递（immediate 让上层在首帧就拿到当前那份，而不是等到下一次轮询）。
// 监听的是 ref 本身：loadProjects 每次都整体换一个新数组，所以只会在这里触发一次，
// 不会因为某个字段被就地改写而漏发。
watch(boardTasks, (list) => emit('board-tasks', list), { immediate: true })
const {
  activity, running, dispatching,
  maxInstructionChars,
  defaultPrompt, projectPrompts,
  reports, generatingReport, reportIntervalMs,
  loadOrchestrator, dispatch,
  saveDefaultPrompt, saveProjectPrompt,
  loadReports, generateReport, setReportInterval,
} = useOrchestrator()

// 看板卡片没有执行器选择器：沿用工作台执行按钮旁那份共享选择
// （composables/useTaskExecutorSelection → config.json 的 ui.lastTaskExecutor，
// 换端口重开也还在）。选中的没装时 active 已回落到另一个可用的，一个都没装就
// 保持原样交给后端报 spawn 失败 —— 界面悄悄显示成一个跑不了的执行器更糟。
const { active: boardExecutor } = useTaskExecutorSelection()

// ── 选中项目（'' = 全部项目） ────────────────────────────────────────
const SELECTED_KEY = 'wb.boardProject.v1'
/**
 * 本机存过的选择。null = 从没主动选过，'' = 主动选了「全部项目」——
 * 这个区分决定首次加载要不要替用户落到「当前项目」（见 applyDefaultSelection）。
 */
const savedSelection = (() => {
  try { return localStorage.getItem(SELECTED_KEY) } catch { return null }
})()
const selectedKey = ref<string>(savedSelection || '')
watch(selectedKey, (k) => {
  try { localStorage.setItem(SELECTED_KEY, k) } catch { /* 隐私模式：不落地也不影响使用 */ }
})

// ── 看板视图与搜索（2026-10-16 从 WorkbenchKanban 的工具条上移到标题行） ──
// 切换钮和搜索框现在是标题行右侧的两枚/一枚图标（board__head-actions），
// 状态放这儿：Kanban 是纯渲染组件，只管按 v-model 下来的值画。
// localStorage key 沿用原看板那份（wb.boardView.v1），老用户的视图偏好不丢。
const VIEW_KEY = 'wb.boardView.v1'
const view = ref<'kanban' | 'list'>((() => {
  try {
    const v = localStorage.getItem(VIEW_KEY)
    return v === 'list' ? 'list' : 'kanban'
  } catch {
    return 'kanban'
  }
})())
watch(view, (v) => {
  try { localStorage.setItem(VIEW_KEY, v) } catch { /* 隐私模式：不落地也不影响使用 */ }
})

const search = ref('')
/* 搜索框的展开态：标题行默认只露一枚放大镜。
   空词失焦就收起 —— 标题行挂个空框比不挂更碍眼；
   有词时失焦不收起：筛选结果还在屏幕上，收起来会让人以为筛选没了。 */
const searchOpen = ref(false)
const searchInputRef = ref<HTMLInputElement | null>(null)
function toggleSearch() {
  searchOpen.value = !searchOpen.value
  if (searchOpen.value) {
    nextTick(() => searchInputRef.value?.focus())
  } else {
    searchInputRef.value?.blur()
  }
}
function closeSearch() {
  searchOpen.value = false
}
function onSearchBlur() {
  if (!search.value.trim()) searchOpen.value = false
}
/* 关键词非空且输入框收起时，在搜索按钮旁留一枚可读标签 + 匹配计数，
   否则"筛选还在生效"这件事没有可见线索，用户会以为任务不见了。 */
const searchTerm = computed(() => search.value.trim())
const showSearchChip = computed(() => !searchOpen.value && searchTerm.value.length > 0)
const searchMatchCount = computed(() => {
  const q = searchTerm.value.toLowerCase()
  if (!q) return visibleTasks.value.length
  return visibleTasks.value.filter(t =>
    (t.title || '').toLowerCase().includes(q) || (t.desc || '').toLowerCase().includes(q)
  ).length
})
function clearSearch() {
  search.value = ''
}

const selectedProject = computed<ProjectSummary | null>(() => {
  if (!selectedKey.value) return null
  return projects.value.find(p => p.key === selectedKey.value) || null
})

/**
 * 把「此刻选中的项目」同步给 g ai 面板（2026-12-12）。
 *
 * 为什么要专门同步：主 Agent 控制台常驻在窗口里，它的会话 cwd 是进程启动目录
 * （hub 上是 `C:\Users\xuze`，非 Git 仓库），跟左栏点谁毫无关系。用户说「这个项目」
 * 「这儿」时指的分明是选中的那一个，模型却只能靠 list_projects 猜。
 * 这条只进**请求副本**（不落会话历史），见 stores/workspaceFocus.ts。
 */
const workspaceFocus = useWorkspaceFocusStore()
watch(selectedProject, (p) => {
  workspaceFocus.set(p ? { path: p.path, name: p.name } : null)
}, { immediate: true })
// 离开看板就清空：否则在别的板块问「这个项目」会指到上一次看板的选择
onBeforeUnmount(() => workspaceFocus.clear())

/**
 * 看板头部那枚项目图标（2026-10-13，用户：「中间这一块上边也把图标显示出来吧」）。
 *
 * 与左栏项目行、顶栏目录胶囊是**同一套**实现的两处复用，不是第三份：
 *   · 地址由服务端随 /api/workbench/projects 一起给（ProjectSummary.iconUrl），前端不探测；
 *   · 加载失败/没有就是文件夹字形，兜底记忆也共用这一份 useIconFallback（按地址记，
 *     换图标拿到新地址会自动重试一次）。
 */
const { isIconBroken, markIconFailed } = useIconFallback()

/** 项目被移除 / 首次加载后校正选中项：无效的 key 一律退回「全部项目」 */
watch(projects, (list) => {
  if (!selectedKey.value) return
  if (list.some(p => p.key === selectedKey.value)) return
  selectedKey.value = ''
})

/**
 * 打开编排台的默认落点：本机从没主动选过项目时，落到**当前项目**，
 * 而不是停在「全部项目」这个跨项目全局视图上（用户不必每次进来都手点一下）。
 * 只应用一次——存过选择（哪怕是主动选的「全部项目」）就尊重记忆，
 * 之后的轮询刷新与用户切换都不再干预。
 */
let defaultSelectionApplied = false
function applyDefaultSelection() {
  if (defaultSelectionApplied) return
  defaultSelectionApplied = true
  if (savedSelection !== null) return
  const key = currentProjectPath.value ? canonicalProjectPath(currentProjectPath.value) : ''
  if (!key) return
  if (!projects.value.some(p => p.key === key)) return
  selectedKey.value = key
}

/**
 * 任务 projectPath（原样字符串）→ 项目名。
 * 按任务的原始字符串做键，卡片直接 `labels[t.projectPath]` 取，
 * 免得组件里再引一次路径归一逻辑（两侧规则一旦分叉就会漏标签）。
 */
const projectLabels = computed<Record<string, string>>(() => {
  const byKey = new Map(projects.value.map(p => [p.key, p.name]))
  const map: Record<string, string> = {}
  for (const t of boardTasks.value) {
    if (!t.projectPath) continue
    map[t.projectPath] = byKey.get(canonicalProjectPath(t.projectPath)) || ''
  }
  return map
})

const visibleTasks = computed<BoardTask[]>(() => {
  if (!selectedKey.value) return boardTasks.value
  const key = selectedKey.value
  return boardTasks.value.filter(t => canonicalProjectPath(t.projectPath) === key)
})

/**
 * 「这条任务现在几成」：任务 id → 百分比（0–100）。卡片上那条进度条的唯一数据源。
 *
 * 为什么要在这一层对上：百分比**只存在于进度报告里**（模型估的），而卡片那份数据
 * 来自另一个接口（5s 轮询的项目快照），报告是 30s 一次 —— 两个快照互不知道对方。
 * 对口径的实现只有一处（utils/progressReport 的 taskPercentIndex），看板只管画。
 *
 * 传的是**全部**任务而不是 visibleTasks：切项目筛选时这张表不必重算，
 * 而且表本身只覆盖"正在跑"的那几条，多算几条无所谓。
 */
const taskPercents = computed(() => taskPercentIndex(reports.value, boardTasks.value))

const headerStats = computed(() => {
  const start = new Date()
  start.setHours(0, 0, 0, 0)
  const since = start.getTime()
  return {
    projects: projects.value.length,
    tasks: boardTasks.value.length,
    running: running.value.length,
    todayDone: activity.value.filter(r => r.kind === 'done' && r.at && new Date(r.at).getTime() >= since).length,
  }
})

// ── 点卡片 = 直接进任务编辑器 ─────────────────────────────────────────
// 这里曾经先弹一个只读详情弹窗（WorkbenchTaskDialog），再从里面点「打开编辑器」。
// 那个设计成立的前提是"编辑器是另一个页面"——点卡片就被甩出去，所以先给个就地看的中间层；
// 编辑器后来改成了浮在看板之上的弹窗（关掉即回到原位，不换页、不丢筛选），
// 中间这一跳就只剩成本了：多一次点击，而且弹窗里的内容（描述 / 附件 / 最近执行）
// 编辑器里全都有。2026-09-20 去掉，点卡片直接开编辑器。
//
// 就地处理的能力没有丢：卡片上仍然有「执行」「删除」两个按钮（@click.stop，不会触发这里）。
function onOpenTask(t: BoardTask) {
  emit('open-task', { taskId: t.id, projectPath: t.projectPath })
}

// ── 刷新：5s 轮询 + 标签页隐藏时跳过 ────────────────────────────────
const POLL_MS = 5000
let pollTimer: ReturnType<typeof setInterval> | null = null
let inFlight = false

/**
 * 进度报告的轮询节奏，与看板的 5s **分开**。
 *
 * 报告正文一份几 KB、历史 20 份，塞进 5s 轮询纯属浪费（服务端那边也刻意没把它
 * 并进 /orchestrator 的返回）；而它又不适合"生成完再推"——自动报告是**服务端定时器**
 * 产生的，前端根本不知道它什么时候落盘。所以按固定节奏取一次，30s 足够：
 * 报告本身就是"每 10 分钟一次"的东西，晚看到半分钟没有区别。
 */
const REPORT_POLL_MS = 30000
let reportPollTimer: ReturnType<typeof setInterval> | null = null

async function refresh(silent = true) {
  if (inFlight) return
  inFlight = true
  try {
    await Promise.all([loadProjects(silent), loadOrchestrator(silent)])
  } finally {
    inFlight = false
  }
}

function onVisibilityChange() {
  if (!document.hidden) {
    refresh(true)
    // 回到这个标签页时顺手取一次报告：自动报告是服务端跑的，
    // 「我离开的这段时间生成了几份」只有这一下才知道
    loadReports(true)
  }
}

/**
 * 轮询的启停。
 *
 * 为什么不是"挂载起一个定时器、卸载清掉"就完事：这个组件被 App.vue 包在
 * <KeepAlive> 里（v-if 控制挂载），切到别的视图时触发的是 **deactivated**，
 * 不是 unmounted —— onBeforeUnmount 根本不会跑。只按老写法挂定时器的话，
 * 用户点开过一次工作台，这两个轮询就跟着页面跑到关窗口为止，哪怕人一直在
 * 编辑器里写代码：5s 一轮打 /api/workbench/projects，服务端为每个项目
 * spawn 一个 git（Windows 上各带一个 conhost），进程 churn 就这么来的。
 *
 * startPolling 先停后起，靠这个做到幂等 —— 首次挂载时 onMounted 和 onActivated
 * 都会走到这里，不需要额外判断谁先谁后。
 */
function startPolling() {
  stopPolling()
  pollTimer = setInterval(() => {
    if (document.hidden) return
    refresh(true)
  }, POLL_MS)
  reportPollTimer = setInterval(() => {
    if (document.hidden) return
    loadReports(true)
  }, REPORT_POLL_MS)
}

function stopPolling() {
  if (pollTimer) { clearInterval(pollTimer); pollTimer = null }
  if (reportPollTimer) { clearInterval(reportPollTimer); reportPollTimer = null }
}

onMounted(async () => {
  window.addEventListener('resize', onWindowResize)
  await refresh(false)
  loadReports(true)
  applyDefaultSelection()
  startPolling()
  document.addEventListener('visibilitychange', onVisibilityChange)
})

onActivated(() => {
  // KeepAlive 缓存命中切回工作台：离开这段时间服务端可能已经跑完任务，
  // 先静默补一次再恢复轮询。首次挂载时 loaded 还是 false（refresh 尚未返回），
  // 不会和 onMounted 的那次非静默请求重复。
  if (loaded.value) {
    refresh(true)
    loadReports(true)
  }
  startPolling()
})

onDeactivated(stopPolling)

onBeforeUnmount(() => {
  window.removeEventListener('resize', onWindowResize)
  stopPolling()
  document.removeEventListener('visibilitychange', onVisibilityChange)
})

// ── 两侧栏布局：拖动分隔条调宽 + 手动折叠（落地 localStorage）──────────
// 和 WorkbenchView 的侧边栏分隔条同款模式（mousedown 绑全局 mousemove/mouseup），
// 宽度实时改内联 CSS 变量，松手才写 localStorage。
const LAYOUT_KEY = 'wb.boardLayout.v1'
const LEFT_W_MIN = 180
const LEFT_W_MAX = 420
const RIGHT_W_MIN = 260
/**
 * 右栏上限 900（原来 560）。560 在 1920 上只有屏幕的 29% ——
 * 而这一栏是"下指令 + 看活动流"的地方，指令常常十几行、活动流一行一条，
 * 用户的原话是"我主要就用这块来添加任务"，很容易撞到 560 就再也拖不动了。
 * 900 是"再宽就开始不像一条边栏"的经验值，具体能不能拖到由下面的视口比例再卡一道。
 */
const RIGHT_W_MAX = 900
/**
 * 单侧最多占视口的比例。
 * 右栏放到 46%（原来 36%）：上限 900 在小屏上会占掉大半个屏幕，得按比例收回来。
 * 左栏仍是 26% —— 项目名 + 任务数那点内容，再宽也是空着。
 * 两侧不会同时拉满（左栏默认 264），真同时拉满时看板会被压到 ~30%，
 * 那是用户自己拉出来的，双击任一分隔条即可退回默认值。
 */
const LEFT_W_SHARE = 0.26
const RIGHT_W_SHARE = 0.46

/**
 * 和响应式媒体查询的关系：**没拖过 = 完全交给媒体查询**（layout 里是 null，
 * 一个内联变量都不写）；拖过一次，这个宽度就是用户的显式选择 —— 内联变量优先级
 * 高于媒体查询，此后各断点不再自动收窄它。但每次渲染都会按**当前视口**重新夹一遍，
 * 免得窗口缩小后两侧加起来把看板吃光（1920 下拖到 900 的两栏，换到 1280 的窗口就是看板消失）。
 */
const layout = reactive({
  /** null = 没手动调过，宽度走 CSS 里的媒体查询默认值 */
  left: null as number | null,
  right: null as number | null,
  /** 宽屏下的手动折叠（窄屏的左栏开合走下面的 leftDrawerOpen，两套状态不混用） */
  leftCollapsed: false,
  rightCollapsed: false,
})

function readLayout() {
  try {
    const raw = localStorage.getItem(LAYOUT_KEY)
    if (!raw) return
    const o = JSON.parse(raw) as Partial<typeof layout>
    if (typeof o.left === 'number' && Number.isFinite(o.left)) layout.left = o.left
    if (typeof o.right === 'number' && Number.isFinite(o.right)) layout.right = o.right
    layout.leftCollapsed = o.leftCollapsed === true
    layout.rightCollapsed = o.rightCollapsed === true
  } catch {
    // 隐私模式 / 脏数据：退回默认布局，不影响使用
  }
}
readLayout()

function saveLayout() {
  try { localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout)) } catch { /* quota 不阻塞 UI */ }
}

// ── 视口档位：和下面的媒体查询断点一一对应，只用来决定"拖拽 / 折叠要不要生效" ──
const viewportW = ref(typeof window === 'undefined' ? 1920 : window.innerWidth)
function onWindowResize() {
  viewportW.value = window.innerWidth
}
/** ≤1024：左栏变成浮层抽屉，宽度不吃看板的空间，也不该用分隔条拖 */
const isNarrow = computed(() => viewportW.value <= 1024)
/** ≤860：上下排列，右栏铺满一整块，"收窄 / 折叠"这两个方向都不存在 */
const isStacked = computed(() => viewportW.value <= 860)

function clampWidth(side: 'left' | 'right', raw: number): number {
  const min = side === 'left' ? LEFT_W_MIN : RIGHT_W_MIN
  const cap = Math.min(
    side === 'left' ? LEFT_W_MAX : RIGHT_W_MAX,
    viewportW.value * (side === 'left' ? LEFT_W_SHARE : RIGHT_W_SHARE),
  )
  return Math.round(Math.min(Math.max(raw, min), Math.max(min, cap)))
}

/** 内联到 .board 的 CSS 变量：值为 null 就不写，让媒体查询的默认值生效 */
const boardStyle = computed<Record<string, string>>(() => {
  const s: Record<string, string> = {}
  if (layout.left != null) s['--wb-left-w'] = clampWidth('left', layout.left) + 'px'
  // 竖排时右栏必须是 100%：写成 px 会把铺满压掉，右栏就只剩一条
  if (layout.right != null && !isStacked.value) s['--wb-right-w'] = clampWidth('right', layout.right) + 'px'
  return s
})

const colsRef = ref<HTMLElement | null>(null)
/** 正在拖的分隔条：只为给它自己加高亮、给容器关掉宽度过渡 */
const dragging = ref<'left' | 'right' | null>(null)

function panelEl(side: 'left' | 'right'): HTMLElement | null {
  return colsRef.value?.querySelector(side === 'left' ? '.board__left' : '.oc') as HTMLElement | null
}

/** 拖动中实时改 CSS 变量的收尾：解绑、复原光标、落盘 */
function endDrag(onMove: (ev: MouseEvent) => void) {
  window.removeEventListener('mousemove', onMove)
  document.body.style.userSelect = ''
  document.body.style.cursor = ''
  dragging.value = null
  saveLayout()
}

/**
 * 分隔条拖动。起点宽度**从 DOM 量**而不是读 layout ——
 * 没拖过的时候 layout 里是 null，真正在生效的是媒体查询给的默认值。
 */
function onSplitterMouseDown(side: 'left' | 'right', e: MouseEvent) {
  if (side === 'left' ? isNarrow.value : isStacked.value) return
  const start = panelEl(side)
  if (!start) return
  e.preventDefault()
  const startX = e.clientX
  const startW = start.getBoundingClientRect().width
  dragging.value = side
  document.body.style.userSelect = 'none'
  document.body.style.cursor = 'var(--cursor-col-resize)'
  const onMove = (ev: MouseEvent) => {
    // 右栏在分隔条右边：鼠标往左拖才是变宽，方向要反过来
    const dx = (ev.clientX - startX) * (side === 'left' ? 1 : -1)
    layout[side] = clampWidth(side, startW + dx)
  }
  window.addEventListener('mousemove', onMove)
  window.addEventListener('mouseup', () => endDrag(onMove), { once: true })
}

/** 双击分隔条：清掉手动宽度，回到媒体查询给的默认值 */
function onSplitterDblClick(side: 'left' | 'right') {
  layout[side] = null
  saveLayout()
}

/**
 * 左栏抽屉的开合状态。窄屏（≤1024）是"浮在看板上的抽屉"，宽屏是"常驻的一栏"，
 * 两者的默认值天生相反（窄屏要收起把宽度让给看板、宽屏要展开），
 * 所以是两个状态，只在渲染时合流成一个"看不见"的判断。
 */
const leftDrawerOpen = ref(false)
/** 左栏当前是否不可见：窄屏看抽屉状态，宽屏看折叠状态 */
const leftHidden = computed(() => (isNarrow.value ? !leftDrawerOpen.value : layout.leftCollapsed))

function toggleLeft() {
  if (isNarrow.value) {
    leftDrawerOpen.value = !leftDrawerOpen.value
    return
  }
  layout.leftCollapsed = !layout.leftCollapsed
  saveLayout()
}

/** Esc 只收窄屏的抽屉：宽屏那一栏是常驻的，误按 Esc 把它收掉只会让人莫名其妙 */
function onLeftEsc() {
  if (isNarrow.value) leftDrawerOpen.value = false
}

/** 右栏折叠。竖排（≤860）时强制展开 —— 那时候它是看板下面的一整块，没有"收边"可言 */
const rightHidden = computed(() => layout.rightCollapsed && !isStacked.value)

function toggleRight() {
  layout.rightCollapsed = !layout.rightCollapsed
  saveLayout()
}

function onSelectProject(p: ProjectSummary | null) {
  selectedKey.value = p ? p.key : ''
  // 窄屏下选完项目就把抽屉收掉，否则它一直盖着刚选中那个项目的看板
  leftDrawerOpen.value = false
}

// ── 动作 ────────────────────────────────────────────────────────────

// 「打开文件夹 / 终端 / 编辑器 / 新标签页跑 g ui」这类旁路动作全部收进了
// WorkbenchProjectPanel：它们都作用于"某一行的项目路径"而不是看板选中态，
// 放在行组件里才不用为一个菜单往回抛六七个子事件（也不再改看板选中态）。

// ── 新建任务：交给 L2 编辑器（全屏弹窗）本体承接 ─────────────────────────
// 2026-10-25 之前这里是 600px 窄弹窗：问完字段就关，想接着补细节还得再点一次
// 「创建并打开编辑器」。现在直接建空白任务 + 顶起编辑器，标题/描述/附件/执行
// 全用编辑器里已有的组件，不再另做一张表单。
function onCreateClick() {
  emit('create-task', { projectPath: defaultProjectPath.value || '' })
}

async function runTask(t: BoardTask) {
  if (t.runningJobs > 0) return
  const url = `/api/workbench/tasks/${encodeURIComponent(t.id)}/run`
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ executor: boardExecutor.value })
  }).then(r => r.json()).catch(() => null)
  if (!res?.success) {
    ElMessage.error(res?.error || $t('@WORKBENCH:执行失败'))
    return
  }
  ElMessage.success($t('@WORKBENCH:已开始执行'))
  await refresh(true)
}

/**
 * 已经发出停止请求的任务 id。刻意**不是** ref：它只用来去重，不驱动任何渲染
 * （按钮在停止过程中照旧是那个样子 —— 服务端立刻回 cancelled，卡片下一次
 * refresh 就翻回"待处理"，没有值得画出来的中间态）。
 */
const stoppingTaskIds = new Set<string>()

/**
 * 停止这条任务正在跑的那一轮（卡片 hover 出来的「停止」）。
 *
 * 与编辑器的「停止」走**同一个接口同一段文案**（useWorkbenchExecution.cancelJob）：
 * 同一个动作在两个入口里长得不一样、说的话不一样，用户会以为是两件事。
 * 差别只在 jobId 的来源 —— 那里手上有整条 Job，这里的卡片只带得到 `live.jobId`
 * （服务端随卡片一起发的，见 decorateTaskForBoard）。因此不在这里自己从 jobs 列表里
 * 反查"哪一条在跑"：卡片上的"在跑"和 jobs 列表里的"在跑"晚一拍就会分叉。
 *
 * 两个已知不是 bug 的失败：
 *   · 任务在**另一个 g ui 实例**里跑 —— child 句柄只活在跑它的那个进程里，停不了。
 *     服务端给的是 404 + 一句明确的话，原样透出去，别用笼统的"停止失败"盖掉。
 *   · 点得太快（前一个请求还没回来）—— 这里用 stoppingTaskIds 挡住第二次，
 *     顺带避免确认弹窗叠成两层。
 */
async function stopTask(t: BoardTask) {
  if (stoppingTaskIds.has(t.id)) return
  const jobId = t.live?.jobId
  if (!jobId) {
    ElMessage.error($t('@WORKBENCH:停止失败'))
    return
  }
  try {
    await ElMessageBox.confirm(
      $t('@WORKBENCH:确认停止执行？已输出的内容会保留。'),
      $t('@WORKBENCH:停止执行'),
      {
        confirmButtonText: $t('@WORKBENCH:停止'),
        cancelButtonText: $t('@WORKBENCH:取消'),
        type: 'warning'
      }
    )
  } catch {
    return
  }
  stoppingTaskIds.add(t.id)
  try {
    const res = await fetch(`/api/workbench/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' })
      .then(r => r.json()).catch(() => null)
    if (!res?.success) {
      ElMessage.error(res?.error || $t('@WORKBENCH:停止失败'))
      return
    }
    ElMessage.success($t('@WORKBENCH:已发送停止信号'))
    await refresh(true)
  } finally {
    stoppingTaskIds.delete(t.id)
  }
}

/**
 * 已经发出「标记完成」请求的任务 id。理由同 stoppingTaskIds：只用来去重，
 * 不驱动渲染 —— 服务端落完标记，卡片下一次 refresh 就换列了，没有值得画出来的中间态。
 */
const completingTaskIds = new Set<string>()

/**
 * 手动把这条任务标成「已完成」（卡片右下角的「完成」）。
 *
 * 看板列本来是纯执行事实推导的，这个入口补的是**只有人知道的两件事**：
 * 一条待处理的任务其实早在别处干完了；一条进行中的任务模型已经不说话了，
 * 用户比静默看门狗更早判断它干完了。
 *
 * 在跑的那张卡会**先弹确认框**，因为这一下不只是改个标记 —— 服务端会把这一轮一起停掉
 * （一张卡片不能既"已完成"又还在跑）。其余情况直接落标记，不弹：
 * 这个动作是可逆的（已完成列上那颗按钮当场变成「撤销」），
 * 给一个能撤销的动作加确认框，只会让"扫一遍看板、把干完的都收掉"变成一路点弹窗。
 *
 * 失败要把服务端的原话透出来：最典型的一条是"这个任务正在另一个 g ui 实例里执行"
 * （child 句柄只活在跑它的那个进程里，停不掉就别假装标成功）——
 * 吞成笼统的"标记失败"，用户会以为是按钮坏了。
 */
async function completeTask(t: BoardTask) {
  if (completingTaskIds.has(t.id)) return
  if (t.runningJobs > 0) {
    try {
      await ElMessageBox.confirm(
        $t('@WORKBENCH:这条任务还在执行，标记完成会同时把它停掉。已输出的内容会保留。'),
        $t('@WORKBENCH:标记为已完成'),
        {
          confirmButtonText: $t('@WORKBENCH:标记完成'),
          cancelButtonText: $t('@WORKBENCH:取消'),
          type: 'warning'
        }
      )
    } catch {
      return
    }
  }
  completingTaskIds.add(t.id)
  try {
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/done`, { method: 'POST' })
      .then(r => r.json()).catch(() => null)
    if (!res?.success) {
      ElMessage.error(res?.error || $t('@WORKBENCH:标记失败'))
      return
    }
    ElMessage.success($t('@WORKBENCH:已标记为已完成'))
    await refresh(true)
  } finally {
    completingTaskIds.delete(t.id)
  }
}

/**
 * 撤销手动标的完成标记（已完成列上那颗「撤销」），退回待处理。
 *
 * 不弹确认：它本身就是"点错了要退回来"的那一下，再拦一层就等于没得退。
 * 撤销之后回到哪一列由执行事实说了算 —— 所以这颗按钮只出现在**手动标进去**的卡片上
 * （服务端给的 manualDoneAt 只在标记决定列的时候才有值），
 * 自己跑完的任务上不会有它，那会是个点下去什么都不发生的假按钮。
 */
async function reopenTask(t: BoardTask) {
  if (completingTaskIds.has(t.id)) return
  completingTaskIds.add(t.id)
  try {
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/done`, { method: 'DELETE' })
      .then(r => r.json()).catch(() => null)
    if (!res?.success) {
      ElMessage.error(res?.error || $t('@WORKBENCH:撤销失败'))
      return
    }
    ElMessage.success($t('@WORKBENCH:已撤销完成标记'))
    await refresh(true)
  } finally {
    completingTaskIds.delete(t.id)
  }
}

/**
 * 把一个项目条目从工作台清单里移除（左栏「目录不存在」那行的删除按钮）。
 * 确认框在面板里弹（那是那一行的上下文），这里只负责发请求 + 说清结果。
 *
 * 成功提示一定要带上"任务还在"：用户按下这颗按钮时最怕顺手清了历史，
 * 而这个动作**确实**一条任务都没删 —— 不说出来，一次误操作就能毁掉对工具的信任。
 * 服务端把还挂在那个项目上的任务条数一并回传（keptTasks），这里原样讲给用户。
 *
 * 移除之后选中项会失效，watch(projects) 那条会自动退回「全部项目」，不用在这里管。
 */
async function onRemoveProject(p: ProjectSummary) {
  const { ok, keptTasks } = await removeProject(p.path)
  if (!ok) return
  ElMessage.success(keptTasks > 0
    ? $t('@WORKBENCH:已移除项目，{n} 条任务仍保留在「全部项目」下', { n: keptTasks })
    : $t('@WORKBENCH:已移除项目'))
  await refresh(true)
}

async function deleteTask(t: BoardTask) {
  const name = (t.title || '').trim() || $t('@WORKBENCH:未命名任务')
  try {
    await ElMessageBox.confirm(
      $t('@WORKBENCH:删除任务「{title}」？', { title: name }),
      $t('@WORKBENCH:确认'),
      { type: 'warning' }
    )
  } catch {
    return
  }
  const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}`, { method: 'DELETE' })
    .then(r => r.json()).catch(() => null)
  if (res && res.success === false) {
    ElMessage.error(res.error || $t('@WORKBENCH:删除失败'))
    return
  }
  await refresh(true)
}

/**
 * 把一条待处理任务移动到其他项目（卡片右键菜单 → POST /tasks/:id/move）。
 *
 * 为什么值得一个专门端点、不在编辑器保存里顺带改：projectPath 同时是**执行目录**
 * （resolveTaskRepoPath），编辑器"整 task 体提交"那条路刻意不动它（否则在 A 项目
 * 里编辑 B 项目的任务、保存一次就把它挪到 A 了），移动必须是一次显式动作。
 *
 * 不弹确认：这个动作可逆（再右键挪回来就行），而扫一遍看板重新归类时会连挪多条，
 * 每条一个确认框只会让人烦。失败透出服务端原话 —— 最典型的是"该任务正在执行,
 * 请先停止再移动"（在跑的任务换了项目，这一轮还在旧目录里跑）。
 *
 * 成功后 refresh(true)：卡片落到新项目归属；若当前按项目筛选，它从本视图消失
 * 也正是期望结果（去目标项目的筛选下能看到它）。
 */
async function moveTask(t: BoardTask, targetPath: string) {
  const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/move`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ projectPath: targetPath }),
  }).then(r => r.json()).catch(() => null)
  if (!res?.success) {
    ElMessage.error(res?.error || $t('@WORKBENCH:移动失败'))
    return
  }
  const name = projects.value.find(p => canonicalProjectPath(p.path) === canonicalProjectPath(targetPath))?.name
    || targetPath
  // warning = 这个任务已经有历史轮次，而它们是在原项目目录下跑的：工作目录一变，
  // 那些会话就续不上了（服务端 resumeGuard.js 的判据）。移动本身成功，所以用 warning
  // 而不是 error，同时把成功文案换成这句更有信息量的 —— 两条一起弹会互相盖掉。
  if (res.warning) ElMessage.warning(res.warning)
  else ElMessage.success($t('@WORKBENCH:已移动到「{name}」', { name }))
  await refresh(true)
}

/** 控制台组件实例：派发成功后才由它清掉草稿附件（失败要留着，让用户能重试） */
const consoleRef = ref<InstanceType<typeof OrchestratorConsole> | null>(null)

/**
 * 新建任务弹窗的默认项目：选中具体项目就是它，「全部项目」则用应用当前项目。
 * 这里可以有隐式默认值 —— 弹窗里有项目下拉，用户看得见、改得动，不在看板上直接生效。
 */
const defaultProjectPath = computed(
  () => selectedProject.value?.path || currentProjectPath.value
)

/**
 * 派发。projectPath 只在"选中了具体项目"时才非空（显式指定）；
 * 「全部项目」下它是空串，由服务端 targetResolver 按指令内容判断落点
 * （指令里点名 > 主 Agent 判断 > 默认项目）。前端不猜落点 ——
 * 猜出来的和真正执行的各说各话时，吃亏的是用户。
 *
 * 预设提示词同理：前端只说"这次带不带"，带哪一条由服务端按**落点项目**解析
 * （全局 + 该项目那条）—— 「全部项目」时前端根本不知道落点是谁。
 */
async function onDispatch(payload: {
  text: string; autoRun: boolean; attachments: Attachment[]
  projectPath: string; useDefaultPrompt: boolean
  executor: TaskExecutorId
  /** 本次派发用的模型（模型中心 m.model）；空串 = 跟随 CLI 自带模型（不注入模型中心网关） */
  model: string
  /** 本次派发是否把图片先转成文字描述（控制台按执行器给的默认值，可单次覆盖） */
  imageText: boolean
}) {
  const result = await dispatch({
    text: payload.text,
    projectPath: payload.projectPath,
    autoRun: payload.autoRun,
    attachments: payload.attachments,
    useDefaultPrompt: payload.useDefaultPrompt,
    executor: payload.executor,
    model: payload.model,
    imageText: payload.imageText,
  })
  // 失败（超长 / 目录不存在 / 落点判不出 / 网络错误）时**什么都不清**：
  // 正文与附件都留在输入框里让用户改一改再发。2026-09-29 之前正文是在 send()
  // 里 emit 完就清的，失败一次就白粘一遍。
  if (!result) return
  // 成功即可清：服务端此刻已把暂存文件搬进 `_task-{id}/`，前端留着这份记录只会指向失效路径
  consoleRef.value?.clearAttachments()
  consoleRef.value?.clearDraft()
  ElMessage.success(
    result.ran
      ? $t('@WORKBENCH:已派发并开始执行')
      : $t('@WORKBENCH:已派发（只建任务未执行）')
  )
  await refresh(true)
}

// ── 预设提示词设置弹窗 ──────────────────────────────────────────────
// 弹窗挂在看板这一层（不是控制台里）：它要用到项目清单与编排状态，而这两样
// 都在这儿 —— 控制台只发一个"打开设置"的信号。
const promptDialogOpen = ref(false)
const savingPrompt = ref(false)

/** 当前选中项目的那条提示词（没选中项目 / 没设过 = 空串） */
const selectedProjectPrompt = computed(() => {
  const key = selectedProject.value?.key
  if (!key) return ''
  return projectPrompts.value?.[key]?.prompt || ''
})

/**
 * 保存弹窗里的草稿。
 *
 * 两栏分别判断**是否真的改了**再各自发一次请求：只改项目提示词时不该顺手
 * 重写一遍全局那条（会让它的 updatedAt 无谓地跳动，也让"谁什么时候改的"失真）。
 */
async function onSavePromptDraft(payload: { globalPrompt: string; projectPrompt: string }) {
  if (savingPrompt.value) return
  const nextGlobal = payload.globalPrompt.trim()
  const nextProject = payload.projectPrompt.trim()
  const project = selectedProject.value

  savingPrompt.value = true
  try {
    let ok = true
    if (nextGlobal !== (defaultPrompt.value || '').trim()) {
      ok = await saveDefaultPrompt(nextGlobal)
    }
    if (ok && project && nextProject !== selectedProjectPrompt.value.trim()) {
      ok = await saveProjectPrompt(project.path, nextProject)
    }
    if (ok) promptDialogOpen.value = false
  } finally {
    savingPrompt.value = false
  }
}
</script>

<template>
  <div class="board" :style="boardStyle">
    <!-- 顶栏（标题「多项目编排台」+ 项目/任务/活跃/今日四项统计）2026-10-27 整块移除：
         用户反馈「上边这块没啥用，省得占地方」。左栏开合按钮随之搬进项目列表标题行
         （WorkbenchProjectPanel 的 .proj__fold-btn），收起态那枚落在看板标题行左侧
         （下面的 .board__fold-btn），保证任何状态下都能把左栏点回来。 -->
    <div ref="colsRef" class="board__cols" :class="{ 'is-resizing': dragging !== null }">
      <!-- 抽屉打开时的点击捕获层：点空白处收起。
           只在窄屏 + 打开时才 display:block（见媒体查询），宽屏下是个不占位的空 div。
           不加遮罩底色而是全透明 —— 只是为了接住点击，不是为了压暗看板；
           真要压暗就得处理深色主题下半透明背景叠不实的老问题（见 NOTES §2）。 -->
      <div
        class="board__scrim"
        :class="{ 'is-on': leftDrawerOpen }"
        aria-hidden="true"
        @click="leftDrawerOpen = false"
      />

      <aside
        class="board__left"
        :class="{ 'is-collapsed': leftHidden }"
        @keydown.esc="onLeftEsc"
      >
        <WorkbenchProjectPanel
          :projects="projects"
          :selected-key="selectedKey"
          :loading="loading"
          :collapsible="!leftHidden"
          @select="onSelectProject"
          @remove="onRemoveProject"
          @collapse="toggleLeft"
        />
      </aside>

      <!-- 左栏分隔条：左栏收起 / 窄屏抽屉模式下不占位（不渲染 / 媒体查询里 display:none） -->
      <div
        v-if="!leftHidden"
        class="board__splitter board__splitter--left"
        role="separator"
        aria-orientation="vertical"
        :title="$t('@WORKBENCH:拖动调整项目列表宽度，双击恢复默认')"
        @mousedown="onSplitterMouseDown('left', $event)"
        @dblclick="onSplitterDblClick('left')"
      />

      <main class="board__main">
        <div class="board__main-head">
          <!-- 左栏收起后这里是**唯一**的开合入口（顶栏已整块移除）：宽屏把常驻栏拉回来，
               窄屏把抽屉浮出来。展开态时这枚不渲染，入口在左栏标题行（.proj__fold-btn）。 -->
          <button
            v-if="leftHidden"
            type="button"
            class="board__icon-btn board__fold-btn"
            :title="$t('@WORKBENCH:展开项目列表')"
            :aria-label="$t('@WORKBENCH:展开项目列表')"
            :aria-expanded="false"
            @click="toggleLeft"
          >
            <!-- chevrons-right（Tabler icons，MIT）：与左栏那枚 chevrons-left 成对 -->
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
              <path d="M7 7l5 5l-5 5" />
              <path d="M13 7l5 5l-5 5" />
            </svg>
          </button>
          <!-- 项目图标槽：和左栏项目行、顶栏目录胶囊同一个形态契约 ——
               有 favicon 画 <img>，加载失败 / 没有就退回字形（folder / layout-grid，
               均已 Tabler 化）；「全部项目」没有单一项目可画，退回宫格字形。 -->
          <span class="board__project-icon-slot" aria-hidden="true">
            <img
              v-if="selectedProject && selectedProject.iconUrl && !isIconBroken(selectedProject.iconUrl)"
              class="board__project-icon-img"
              :src="selectedProject.iconUrl"
              alt=""
              @error="markIconFailed(selectedProject.iconUrl)"
            />
            <el-icon v-else class="board__project-icon-glyph">
              <!-- folder / layout-grid（Tabler icons，MIT）。2026-10-16 从 EP <Folder/>
                   <Grid/> 换 Tabler：这一行（槽 + 标题 + 视图切换 + 搜索）现在全部同族。
                   字形尺寸保持 16px（槽 24px，比槽小一档的"身份轻档"，不跟 32px 行看齐）。 -->
              <svg v-if="selectedProject" viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <path d="M5 4h4l3 3h7a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-14a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2" />
              </svg>
              <svg v-else viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <path d="M4 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
                <path d="M14 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
                <path d="M4 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
                <path d="M14 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
              </svg>
            </el-icon>
          </span>

          <div class="board__main-title">
            <h2 class="board__project-name">
              {{ selectedProject ? selectedProject.name : $t('@WORKBENCH:全部项目') }}
            </h2>
            <span v-if="selectedProject" class="board__project-path" :title="selectedProject.path">
              {{ selectedProject.path }}
            </span>
            <span v-else class="board__project-path">
              {{ $t('@WORKBENCH:共 {n} 个项目的任务', { n: projects.length }) }}
            </span>
          </div>
          <!-- 头部右侧动作区：视图切换 + 搜索。
               2026-10-16 从看板自己的工具条（原 .kb__toolbar）搬上来的 ——
               那一行原来只有一枚「80/82 任务完成」徽章（已去掉），
               位置正好，视图与筛选从此贴着项目名，不再单独占一行。
               形态收成图标：切换两枚（aria-label 说话），搜索默认只露一枚放大镜。 -->
          <div class="board__head-actions">
            <!--
              新建任务（2026-11-06）：入口从「待处理列末尾」搬到标题行。
              起因是待处理列有 0 条时整列会塌掉（WorkbenchKanban 的 columns），
              原先挂在列里的那个大虚线框入口跟着一起没了；而"一条待处理都没有"
              恰恰是最常见的状态 —— 没有这枚按钮，看板上就没有建任务的入口了。

              形态跟同排的视图切换 / 搜索一致：一枚 24px 图标，aria-label 与 title 说话。
              放在动作区最前（视图切换那一组之前）：它是**动作**，右边那两枚是显示方式，
              一串图标里新的东西贴在操作最顺手的一端。
            -->
            <button
              type="button"
              class="board__new-btn"
              :title="$t('@WORKBENCH:新建任务')"
              :aria-label="$t('@WORKBENCH:新建任务')"
              @click="onCreateClick"
            >
              <el-icon>
                <!-- plus（Tabler icons，MIT）：与同排的视图/搜索同一形状族（14/描边 2） -->
                <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                  <path d="M12 5l0 14" />
                  <path d="M5 12l14 0" />
                </svg>
              </el-icon>
            </button>
            <div
              class="board__view-switch"
              role="tablist"
              :aria-label="$t('@WORKBENCH:视图切换')"
            >
              <button
                type="button"
                role="tab"
                class="board__view-btn"
                :class="{ 'is-active': view === 'kanban' }"
                :aria-selected="view === 'kanban'"
                :aria-label="$t('@WORKBENCH:看板视图')"
                :title="$t('@WORKBENCH:看板视图')"
                @click="view = 'kanban'"
              >
                <el-icon>
                  <!-- layout-kanban（Tabler icons，MIT）。2026-10-16 从 EP <Grid/> 换 Tabler：
                       与同排的列表/搜索/左侧漏斗同族（EP 实心 vs Tabler 描边混排有"色差感"） -->
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M4 4l6 0" />
                    <path d="M14 4l6 0" />
                    <path d="M4 10a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v8a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2l0 -8" />
                    <path d="M14 10a2 2 0 0 1 2 -2h2a2 2 0 0 1 2 2v2a2 2 0 0 1 -2 2h-2a2 2 0 0 1 -2 -2l0 -2" />
                  </svg>
                </el-icon>
              </button>
              <button
                type="button"
                role="tab"
                class="board__view-btn"
                :class="{ 'is-active': view === 'list' }"
                :aria-selected="view === 'list'"
                :aria-label="$t('@WORKBENCH:列表视图')"
                :title="$t('@WORKBENCH:列表视图')"
                @click="view = 'list'"
              >
                <el-icon>
                  <!-- list（Tabler icons，MIT）：从 EP <Menu/> 换 Tabler -->
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M9 6l11 0" />
                    <path d="M9 12l11 0" />
                    <path d="M9 18l11 0" />
                    <path d="M5 6l0 .01" />
                    <path d="M5 12l0 .01" />
                    <path d="M5 18l0 .01" />
                  </svg>
                </el-icon>
              </button>
            </div>

            <div class="board__head-search" :class="{ 'is-open': searchOpen }">
              <span v-if="showSearchChip" class="board__search-chip">
                <span class="board__search-chip-text" :title="searchTerm">
                  {{ $t('@WORKBENCH:搜索 {q}', { q: searchTerm }) }}
                </span>
                <span
                  class="board__search-chip-count"
                  :aria-label="$t('@WORKBENCH:匹配 {n} / {total}', { n: searchMatchCount, total: visibleTasks.length })"
                >{{ searchMatchCount }} / {{ visibleTasks.length }}</span>
                <button
                  type="button"
                  class="board__search-chip-clear"
                  :aria-label="$t('@WORKBENCH:清空搜索')"
                  :title="$t('@WORKBENCH:清空搜索')"
                  @click="clearSearch"
                >×</button>
              </span>
              <input
                ref="searchInputRef"
                class="board__search-input"
                type="search"
                v-model="search"
                :placeholder="$t('@WORKBENCH:搜索任务标题或描述')"
                :aria-label="$t('@WORKBENCH:搜索任务标题或描述')"
                :tabindex="searchOpen ? undefined : -1"
                :aria-hidden="searchOpen ? undefined : 'true'"
                @blur="onSearchBlur"
                @keydown.esc="closeSearch"
              />
              <!-- mousedown.prevent：不让这一下先把输入框的焦点弄丢，
                   否则"点开 → 再点图标想收起"会变成 blur 收起 + click 又重新展开 -->
              <button
                type="button"
                class="board__search-btn"
                :aria-label="$t('@WORKBENCH:搜索任务标题或描述')"
                :title="$t('@WORKBENCH:搜索任务标题或描述')"
                @mousedown.prevent
                @click="toggleSearch"
              >
                <el-icon>
                  <!-- search（Tabler icons，MIT）：从 EP <Search/> 换 Tabler，与左栏项目列表
                       那枚同一形状（14/描边 2）—— 用户 2026-10-16 反馈「这个也改一下」 -->
                  <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                    <path d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" />
                    <path d="M21 21l-6 -6" />
                  </svg>
                </el-icon>
              </button>
            </div>
          </div>
        </div>

        <WorkbenchKanban
          :tasks="visibleTasks"
          :project-labels="projectLabels"
          :projects="projects"
          :task-percents="taskPercents"
          :show-project-label="!selectedProject"
          :opened-task-id="props.openedTaskId"
          v-model:view="view"
          v-model:search="search"
          @open-task="onOpenTask"
          @run-task="runTask"
          @stop-task="stopTask"
          @complete-task="completeTask"
          @reopen-task="reopenTask"
          @delete-task="deleteTask"
          @move-task="moveTask"
          @create-task="onCreateClick"
        />
      </main>

      <!-- 右栏分隔条：右栏收起 / 竖排（≤860）时不占位 -->
      <div
        v-if="!rightHidden && !isStacked"
        class="board__splitter board__splitter--right"
        role="separator"
        aria-orientation="vertical"
        :title="$t('@WORKBENCH:拖动调整主 Agent 控制台宽度，双击恢复默认')"
        @mousedown="onSplitterMouseDown('right', $event)"
        @dblclick="onSplitterDblClick('right')"
      />

      <OrchestratorConsole
        ref="consoleRef"
        :running="running"
        :selected-project="selectedProject"
        :dispatching="dispatching"
        :today-done="headerStats.todayDone"
        :collapsed="rightHidden"
        :default-prompt="defaultPrompt"
        :project-prompts="projectPrompts"
        :reports="reports"
        :report-interval-ms="reportIntervalMs"
        :generating-report="generatingReport"
        :max-instruction-chars="maxInstructionChars"
        @toggle-collapse="toggleRight"
        @dispatch="onDispatch"
        @generate-report="generateReport"
        @set-report-interval="setReportInterval"
        @open-prompt-settings="promptDialogOpen = true"
        @locate-task="emit('locate-task', $event)"
      />
    </div>

    <!-- 派发预设提示词：全局一条 + 选中项目一条，写完即生效于之后的派发 -->
    <WorkbenchDefaultPromptDialog
      v-model="promptDialogOpen"
      :default-prompt="defaultPrompt"
      :project-path="selectedProject?.path || ''"
      :project-name="selectedProject?.name || ''"
      :project-prompt="selectedProjectPrompt"
      :saving="savingPrompt"
      @save="onSavePromptDraft"
    />

  </div>
</template>

<style scoped>
.board {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-container);
  color: var(--text-primary);
  /* 两侧栏宽度的**唯一出处**。右栏（OrchestratorConsole 的 .oc）读同一个变量，
     所以调窄屏宽度只改这里，不用 :deep 进子组件压它的 width。
     下面三档媒体查询就是"越窄越收紧"的全部内容。
     这两个值只在**用户没手动拖过分隔条**时生效（拖过就由 .board 上的内联变量接管）。 */
  --wb-left-w: 264px;
  --wb-right-w: 360px;
}

/*
  顶栏（.board__top / .board__brand / .board__title / .board__stats / .board__stat）
  2026-10-27 整块删除：标题与四项统计用户判定为「没啥用、占地方」，那块 52px 高度
  让给看板。统计里唯一还在用的 todayDone 仍由 headerStats 递给右栏控制台
  （见 OrchestratorConsole 的 today-done prop），所以 computed 保留。
*/

/* 图标按钮只变颜色，不加底色/边框 */
.board__icon-btn {
  position: relative;
  border: none;
  background: transparent;
  color: var(--text-meta);
  width: 26px;
  height: 26px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-md);
  cursor: pointer;
  font-size: var(--font-size-base);
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：26px 方块 → 命中区扩到 --hit-target-min（28px），视觉不变 */
.board__icon-btn::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.board__icon-btn:hover { color: var(--color-primary); background: var(--bg-subtle-hover); }
.board__icon-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* 点击捕获层默认不占位，只在窄屏 + 抽屉打开时 display:block（规则在下面的媒体查询里）。 */
.board__scrim { display: none; }

/* 左栏开合按钮（.board__fold-btn）没有自有样式，靠 .board__icon-btn 兜底。
   2026-10-27 起它只出现在**收起态**（看板标题行最左），展开态的同类按钮在左栏
   标题行（WorkbenchProjectPanel 的 .proj__fold-btn）—— 两处同名类名，
   任何时刻只渲染一枚，验证脚本靠 .board__fold-btn 定位，不要删。 */

/* ── 三栏 ───────────────────────────────────────────── */
.board__cols {
  display: flex;
  flex: 1 1 auto;
  min-height: 0;
  /* 窄屏左栏要改成浮在看板上方的抽屉，这里当它的定位锚点（见媒体查询） */
  position: relative;
}
.board__left {
  display: flex;
  flex-direction: column;
  width: var(--wb-left-w);
  flex-shrink: 0;
  min-height: 0;
  background: var(--bg-panel);
}

/* 两侧栏的分隔条：5px 命中区，常态隐形，hover / 拖动时亮出 1px 主线提示可拖。
   和 WorkbenchView 的 .wb-splitter 同款 —— 宽度不改自己的布局之外的东西，
   拖动时实时改的是 .board 上的 --wb-left-w / --wb-right-w。 */
.board__splitter {
  flex: 0 0 5px;
  position: relative;
  z-index: 5;
  cursor: var(--cursor-col-resize);
  touch-action: none;
}
.board__splitter::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 2px;
  width: 1px;
  background: transparent;
  transition: background var(--transition-fast) var(--ease-custom);
}
.board__splitter:hover::after,
.board__splitter:active::after,
.board__cols.is-resizing .board__splitter::after {
  background: var(--color-primary);
}

.board__main {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-width: 0;
  min-height: 0;
  background: var(--surface-canvas);
}
.board__main-head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 11px 16px;
  flex-shrink: 0;
  min-width: 0;
  background: var(--bg-container);
}
/* ── 头部那枚项目图标 ─────────────────────────────────────────────────
   24px 槽：这一行只有一行字（项目名 + 路径 + 计数），槽跨不了两行，
   所以不能照搬左栏那个跨两行文字的 32px —— 那会把头部顶高、和下面的看板列头抢空间。
   也不再缩到顶栏目录胶囊的 20px：这里是内容区的标题行，项目名是 14px，
   20px 的图标压不住它，读起来像"顺带画的一枚小图"。
   字形兜底比槽小一档（16px）：没有图标这件事本身该更轻，别撑满 24px。 */
.board__project-icon-slot {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
}
/* 图标本身铺满那个槽。contain 而非 cover：各家 favicon 长宽比不一，裁掉一边更难看；
   极淡的底兜住"深色字形 + 透明背景"的图标（深色主题下会整个糊掉）。 */
.board__project-icon-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  -webkit-user-drag: none;
}
.board__project-icon-glyph {
  font-size: var(--font-size-lg);
  color: var(--text-meta);
}
.board__main-title {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
  flex: 1;
}
.board__project-name {
  margin: 0;
  /* 2026-12-25 字号阶梯：页面级标题 16 → 20，与项目管理 / 远程仓库 / 监控统一 */
  font-size: var(--font-size-xl);
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
  flex-shrink: 0;
}
.board__project-path {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

/* ══ 头部右侧动作区（新建 + 视图切换 + 搜索） ════════════════════════
   2026-10-16 从看板自己的工具条（原 WorkbenchKanban 的 .kb__toolbar）搬上来。
   那一行原来只有一枚「80/82 任务完成」徽章（用户要求去掉），位置正好。
   形态收成图标：切换两枚、搜索默认一枚 —— 标题行是"这是哪个项目"的
   地方，不是操作台，常驻一排文字按钮和一整个搜索框都太吵。
   2026-11-06 又加了最前面那枚「+」（新建任务），理由见模板里那段。
   展开的搜索框向左挤，项目名 / 路径可压缩（.board__main-title 有
   flex:1 + min-width:0，路径自己会省略号），actions 本身永不缩。 */
.board__head-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  min-width: 0;
  flex-wrap: nowrap;
}
.board__new-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  background: var(--btn-primary-bg);
  color: var(--color-white);
  border-radius: var(--radius-md);
  cursor: pointer;
  flex-shrink: 0;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
.board__new-btn .el-icon { font-size: var(--font-size-base); }
.board__new-btn:hover { background: var(--btn-primary-hover-bg); }
.board__new-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.board__view-switch {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 3px;
  border-radius: var(--radius-lg);
  background: var(--bg-subtle);
  flex-shrink: 0;
}
/* 24px 一枚：与标题行那枚 24px 项目图标同槽同高，整行不抬高。
   aria-label / title 说话 —— 图标没有文字，读屏和悬停提示都靠它。 */
.board__view-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
  color: var(--text-secondary);
  border-radius: var(--radius-base);
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom), color var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：24px 切换按钮 → 命中区扩到 28px（两枚 gap 2px，重叠区由后一枚接管） */
.board__view-btn::after,
.board__search-btn::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.board__view-btn .el-icon { font-size: var(--font-size-base); }
.board__view-btn:hover { color: var(--text-primary); }
.board__view-btn.is-active {
  background: var(--surface-elevated);
  box-shadow: var(--shadow-card-rest);
  color: var(--color-primary);
}
/* 搜索：图标按钮常驻，输入框默认 width:0 收在按钮左边，点一下才展开。
   过渡同时管 width / padding / border-color —— border-width 也过渡，
   否则 0 宽那一瞬会闪一道边框。 */
.board__head-search {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  flex-shrink: 0;
}
/* 收起态仍生效的搜索：弱文字 chip，跟现有 chip 同一套底色/圆角，不加边框 */
.board__search-chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 4px 0 8px;
  max-width: 220px;
  border-radius: var(--radius-base);
  background: var(--bg-subtle);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  line-height: 1;
}
.board__search-chip-text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.board__search-chip-count {
  flex-shrink: 0;
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
.board__search-chip-clear {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-base);
  line-height: 1;
  cursor: pointer;
  flex-shrink: 0;
}
.board__search-chip-clear:hover { color: var(--color-primary); background: var(--bg-subtle-hover); }
.board__search-chip-clear:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.board__search-input {
  width: 0;
  height: 24px;
  padding: 0;
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  background: var(--input-bg);
  border: 1px solid transparent;
  border-width: 0;
  border-radius: var(--radius-md);
  outline: none;
  opacity: 0;
  pointer-events: none;
  caret-color: var(--color-primary);
  transition:
    width var(--transition-base) var(--ease-custom),
    padding var(--transition-base) var(--ease-custom),
    border-width var(--transition-base) var(--ease-custom),
    border-color var(--transition-fast) var(--ease-custom),
    opacity var(--transition-fast) var(--ease-custom);
}
.board__head-search.is-open .board__search-input {
  width: 200px;
  padding: 0 8px;
  border-width: 1px;
  border-color: var(--input-border);
  opacity: 1;
  pointer-events: auto;
}
.board__head-search.is-open .board__search-input:hover:not(:focus) { border-color: var(--input-border-hover); }
.board__search-input:focus {
  border-color: var(--color-primary);
  box-shadow: var(--focus-ring-soft);
}
.board__search-input::placeholder { color: var(--text-meta); }
/* 展开时放大镜染主色：它现在是"这一片正在筛"的开关，不只是颗图标 */
.board__head-search.is-open .board__search-btn { color: var(--color-primary); }
.board__search-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  border: none;
  background: transparent;
  color: var(--text-meta);
  border-radius: var(--radius-base);
  cursor: pointer;
  flex-shrink: 0;
  transition: color var(--transition-fast) var(--ease-custom);
}
.board__search-btn .el-icon { font-size: var(--font-size-base); }
.board__search-btn:hover { color: var(--text-primary); }

/* ══ 响应式 ══════════════════════════════════════════════════════════
   下面这些是**默认值**：用户没拖过分隔条时（layout 里是 null，一个内联变量都不写）
   完全由它们决定；拖过一次就由 .board 上的内联 --wb-*-w 接管，这里不再插手。

   默认值按"看板还剩多少"倒推，而不是拍脑袋的整数：
     1440  两侧各收一点，还够看
     1180  再收，左栏到 200px 是项目名还能认出来的下限
     1024  左栏改成抽屉（能收起来才是真的省下 200px）
      860  竖排       → 看板与右栏上下叠，各自占满宽度

   右栏默认比左栏宽一档（360 vs 264）：它是派发指令的地方，输入区越宽越好写。
   ══════════════════════════════════════════════════════════════════ */
@media (max-width: 1440px) {
  .board { --wb-left-w: 224px; --wb-right-w: 320px; }
}
@media (max-width: 1180px) {
  .board { --wb-left-w: 200px; --wb-right-w: 280px; }
}

/* 宽屏（>1024）：左栏是常驻一栏，可以手动折叠成 0 宽。
   折叠只改宽度、不销毁内容 —— 展开回来滚动位置和筛选状态都还在。
   过渡跟着折叠走；拖动分隔条时挂 .is-resizing 关掉它（否则宽度追不上鼠标）。 */
@media (min-width: 1025px) {
  .board__left {
    transition: width var(--transition-base) var(--ease-custom);
  }
  .board__left.is-collapsed {
    width: 0;
    /* 折叠态的子树还占着 200+px 的内容宽度，不裁掉会把看板顶出去 */
    overflow: hidden;
  }
  .board__cols.is-resizing .board__left { transition: none; }
}

/* 左栏改成抽屉：绝对定位浮在看板上方，用 transform 收起（保留过渡）。
   ⚠️ 底色用 --bg-container 而不是 --bg-panel：深色主题的 --bg-panel-dark 是半透明的，
   浮层用它会在看板文字上透出底下的字（同 NOTES §2 那个坑）。 */
@media (max-width: 1024px) {
  /* 抽屉是浮层、不吃看板宽度，横着拖它没有意义 —— 分隔条整个撤掉 */
  .board__splitter--left { display: none; }

  .board__left {
    position: absolute;
    left: 0;
    top: 0;
    bottom: 0;
    z-index: 20;
    width: min(var(--wb-left-w), 86vw);
    background: var(--bg-container);
    border-right: 1px solid var(--border-color);
    box-shadow: var(--dialog-shadow);
    transition: transform var(--transition-base) var(--ease-custom);
  }
  .board__left.is-collapsed {
    transform: translateX(-100%);
    /* 收起后必须断掉命中测试，否则它会隔着 86vw 宽的一条透明区域继续吞点击 */
    pointer-events: none;
  }

  .board__scrim.is-on {
    display: block;
    position: absolute;
    inset: 0;
    z-index: 15;
  }
}

/* 手机宽度：主 Agent 控制台在上、看板在下，整块纵向滚动。
   顺序反过来是刻意的：竖排时看板三列摞起来有一万多像素（120 张卡实测 1.25 万），
   控制台落在它后面就够不着了 —— 而小屏上真正要看的正是报告与派发。
   控制台自带 min-height（见 OrchestratorConsole 的 order: -1 那条），
   展开后不用先滚动定位就能点到输入框和派发按钮。 */
@media (max-width: 860px) {
  .board { --wb-right-w: 100%; }
  /* 右栏铺满一整块，没有"收窄"这个方向可拖 */
  .board__splitter--right { display: none; }
  .board__cols {
    flex-direction: column;
    overflow-y: auto;
  }
  /* 控制台的 order 是 -1（见 OrchestratorConsole 的同名媒体查询），这里给它留个记号：
     看板保持 0，两者谁前谁后由那条决定 */
  .board__main {
    flex: 0 0 auto;
    min-height: 72vh;
  }
}
</style>
