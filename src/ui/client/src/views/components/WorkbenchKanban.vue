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
  多项目编排台 · 中栏：任务看板。

  关于「列」的一处重要克制：这四列是**推导出来的阶段**，不是可拖拽的状态字段。
  待处理/进行中/已完成 全部由执行事实推出（后端 deriveTaskColumn）：
  有 job 在跑就是进行中、最近一条 job 跑完才是已完成……
  所以卡片不支持拖动换列——拖过去也没有对应的写操作可做，
  与其做一个拖了就弹回去的假交互，不如让动作落在「执行 / 查看详情」这两个真按钮上。

  「手动标完成」是 2026-10-01 补的，它是上面那句话唯一的例外，而且不违反它的理由：
  推导不出来的是**两件只有人知道的事** —— 一条待在「待处理」里的任务其实早在别处干完了；
  一条「进行中」的任务模型已经不说话了，用户比静默看门狗更早判断它干完了。
  这两件事有对应的写操作（后端 POST/DELETE /tasks/:id/done，落到 task.manualDoneAt），
  所以卡片右下角给了一颗真按钮（.kb-card__btn--done），而不是让它去拖列。
  列本身仍然是推导的：撤销标记之后回到哪一列，还是执行事实说了算。

  点卡片 = 直接进任务编辑器（open-task）：编辑器是"浮在看板之上的弹窗"，
  关掉就回到原来的位置和筛选，本身就不会丢上下文。
  （曾经这里先弹一个只读详情弹窗、再从里面点「打开编辑器」——那多出来的一跳，
   在编辑器还是独立页面时是为了保住看板位置；编辑器改成弹窗之后这个理由就不成立了，
   2026-09-20 去掉。执行 / 停止 / 删除仍然留在卡片上，扫全局时就地处理的路子没变。
   其中「停止」是 2026-09-30 补的：一条任务卡了半小时，用户在看板上看着它转，
   想停却只能点进编辑器翻到那一栏 —— 「就地处理」在"任务正在跑"这个最需要它的场景上恰恰是缺的。）

  工具条（视图切换 + 搜索）2026-10-16 整体搬到看板头部标题行
  （WorkbenchBoard 的 .board__main-head 右侧）：那一行原本只有
  「80/82 任务完成」一枚统计徽章，去掉它之后位置正好，视图与筛选
  从此贴着项目名，不用再单独占一行。形态也收成图标：
  视图切换只留两枚图标（看板 / 列表，aria-label 说话），
  搜索默认只显示一枚放大镜，点开才展开输入框。
  view / search 的状态随之**上移到上层**（props 下发 + update 事件），
  持久化 key（wb.boardView.v1）也在上层 —— 本组件只管按 props 画。

  搜索框原来并排的「仅看报错」勾选框 2026-09-29 去掉——
  "哪条任务报过错"卡片自己就有标记（.kb-card.has-error + 小红点），
  真要筛也就少数几次，为此常驻一个勾选框占着工具条不划算。

  列表视图 2026-09-30 补上时间列并改成最新的在最上边。此前它有两处对不上：
  一是「状态 / 时间」两列其实从没露过面（表格被 nowrap 正文撑到横向溢出，
  两列被推出可视区，DOM 里量得到、屏幕上什么都没有 —— 详见 .kb-table 的注释），
  二是那列时间用的是 `updatedAt || createdAt`，撑不起排序：执行完成只写 jobs.json，
  tasks.json 里的 updatedAt 一直停在创建/编辑时刻，于是十几行全是同一个时间。
  现在时间列与排序键都统一到 cardTime（与看板卡片同一口径），排序键 = 显示键。

  被点开过的那张卡片（.kb-card.is-opened，id 由上层给的 openedTaskId）现在只剩 aria-current：
  2026-10-30 之前它挂了一圈主色**左侧 3px 竖条**，用户看了说「这卡片不要左边框」，
  竖条整个撤掉了（连同进行中 / 出错那两条同款，见 .kb-card.has-error 那段）。
  它曾经连 hover 一起取消（操作组不浮出、卡片不抬升、正文不渐隐，2026-09-30 加的），
  2026-10-05 撤掉了 —— 那条规则真实的效果只有「关掉编辑器之后这张卡片整整一个会话
  都不再响应 hover，而点一下（拿到焦点）又能让它冒出来」，见 .kb-card__actions 那段。
-->
<script setup lang="ts">
import { computed, inject, nextTick, onBeforeUnmount, onMounted, ref, watch, type Ref } from 'vue'
import { $t } from '@/lang/static'
import TaskExecutorIcon from '@/components/TaskExecutorIcon.vue'
import WorkbenchTaskMoveMenu from './WorkbenchTaskMoveMenu.vue'
import type { BoardImage, BoardTask, ProjectSummary, TaskColumn } from '@/types/workbench'
import { taskExecutorName, type TaskExecutorId } from '@/utils/taskExecutor'
import { projectTagStyle } from '@/utils/projectTag'
import { formatDurationMs, relativeTimeFromIso } from '@/utils/relativeTime'
import { taskDoneAt, taskDurationBody, taskLiveText, taskSpentText, taskTimeIso, taskTimeTitle } from '@/utils/taskTime'
import { REPORT_PERCENT_HINT_KEY, REPORT_PERCENT_LABEL_KEY, reportSilentMs } from '@/utils/progressReport'

const props = defineProps<{
  tasks: BoardTask[]
  /** 项目列表（左栏）里的项目 key → 显示名，供「全部项目」视图在卡片上标出归属 */
  projectLabels: Record<string, string>
  /**
   * 全量项目清单（与左栏同源）：右键「移动到其他项目」的候选。
   * 看板不自己探测项目，这里给什么就列什么。
   */
  projects: ProjectSummary[]
  /**
   * 「这条任务现在几成」：任务 id → 百分比（0–100）。
   *
   * 只有**正在跑、且最近一份进度报告里提到它**的任务才在这张表里（其余键不存在）。
   * 报告与看板任务来自两个接口，配对（按 jobId，老记录退回 taskId）在上层一处做完
   * （WorkbenchBoard 的 taskPercents → utils/progressReport 的 taskPercentIndex）——
   * 卡片这里只管画，不自己再对一遍，免得两处口径慢慢分叉。
   */
  taskPercents?: Record<string, number>
  showProjectLabel: boolean
  /**
   * 当前视图：'kanban' 三列看板 / 'list' 表格。
   * 2026-10-16 起由上层（WorkbenchBoard 的 board__main-head）掌管并持久化
   * （wb.boardView.v1），这里只按它渲染 —— 工具条搬上去之后切换钮不在本组件里。
   */
  view: 'kanban' | 'list'
  /**
   * 搜索词（标题 + 描述的包含匹配）。同样由上层掌管：搜索框是头部那枚
   * 「点开展开」的放大镜，展开态留在上层，本组件只负责按词过滤。
   */
  search: string
  /**
   * 用户从看板上点开过的任务 id（null = 还没点开过任何一条）。
   * 只用来给那张卡片挂一枚「你最后点开的是这条」的标记，与 hover 无关 —— 见文件头那段说明。
   * 刻意**不**复用上层的 selectedTaskId：它在首次加载时就会自动落到某条任务上
   * （applyRestoredSelection），拿它当"点开过"会让一张从没被碰过的卡片莫名戴上标记。
   */
  openedTaskId: string | null
}>()

const emit = defineEmits<{
  /** 打开任务编辑器（上层把编辑器弹窗顶起来，不换页） */
  'open-task': [task: BoardTask]
  'run-task': [task: BoardTask]
  /** 停止这条任务正在跑的那一轮（与编辑器的「停止」同一个接口，确认弹窗也在上层统一） */
  'stop-task': [task: BoardTask]
  /** 手动把这条任务标成「已完成」（在跑的会连这一轮一起停掉，代价说明在上层） */
  'complete-task': [task: BoardTask]
  /** 撤销手动标的完成标记，退回待处理 */
  'reopen-task': [task: BoardTask]
  'delete-task': [task: BoardTask]
  /** 把这条待处理任务移动到另一个项目（卡片右键菜单；上层发 /move 并刷新看板） */
  'move-task': [task: BoardTask, targetPath: string]
  'create-task': []
  /** 视图切换（v-model:view）：持久化与图标切换钮都在上层 */
  'update:view': [view: 'kanban' | 'list']
  /** 搜索词变更（v-model:search）：输入框的展开态留在上层 */
  'update:search': [search: string]
}>()

const COLUMNS: { key: TaskColumn; labelKey: string }[] = [
  { key: 'todo', labelKey: '@WORKBENCH:待处理' },
  { key: 'doing', labelKey: '@WORKBENCH:进行中' },
  { key: 'done', labelKey: '@WORKBENCH:已完成' },
]

/**
 * 卡片右键菜单（「移动到其他项目」）的状态。
 *
 * 只对**待处理**列开放：那一列是"还没开始、可以重新安排归属"的收件箱；
 * 进行中的任务可能正跑着（后端 /move 也会拒），已完成的是历史。
 * DOM 里只有一份菜单（teleport 到 body、fixed 定位），不随卡片数量增长。
 */
const moveMenu = ref<{ visible: boolean; x: number; y: number; task: BoardTask | null }>(
  { visible: false, x: 0, y: 0, task: null }
)

function onCardContextMenu(t: BoardTask, column: TaskColumn, evt: MouseEvent) {
  if (column !== 'todo') return
  // 只拦待处理列的默认菜单；其余列照旧弹浏览器原生的（那里没有可移动的语义）
  evt.preventDefault()
  moveMenu.value = { visible: true, x: evt.clientX, y: evt.clientY, task: t }
}

function onMoveToProject(targetPath: string) {
  const t = moveMenu.value.task
  moveMenu.value = { ...moveMenu.value, visible: false }
  if (t) emit('move-task', t, targetPath)
}

const filtered = computed(() => {
  const q = props.search.trim().toLowerCase()
  return props.tasks.filter(t => {
    if (!q) return true
    return (t.title || '').toLowerCase().includes(q) || (t.desc || '').toLowerCase().includes(q)
  })
})

/**
 * 已完成列默认只铺最近这些张，更早的收在一枚按钮后面。
 * 实测满载态（159 条完成记录）是约 20 屏的滚动，而这一列要回答的问题只有一个：
 * 「我刚干完的是什么」—— 按完成时间倒序，最近 30 条已经覆盖这个问题。
 * 不是分页：点一次是"再多给我一点"，不打断当前滚动位置。
 */
const DONE_PAGE = 30
const doneLimit = ref(DONE_PAGE)
/* 只跟着**搜索词**重置，不跟着 tasks 重置：tasks 每 5s 轮询换一次数组身份，
   跟着它重置会让用户点开的「显示更早的」在 5 秒内自己缩回去。 */
watch(() => props.search, () => { doneLimit.value = DONE_PAGE })

const columns = computed(() => {
  const raw = COLUMNS.map(c => {
    let all = c.key === 'done'
      ? filtered.value.filter(t => t.column === c.key).sort(byDoneAtDesc)
      : c.key === 'todo'
        // 待处理列：正常待办在前、已取消沉底（同状态内保持 tasks.json 原序）。
        // 不改变列归属 —— 列仍由服务端 deriveTaskColumn 推导，这里只排展示顺序。
        ? sortTodoTasks(filtered.value.filter(t => t.column === c.key))
        : filtered.value.filter(t => t.column === c.key)
    return { ...c, all }
  })
  /* 空列**宽度归零、整个不展示**，有内容了再展开。
     上一轮做的是"收成 58px 竖排轨道条"，实测那条竖排色带在整屏里反而最扎眼，
     而且 58×1030 的面积照旧是占着的 —— 归零才是真的把宽度让出来。
     ① 待处理列 2026-11-06 起**也塌**。它以前是例外（末尾常驻「新建任务」，
        塌了看板上就没有建任务的入口），代价是"一条待处理都没有"时左边仍占着
        三分之一屏、里面只有一个虚线空框 —— 而这恰恰是最常见的状态。
        现在新建入口搬到标题行（WorkbenchBoard 的 .board__new-btn），列本身
        回到跟另两列同一条规则：没有卡片就不占位。
     ② 三列都空时不塌：那是"刚清空 / 搜索没命中"的过渡态，一屏三列全不见会像坏了
        （那种时候待处理列里的「新建任务」正好兼任整个空板的入口）。 */
  const anyContent = raw.some(c => c.all.length > 0)
  return raw.map(c => ({
    key: c.key,
    labelKey: c.labelKey,
    total: c.all.length,
    hidden: c.key === 'done' ? Math.max(0, c.all.length - doneLimit.value) : 0,
    tasks: c.key === 'done' ? c.all.slice(0, doneLimit.value) : c.all,
    collapsed: anyContent && c.all.length === 0,
  }))
})

/**
 * 列轨道：一列一条轨道，空列给 0fr。
 *
 * 为什么是 `minmax(0, 0fr)` 而不是 `0px`：**0fr ↔ 1fr 之间 Chromium 会插值**，
 * 所以 `.kb__columns` 上那条 `transition: grid-template-columns` 能真的动起来；
 * 写成 `0px` 就跨了轨道类型（定长 ↔ fr），不插值 → 直接跳变，过渡动画等于没有。
 * min 显式写 0 是必须的：默认的 automatic minimum size 会被列里的内容撑住，塌不到 0。
 *
 * 写死在 CSS 里的 `repeat(4, ...)` 在去掉「评审中」之后留了一条**空轨道**——
 * 三条列各占 1/4，剩下 1/4 全白，正是"评审列占了很大面积"观感的来源。
 * 这里用内联样式取值（而不是改 CSS 里的数字），增删列时不用再记得改 CSS。
 * 窄屏堆叠走的是 @media 改 `display`（不是改轨道数），所以不会被内联样式压住。
 */
const columnsStyle = computed(() => ({
  gridTemplateColumns: columns.value
    .map(c => (c.collapsed ? 'minmax(0, 0fr)' : 'minmax(0, 1fr)'))
    .join(' '),
}))

/**
 * 首屏不播折叠动画。
 * 列的开合是**数据到了才定的**：第一帧还没任务，三列都是 1fr，数据一落就有一条塌下去 ——
 * 开屏抖动一下看着像故障。等第一次绘制之后再打开过渡（两帧 rAF：第一帧让浏览器
 * 用初始样式完成布局，第二帧改 class 才有得可过渡）。
 */
const animateCollapse = ref(false)
onMounted(() => {
  requestAnimationFrame(() => requestAnimationFrame(() => { animateCollapse.value = true }))
})

/**
 * 定位请求（上层 WorkbenchView provide 的响应式信号）：{ taskId, nonce }。
 *
 * 为什么不能只靠 props.openedTaskId 的变化触发：同一张卡连续点两次「定位」，
 * openedTaskId 的值没变，watch 不会跑第二次，用户会觉得按钮坏了。
 * 所以上层每次点击都递增 nonce，这里按 nonce 触发；没注入时（单测 / 旧挂法）
 * 退回到监听 openedTaskId 的变化，保持原有行为。
 */
const WORKBENCH_LOCATE_KEY = 'wb:locate-request'
const locateRequest = inject<Ref<{ taskId: string; nonce: number } | null> | null>(WORKBENCH_LOCATE_KEY, null)

const kbRoot = ref<HTMLElement | null>(null)
const LOCATE_FLASH_MS = 900
const locateHiddenId = ref<string | null>(null)
const locateFlashId = ref<string | null>(null)
let locateFlashTimer: ReturnType<typeof setTimeout> | null = null
let locateSeq = 0

function clearLocateFlash() {
  if (locateFlashTimer !== null) { clearTimeout(locateFlashTimer); locateFlashTimer = null }
  locateFlashId.value = null
}

/**
 * 执行一次定位：先确认目标在数据里、没被搜索过滤；已完成列目标在分页之外时先展开；
 * 等 DOM 落地后再滚动到视口中间，并短暂高亮。
 *
 * 连续定位同一张可见卡：先摘掉高亮类，等一帧再加回，保证每次点击都能重新触发高亮。
 * 目标被当前搜索过滤掉时不再静默退出 —— 挂起 locateHiddenId，模板里给紧凑提示行，
 * 由「清除筛选并定位」清掉搜索后再走同一套滚动逻辑。
 */
