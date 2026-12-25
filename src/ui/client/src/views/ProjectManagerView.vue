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
  「项目管理」视图：把项目当资产来管（添加 / 删除 / 看启动方式与打开方式）。

  为什么单开一个视图而不是并进工作台左栏（用户截图圈的是左侧活动栏）：
    · 工作台那一栏的点击语义是"选中 = 过滤看板"，再加"删除活项目 / 展开启动方式"
      会让同一个点击有多种含义；
    · 管理工作需要更宽的地方（完整路径、启动方式面板、推荐列表），左栏 200 多像素放不下。

  数据只有一份来源：GET /api/workbench/projects（与工作台同一接口、同一份清单）。
  刷新策略：
    · 挂载拉一次；
    · 10s 静默轮询兜底（别的 g ui 实例增删项目、任务路径带来的新项目都能看到）——
      比工作台的 5s 松一档：这里不显示实时任务进度，没必要跟得那么紧；
    · **轮询只在本视图处于前台时跑**（onActivated 起 / onDeactivated 停）。
      这个视图被 App.vue 包在 <KeepAlive> 里，v-if 切走触发的是 deactivated 而不是
      unmounted，只挂 onBeforeUnmount 的话定时器永远清不掉 —— 用户点开过一次
      「项目管理」，这个 10s 轮询就会跟着页面跑到关窗口，而它每轮都会让服务端
      为每个项目 spawn 一个 git（Windows 上还各带一个 conhost）；
    · 添加 / 删除成功后就地刷一次，用户不用等下一个轮询周期。
-->
<script setup lang="ts">
import { computed, onActivated, onBeforeUnmount, onDeactivated, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { Plus, Search } from 'kubai-icons-vue/line'
import { $t } from '@/lang/static'
import ProjectManagePanel from '@views/components/ProjectManagePanel.vue'
import RecommendedProjects from '@views/components/RecommendedProjects.vue'
import AddProjectDialog from '@views/components/AddProjectDialog.vue'
import { useWorkbenchProjects } from '@/composables/useWorkbenchProjects'
import type { ProjectSummary } from '@/types/workbench'

const { projects, loading, loaded, loadProjects, removeProject, addProject } = useWorkbenchProjects()

/** 正在删除的项目 key（行内转圈 + 防重复点） */
const removingKey = ref('')
const addVisible = ref(false)
const addSubmitting = ref(false)
const recommendedRef = ref<InstanceType<typeof RecommendedProjects> | null>(null)

/**
 * 页头搜索词：一处输入、两个列表同时过滤 —— 推荐添加区筛"未添加的扫描结果"，
 * 主列表筛"已添加的项目"（都按名称 / 路径大小写不敏感匹配，纯前端过滤）。
 * 用户之前反馈"搜索只过滤了上面没过滤下面"，根因是搜索框原来是推荐组件的内部状态。
 */
const searchInput = ref('')
/** 搜索是否生效（有非空关键词）——头部的项目计数在过滤时改显示"命中 / 总数" */
const searching = computed(() => searchInput.value.trim().length > 0)
/** 主列表过滤后的清单（推荐区的过滤在 RecommendedProjects 内部做，数据不出组件） */
const filteredProjects = computed(() => {
  const q = searchInput.value.trim().toLowerCase()
  if (!q) return projects.value
  return projects.value.filter(p =>
    p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q))
})

const POLL_MS = 10000
let pollTimer: number | null = null

/** 先停后起，做到幂等：onMounted 与 onActivated 在首次挂载时都会走到这里 */
function startPoll() {
  stopPoll()
  pollTimer = window.setInterval(() => {
    // 整页不可见（最小化 / 切到别的标签页）时扫盘没有意义
    if (document.hidden) return
    void loadProjects(true)
  }, POLL_MS)
}

function stopPoll() {
  if (pollTimer !== null) { window.clearInterval(pollTimer); pollTimer = null }
}

onMounted(() => { void loadProjects() })
onActivated(() => {
  // 切回来时数据可能已经旧了：先静默补一次再起轮询。
  // 首次挂载时 loaded 仍为 false（onMounted 的请求还没回来），不会重复拉。
  if (loaded.value) void loadProjects(true)
  startPoll()
})
onDeactivated(stopPoll)
onBeforeUnmount(stopPoll)

/**
 * 添加一个目录。不切当前项目 —— 添加 ≠ 切过去看（切目录会改全局状态、波及其他实例）。
 * 失败时**不关弹窗**（由调用方决定），用户改一下路径就能重试，不必重新走一遍选择器。
 */
