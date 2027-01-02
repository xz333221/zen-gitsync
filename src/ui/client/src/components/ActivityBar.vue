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
<script setup lang="ts">
import { $t } from '@/lang/static'
import { ElTooltip } from 'element-plus'
import { computed } from 'vue'
import { useWorkbenchStatusStore } from '@stores/workbenchStatus'
import { useAgentActivityStore } from '@stores/agentActivity'
import { useGitStore } from '@stores/gitStore'
import { useEditorTabsStore } from '@stores/editorTabs'
import { useTerminalSessionsStore } from '@stores/terminalSessions'

const props = defineProps<{
  activeView: 'git' | 'console' | 'editor' | 'source-map' | 'workbench' | 'remotes' | 'projects' | 'monitor' | 'mindmap' | 'agent'
  /**
   * 运行角色：
   *   project —— 项目窗口，只有 Git / 控制台 / 文件空间（公共板块在 hub 进程里）
   *   hub     —— 常驻节点，只有 g ai / 工作台 / 远程仓库 / 项目管理 / 系统监控 / 思维导图
   *   full    —— 旧行为，全部都在（`g ui --role=full`）
   * 不传时按 project 处理：默认值必须和"日常开一个项目窗口"一致。
   */
  role?: 'project' | 'hub' | 'full'
}>()

/** 项目级 tab 是否显示（git / 控制台 / 文件空间）。 */
const showProjectTabs = computed(() => props.role !== 'hub')

/** 公共 tab 是否显示（g ai / 工作台 / 远程仓库 / 项目管理 / 系统监控 / 思维导图）。缺省按 project 算。 */
const showPublicTabs = computed(() => (props.role ?? 'project') !== 'project')

const emit = defineEmits<{
  'update:activeView': [view: 'git' | 'console' | 'editor' | 'source-map' | 'workbench' | 'remotes' | 'projects' | 'monitor' | 'mindmap' | 'agent']
}>()

const wbStatus = useWorkbenchStatusStore()
const agentStatus = useAgentActivityStore()
const gitStore = useGitStore()
const editorTabsStore = useEditorTabsStore()
const terminalSessionsStore = useTerminalSessionsStore()

// 源码地图 tab 开关：暂时隐藏入口（反馈当前实用价值不大）。
// 改回 true 即可恢复，SourceMapView 组件与 App.vue 的懒加载分支保持原样未动。
const SHOW_SOURCE_MAP = false

// 未提交文件数:与文件列表 badge 对齐,包含所有 git status --porcelain 的变更
// (modified / staged / added / deleted / conflicted / untracked)。
// 之前 .filter(f => f.type !== 'untracked') 会漏掉未跟踪文件,
// 导致左侧红点和文件列表 badge 数字不一致。
const uncommittedCount = computed(() => {
  return gitStore.fileList?.length ?? 0
})
const uncommittedBadge = computed(() => {
  const n = uncommittedCount.value
  return n > 99 ? '99+' : String(n)
})

// 与远程分支的领先 / 落后提交数:同一颗 Git 图标上再挂一个「底部」徽标。
// 为什么要有:右上角那个未提交徽标只能表达"本地有东西没提交",而
// "你的分支落后 'origin/master' 1 个提交"此前只写在左侧面板里那行蓝条上 ——
// 切到别的视图、或面板滚出视口之后完全无感,偏偏它是最需要立刻 pull 的状态。
const syncAhead = computed(() => (gitStore.isGitRepo ? gitStore.branchAhead : 0))
const syncBehind = computed(() => (gitStore.isGitRepo ? gitStore.branchBehind : 0))
const hasSyncBadge = computed(() => syncAhead.value > 0 || syncBehind.value > 0)

// ↑2 ↓1 形态:箭头表方向、数字表个数,一眼能分清"要 push"还是"要 pull"。
// 数字同样封顶 99+(三位数会把 36px 的按钮撑爆)。
function capBadge(n: number) {
  return n > 99 ? '99+' : String(n)
}
const syncBadgeText = computed(() => {
  const parts: string[] = []
  if (syncAhead.value > 0) parts.push(`↑${capBadge(syncAhead.value)}`)
  if (syncBehind.value > 0) parts.push(`↓${capBadge(syncBehind.value)}`)
  return parts.join(' ')
})

// 颜色按「该做什么」分档,而不是按方向(方向已经由箭头表达):
//   behind   → warning:远端有新提交待拉取,最需要立刻处理
//   ahead    → success:本地提交待推送,属于正常待办
//   diverged → danger:两边都有,得先解决分叉
const syncBadgeClass = computed(() => {
  if (syncAhead.value > 0 && syncBehind.value > 0) return 'git-sync-badge--diverged'
  if (syncBehind.value > 0) return 'git-sync-badge--behind'
  return 'git-sync-badge--ahead'
})