async function runLocate(taskId: string): Promise<void> {
  if (!props.tasks.some(t => t.id === taskId)) {
    // 不在当前看板数据里（多半被外层项目筛选挡掉，由上层给提示），这里不假装定位成功
    locateHiddenId.value = null
    clearLocateFlash()
    return
  }
  if (!filtered.value.some(t => t.id === taskId)) {
    locateHiddenId.value = taskId
    clearLocateFlash()
    return
  }
  locateHiddenId.value = null
  // 已完成列默认只铺最近 DONE_PAGE 条：目标在被折叠的更早记录里时先展开到包含它
  if (props.view === 'kanban') {
    const target = filtered.value.find(t => t.id === taskId)!
    if (target.column === 'done') {
      const doneList = filtered.value.filter(t => t.column === 'done').sort(byDoneAtDesc)
      const idx = doneList.findIndex(t => t.id === taskId)
      if (idx >= doneLimit.value) {
        doneLimit.value = Math.ceil((idx + 1) / DONE_PAGE) * DONE_PAGE
      }
    }
  }
  const seq = ++locateSeq
  clearLocateFlash()
  await nextTick()
  if (seq !== locateSeq) return
  const selector = props.view === 'kanban'
    ? `.kb-card[data-task-id="${taskId}"]`
    : `.kb-table__row[data-task-id="${taskId}"]`
  const el = kbRoot.value?.querySelector<HTMLElement>(selector)
  if (!el) return
  el.scrollIntoView({ block: 'center', behavior: 'smooth' })
  locateFlashId.value = taskId
  locateFlashTimer = setTimeout(() => {
    if (locateSeq === seq) clearLocateFlash()
  }, LOCATE_FLASH_MS)
}

/** 提示行上的「清除筛选并定位」：清掉搜索（v-model:search）后重新定位同一张卡 */
async function clearFilterAndLocate() {
  const id = locateHiddenId.value
  if (!id) return
  emit('update:search', '')
  await nextTick()
  await runLocate(id)
}

// 用户自己清掉搜索后，之前"被筛选隐藏"的定位提示不该继续挂着
watch(() => props.search, () => {
  if (locateHiddenId.value && filtered.value.some(t => t.id === locateHiddenId.value)) {
    locateHiddenId.value = null
  }
})

if (locateRequest) {
  watch(() => locateRequest.value?.nonce, () => {
    const req = locateRequest.value
    if (req) void runLocate(req.taskId)
  })
} else {
  watch(() => props.openedTaskId, (id) => {
    if (id) void runLocate(id)
  })
}

onBeforeUnmount(clearLocateFlash)

/**
 * 「已完成」列要回答的是"我刚干完的是什么"，所以按**完成时间**倒序，最新完成的在最上边。
 * 另两列不动：待处理/进行中沿用 tasks.json 的顺序（= 创建顺序），那里"先来后到"更有意义。
 *
 * 排序键刻意和卡片上显示的时间是同一个值（见 cardTime）——
 * 拿 A 排、显示 B 的话，用户看到的会是一列时间乱跳的卡片，看着就像没排过。
 * 回退链：手动完成标记 → 最近一条 job 的结束时间 → updatedAt → createdAt
 * （实现与理由在 utils/taskTime.ts 的 taskDoneAt —— 与卡片、弹窗细栏同一份）。
 * 手动标记排在最前：手动收掉的任务往往**没有**"跑完的时刻"（最近一条 job 可能是
 * 三天前那次报错），拿它当完成时间，用户刚点完完成、卡片上写着「3 天前」，
 * 排序也会把它沉到底下 —— 而他刚做的那件事本该在最上面。
 * 更后面两级是给"没有 job 记录却进了已完成列"的任务兜底的
 * （例如完成任务后执行记录被清空），它们的完成时刻只能退到最后一次被改动的时刻。
 */
function doneAt(t: BoardTask): string {
  return taskDoneAt(t)
}

function byDoneAtDesc(a: BoardTask, b: BoardTask): number {
  // ISO 字符串直接字典序比较即可（与后端 laterOf 同一口径）
  return doneAt(b).localeCompare(doneAt(a))
}

/** 待处理列里「最近一次执行已取消」的卡：沉到该列末尾并整体弱化（hover 恢复） */
function isCancelledTodo(t: BoardTask): boolean {
  return t.column === 'todo' && t.lastJobStatus === 'cancelled'
}

/**
 * 待处理列排序：正常待办在前，已取消的统一排到末尾。
 * 两组内部都保持传入顺序（显式带原始下标，不依赖引擎 sort 稳定性）。
 */
function sortTodoTasks(list: BoardTask[]): BoardTask[] {
  return list
    .map((t, i) => ({ t, i, cancelled: isCancelledTodo(t) ? 1 : 0 }))
    .sort((a, b) => a.cancelled - b.cancelled || a.i - b.i)
    .map(x => x.t)
}

/* ── 「时间 / 用时」三件套：口径本身在 utils/taskTime.ts ──────────────────
 *
 * 卡片要的「什么时候的事」+「跑了多久」，与「任务执行」弹窗顶部细栏要的是**同一对值**，
 * 两处各写一套必然分叉（同一条任务在弹窗里写"刚刚"、卡片上写"2 分钟前"，
 * 而弹窗正盖在卡片上面，用户一眼就能同时看到两串字）。
 * 所以判据与文案都收口到 utils/taskTime，这里只保留看板自己的取用方式：
 *   · cardTime     —— 卡片右上角/列表时间列的相对时间（再过 relativeTimeFromIso）
 *   · cardDuration —— 时长**正文**（`7 分 16 秒`，无前缀）：模板拿它判"这行有没有内容"，
 *                     整句文案走 taskSpentText（同一条正文 + 同一个 key）
 *   · cardTimeTitle—— 时长那处的悬停提示（几点起 → 几点止）
 * 为什么这些值取"完成时刻"而不是 updatedAt、为什么正在跑不给用时、为什么推不出就空着，
 * 理由都跟着实现写在 utils/taskTime.ts 里。
 */
function cardTime(t: BoardTask): string {
  return taskTimeIso(t)
}

function cardDuration(t: BoardTask): string {
  return taskDurationBody(t)
}

function cardTimeTitle(t: BoardTask): string {
  return taskTimeTitle(t)
}

/**
 * 「AI 判定完成」那个小标的悬停提示：把模型给的依据原样摆出来。
 *
 * 标本身只有四个字，看不出"凭什么说它完成了" —— 而依据正是用户唯一能判断
 * 该不该信这次自动收尾的东西。没给依据时退回一句"模型未给依据"，
 * 而不是把标也一起藏掉：藏了的话卡片就和不声不响换列没区别了。
 */
function autoDoneTitle(t: BoardTask): string {
  const reason = (t.autoCompleted?.reason || '').trim()
  const head = $t('@WORKBENCH:静默超时后由 AI 核对，判定这条任务已经完成')
  return reason ? `${head}\n${reason}` : head
}

/**
 * 「等你回话」那枚标的悬停提示。
 *
 * 标本身只有四个字，看不出"凭什么说它在问我" —— 所以把**主 Agent 给的依据**原样摆出来
 * （与「AI 判定完成」把模型理由放进悬停是同一个取舍：判断越像人做的，越要让人能复核）。
 * 依据缺省时退回一句"该怎么办"，而不是把标也藏掉 —— 藏了这条卡就和普通已完成没区别。
 */
function awaitingTitle(t: BoardTask): string {
  const head = $t('@WORKBENCH:这条已经跑完，但主 Agent 判断它在等你回话 —— 点开看看再决定下一步')
  const reason = (t.awaitingReason || '').trim()
  return reason ? `${head}\n${reason}` : head
}

/**
 * 列表视图的行序：最新的在最上边。
 *
 * 排序键 = 显示键（cardTime），理由同上面那段：按 A 排、显示 B 的话，
 * 用户看到的是一列时间乱跳的行。回退到空串的任务（连 createdAt 都没有）
 * 会沉到最后 —— 没有任何时刻可依据时，"最旧的"是比"最新"更安全的默认。
 *
 * 复制一份再排：filtered 同一份数组还被看板的 columns 用着，原地 sort 会把它一起改掉。
 */
const listRows = computed(() => [...filtered.value].sort((a, b) => cardTime(b).localeCompare(cardTime(a))))

/**
 * 卡片标题：优先任务标题；没写标题时用描述压平成一行（与侧边栏任务行同一约定）。
 *
 * 例外：整段描述**就是一个路径**时只取末段。实测有一条待处理任务的标题位渲染成
 * `C:\workspace\gitee_work…` —— 前面整段目录对"这条是什么"零信息，还被省略号切掉
 * 真正区分的那一段；左栏对同类值早就取末段了，卡面没有。
 * 只认盘符 / UNC 开头，别的描述一律原样（路径出现在正文中间不算）。
 */
function cardTitle(t: BoardTask): string {
  const title = (t.title || '').trim()
  if (title) return title
  const flat = (t.desc || '').replace(/\s+/g, ' ').trim()
  if (/^[a-zA-Z]:[\\/]/.test(flat) || flat.startsWith('\\\\')) {
    return flat.split(/[\\/]/).filter(Boolean).pop() || flat
  }
  return flat
}

/**
 * 项目名。标签的颜色单走 projectTagStyle(t.projectPath) ——
 * 名字给人读，色相给眼睛扫，两者都按任务上的原始 projectPath 取，
 * 不在这里再引一次路径归一逻辑（两侧规则一分叉，颜色就会和名字对不上）。
 */
function projectLabel(t: BoardTask): string {
  return props.projectLabels[t.projectPath] || ''
}

/** 最近一次执行报过错——给卡片一个"需要你看一眼"的标记 */
function hasError(t: BoardTask): boolean {
  return t.lastJobStatus === 'error'
}

/**
 * 卡片上那个品牌图标该画谁：**在跑时以 live.agent 为准**，没在跑才看最近一条 job 的 agent。
 *
 * 两个字段本来就有分工（live 跑完即消失、lastJobAgent 是历史事实），正常情况下同源；
 * 但"同一个任务连点两次执行、换了执行器"这类场景下，跑着的那条和最新落盘的那条可能不是同一条
 * （pickLiveActivity 挑的是"最近有动静的"，latestJob 挑的是"启动最晚的"）。
 * 正在跑的那条才是用户此刻要看的，所以 live 优先。
 *
 * 空串 = 认不出（老记录没写 agent 字段）→ 不渲染图标，而不是回落成某个品牌：
 * 猜错的执行器比不显示更糟（与后端 jobAgent 同一口径）。
 */
function cardAgent(t: BoardTask): string {
  return t.live?.agent || t.lastJobAgent || ''
}

/**
 * 这条任务现在几成（0–100），null = 卡片上不画那条进度条。
 *
 * 数字来自**主 Agent 的估计**（每次进度报告一并交的，见 utils/progressReport），
 * 不是实测 —— 所以画的时候必须带上「AI 估计」四个字与悬停说明，别让它看着像实测进度。
 *
 * 判据有两层，缺一不可：
 *   · 这条任务**正在跑**（t.live）—— 进度只属于正在跑的那一轮，跑完的卡片显示
 *     "上次跑到 70%"是另一回事，而且那个数字早过期了；
 *   · 最近一份报告里提到了它 —— 没提到就不画（不是画 0）。模型没给数字、
 *     给了越界值、任务刚起还没来得及进报告，都落在这里。
 */
function cardPercent(t: BoardTask): number | null {
  if (!t.live) return null
  const v = props.taskPercents?.[t.id]
  return typeof v === 'number' ? v : null
}

/* ── 实时流单行化 + 展开态 ──────────────────────────────────────────────
 * 思考 / 回复默认各占一行（全文在 title 里），工具行的参数段等宽字体、从左侧截断。
 * 运行卡要回答的是"它此刻在干嘛"，一眼扫过去就该读到；两三行长文会把同列的卡片
 * 往下顶出好几行，扫读节奏就断了。想读全文点元信息行末尾那枚「展开」。
 * 这与右栏进度报告"默认展开"是两回事：那边是一份要细读的报告，这边是扫读的实时流。
 */

/**
 * 展开态按任务 id 各记各的：看板上同时跑着好几张卡，展开这张不该连带展开那张。
 * 用 Set 而不是单个布尔；每次换一个新 Set 触发响应式（就地 add Vue 收不到）。
 */
const liveExpanded = ref<Set<string>>(new Set())

function toggleLiveExpanded(id: string) {
  const next = new Set(liveExpanded.value)
  if (next.has(id)) next.delete(id)
  else next.add(id)
  liveExpanded.value = next
}

/**
 * 工具行拆两段：第一个词是工具名（Edit / Bash / Read…），其余是参数预览。
 * 与服务端 describeLastTool 的 `${name} ${args}` 拼法逐字对应 —— 那边用第一个空格
 * 分隔，这边就按第一个空格拆，两处口径一致。没有空格（只有工具名）时参数段为空。
 */
function toolVerb(text: string): string {
  const i = text.indexOf(' ')
  return i === -1 ? text : text.slice(0, i)
}
function toolTarget(text: string): string {
  const i = text.indexOf(' ')
  return i === -1 ? '' : text.slice(i + 1)
}

/**
 * 工具参数（通常是路径）从**左**截断：留尾巴、切头部。
 * 认出文件的是尾巴上的文件名，不是头部那串公共前缀（D:\workspace\…）——
 * 从右截断留下的恰恰是最没信息量的那段。截的时候落在路径分隔符上，
 * 不把目录名拦腰切断；没有分隔符（长命令 / 超长单文件名）就原样留尾。
 * 全文始终在 title 与展开态里，这里只是扫读用的摘要，不丢信息。
 */
const TOOL_TARGET_MAX = 36
function toolTargetDisplay(text: string): string {
  const target = toolTarget(text)
  if (target.length <= TOOL_TARGET_MAX) return target
  let tail = target.slice(target.length - (TOOL_TARGET_MAX - 1))
  const sep = tail.search(/[/\\]/)
  if (sep > 0) tail = tail.slice(sep + 1)
  return '…' + tail
}

/**
 * 这张卡的实时流有没有值得展开的内容：工具参数被左截断了，或思考 / 回复长到
 * 一行放不下。短到一行就装下的不挂展开钮 —— 点了也不变，白占一个常驻装饰。
 * 阈值按卡片窄列一行约容 28 个汉字估；估不准的边界（略超阈值的纯英文）全文仍在 title。
 */
const LIVE_OVERFLOW_CHARS = 28
function liveHasOverflow(t: BoardTask): boolean {
  const live = t.live
  if (!live) return false
  if (live.lastTool && toolTargetDisplay(live.lastTool) !== toolTarget(live.lastTool)) return true
  return [live.lastThought, live.lastLine].some(s => (s || '').length > LIVE_OVERFLOW_CHARS)
}

/**
 * 列表视图那一行状态摘要（看板视图是分行显示，这里只放得下一行）。
 * 优先级与卡片相反：列表行窄，先给**最新的回复**——"它刚说了什么"最能回答
 * "跑到哪了"；没写过正文的任务才退到思考，再退到最近一次工具调用。
 *
 * 执行器图标不进这个字符串：它要渲染成图标而不是字符（拼进来只会得到一串会被
 * text-overflow 截断的文本），由模板摆在整行最前，这里只管文本口径。
 */
function liveSummary(t: BoardTask): string {
  const live = t.live
  if (!live) return ''
  const elapsed = taskLiveText(t)
  const text = live.lastLine || live.lastThought || live.lastTool
  return text ? `${elapsed} · ${text}` : elapsed
}

