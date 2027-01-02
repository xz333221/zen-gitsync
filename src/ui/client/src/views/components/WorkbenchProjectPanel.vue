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
  多项目编排台 · 左栏上半：项目列表。

  数据全部来自 GET /api/workbench/projects（服务器已算好 Git 状态与任务统计），
  这个组件只负责排版，不做任何推导。

  三处刻意的克制：
    1. Git 状态三态——exists=false 才显示「目录不存在」，exists=null（没探到）什么都不显示。
       宁可没有标记，也不谎报"你的目录没了"。
    2. 分支位只放**真的分支**：不是 Git 仓库时整段不显示（用户看这里没有分支图标就知道了，
       不必再用文字重复一遍"不是仓库"）。徽标位只留给需要动作的信号，
       否则一行里塞四五个标签，项目名会被挤成省略号。
    3. 进度行只给**有任务**的项目：total=0 时整行不渲染。一排「0/0 任务完成」+ 一条空进度条
       全是噪声，占的行高还让有任务的项目不显眼；没有进度行本身就是"这儿还没开工"的信号。

  图标位（2026-10-13 补）：优先用**项目自己的 favicon**（服务端探测，见 projectIcon.js），
  没找到 / 加载失败才退回文件夹图标 —— 十几个项目排在一起时，图标是名字之外唯一的辨识线索。
  图标槽 32px、跨 row1 + row2 两行（用户："弄大一些，占 2 行的位置"）；加载失败会记下
  那个地址（useIconFallback），不再重试。「常用目录」卡片用的是同一枚图标、同一套兜底。
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref } from 'vue'
import { $t } from '@/lang/static'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Trash as Delete, FolderOpen as FolderOpened, MoreHorizontal as MoreFilled, GitBranch } from 'kubai-icons-vue/line'
import ProjectOpenMenuList from '@components/ProjectOpenMenuList.vue'
import { useIconFallback } from '@/composables/useIconFallback'
// 「打开文件夹」那一键直达仍走这个 composable（端点映射与顶栏目录选择器共用一份）；
// 菜单里的其余动作（终端 / 新标签页跑 g ui / 复制名称与路径 / 各工具权限档）已经搬进
// ProjectOpenMenuList —— 工作台与「项目管理」视图共用同一份菜单，不会各自漂移。
import { openPathInFileManager } from '@/composables/useDirectoryOpenActions'
import type { ProjectSummary } from '@/types/workbench'
import { relativeTimeFromIso } from '@/utils/relativeTime'

const props = defineProps<{
  projects: ProjectSummary[]
  selectedKey: string
  loading: boolean
  /**
   * 标题行最左要不要挂「收起左栏」按钮。
   * 2026-10-27 从看板顶栏搬过来（用户：顶栏那一块没用，开合按钮放到项目列表前边）——
   * 只在宿主能真的收起这一栏时才显示，收起后的开合入口由宿主另画。
   */
  collapsible?: boolean
}>()

const emit = defineEmits<{
  /** project 为 null 表示选中「全部项目」 */
  select: [project: ProjectSummary | null]
  /** 请求把这一行从工作台清单里移除（目录已不存在那行的删除按钮） */
  remove: [project: ProjectSummary]
  /** 点标题行那枚「收起左栏」按钮（是否可用由 collapsible 决定） */
  collapse: []
}>()

/** 有活跃执行的排前面，再按最后活跃时间倒序，最后是路径名——保证"正在动的"永远在第一屏 */
const ordered = computed(() => {
  return [...props.projects].sort((a, b) => {
    if ((a.stats.runningJobs > 0) !== (b.stats.runningJobs > 0)) {
      return a.stats.runningJobs > 0 ? -1 : 1
    }
    const ta = a.stats.lastActiveAt || ''
    const tb = b.stats.lastActiveAt || ''
    if (ta !== tb) return tb.localeCompare(ta)
    return a.name.localeCompare(b.name)
  })
})

// ── 列表密度：简洁 / 详情（持久化） ─────────────────────────────────────
// 项目行的分支（row2）与任务进度（row3）默认收起、hover / 键盘聚焦才展开；
// 想一直看全每一行时切到「详情」—— 两种形态都基于同一份行结构，只切换是否常显。
// 偏好落地 localStorage：刷新 / 重进工作台保持上一次的选择。
const LIST_MODE_KEY = 'wb.projListMode.v1'
const detailMode = ref((() => {
  try {
    return localStorage.getItem(LIST_MODE_KEY) === 'detail'
  } catch {
    return false
  }
})())
function setDetailMode(detail: boolean) {
  detailMode.value = detail
  try {
    localStorage.setItem(LIST_MODE_KEY, detail ? 'detail' : 'compact')
  } catch {
    /* 隐私模式 / 配额超限：不持久化也不影响本次使用 */
  }
}

/** 任务计数的口径说明（总任务 = 待处理 + 进行中 + 已完成；与看板列头同一组数）。 */
function statsBreakdown(stats: { total: number; todo: number; doing: number; done: number }): string {
  return $t('@WORKBENCH:共 {total} 个任务（待处理 {todo} / 进行中 {doing} / 已完成 {done}）', {
    total: stats.total,
    todo: stats.todo,
    doing: stats.doing,
    done: stats.done,
  })
}

// ── 筛选（纯前端） ──────────────────────────────────────────────────
// 项目清单本来就整份在内存里（GET /api/workbench/projects 一次给全），
// 筛选再走一趟后端只会多一次往返和一次"筛选态与服务端口径不一致"的可能，
// 所以这里就地对 ordered 过滤。
const query = ref('')
const onlyWithTasks = ref(false)
const hideNonGit = ref(false)

const filtering = computed(
  () => !!query.value.trim() || onlyWithTasks.value || hideNonGit.value
)

/** 两个过滤开关里有没有开着的 —— 给漏斗入口的 is-on 信号用（开关收进下拉后，
 *  没这个信号用户看不出"列表被筛过"。query 不算：搜索框自己有展开态可看）。 */
const filtersActive = computed(() => onlyWithTasks.value || hideNonGit.value)

/**
 * 筛选结果。三条规则刻意各自独立（可叠加）：
 *   · 「只看有任务」用 stats.total === 0 —— 与左栏进度行"没有就不显示"同一个口径；
 *   · 「隐藏非 Git」只隐藏**明确探到不是仓库**的（isGitRepo === false）。
 *     isGitRepo === null 是"没探到"，把它当成非仓库藏掉就是谎报，与分支位那条克制同源；
 *   · 搜索同时匹配名称与路径（按路径找更快，名字记不全时用得上）。
 */
const visible = computed(() => {
  const q = query.value.trim().toLowerCase()
  return ordered.value.filter((p) => {
    if (onlyWithTasks.value && p.stats.total === 0) return false
    if (hideNonGit.value && p.git && p.git.isGitRepo === false) return false
    if (!q) return true
    return p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q)
  })
})

function clearFilters() {
  query.value = ''
  onlyWithTasks.value = false
  hideNonGit.value = false
}