// 领先 / 落后的文字描述(徽标 title + 按钮 aria-label 复用同一份)
const gitSyncSummary = computed(() => {
  const parts: string[] = []
  if (syncAhead.value > 0) parts.push($t('@ACTBAR:领先 {count} 个提交', { count: syncAhead.value }))
  if (syncBehind.value > 0) parts.push($t('@ACTBAR:落后 {count} 个提交', { count: syncBehind.value }))
  return parts.join(' · ')
})

// Git 按钮的 tooltip / aria-label:未提交 + 领先/落后合成一句,空则退回纯名称
const gitButtonLabel = computed(() => {
  const parts: string[] = []
  if (uncommittedCount.value > 0) parts.push(`${uncommittedCount.value} ${$t('@ACTBAR:个未提交文件')}`)
  if (gitSyncSummary.value) parts.push(gitSyncSummary.value)
  return parts.length ? `${$t('@ACTBAR:Git')} · ${parts.join(' · ')}` : $t('@ACTBAR:Git')
})

// 编辑器未保存文件数：与 Git 的 uncommitted 徽标刻意区分开。
//   - editor dirty（这里）= 文件已改动但尚未落盘（编辑器内部状态）
//   - git uncommitted   = 改动已落盘但尚未提交（仓库状态）
// 数值由 EditorView 通过 editorTabs store 同步。
const editorDirtyBadge = computed(() => {
  const n = editorTabsStore.dirtyCount
  return n > 99 ? '99+' : String(n)
})

// 角标数字 = 本地生成中会话 ∪ 服务端报告生成中会话的去重并集（与左栏「正在生成中」条数一致，复审 A5）；
// 不再只数本窗口令牌，避免「本窗口 1 条 + 后台 1 条 → 角标只显示 1」。
const agentRunningBadge = computed(() => (
  agentStatus.mergedRunningCount > 99 ? '99+' : String(agentStatus.mergedRunningCount)
))
const agentRunningBreakdownText = computed(() => $t('@ACTBAR:{n} 个会话生成中（本窗口 {local} 个，后台 {bg} 个）', {
  n: agentStatus.runningBreakdown.total,
  local: agentStatus.runningBreakdown.local,
  bg: agentStatus.runningBreakdown.background
}))
const agentAwaitingText = computed(() => $t('@ACTBAR:{m} 个会话等待回答', { m: agentStatus.awaitingCount }))
const agentRunningTooltip = computed(() => {
  const parts: string[] = []
  if (agentStatus.mergedHasRunning) parts.push(agentRunningBreakdownText.value)
  if (agentStatus.awaitingCount > 0) parts.push(agentAwaitingText.value)
  if (parts.length) return `${$t('@ACTBAR:智能体')} · ${parts.join('；')}`
  return $t('@ACTBAR:智能体')
})
const agentButtonAria = computed(() => agentStatus.mergedHasRunning || agentStatus.awaitingCount > 0
  ? agentRunningTooltip.value
  : $t('@ACTBAR:智能体'))
function onAgentBadgeClick() {
  agentStatus.requestRunningFilter()
  select('agent')
}

// 工作台未读完成数（2026-12-31）：任务在别的视图里跑完、用户还没点进工作台看过。
// 与 runningCount 分开：running 走服务端活跃快照（绿，右上），这是客户端事件累加的
// 未读提醒（蓝，右上；running 角标在场时让位，避免两枚叠在一起）。切到工作台即清。
const workbenchDoneBadge = computed(() => (wbStatus.doneUnseenCount > 99 ? '99+' : String(wbStatus.doneUnseenCount)))
const workbenchButtonLabel = computed(() => {
  const parts: string[] = []
  if (wbStatus.runningCount > 0) parts.push(`${wbStatus.runningCount} ${$t('@ACTBAR:个任务正在执行')}`)
  if (wbStatus.hasDoneUnseen) parts.push(`${wbStatus.doneUnseenCount} ${$t('@ACTBAR:个已完成任务待查看')}`)
  return parts.length ? `${$t('@ACTBAR:工作台')} · ${parts.join(' · ')}` : $t('@ACTBAR:工作台')
})

function select(view: 'git' | 'console' | 'editor' | 'source-map' | 'workbench' | 'remotes' | 'projects' | 'monitor' | 'mindmap' | 'agent') {
  emit('update:activeView', view)
}
</script>