/* ── 附件图片：卡片封面 + 点开看大图 ─────────────────────────────────────
 *
 * 截图是这类任务最常带的证据（"界面这块不对" + 一张图），但在此之前卡片上
 * 完全看不出"这条带图"，只能逐条点进编辑器翻。封面就是补这个信号：
 * 图本身就是内容，比一枚"有附件"的角标信息量大得多。
 *
 * 为什么用按钮包住图（而不是给 <img> 挂 @click）：卡片整体是个 role="button"
 * 的可点区域（点哪儿都是"打开任务"），图得同时满足两件事 ——
 * 点它**不**打开任务、键盘也够得着（Tab 到它按回车看大图）。原生 button 一次给全。
 * @keydown.stop 与卡片上其余几颗按钮同一口径：回车别冒泡到 <li> 上去把任务也打开了。
 */
function cardImages(t: BoardTask): BoardImage[] {
  return Array.isArray(t.images) ? t.images : []
}

/**
 * 取不到文件的那几张（<img> onerror 时记进来，见 onCoverError）。
 * 存组件本地、**不写回 BoardTask**：任务对象是服务端的事实，而"这个文件此刻取不到"
 * 是我们这边的观测结果（用户可能刚把文件补回来），写进数据会让下一次轮询也画不出来。
 * 所以每次 onerror 都换一个新 Set —— 就地 add 的话 Vue 收不到变更，封面不会消失。
 */
const brokenCoverIds = ref<Set<string>>(new Set())

function onCoverError(id: string) {
  brokenCoverIds.value = new Set(brokenCoverIds.value).add(id)
}

/**
 * 卡片真正该画的图 = images 里**取得到文件**的那些。
 *
 * 为什么要过这一层：附件文件真的会消失。实测本机 tasks.json 里有 4 条图片附件
 * 指向已不存在的文件（清理过 workbench-images 或换过机器），而 <img> 对 404 的
 * 表现是浏览器那枚裂图图标 —— 比"这张卡没有封面"难看得多，也让人以为看板坏了。
 * 剔掉之后整块封面自己消失，卡片回到"没有图"的样子（不影响附件在任务详情里照旧可见）。
 *
 * 第一张就不见了时，第二张会顶上来当封面：用户要的是"这张卡上有图可看"，
 * 不是"永远画附件列表里的第一个"。
 */
function coverImages(t: BoardTask): BoardImage[] {
  const all = cardImages(t)
  if (brokenCoverIds.value.size === 0) return all
  return all.filter(a => !brokenCoverIds.value.has(a.id))
}

/** 附件原图地址。与 AttachmentZone.rawOf 同一个端点（§17 的任务附件） */
function imageRawUrl(id: string): string {
  return `/api/workbench/attachments/${id}/raw`
}

/**
 * 看图器的开关状态。**一次开一整组**：点封面进去之后能左右翻完这条任务的所有图，
 * 不用退出来再点第二张 —— 附件本来就是同一件事的多张证据。
 */
const imageViewer = ref<{ urls: string[]; index: number } | null>(null)

function openImages(t: BoardTask, index = 0) {
  const imgs = coverImages(t)
  if (imgs.length === 0) return
  imageViewer.value = { urls: imgs.map(a => imageRawUrl(a.id)), index }
}

function closeImages() {
  imageViewer.value = null
}

/**
 * 封面按钮的悬停提示 / 无障碍名。
 * 带上文件名：卡片上放不下它，而"到底是哪张图"只有文件名能回答
 * （一张 4K 截图缩到 72px 高，里头的字基本读不出来）。
 */
function coverTitle(img: BoardImage): string {
  return img.originalName
    ? `${$t('@WORKBENCH:查看图片')} · ${img.originalName}`
    : $t('@WORKBENCH:查看图片')
}
</script>