/* ── 搜索框的展开态（2026-10-16） ──────────────────────────────────
   搜索从筛选条搬到了标题行右侧，形态收成"一枚放大镜、点开展开"——
   与看板标题行那枚（WorkbenchBoard 的 .board__head-search）同一交互。
   标题行是"这是哪个面板"的地方，常驻一个搜索框太吵；而项目数
   （原标题旁的 .proj__count）去掉后，那个位置正好给这枚图标。
   收起判据沿用看板那份：空词失焦收起，有词失焦不收起
   （筛选结果还在屏幕上，收起来会让人以为筛选没了）。 */
const searchOpen = ref(false)
const searchInputRef = ref<HTMLInputElement | null>(null)
function toggleSearch() {
  searchOpen.value = !searchOpen.value
  if (searchOpen.value) {
    nextTick(() => searchInputRef.value?.focus())
  }
}
function onSearchBlur() {
  if (!query.value.trim()) searchOpen.value = false
}

const totals = computed(() => props.projects.reduce(
  (acc, p) => ({
    running: acc.running + p.stats.runningJobs,
    todo: acc.todo + p.stats.todo,
    doing: acc.doing + p.stats.doing,
    done: acc.done + p.stats.done,
    total: acc.total + p.stats.total,
  }),
  { running: 0, todo: 0, doing: 0, done: 0, total: 0 }
))

/**
 * 左栏那一行的分支文案。**空串 = 这行不显示**：
 * 不是 Git 仓库时不留文字 —— 那一格空着本身就是"这儿没有分支"的信号，
 * 再写一句「不是 Git 仓库」只是把行撑长、把项目名挤成省略号。
 */
function gitLine(p: ProjectSummary): string {
  if (!p.git) return ''
  if (p.git.isGitRepo === null) return $t('@WORKBENCH:未知')
  if (!p.git.isGitRepo) return ''
  if (p.git.detached) return $t('@WORKBENCH:游离 HEAD')
  return p.git.branch || $t('@WORKBENCH:未知')
}

/** 有没有分支可挂图标：只有真的落在某个分支上（含游离 HEAD）才算，"未知"没有 */
function hasBranchIcon(p: ProjectSummary): boolean {
  return !!(p.git && p.git.isGitRepo && (p.git.detached || p.git.branch))
}

// ── 项目图标（favicon） ────────────────────────────────────────────────
// 加载失败就当场退回文件夹图标（见 useIconFallback：按**地址**记，项目换了图标
// 会拿到新地址、自动重试一次）。
const { isIconBroken, markIconFailed } = useIconFallback()

// ── 打开方式菜单（hover 才出现的第二个按钮） ──────────────────────────
// 用 el-popover + manual trigger，和顶栏的工具菜单同一套做法：
//   1. trigger 不能是 IconButton 那类"根节点是组件"的元素（拿不到可靠 reference），
//      这里 reference 是原生 <button>，但菜单项点完还要手动关，所以仍然走 manual；
//   2. 每行各有一个 popover，隐藏的那些内容也留在 DOM 里 —— "点外面关闭"不能只查
//      第一个 .proj-open-menu（很可能命中隐藏的那个），必须把所有同名 popper 都过一遍，
//      再单独记住当前展开行的触发按钮（点它只该切换，不该先关再开）。
const openMenuKey = ref<string | null>(null)
const menuTriggerEl = ref<HTMLElement | null>(null)

function toggleOpenMenu(p: ProjectSummary, e: MouseEvent) {
  if (openMenuKey.value === p.key) {
    openMenuKey.value = null
    return
  }
  menuTriggerEl.value = e.currentTarget as HTMLElement
  openMenuKey.value = p.key
}

function closeOpenMenu() {
  openMenuKey.value = null
}

function onDocumentMouseDown(e: MouseEvent) {
  if (!openMenuKey.value) return
  const target = e.target as Node | null
  if (!target) return
  if (menuTriggerEl.value?.contains(target)) return
  for (const el of Array.from(document.querySelectorAll('.proj-open-menu'))) {
    if (el.contains(target)) return
  }
  openMenuKey.value = null
}

onMounted(() => document.addEventListener('mousedown', onDocumentMouseDown, true))
onBeforeUnmount(() => document.removeEventListener('mousedown', onDocumentMouseDown, true))

/**
 * 行上那颗「打开文件夹」一键直达（菜单里的同名动作在 ProjectOpenMenuList 里）。
 * 这一颗留在宿主，是因为它是行级 affordance、不属于「打开方式」菜单 ——
 * 最常用的动作不该多点一次。
 */
async function openInFileManager(p: ProjectSummary) {
  closeOpenMenu()
  const r = await openPathInFileManager(p.path)
  if (r.success) ElMessage.success(r.message || $t('@WORKBENCH:已在文件管理器中打开文件夹'))
  else ElMessage.error(r.error || $t('@WORKBENCH:打开文件夹失败'))
}

/**
 * 「从清单移除」：目录已经不在了，这一行留着只会一直占位，而用户唯一想做的就是把它清掉。
 *
 * 弹确认框，而且**必须把"任务不会被删"写进去**：这个动作看着像删除，
 * 而项目清单里有一半条目是靠任务撑着的（服务端 hiddenProjects.js 有完整说明），
 * 用户不点这一下就会以为那些任务也跟着没了。不确认反而更糟：误点一次就没有退路。
 *
 * 有任务和无任务用两句文案：后者少一段解释，但更重要的是**不谎报影响面**——
 * 统一一句"你的 N 条任务还在"在 N=0 时读起来像出了 bug。
 */
async function confirmRemove(p: ProjectSummary) {
  const name = p.name || p.path
  const msg = p.stats.total > 0
    ? $t('@WORKBENCH:移除项目「{name}」？会从常用目录和项目列表中去掉它。该项目的 {n} 条任务不会被删除，仍可在「全部项目」下查看。', { name, n: p.stats.total })
    : $t('@WORKBENCH:移除项目「{name}」？会从常用目录和项目列表中去掉它。', { name })
  try {
    await ElMessageBox.confirm(msg, $t('@WORKBENCH:移除项目'), {
      confirmButtonText: $t('@WORKBENCH:移除'),
      cancelButtonText: $t('@WORKBENCH:取消'),
      type: 'warning',
    })
  } catch {
    return
  }
  emit('remove', p)
}
</script>

