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
  「推荐添加」：磁盘上已有、但不在项目清单里的仓库。

  服务的根因：写 recentDirectories 的地方只有两处（GUI 启动 + /api/change_directory），
  所以智能体克隆 / 新建出来的仓库不会自己进清单。服务端扫一遍"已有项目的父目录"，
  把旁边的仓库列出来（扫描范围与预算见 routes/workbench/projectRecommend.js）。

  为什么把 add 做成**函数 prop** 而不是 emit：
  这一行点了「添加」之后要显示"已加入"还是"失败、留在原地"，需要知道结果；
  emit 是单向通知、拿不到返回值。父组件把 addProject 直接递进来最省事，
  也不影响"添加成功后刷新整份项目清单"（那是父组件的事）。

  一句话范围说明是刻意加的：用户看到"推荐"两字会以为扫了全盘，
  实际只扫了已有项目的同级目录 —— 不说清楚，扫描不到就变成一个说不清的 bug。

  搜索是**前端本地过滤**（不重新请求）：扫出来的清单已在内存里，按名称/路径
  大小写不敏感匹配即可，没必要为过滤再打一次有预算上限的扫描。
  搜索框在页头（ProjectManagerView），词从 `search` prop 传进来 —— 一处输入
  同时过滤推荐区和下面的项目列表（用户反馈过"只过滤上面不过滤下面"是坑）。

  默认**收成一行摘要**（2026-12-31）：实测推荐能扫出几十个仓库，平铺在项目列表
  上面直接把首屏占掉；现在默认只显示「推荐添加 · 发现 N 个未加入仓库 ▸ 展开」，
  点开才渲染列表。折叠偏好存 localStorage（`pm.recommendedCollapsed.v1`，
  `1` = 收起 / `0` = 展开，与 cnvListCollapse 的写法一致）；页头搜索一有词就
  临时展开看过滤结果，清空搜索后回到用户自己的折叠状态，不改写偏好。
-->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { ChevronRight, RotateCw as Refresh } from 'kubai-icons-vue/line'
import IconButton from '@components/IconButton.vue'
import { $t } from '@/lang/static'

export interface RecommendedProject {
  path: string
  name: string
  mtime: number
}

const props = defineProps<{
  /** 真正执行添加（父组件的 useWorkbenchProjects.addProject）；返回结果供本组件决定行内状态 */
  onAdd: (path: string) => Promise<{ ok: boolean; alreadyKnown: boolean }>
  /** 页头搜索词（父组件 v-model 之外的单向下传）：按名称 / 路径过滤本清单 */
  search?: string
}>()

type Status = 'idle' | 'loading' | 'done' | 'empty' | 'error'

const status = ref<Status>('idle')
const items = ref<RecommendedProject[]>([])
const errorText = ref('')
const addingPath = ref('')

/** 折叠偏好的 localStorage key（项目页自己的键；写成模块常量，别处不要再造一份） */
const COLLAPSE_KEY = 'pm.recommendedCollapsed.v1'
/** 默认收起：推荐区是"顺手看看"的东西，不该每次进来先占掉首屏 */
function readCollapsed(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_KEY) !== '0'
  } catch {
    /* localStorage 不可用（隐私模式等）→ 当收起 */
    return true
  }
}
const collapsed = ref(readCollapsed())
/** 页头搜索期间临时展开（看过滤结果），不动用户存的偏好 */
const searchPeek = ref(false)
const searchActive = computed(() => (props.search || '').trim().length > 0)
watch(searchActive, (on) => { searchPeek.value = on })
/** 当前是否显示了内容区（摘要行以外的部分） */
const showBody = computed(() => !collapsed.value || searchPeek.value)

function toggleCollapsed() {
  const next = showBody.value
  collapsed.value = next
  searchPeek.value = false
  try {
    localStorage.setItem(COLLAPSE_KEY, next ? '1' : '0')
  } catch {
    /* 写不进去也不影响本次使用，只是下次启动回到默认收起 */
  }
}

/** 摘要行里的状态文案：收起时也要让人知道有没有值得点开的东西 */
const summaryText = computed(() => {
  if (status.value === 'loading' && items.value.length === 0) return $t('@PROJM:正在扫描…')
  if (status.value === 'error') return errorText.value || $t('@PROJM:读取推荐列表失败')
  if (status.value === 'empty') return $t('@PROJM:没有发现可以添加的仓库')
  if (status.value === 'done') {
    if (searchActive.value && filteredItems.value.length === 0) return $t('@PROJM:没有匹配的仓库，换个关键词试试')
    return $t('@PROJM:发现 {n} 个未加入仓库', { n: filteredItems.value.length })
  }
  return ''
})

/** 本次会话里已经加成功的（服务端下次扫描也不会再列出来，这里只是立刻消失） */
const addedPaths = ref<Set<string>>(new Set())
/** 搜索词来自页头（props.search）：扫出来的仓库可能几十条，按名称 / 路径过滤（大小写不敏感） */
const filteredItems = computed(() => {
  const q = (props.search || '').trim().toLowerCase()
  if (!q) return items.value
  return items.value.filter(it =>
    it.name.toLowerCase().includes(q) || it.path.toLowerCase().includes(q))
})