async function performAdd(dirPath: string): Promise<{ ok: boolean; alreadyKnown: boolean }> {
  const r = await addProject(dirPath)
  if (!r.ok) return r
  ElMessage.success(r.alreadyKnown
    ? $t('@PROJM:该目录已在项目列表中')
    : $t('@PROJM:已添加到项目列表'))
  await loadProjects(true)
  return r
}

/** 弹窗里的提交（成功才关窗；失败保持打开，让用户改路径） */
async function onSubmitAdd(dirPath: string) {
  addSubmitting.value = true
  try {
    const r = await performAdd(dirPath)
    if (!r.ok) return
    addVisible.value = false
    // 刚加的这个可能正躺在推荐列表里 —— 刷一次让它消失（一次有预算上限的扫描）
    void recommendedRef.value?.reload()
  } finally {
    addSubmitting.value = false
  }
}

/** 推荐列表里的一键添加（那一行自己会标"已添加"，所以这里不刷推荐列表） */
function onAddFromRecommended(dirPath: string) {
  return performAdd(dirPath)
}

async function onRemove(p: ProjectSummary) {
  removingKey.value = p.key
  try {
    const r = await removeProject(p.path)
    if (!r.ok) return
    const name = p.name || p.path
    ElMessage.success(r.keptTasks > 0
      ? $t('@PROJM:已移除「{name}」，它的 {n} 条任务仍保留', { name, n: r.keptTasks })
      : $t('@PROJM:已移除「{name}」', { name }))
    await loadProjects(true)
  } finally {
    removingKey.value = ''
  }
}
</script>

<template>
  <section class="pm">
    <header class="pm__head">
      <h2 class="pm__title">{{ $t('@PROJM:项目管理') }}</h2>
      <span v-if="searching" class="pm__count">
        {{ $t('@PROJM:{shown} / {total} 个项目', { shown: filteredProjects.length, total: projects.length }) }}
      </span>
      <span v-else class="pm__count">{{ $t('@PROJM:共 {n} 个项目', { n: projects.length }) }}</span>
      <el-input
        v-model="searchInput"
        class="pm__search"
        size="small"
        clearable
        :prefix-icon="Search"
        :placeholder="$t('@PROJM:搜索项目 / 推荐仓库...')"
      />
      <button
        type="button"
        class="pm__add"
        :aria-label="$t('@PROJM:添加项目')"
        @click="addVisible = true"
      >
        <el-icon aria-hidden="true"><Plus /></el-icon>
        <span>{{ $t('@PROJM:添加项目') }}</span>
      </button>
    </header>

    <!-- 推荐添加在**项目列表上面**（用户要求把扫描添加挪上来）：它是一块固定不滚的带子，
         下面的项目列表自己滚 —— 这样"扫到的新仓库"永远在视线里，不会滚下去就忘了。 -->
    <RecommendedProjects ref="recommendedRef" :on-add="onAddFromRecommended" :search="searchInput" />

    <!-- 只有项目列表参与滚动：不给它单独加滚动条的话，"滚到底看推荐"会变成滚两次 -->
    <div class="pm__body">
      <ProjectManagePanel
        :projects="filteredProjects"
        :total="projects.length"
        :loading="loading"
        :removing-key="removingKey"
        @remove="onRemove"
      />
    </div>

    <AddProjectDialog
      v-model:visible="addVisible"
      :submitting="addSubmitting"
      @submit="onSubmitAdd"
    />
  </section>
</template>

<style scoped>
.pm {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1 1 auto;
  overflow: hidden;
  padding: 16px 20px 20px;
}
.pm__head {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-shrink: 0;
  padding-bottom: 12px;
}
.pm__title {
  margin: 0;
  /* 2026-12-25 字号阶梯：页面标题统一到 xl(20)，不再和卡片标题挤在 16 */
  font-size: var(--font-size-xl);
  font-weight: 600;
  color: var(--text-primary);
}
.pm__count {
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
/* 页头搜索框：与全站其它 el-input 同一套壳，这里只管宽度 ——
   头部高度有限，不许把「添加项目」按钮挤换行 */
.pm__search {
  width: 200px;
  flex-shrink: 0;
}
@media (max-width: 900px) {
  .pm__search { width: 140px; }
}
.pm__add {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 28px;
  padding: 0 12px;
  border: 1px solid var(--color-primary);
  border-radius: var(--radius-md);
  background: var(--color-primary);
  color: #fff;
  font-family: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom);
}
.pm__add:hover { background: var(--color-primary-dark, var(--color-primary)); filter: brightness(1.06); }
.pm__add:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

.pm__body {
  flex: 1 1 auto;
  min-height: 0;
  overflow-y: auto;
  padding-right: 2px;   /* 滚动条不贴着卡片边 */
}
</style>