<template>
  <section class="proj" :class="{ 'is-detail': detailMode }">
    <header class="proj__head">
      <!-- 收起左栏（2026-10-27 从看板顶栏搬来）：放在标题最前，和「项目列表」同一行。
           无边框图标按钮 —— 这一行右侧的漏斗/搜索是框式控件，两个不同职能不该同形。
           收起后这枚随面板一起消失，宿主在看板标题行补一枚展开按钮（.board__fold-btn）。 -->
      <button
        v-if="collapsible"
        type="button"
        class="proj__fold-btn board__fold-btn"
        :title="$t('@WORKBENCH:收起项目列表')"
        :aria-label="$t('@WORKBENCH:收起项目列表')"
        aria-expanded="true"
        @click="emit('collapse')"
      >
        <!-- chevrons-left（Tabler icons，MIT）：展开态那枚（看板标题行）是反方向 -->
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
          <path d="M11 7l-5 5l5 5" />
          <path d="M17 7l-5 5l5 5" />
        </svg>
      </button>
      <h3 class="proj__title">{{ $t('@WORKBENCH:项目列表') }}</h3>
      <!-- 过滤入口（2026-10-16 用户要求）：漏斗图标 + 点击展开下拉，
           原来的「只看有任务 / 隐藏非 Git」两个开关从卡片下方那行搬进下拉 ——
           那一行只剩两个按钮纯占位。开关收进下拉后靠漏斗图标的 is-on 变色提示
           "有筛选在生效"（下拉藏了状态，入口必须自己会说话）。 -->
      <el-popover
        v-if="projects.length > 0"
        trigger="click"
        placement="bottom-end"
        :width="168"
        :show-arrow="false"
        :offset="6"
        :teleported="true"
        popper-class="proj-filter-popper"
      >
        <template #reference>
          <button
            type="button"
            class="proj__filter-btn"
            :class="{ 'is-on': filtersActive }"
            :aria-label="$t('@WORKBENCH:筛选项目列表（只看有任务 / 隐藏非 Git）')"
            :title="$t('@WORKBENCH:筛选项目列表（只看有任务 / 隐藏非 Git）')"
          >
            <!-- filter.svg（Tabler icons，MIT）：漏斗 = 过滤 -->
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M4 4h16v2.172a2 2 0 0 1-.586 1.414l-4.414 4.414v7l-6 2v-8.5l-4.48-4.928a2 2 0 0 1-.52-1.345v-2.227" />
            </svg>
          </button>
        </template>
        <div class="proj__toggles">
          <button
            type="button"
            class="proj__toggle"
            :class="{ 'is-on': onlyWithTasks }"
            :aria-pressed="onlyWithTasks"
            @click="onlyWithTasks = !onlyWithTasks"
          >
            <span>{{ $t('@WORKBENCH:只看有任务') }}</span>
            <!-- check.svg（Tabler icons，MIT）：选中打勾 -->
            <svg v-if="onlyWithTasks" class="proj__toggle-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M5 12l5 5l10-10" />
            </svg>
          </button>
          <button
            type="button"
            class="proj__toggle"
            :class="{ 'is-on': hideNonGit }"
            :aria-pressed="hideNonGit"
            @click="hideNonGit = !hideNonGit"
          >
            <span>{{ $t('@WORKBENCH:隐藏非 Git') }}</span>
            <svg v-if="hideNonGit" class="proj__toggle-check" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M5 12l5 5l10-10" />
            </svg>
          </button>
        </div>
      </el-popover>

      <!-- 搜索（2026-10-16 从下面的筛选条搬到这里）：默认只露一枚放大镜，
           点开输入框才展开。原标题右侧那枚常驻项目数（.proj__count）去掉 ——
           同一个数字左栏「全部项目」行还有一份；筛选中的匹配数
           不跟着常驻，改成展开态下输入框右边一枚小字（.proj__search-meta）。 -->
      <div v-if="projects.length > 0" class="proj__search" :class="{ 'is-open': searchOpen }">
        <input
          v-show="searchOpen"
          ref="searchInputRef"
          v-model="query"
          class="proj__search-input"
          type="search"
          :placeholder="$t('@WORKBENCH:搜索项目名称或路径')"
          :aria-label="$t('@WORKBENCH:搜索项目名称或路径')"
          @keydown.esc="query = ''"
          @blur="onSearchBlur"
        />
        <!-- ⚠️ 必须带 searchOpen：只写 filtering 的话，"开关开着 + 搜索收起"时
             这枚小字会挤进 34px 的收起容器，把放大镜顶出框外（实测按出 6px）。
             原设计意图就是"展开态下"才显示，这里是补上漏掉的条件。 -->
        <span v-if="filtering && searchOpen" class="proj__search-meta">{{ visible.length }}/{{ projects.length }}</span>
        <!-- mousedown.prevent：不让这一下先把输入框焦点弄丢，否则"点开 → 再点图标
             想收起"会变成 blur 收起 + click 又重新展开（同看板标题行那枚） -->
        <button
          type="button"
          class="proj__search-btn"
          :title="$t('@WORKBENCH:搜索项目名称或路径')"
          :aria-label="$t('@WORKBENCH:搜索项目名称或路径')"
          @mousedown.prevent
          @click="toggleSearch"
        >
          <!-- search.svg（Tabler icons，MIT）。2026-10-16 从 EP <Search/> 换成 Tabler：
               EP 图标是**实心填充**风，与左边漏斗（Tabler 描边）并排"颜色深浅不一样"
               （用户反馈）——同为 14px / 描边 2 后两者才是一对。 -->
          <svg class="proj__search-icon" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
            <path d="M3 10a7 7 0 1 0 14 0a7 7 0 1 0 -14 0" />
            <path d="M21 21l-6 -6" />
          </svg>
        </button>
      </div>
    </header>

    <!-- 列表形态切换：简洁（悬停展开分支/进度）↔ 详情（始终铺开三行）。
         常驻一行 24px 居中小分段，当前态一眼可见，偏好落地 localStorage。 -->
    <div
      v-if="projects.length > 0"
      class="proj__mode-row"
      role="group"
      :aria-label="$t('@WORKBENCH:项目列表显示方式')"
    >
      <div class="proj__mode">
        <button
          type="button"
          class="proj__mode-btn"
          :class="{ 'is-active': !detailMode }"
          :aria-pressed="!detailMode"
          :title="$t('@WORKBENCH:简洁：只显示项目名与时间，悬停展开分支与任务进度')"
          @click="setDetailMode(false)"
        >{{ $t('@WORKBENCH:简洁') }}</button>
        <button
          type="button"
          class="proj__mode-btn"
          :class="{ 'is-active': detailMode }"
          :aria-pressed="detailMode"
          :title="$t('@WORKBENCH:详情：始终显示分支与任务进度')"
          @click="setDetailMode(true)"
        >{{ $t('@WORKBENCH:详情') }}</button>
      </div>
    </div>

    <ul class="proj__list">
      <li
        class="proj-item proj-item--all"
        :class="{
          'is-active': selectedKey === '',
          'is-running': totals.running > 0,
          'is-complete': totals.total > 0 && totals.done >= totals.total,
        }"
        role="button"
        tabindex="0"
        :title="$t('@WORKBENCH:全部项目')"
        @click="emit('select', null)"
        @keydown.enter.prevent="emit('select', null)"
        @keydown.space.prevent="emit('select', null)"
      >
        <div class="proj-item__body">
          <span class="proj-item__icon-slot">
            <el-icon class="proj-item__icon">
              <!-- layout-grid（Tabler icons，MIT）：全部项目 = 四方格。
                   2026-10-16 从 EP <Grid/> 换成 Tabler —— 与回退文件夹、行内其余
                   图标同族；EP 实心填充与 Tabler 描边混排会有"色差感"。 -->
              <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
                <path d="M4 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
                <path d="M14 5a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
                <path d="M4 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
                <path d="M14 15a1 1 0 0 1 1 -1h4a1 1 0 0 1 1 1v4a1 1 0 0 1 -1 1h-4a1 1 0 0 1 -1 -1l0 -4" />
              </svg>
            </el-icon>
          </span>

          <div class="proj-item__row1">
            <span class="proj-item__name">{{ $t('@WORKBENCH:全部项目') }}</span>
            <span v-if="totals.running > 0" class="proj-item__running" aria-hidden="true" />
            <span class="proj-item__num">{{ projects.length }}</span>
          </div>

          <!-- 第二行只在真有内容时说。原来这里写「{n} 个项目」，而同一个 28 就在上面
               那枚 proj-item__num chip 里、面板标题也写了一遍 —— 一屏四个 28。
               真正只有这一行能说的是"有几个在跑"。 -->
          <div v-if="totals.running > 0" class="proj-item__row2">
            <span class="proj-item__running-text">
              {{ $t('@WORKBENCH:{n} 个执行中', { n: totals.running }) }}
            </span>
          </div>

          <!-- 只留数字不给进度条（用户 2026-10-13：数字有用，彩条占地方）。
               title 交代口径：这里只加列表里这些项目的任务，与看板「全部项目」的总数不等
               （实测差 10 条：9 条属于一个已从列表移除的项目 + 1 条属于容器目录）。 -->
          <div
            v-if="totals.total > 0"
            class="proj-item__row3"
            :title="`${statsBreakdown(totals)} · ${$t('@WORKBENCH:只统计项目列表里这些项目名下的任务')}`"
          >
            <span class="proj-item__progress-text">
              {{ $t('@WORKBENCH:{done}/{total} 任务完成', { done: totals.done, total: totals.total }) }}
            </span>
          </div>
        </div>
      </li>

      <li
        v-for="p in visible"
        :key="p.key"
        class="proj-item"
        :class="{
          'is-active': p.key === selectedKey,
          'is-running': p.stats.runningJobs > 0,
          // 全跑完且当前没在跑才算「完成」—— 有在跑的哪怕 done==total 也不算
          'is-complete':
            p.stats.total > 0 &&
            p.stats.done >= p.stats.total &&
            p.stats.runningJobs === 0,
          'is-missing': p.exists === false,
        }"
        role="button"
        tabindex="0"
        :title="p.path"
        @click="emit('select', p)"
        @keydown.enter.self.prevent="emit('select', p)"
        @keydown.space.self.prevent="emit('select', p)"
      >
        <div class="proj-item__body">
          <!-- 图标位跨 row1 + row2（见 .proj-item__icon-slot）：项目自己的 favicon 是
               32px 的方块，占两行文字的高度；没有 / 加载失败就退回一枚文件夹字形。
               失败要记一笔：服务端重启过、或图标文件被删掉时，不记的话每次重渲染都会
               再发一次注定失败的请求，行上还一直挂着个破图。 -->
          <span class="proj-item__icon-slot">
            <img
              v-if="p.iconUrl && !isIconBroken(p.iconUrl)"
              class="proj-item__icon proj-item__icon--img"
              :src="p.iconUrl"
              alt=""
              @error="markIconFailed(p.iconUrl)"
            />
            <el-icon v-else class="proj-item__icon proj-item__icon--folder" aria-hidden="true">
              <!-- folder-filled.svg（Tabler icons，MIT）：回退 = **直接一枚主色实心文件夹**。
                   2026-10-16 晚用户连提两轮"再大一点"：不要"外框方块 + 小文件夹"两层套，
                   字形一路调大 20 → 24 → 32（顶满槽；字形自带边距，实际形宽 ≈24px）。
                   承载的 el-icon 仍是 32px 的透明槽（几何契约不变）。 -->
              <svg viewBox="0 0 24 24" width="32" height="32" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
                <path d="M9 3a1 1 0 0 1 .608 .206l.1 .087l2.706 2.707h6.586a3 3 0 0 1 2.995 2.824l.005 .176v8a3 3 0 0 1 -2.824 2.995l-.176 .005h-14a3 3 0 0 1 -2.995 -2.824l-.005 -.176v-11a3 3 0 0 1 2.824 -2.995l.176 -.005h4z" />
              </svg>
            </el-icon>
          </span>

          <div class="proj-item__row1">
            <span class="proj-item__name" :title="p.name">{{ p.name }}</span>
            <!-- 运行中 / 当前 这两个信号与 hover 才出现的操作按钮锚在同一个右端点：
                 hover 时整组淡出让位给按钮，而不是让图标压在徽标上 -->
            <span class="proj-item__signals">
              <span v-if="p.stats.runningJobs > 0" class="proj-item__running" aria-hidden="true" />
              <span v-if="p.isCurrent" class="proj-item__badge">{{ $t('@WORKBENCH:当前') }}</span>
            </span>
            <span class="proj-item__time">{{ relativeTimeFromIso(p.stats.lastActiveAt) }}</span>
          </div>

          <!-- 分支 / ahead 等：需求上"不是特别重要"，默认收起，hover 才展开（见下方 CSS） -->
          <div class="proj-item__row2">
            <template v-if="p.exists === false">
              <span class="proj-chip proj-chip--missing">{{ $t('@WORKBENCH:目录不存在') }}</span>
            </template>
            <template v-else>
              <!-- gitLine 为空即"不是 Git 仓库"：不给文字，也不给图标 -->
              <span v-if="gitLine(p)" class="proj-item__branch">
                <GitBranch v-if="hasBranchIcon(p)" class="proj-item__branch-icon" size="1em" />
                <span class="proj-item__branch-name">{{ gitLine(p) }}</span>
              </span>
              <span v-if="p.git && p.git.ahead > 0" class="proj-chip proj-chip--ahead">↑{{ p.git.ahead }}</span>
              <span v-if="p.git && p.git.behind > 0" class="proj-chip proj-chip--behind">↓{{ p.git.behind }}</span>
              <span v-if="p.git && p.git.changed > 0" class="proj-chip proj-chip--dirty">●{{ p.git.changed }}</span>
            </template>
          </div>

          <!-- 同上：这个项目一个任务都没有就不给进度行 -->
          <div
            v-if="p.stats.total > 0"
            class="proj-item__row3"
            :title="statsBreakdown(p.stats)"
          >
            <span class="proj-item__progress-text">
              {{ $t('@WORKBENCH:{done}/{total} 任务完成', { done: p.stats.done, total: p.stats.total }) }}
            </span>
          </div>
        </div>

        <!-- 打开动作：与行主体平级，绝对定位锚在 row1 右端（不占位，否则「当前」徽标
             永远离右边缘一条）；.stop 阻止冒泡到行的选中逻辑。目录都不存在时**一个打开
             动作都不给** —— 点了只会弹一个「无法打开目录」的报错 —— 只留一颗「从清单移除」：
             那一行存在的唯一理由就是提醒这里有个没了的目录，能做的也只有把它清掉。
             两个按钮：最常用的「打开文件夹」留一键直达，其余打开方式（终端 / 编辑器 /
             AI 工具 / 新标签页跑 g ui）收进「打开方式」菜单 —— 一行放不下七个图标，
             而项目名被挤成省略号比多点一次更难受。
             ⚠️ 行上的 keydown 必须带 .self：事件从按钮冒泡上来，不带 .self 时
             焦点在按钮上按回车会「选中该行 + preventDefault 掉按钮自己的激活」，
             键盘用户反而打不开文件夹。 -->
        <div class="proj-item__actions">
          <button
            v-if="p.exists === false"
            type="button"
            class="proj-item__action proj-item__action--danger"
            :title="$t('@WORKBENCH:从清单移除')"
            :aria-label="`${$t('@WORKBENCH:从清单移除')} ${p.name}`"
            @click.stop="confirmRemove(p)"
          >
            <el-icon aria-hidden="true"><Delete /></el-icon>
          </button>
          <button
            v-else
            type="button"
            class="proj-item__action"
            :title="$t('@WORKBENCH:打开文件夹')"
            :aria-label="`${$t('@WORKBENCH:打开文件夹')} ${p.name}`"
            @click.stop="openInFileManager(p)"
          >
            <el-icon aria-hidden="true"><FolderOpened /></el-icon>
          </button>

          <el-popover
            v-if="p.exists !== false"
            :visible="openMenuKey === p.key"
            :trigger="('manual' as any)"
            placement="right-start"
            :width="272"
            :show-arrow="false"
            :offset="6"
            popper-class="proj-open-menu"
          >
            <template #reference>
              <button
                type="button"
                class="proj-item__action"
                :class="{ 'is-open': openMenuKey === p.key }"
                :title="$t('@WORKBENCH:打开方式')"
                :aria-label="`${$t('@WORKBENCH:打开方式')} ${p.name}`"
                :aria-expanded="openMenuKey === p.key"
                aria-haspopup="menu"
                @click.stop="toggleOpenMenu(p, $event)"
              >
                <el-icon aria-hidden="true"><MoreFilled /></el-icon>
              </button>
            </template>

            <!-- v-if 而不是"一直渲染":el-popover 默认 persistent，菜单内容会常驻 DOM，
                 十来个项目就是十来份一模一样的菜单（含图标）跟着每次项目轮询一起 diff。
                 只在展开的那一行渲染，popover 外壳仍在（reference 要一直在），
                 右对齐 placement 的锚点是触发按钮的右上角，内容后到也不会跑位。

                 菜单内容抽在 ProjectOpenMenuList（「项目管理」视图里每一行也用它）：
                 这里只传路径与名字、并在任何动作后关掉 popover。 -->
            <ProjectOpenMenuList
              v-if="openMenuKey === p.key"
              :path="p.path"
              :name="p.name"
              @done="closeOpenMenu"
            />
          </el-popover>
        </div>
      </li>

      <li v-if="!loading && projects.length === 0" class="proj-empty">
        <p class="proj-empty__title">{{ $t('@WORKBENCH:尚无项目') }}</p>
        <p class="proj-empty__hint">{{ $t('@WORKBENCH:常用目录与建过任务的目录都会出现在这里') }}</p>
      </li>

      <!-- 有项目、只是被筛没了：这必须说出来。
           空着会让人以为项目列表坏了，而"没有匹配"和"一个项目都没有"是两件事。
           刻意写成两个互斥的 v-if（而不是 v-else-if）：条件里带上了 projects.length，
           读代码时不用回头找上一段才敢确定它们不重叠。 -->
      <li
        v-if="!loading && projects.length > 0 && visible.length === 0"
        class="proj-empty"
      >
        <p class="proj-empty__title">{{ $t('@WORKBENCH:没有匹配的项目') }}</p>
        <button type="button" class="proj-empty__clear" @click="clearFilters">
          {{ $t('@WORKBENCH:清除筛选') }}
        </button>
      </li>
    </ul>
  </section>