<template>
  <div ref="kbRoot" class="kb">
    <!-- 定位落空时的紧凑提示行（不用边框+圆角卡片）：目标被当前搜索隐藏时，
         说清原因并给一个「清除筛选并定位」的出口，而不是点了没反应 -->
    <div v-if="locateHiddenId" class="kb-locate-hint" role="status">
      <span class="kb-locate-hint__text">{{ $t('@WORKBENCH:任务被当前筛选隐藏') }}</span>
      <button type="button" class="kb-locate-hint__btn" @click="clearFilterAndLocate">
        {{ $t('@WORKBENCH:清除筛选并定位') }}
      </button>
    </div>
    <!-- 看板视图。
         空列的宽度由 columnsStyle 给 0fr、由 .kb-col.is-collapsed 负责裁掉内容，
         轨道宽度本身走 .kb__columns 的 transition（is-animated 挡住首屏那次抖动）。 -->
    <div
      v-if="view === 'kanban'"
      class="kb__columns"
      :class="{ 'is-animated': animateCollapse }"
      :style="columnsStyle"
    >
      <section
        v-for="col in columns"
        :key="col.key"
        class="kb-col"
        :class="['kb-col--' + col.key, { 'is-collapsed': col.collapsed }]"
        :aria-hidden="col.collapsed ? 'true' : undefined"
      >
        <header class="kb-col__head">
          <!-- 脉冲只在列里真有东西时打：0 条的列上闪着"活着"的点，是这一屏唯一的装饰性假信号 -->
          <span class="kb-col__dot" :class="{ 'is-live': col.total > 0 }" aria-hidden="true" />
          <h3 class="kb-col__title">{{ $t(col.labelKey) }}</h3>
          <!-- 计数报**总数**而不是当前渲染条数：已完成列默认只铺最近 30 条，
               写 30 会让"一共完成了多少"这件事从界面上消失 -->
          <span class="kb-col__count">{{ col.total }}</span>
        </header>

        <!-- 列表**始终渲染**（空列也渲染）：塌缩是靠轨道宽度 + overflow 裁的，
             内容得留在 DOM 里，收起那一瞬间才有东西可以跟着一起淡出。
             空列本来就没有卡片，这里最坏也只是多渲染一条「暂无任务」。 -->
        <ul class="kb-col__list">
          <li
            v-for="t in col.tasks"
            :key="t.id"
            class="kb-card"
            :class="{
              'is-running': t.runningJobs > 0,
              'has-error': hasError(t),
              'is-opened': t.id === openedTaskId,
              'is-cancelled': isCancelledTodo(t),
              'is-locate-flash': t.id === locateFlashId,
            }"
            :data-task-id="t.id"
            :aria-current="t.id === openedTaskId ? 'true' : undefined"
            role="button"
            tabindex="0"
            @click="emit('open-task', t)"
            @keydown.enter.prevent="emit('open-task', t)"
            @keydown.space.prevent="emit('open-task', t)"
            @contextmenu="onCardContextMenu(t, col.key, $event)"
          >
            <!--
              首行 = 所属项目色标 + 标题 + 时间，三样同一行。
              · 色标原先自己占一行（一枚 60px 的胶囊推着标题和活动区往下走），
                现在跟标题并排：卡片窄，能省一行是一行。
              · 进行中那枚黄点去掉了 —— "在跑"由列本身 + 卡片上的活动区表达，
                再来一枚一闪一闪的圆点属于重复编码，而且它是这张卡上唯一的纯装饰动效。
              · 标题不再单独占行，跟着一起上移。
              title 给完整路径：项目名可能重名（两个都叫 notebook），路径才是唯一答案。
            -->
            <!--
              封面（第一条有图的附件）：卡片上**看得见**的证据。
              截图是这类任务最常带的附件，而在此之前卡片上一个字都没提它 ——
              只能逐条点进去翻。图本身就是内容，摆出来比"有附件"的角标信息量大得多。

              为什么放最顶、还出血到卡片边缘：它是这张卡的"封面"，不是卡里嵌的一个盒子
              （嵌进去就成 cards-inside-cards 了）。放最顶还有个几何上的好处 ——
              卡片底部的 hover 操作组压的永远是**最后一行**（见 .kb-card__actions 那段），
              封面在最上面就一辈子跟它不相干，不用往那套渐隐遮罩里再挂一条规则。

              只画第一张 + 一枚 +N：卡片宽 300px 上下，并排两张缩略图谁也看不清；
              点开之后看图器能左右翻完整组（见 openImages）。
              @click.stop / @keydown.stop：卡片整块是"打开任务"的可点区域，
              封面得把自己摘出来 —— 否则点图会变成打开任务，看不成图。
            -->
            <button
              v-if="coverImages(t).length > 0"
              type="button"
              class="kb-card__cover"
              :title="coverTitle(coverImages(t)[0])"
              :aria-label="coverTitle(coverImages(t)[0])"
              @click.stop="openImages(t)"
              @keydown.stop
            >
              <img
                class="kb-card__cover-img"
                :src="imageRawUrl(coverImages(t)[0].id)"
                :alt="coverImages(t)[0].originalName"
                loading="lazy"
                decoding="async"
                @error="onCoverError(coverImages(t)[0].id)"
              />
              <span v-if="coverImages(t).length > 1" class="kb-card__cover-more" aria-hidden="true">
                +{{ coverImages(t).length - 1 }}
              </span>
            </button>

            <div class="kb-card__row1">
              <span
                v-if="showProjectLabel && projectLabel(t)"
                class="kb-card__project-chip"
                :style="projectTagStyle(t.projectPath)"
                :title="t.projectPath"
              >{{ projectLabel(t) }}</span>
              <!-- worktree 隔离徽标:这轮**实际**跑在独立工作树里(auto 模式下这是
                   隔离真生效了的证据);悬停说清含义 -->
              <span
                v-if="t.worktreeUsed"
                class="kb-card__wt-chip"
                :title="$t('@WORKBENCH:本轮在独立 worktree 中执行,与主工作区互不干扰')"
              >{{ $t('@WORKBENCH:隔离') }}</span>
              <!-- AI 已合并:这轮跑完由服务端自动评估并合并回主干(预检为硬闸门,
                   永不 push);悬停给判定理由,合错了 git reset 可回退 -->
              <span
                v-if="t.aiMergedAt"
                class="kb-card__wt-chip kb-card__ai-merge"
                :title="$t('@WORKBENCH:已由 AI 自动合并:{reason}', { reason: t.aiMergeReason || '' })"
              >{{ $t('@WORKBENCH:AI 已合并') }}</span>
              <p class="kb-card__title" :title="cardTitle(t)">{{ cardTitle(t) || $t('@WORKBENCH:未命名任务') }}</p>
              <span class="kb-card__time">{{ relativeTimeFromIso(cardTime(t)) }}</span>
            </div>

            <!--
              跑完的任务：用时**独占一行**，不挤进上面那个时间位。
              实测首行（项目色标 + 标题 + 时间）在真实数据上已经排满，
              再塞一串「用时 30 分 0 秒」会把项目色标压出 1px 的省略号
              （verify-wb-card-row1 的 C 组守的正是"色标一枚都不许被压窄"）。
              竖着放只多一行 16px，横向一个字节都不占；而且「什么时候跑的」与
              「跑了多久」本来就是两个维度，分两行读比挤在一行清楚 ——
              同理它也没去挤活动区那行"已运行 x · 工具 n 次"。
            -->
            <p v-if="cardDuration(t)" class="kb-card__spent" :title="cardTimeTitle(t)">
              {{ taskSpentText(t) }}
            </p>

            <!--
              两枚「这条是怎么收尾的」状态标（可同时成立）：

                AI 判定完成  —— 谁把它放进已完成列的（静默看门狗）
                等你回话     —— 它最后那句话是在问你，得有人回

              「AI 判定完成」为什么值得一枚标：自动收尾与"进程自己正常退出"在看板上
              长得一模一样（都是「已完成」+ 一段用时），但含义差很远 —— 后者是跑完了，
              前者是**模型读了它的思考与最后那段话，认为活已经干完**。不标的话，
              用户看到的就是一条任务不声不响换了列，而模型给的依据（悬停可见）
              只躺在 jobs.json 里没人看得到。
              两枚同时成立的卡真实存在（静默看门狗把"收尾在反问要不要 push"判成完成
              是常态，见 verify-wb-auto-done 里那条合成依据）：两种事实各自有用，
              前者解释"它为什么会自己跳进已完成列"，后者说"你现在该去看它"。

              为什么**另起一行**、而不是挂在那行用时后面：那行有探针按逐字相等断言
              （verify-wb-task-duration 的 A1「与服务端 lastDurationMs 逐字一致」，A3 还要求
              它不被裁掉尾巴），往里面塞一枚标会同时踩到这两条 —— 而且那行本来就窄。

              套一层 flex 壳而不是让两个 <p> 各自 inline-block：它们会落进同一个行盒，
              基线对齐时一枚比另一枚高 8px（实测 auto top=4068 / awaiting top=4060）——
              两枚并列的状态标高低不齐，看着像没对齐的故障，而不是两件事。
            -->
            <div
              v-if="t.autoCompleted || t.awaitingReply || isCancelledTodo(t)"
              class="kb-card__marks"
            >
              <p v-if="t.autoCompleted" class="kb-card__auto-done" :title="autoDoneTitle(t)">
                {{ $t('@WORKBENCH:AI 判定完成') }}
              </p>

              <!--
                「这条跑完了，但它在等你回话」—— 已完成列里**唯一需要区分的那两种卡**的记号。

                已完成列混着两种任务：真做完的，和模型收尾时反问「要不要我接着做？」的。
                在此之前两者在卡片上完全一样（标题 + 用时 + 一段收尾），用户要分辨只能把
                那段收尾读完 —— 而这一列动辄两三百张（本机实测 237 张），扫不完。
                判据由**主 Agent（模型）**读完收尾后给出（服务端 replyTriage，按 jobId 记账，
                重跑一轮自动失效）；这里只画，并且把模型给的依据放进悬停提示。
                不做关键词匹配：同一组词能出现在意思相反的两句话里（见 replyTriage 文件头）。

                位置刻意在引文**上面一行**，不塞进 .kb-card__reply：
                引文那段有逐字断言（verify-wb-card-reply 的 A2「与服务端 lastReply 逐字一致」），
                往里加字会直接把那条打红；而它俩本来就是两层意思 ——
                这枚标说的是状态，底下那段是证据。

                也不用左边竖条 / 卡片左边框那种表达：用户明确否过「卡片不要左边框」
                （见文件头 .kb-card.is-opened 那段），状态的落点是这枚标本身。
              -->
              <p v-if="t.awaitingReply" class="kb-card__awaiting" :title="awaitingTitle(t)">
                {{ $t('@WORKBENCH:等你回话') }}
              </p>

              <!-- 已取消：待处理列里最近一次执行被用户取消的卡，沉底并弱化，标出来
                   免得和"还没跑过"混为一谈；悬停解释含义与出口（重新执行） -->
              <p
                v-if="isCancelledTodo(t)"
                class="kb-card__cancelled"
                :title="$t('@WORKBENCH:最近一次执行已取消，可重新执行')"
              >{{ $t('@WORKBENCH:已取消') }}</p>
            </div>

            <!--
              正在跑的任务：把"现在在干嘛"直接写在卡片上。
              在此之前卡片只有右上角一个圆点 —— 一次跑二十分钟的任务，
              用户盯着看只知道"还在跑"，是在改代码还是卡住了完全看不出来，
              只能点进编辑器翻输出。服务端随卡片一起把事实摘要发过来
              （decorateTaskForBoard 的 live，与右栏进度报告同一份实现）。
              证据顺序沿用进度报告面板：工具调用（正在做什么）→ 思考（为什么）
              → 最新回复；每一行没有内容就整行不渲染，不写"暂无"。
            -->
            <div v-if="t.live" class="kb-card__live" :class="{ 'is-expanded': liveExpanded.has(t.id) }">
              <p class="kb-card__live-meta">
                <!-- 执行器只留图标 + 悬停提示：卡片这一行本来就窄（已运行 x 分 y 秒 · 工具 n 次），
                     再钉一个 "Claude Code" 文本会把工具次数挤到第二行去。
                     v-if 挡住的是"认不出"（老记录没写 agent 字段）——那时宁可不画 -->
                <span
                  v-if="cardAgent(t)"
                  class="kb-card__live-agent"
                  :title="taskExecutorName(cardAgent(t))"
                >
                  <TaskExecutorIcon :executor="cardAgent(t) as TaskExecutorId" class="kb-card__live-agent-icon" />
                </span>
                <span>{{ taskLiveText(t) }}</span>
                <!-- 次数看总数，鼠标停上去看分布：119 次里 118 次都是 Bash，
                     和"改了三处代码"是完全不同的两件事 -->
                <span v-if="t.live.toolCallCount" :title="t.live.toolMix || ''">
                  {{ $t('@WORKBENCH:工具 {n} 次', { n: t.live.toolCallCount }) }}
                </span>
                <!--
                  PID：左栏那个「执行监控」面板去掉了，它的字段里只有这一个卡片上没有，
                  所以并到这一行来（面板其余字段卡片本来就都有，且比它更全）。
                  不走 $t：PID 是中英文都这么写的通用缩写，没有可翻译的余地。
                  放静默之前：静默是"它可能卡住了"的信号，该留在行尾最显眼。
                -->
                <span v-if="t.live.pid" class="kb-card__live-pid">PID {{ t.live.pid }}</span>
                <!-- 静默只在**显然静默**时才有值（服务端有阈值）；0 不画（reportSilentMs） -->
                <span v-if="reportSilentMs(t.live.silentMs) !== null" class="kb-card__live-silent">
                  {{ $t('@WORKBENCH:静默 {elapsed}', { elapsed: formatDurationMs(reportSilentMs(t.live.silentMs)) }) }}
                </span>
                <!--
                  展开 / 收起实时流。挂在元信息行末尾（而不是活动区最后一个孩子）：
                  卡片 hover 渐隐遮罩锚定 `.kb-card__live > :last-child`（见下方 CSS），
                  把按钮塞成最后一个孩子会顶掉被遮的那行证据。margin-left:auto 推到行尾。
                  @click.stop / @keydown.stop：卡片整块是"打开任务"，这枚钮得把自己摘出来。
                -->
                <button
                  v-if="liveHasOverflow(t)"
                  type="button"
                  class="kb-card__live-toggle"
                  :aria-expanded="liveExpanded.has(t.id)"
                  :title="liveExpanded.has(t.id) ? $t('@WORKBENCH:收起') : $t('@WORKBENCH:展开')"
                  @click.stop="toggleLiveExpanded(t.id)"
                  @keydown.stop
                >{{ liveExpanded.has(t.id) ? $t('@WORKBENCH:收起') : $t('@WORKBENCH:展开') }}</button>
              </p>
              <!--
                这条任务现在几成（主 Agent 估的）。2026-10-14 从右栏「任务事实」搬过来：
                那一区列的就是这几行事实（工具 / 思考 / 回复 + 时长），与卡片几乎逐字重合，
                两处并排显示时用户看到的是同一件事说两遍（用户截图反馈"左右都有，有点重叠"）。
                搬过来之后**只有进度条是新东西** —— 其余字段卡片本来就有，而且更全
                （多了 PID、执行器图标、静默的告警色）。

                位置在活动行**上面**：它是对这一轮的总述（"跑到哪了"），
                底下三行才是证据（"凭什么这么说"）。这也与右栏那份的排法一致
                （标题 → 元信息 → 进度条 → 证据），两边看起来该是一回事。

                不画的情况全部交给 cardPercent 判（没在跑 / 报告里没提到它 / 模型没给数字），
                绝不画一条 0% 的实心条 —— 那等于替模型说它没说过的话。
              -->
              <p
                v-if="cardPercent(t) !== null"
                class="kb-card__live-progress"
                :title="$t(REPORT_PERCENT_HINT_KEY)"
              >
                <span
                  class="kb-card__live-bar"
                  role="progressbar"
                  :aria-valuenow="cardPercent(t)!"
                  aria-valuemin="0"
                  aria-valuemax="100"
                  :aria-label="cardTitle(t) || $t('@WORKBENCH:未命名任务')"
                >
                  <i class="kb-card__live-bar-fill" :style="{ width: cardPercent(t) + '%' }" />
                </span>
                <!-- 「AI 估计」四个字不能省（与右栏整体那条同一取舍）：卡片上再没有别的
                     地方交代这个数字是怎么来的，光甩一个 22% 会被当成实测进度 -->
                <span class="kb-card__live-pct">
                  <span class="kb-card__live-pct-tag">{{ $t(REPORT_PERCENT_LABEL_KEY) }}</span>{{ cardPercent(t) }}%
                </span>
              </p>
              <p v-if="t.live.lastTool" class="kb-card__live-line is-tool" :title="t.live.lastTool">
                <span class="kb-card__tool-verb">{{ toolVerb(t.live.lastTool) }}</span><span
                  v-if="toolTarget(t.live.lastTool)"
                  class="kb-card__tool-target"
                >{{ liveExpanded.has(t.id) ? toolTarget(t.live.lastTool) : toolTargetDisplay(t.live.lastTool) }}</span>
              </p>
              <p v-if="t.live.lastThought" class="kb-card__live-line is-thought" :title="t.live.lastThought">
                <span class="kb-card__live-tag">{{ $t('@WORKBENCH:最近思考') }}</span>{{ t.live.lastThought }}
              </p>
              <p v-if="t.live.lastLine" class="kb-card__live-line" :title="t.live.lastLine">
                <span class="kb-card__live-tag">{{ $t('@WORKBENCH:最新回复') }}</span>{{ t.live.lastLine }}
              </p>
            </div>

            <!--
              已经跑完的任务：留下"它最后说了什么"。
              卡片过去只有标题 + 时间，而模型收尾时常常反问一句「要 push 吗？」——
              这类任务看着是完成了，其实在等用户回话，用户却只能点进去翻日志才知道。
              live 覆盖不到这一段：它只在 running 时有值、跑完就消失，恰好把最有信息量的
              收尾丢掉（服务端 decorateTaskForBoard 的 lastReply，与这里二选一）。
              样式沿用 live 里「思考」那行的竖线 —— 同一个含义（这是它说的原话）；
              不加标签：卡片窄，一行放不下 4 个字的标签还挤掉正文。

              执行器图标（有才渲染）摆在引文开头：这句收尾的话是**它**说的，
              图标就贴着它，比跑到卡片别处去找更直接。
            -->
            <p v-else-if="t.lastReply" class="kb-card__reply" :title="t.lastReply">
              <span
                v-if="cardAgent(t)"
                class="kb-card__quote-agent"
                :title="taskExecutorName(cardAgent(t))"
              >
                <TaskExecutorIcon :executor="cardAgent(t) as TaskExecutorId" class="kb-card__quote-agent-icon" />
              </span><span class="kb-card__reply-text">{{ t.lastReply }}</span>
            </p>

            <!--
              出错卡上「重试」常驻。
              卡片其余动作住在 hover 遮罩里（那是刻意的，见文件头：看板不是操作面板），
              但出错是**跨列状态**里唯一需要立刻决策的一种：静态屏上那张红卡只有一句
              `[openCode] certificate has expired`，用户得先把鼠标移上去才知道有出口。
              单独一颗按钮、**不并进 .kb-card__actions** —— 那一组的宽度被
              verify-wb-card-fade-band 按 96px 常数反推过渐隐距离，往里塞第三颗要连带改遮罩；
              位置也必须在动作组**之前**，因为动作组是遮罩的锚点（卡片最后一行）。
            -->
            <button
              v-if="hasError(t) && t.runningJobs === 0"
              type="button"
              class="kb-card__retry"
              :title="$t('@WORKBENCH:重新执行这条任务')"
              @click.stop="emit('run-task', t)"
              @keydown.stop
            >{{ $t('@WORKBENCH:重试') }}</button>

            <div class="kb-card__actions">
              <!--
                这一格是「对这条任务现在能做什么」。头两颗互斥、**不并排**：
                空闲时能做的只有"跑一轮"，在跑时能做的只有"停掉这一轮"，
                两个按钮同时摆着会让人以为"在跑也能再跑一轮"（服务端也确实拒绝）。
                位置固定在同一格还有个几何上的理由：两个标签都是 2 个汉字、同字号同内边距，
                操作组宽度因此**一个像素都不变** —— 下面那段按组宽反推的渐隐距离不用跟着改。
                （2026-10-01 加的「完成 / 撤销」也是 2 个汉字、且每张卡上最多出现一颗，
                 组宽仍是常数：96px。改动组宽就必须同步改那两组数字，否则按钮会露出半截字形。）
              -->
              <button
                v-if="t.runningJobs === 0"
                type="button"
                class="kb-card__btn"
                :title="$t('@WORKBENCH:执行')"
                @click.stop="emit('run-task', t)"
                @keydown.stop
              >{{ $t('@WORKBENCH:执行') }}</button>
              <!--
                停止：只有真在跑（runningJobs > 0 ⟺ 服务端推导出的「进行中」列）时才在。
                条件用 runningJobs 而不是 `!!t.live`：两者在服务端同源（都是"有 running/pending
                的 job"），但 runningJobs 是这张卡片列归属的判据本身，跟着它走不会出现
                "卡片在待处理列却带个停止按钮"这种自相矛盾的状态。
                点了做什么（确认弹窗、调哪个接口、jobId 从哪来）全在上层 —— 卡片只管发出意图，
                与 run / delete 一致。
              -->
              <button
                v-else
                type="button"
                class="kb-card__btn kb-card__btn--stop"
                :title="$t('@WORKBENCH:停止')"
                :aria-label="$t('@WORKBENCH:停止')"
                @click.stop="emit('stop-task', t)"
                @keydown.stop
              >{{ $t('@WORKBENCH:停止') }}</button>
              <!--
                手动「完成」：这颗按钮是看板上唯一一个**不由执行事实决定**的动作源头
                （列仍然是推导的，只是推导时多听一句人话 —— 详见文件头那段）。
                待处理 / 进行中都给：待处理里那条可能早在别处干完了，
                进行中那条可能只是模型不说话了，两件都只有用户知道。

                已完成列上的卡片不给这颗按钮 —— 列本身已经是答案了；真正需要它的只有
                **手动标进去**的那种卡（它的最近一条 job 并不是 done，撤销才有意义），
                所以那里换成一个「撤销」。自己跑完的卡上放撤销会是个骗人的按钮：
                撤掉标记它还是"最近一条 job 跑完了"，下次刷新照样在已完成列。

                在跑的那张卡上点「完成」会连这一轮一起停掉（一张卡不能既已完成又在跑），
                代价说明与确认弹窗在上层 —— 卡片只管发出意图，与 run / stop / delete 一致。
              -->
              <button
                v-if="t.column !== 'done'"
                type="button"
                class="kb-card__btn kb-card__btn--done"
                :title="$t('@WORKBENCH:标记为已完成')"
                :aria-label="$t('@WORKBENCH:标记为已完成')"
                @click.stop="emit('complete-task', t)"
                @keydown.stop
              >{{ $t('@WORKBENCH:完成') }}</button>
              <button
                v-else-if="t.manualDoneAt"
                type="button"
                class="kb-card__btn"
                :title="$t('@WORKBENCH:撤销完成标记，退回待处理')"
                :aria-label="$t('@WORKBENCH:撤销完成标记')"
                @click.stop="emit('reopen-task', t)"
                @keydown.stop
              >{{ $t('@WORKBENCH:撤销') }}</button>
              <button
                type="button"
                class="kb-card__btn kb-card__btn--danger"
                :title="$t('@WORKBENCH:删除')"
                :aria-label="$t('@WORKBENCH:删除')"
                @click.stop="emit('delete-task', t)"
                @keydown.stop
              >×</button>
            </div>
          </li>

          <!--
            「新建任务」常驻待处理列末尾，不再只在列空时出现。
            之前入口和空状态是同一个 `v-if="col.tasks.length === 0"`：列里一有卡片，
            新建入口就整块消失，用户只能绕到左侧栏去建（看板里无处可点）。
            两件事本来就无关——空状态说的是"这列没有卡片"，新建入口说的是"能往这儿加卡片"。
            列空时它顺带兼任空状态（--solo 撑高），所以待处理列不会再渲染下面的 kb-col__empty。
            位置沿用 Trello「Add a card」的做法：跟着列表滚（不吸底），长列表滚到底就是它。

            2026-11-06：列空时整列会塌掉（见 columns 那段），所以这条已经**不是**
            新建的主入口了 —— 标题行那枚「+」（WorkbenchBoard 的 .board__new-btn）才是，
            任何时候都在、也不受"待处理列有没有卡片"影响。这里留着的是"在这张列表的
            末尾加一条"这种就地语义：列里已经有卡片、你正看着它时，手不用离开这一列。
          -->
          <li v-if="col.key === 'todo'" class="kb-col__add">
            <button
              type="button"
              class="kb-col__add-btn"
              :class="{ 'kb-col__add-btn--solo': col.tasks.length === 0 }"
              @click="emit('create-task')"
            >
              <span class="kb-col__add-plus" aria-hidden="true">+</span>
              <span>{{ $t('@WORKBENCH:新建任务') }}</span>
            </button>
          </li>
          <li v-else-if="col.tasks.length === 0" class="kb-col__empty">
            <span>{{ $t('@WORKBENCH:暂无任务') }}</span>
          </li>
          <!-- 「再多给我一点」：已完成列默认只铺最近 30 条（实测满载态 159 条约 20 屏滚动）。
               不是分页 —— 点一次在当前列表尾巴上续一批，不打断滚动位置。 -->
          <li v-if="col.hidden > 0" class="kb-col__more">
            <button type="button" class="kb-col__more-btn" @click="doneLimit += DONE_PAGE">
              {{ $t('@WORKBENCH:显示更早的 {n} 条', { n: Math.min(DONE_PAGE, col.hidden) }) }}
            </button>
          </li>
        </ul>
      </section>
    </div>

    <!-- 列表视图 -->
    <div v-else class="kb__table-wrap">
      <table class="kb-table">
        <thead>
          <tr>
            <th class="kb-table__th">{{ $t('@WORKBENCH:任务') }}</th>
            <th class="kb-table__th kb-table__th--narrow">{{ $t('@WORKBENCH:状态') }}</th>
            <th class="kb-table__th kb-table__th--time">{{ $t('@WORKBENCH:时间') }}</th>
          </tr>
        </thead>
        <tbody>
          <tr
            v-for="t in listRows"
            :key="t.id"
            class="kb-table__row"
            :class="{ 'is-locate-flash': t.id === locateFlashId }"
            :data-task-id="t.id"
            tabindex="0"
            @click="emit('open-task', t)"
            @keydown.enter.prevent="emit('open-task', t)"
            @keydown.space.prevent="emit('open-task', t)"
          >
            <td class="kb-table__td">
              <!-- 列表视图这边的"这条带图"：与看板卡片的封面同一份数据、同一层含义。
                   看板默认视图是卡片，所以那边可以铺一张封面；这一格是一行密排的正文
                   （整格 width 按 table-layout: fixed 平分），塞缩略图会把行高顶出去 ——
                   .kb-table__time 那边有探针按"整格只有一行"断言，这一格没理由比它松。
                   所以退成**纯文字的计数标**：零字号变化、零内边距，行高一个像素不动，
                   但仍然是个按钮（点了看图）——"有图"这件事在两处视图里都消失不了。
                   同 .kb-table__auto-done：只给颜色，不给框。 -->
              <button
                v-if="coverImages(t).length > 0"
                type="button"
                class="kb-table__shots"
                :title="coverTitle(coverImages(t)[0])"
                @click.stop="openImages(t)"
                @keydown.stop
              >{{ $t('@WORKBENCH:{n} 张图', { n: coverImages(t).length }) }}</button>
              <span class="kb-table__name">{{ cardTitle(t) || $t('@WORKBENCH:未命名任务') }}</span>
              <!-- 项目色标：与看板卡片同一枚（见 .kb-card__project-chip 的样式注释），
                   列表视图是同一批任务的另一种画法，两处长得不一样会让人以为是两份数据 -->
              <span
                v-if="showProjectLabel && projectLabel(t)"
                class="kb-table__project"
                :style="projectTagStyle(t.projectPath)"
                :title="t.projectPath"
              >{{ projectLabel(t) }}</span>
              <!-- 状态列的"进行中"太粗，跑起来之后一眼看不出进度：这里补一行
                   最新回复 / 思考 / 工具（与卡片上的 live 同一份数据）。
                   执行器图标摆最前（与看板卡片同一个位置：整块执行事实的开头） -->
              <span v-if="t.live" class="kb-table__live">
                <template v-if="cardAgent(t)">
                  <span class="kb-table__agent" :title="taskExecutorName(cardAgent(t))">
                    <TaskExecutorIcon :executor="cardAgent(t) as TaskExecutorId" class="kb-table__agent-icon" />
                  </span>
                </template>
                {{ liveSummary(t) }}
                <!-- 进度与看板卡片同一份数据（同一张表）：两种画法一边有一边没有，
                     会让人以为是两份数据。列表这行只有一行，所以只给数字不给条 -->
                <span
                  v-if="cardPercent(t) !== null"
                  class="kb-table__pct"
                  :title="$t(REPORT_PERCENT_HINT_KEY)"
                >
                  {{ $t(REPORT_PERCENT_LABEL_KEY) }} {{ cardPercent(t) }}%
                </span>
                <span v-if="reportSilentMs(t.live.silentMs) !== null" class="kb-table__live-silent">
                  {{ $t('@WORKBENCH:静默 {elapsed}', { elapsed: formatDurationMs(reportSilentMs(t.live.silentMs)) }) }}
                </span>
              </span>
              <!-- 跑完的任务同理给一行"最后说了什么"：列表视图与看板卡片是同一批任务的
                   两种画法，一边有、一边没有会让人以为是两份数据 -->
              <span v-else-if="t.lastReply" class="kb-table__live kb-table__live--reply">
                <template v-if="cardAgent(t)">
                  <span class="kb-table__agent" :title="taskExecutorName(cardAgent(t))">
                    <TaskExecutorIcon :executor="cardAgent(t) as TaskExecutorId" class="kb-table__agent-icon" />
                  </span>
                </template>{{ t.lastReply }}
              </span>
            </td>
            <td class="kb-table__td">
              <span class="kb-table__status" :class="'is-' + t.column">
                {{ $t(COLUMNS.find(c => c.key === t.column)!.labelKey) }}
              </span>
              <!-- 「等你回话」在列表里挂在**状态列**（不是回复那行）：那一行的文字
                   有逐字断言（verify-wb-card-reply 的 G1），加个字就打红了；
                   而状态列本来就是"这条处在什么状态"的落点。 -->
              <span v-if="t.awaitingReply" class="kb-table__awaiting" :title="awaitingTitle(t)">
                {{ $t('@WORKBENCH:等你回话') }}
              </span>
            </td>
            <td class="kb-table__td kb-table__td--num">
              <!-- 与看板卡片首行同一个口径：同一批任务的两种画法，一边有一边没有
                   会让人以为是两份数据 -->
              <span class="kb-table__time" :title="cardTimeTitle(t)">
                <template v-if="cardDuration(t)">
                  <span class="kb-table__dur">{{ taskSpentText(t) }}</span>
                  <span class="kb-table__time-sep" aria-hidden="true">·</span>
                </template>
                <!-- 「AI 判定完成」在列表视图里也得有：同一批任务的两种画法，
                     一边有一边没有会让人以为是两份数据（卡片那边见 .kb-card__spent 的注释） -->
                <template v-if="t.autoCompleted">
                  <span class="kb-table__auto-done" :title="autoDoneTitle(t)">
                    {{ $t('@WORKBENCH:AI 判定完成') }}
                  </span>
                  <span class="kb-table__time-sep" aria-hidden="true">·</span>
                </template>
                <span>{{ relativeTimeFromIso(cardTime(t)) }}</span>
              </span>
            </td>
          </tr>
          <tr v-if="listRows.length === 0">
            <td class="kb-table__td kb-table__empty" colspan="3">{{ $t('@WORKBENCH:暂无任务') }}</td>
          </tr>
        </tbody>
      </table>
    </div>

    <!--
      看图器（点封面 / 列表里那枚「N 张图」打开）。

      复用 element-plus 的 el-image-viewer，而不是自己糊一个遮罩：
      缩放、拖拽、左右翻、Esc 关闭这一整套交互它都现成，而且附件面板
      （AttachmentZone）点缩略图走的就是它 —— 两处看图的观感与手感一致。

      为什么这里**不**手动 import ElImageViewer 与它的 CSS（AttachmentZone 那样）：
      那边是因为要在 <script> 里引用组件名才手动 import 的，手动 import 会让
      unplugin-vue-components 的自动 CSS 注入失效，所以才要补一行 style/css.mjs。
      这里是纯模板用法，resolver 会自动带上组件与样式，多引反而会重复注入。

      :teleported="true" 必须显式给：内部是 `<Teleport :disabled="!teleported">`，
      默认 undefined = 关闭 —— 关掉的话遮罩会嵌在 .kb 里，被看板的滚动容器裁掉。
      也不要再在外面套一层 <teleport to="body">：嵌套 Teleport 在 2.11.x 下会让
      组件挂不上（AttachmentZone 那边踩过并留了注释）。
    -->
    <el-image-viewer
      v-if="imageViewer"
      :url-list="imageViewer.urls"
      :initial-index="imageViewer.index"
      :hide-on-click-modal="true"
      :teleported="true"
      @close="closeImages"
    />

    <!-- 右键「移动到其他项目」：全局一份，teleport 到 body（不被看板滚动容器裁掉） -->
    <WorkbenchTaskMoveMenu
      :visible="moveMenu.visible"
      :x="moveMenu.x"
      :y="moveMenu.y"
      :task="moveMenu.task"
      :projects="projects"
      @move="onMoveToProject"
      @close="moveMenu.visible = false"
    />
  </div>