async function reload() {
  status.value = 'loading'
  errorText.value = ''
  try {
    const res = await fetch('/api/workbench/projects/recommended', { cache: 'no-store' })
      .then(r => r.json())
      .catch(() => null)
    if (!res?.success) {
      status.value = 'error'
      errorText.value = res?.error || $t('@PROJM:读取推荐列表失败')
      return
    }
    items.value = Array.isArray(res.recommendations) ? res.recommendations : []
    status.value = items.value.length ? 'done' : 'empty'
  } catch (err: any) {
    status.value = 'error'
    errorText.value = err?.message || $t('@PROJM:读取推荐列表失败')
  }
}

async function add(item: RecommendedProject) {
  addingPath.value = item.path
  try {
    const r = await props.onAdd(item.path)
    if (!r.ok) return
    const next = new Set(addedPaths.value)
    next.add(item.path)
    addedPaths.value = next
  } finally {
    addingPath.value = ''
  }
}

onMounted(reload)
defineExpose({ reload })
</script>

<template>
  <section class="pm-rec" :class="{ 'is-collapsed': !showBody }">
    <header class="pm-rec__head">
      <!-- 折叠开关是整行：标题 + 摘要 + 展开/收起提示；收起时只剩这一行 -->
      <button
        type="button"
        class="pm-rec__toggle"
        :aria-expanded="showBody"
        @click="toggleCollapsed"
      >
        <el-icon class="pm-rec__chevron" :class="{ 'is-open': showBody }" aria-hidden="true">
          <ChevronRight />
        </el-icon>
        <span class="pm-rec__title">{{ $t('@PROJM:推荐添加') }}</span>
        <span class="pm-rec__summary">{{ summaryText }}</span>
        <span class="pm-rec__toggle-action">
          {{ showBody ? $t('@PROJM:收起') : $t('@PROJM:展开') }}
        </span>
      </button>
      <IconButton
        v-if="showBody"
        size="small"
        :disabled="status === 'loading'"
        :tooltip="$t('@PROJM:重新扫描')"
        @click="reload"
      >
        <el-icon :class="{ 'is-rotating': status === 'loading' }"><Refresh /></el-icon>
      </IconButton>
    </header>

    <!-- 收起时不渲染（而不是 display:none）：里面的按钮不会留在 Tab 焦点序里 -->
    <template v-if="showBody">
      <p class="pm-rec__hint">{{ $t('@PROJM:扫描已有项目所在的目录，列出还没加进来、且含 .git 的仓库') }}</p>

      <div v-if="status === 'loading' && items.length === 0" class="pm-rec__state">
        <p class="pm-rec__state-text">{{ $t('@PROJM:正在扫描…') }}</p>
      </div>

      <div v-else-if="status === 'error'" class="pm-rec__state pm-rec__state--error">
        <p class="pm-rec__state-text">{{ errorText }}</p>
      </div>

      <div v-else-if="status === 'empty'" class="pm-rec__state">
        <p class="pm-rec__state-text">{{ $t('@PROJM:没有发现可以添加的仓库，可以直接用「添加项目」指定路径') }}</p>
      </div>

      <ul v-else-if="filteredItems.length" class="pm-rec__items">
        <li v-for="item in filteredItems" :key="item.path" class="pm-rec__item">
          <div class="pm-rec__info">
            <span class="pm-rec__name">{{ item.name }}</span>
            <span class="pm-rec__path" :title="item.path">{{ item.path }}</span>
          </div>
          <span v-if="addedPaths.has(item.path)" class="pm-rec__added">{{ $t('@PROJM:已添加') }}</span>
          <button
            v-else
            type="button"
            class="pm-rec__add"
            :disabled="addingPath === item.path"
            :aria-label="`${$t('@PROJM:添加')} ${item.name}`"
            @click="add(item)"
          >
            {{ addingPath === item.path ? $t('@PROJM:添加中…') : $t('@PROJM:添加') }}
          </button>
        </li>
      </ul>

      <!-- 有仓库但都被搜索词挡掉 → 与"真的没有仓库"分开说，否则用户以为扫描坏了 -->
      <div v-else-if="items.length" class="pm-rec__state">
        <p class="pm-rec__state-text">{{ $t('@PROJM:没有匹配的仓库，换个关键词试试') }}</p>
      </div>
    </template>
  </section>
</template>

<style scoped>
/* 这一区现在是**项目列表上面**的一条带子（用户要求把扫描添加挪上来）：不画边框、
   不套卡片，只用一层极淡的底色把它与下面的列表分开 —— 底+字同向翻转，深色下同样成立。 */