</template>

<style scoped>
.proj {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
}
.proj__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 8px 12px;
  flex-shrink: 0;
}
.proj__title {
  margin: 0;
  /* 2026-12-25 字号阶梯：面板标题 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 500;
  color: var(--text-secondary);
  flex: 1;
  min-width: 0;
  /* 搜索展开时它要往右让位（左栏最窄 200px），长名往窄缩而不能把
     搜索图标顶出面板 —— 这三件套让"项目列表"最短能缩成"项…" */
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 收起左栏（标题行最左）：无边框图标按钮，26px 命中区与看板那枚同名按钮同尺寸。
   hover 才显底色 —— 常驻的底色会把它读成"这一行的一个开关"，而它是一次性动作。 */
.proj__fold-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 26px;
  height: 26px;
  padding: 0;
  margin-left: -6px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-meta);
  flex-shrink: 0;
  cursor: pointer;
  transition:
    color var(--transition-fast) var(--ease-custom),
    background var(--transition-fast) var(--ease-custom);
}
.proj__fold-btn:hover {
  color: var(--color-primary);
  background: var(--bg-subtle-hover);
}
.proj__fold-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* ── 列表形态切换（简洁 / 详情） ───────────────────────────────── */
.proj__mode-row {
  display: flex;
  align-items: center;
  padding: 0 12px 6px;
  flex-shrink: 0;
}
.proj__mode {
  display: inline-flex;
  align-items: center;
  gap: 2px;
  padding: 2px;
  border-radius: var(--radius-md);
  background: var(--bg-subtle);
}
.proj__mode-btn {
  height: 20px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  font-family: inherit;
  font-size: var(--font-size-xs);
  line-height: 1;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
.proj__mode-btn:hover { color: var(--text-primary); }
.proj__mode-btn.is-active {
  color: var(--color-primary);
  background: var(--surface-elevated);
  box-shadow: var(--shadow-card-rest);
}
.proj__mode-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* ── 过滤入口（标题行，搜索左边）───────────────────────────────── */
/* 与 .proj__search 同一套框式语言：同高 24px、同边框 / 底色令牌，
   两者并排视觉上是一对；漏斗 14px 居中。 */
.proj__filter-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 24px;
  padding: 0;
  border: 1px solid var(--border-input);
  border-radius: var(--radius-md);
  background: var(--bg-input);
  color: var(--text-meta);
  flex-shrink: 0;
  cursor: pointer;
  transition:
    color var(--transition-fast) var(--ease-custom),
    border-color var(--transition-fast) var(--ease-custom),
    background var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：两枚 24/26px 的图标按钮 → 命中区扩到 --hit-target-min（28px），视觉不变 */
.proj__fold-btn::after,
.proj__filter-btn::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.proj__filter-btn:hover {
  color: var(--text-primary);
  border-color: var(--border-input-hover);
}
/* 有开关在生效：主色描边 + 淡底（与开关 is-on 同款信号语言）。
   开关收进下拉后这是"列表被筛过"的唯一常驻提示。 */
.proj__filter-btn.is-on {
  color: var(--color-primary);
  border-color: var(--color-primary);
  background: var(--tint-primary-12);
}
.proj__filter-btn:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
/* 2026-10-11：这个搜索框跟着主题走。
   原先（2026-10-07）为了修"深色下白底白字"把底色写死成纯白、框内灰阶走本地变量，
   但纯白在深色面板里太扎眼（用户反馈"很突兀"）。现在改用随主题翻转的输入框令牌：
   --bg-input（light 白 / dark #24292e）、--border-input、--text-primary、--text-meta、
   --color-primary 焦点描边 —— 明暗两套都成立，字色与底色同向翻转，不会再白底白字。
   也因此**不再需要 color-scheme: light**：底色已随主题变深，原生清除按钮 / 光标
   继承根的 color-scheme 即可，深浅两套下都看得见。

   2026-10-16：形态从"常驻输入框"改成"一枚放大镜、点开展开"（与看板标题行
   .board__head-search 同一交互）。容器自身仍是那个带边框/底色的框 —— 底色与
   描边契约原样保留，只是默认宽 34px 只露图标，展开时才长到 168px。
   ⚠️ overflow:hidden 是必须的：输入框 v-show 展开前 width 过渡从 34px 起，
   不裁的话第一帧它会以全宽溢出到开关那一行。 */
.proj__search {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  width: 34px;
  padding: 0 8px;
  border: 1px solid var(--border-input);
  border-radius: var(--radius-md);
  background: var(--bg-input);
  flex-shrink: 0;
  overflow: hidden;
  cursor: pointer;
  transition:
    width var(--transition-base) var(--ease-custom),
    border-color var(--transition-fast) var(--ease-custom),
    box-shadow var(--transition-fast) var(--ease-custom);
}
/* 展开宽：最多 168px，且绝不把标题挤到看不见（标题至少留 64px） */
.proj__search.is-open {
  width: min(168px, calc(100% - 64px));
  cursor: default;
}
.proj__search:hover:not(:focus-within) {
  border-color: var(--border-input-hover);
}
.proj__search:focus-within {
  border-color: var(--color-primary);
  box-shadow: var(--focus-ring-soft);
}
.proj__search-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  margin-left: auto;
  border: none;
  background: transparent;
  padding: 0;
  cursor: pointer;
  flex-shrink: 0;
  color: var(--text-meta);
}
/* 2026-12-31 a11y：16px 图标按钮 → 命中区扩到 28px（父级 .proj__search 只有 24px 高且
   overflow:hidden 会裁掉外扩部分，纵向由父容器 24px 兜住；横向扩到 28px 让点击更容易）。
   ::after 在父级裁剪内的部分已覆盖整个 16px 图标 + 左右各 6px。 */