</template>

<style scoped>
.kb {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  min-width: 0;
}

/* ── 定位提示行：紧凑一行，不加边框/圆角卡片 ─────────────────────── */
.kb-locate-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
  padding: 6px 12px;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  background: var(--role-active-wash);
}
.kb-locate-hint__btn {
  padding: 0;
  border: none;
  background: none;
  color: var(--color-primary);
  font: inherit;
  text-decoration: underline;
  text-underline-offset: 2px;
  cursor: pointer;
}
.kb-locate-hint__btn:hover { color: var(--text-primary); }
.kb-locate-hint__btn:focus-visible { outline: var(--focus-outline); outline-offset: 2px; }

/* ── 看板列 ─────────────────────────────────────────── */
.kb__columns {
  display: grid;
  /* 轨道数由 columnsStyle 内联给出（= 列数），别在这儿写死数字 */
  flex: 1 1 auto;
  min-height: 0;
  overflow: hidden;
}
/*
 * 空列塌成 0 宽 / 有内容时展开的过渡。
 * 动的是 `grid-template-columns`（内联给的是 0fr ↔ 1fr，同类型轨道可插值）。
 * ⚠️ 这是**布局属性动画**，一般情况下该避开；这里接受它的理由：轨道只有 3 条、
 * 每列最多 30 张卡（DONE_PAGE 之后），260ms 内重排这个量级在 Chromium 上实测不卡；
 * 换成 transform 方案则必须把每列绝对定位，滚动容器和列头吸顶全得重写，得不偿失。
 * `is-animated` 是首屏闸门：数据落地前先别动（见 animateCollapse 的注释）。
 */
.kb__columns.is-animated {
  transition: grid-template-columns var(--transition-slow) var(--ease-enter);
}
/* 2026-10-04：列第一次有了角色色。
   之前三列除了一个 6px 圆点之外全是同一个蓝 + 同一个灰底，三列并排时
   眼睛只能靠位置和文字判断"这是哪一列"；而"单调"也不只是审美问题 ——
   看板的核心心智模型就是"待处理 → 进行中 → 已完成"这条流水线，
   角色色正好是这条模型最直接的视觉表达。每列挑一个角色（pending / active / done）。

   ⚠️ 同日晚按用户反馈返工过一次（"白主题下感觉颜色偏深偏暗"）。原写法是
   列头 `color-mix(--col-ink 14%, transparent)` —— **从 ink 调色**，而 ink 是为
   小字过 AA 刻意压暗过的档（active 的 ink 是 #b45309 深棕、done 是 #047857 墨绿），
   兑进中性底出来的是灰褐 / 灰绿；列身那 6% 又是透明的，落在 --surface-canvas
   (#e7ebf2，本身已是 92% 明度的灰) 上再掉一档明度。两层叠起来整列是脏的。
   现在三档浓度全部从 --col-hue（纯色相）兑进 near-white，是**同一色相的三档强度**：
     列身 9%（surface，氛围）→ 列头色带 26%（标识）→ 卡片 16%（wash，信号）。
   基底都是 --surface-elevated 而不是 transparent：透明会让浓度随下层底色漂。 */
.kb-col {
  --col-hue: var(--role-pending-hue);
  --col-ink: var(--role-pending-ink);
  --col-surface: var(--role-pending-surface);
  --col-wash: var(--role-pending-wash);
  --col-edge: var(--role-pending-edge);
  --col-glow: var(--role-pending-glow);
  /* 列头那条带子：从 hue 直接兑基底，**不是**叠在列身上 ——
     叠的话列头会比列身更暗，读起来像一块阴影而不是一条标识。
     2026-10-30 从 26% 收到 16%：卡面恢复圆角 + 阴影之后，列头再铺一条浓带，
     一屏里就有"三块彩色矩形 + 一堆白纸卡"两种强材质互相打架。标识该由色点、
     列名、计数三样承担，色带只是氛围。 */
  --col-band: color-mix(in srgb, var(--col-hue) 16%, var(--surface-elevated));
  display: flex;
  flex-direction: column;
  min-height: 0;
  min-width: 0;
  /* **常驻**裁切，不能只写在 is-collapsed 上：展开的那 300ms 里 class 已经摘掉了，
     而轨道才刚长到几十像素 —— 不裁的话列头那 12px 内边距会直接糊到隔壁列上。
     （列内的卡片本来就有 14px 内边距，静息/抬升阴影都在这个范围里，裁不到。） */
  overflow: hidden;
  border-left: 1px solid var(--border-color);
  background: var(--col-surface);
  /* 收起/展开时内容跟着淡进淡出（宽度那条在 .kb__columns 上）。
     分隔线也一起过渡：直接 none 会"啪"一下断开，透明化好看得多。 */
  transition: opacity var(--transition-base) var(--ease-enter),
              border-color var(--transition-base) var(--ease-enter);
}
.kb-col--doing {
  --col-hue: var(--role-active-hue);
  --col-ink: var(--role-active-ink);
  --col-surface: var(--role-active-surface);
  --col-wash: var(--role-active-wash);
  --col-edge: var(--role-active-edge);
  --col-glow: var(--role-active-glow);
}
.kb-col--done {
  --col-hue: var(--role-done-hue);
  --col-ink: var(--role-done-ink);
  --col-surface: var(--role-done-surface);
  --col-wash: var(--role-done-wash);
  --col-edge: var(--role-done-edge);
  --col-glow: var(--role-done-glow);
}
.kb-col:first-child { border-left: none; }
.kb-col__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  flex-shrink: 0;
  background: var(--col-band);
  box-shadow: inset 0 -1px var(--col-edge);
}
.kb-col__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  flex-shrink: 0;
  background: var(--col-ink);
  box-shadow: var(--col-glow);
}
/* 只在列里真有东西时脉冲（.is-live 由 col.total > 0 给）。
   0 条的列上闪着"活着"的点，是这一屏唯一的装饰性假信号。 */
.kb-col--doing .kb-col__dot.is-live { animation: kb-pulse 1.4s ease-in-out infinite; }
@keyframes kb-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(1.35); }
}
.kb-col__title {
  margin: 0;
  /* 2026-12-25 字号阶梯：看板列标题 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 600;
  letter-spacing: var(--letter-spacing-wide);
  /* 标题吃角色色的 ink（各档都过 AA 4.5:1），不再用中性 secondary ——
     三列标题的明度本来几乎一样，这是"并排看不出区别"的另一半原因。 */
  color: var(--col-ink);
  flex: 1;
  min-width: 0;
}
.kb-col__count {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--col-ink);
  font-variant-numeric: tabular-nums;
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--col-ink) 10%, transparent);
}
.kb-col__list {
  list-style: none;
  margin: 0;
  /* 上内边距**不能是 0**（2026-10-04 用户报"卡片和上边的看板类型的 title 之间没有间距"）：
     卡片自己的外边距只有 margin-bottom，首屏第一张会和列头那条色带直接贴死，
     看起来像色带把卡片压住了。12px 与左右两侧同档，四边才是齐的。 */
  padding: 12px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  -ms-overflow-style: none;
  flex: 1 1 auto;
  min-height: 0;
}
.kb-col__list::-webkit-scrollbar { display: none; }

/* 空列：宽度归零（轨道在 columnsStyle 里给 0fr），内容靠上面那条常驻的 overflow 裁掉并淡出。
   · 列头仍然是列头、底色仍然是那条 26% 的色带：verify-wb-colors 的 C3b 按
     `.kb-col__head` 与列身的相对亮度断言"标识压得住氛围"，塌缩态不能把这条作废
     （所以这里一个颜色都没改，只是把它裁没了）；
   · 分隔线走透明而不是 none：border-color 可过渡，收回时那条线是淡掉的，不会"啪"一下断；
   · pointer-events 关掉：0 宽的盒子上不该还能点到东西。 */
.kb-col.is-collapsed {
  border-left-color: transparent;
  opacity: 0;
  pointer-events: none;
}