<template>
  <div class="activity-bar">
    <!-- Git 页面 -->
    <el-tooltip
      v-if="showProjectTabs"
      :content="gitButtonLabel"
      placement="right"
      :show-after="300"
    >
      <button
        class="activity-btn activity-btn--git"
        :class="{ active: props.activeView === 'git' }"
        @click="select('git')"
        :aria-label="gitButtonLabel"
        :aria-pressed="props.activeView === 'git'"
      >
        <!-- 提交图：主干（Git 橙）+ 分支（蓝）+ 四个提交节点 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M11 8.5v15" style="stroke: var(--ic-1)" stroke-width="2.2" />
          <path d="M11 18.5c0-5.2 10-3.4 10-9.4" style="stroke: var(--ic-2)" stroke-width="2.2" />
          <circle cx="11" cy="7" r="3.1" style="fill: var(--ic-1); stroke: var(--ic-1)" stroke-width="1.6" />
          <circle cx="11" cy="25" r="3.1" style="fill: var(--bg-container); stroke: var(--ic-1)" stroke-width="1.9" />
          <circle cx="21" cy="8" r="3.1" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.9" />
          <circle cx="11" cy="18.5" r="1.7" style="fill: var(--ic-1)" />
        </svg>
        <span
          v-if="uncommittedCount > 0"
          class="git-uncommitted-badge"
          :title="`${uncommittedCount} ${$t('@ACTBAR:个未提交文件')}`"
          aria-hidden="true"
        >{{ uncommittedBadge }}</span>
        <!-- 与远程分支的领先 / 落后:落在按钮右下角,与右上的未提交徽标错开 -->
        <span
          v-if="hasSyncBadge"
          class="git-sync-badge"
          :class="syncBadgeClass"
          :title="gitSyncSummary"
          aria-hidden="true"
        >{{ syncBadgeText }}</span>
      </button>
    </el-tooltip>

    <!-- 控制台页面:自定义命令 + 命令控制台(从 Git 视图拆出) -->
    <el-tooltip
      v-if="showProjectTabs"
      :content="terminalSessionsStore.hasActive ? `${$t('@ACTBAR:控制台')} · ${terminalSessionsStore.count} ${$t('@ACTBAR:个终端会话')}` : $t('@ACTBAR:控制台')"
      placement="right"
      :show-after="300"
    >
      <button
        class="activity-btn activity-btn--console"
        :class="{ active: props.activeView === 'console' }"
        @click="select('console')"
        :aria-label="terminalSessionsStore.hasActive ? `${$t('@ACTBAR:控制台')} · ${terminalSessionsStore.count} ${$t('@ACTBAR:个终端会话')}` : $t('@ACTBAR:控制台')"
        :aria-pressed="props.activeView === 'console'"
      >
        <!-- 终端窗口：深色窗体 + 红黄绿窗口灯 + 绿色提示符 + 光标 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3.2" y="5.2" width="25.6" height="21.6" rx="4.6" fill="#1e293b" style="stroke: var(--ic-1)" stroke-width="1.7" />
          <path d="M3.9 11.4h24.2" style="stroke: var(--ic-1)" stroke-opacity=".5" stroke-width="1.4" />
          <circle cx="7.2" cy="8.4" r="1.15" fill="#f87171" />
          <circle cx="10.6" cy="8.4" r="1.15" fill="#fbbf24" />
          <circle cx="14" cy="8.4" r="1.15" fill="#4ade80" />
          <path d="M7.6 15.6l3.5 3-3.5 3" stroke="#4ade80" stroke-width="2.2" />
          <path d="M14.4 21.6h6.6" stroke="#e2e8f0" stroke-width="2.2" />
        </svg>
        <span
          v-if="terminalSessionsStore.hasActive"
          class="console-sessions-badge"
          :title="$t('@ACTBAR:个终端会话')"
          aria-hidden="true"
        >{{ terminalSessionsStore.count > 99 ? '99+' : terminalSessionsStore.count }}</span>
      </button>
    </el-tooltip>

    <!-- 编辑器页面 -->
    <el-tooltip
      v-if="showProjectTabs"
      :content="editorTabsStore.hasDirty ? `${$t('@ACTBAR:编辑器')} · ${editorTabsStore.dirtyCount} ${$t('@ACTBAR:个未保存文件')}` : $t('@ACTBAR:编辑器')"
      placement="right"
      :show-after="300"
    >
      <button
        class="activity-btn activity-btn--editor"
        :class="{ active: props.activeView === 'editor' }"
        @click="select('editor')"
        :aria-label="editorTabsStore.hasDirty ? `${$t('@ACTBAR:编辑器')} · ${editorTabsStore.dirtyCount} ${$t('@ACTBAR:个未保存文件')}` : $t('@ACTBAR:编辑器')"
        :aria-pressed="props.activeView === 'editor'"
      >
        <!-- 文件空间：琥珀色文件夹 + 压在上面的代码页（三行代码） -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M3.4 9.8a3 3 0 0 1 3-3h5l2.5 2.7h8.3a3 3 0 0 1 3 3v10.9a3 3 0 0 1-3 3H6.4a3 3 0 0 1-3-3z" style="fill: var(--ic-1); fill-opacity: .2; stroke: var(--ic-1)" stroke-width="1.8" />
          <rect x="16.4" y="12.6" width="12.2" height="14.4" rx="2.6" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.8" />
          <path d="M19.8 17.2h4" style="stroke: var(--ic-2)" stroke-width="1.9" />
          <path d="M19.8 20.6h6.6" style="stroke: var(--ic-3)" stroke-width="1.9" />
          <path d="M19.8 24h2.8" style="stroke: var(--ic-2)" stroke-width="1.9" />
        </svg>
        <span
          v-if="editorTabsStore.hasDirty"
          class="editor-dirty-badge"
          :title="`${editorTabsStore.dirtyCount} ${$t('@ACTBAR:个未保存文件')}`"
          aria-hidden="true"
        >{{ editorDirtyBadge }}</span>
      </button>
    </el-tooltip>

    <!-- 源码地图（SHOW_SOURCE_MAP = false 时隐藏入口） -->
    <el-tooltip v-if="SHOW_SOURCE_MAP" :content="$t('@ACTBAR:源码地图')" placement="right" :show-after="300">
      <button
        class="activity-btn activity-btn--source-map"
        :class="{ active: props.activeView === 'source-map' }"
        @click="select('source-map')"
        :aria-label="$t('@ACTBAR:源码地图')"
        :aria-pressed="props.activeView === 'source-map'"
      >
        <!-- 代码地图：底板 + 三个互相连着的节点 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3.6" y="3.6" width="24.8" height="24.8" rx="5.4" style="fill: var(--ic-1); fill-opacity: .14; stroke: var(--ic-1)" stroke-width="1.8" />
          <path d="M12.6 11.6h6.8M12.2 13.4l2.6 6.6M19.8 13.4l-2.6 6.6" style="stroke: var(--ic-1)" stroke-width="1.7" />
          <circle cx="10.6" cy="10.8" r="2.5" style="fill: var(--bg-container); stroke: var(--ic-1)" stroke-width="1.7" />
          <circle cx="21.4" cy="10.8" r="2.5" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.7" />
          <circle cx="16" cy="21.6" r="2.5" style="fill: var(--bg-container); stroke: var(--ic-1)" stroke-width="1.7" />
        </svg>
      </button>
    </el-tooltip>

    <!-- g ai 智能体：hub / full 的公共板块，排在最上面且是 hub 的默认板块。
         项目窗口（project）仍走右下角悬浮 dock；有独立 tab 的形态下 App 不再渲染 dock，
         避免同一份会话在页面上出现两套互不同步的 AgentView。 -->
    <el-tooltip
      v-if="showPublicTabs"
      :content="agentRunningTooltip"
      placement="right"
      :show-after="300"
    >
      <button
        class="activity-btn activity-btn--agent"
        :class="{ active: props.activeView === 'agent' }"
        @click="select('agent')"
        :aria-label="agentButtonAria"
        :aria-pressed="props.activeView === 'agent'"
      >
        <!-- 智能体：机器人头（天线 / 耳朵 / 眼睛）+ 右上角的 AI 星 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M15 8.6V5.6" style="stroke: var(--ic-1)" stroke-width="1.9" />
          <circle cx="15" cy="4.2" r="1.9" style="fill: var(--ic-3)" />
          <rect x="2.4" y="14.2" width="3.2" height="6.6" rx="1.6" style="fill: var(--ic-1); fill-opacity: .28; stroke: var(--ic-1)" stroke-width="1.5" />
          <rect x="24.4" y="14.2" width="3.2" height="6.6" rx="1.6" style="fill: var(--ic-1); fill-opacity: .28; stroke: var(--ic-1)" stroke-width="1.5" />
          <rect x="5.2" y="8.6" width="19.6" height="16.4" rx="5.6" style="fill: var(--ic-1); fill-opacity: .16; stroke: var(--ic-1)" stroke-width="1.9" />
          <circle cx="11.4" cy="15.4" r="2" style="fill: var(--ic-2)" />
          <circle cx="18.6" cy="15.4" r="2" style="fill: var(--ic-2)" />
          <path d="M12.2 20.6h5.6" style="stroke: var(--ic-1)" stroke-width="1.9" />
          <path d="M26.4 4.2l.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z" style="fill: var(--ic-3)" />
        </svg>
        <span
          v-if="agentStatus.mergedHasRunning"
          class="agent-running-badge agent-running-badge--clickable"
          :title="agentRunningTooltip"
          aria-hidden="true"
          @click.stop="onAgentBadgeClick"
        >{{ agentRunningBadge }}</span>
        <span
          v-if="agentStatus.awaitingCount > 0"
          class="agent-awaiting-dot"
          :title="agentAwaitingText"
          aria-hidden="true"
        ></span>
      </button>
    </el-tooltip>

    <!-- 工作台 -->
    <el-tooltip v-if="showPublicTabs" :content="workbenchButtonLabel" placement="right" :show-after="300">
      <button
        class="activity-btn activity-btn--workbench"
        :class="{ active: props.activeView === 'workbench' }"
        @click="select('workbench')"
        :aria-label="workbenchButtonLabel"
        :aria-pressed="props.activeView === 'workbench'"
      >
        <!-- 工作台 = 看板三列：待处理（石板灰）/ 进行中（琥珀）/ 已完成（翠绿），
             列内卡片沿用看板的角色色身份，和工作台里的三列对得上 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3.2" y="5.2" width="7.8" height="21.6" rx="2.8" style="fill: var(--ic-1); fill-opacity: .16; stroke: var(--ic-1)" stroke-width="1.7" />
          <rect x="5.2" y="8" width="3.8" height="3.4" rx="1.1" style="fill: var(--bg-container); stroke: var(--ic-1)" stroke-width="1.2" />
          <rect x="5.2" y="12.8" width="3.8" height="3.4" rx="1.1" style="fill: var(--bg-container); stroke: var(--ic-1)" stroke-width="1.2" />
          <rect x="12.1" y="5.2" width="7.8" height="21.6" rx="2.8" style="fill: var(--ic-2); fill-opacity: .18; stroke: var(--ic-2)" stroke-width="1.7" />
          <rect x="14.1" y="8" width="3.8" height="3.4" rx="1.1" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.2" />
          <rect x="21" y="5.2" width="7.8" height="21.6" rx="2.8" style="fill: var(--ic-3); fill-opacity: .18; stroke: var(--ic-3)" stroke-width="1.7" />
          <rect x="23" y="8" width="3.8" height="3.4" rx="1.1" style="fill: var(--bg-container); stroke: var(--ic-3)" stroke-width="1.2" />
          <path d="M23.4 16.2l1.5 1.5 2.6-3" style="stroke: var(--ic-3)" stroke-width="1.8" />
        </svg>
        <!-- 活跃执行数：与看板表头同源（口径 = running | pending，含别的 g ui 实例正在跑的 job）。
             两个写者：全局常驻的 useWorkbenchBadgeWatch（不依赖工作台视图是否打开过）+ useOrchestrator。
             别改回"本地 jobs 里数 running"——见 stores/workbenchStatus.ts -->
        <span
          v-if="wbStatus.runningCount > 0"
          class="wb-running-badge"
          :title="$t('@ACTBAR:有任务正在执行')"
          aria-hidden="true"
        >{{ wbStatus.runningCount > 99 ? '99+' : wbStatus.runningCount }}</span>
        <!-- 已完成但没看过：只挂蓝底数字，不弹窗；点进工作台就清零（App.vue 的 activeView watch）。
             running 角标在场时让位（同一锚点），等活跃任务跑完再露出来。 -->
        <span
          v-if="wbStatus.runningCount === 0 && wbStatus.hasDoneUnseen"
          class="wb-done-badge"
          :title="$t('@ACTBAR:有已完成任务待查看')"
          aria-hidden="true"
        >{{ workbenchDoneBadge }}</span>
      </button>
    </el-tooltip>

    <!-- 远程仓库:GitHub / Gitee 账号下的仓库列表(2026-11-25 从 Git 视图顶部 Tab 行拆出)。
         数据是账号级的,与"当前项目"无关,所以归入公共板块(hub/full 显示),
         而且排在工作台正下方 —— 它是看"我有哪些仓库"的入口,和工作台同属跨项目视角。 -->
    <el-tooltip v-if="showPublicTabs" :content="$t('@ACTBAR:远程仓库')" placement="right" :show-after="300">
      <button
        class="activity-btn activity-btn--remotes"
        :class="{ active: props.activeView === 'remotes' }"
        @click="select('remotes')"
        :aria-label="$t('@ACTBAR:远程仓库')"
        :aria-pressed="props.activeView === 'remotes'"
      >
        <!-- 远程仓库：云（远端）+ 云里的分支节点（橙色，与 Git 图标同族） -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M9.4 25.4C6 25.4 3.6 22.9 3.6 19.9C3.6 17.1 5.8 14.9 8.6 14.7C9.1 10.8 12.4 7.9 16.2 7.9C20.5 7.9 24 11.2 24.3 15.4C27.1 15.6 29.2 18 29.2 20.9C29.2 23.4 27.3 25.4 24.9 25.4Z" style="fill: var(--ic-1); fill-opacity: .16; stroke: var(--ic-1)" stroke-width="1.8" />
          <path d="M13 16.4v5.4" style="stroke: var(--ic-2)" stroke-width="1.9" />
          <path d="M13 20.4c3 0 6.2-1 6.2-3" style="stroke: var(--ic-2)" stroke-width="1.9" />
          <circle cx="13" cy="15.4" r="1.9" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.7" />
          <circle cx="13" cy="22.8" r="1.9" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.7" />
          <circle cx="19.2" cy="17" r="1.9" style="fill: var(--bg-container); stroke: var(--ic-2)" stroke-width="1.7" />
        </svg>
      </button>
    </el-tooltip>

    <!-- 项目管理：把项目清单当"资产"管理（添加 / 删除 / 看启动方式与打开方式）。
         与「工作台」分开是刻意的：工作台管任务（选中项目 = 过滤看板），
         这里管项目本身，两种语义混在一个面板里会让"点一下"的含义变得不确定。
         不加角标：活动栏已经挂满了（见 lessons/activity-bar-badges）。 -->
    <el-tooltip v-if="showPublicTabs" :content="$t('@ACTBAR:项目管理')" placement="right" :show-after="300">
      <button
        class="activity-btn activity-btn--projects"
        :class="{ active: props.activeView === 'projects' }"
        @click="select('projects')"
        :aria-label="$t('@ACTBAR:项目管理')"
        :aria-pressed="props.activeView === 'projects'"
      >
        <!-- 叠层文件夹 + 2×2 项目格：叠层 = 集合（多个项目目录），
             与编辑器那枚"单文件夹 + 代码页"区分开 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M7.2 6.6h5l2.4 2.6h10.6a2.6 2.6 0 0 1 2.6 2.6v3.6" style="stroke: var(--ic-2)" stroke-width="1.8" />
          <path d="M3.6 12.4a2.6 2.6 0 0 1 2.6-2.6h5l2.4 2.6h9a2.6 2.6 0 0 1 2.6 2.6v9.2a2.6 2.6 0 0 1-2.6 2.6H6.2a2.6 2.6 0 0 1-2.6-2.6z" style="fill: var(--ic-1); fill-opacity: .18; stroke: var(--ic-1)" stroke-width="1.8" />
          <rect x="8.8" y="16" width="3.8" height="3.8" rx="1.2" style="fill: var(--ic-1)" />
          <rect x="14.2" y="16" width="3.8" height="3.8" rx="1.2" style="fill: var(--ic-2)" />
          <rect x="8.8" y="21.2" width="3.8" height="3.8" rx="1.2" style="fill: var(--ic-2)" />
          <rect x="14.2" y="21.2" width="3.8" height="3.8" rx="1.2" style="fill: var(--ic-1)" />
        </svg>
      </button>
    </el-tooltip>

    <!-- 系统监控 -->
    <el-tooltip v-if="showPublicTabs" :content="$t('@ACTBAR:系统监控')" placement="right" :show-after="300">
      <button
        class="activity-btn activity-btn--monitor"
        :class="{ active: props.activeView === 'monitor' }"
        @click="select('monitor')"
        :aria-label="$t('@ACTBAR:系统监控')"
        :aria-pressed="props.activeView === 'monitor'"
      >
        <!-- 系统监控：显示器 + 心电波形 + 右上角"在线"红点 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <rect x="3.2" y="5" width="25.6" height="17.6" rx="3.8" style="fill: var(--ic-1); fill-opacity: .14; stroke: var(--ic-1)" stroke-width="1.8" />
          <path d="M16 22.8v4.2" style="stroke: var(--ic-1)" stroke-width="1.9" />
          <path d="M10.6 27.4h10.8" style="stroke: var(--ic-1)" stroke-width="2.1" />
          <path d="M6.8 19.6h18.4" style="stroke: var(--ic-1)" stroke-opacity=".35" stroke-width="1.4" />
          <path d="M6.8 15.8h3.4l2.2-4.8 3.2 9.2 2.6-6.4 1.9 2h5.1" style="stroke: var(--ic-2)" stroke-width="1.9" />
          <circle cx="24.6" cy="8.6" r="1.4" fill="#ef4444" />
        </svg>
      </button>
    </el-tooltip>

    <!-- 思维导图 -->
    <el-tooltip v-if="showPublicTabs" :content="$t('@ACTBAR:思维导图')" placement="right" :show-after="300">
      <button
        class="activity-btn activity-btn--mindmap"
        :class="{ active: props.activeView === 'mindmap' }"
        @click="select('mindmap')"
        :aria-label="$t('@ACTBAR:思维导图')"
        :aria-pressed="props.activeView === 'mindmap'"
      >
        <!-- 思维导图：中心节点 + 四条曲线各带一个彩色分支节点 -->
        <svg class="act-ico" viewBox="0 0 32 32" width="28" height="28" fill="none" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M12.8 13.2Q9.6 10.6 8.4 9.6" style="stroke: var(--ic-2)" stroke-width="1.8" />
          <path d="M19.2 13.2Q22.4 10.6 23.6 9.6" style="stroke: var(--ic-3)" stroke-width="1.8" />
          <path d="M12.8 18.8Q9.6 21.4 8.4 22.4" style="stroke: var(--ic-4)" stroke-width="1.8" />
          <path d="M19.2 18.8Q22.4 21.4 23.6 22.4" style="stroke: var(--ic-5)" stroke-width="1.8" />
          <circle cx="16" cy="16" r="4.2" style="fill: var(--ic-1); fill-opacity: .2; stroke: var(--ic-1)" stroke-width="1.9" />
          <circle cx="16" cy="16" r="1.4" style="fill: var(--ic-1)" />
          <circle cx="6.8" cy="8" r="2.7" style="fill: var(--ic-2)" />
          <circle cx="25.2" cy="8" r="2.7" style="fill: var(--ic-3)" />
          <circle cx="6.8" cy="24" r="2.7" style="fill: var(--ic-4)" />
          <circle cx="25.2" cy="24" r="2.7" style="fill: var(--ic-5)" />
        </svg>
      </button>
    </el-tooltip>
  </div>