.proj__search-btn::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.proj__search-btn:hover { color: var(--text-primary); }
.proj__search-icon {
  /* 与左侧漏斗同口径：14px 描边 svg（宽高在属性上），色走 --text-meta */
  display: block;
  color: var(--text-meta);
  flex-shrink: 0;
}
.proj__search-btn:hover .proj__search-icon { color: var(--text-primary); }
.proj__search-input {
  flex: 1;
  min-width: 0;
  border: none;
  background: transparent;
  outline: none;
  font-family: inherit;
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  caret-color: var(--color-primary);
}
.proj__search-input::placeholder { color: var(--text-meta); }
/* 筛选中的匹配数：原来它在标题右侧常驻（.proj__count，已去掉）。
   现在只在展开态露个"2/4"—— 「全部项目」行已经有项目总数，
   常驻一份是重复；而"筛出了几条"只在筛选那一刻有人看。 */
.proj__search-meta {
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  flex-shrink: 0;
}
/* ── 过滤下拉（el-popover 内容，随 popover 一起 teleport 到 body）──
   scoped 照样生效：弹层内容由本组件渲染，data-v 属性带着。
   形态从"等宽平分按钮"改成菜单行：左标签 + 右侧勾（选中才出现）。 */
.proj__toggles {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.proj__toggle {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  height: 28px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--font-size-sm);
  line-height: 1;
  text-align: left;
  cursor: pointer;
  transition:
    color var(--transition-fast) var(--ease-custom),
    background var(--transition-fast) var(--ease-custom);
}
/* ⚠️ 省略号挂在 span 上，不挂在 button 上（历史原因：按钮行形态时外层要参与
   flex 分配宽度）；span 现在 flex:1 占住中间，勾固定在行尾 */