.pm-rec {
  flex-shrink: 0;
  /* 2026-12-25 间距：这条带子的上下左右内边距与到项目列表的距离都抬一档
     （原 8/10/6 + margin-bottom 6 + 行距 0，三行仓库贴成一段）。 */
  margin-bottom: 12px;
  padding: 10px 12px 10px;
  background: var(--bg-subtle);
}
/* 收起态只有一行摘要：上下内边距收到 6px，别占出半条带子的高度（2026-12-31） */
.pm-rec.is-collapsed {
  padding: 6px 12px;
  margin-bottom: 8px;
}
.pm-rec__head {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* 折叠开关：整行可点（透明底、无边框，hover 只浮底色），命中区 ≥ --hit-target（28/32） */
.pm-rec__toggle {
  flex: 1;
  min-width: 0;
  display: flex;
  align-items: center;
  gap: 6px;
  min-height: var(--hit-target);
  padding: 0 4px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: inherit;
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom);
}
.pm-rec__toggle:hover { background: var(--bg-container-hover); }
.pm-rec__toggle:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.pm-rec__chevron {
  flex-shrink: 0;
  font-size: 12px;
  color: var(--text-meta);
  transition: transform var(--transition-fast) var(--ease-custom);
}
.pm-rec__chevron.is-open { transform: rotate(90deg); }
.pm-rec__title {
  flex-shrink: 0;
  /* 2026-12-25 字号阶梯：面板/区块标题 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-secondary);
}
.pm-rec__summary {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  /* 说明句 11 → 12（11px 只留计数 / 角标） */
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
.pm-rec__toggle-action {
  flex-shrink: 0;
  font-size: var(--font-size-sm);
  /* 小字压 --bg-subtle：同 .pm-rec__add，浅色走 --color-primary-dark、深色另给 light */
  color: var(--color-primary-dark);
}
[data-theme="dark"] .pm-rec__toggle-action { color: var(--color-primary-light); }
/* 搜索框已上移到页头（ProjectManagerView 的 .pm__search），这条带子不再放输入框 */
.pm-rec__hint {
  margin: 4px 0 8px;
  /* 说明句 11 → 12（11px 只留计数 / 角标） */
  font-size: var(--font-size-sm);
  line-height: 1.5;
  color: var(--text-meta);
}
.pm-rec__state {
  padding: 8px;
  text-align: center;
}
.pm-rec__state--error .pm-rec__state-text { color: var(--color-danger-dark); }
.pm-rec__state-text {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-meta);
  word-break: break-word;
}

.pm-rec__items {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-wrap: wrap;
  gap: 4px 12px;            /* 行距 0 → 4：三行 chip 不再粘成一段；列距 10 → 12 与全站 gap 一档 */
  max-height: 140px;        /* 最多三行左右（28+4=32/行），别把下面的项目列表挤下去 */
  overflow-y: auto;
}
.pm-rec__item {
  flex: 0 1 auto;
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
  max-width: 100%;
  padding: 4px 8px;
  border-radius: var(--radius-md);   /* 只在 hover 底色上看得见 */
  transition: background var(--transition-fast) var(--ease-custom);
}
.pm-rec__item:hover { background: var(--bg-container-hover); }
.pm-rec__info {
  flex: 0 1 auto;
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}
.pm-rec__name {
  flex-shrink: 0;
  /* 2026-12-25 字号阶梯：列表主项 12 → 13 */
  font-size: var(--font-size-mid);
  color: var(--text-primary);
  white-space: nowrap;
}
.pm-rec__path {
  min-width: 0;
  max-width: 320px;
  font-size: var(--font-size-sm);
  font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace;
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
/* 「添加」是文字按钮：原来那种"圆角 + 单层 border"的小方块是用户点名不要的样式；
   现在静息只有主色文字，hover 才浮出一层淡底。 */
.pm-rec__add {
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  /* 小字压 --bg-subtle，用 --color-primary 只有 3.14:1（浅色）/4.25（深色），
     都低于 AA；深一档在浅色下 5.1:1。深色主题另给 --color-primary-light
     （--color-primary-dark 在暗色下没翻转，仍是白底用的 #2563eb）。 */
  color: var(--color-primary-dark);
  font-family: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition:
    background var(--transition-fast) var(--ease-custom),
    color var(--transition-fast) var(--ease-custom);
}
[data-theme="dark"] .pm-rec__add { color: var(--color-primary-light); }
.pm-rec__add:hover:not(:disabled) { background: var(--tint-primary-12); }
.pm-rec__add:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.pm-rec__add:disabled { cursor: default; opacity: var(--disabled-opacity); }
.pm-rec__added {
  flex-shrink: 0;
  font-size: var(--font-size-sm);
  /* 「已添加」是文字：走压暗一档的 success（浅色下 --color-success 只有 2.2:1） */
  color: var(--color-success-dark);
}
.is-rotating { animation: pm-rec-rotating 1s linear infinite; }
@keyframes pm-rec-rotating {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}
@media (prefers-reduced-motion: reduce) {
  .is-rotating { animation: none; }
  .pm-rec__chevron { transition: none; }
}
</style>