/* ── 「显示更早的 N 条」：已完成列的续批按钮 ── */
.kb-col__more {
  list-style: none;
  margin-top: 4px;
}
.kb-col__more-btn {
  width: 100%;
  padding: 8px;
  border: 1px dashed var(--border-color);
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              border-color var(--transition-fast) var(--ease-custom);
}
.kb-col__more-btn:hover {
  color: var(--col-ink);
  border-color: var(--col-edge);
}
.kb-col__more-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* ── 卡片：浮起表面 + 静息阴影，hover 抬升 ── */
.kb-card {
  position: relative;
  /*
   * hover 渐隐的**纵向那层**：条带之外一律不透明，条带之内全透明。
   * 横向那层（见 .kb-card__actions 附近）照旧只管"右侧渐隐"，两层 **add** 起来正好是
   * 「只把操作组压住的那一条带洗掉，上面几行照旧读得到」。
   * ⚠️ 2026-10-02 修：遮罩原先只有横向一层，三行引文的卡 hover 一下，
   * **每一行**的右端都被洗掉 102px —— 按钮只压着最后一行，上面两行的尾巴却一起没了，
   * 右上角于是空出一大块（用户报的"hover 一片空白"）。
   * ⚠️ 合成方式必须是 **add**，不能是 intersect：intersect 只能把两层相乘，
   * 横向层在行 1、行 2 上本来就是 0（那正是要渐隐的），一相交它们就永远是 0 ——
   * 交集写出来跟单层一模一样（第一版就踩了这个，改完 11 条断言全绿、截图却没变）。
   * 两个数字都是从真实 DOM 量出来的（scripts/verify-wb-card-fade-band.cjs 守着几何，
   * 同脚本还直接数像素，守住"上面几行的字真的还在"）：
   *   · 21px：倒数第二行的行盒下沿 = 末行行高 16.5，更深一点的墨迹（中英混排的下伸部）
   *     实测在 18.3px —— 过渡带从它**下面**开始，那行就一像素都不受影响。
   *     （2026-10-30 卡片内边距 12→14，这四档整体 +2：墨迹到卡底的距离全跟着涨 2px。）
   *   · 16px：末行墨迹上沿实测 15.5px，按钮盒顶实测 12px —— 终点在墨迹上沿之下，
   *     整组按钮连同它的内边距都落在全透明区里，不会露出半截字形。
   * 元素比条带还矮时（单行引文 / 单行标题）两个 stop 都会被 clamp，等价于整行渐隐 ——
   * 那本来就是想要的结果。
   */
  --kb-mask-outside-band: linear-gradient(to bottom, #000 calc(100% - 21px), transparent calc(100% - 16px));
  padding: 14px;
  margin-bottom: 12px;
  /* 卡面材质：纸卡（圆角 + 静息浅阴影 + 悬浮抬升），**仍然不画 1px 描边**。
     2026-10-17 用户否掉的是"圆角 + 单 border"那一套（card 靠一圈线分隔）；
     2026-10-30 用户拿 Hallmark Coral 的任务看板做对照，要的是"桌面上的纸卡":
     分界由阴影和纸面本身的明度差承担，不是由线承担。所以：
       圆角 ✓ / 阴影 ✓ / 1px 描边 ✗ —— 这三者的取舍是这次改动的全部。
     阴影用 --shadow-card-rest，抬升用 --shadow-card-lift（两套主题各有一份）。 */
  border: 0;
  border-radius: 10px;
  background: var(--surface-elevated);
  /* 静息阴影比 --shadow-card-rest 再深一点：卡片现在落在**带角色淡底的列**上，
     通用卡片阴影（5% 透明度的冷蓝）在这种有底色的表面上几乎看不见，
     “纸卡”的边界就没了。数值只比令牌重一档，仍然远低于悬浮档。 */
  box-shadow: 0 1px 2px rgba(30, 58, 95, 0.07), 0 2px 10px -4px rgba(30, 58, 95, 0.10);
  cursor: pointer;
  transition:
    background var(--transition-fast) var(--ease-custom),
    box-shadow var(--transition-fast) var(--ease-custom),
    opacity var(--transition-fast) var(--ease-custom),
    transform var(--transition-fast) var(--ease-custom);
}
.kb-card:hover {
  /* 悬停只做"抬起来"：纸面颜色不变（换了底色就成"另一种卡"了），
     由阴影加深 + 1px 位移表达可点。 */
  box-shadow: var(--shadow-card-lift);
  transform: translateY(-1px);
}
/* 定位命中时的短暂高亮（约 0.9s 自动消退）：底色 + 柔光环，不画边框 */
.kb-card.is-locate-flash {
  background: var(--role-active-wash);
  box-shadow: 0 0 0 2px var(--role-active-edge), var(--shadow-card-lift);
}
/* 已取消的待处理卡：整体弱化（0.72），hover / 键盘聚焦时恢复满不透明以便阅读 */
.kb-card.is-cancelled { opacity: 0.72; }
.kb-card.is-cancelled:hover,
.kb-card.is-cancelled:focus-visible,
.kb-card.is-cancelled:has(:focus-visible) { opacity: 1; }
/* 卡片状态与列状态是同一套角色 —— "进行中"的卡和"进行中"的列必然同色，
   而不是靠两处各写一遍数值凑巧一致。

   ⚠️ 2026-10-05 第五轮：**进行中的卡不再换底色**。
   用户反馈「我非进行中的正常任务都是白色，进行中的是橙色有点奇怪」。
   上一版（第三轮）的判断是"卡片是信号、列身是氛围，所以卡片浓度要比列身高"，
   但漏了一层：**卡片落在哪一列是它自己的状态推出来的**（`is-running` ⇔ 进 进行中 列），
   于是卡面再染一遍色是**纯冗余**，代价却是同屏别的卡都白、唯独它一块暖色 ——
   读起来像"另一种卡"而不是"同一个卡在跑"。
   ⚠️ 2026-10-30：**卡片上不再画任何左侧竖条**。用户圈着"点开过的那张"卡的 3px 主色条说
   「这卡片不要左边框」。2026-10-17 把状态挪到左侧 3px 竖条上，是因为当时卡面是**平铺**的、
   自己没有边界；10-30 卡面恢复成纸卡（圆角 + 阴影）之后，那条竖条在 10px 圆角上会被
   切出一个直角楔子，读起来就是一圈没画完的边框 —— 而"分界靠阴影不靠线"正是纸卡这一版
   的前提。三种状态改成不带线的表达：
     · 进行中 → 它落在**进行中列**（色带 + 列身氛围）+ 卡片自己的活动行 / 进度条
     · 出错   → 卡面那层**淡红底**（底色，不是描边；见下）
     · 点开过 → 只剩 aria-current，视觉上不留标记（能留的都是"线"，而线正是要去掉的）
   ⚠️ 错误卡（.has-error）的淡红底**不能省**：
   出错是**跨列**的（待处理 / 已完成 列里会混着白卡），不染就扫不出哪条失败了。 */
.kb-card.has-error {
  background: var(--role-error-wash);
}

/* ── 封面：附件里第一张图（模板那段讲了为什么在最顶、为什么只画一张） ──────
   出血到卡片边缘：负外边距抵消 .kb-card 的 14px 内边距。它是这张卡的封面，
   不是卡里嵌的一个盒子（嵌进去就成 cards-inside-cards 了）。
   圆角只削上面两个、且比卡片自己的 --radius-lg 小 1px —— 卡片那圈 1px 边框
   会把内部圆角衬出来，不跟着收就会在角上露出一线底色。
   高度写死 72px 而不用 aspect-ratio：列宽是可拖的、窄屏还会堆叠，
   按比例算高度在窄列上会高得离谱；72px 在 300px 宽的卡上正好是一条认得出内容的横带。 */
.kb-card__cover {
  position: relative;
  display: block;
  width: calc(100% + 28px);
  height: 72px;
  margin: -14px -14px 10px;
  padding: 0;
  border: none;
  /* 封面出血到卡片边缘，所以上两个角必须跟卡片自己那颗圆角对齐（2026-10-30 卡面恢复圆角）。 */
  border-radius: 10px 10px 0 0;
  overflow: hidden;
  /* 2026-10-05：底色原来也是 --bg-subtle（白底上叠 2% 黑）。封面是**出血**到卡片
     边缘的 —— 上面那条负外边距抵消了 .kb-card 的 14px 内边距 —— 而卡片底是
     --wb-card-bg = --bg-container，两者并不同源。图片按 object-fit: cover 铺满，
     但加载中、或 onCoverError 撤块前后那一瞬，这一圈比卡片略暗的灰会露出来，
     在纯白卡上像一条没对齐的接缝。改成与卡片严格同底。 */
  background: var(--bg-container);
  cursor: zoom-in;
}
.kb-card__cover:focus-visible { outline: var(--focus-outline); outline-offset: -2px; }
.kb-card__cover-img {
  display: block;
  width: 100%;
  height: 100%;
  /* cover 而不是 contain：contain 会把 4K 截图缩成中间一小块、两侧留空，
     整张卡看着像图片没加载出来。裁掉两头 —— object-position 钉在上边，
     因为截图的重点几乎总在上面（标题栏 / 报错行 / 界面顶部），钉中间常只剩一片空白。 */
  object-fit: cover;
  object-position: top center;
  transition: transform var(--transition-base) var(--ease-custom);
}
/* 悬停放大的暗示：这张图是可以点开看大图的，不是一块装饰 */
.kb-card__cover:hover .kb-card__cover-img { transform: scale(1.04); }
/* 「还有 N 张」压在封面右下角。
   底色用 --bg-overlay（深浅两套主题下都是深色遮罩），字写死白 ——
   它压在**图片**上，跟主题色板没关系，用浅底深字那套令牌在这儿会瞎。 */
.kb-card__cover-more {
  position: absolute;
  right: 6px;
  bottom: 6px;
  padding: 0 5px;
  border-radius: var(--radius-base);
  background: var(--bg-overlay);
  color: #fff;
  font-size: var(--font-size-xs);
  line-height: 16px;
  font-variant-numeric: tabular-nums;
}

/* 首行：项目色标 + 标题 + 时间 —— 三者都是单行文本。
   baseline 而不是 center：三者的盒子高度天生不同（胶囊 18px = 16px 行高 + 上下各 1px 边框、
   标题 14px × 1.5 = 21px、时间是 11px 的默认行高），按 center 对的是**盒心**，
   盒心对齐了、里面那行字却各偏几 px；按基线才是三行字站在同一条线上。 */
.kb-card__row1 {
  display: flex;
  align-items: baseline;
  gap: 6px;
  min-width: 0;
  margin-bottom: 8px;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
}
.kb-card__time { margin-left: auto; flex-shrink: 0; font-variant-numeric: tabular-nums; }
/* ── 「用时 x」：跑完的任务独占一行（为什么不挤首行见模板里那段） ──────────
   字色比首行那段时间亮一档：相对时间是"什么时候的事"（背景），用时是用户盯着
   这一列时真正在找的东西，扫视时先落在它身上。
   不进 hover 那条右侧渐隐名单：字串短，渐隐起点在右侧 64px 处，
   加进去等于把它的尾巴（多半是"0 秒"）洗掉。 */
.kb-card__spent {
  margin: -2px 0 8px;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
/*
 * 两枚状态标（「AI 判定完成」/「等你回话」）所在的那一行。
 *
 * flex 而不是让两个 <p> 各自 inline-block：两者会落进同一个行盒，基线对齐时
 * 高度不一致（实测差 8px），看着像没对齐的故障。flex 下按 top 对齐、间距统一。
 * 单枚时与原来独占一行的观感一致 —— 上下间距由这里的 margin 决定
 * （spent 的下边距 8 → 这里 -2 → 净 6，与原来那枚标的 -4 只差 2px）。
 */
.kb-card__marks {
  display: flex;
  flex-wrap: wrap;
  align-items: flex-start;
  gap: 4px 6px;
  margin: -2px 0 8px;
}
/* 行内的两枚标不再自己带外边距（间距归上面的 gap / margin 管） */
.kb-card__marks .kb-card__auto-done,
.kb-card__marks .kb-card__awaiting,
.kb-card__marks .kb-card__cancelled { margin: 0; }
/* 「已取消」标：中性灰，不与成功 / 告警色抢语义；形状沿用同一套圆角矩形 */
.kb-card__cancelled {
  display: inline-block;
  max-width: 100%;
  padding: 0 5px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-base);
  background: var(--bg-subtle);
  color: var(--text-meta);
  font-size: var(--font-size-xs);
  line-height: 1.6;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/*
 * 「AI 判定完成」：卡片上紧跟「用时 x」的那一枚小标（模板那段的理由写在那里）。
 * 配色照抄项目色标那套（跟 surface-elevated 混，深浅两套主题自动成立），
 * 色相固定用成功色 —— 它说的是"这条已经落进「已完成」列了"这个事实。
 * 形状用圆角矩形而**不是胶囊**：胶囊在这张卡上是「项目名」的专用形状，
 * 两者会同时出现（卡片顶部一枚、这里一枚），同形状会让人以为它们是一类东西。
 * 宽度按内容收（inline-block）：整行铺满的话会看着像一条分隔线，而不是一枚标记。
 */
.kb-card__auto-done {
  display: inline-block;
  /* 悬停提示（模型给的依据）挂在整个 <p> 上，所以内边距留在 p 上而不是标自己身上 ——
     鼠标移到标右边的空白也要能出提示 */
  margin: -4px 0 8px;
  padding: 0 5px;
  border: 1px solid color-mix(in srgb, var(--color-success) 24%, var(--surface-elevated));
  border-radius: var(--radius-base);
  background: color-mix(in srgb, var(--color-success) 9%, var(--surface-elevated));
  color: color-mix(in srgb, var(--color-success) 62%, var(--text-primary));
  font-size: var(--font-size-xs);
  line-height: 1.6;
}
/*
 * 列表视图里那一枚**不带框**：那一格有探针按"整格只有一行"断言
 * （verify-wb-task-duration 的 E2 量的是格高 / line-height），带上边框和内边距
 * 就有把行高顶出去的风险 —— 而它要说的信息（"这条是判完成的"）只靠颜色 + 文字就说清了。
 */
.kb-table__auto-done {
  color: color-mix(in srgb, var(--color-success) 62%, var(--text-primary));
}
/*
 * 「等你回话」：已完成列里唯一需要用户动手的那一类。
 *
 * 形状沿用「AI 判定完成」那一枚（圆角矩形 + 极淡底 + 同色描边），只换色相：
 * 成功绿说的是"这条落进已完成列了"这个事实，琥珀说的是"还得你一句话"——
 * 两枚标会同时出现在这一列里，同形状才读得出"它们是一类东西（状态标）"。
 * 不用胶囊：胶囊在这张卡上是「项目名」的专用形状（同 .kb-card__auto-done 的理由）。
 *
 * 宽度按内容收（inline-block）：铺满整行会像一条分隔线，而不是一枚标记。
 */
.kb-card__awaiting {
  display: inline-block;
  max-width: 100%;
  margin: 0 0 2px;
  padding: 0 5px;
  border: 1px solid color-mix(in srgb, var(--color-warning) 26%, var(--surface-elevated));
  border-radius: var(--radius-base);
  background: color-mix(in srgb, var(--color-warning) 10%, var(--surface-elevated));
  color: color-mix(in srgb, var(--color-warning) 70%, var(--text-primary));
  font-size: var(--font-size-xs);
  line-height: 1.6;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/*
 * 列表视图那一枚：挂在状态列、**另起一行**。
 * 状态列宽 96px，「已完成」和「等你回话」并排塞不下（两枚各 60px 上下），
 * 而两行的行高代价只落在需要你回话的那几行上，比把字压成省略号强。
 * width: fit-content —— display:block 会铺满整格，看着像一颗按钮。
 */
.kb-table__awaiting {
  display: block;
  width: fit-content;
  margin-top: 3px;
  padding: 1px 6px;
  border-radius: var(--radius-base);
  background: var(--role-active-wash);
  color: var(--role-active-ink);
  font-size: var(--font-size-xs);
  white-space: nowrap;
}
.kb-card__title {
  margin: 0;
  /* 与色标 / 时间同排（见 .kb-card__row1）：必须压掉 flex item 默认的 min-width: auto，
     否则它"内容多宽就多宽"—— 色标缩不出省略号，时间也会被挤出卡片。

     基准尺寸必须是 0 而不是 auto：basis: auto 时标题的基准 = 整段文字的 max-content
     （一条任务标题动辄三四百 px），容器偏窄时负空间按「基准 × 收缩系数」分摊，
     基准只有几十 px 的色标被连累缩成 "zen-g…"（实测最长那张只剩 "z…"）——
     项目名是这枚胶囊存在的全部意义，缩掉它就白放在首行了。
     basis: 0 让标题基准归零 → 负空间几乎全归标题承担，色标保住全宽，
     标题在剩下的宽度里单行省略（见下面 white-space / text-overflow 那段）。 */
  flex: 1 1 0;
  min-width: 0;
  font-size: var(--font-size-base);
  /* 600 而不是 500：卡面恢复纸卡材质后，标题是这张卡唯一的"标题层"，
     500 和下面的引文（--text-secondary）几乎同重，扫一列时落不到点上。 */
  font-weight: 600;
  line-height: 1.5;
  color: var(--text-primary);
  /* 一行到底、超出打省略号（完整标题在原生提示里，见模板的 :title）。
     原来折两行（-webkit-line-clamp: 2）：首行被色标 + 时间挤掉之后，第二行常年只有
     小半行字，"折了却折不全"比直接省略更难扫读 —— 卡片的职责是"一眼认出是哪条"，
     不是把标题读完；要读全文有右侧编辑器。 */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* ── 所属项目色标（看板卡片 + 列表行共用一套，视图为「全部项目」时才渲染） ──
   原来只是一行灰字：扫一眼分不出哪几张卡是同一个项目的，而这正是它存在的理由。
   现在是一枚胶囊，三层颜色全部由项目色相混出，色相由项目路径哈希给出
   （见 utils/projectTag.ts，行内样式只塞一个 --tag-hue）。
   胶囊左侧原来还点了一枚同色实心圆点，2026-09-29 去掉：色相已经由胶囊自己的
   底色 / 描边 / 文字三层承载，再点一个圆点等于把同一个信号说两遍。

   三层颜色（底色 / 描边 / 文字）都由 color-mix 从同一个饱和色与**主题变量**混出来，
   而不是浅色一套、深色再覆写一套：--surface-elevated 就是卡片底色（深浅主题各有一个），
   混出来的标签天然"比卡片深一档"，两个主题都不用再挑第二组颜色 ——
   大面积淡色底正是深色主题最容易挑歪的地方。

   色相取值见 HUES 的注释：只占 140°–350° 半圈，避开卡片已经在用的报错红 / 运行橙。 */
.kb-card__project-chip,
.kb-table__project {
  /* 色相从行内样式来（两处都直接挂在胶囊元素自己身上，见 projectTagStyle）。
     兜底写在 var() 的第二参**而不是**这里再声明一次 --tag-hue：声明在这里会盖掉
     内联样式塞进来的值（第一版就这么写的，结果 62 枚色标全是同一个兜底蓝）。 */
  --tag-ink: hsl(var(--tag-hue, 200) 62% 44%);
  display: inline-block;
  max-width: 100%;
  padding: 0 6px;
  border: 1px solid color-mix(in srgb, var(--tag-ink) 24%, var(--surface-elevated));
  border-radius: var(--radius-pill);
  background: color-mix(in srgb, var(--tag-ink) 9%, var(--surface-elevated));
  color: color-mix(in srgb, var(--tag-ink) 62%, var(--text-primary));
  font-size: var(--font-size-xs);
  line-height: 16px;
  /* 胶囊靠 ellipsis 收尾而不是裁断：项目名长的（notebook2026）要能看出被截了 */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 卡片里与色标同排（.kb-card__row1 是 flex 行）：项目名长的（flowdash-md-preview）要能
   收缩出省略号而不是把时间挤出卡片。flex item 的 min-width 默认是 auto
   （= 内容宽），不显式压到 0 就永远不缩 —— 胶囊自己的 max-width/ellipsis 全都不生效。
   收缩只发生在胶囊身上：同行的 .kb-card__time 是 flex-shrink: 0。 */
.kb-card__row1 .kb-card__project-chip {
  flex: 0 1 auto;
  min-width: 0;
}
/* worktree 隔离徽标:不收缩、不换行,内容固定两字,比项目色标更窄 */
.kb-card__wt-chip {
  flex: 0 0 auto;
  padding: 0 5px;
  border: 1px solid var(--tint-primary-35, color-mix(in srgb, var(--color-primary) 35%, transparent));
  border-radius: var(--radius-pill);
  background: var(--tint-primary-12, color-mix(in srgb, var(--color-primary) 12%, transparent));
  color: var(--color-primary);
  font-size: var(--font-size-xs);
  line-height: 16px;
  white-space: nowrap;
}
/* AI 已合并:同一形状换成功色,和「隔离」并排时一眼分清"在隔离里跑"和"已经合回来了" */
.kb-card__wt-chip.kb-card__ai-merge {
  border-color: var(--tint-success-35, color-mix(in srgb, var(--color-success) 35%, transparent));
  background: var(--tint-success-14, color-mix(in srgb, var(--color-success) 14%, transparent));
  color: var(--color-success-dark, var(--color-success));
}
/* 列表行里要与任务名同行（.kb-table__name 是 inline）：
   抬 1px 是把胶囊的**文字基线**与同行任务名的基线对齐后做的光学微调——
   胶囊上下各多 3px 边框/内边距，纯基线对齐时看着略低。 */
.kb-table__project {
  margin-left: 6px;
  vertical-align: 1px;
}

/* ── 卡片上的「现在在干嘛」（只在任务正在跑时出现） ──
   与任务标题之间用一条浅虚线隔开：上面是"这是什么任务"，下面是"它现在怎么样了"。
   事实口径与右栏进度报告同源（服务端 jobActivity 那一份实现）—— 同一件事两处说，
   用词和取舍必须一致，所以这里的每一行都对着右栏那一行写 */
.kb-card__live {
  margin-top: 8px;
  padding-top: 8px;
  border-top: 1px dashed var(--border-color-light);
  min-width: 0;
}
.kb-card__live-meta {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
/**
 * 执行器品牌图标（卡片活动区 / 卡片引文 / 列表行三处共用同一个口径）。
 *
 * 12px 是量出来的：三处正文都是 var(--font-size-xs) = 11px，三种品牌标在这几处
 * 全是实心小色块，跟着 11px 走时细节糊成一团；抬到 12px 既能认出是哪家的标，
 * 又不比旁边的时间 / 工具次数抢眼。字号写在这一层（而不是给 img 写 px）是因为
 * TaskExecutorIcon 自带 `width: 1em`，父级字号定了它就跟着走。
 *
 * 图标不描边。早先给三个 icon 类加过一圈 1px currentColor 的描边（理由是彩色标压在
 * 白底上边界会糊），但品牌标原图自带留白、底色也不浅，描边反倒像给图标套了个方框，
 * 用户明确说不需要，已去掉。真遇到某张图在白底上糊，改图不改框。
 *
 * 两处各用各的类名（不共用一个 .kb-card__agent）：一个在活动区那一行里、一个在引文里，
 * 验证脚本按类名找元素时不会把两处搞混。
 */
.kb-card__live-agent,
.kb-card__quote-agent,
.kb-table__agent {
  display: inline-flex;
  align-items: center;
  flex: none;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}

/* 活动区那一行是 flex 行（gap: 6px），图标不用自己留间距；引文与列表行不是 flex，靠外边距推 */
.kb-card__live-agent,
.kb-table__agent { margin-right: 4px; }

/**
 * 引文里的图标与正文。
 *
 * 竖线（border-left）标的是"这是它说的原话"，图标是说话的人 —— 两者一起摆在引文开头：
 * 右边是那根竖线，图标紧贴它内侧，正文跟在图标后面。
 *
 * 布局是「图标 + 正文」的 flex 行（规则在下面 .kb-card__reply 处），不用负外边距把图标
 * 拽到竖线外面：那是个和 padding 数字的巧合游戏 —— 吃掉 padding-left(6px) 之后图标
 * 正好压在竖线上，要真挪出去得吃 14px 以上，而卡片本身只有 10px 内边距，再往外就捅到
 * 卡片边框；而且负外边距让图标落在内容盒之外，验证脚本量到的位置和肉眼看到的对不上
 * （本仓库第一次实现就在这儿栽了，见 .claude/rules/hmr-debug-check.md 的"看错元素"）。
 * flex 没有这些隐性约定：位置由布局算出来，量到的就是看到的。
 */
/* 正文那一块：占满剩余宽度。包一层是因为引文同时是"图标 + 正文"的 flex 行，
   line-clamp 要的 display:-webkit-box 和 flex 互斥，得落在正文这层上 */
.kb-card__reply-text { flex: 1 1 auto; min-width: 0; margin-left: 4px; }

/* 静默：卡片上最接近"可能卡住了"的信号，用告警色 */
.kb-card__live-silent { color: var(--color-warning-dark); }

/* ── 这条任务现在几成（主 Agent 估的百分比）──
   2026-10-14 从右栏「任务事实」搬过来（那一区整块下掉了，见模板里的注释）。
   形状沿用原来那条（3px / pill / --role-active-bar）—— 右栏整体那条是 4px，
   这里是"某一条任务"的注脚，细一档；两条都用同一个令牌，看起来才是一个东西。
   它**只在有数字时渲染**（v-if cardPercent），所以轨道不必考虑空态。 */
.kb-card__live-progress {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 5px 0 0;
}
.kb-card__live-bar {
  flex: 1;
  min-width: 0;
  height: 3px;
  border-radius: var(--radius-pill);
  background: var(--bg-active);
  overflow: hidden;
}
/* 与右栏那条同一个取舍：填充走 --role-*-bar（从 hue 调），**不吃 ink** ——
   从 ink 调出来的是灰褐/灰绿，正是"进度条偏深"那个反馈的成因
   （scripts/verify-wb-colors.cjs 的 C5 守着这一条） */
.kb-card__live-bar-fill {
  display: block;
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--role-active-bar);
  transition: width var(--transition-base) var(--ease-custom);
}
/* 数字右对齐、定宽：每 30s 报告刷新一次，宽度不钉住的话百分比一变整条就左右挪。
   卡片比右栏更窄，所以「AI 估计」这四个字用 xs 字号、与数字之间靠 gap 分开 */
.kb-card__live-pct {
  flex: none;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
.kb-card__live-pct-tag { margin-right: 4px; color: var(--text-meta); }

.kb-card__live-line {
  margin: 4px 0 0;
  font-size: var(--font-size-sm);
  line-height: 1.5;
  color: var(--text-meta);
  overflow: hidden;
  display: -webkit-box;
  /* 2026-11-13：2 → 1。实时流是扫读的（"它此刻在干嘛"），思考 / 回复各占一行、
     尾巴省略号，全文在 title；想细读点元信息行那枚「展开」（.is-expanded 解开 clamp）。
     两行长文会把同列卡片往下顶出好几行，扫读节奏就断了。 */
  -webkit-line-clamp: 1;
  line-clamp: 1;
  -webkit-box-orient: vertical;
  word-break: break-word;
}
/* 工具行：工具名（Edit / Bash）+ 参数段（通常是路径）。参数段等宽字体、从左截断
   （toolTargetDisplay 在 JS 里留尾切头），单行。拆两个 span 是为了让路径单独吃等宽字体，
   工具名仍走正文字体 —— 一行的"在做什么"里，名字是动词、路径是宾语，读法不同。 */
.kb-card__live-line.is-tool {
  -webkit-line-clamp: 1;
  line-clamp: 1;
}
.kb-card__tool-verb { margin-right: 4px; }
.kb-card__tool-target {
  font-family: var(--font-mono);
  /* 展开态下长路径要能折行（没有空格可断，只能按字符断）；收起态被 clamp:1 压成一行 */
  word-break: break-all;
}
/* 展开态：解开所有行的 clamp，让思考 / 回复 / 工具参数整段折行显示。
   display 回到 block（-webkit-box 与 line-clamp 绑定，解开时一并撤掉）。 */
.kb-card__live.is-expanded .kb-card__live-line {
  display: block;
  -webkit-line-clamp: unset;
  line-clamp: unset;
}
/* 思考那行比工具行**亮一档** —— 多数任务一句正文都不写，
   它是"它在干嘛"最直接的证据，不该和工具名一样灰 */
.kb-card__live-line.is-thought {
  color: var(--text-secondary);
  /* 2026-10-04：原本是 border-left: 2px solid var(--border-color-light)
     的缩进竖条（同 .kb-card__reply 那一套）。改成纯缩进。
     .kb-card__reply 自己那根暂时留着 —— verify-wb-card-reply.cjs:302
     断言 borderLeft === '2px'，要一起改探针，不在本轮。 */
  padding-left: 8px;
}
.kb-card__live-tag {
  margin-right: 4px;
  color: var(--text-meta);
}
/* 展开 / 收起钮：元信息行末尾一枚小字钮，margin-left:auto 推到行尾。
   不抢色（text-meta），hover 才提亮到 primary —— 它是辅助动作，不是这张卡的主角。 */
.kb-card__live-toggle {
  margin-left: auto;
  flex: none;
  padding: 0 4px;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-xs);
  font-family: inherit;
  line-height: 1.5;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
.kb-card__live-toggle:hover { color: var(--color-primary); background: var(--bg-subtle-hover); }

/* 完成后的回复摘录最多三行，完整内容保留在悬停提示里。 */
.kb-card__reply {
  display: flex;
  align-items: flex-start;
  margin: 8px 0 0;
  padding: 8px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-secondary);
  word-break: break-word;
}
.kb-card__reply-text {
  display: -webkit-box;
  -webkit-line-clamp: 3;
  line-clamp: 3;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

/* hover 才出现的操作组：绝对定位不占位，空闲时连点击也一起让开
   （否则隐形的按钮会吞掉本该落到卡片的点击） */
.kb-card__actions {
  position: absolute;
  right: 8px;
  bottom: 6px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding-left: 12px;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--transition-fast) var(--ease-custom);
}
/*
 * 浮出的两个触发条件：鼠标停在卡上，或者**键盘**把焦点送进来。
 *
 * ⚠️ 2026-10-05 重写，原先是 `:not(.is-opened):hover` + `:focus-within`，两条各自都出了岔子：
 *   · `:not(.is-opened)`（点开过的卡不响应 hover）想表达的是"这条任务正在编辑器里，
 *     卡片上别再摆一份执行 / 删除"。可编辑器弹窗盖住整个看板、鼠标根本够不到底下的卡片，
 *     于是这条规则**唯一能生效的时刻反而是关掉编辑器之后** —— 用户看到的是
 *     「hover 没反应，点一下（拿到焦点）反倒冒出来了」（2026-10-05 报的）。
 *   · `:focus-within` 想表达的是"键盘用户够得到这几个按钮"，但它**不只认键盘**：
 *     鼠标点一下卡片也算焦点在里面。于是点开一条任务、关掉编辑器
 *     （el-dialog 会把焦点还给触发它的那张卡片），按钮就停在卡上不走，直到点别处 ——
 *     那正是 2026-09-30 说的"点开之后按钮应该取消显示"，上一版没治到根上。
 * 现在两端都收窄到真正想要的那件事：**hover 一律浮出**（不再看 is-opened），
 * 焦点那一路只认 `:focus-visible`（键盘 Tab 出来的才算，鼠标点出来的焦点不算）。
 * 卡片自己拿到键盘焦点要写 `.kb-card:focus-visible`（`:focus-visible` 不会向上传给祖先），
 * 焦点落进组里的按钮要写 `:has(:focus-visible)`（`:focus-within` 那套不分键盘鼠标，用不了）——
 * 所以是三条，不是一条。键盘可达本身没丢：Tab 到卡片命中第一条，再 Tab 进按钮命中第二条。
 * 浮层与遮罩**成对**（遮罩是遮**字**的），下面几处 mask 的触发侧必须与这里逐字一致，
 * 只改一处会留下"按钮浮出来了但字白少一截 / 按钮没了字还在"的半吊子状态。
 */
.kb-card:hover .kb-card__actions,
.kb-card:focus-visible .kb-card__actions,
.kb-card:has(:focus-visible) .kb-card__actions {
  opacity: 1;
  pointer-events: auto;
}

/*
 * 操作组（绝对定位在右下角）会压在**卡片最后一行**的右端。这里**不用"给它加背景"的办法去盖**：
 *   · 面板/容器类底色 token 在深色主题下本身就是半透明的
 *     （--bg-panel-dark = rgba(255,255,255,.06)），拿它当浮层背景等于没挡；
 *   · 换成不透明的 --bg-container 又比卡片暗，左边缘会留一道色阶；
 *   · 而且浮层底色还得跟着 hover / focus-within / is-running 逐一对齐，很容易漏。
 * 改成把**底下的文字在右侧渐隐掉**：不涉及任何颜色，深浅主题都成立，也没有接缝。
 * （组内按钮本身是 transparent，所以必须让它所在区域完全透明，不能只减淡。）
 *
 * ⚠️ 渐隐必须**同时**限在纵向那条带里（`--kb-mask-outside-band` + 两层 add，
 * 2026-10-02 修）：操作组只压着**最后一行**（高 18px），而引文能到 3 行、活动区那行能到 2 行。
 * 只挂一层横向渐隐的话，**每一行**的右端都会被洗掉同样的宽度 —— 一张三行引文的卡，
 * hover 一下右上角就空出两大块空白（用户 2026-10-02 报的"hover 上一片空白"）。
 * 加上纵向那层之后，只有按钮真正压住的那一条带渐隐，上面几行照旧读得到。
 *
 * ⚠️ 遮的必须是「压在操作组底下的那一行」，**不是无脑遮标题**（2026-10-01 修）。
 * 操作组是 `bottom: 6px`，它压住的永远是卡片**最后一行**：卡片底下有活动区 / 引文时，
 * 那一行离标题隔着整整一段正文（实测标题墨迹带与按钮墨迹带相差 18~122px），
 * 再遮标题就是遮空气 —— 用户看到的是「hover 一下，标题右半截白掉了，而右下角的
 * 按钮根本没碰到它」。所以标题只在**它自己就是最后一行**时（从没跑过的待处理卡，
 * 卡里只有 row1 那一行）才渐隐：那种卡实测标题墨迹带下沿与按钮墨迹带上沿只差 1px
 * （`×` 是 14px 字号，往上探了 3.5px），尾巴确实压在按钮上。
 * 判据写成 `:has(~ ...)` 而不是在模板里算一个 is-sole-row 传进来：后者要跟四处 v-if
 * 手工对齐，以后卡片再加一行正文，漏改一处就又是同一个 bug。
 *
 * 渐隐位置按操作组的实际占位反推：
 *   · 正文行（活动区最后一行 / 引文）的元素右边缘 = 内容盒右边缘，组左边缘在内容盒
 *     右侧 ~92px 处（padding-left 12 + 「执行」32 + gap 2 + 「完成」32 + gap 2 + ×16… 实测组宽 96），
 *     所以 mask 在「距右侧 102px」处就完全透明 —— 留 4px 余量，按钮（含 padding）
 *     整个落在全透明区里，不会露出半截字形；再往左 16px 是淡出段。
 *   · 标题的右边缘**不是**内容盒右边缘：它右边还并排着一枚时间（`.kb-card__time`
 *     是 `margin-left: auto`），照搬 102px 会把标题多洗掉整整一枚时间那么宽（实测
 *     41px 宽的时间 = 多空 54px）。它真正要盖住的只有 [操作组左边缘 + 那 12px 内边距,
 *     标题右边缘] 这十来 px（时间串最短时最坏 ~20px），所以透明区取 52px、淡出段 16px。
 * 英文标签（Run / Stop / Done）比中文窄，组更小、左边缘更靠右，同样被完全透明区覆盖，不会失效。
 * 「停止」不用另算：它与「执行」同为 2 个汉字、同字号同内边距，宽度一模一样
 * （英文下 Stop 比 Run 宽约 3px，两处余量都吃得下），组宽不因卡片在跑而变。
 * 「完成 / 撤销」（2026-10-01 加）同理：两颗都是 2 个汉字，且在每张卡上最多出现一颗，
 * 所以**最宽的那种卡**（三颗按钮，实测组宽 96）仍是常数 —— 上面两组数字按它反推即可。
 * 只有两颗按钮的那张（自己跑完的已完成卡：执行 + ×）更窄，窄不会露字形，不用另算。
 */
/* 活动区的那一行：它渲染在哪一行取决于哪个字段有值（工具 / 思考 / 回复 / 只有时长），
   所以对**最后渲染出来的那个孩子**渐隐，而不是逐个类名去猜。
   触发侧（三条）与 .kb-card__actions 那组逐字一致 —— 成对，见那边的注释 */
.kb-card:hover .kb-card__live > :last-child,
.kb-card:focus-visible .kb-card__live > :last-child,
.kb-card:has(:focus-visible) .kb-card__live > :last-child,
/* 「最后回复」是卡片的最后一块，操作组正压在它右下角 */
.kb-card:hover .kb-card__reply,
.kb-card:focus-visible .kb-card__reply,
.kb-card:has(:focus-visible) .kb-card__reply {
  /* 层序 = 「上面横向渐隐、下面带外不透明」，两层 add（= mask-composite 的默认值，
     这里显式写出来：这一行是这个效果的全部机关所在，写出来才看得见）。
     推导见 .kb-card 上 --kb-mask-outside-band 那段 —— **不能改成 intersect**。 */
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 118px), transparent calc(100% - 102px)), var(--kb-mask-outside-band);
  mask-image: linear-gradient(to right, #000 calc(100% - 118px), transparent calc(100% - 102px)), var(--kb-mask-outside-band);
  -webkit-mask-composite: source-over;
  mask-composite: add;
}
/* 标题：只在它自己是卡片最后一行时才遮（判据与理由见上），位置按标题自己的右边缘另算。
   `~ *:not(.kb-card__actions)` = 「row1 后面还有别的兄弟节点」，操作组本身不算。
   单行元素：纵向那层的两个 stop 都被 clamp 掉 → 与改动前的整行渐隐等价。
   触发侧同样与 .kb-card__actions 那组逐字一致。 */
.kb-card:hover .kb-card__row1:not(:has(~ *:not(.kb-card__actions))) .kb-card__title,
.kb-card:focus-visible .kb-card__row1:not(:has(~ *:not(.kb-card__actions))) .kb-card__title,
.kb-card:has(:focus-visible) .kb-card__row1:not(:has(~ *:not(.kb-card__actions))) .kb-card__title {
  -webkit-mask-image: linear-gradient(to right, #000 calc(100% - 68px), transparent calc(100% - 52px)), var(--kb-mask-outside-band);
  mask-image: linear-gradient(to right, #000 calc(100% - 68px), transparent calc(100% - 52px)), var(--kb-mask-outside-band);
  -webkit-mask-composite: source-over;
  mask-composite: add;
}
.kb-card__btn {
  position: relative;
  border: none;
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-xs);
  line-height: 18px;
  padding: 0 5px;
  border-radius: var(--radius-base);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：文字按钮实测高 18~20px（「执行/完成/停止/×」）→ 视觉不变，
   命中区纵向扩到 28px（横向按内容宽，≥28px） */
.kb-card__btn::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: var(--hit-target);
  transform: translate(-50%, -50%);
}
.kb-card__btn:hover { color: var(--color-primary); background: var(--bg-subtle-hover); }
.kb-card__btn--danger { font-size: var(--font-size-base); padding: 0 4px; }
.kb-card__btn--danger:hover { color: var(--color-danger-light); }
/*
 * 「停止」**不用红色**：它跟 × 永远同框（一条在跑的任务卡上就这两个按钮），
 * 两颗都染红就只剩位置能区分了，而位置恰恰是最不该被依赖的那个线索。
 * 用告警色（--color-warning）：这张卡所在的列本来就是它染的（进行中列的色带 / 列身），
 * 同一行最右边的「静默 x 分」也是它 —— 停止是这个状态自带的动作，
 * 让它跟"正在跑"共用一套颜色，读起来是"对当前状态下手"；
 * 红留给 ×，含义收窄成唯一一个：把任务整个删掉。
 */
.kb-card__btn--stop:hover { color: var(--color-warning-dark); background: var(--bg-subtle-hover); }
/*
 * 「完成」用成功色、「撤销」用主色 —— 与「停止」用告警色同一条思路：
 * 颜色说明**这一下会对任务做什么**（收进已完成 / 只是把标记退回来），
 * 而不是给按钮排名次。红仍然只留给 ×。
 */
.kb-card__btn--done:hover { color: var(--color-success-dark); background: var(--bg-subtle-hover); }
.kb-card__btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/*
 * 出错卡上的「重试」：卡面上唯一一颗常驻动作（其余都在 hover 遮罩里）。
 * 颜色走角色 error 的三支（edge / surface / ink）—— 它修饰的是卡片**当前的状态**，
 * 不另起一个色相，也不跟动作组抢"哪颗是主按钮"。位置在动作组之前（遮罩锚点在最后一行）。
 */
.kb-card__retry {
  position: relative;
  display: inline-block;
  margin-top: 6px;
  padding: 2px 10px;
  border: 1px solid var(--role-error-edge);
  border-radius: var(--radius-pill);
  background: var(--surface-elevated);
  color: var(--role-error-ink);
  font-size: var(--font-size-xs);
  line-height: 18px;
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：胶囊实测 24px 高 → 命中区纵向扩到 28px，视觉不变 */
.kb-card__retry::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.kb-card__retry:hover { background: var(--role-error-surface); }
.kb-card__retry:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* 空列只说"这列没有卡片"：一行灰字，不套框、不铺底。
   虚线框留给真正是"动作/放置目标"的那一枚（.kb-col__add-btn），
   两者长得像会让人以为空列也能点。
   不强行竖直居中：列表是普通块流（卡片靠 margin 排），把 li 撑满要改列表的
   display，代价比收益大 —— 一行提示贴近列头本来也是看板惯常的读法。 */
.kb-col__empty {
  padding: 18px 8px;
  margin: 0 2px;
  text-align: center;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  list-style: none;
}

/* ── 「新建任务」幽灵项（常驻待处理列末尾） ─────────────
   虚线 + 透明底，与实心卡片拉开层级：一眼能看出它是"动作"不是"任务"。
   宽度 100% 对齐上面的卡片内容盒（列表本身有 0 8px 内边距），不比卡片宽也不比它窄。 */
.kb-col__add {
  list-style: none;
  margin: 0;
  padding: 0;
}
.kb-col__add-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 5px;
  width: 100%;
  padding: 5px 10px;
  font-size: var(--font-size-sm);
  line-height: 20px;
  color: var(--text-meta);
  background: transparent;
  border: 1px dashed var(--border-color-medium);
  border-radius: var(--radius-lg);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              border-color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
.kb-col__add-btn:hover {
  color: var(--color-primary);
  border-color: var(--color-primary);
  background: var(--bg-subtle);
}
.kb-col__add-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.kb-col__add-plus { font-size: var(--font-size-base); line-height: 1; }
/* 列空时它同时是空状态：撑高成一个"落点"，别让整列只剩一粒小按钮 */
.kb-col__add-btn--solo { padding: 18px 8px; }

/* ── 列表视图 ───────────────────────────────────────── */
.kb__table-wrap {
  flex: 1 1 auto;
  min-height: 0;
  overflow: auto;
}
.kb-table {
  width: 100%;
  /* fixed 是这两列能露出来的前提（2026-09-30 修）：
     默认的 auto 布局按**内容**算列宽，而「任务」那一格里有两段 white-space: nowrap
     的正文（.kb-table__name 的长标题、.kb-table__live 的回复摘录），
     它的 max-content 宽度（实测 1055px）远大于容器（918px）。
     auto 布局下表格不会裁掉超宽的那一格，而是把整张表撑到 1181px 横向溢出，
     右边的「状态 / 时间」两列被推出可视区右侧 —— DOM 里量得到、屏幕上没有。
     fixed 下未声明宽度的列平分剩余空间，nowrap 正文由各自的 ellipsis 收尾。 */
  table-layout: fixed;
  border-collapse: collapse;
  font-size: var(--font-size-sm);
}
.kb-table__th {
  position: sticky;
  top: 0;
  z-index: 1;
  text-align: left;
  padding: 7px 10px;
  /* 2026-12-25 字号阶梯：表头 11 → 12，与其它页表格表头对齐 */
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--text-meta);
  background: var(--glass-bg);
  backdrop-filter: var(--glass-filter);
  -webkit-backdrop-filter: var(--glass-filter);
  border-bottom: 1px solid var(--border-color);
  white-space: nowrap;
}
.kb-table__th--narrow { width: 96px; }
/* 时间列比状态列宽：加了「用时」之后是「用时 12 分 · 3 小时前」，96px 装不下
   （fixed 布局下不会裁，会直接把那一格撑成两行，行高跟着跳）。
   这点宽度是从「任务」列那格拿的 —— 它本来就靠 ellipsis 收尾，多让 52px 代价最小。 */
.kb-table__th--time { width: 148px; }
.kb-table__row {
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom);
}
.kb-table__row:hover { background: var(--bg-container-hover); }
.kb-table__row.is-locate-flash { background: var(--role-active-wash); }
.kb-table__td {
  padding: 8px 10px;
  border-bottom: 1px solid var(--border-color);
  color: var(--text-secondary);
  vertical-align: middle;
}
.kb-table__td--num { font-variant-numeric: tabular-nums; }
/* 列表视图的时间格是**独立一列**，宽度自己说了算（见 .kb-table__th--time），
   所以两个事实并排放：「用时 12 分 · 3 小时前」。
   不换行：换行会把这一行的行高只由它决定，整张表参差不齐；
   宽度不够时省略号收尾（title 里有完整内容），而不是让它换行。 */
.kb-table__time { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
/* 与卡片那行同一档语义：用时是"要读的"，相对时间是"背景" */
.kb-table__dur { color: var(--text-primary); }
.kb-table__time-sep { margin: 0 3px; opacity: .55; }
.kb-table__name { color: var(--text-primary); }
/* 列表行里那枚「N 张图」：摆在**名字之前**（模板那段讲了为什么）。
   只给颜色、不给框也不给内边距 —— 这一格的行高必须跟 .kb-table__time 一样紧，
   带内边距的标会把行顶出去（同 .kb-table__auto-done 的那条理由）。
   字号比正文小一档但**不改行高**：inline 元素的 font-size 不参与行盒高度计算，
   行盒由所在行的 strut 定，所以这一格的高度与没有这枚标时逐像素相同。 */
.kb-table__shots {
  border: none;
  background: transparent;
  padding: 0;
  margin-right: 6px;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--font-size-xs);
  cursor: zoom-in;
}
.kb-table__shots:hover { color: var(--color-primary); }
.kb-table__shots:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
/* .kb-table__project 的样式与卡片那枚共用，见上方 .kb-card__project-chip 一段 */
/* 进行中那一行的"跑到哪了"：与任务名同一格，占满剩余宽度后省略号收尾 */
.kb-table__live {
  display: block;
  margin-top: 2px;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.kb-table__live-silent { margin-left: 6px; color: var(--color-warning-dark); }
/* 进度（「AI 估计 22%」）：与卡片那条进度条同一份数据，这一行只放得下数字。
   不跟着 .kb-table__live-silent 用告警色 —— 它不是异常信号，是常规元信息 */
.kb-table__pct { margin-left: 6px; font-variant-numeric: tabular-nums; }
/* 「最后回复」在列表行里用同一根引用竖线（与看板卡片的 .kb-card__reply 同一个含义）。
   不写 padding-left：图标与正文之间已经由 .kb-table__agent 的右外边距管着，
   再叠一层内边距会把图标推到正文上去（与卡片那边同一条坑）。 */
/* 2026-10-04：原本是 border-left: 2px 缩进竖条，改成纯 padding。 */
.kb-table__live--reply {
  padding-left: 8px;
  color: var(--text-secondary);
}
.kb-table__status {
  font-size: var(--font-size-xs);
  padding: 1px 6px;
  border-radius: var(--radius-base);
  background: var(--bg-subtle);
  color: var(--text-secondary);
}
.kb-table__status.is-doing { color: var(--color-warning-dark); }
.kb-table__status.is-done { color: var(--color-success-dark); }
.kb-table__empty {
  text-align: center;
  padding: 28px 10px;
  color: var(--text-meta);
}

/* ── 窄屏：三列竖排 ─────────────────────────────────── */
/* 手机宽度下横排三列每列只剩 1/3 屏，卡片标题一律成省略号，不如竖着排、整块滚动。
   这里切的是 display 而**不是** grid-template-columns：轨道数由 columnsStyle 内联
   给出（= 列数，见脚本里的注释），媒体查询压不过内联样式，而 display 不受它影响。 */
@media (max-width: 860px) {
  .kb__columns {
    display: block;
    overflow-y: auto;
  }
  .kb-col {
    border-left: none;
    border-top: 1px solid var(--border-color);
  }
  .kb-col:first-child { border-top: none; }
  /* 每列不再各自滚：一屏三个滚动区手感很碎，交给外层整块滚 */
  .kb-col__list { overflow: visible; }
  /* 竖排时没有"宽度"可以让，空列改成**高度**归零（同一条语义：没内容就不占地方）。
     这里不用 display:none —— 那会让这一列整个退出布局，而响应式探针是按
     "下一列的 top = 上一列的 bottom"量竖排顺序的（verify-wb-responsive W6e），
     元素一没盒子那个断言就读到 top=0 而假红。高度 0 保住"它还在流里"这件事。 */
  .kb-col.is-collapsed { height: 0; border-top-color: transparent; }
}
</style>