.proj__toggle > span {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.proj__toggle-check { flex-shrink: 0; }
.proj__toggle:hover { color: var(--text-primary); background: var(--bg-hover); }
.proj__toggle.is-on { color: var(--color-primary); }
.proj__toggle:focus-visible { outline: var(--focus-outline); outline-offset: -1px; }
.proj__list {
  list-style: none;
  margin: 0;
  padding: 0 8px 8px;
  overflow-y: auto;
  overscroll-behavior: contain;
  scrollbar-width: none;
  -ms-overflow-style: none;
  flex: 1 1 auto;
  min-height: 0;
}
.proj__list::-webkit-scrollbar { display: none; }

/* 扁平行：无圆角、无边框，靠 hover 底色与行间留白区分 */
.proj-item {
  /* hover 操作按钮的定位锚点 */
  position: relative;
  padding: 8px;
  border-radius: var(--radius-lg);
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom),
              box-shadow var(--transition-fast) var(--ease-custom);
  outline: none;
}
.proj-item:hover { background: var(--bg-container-hover); }
/* 选中条绝对定位，项目名与图标保持对齐。 */
.proj-item.is-active {
  background: var(--tint-primary-12);
}
.proj-item.is-active::before {
  content: '';
  position: absolute;
  left: 0;
  top: 8px;
  bottom: 8px;
  width: 3px;
  border-radius: 0 2px 2px 0;
  background: var(--color-primary);
}
.proj-item:focus-visible { outline: var(--focus-outline); outline-offset: -1px; }
/* 2026-10-04：从字面 color-mix 改成 --role-active-*，与进度条那档同源。
   2026-10-05：**完成态不再染整行底色**。原来 `.is-complete` 也铺一层
   --role-done-surface（与看板「已完成」列身同一个令牌），实测载入态 11 个有进度行的
   项目里 10 个是完成态 —— 整栏读起来是"绿底列表"，而绿色同时在列头色带 / 列身 /
   计数 chip / 进度条四处出现；真正稀有的信号（在跑的琥珀）反被稀释。
   判据与第五轮看板卡那条一致：**这个状态能不能从它所在的位置读出来**。
   这里完成度已经由进度条填满 +「n/n 任务完成」两处说了，行底留给少数状态。 */
.proj-item.is-running:not(.is-active) { background: var(--role-active-surface); }
/* ⚠️ `:not(.is-active)` 是 2026-10-13 跟着上面那条加强一起加的：两条规则的权重一样、
   .is-running 在后面，选中一个正在跑的项目时底色会被琥珀洗掉，而"选中"是布局态、
   "在跑"是状态 —— 底色只能给一个，给布局态。在跑的信号没丢：row1 那枚呼吸的琥珀点还在，
   而且它比一层 9% 的底色好认得多。 */

/* 「全部项目」：与真实项目同构，但用一条下边线把它和下面的项目列表分隔开 */
.proj-item--all {
  margin-bottom: 4px;
  border-bottom: 1px solid var(--border-color);
  border-radius: var(--radius-lg) var(--radius-lg) 0 0;
}
.proj-item__num {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  line-height: 15px;
  padding: 0 5px;
  border-radius: var(--radius-base);
  color: var(--text-secondary);
  background: var(--bg-subtle);
  font-variant-numeric: tabular-nums;
}
.proj-item__running-text {
  margin-left: auto;
  flex-shrink: 0;
  color: var(--color-warning-dark);
  font-variant-numeric: tabular-nums;
}