</template>

<style scoped>
.activity-bar {
  width: var(--activity-bar-width, 56px);
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: 12px 0;
  gap: var(--spacing-base);
  background: var(--bg-header);
  box-shadow: inset -1px 0 var(--border-color-light);
  overflow-y: auto;
  scrollbar-width: none;
}

/* ── 单个活动按钮 ─────────────────────────────────────────────── */
.activity-btn {
  width: 44px;
  height: 44px;
  flex-shrink: 0;
  display: flex;
  align-items: center;
  justify-content: center;
  border: none;
  background: transparent;
  border-radius: 12px;
  color: var(--text-meta);
  cursor: pointer;
  padding: 0;
  position: relative;
  /* 颜色 + 背景平滑过渡 */
  transition:
    color var(--transition-base) var(--ease-standard),
    background-color var(--transition-base) var(--ease-standard),
    transform var(--transition-base) var(--ease-standard);
  outline: none;
}

/* ── 各板块的图标色相（--ic-1 主色，--ic-2…5 辅色）────────────────
   图标是自绘 SVG，描边 / 填充直接吃这些变量；选中态淡底与左侧指示条也取 --ic-1，
   所以"这是哪个板块"靠色相就能认出来，不只靠形状。 */
.activity-btn--git { --ic-1: #f05032; --ic-2: #3b82f6; }
.activity-btn--console { --ic-1: #14b8a6; }
.activity-btn--editor { --ic-1: #f59e0b; --ic-2: #3b82f6; --ic-3: #8b5cf6; }
.activity-btn--source-map { --ic-1: #6366f1; --ic-2: #f59e0b; }
.activity-btn--agent { --ic-1: #8b5cf6; --ic-2: #06b6d4; --ic-3: #f59e0b; }
.activity-btn--workbench { --ic-1: #64748b; --ic-2: #f59e0b; --ic-3: #10b981; }
.activity-btn--remotes { --ic-1: #3b82f6; --ic-2: #f97316; }
.activity-btn--projects { --ic-1: #0ea5e9; --ic-2: #f59e0b; }
.activity-btn--monitor { --ic-1: #64748b; --ic-2: #10b981; }
.activity-btn--mindmap { --ic-1: #6366f1; --ic-2: #f59e0b; --ic-3: #10b981; --ic-4: #ec4899; --ic-5: #06b6d4; }

/* hover：图标满色 + 本板块色相的淡底 */
.activity-btn:hover {
  color: var(--color-primary);
  background: color-mix(in srgb, var(--ic-1, var(--color-primary)) 8%, transparent);
}

/* 键盘聚焦：可见焦点环 */
.activity-btn:focus-visible {
  box-shadow: 0 0 0 2px color-mix(in srgb, var(--color-primary) 55%, transparent);
}

/* ── 选中态：本板块色相的淡底 + 左侧指示条 ─────────────────────── */
.activity-btn.active {
  color: var(--color-primary);
  background: color-mix(in srgb, var(--ic-1, var(--color-primary)) 15%, transparent);
}

/* 左侧高亮指示条（VS Code 风格）
   不加外发光：PRODUCT.md 明确「无装饰效果 / 不加重的阴影」，
   选中态由板块色相 + 淡底已足够表达 */
.activity-btn.active::before {
  content: '';
  position: absolute;
  left: -6px;
  top: 50%;
  width: 3px;
  height: 24px;
  background: var(--ic-1, var(--color-primary));
  border-radius: 0 2px 2px 0;
  transform: translateY(-50%) scaleY(1);
  /* 从 0 高度展开，避免初次渲染跳动 */
  animation: actbar-indicator-in var(--transition-base) var(--ease-standard);
  transform-origin: center;
}

/* 图标本身：未选中略收一点，hover / 选中满色，选中再轻微放大 */
.act-ico {
  opacity: 0.78;
  transition:
    transform var(--transition-base) var(--ease-standard),
    opacity var(--transition-base) var(--ease-standard);
}

.activity-btn:hover .act-ico,
.activity-btn.active .act-ico {
  opacity: 1;
}

.activity-btn.active .act-ico {
  transform: scale(1.08);
}

/* 按下反馈 */
.activity-btn:active:not(.active) {
  transform: scale(0.94);
}

/* ―― Workbench 任务执行数量徽标 ――――――――――――――――――――――――――― */
/* ⚠️ 活动栏角标家族统一口径：白字实底角标的底色一律「令牌色兑 55% 黑」。
   原始令牌（--color-success/warning/danger/primary 等）是给色块/描边用的亮度，
   10~11px 白字压上去只有 2.0~3.7:1（2026-10-16 对比度走查实测，7 枚全中招）；
   兑 55% 黑后全部 ≥6:1，色相身份不变。改任何一档前先重算白字对比度。 */
.wb-running-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--color-success) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  /* 只保留一次入场弹入。原先还挂了一条 2s 无限 pulse：
     常驻动画会一直抢注意力，且四个徽标各闪各的更吵 —— 数值本身已是状态信号。 */
  animation: wb-badge-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

/* 工作台「已完成但未查看」未读徽标：几何沿用 wb-running-badge，颜色取 primary（蓝），
   与正在执行（绿）区分；仍按角标统一口径兑 55% 黑保证白字对比度 ≥6:1。 */
.wb-done-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--color-primary) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  animation: wb-badge-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

/* 正在生成的对话数：从 dock mascot 没搬走的那套配色（紫，避开工作台绿 / 终端青 / Git 蓝 / 编辑器橙） */
.agent-running-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--color-info-light) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  animation: wb-badge-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}
/* 角标数字可点：点了跳智能体页并只看生成中的会话（复审 A5） */
.agent-running-badge--clickable {
  pointer-events: auto;
  cursor: pointer;
}
/* 等待用户回答（ask_user）单独标记：右下小圆点，不与右上「生成中」数字混在一起 */
.agent-awaiting-dot {
  position: absolute;
  bottom: -1px;
  right: -1px;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--color-warning, #e6a23c);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  z-index: 1;
}

@keyframes wb-badge-in {
  0%   { transform: scale(0.4); opacity: 0; }
  60%  { transform: scale(1.18); opacity: 1; }
  100% { transform: scale(1);    opacity: 1; }
}

/* ── 控制台终端会话数量徽标 ─────────────────────────────────────── */
/* 几何与 wb/git/editor 徽标一致,颜色用青色(cyan)呼应终端主题,
   与工作台绿色(running)、Git 品牌色(uncommitted)、编辑器橙色(dirty)区分。
   注:原写法 var(--color-info, var(--action-teal)) 里 --color-info 是有定义的
   (#909399 灰),fallback 永远不生效 —— 与注释里「青色呼应终端」的意图不符,
   这里直接取 --action-teal。 */
.console-sessions-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--action-teal) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  animation: wb-badge-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

/* ── Git 未提交文件数量徽标 ─────────────────────────────────────── */
.git-uncommitted-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--color-primary) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  /* 数字变化时的入场动画 */
  animation: git-badge-pop-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

@keyframes git-badge-pop-in {
  0%   { transform: scale(0.4); opacity: 0; }
  60%  { transform: scale(1.18); opacity: 1; }
  100% { transform: scale(1);    opacity: 1; }
}

/* ―― Git 领先 / 落后远程分支徽标 ―――――――――――――――――――――――――――――――――
   锚点在按钮「右下角」(未提交徽标在右上角),一个贴顶一个贴底,互不遮挡。
   尺寸沿用同一套,唯独 bottom 压到 -5px:图标 28px 高、居中在 44px 按钮里
   (上下各 8px 余量),右上那枚贴 top:-4px、右下这枚贴 bottom:-5px,
   两枚与图标分别只重叠 4px / 3px —— 图标是主 affordance,不能被角标吃光;
   多出来的部分正好落在活动栏 8px 的按钮间隙里。 */
.git-sync-badge {
  position: absolute;
  bottom: -5px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 3px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  /* 字号比其余徽标低一档(--font-size-xs 是 11px):这一枚要并排塞下
     「↑N ↓M」两个数,10px 下(探针实测)单数 ↑2 ↓3 = 33px、两位数 ↑12 ↓34 = 45px,
     在 56px 的活动栏里都留得住余量。
     代价是「两边都 ≥ 100」的极端情况下(↑99+ ↓99+ 约 55px)会略微溢出活动栏 ——
     正常仓库不会同时领先又落后三位数,真到那一步左侧面板里的蓝条仍给完整信息。 */
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  color: #fff;
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  animation: git-badge-pop-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

/* 落后:远端有新提交待拉取 —— 最需要注意的一档 */
.git-sync-badge--behind {
  background: color-mix(in srgb, var(--color-warning) 55%, #000);
}

/* 只领先:本地提交待推送 —— 正常待办,用 success 而不是 warning 免得跟"落后"同色 */
.git-sync-badge--ahead {
  background: color-mix(in srgb, var(--color-success) 55%, #000);
}

/* 两边都有(分叉):得先解决,用 danger */
.git-sync-badge--diverged {
  background: color-mix(in srgb, var(--color-danger) 55%, #000);
}

/* ── 编辑器未保存文件数量徽标 ─────────────────────────────────────── */
/* 几何与 Git 徽标一致，颜色用 warning 橙色以呼应编辑器 tab 上的 dirty dot，
   与 Git 的品牌色"未提交"徽标形成视觉区分。 */
.editor-dirty-badge {
  position: absolute;
  top: -4px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--color-warning) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  animation: git-badge-pop-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

/* 左侧指示条进入动画 */
@keyframes actbar-indicator-in {
  from {
    transform: translateY(-50%) scaleY(0.2);
    opacity: 0;
  }
  to {
    transform: translateY(-50%) scaleY(1);
    opacity: 1;
  }
}

@media (prefers-reduced-motion: reduce) {
  .wb-running-badge,
  .wb-done-badge,
  .agent-running-badge,
  .git-uncommitted-badge,
  .git-sync-badge,
  .editor-dirty-badge,
  .console-sessions-badge,
  .activity-btn.active::before {
    animation: none;
  }
  .activity-btn,
  .act-ico,
  .activity-btn.active .act-ico {
    transition: none;
  }
}
</style>