/* 行内容：左边一列图标槽（32px），右边一列文字（row1 名字 / row2 分支·时间 / row3 进度）。
   用 grid 而不是 row1 里塞图标，是为了让图标能**跨 row1 + row2** —— 项目自己的 favicon
   是个 32px 的方块，占两行文字的高度（用户 2026-10-13：「弄大一些，占 2 行的位置」）。 */
.proj-item__body {
  display: grid;
  grid-template-columns: 32px minmax(0, 1fr);
  column-gap: 10px;
  align-items: center;
}
.proj-item__row1,
.proj-item__row2,
.proj-item__row3 {
  grid-column: 2;
  min-width: 0;
}
.proj-item__icon-slot {
  grid-column: 1;
  grid-row: 1 / span 2;
  align-self: center;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
}
.proj-item__row1 {
  display: flex;
  align-items: center;
  gap: 6px;
}
/* 名称独占第一行，第二行放时间与状态，操作按钮只替换状态。 */
.proj-item:not(.proj-item--all) .proj-item__row1 {
  display: grid;
  grid-template-columns: minmax(0, 1fr) minmax(44px, auto);
  /* 2026-12-25 间距：行距 2 → 4（名称与相对时间原来只隔 2px）。min-height 同步 +2，
     收起态整行 52 → 54px。 */
  /* 2026-12-25 字号：名称 13 → 14、相对时间 11 → 12 后一行 19.6 + 4 + 16.8；
     min-height 38 → 42 保持收起态一行两行文字不挤。 */
  gap: 4px 6px;
  min-height: 42px;
}

.proj-item:not(.proj-item--all) .proj-item__name {
  grid-column: 1 / -1;
  grid-row: 1;
}

.proj-item__icon {
  font-size: var(--font-size-xl);
  color: var(--text-meta);
  flex-shrink: 0;
}
/* 项目自己的图标（favicon）：铺满那个 32px 的槽。
   contain 而不是 cover —— 各家的 favicon 长宽比五花八门，裁掉一边比留白更难看；
   垫一层极淡的底：不少项目的图标是深色字形 + 透明背景，深色主题下会整个糊掉。
   圆角跟「常用目录」卡片上那个 38px 图标槽同一档（--radius-lg）。 */
.proj-item__icon--img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: var(--radius-lg);
  background: var(--bg-subtle);
}
/* 回退文件夹（2026-10-16 晚用户要求二次调整）：**去掉外框底**，直接一枚主色实心
   文件夹字形。三轮调大的终态：20（片内）→ 24 → **32 = 顶满槽位** —— 文件夹字形在
   24 视框里自带边距（画出来的形约占 75%），盒 32 时实际形宽 ≈24px，与 favicon 同量级。
   承载元素仍是 32px 的槽（透明、几何契约不动），只有字形大小与底色在变。
   ⚠️ 字形尺寸走 **font-size**：el-icon 里的 svg 被 `.el-icon svg{width/height:1em}` 接管，
   svg 自己的 width/height 属性会被 CSS 压掉（实测改属性不生效、量出来还是 20px）。
   ⚠️ 选择器带 .el-icon 前缀：EP 的 .el-icon{width/height:1em} 同权重，靠前缀提权。 */
.el-icon.proj-item__icon--folder {
  width: 100%;
  height: 100%;
  font-size: 32px;
  color: var(--color-primary);
}
.proj-item.is-active .proj-item__icon { color: var(--color-primary); }
.proj-item__name {
  /* 2026-12-25 字号阶梯：列表主项 13 → 14 */
  font-size: var(--font-size-base);
  font-weight: 500;
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
  line-height: 1.4;
}
.proj-item__signals {
  grid-column: 2;
  grid-row: 2;
  justify-self: end;
  display: inline-flex;
  align-items: center;
  gap: 6px;
  transition: opacity var(--transition-fast) var(--ease-custom);
}
/* ⚠️ 用 `:has(按钮:focus-visible)` 而不是 `.proj-item:focus-within`：
   点击行主体后 Chrome 把焦点留在行上，用 :focus-within 会让信号点击之后一直隐身；
   只有键盘 Tab 真正落到按钮上才需要让位。
   目录不存在的行也在内 —— 它现在也有按钮了（就是「从清单移除」），
   信号组同样要让位，否则那颗运行中的小圆点会被按钮压在底下。 */
.proj-item:hover .proj-item__signals,
.proj-item:has(.proj-item__action:focus-visible, .proj-item__action.is-open) .proj-item__signals {
  opacity: 0;
}
.proj-item__running {
  flex-shrink: 0;
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-warning);
  box-shadow: var(--dot-glow-warning);
  animation: proj-pulse 1.4s ease-in-out infinite;
}
@keyframes proj-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.45; transform: scale(1.3); }
}
.proj-item__badge {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  line-height: 15px;
  padding: 0 5px;
  border-radius: var(--radius-base);
  /* 深一档的主色：11px 小字压 12% 主色底，用 --color-primary 只有 3.4:1
     （浅色 3.43 / 深色 3.66），低于 AA 的 4.5。深档在浅色下 5.5:1；
     深色主题另有一套（见下方 [data-theme="dark"]），因为 --color-primary-dark
     在暗色下没有翻转、仍是给白底用的 #2563eb。 */
  color: var(--color-primary-dark);
  background: var(--tint-primary-12);
}

[data-theme="dark"] .proj-item__badge {
  color: var(--color-primary-light);
}

/* ── hover 才出现的「打开文件夹」+「打开方式」 ─────────────────────── */
/* 绝对定位：空闲时不占宽度，row1 右端的徽标才能贴住行边缘。
   隐藏时 pointer-events: none —— 否则它会在右边吞掉本该落到整行的点击。 */
.proj-item__actions {
  position: absolute;
  right: 8px;
  top: 28px;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--transition-fast) var(--ease-custom);
}
.proj-item:hover .proj-item__actions,
.proj-item:has(.proj-item__action:focus-visible) .proj-item__actions,
/* ⚠️ 菜单开着时必须继续显示：鼠标移进菜单（在行外面）后 hover 态就没了，
   少了这一条触发按钮会连同菜单一起"消失"，看着像点崩了。 */
.proj-item:has(.proj-item__action.is-open) .proj-item__actions {
  opacity: 1;
  pointer-events: auto;
}
/* 扁平化：无边框无底色，只靠图标颜色表达 hover，和「最近项目」卡片的操作按钮同一套语言 */
.proj-item__action {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  padding: 0;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-mid);
  cursor: pointer;
  transition:
    color var(--transition-fast) var(--ease-custom),
    background var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：可见 20px 图标，命中区用 ::after 扩到 --hit-target-min（28px），
   不挤占行内布局。三颗按钮 gap 仅 2px，28px 命中区横向会互相盖 4px：重叠区由 DOM
   顺序靠后的那颗接管，最左一颗的左侧仍独享 4px，每颗至少 22px 可点。
   ::after 是按钮的一部分，点它等同点按钮（不依赖 JS 绑事件）。 */
.proj-item__action::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.proj-item__action:hover {
  color: var(--color-primary);
  background: var(--tint-primary-12);
}
.proj-item__action:active { color: var(--color-primary); }
.proj-item__action:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
/* 菜单展开中：按钮保持主色，鼠标移进菜单后仍能看出"这个菜单是从哪一行开的" */
.proj-item__action.is-open {
  color: var(--color-primary);
  background: var(--tint-primary-12);
}
/* 破坏性动作（从清单移除）：平时就用危险色，不必等 hover 才变色 ——
   这一行已经标着「目录不存在」，按下去的后果需要一眼可辨。
   hover 反过来加深底色，给出与另外两个"打开"按钮不同的手感。 */
.proj-item__action--danger { color: var(--color-danger-dark); }
.proj-item__action--danger:hover {
  color: var(--color-danger-dark);
  background: color-mix(in srgb, var(--color-danger) 14%, transparent);
}
.proj-item__action--danger:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* 「打开方式」菜单的样式跟着菜单一起搬去了 ProjectOpenMenuList.vue（两个宿主共用）。
   那边同样是 scoped 组件，弹层节点由它自己渲染，data-v 属性照样带着 —— 样式不受影响。 */

.proj-item__row2 {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 2px;
  min-width: 0;
  /* 2026-12-25 字号阶梯：分支等辅助信息 11 → 12 */
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}
.proj-item__branch {
  /* 图标 + 分支名并排；max-width 比只有文字时略宽，给图标让出位置 */
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
  max-width: 130px;
  font-family: var(--font-mono, ui-monospace, monospace);
}
/* ⚠️ 省略号必须挂在分支名这层：flex item 上的 text-overflow 管不到里面的文本节点 */
.proj-item__branch-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 图标与分支名同色，不抢眼。
   ⚠️ color 这条**不能省**：SvgIcon 自己声明了 .svg-icon{color:--text-secondary}，
   不覆盖的话图标比分支名亮一档（实测 rgb(216,220,226) vs rgb(203,208,214)）。
   锚在 .proj-item__branch 下把权重抬到 (0,3,0) 是**防御性**的：裸 :deep() 实测也绿，
   但那是"父组件样式后注入"这个打包顺序白送的，不是权重挣来的 —— 既然覆盖的是
   SvgIcon 自己声明的属性，就显式赢，别把结论押在顺序上。 */
.proj-item__branch :deep(.proj-item__branch-icon) {
  width: 11px;
  height: 11px;
  flex-shrink: 0;
  color: currentColor;
}
.proj-item__time {
  grid-column: 1;
  grid-row: 2;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
  transition: opacity var(--transition-fast) var(--ease-custom);
}
.proj-chip {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  line-height: 14px;
  padding: 0 6px;
  border-radius: var(--radius-pill);
  font-variant-numeric: tabular-nums;
}
.proj-chip--ahead { color: var(--color-primary); background: var(--tint-primary-12); }
.proj-chip--behind { color: var(--color-warning-dark); background: color-mix(in srgb, var(--color-warning) 14%, transparent); }
.proj-chip--dirty { color: var(--text-secondary); background: var(--bg-subtle); }
.proj-chip--missing { color: var(--color-danger-light); background: color-mix(in srgb, var(--color-danger) 12%, transparent); }

.proj-item__row3 {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-top: 5px;
}
/* 2026-10-13：左栏的彩色进度条整个下掉了（用户："数字有用，彩条占地方"），
   row3 只剩「x/x 任务完成」一行字。控制台那两条进度条（OrchestratorConsole
   的 .rp__bar-fill / .rpt__bar-fill）不受影响，--role-*-bar 令牌仍有消费方。 */
.proj-item__progress-text {
  flex-shrink: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}

/* ── 分支 / 完成数：默认收起，hover 才展开（2026-11-20） ──────────────
   用户：「任务已完成数量还有分支名称不是特别重要，可以 hover 之后再显示」。
   收起后一行只剩「图标 + 项目名 + 相对时间」，48px 高；hover 再展开 row2（分支、
   ahead/behind/dirty）与 row3（n/n 任务完成），行高 ≈85px。
   为什么用 max-height 而不是 display:none：过渡能吃掉那一跳，鼠标扫过列表时
   不至于一行一行"啪"地长出来。0 → 20px 只够一行 15px 文字 + 4px 余量。
   「全部项目」那行**不参与**：它是整栏的汇总（266/268、2 个执行中）—— 第九轮
   刚把标题旁的常驻计数删掉，这行再收起，面板就彻底没有总数了。 */
.proj-item:not(.proj-item--all) .proj-item__row2,
.proj-item:not(.proj-item--all) .proj-item__row3 {
  max-height: 0;
  margin-top: 0;
  opacity: 0;
  overflow: hidden;
  transition:
    max-height var(--transition-fast) var(--ease-custom),
    margin-top var(--transition-fast) var(--ease-custom),
    opacity var(--transition-fast) var(--ease-custom);
}
.proj-item:not(.proj-item--all):hover .proj-item__row2,
/* 键盘用户没有 hover：Tab 选中整行（li 自己带 tabindex=0）时同样展开 ——
   否则这两行信息对他们等于不存在。用 :focus-visible 而不是 :focus-within：
   点击行主体后 Chrome 会把焦点留在行上，:focus-within 会让那行一直摊着。 */
.proj-item:not(.proj-item--all):focus-visible .proj-item__row2 {
  max-height: 20px;
  margin-top: 2px;
  opacity: 1;
}
.proj-item:not(.proj-item--all):hover .proj-item__row3,
.proj-item:not(.proj-item--all):focus-visible .proj-item__row3 {
  max-height: 20px;
  margin-top: 5px;
  opacity: 1;
}
/* 详情形态：不依赖 hover，分支与进度常显（与「全部项目」行同构的三行）。 */
.proj.is-detail .proj-item:not(.proj-item--all) .proj-item__row2,
.proj.is-detail .proj-item:not(.proj-item--all) .proj-item__row3 {
  max-height: 20px;
  opacity: 1;
}
.proj.is-detail .proj-item:not(.proj-item--all) .proj-item__row2 { margin-top: 2px; }
.proj.is-detail .proj-item:not(.proj-item--all) .proj-item__row3 { margin-top: 5px; }

.proj-empty {
  padding: 20px 12px;
  margin: 0 6px;
  text-align: center;
  list-style: none;
  border-radius: var(--radius-lg);
  background: var(--bg-subtle);
}
.proj-empty__title {
  margin: 0 0 4px;
  font-size: var(--font-size-base);
  color: var(--text-secondary);
}
.proj-empty__hint {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-meta);
}
/* 「清除筛选」：文字按钮，不加底色不加边框，只给主色 */
.proj-empty__clear {
  margin-top: 8px;
  padding: 2px 4px;
  border: none;
  background: transparent;
  color: var(--color-primary);
  font-family: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
}
.proj-empty__clear:hover { text-decoration: underline; }
.proj-empty__clear:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
</style>
