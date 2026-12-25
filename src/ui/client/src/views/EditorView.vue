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
import { ref, shallowRef, computed, nextTick, onMounted, onBeforeUnmount, watch } from 'vue'
import { ElMessage, ElMessageBox, ElTooltip } from 'element-plus'
import * as monaco from 'monaco-editor'
import { useConfigStore, EDITOR_SIDEBAR_MIN_WIDTH, EDITOR_SIDEBAR_MAX_WIDTH } from '@/stores/configStore'
import { useEditorTabsStore } from '@/stores/editorTabs'
import { getLanguageByExt } from '@/utils/editorLang'
import { getFileIconClass, getFolderIconClass } from '@/utils/fileIcon'
import ImagePreview from '@/components/ImagePreview.vue'
import MediaPreview from '@/components/MediaPreview.vue'
import OfficePreview from '@/components/OfficePreview.vue'
import MarkdownPreview from '@/components/MarkdownPreview.vue'
import MindmapPreview from '@/components/MindmapPreview.vue'
import EmptyState from '@/components/EmptyState.vue'
import SvgIcon from '@/components/SvgIcon/index.vue'
import { useThemeObserver } from '@/composables/useThemeObserver'
import { PREVIEW_IFRAME_SANDBOX, injectHtmlPreviewShims } from '@/utils/previewSandbox'
import { isOfficeFile } from '@/utils/officeFile'
import { MEDIA_EXTS, isAutoFullscreenPreviewFile } from '@/utils/fileKind'
import { prepareHtml, prepareRichText } from '@/utils/markdownClipboard'
import { copyTextToClipboard } from '@/utils/clipboard'
import { relativeTimeFromIso } from '@/utils/relativeTime'

// 配置 Monaco web worker(避免回退到主线程导致 UI 卡顿)
// 使用 Vite 的 ?worker 语法为 Monaco 创建 web worker
import EditorWorker from 'monaco-editor/esm/vs/editor/editor.worker?worker'
import JsonWorker from 'monaco-editor/esm/vs/language/json/json.worker?worker'
import CssWorker from 'monaco-editor/esm/vs/language/css/css.worker?worker'
import HtmlWorker from 'monaco-editor/esm/vs/language/html/html.worker?worker'
import TsWorker from 'monaco-editor/esm/vs/language/typescript/ts.worker?worker'

;(self as any).MonacoEnvironment = {
  getWorker(_: any, label: string) {
    if (label === 'json') return new JsonWorker()
    if (label === 'css' || label === 'scss' || label === 'less') return new CssWorker()
    if (label === 'html' || label === 'handlebars' || label === 'razor') return new HtmlWorker()
    if (label === 'typescript' || label === 'javascript') return new TsWorker()
    return new EditorWorker()
  }
}

// 由父组件(App.vue)传入的"待打开文件路径"。
// 当文件差异页点击"在编辑器中打开"时,App.vue 会把路径放到这里,
// EditorView 在挂载 + prop 变化时调 openFile。
// 不能用 window CustomEvent:EditorView 是 async 组件,activeView 切到 editor
// 之前事件就发了,挂载时事件已经过去,必须用 prop 把"路径"显式传进来。
const props = defineProps<{
  pendingFilePath?: string | null
}>()

// ── 文件树 ─────────────────────────────────────────────
interface FsItem {
  name: string
  path: string
  type: 'file' | 'directory'
}

interface TreeNode extends FsItem {
  children?: TreeNode[]
  expanded?: boolean
  loading?: boolean
  depth: number
}

const configStore = useConfigStore()
const editorTabsStore = useEditorTabsStore()
const treeNodes = ref<TreeNode[]>([])
const treeLoading = ref(false)
const searchQuery = ref('')
// 实际参与过滤的关键词(防抖后)—— 避免大文件树下逐键重算 visibleTree 导致卡顿
const debouncedSearchQuery = ref('')
let searchDebounceTimer: ReturnType<typeof setTimeout> | null = null

function clearSearch() {
  searchQuery.value = ''
  // 立即同步防抖值,避免清空后还要等一帧才恢复原树
  debouncedSearchQuery.value = ''
  if (searchDebounceTimer) {
    clearTimeout(searchDebounceTimer)
    searchDebounceTimer = null
  }
}

watch(searchQuery, (val) => {
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  searchDebounceTimer = setTimeout(() => {
    debouncedSearchQuery.value = val
    searchDebounceTimer = null
  }, 180)
})

// ── 搜索：名称（本地树 + 全库） / 内容（全库） ─────────────
// 名称过滤先走本地整棵**已加载**的树（毫秒级、带树形结构）；但树是懒加载的，
// 没展开过的深层目录压根不在内存里，所以再补一次后端全库名称搜索
// （/api/search_names 只 readdir，比内容搜索便宜一个量级）。
// 内容匹配必须读盘，同样问后端。三条链路共用同一个防抖关键词：
// 输入时先出本地名称结果，两个后端结果稍后补进来。

interface NameHit {
  path: string
  relPath: string
  name: string
  dir: string
  type: 'file' | 'directory'
}

// 单个字符也值得搜：名称搜索只 readdir，成本比内容搜索低得多
const NAME_SEARCH_MIN_LEN = 1
const nameDirs = ref<NameHit[]>([])
const nameFiles = ref<NameHit[]>([])
const nameQuery = ref('')
const nameSearching = ref(false)
const nameTruncated = ref(false)
let nameAbort: AbortController | null = null
let nameSeq = 0

function resetNameSearch() {
  nameAbort?.abort()
  nameAbort = null
  nameSeq += 1
  nameDirs.value = []
  nameFiles.value = []
  nameQuery.value = ''
  nameSearching.value = false
  nameTruncated.value = false
}

async function runNameSearch(rawKeyword: string) {
  const keyword = rawKeyword.trim()
  const root = configStore.currentDirectory
  if (!root || keyword.length < NAME_SEARCH_MIN_LEN) {
    resetNameSearch()
    return
  }
  if (keyword === nameQuery.value && nameSearching.value) return

  nameAbort?.abort()
  const seq = ++nameSeq
  const ctrl = new AbortController()
  nameAbort = ctrl
  nameSearching.value = true
  nameQuery.value = keyword
  try {
    const resp = await fetch('/api/search_names', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: root, query: keyword }),
      signal: ctrl.signal,
    })
    const data = await resp.json().catch(() => null)
    if (seq !== nameSeq) return
    if (!data?.success) {
      nameDirs.value = []
      nameFiles.value = []
      nameTruncated.value = false
      return
    }
    nameDirs.value = Array.isArray(data.dirs) ? (data.dirs as NameHit[]) : []
    nameFiles.value = Array.isArray(data.files) ? (data.files as NameHit[]) : []
    nameTruncated.value = !!data.truncated
  } catch (e: any) {
    if (e?.name === 'AbortError' || seq !== nameSeq) return
    nameDirs.value = []
    nameFiles.value = []
    nameTruncated.value = false
  } finally {
    if (seq === nameSeq) nameSearching.value = false
  }
}

// ── 文件内容搜索 ─────────────────────────────────────────
// 单独一个 AbortController：连着改关键词时把上一轮请求掐掉，
// 否则慢的那次（大仓库遍历）回来晚一步就会把新结果覆盖成旧词的结果。
interface ContentMatchLine {
  line: number
  text: string
}

interface ContentFileHit {
  path: string
  relPath: string
  name: string
  dir: string
  total: number
  matches: ContentMatchLine[]
}

// 单个字符的内容搜索在大仓库里几乎必然扫满时间预算，收益却很低
const CONTENT_SEARCH_MIN_LEN = 2
const contentHits = ref<ContentFileHit[]>([])
const contentTotalMatches = ref(0)
const contentQuery = ref('')
const contentSearching = ref(false)
const contentTruncated = ref(false)
let contentAbort: AbortController | null = null
let contentSeq = 0

function resetContentSearch() {
  contentAbort?.abort()
  contentAbort = null
  // 递增序号让还在飞的请求回来时认领不到结果（finally 也不会把 loading 翻回来）
  contentSeq += 1
  contentHits.value = []
  contentTotalMatches.value = 0
  contentQuery.value = ''
  contentSearching.value = false
  contentTruncated.value = false
}

async function runContentSearch(rawKeyword: string) {
  const keyword = rawKeyword.trim()
  const root = configStore.currentDirectory
  if (!root || keyword.length < CONTENT_SEARCH_MIN_LEN) {
    resetContentSearch()
    return
  }
  // 同一关键词且正在搜（防抖重入），不重复发
  if (keyword === contentQuery.value && contentSearching.value) return

  contentAbort?.abort()
  const seq = ++contentSeq
  const ctrl = new AbortController()
  contentAbort = ctrl
  contentSearching.value = true
  contentQuery.value = keyword
  try {
    const resp = await fetch('/api/search_content', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: root, query: keyword }),
      signal: ctrl.signal,
    })
    const data = await resp.json().catch(() => null)
    if (seq !== contentSeq) return
    if (!data?.success) {
      contentHits.value = []
      contentTotalMatches.value = 0
      contentTruncated.value = false
      return
    }
    contentHits.value = Array.isArray(data.files) ? (data.files as ContentFileHit[]) : []
    contentTotalMatches.value = typeof data.totalMatches === 'number' ? data.totalMatches : 0
    contentTruncated.value = !!data.truncated
  } catch (e: any) {
    // abort 是正常路径（用户还在打字），不提示、也不清空已有结果
    if (e?.name === 'AbortError' || seq !== contentSeq) return
    contentHits.value = []
    contentTotalMatches.value = 0
    contentTruncated.value = false
  } finally {
    if (seq === contentSeq) contentSearching.value = false
  }
}

watch(debouncedSearchQuery, (val) => {
  // 名称先发：它只 readdir，通常几十毫秒就回来，先占位再等内容结果
  void runNameSearch(val)
  void runContentSearch(val)
})

onBeforeUnmount(() => {
  if (searchDebounceTimer) clearTimeout(searchDebounceTimer)
  nameAbort?.abort()
  contentAbort?.abort()
  stopTreePolling()
  stopDiskSyncPolling()
})

// ── 文件树轮询:默认每 60s 静默刷新一次,捕获外部修改 ───────
// 为什么轮询而不是 fs.watch:
//   - 后端 instanceRegistry 的 fs.watch 是给跨进程通信用的,不面向文件树
//   - 前端 fs.watch 在沙箱/网络盘下不可靠,Socket.IO 推送需要后端再搭一套 watcher
//   - 一次 POST /api/browse_directory_tree 只取"根 + 已展开目录",够用且便宜
// 为什么是 60s 而不是 15s:
//   - 它只是"兜底捕获外部改动",不需要准实时;刷新又走原地对账(见 refreshTree),
//     内容没变时一次渲染都不触发,不会打断用户
//   - 想立刻看到改动:点资源管理器标题栏的刷新按钮
// 不想要自动刷新:设置 → 文件空间设置 → 文件树自动刷新(写入 ui.fileTreeAutoRefresh)
const TREE_POLL_MS = 60000
let treePollTimer: ReturnType<typeof setInterval> | null = null

function startTreePolling() {
  stopTreePolling()
  // 关掉自动刷新时不建 timer;设置里拨开关会重新走到这里
  if (!configStore.ui.fileTreeAutoRefresh) return
  treePollTimer = setInterval(() => {
    // 标签页隐藏时跳过(fetch 会被浏览器节流,且用户看不到)
    if (document.hidden) return
    // 没有打开的目录就不发请求
    if (!configStore.currentDirectory) return
    // 正在搜索时不刷,避免覆盖用户输入的关键词
    if (searchQuery.value.trim()) return
    refreshTree()
    // 「最近修改」跟着同一轮刷新：用户等的是"别人推过来的笔记什么时候出现"
    if (!recentFilesCollapsed.value) void loadRecentFiles()
  }, TREE_POLL_MS)
}

function stopTreePolling() {
  if (treePollTimer) {
    clearInterval(treePollTimer)
    treePollTimer = null
  }
}

// currentDirectory 变更时重启 interval(避免旧 timer 引用旧路径)
// 同时重建文件树 + 换到新项目自己的工作区快照。之前这里只重启轮询，
// 树要等下一轮 60s 静默刷新才换到新项目，而且展开态全丢。
// 有未保存改动时不动标签页 —— 那些内容只活在内存里，重建标签就等于直接丢掉。
watch(() => configStore.currentDirectory, async () => {
  // 先关写入（同上：切换期间树/标签都会短暂变空，写回去就是把新项目的快照冲成空表）
  workspaceHydrated = false
  // 上一个项目的内容命中不能带到新项目里
  resetContentSearch()
  startTreePolling()
  await initTree()
  // 上一个项目的"最近修改"必须立刻清掉，否则会挂着别的仓库的文件名
  recentFilesLoadedRoot = ''
  recentFiles.value = []
  await loadRecentFiles(true)
  if (tabs.value.some(t => t.isDirty)) {
    // 有未保存改动就不动标签（内容只在内存里，重建标签等于直接丢），
    // 但要把写入放回去，否则用户在这个项目里后面的操作全都记不下来
    workspaceHydrated = true
    return
  }
  tabs.value = []
  activeTabPath.value = null
  disposeAllModels()
  await restoreWorkspace()
})

// 设置里切「文件树自动刷新」后立即生效,不用重开界面
watch(() => configStore.ui.fileTreeAutoRefresh, () => {
  startTreePolling()
})

// ── 最近修改的文件 ─────────────────────────────────────
// 按**磁盘 mtime**取，不是"打开历史"：同步盘里的笔记可能是别的电脑改的，
// 打开历史完全反映不出这件事。后端负责遍历 + 缓存，前端只管展示与手动刷新。
interface RecentFile {
  path: string
  relPath: string
  name: string
  dir: string
  mtimeMs: number
}

const RECENT_FILES_LIMIT = 20
// 树轮询（60s）会顺带刷新这张榜；低于这个间隔的手动展开不再重复请求
const RECENT_FILES_STALE_MS = 20000
const recentFiles = ref<RecentFile[]>([])
const recentFilesLoading = ref(false)
// 默认收起：左栏那块地方留给文件树。最近修改榜是"偶尔扫一眼"的东西，
// 常开只会一直占着文件树下方的空间；收起期间树轮询也不会再刷这张榜（见 startTreePolling）。
const recentFilesCollapsed = ref(true)
let recentFilesLoadedAt = 0
let recentFilesLoadedRoot = ''
let recentFilesSeq = 0

async function loadRecentFiles(force = false) {
  const root = configStore.currentDirectory
  if (!root) {
    recentFiles.value = []
    recentFilesLoadedRoot = ''
    return
  }
  const fresh = recentFilesLoadedRoot === root && Date.now() - recentFilesLoadedAt < RECENT_FILES_STALE_MS
  if (!force && fresh) return
  const seq = ++recentFilesSeq
  recentFilesLoading.value = true
  try {
    const params = new URLSearchParams({ path: root, limit: String(RECENT_FILES_LIMIT) })
    // 手动刷新必须看盘上最新状态，绕过后端 12s 缓存（刚在同机保存完也走这条）
    if (force) params.set('refresh', '1')
    const resp = await fetch(`/api/recent_files?${params.toString()}`)
    const data = await resp.json().catch(() => null)
    if (seq !== recentFilesSeq) return
    if (!data?.success || !Array.isArray(data.items)) return
    recentFiles.value = data.items as RecentFile[]
    recentFilesLoadedAt = Date.now()
    recentFilesLoadedRoot = root
  } catch {
    // 后台刷新失败：保留旧榜，下一轮再试
  } finally {
    if (seq === recentFilesSeq) recentFilesLoading.value = false
  }
}

function toggleRecentFiles() {
  recentFilesCollapsed.value = !recentFilesCollapsed.value
  // 收起期间不刷新；展开时补一次（过期才真的发请求）
  if (!recentFilesCollapsed.value) void loadRecentFiles()
}

function recentFileTime(file: RecentFile): string {
  return relativeTimeFromIso(new Date(file.mtimeMs).toISOString())
}

function openRecentFile(file: RecentFile) {
  void openFile({ name: file.name, path: file.path, type: 'file', depth: 0 })
}

async function loadDir(dirPath: string, depth = 0): Promise<TreeNode[]> {
  const resp = await fetch(`/api/browse_directory?path=${encodeURIComponent(dirPath)}`)
  const data = await resp.json()
  if (!data.success) return []
  return (data.items as FsItem[]).map(item => ({
    ...item,
    depth,
    expanded: false,
    loading: false,
    children: item.type === 'directory' ? undefined : undefined,
  }))
}

// 首次加载:骨架式重建整棵树(只在这时动 treeLoading,它是会摘掉整棵 DOM 的)
async function initTree() {
  const root = configStore.currentDirectory
  if (!root) return
  treeLoading.value = true
  try {
    treeNodes.value = await loadDir(root, 0)
  } finally {
    treeLoading.value = false
  }
}

// 刷新树时保留已展开的目录
function collectExpandedPaths(nodes: TreeNode[], result = new Set<string>()): Set<string> {
  for (const n of nodes) {
    if (n.type === 'directory' && n.expanded) {
      result.add(n.path)
      if (n.children) collectExpandedPaths(n.children, result)
    }
  }
  return result
}

// 把后端返回的树快照转成前端节点结构。**仅用于对账**,别直接塞进 treeNodes:
// 整棵替换会让 Vue 卸载 v-for 再重建,DOM 全丢 —— 那正是"每隔一会闪一下"的来源。
function toTreeNodes(rawItems: any[], depth = 0): TreeNode[] {
  return (rawItems || []).map((raw) => {
    const node: TreeNode = {
      name: raw.name,
      path: raw.path,
      type: raw.type,
      depth,
      // 后端只为"已展开"的目录返回 children,所以有 children 就等于展开
      expanded: false,
      loading: false,
    }
    if (node.type === 'directory' && Array.isArray(raw.children)) {
      node.children = toTreeNodes(raw.children, depth + 1)
      node.expanded = true
    }
    return node
  })
}

// 一次请求取回"根目录 + 已展开目录"的整棵可见子树。失败返回 null(保留现有树)。
async function fetchTreeSnapshot(expandedPaths: string[]): Promise<TreeNode[] | null> {
  const root = configStore.currentDirectory
  if (!root) return null
  try {
    const resp = await fetch('/api/browse_directory_tree', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: root, expand: expandedPaths }),
    })
    const data = await resp.json().catch(() => null)
    if (!data?.success || !Array.isArray(data.items)) return null
    return toTreeNodes(data.items, 0)
  } catch {
    // 网络抖动/后端重启:静默失败,保留旧树,下一轮再试
    return null
  }
}

// 原地对账:fresh 里同 path 的节点如果旧树里还在,就复用旧对象(保留 Vue 的响应式
// 身份与已渲染的 DOM),只把真正变化的字段写回去;返回"有没有真的变"。
// 递归只走"旧树里已展开"的目录 —— 用户折叠的目录保持折叠,不会被刷新强行展开,
// 也不会因为刷新丢滚动位置或选中态。
function reconcileTree(oldNodes: TreeNode[], freshNodes: TreeNode[]): boolean {
  const oldByPath = new Map(oldNodes.map((n) => [n.path, n]))
  let changed = oldNodes.length !== freshNodes.length
  if (!changed) {
    for (let i = 0; i < freshNodes.length; i++) {
      if (oldNodes[i].path !== freshNodes[i].path) { changed = true; break }
    }
  }
  for (let i = 0; i < freshNodes.length; i++) {
    const fresh = freshNodes[i]
    const old = oldByPath.get(fresh.path)
    // 旧树里没有 = 新出现的节点,直接保留 fresh
    if (!old) continue
    freshNodes[i] = old
    if (old.name !== fresh.name) {
      old.name = fresh.name
      changed = true
    }
    if (old.type !== 'directory' || !old.expanded) continue
    // 后端没给 children(该目录已不在展开列表里)= 保持原样
    if (!Array.isArray(fresh.children)) continue
    if (!Array.isArray(old.children)) {
      old.children = fresh.children
      changed = true
    } else if (reconcileTree(old.children, fresh.children)) {
      // 子层有变化:换成新数组(元素已被复用,老 DOM 仍在)
      old.children = fresh.children
      changed = true
    }
  }
  return changed
}

// 静默刷新:原地对账,内容没变时一次渲染都不触发,更不会摘掉整棵 DOM。
// 轮询走的是默认的"失败静默"(后台行为不该弹错);用户主动点刷新按钮传 notifyOnError。
async function refreshTree(options: { notifyOnError?: boolean } = {}) {
  const root = configStore.currentDirectory
  if (!root) return
  const fresh = await fetchTreeSnapshot([...collectExpandedPaths(treeNodes.value)])
  // 请求失败,或树已被别处重置(切换目录)—— 交给下一次刷新
  if (!fresh) {
    if (options.notifyOnError) ElMessage.error($t('@EDITOR:刷新失败'))
    return
  }
  if (treeNodes.value.length === 0) {
    treeNodes.value = fresh
    return
  }
  const changed = reconcileTree(treeNodes.value, fresh)
  // 只有真的变了才换数组引用,避免 flattenTree 无谓重算与重渲染
  if (changed) treeNodes.value = fresh
}

async function toggleDir(node: TreeNode) {
  if (node.type !== 'directory') return
  if (!node.expanded) {
    if (!node.children) {
      node.loading = true
      try {
        node.children = await loadDir(node.path, node.depth + 1)
      } finally {
        node.loading = false
      }
    }
    node.expanded = true
  } else {
    node.expanded = false
  }
}

// 把树展开成平铺列表供 v-for 渲染
function flattenTree(nodes: TreeNode[]): TreeNode[] {
  const result: TreeNode[] = []
  for (const n of nodes) {
    result.push(n)
    if (n.type === 'directory' && n.expanded && n.children) {
      result.push(...flattenTree(n.children))
    }
  }
  return result
}

// 搜索关键词(小写),用于过滤树
const searchQueryLower = computed(() => debouncedSearchQuery.value.trim().toLowerCase())

// 递归过滤:不区分大小写匹配 name,命中节点保留所有祖先目录并强制展开。
// 输入为空 → 返回原树(保持用户已展开/折叠状态)。
// 搜索态返回的是**浅拷贝**:在 computed 里直接改原节点的 expanded 会让
// 渲染 effect 递归触发自己(Vue 报 "Maximum recursive updates exceeded")。
// 未加载的目录(原 children 为 undefined)保持 undefined,点击时由 openFile
// 回到原节点上懒加载。
function filterTree(nodes: TreeNode[], keyword: string): TreeNode[] {
  if (!keyword) return nodes
  const result: TreeNode[] = []
  for (const n of nodes) {
    const nameMatch = n.name.toLowerCase().includes(keyword)
    if (n.type === 'directory') {
      // 目录:自己命中 或 子树有命中 → 保留并强制展开
      const children = n.children ? filterTree(n.children, keyword) : []
      if (!nameMatch && children.length === 0) continue
      result.push({
        ...n,
        expanded: true,
        children: n.children !== undefined ? children : undefined,
      })
    } else {
      // 文件:仅自身命中
      if (nameMatch) result.push(n)
    }
  }
  return result
}

// 按路径回原树里找节点（搜索结果的目录是拷贝，懒加载/重命名要落到原节点上）
function findNodeByPath(nodes: TreeNode[], targetPath: string): TreeNode | null {
  for (const n of nodes) {
    if (n.path === targetPath) return n
    if (n.children) {
      const hit = findNodeByPath(n.children, targetPath)
      if (hit) return hit
    }
  }
  return null
}

// 当前用于渲染的树(搜索时为过滤后,否则为原树)
const visibleTree = computed(() => filterTree(treeNodes.value, searchQueryLower.value))

// 是否处于无匹配状态(搜索框非空且过滤结果为空)
const noSearchResults = computed(() =>
  searchQueryLower.value.length > 0 && visibleTree.value.length === 0
)

// 名称、内容都没有命中才算"未找到匹配文件"。
// 两个后端搜索都还在跑时先不摆空态 —— 否则会先闪一行"未找到"，再冒出结果。
const noAnySearchResults = computed(() =>
  noSearchResults.value
  && contentHits.value.length === 0
  && !contentSearching.value
  && extraDirHits.value.length === 0
  && extraFileHits.value.length === 0
  && !nameSearching.value
)

// 上方树里已经渲染出来的节点不再在全库结果里重复列一遍（含被保留的祖先目录）。
const treeHitPaths = computed(() => {
  const paths = new Set<string>()
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      paths.add(n.path)
      if (n.children) walk(n.children)
    }
  }
  walk(visibleTree.value)
  return paths
})

const extraDirHits = computed(() => nameDirs.value.filter((h) => !treeHitPaths.value.has(h.path)))
const extraFileHits = computed(() => nameFiles.value.filter((h) => !treeHitPaths.value.has(h.path)))


// 将文本按当前防抖关键词拆成段,用于在渲染时高亮命中部分(节点名 / 内容片段共用)。
// 空关键词 → 单段无高亮;大小写不敏感匹配。
function highlightText(text: string): Array<{ text: string; hit: boolean }> {
  const kw = debouncedSearchQuery.value.trim()
  if (!kw) return [{ text, hit: false }]
  const lowerText = text.toLowerCase()
  const lowerKw = kw.toLowerCase()
  const parts: Array<{ text: string; hit: boolean }> = []
  let cursor = 0
  let idx = lowerText.indexOf(lowerKw, cursor)
  while (idx !== -1) {
    if (idx > cursor) parts.push({ text: text.slice(cursor, idx), hit: false })
    parts.push({ text: text.slice(idx, idx + lowerKw.length), hit: true })
    cursor = idx + lowerKw.length
    idx = lowerText.indexOf(lowerKw, cursor)
  }
  if (cursor < text.length) parts.push({ text: text.slice(cursor), hit: false })
  return parts
}

// 点内容命中：打开文件并把光标落到命中的那一行。
// 打开是异步的(要读盘)，model 在 activeTabPath 的 watcher 里才挂上去，
// 所以必须等一帧再 reveal，否则拿到的是上一个文件的 model。
async function openContentHit(hit: ContentFileHit, line?: number) {
  const node: TreeNode = { name: hit.name, path: hit.path, type: 'file', depth: 0 }
  await openFile(node)
  if (!line || line < 1) return
  await nextTick()
  const editor = editorInstance.value
  // 图片 / Office 标签没有 Monaco model，别去动 editor 的当前位置
  if (!editor || !editor.getModel() || activeTab()?.path !== hit.path) return
  editor.revealLineInCenter(line, monaco.editor.ScrollType.Smooth)
  editor.setPosition({ lineNumber: line, column: 1 })
  editor.focus()
}

// 点全库文件命中：直接开标签（和内容命中的文件行同一套打开方式）
function openNameFileHit(hit: NameHit) {
  void openFile({ name: hit.name, path: hit.path, type: 'file', depth: 0 })
}

// 点全库文件夹命中：先退出搜索态，再按路径逐层 loadDir + 展开，最后滚到那一行。
// 为什么必须退搜索：搜索态渲染的是过滤后的**拷贝树**，没命中的祖先节点不参与
// 渲染，在那棵树上展开就等于展开给空气看。
async function revealDirHit(hit: NameHit) {
  clearSearch()
  const segments = hit.relPath.split('/').filter(Boolean)
  let level: TreeNode[] = treeNodes.value
  let target: TreeNode | null = null
  for (const seg of segments) {
    const node = level.find((n) => n.type === 'directory' && n.name === seg)
    if (!node) break
    if (!node.children) {
      node.loading = true
      try {
        node.children = await loadDir(node.path, node.depth + 1)
      } finally {
        node.loading = false
      }
    }
    node.expanded = true
    target = node
    level = node.children
  }
  if (!target) return
  const targetPath = target.path
  await nextTick()
  const rows = document.querySelectorAll<HTMLElement>('.sidebar-tree .tree-node')
  for (const row of rows) {
    if (row.dataset.path === targetPath) {
      row.scrollIntoView({ block: 'center' })
      break
    }
  }
}

// 搜索输入框 ref + 快捷键聚焦 / Esc 清空
const searchInputRef = ref<HTMLInputElement | null>(null)
function focusSearchInput() {
  const el = searchInputRef.value
  if (!el) return
  el.focus()
  el.select()
}
function onSearchEscape() {
  if (searchQuery.value) {
    // 有内容:清空并保留焦点
    clearSearch()
    searchInputRef.value?.focus()
  } else {
    // 已经是空:失焦并把键盘焦点交还给 Monaco 编辑器,
    // 避免用户 Esc 后继续打字却输入到 body(导致空格等键“看似失效”)
    searchInputRef.value?.blur()
    editorInstance.value?.focus()
  }
}

// ── 已打开的标签页 ─────────────────────────────────────
interface Tab {
  path: string
  name: string
  content: string
  originalContent: string
  isDirty: boolean
  language: string
  // 手上这份正文对应盘上哪个版本（GET /api/editor/file 给的 mtimeMs）。
  // 聚焦 / 切标签时拿它跟盘上比一次，不等就说明文件被外部改过。
  // null = 不参与对账（图片 / Office 标签，正文在预览面板里，没有可比的文本）。
  diskMtimeMs: number | null
}

const tabs = ref<Tab[]>([])
const activeTabPath = ref<string | null>(null)

const selectedNode = ref<TreeNode | null>(null)

async function openFile(node: TreeNode) {
  selectedNode.value = node
  if (node.type !== 'file') {
    // 搜索态下树里是拷贝节点，展开/懒加载必须落到原节点上
    toggleDir(findNodeByPath(treeNodes.value, node.path) ?? node)
    return
  }
  // 已打开则激活
  const existing = tabs.value.find(t => t.path === node.path)
  console.log('[debug-open-in-editor] EditorView openFile existing tab check:', { path: node.path, found: !!existing, tabsCount: tabs.value.length })
  if (existing) {
    activeTabPath.value = node.path
    // 若 path 未变（已激活 tab 被再次点击），watch 不会触发，需显式还焦点
    nextTick(() => focusEditor())
    return
  }
  // 音视频：不读文本（会撞上 2MB 上限），直接建 media tab，播放器在编辑区里铺满
  const ext = node.name.split('.').pop() || ''
  if (MEDIA_EXTS.has(ext.toLowerCase())) {
    const tab: Tab = {
      path: node.path,
      name: node.name,
      content: '',
      originalContent: '',
      isDirty: false,
      language: 'media',
      diskMtimeMs: null,
    }
    tabs.value.push(tab)
    activeTabPath.value = node.path
    return
  }
  // 图片/Office：跳过 Monaco，直接建一个只读 tab，content 留空字符串（不渲染 Monaco）
  // 由 preview 自动打开，ImagePreview 通过 /api/editor/raw 读取二进制
  if (IMAGE_EXTS.has(ext.toLowerCase())) {
    const tab: Tab = {
      path: node.path,
      name: node.name,
      content: '',
      originalContent: '',
      isDirty: false,
      language: 'plaintext',
      diskMtimeMs: null,
    }
    tabs.value.push(tab)
    activeTabPath.value = node.path
    // 图片自动打开预览
    showPreview.value = true
    return
  }
  if (isOfficeFile(node.name)) {
    const tab: Tab = {
      path: node.path,
      name: node.name,
      content: '',
      originalContent: '',
      isDirty: false,
      language: 'office',
      diskMtimeMs: null,
    }
    tabs.value.push(tab)
    activeTabPath.value = node.path
    showMindmap.value = false
    showPreview.value = true
    return
  }
  try {
    const resp = await fetch(`/api/editor/file?path=${encodeURIComponent(node.path)}`)
    const data = await resp.json()
    console.log('[debug-open-in-editor] EditorView fetch /api/editor/file response:', { path: node.path, status: resp.status, data })
    if (!data.success) {
      ElMessage.error(`${$t('@EDITOR:打开文件失败: ')}${data.error}`)
      return
    }
    const lang = getLanguageByExt(ext)
    // 缓存里可能还留着这个路径的旧 model（关标签时不 dispose —— 编辑器可能仍攥着它）。
    // 这次正文是从盘上刚读的，直接写进旧 model，而不是新建一个：
    //   - 复用旧 model（getOrCreateModel 拿到的那份）显示的就是过期文本，
    //     正是"关掉标签 → 外部改了文件 → 再打开还是旧内容"的根因；
    //   - 若改成「先 setModel(null) 再 dispose 旧 model」，等于把 Monaco 的视图状态
    //     整个拆掉重建，会牵动它内部一堆 delayer（实测会冒 unhandled rejection）。
    const cached = modelCache.get(node.path)
    if (cached && !cached.isDisposed()) cached.setValue(data.content)
    const tab: Tab = {
      path: node.path,
      name: node.name,
      content: data.content,
      originalContent: data.content,
      isDirty: false,
      language: lang,
      diskMtimeMs: typeof data.mtimeMs === 'number' ? data.mtimeMs : null,
    }
    console.log('[debug-open-in-editor] EditorView pushing tab:', { path: tab.path, name: tab.name, contentLen: tab.content.length, lang: tab.language })
    tabs.value.push(tab)
    activeTabPath.value = node.path
    // Markdown / HTML 默认直接全屏预览
    if (isAutoFullscreenPreviewFile(node.name)) {
      showMindmap.value = false
      showPreview.value = true
      previewFullscreen.value = true
    }
    console.log('[debug-open-in-editor] EditorView tabs after push:', tabs.value.length, 'activeTabPath=', activeTabPath.value)
  } catch (e: any) {
    console.log('[debug-open-in-editor] EditorView fetch threw:', e)
    ElMessage.error(`${$t('@EDITOR:打开文件失败: ')}${e.message}`)
  }
}

// 监听父组件传入的"待打开文件路径"(由文件差异页"在编辑器中打开"按钮触发)。
// 收到后构造一个最小 TreeNode(node.name 来自路径 basename)并调 openFile。
// 父组件会用 setTimeout 自动把 prop 清空,所以这里不 emit 回调(避免 EditorView 依赖 defineEmits)。
// 加 immediate:true:EditorView 是 v-if 懒加载,首次挂载时父组件已经把 prop 设上了,
// 不加 immediate 就只在 prop 变化时触发,首次不会开。
watch(() => props.pendingFilePath, async (filePath) => {
  console.log('[debug-open-in-editor] EditorView watcher fired, filePath=', filePath)
  if (!filePath) return
  // 等一帧,确保 EditorView 自身初始化完(tabs.value / monaco 容器都就绪)
  await nextTick()
  const name = filePath.split(/[\\/]/).pop() || filePath
  console.log('[debug-open-in-editor] EditorView calling openFile, name=', name, 'path=', filePath)
  await openFile({ name, path: filePath, type: 'file', depth: 0 } as TreeNode)
  console.log('[debug-open-in-editor] EditorView openFile returned')
}, { immediate: true })

function closeTab(path: string, e?: MouseEvent) {
  e?.stopPropagation()
  const idx = tabs.value.findIndex(t => t.path === path)
  if (idx === -1) return
  const tab = tabs.value[idx]
  if (tab.isDirty) {
    if (!confirm($t('@EDITOR:文件未保存，确认关闭？'))) return
  }
  tabs.value.splice(idx, 1)
  if (activeTabPath.value === path) {
    activeTabPath.value = tabs.value[Math.min(idx, tabs.value.length - 1)]?.path ?? null
  }
}

const activeTab = () => tabs.value.find(t => t.path === activeTabPath.value) ?? null

// ── 工作区快照：按项目记住"树展开了哪些目录 + 开了哪些文件" ────────────
// 存到 ~/.zen-gitsync/config.json 的 ui.editorWorkspaceByProject[cwd]（见 configStore），
// 刷新 / 重启 / 切回项目时恢复。只记路径不记内容 —— 恢复时按盘上最新内容重开：
// 未保存的改动不跨会话保留，因为那份内容只活在 Monaco model 里，落盘就等于替用户做了保存决定。
// 只在"标签/展开态真的变了"时写（computed 依赖变化才触发），不需要手动埋点。
const workspaceSnapshot = computed(() => ({
  expandedDirs: [...collectExpandedPaths(treeNodes.value)],
  tabs: tabs.value.map(t => t.path),
  activeTab: activeTabPath.value,
}))

// 恢复期间挂起写入：逐个重开标签会触发多次变更，这时写回去只会把快照改成"开了一半"的中间态。
// ★ 更要紧的是**首轮恢复读完之前一律不许写** —— 启动时 initTree 一换 treeNodes，
// computed 就产出一个新对象触发 watcher，此刻 tabs/展开态都还是空的，
// 一写就把上次存的快照冲成空表，随后的 restoreWorkspace 读到的就是这份空表（恢复静默失效）。
// 所以 workspaceHydrated 从 false 起步，restoreWorkspace 读完才置 true。
let workspaceRestoring = false
let workspaceHydrated = false

function persistWorkspace() {
  if (!workspaceHydrated || workspaceRestoring || !configStore.isUiLoaded) return
  configStore.saveEditorWorkspace(workspaceSnapshot.value)
}

watch(workspaceSnapshot, () => persistWorkspace())

// 静默重开一个标签：文件已被删/改名时直接跳过，不弹错误提示（这是恢复，不是用户点的操作）
async function restoreTab(path: string) {
  if (tabs.value.some(t => t.path === path)) return
  const name = path.split(/[\\/]/).pop() || path
  const ext = (name.split('.').pop() || '').toLowerCase()
  // 音视频/图片/Office 与 openFile 口径一致：不读文本内容，建只读 tab
  if (MEDIA_EXTS.has(ext)) {
    tabs.value.push({ path, name, content: '', originalContent: '', isDirty: false, language: 'media', diskMtimeMs: null })
    return
  }
  if (IMAGE_EXTS.has(ext)) {
    tabs.value.push({ path, name, content: '', originalContent: '', isDirty: false, language: 'plaintext', diskMtimeMs: null })
    return
  }
  if (isOfficeFile(name)) {
    tabs.value.push({ path, name, content: '', originalContent: '', isDirty: false, language: 'office', diskMtimeMs: null })
    return
  }
  try {
    const resp = await fetch(`/api/editor/file?path=${encodeURIComponent(path)}`)
    const data = await resp.json()
    if (!data.success) return
    // 丢掉缓存里的旧 model：这次内容是从盘上刚读的，复用旧 model 会显示过期的文本
    // （"关掉标签 → 外部改了文件 → 再打开"就会看到旧内容，一保存反而覆盖新内容）。
    // 还挂在编辑器上的那个不碰 —— 正在显示它，Monaco 也不允许随手 dispose 在用的 model。
    const stale = modelCache.get(path)
    if (stale && !stale.isDisposed() && editorInstance.value?.getModel() !== stale) {
      stale.dispose()
      modelCache.delete(path)
    }
    tabs.value.push({
      path,
      name,
      content: data.content,
      originalContent: data.content,
      isDirty: false,
      language: getLanguageByExt(ext),
      diskMtimeMs: typeof data.mtimeMs === 'number' ? data.mtimeMs : null,
    })
  } catch {
    // 网络抖动/后端重启：少恢复一个标签不影响使用，下次变更会把这个路径从快照里剔掉
  }
}

// 恢复当前项目上次的工作区。顺序有讲究：先树后标签 ——
// 树走 /api/browse_directory_tree 一次请求取回"根 + 已展开目录"，比逐目录请求省几十个往返。
async function restoreWorkspace() {
  try {
    // ui 配置没加载完时 getEditorWorkspace() 只能读到空表（会静默"没恢复"）。
    // 启动后立刻进文件空间、或后端慢一点都会撞上，所以先等它加载完再继续。
    // 这里不用 watch 等：本函数已经不在组件 setup 的同步执行段里，
    // 那儿建出来的 watcher 不归组件管，卸载时不会回收。
    for (let i = 0; i < 100 && !configStore.isUiLoaded; i++) {
      await new Promise(r => setTimeout(r, 50))
    }
    if (!configStore.isUiLoaded) return
    // 左栏宽度也等这个时点才应用：ui 加载完之前 configStore.ui.editorSidebarWidth
    // 还是默认值，早读等于把用户存的宽度又按回 220。
    // 放在 snap 判空之前 —— 这个项目没存过工作区快照，但宽度是全局的，照样要恢复。
    sidebarWidth.value = configStore.ui.editorSidebarWidth
    const snap = configStore.getEditorWorkspace()
    if (!snap) return
    workspaceRestoring = true
    try {
      if (snap.expandedDirs.length > 0) {
        const fresh = await fetchTreeSnapshot(snap.expandedDirs)
        // 失败(网络/后端刚起)时保留 initTree 出来的骨架树，不阻塞后面恢复标签
        if (fresh) treeNodes.value = fresh
      }
      for (const path of snap.tabs) {
        await restoreTab(path)
      }
      // 若用户是从别处点"在编辑器中打开 X"进来的，以 X 为准（pendingFilePath 的 watcher 已经开过它了）
      if (!props.pendingFilePath && snap.activeTab && tabs.value.some(t => t.path === snap.activeTab)) {
        activeTabPath.value = snap.activeTab
        const tab = activeTab()
        const ext = (tab?.name.split('.').pop() || '').toLowerCase()
        if (tab && (IMAGE_EXTS.has(ext) || isOfficeFile(tab.name))) showPreview.value = true
        if (tab && isAutoFullscreenPreviewFile(tab.name)) {
          showMindmap.value = false
          showPreview.value = true
          previewFullscreen.value = true
        }
      }
    } finally {
      workspaceRestoring = false
    }
  } finally {
    // 无论恢复成功与否，读这一轮到此为止：放开写入，并落一次盘把
    // "盘上已经不存在、没能恢复"的路径从快照里剔掉，避免下次再白试一遍。
    // 没读到快照（新项目）时这一笔会把空状态存下来 —— 那正是"这个项目没开任何东西"的实情。
    workspaceHydrated = true
    persistWorkspace()
  }
}

// ── Monaco 编辑器 ───────────────────────────────────────
const editorContainerRef = ref<HTMLElement | null>(null)
const editorInstance = shallowRef<monaco.editor.IStandaloneCodeEditor | null>(null)
// model 缓存：文件路径 → ITextModel
const modelCache = new Map<string, monaco.editor.ITextModel>()

function getOrCreateModel(tab: Tab): monaco.editor.ITextModel {
  let model = modelCache.get(tab.path)
  if (!model || model.isDisposed()) {
    model = monaco.editor.createModel(tab.content, tab.language, monaco.Uri.file(tab.path))
    modelCache.set(tab.path, model)
  }
  return model
}

// 释放全部 model（切项目清空标签时用）。缓存的 model 不会自己消失，
// 下一轮恢复同一个文件时若被复用，显示的就是切项目前的旧内容。
function disposeAllModels() {
  editorInstance.value?.setModel(null)
  for (const model of modelCache.values()) {
    if (!model.isDisposed()) model.dispose()
  }
  modelCache.clear()
}

// 按下点是否落在预览面板里（决定 blur 时要不要把焦点还给 Monaco，见 onDidBlurEditorText）
let pointerDownInPreview = false
function onEditorMouseDownCapture(e: MouseEvent) {
  const target = e.target as HTMLElement | null
  pointerDownInPreview = !!(target && target.closest && target.closest('.preview-panel'))
}

function mountEditor() {
  if (!editorContainerRef.value) return
  containerRef.value?.addEventListener('mousedown', onEditorMouseDownCapture, true)
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
  editorInstance.value = monaco.editor.create(editorContainerRef.value, {
    theme: isDark ? 'vs-dark' : 'vs',
    fontSize: 13,
    lineHeight: 20,
    fontFamily: "'JetBrains Mono', 'Fira Code', 'Cascadia Code', Consolas, monospace",
    minimap: { enabled: true },
    scrollBeyondLastLine: false,
    renderWhitespace: 'selection',
    automaticLayout: true,
    tabSize: 2,
    wordWrap: 'off',
    smoothScrolling: true,
    cursorBlinking: 'smooth',
    padding: { top: 8, bottom: 8 },
    // Monaco 0.52+ 在 Chrome/Edge 121+ 上默认启用 EditContext API，
    // 该模式下 Space 键输入存在已知 bug（键事件被静默丢弃）。
    // 显式禁用，回退到经典 textarea 模式，彻底解决空格键无法输入的问题。
    editContext: false,
  })

  // 监听内容变化，标记 dirty
  editorInstance.value.onDidChangeModelContent(() => {
    const tab = activeTab()
    if (!tab) return
    const newVal = editorInstance.value!.getValue()
    tab.content = newVal
    tab.isDirty = newVal !== tab.originalContent
  })

  // 失去焦点时：
  // ① 如果开启自动保存则保存
  // ② 如果编辑器视图仍可见，且焦点去往的是非输入控件（按钮、div、body 等），
  //    则在下一帧把焦点归还给 Monaco，彻底消除"点击侧边栏按钮后空格键失效"的问题。
  //    焦点去往真实输入框（搜索框 / 内联新建 / 重命名输入框 / Monaco 自身 EC 节点）时不抢焦点。
  // ③ 例外：按下点在预览面板里（用户正要拖选预览文字）时不归还焦点 —— Monaco 的
  //    隐藏 textarea 一拿到焦点，文档选区就被收进 textarea，鼠标拖选预览等于白拖。
  editorInstance.value.onDidBlurEditorText(() => {
    if (configStore.ui.editorAutoSave) {
      const tab = activeTab()
      if (tab?.isDirty) saveCurrentFile(false)
    }
    requestAnimationFrame(() => {
      // 编辑器视图已被 v-show 隐藏，不抢焦点
      if (!containerRef.value || containerRef.value.offsetParent === null) return
      const pressedInPreview = pointerDownInPreview
      pointerDownInPreview = false
      if (pressedInPreview) return
      const ae = document.activeElement as HTMLElement | null
      const isInputLike = ae && (
        ae.tagName === 'INPUT'
        || ae.tagName === 'TEXTAREA'
        || ae.isContentEditable
        || ae.classList?.contains('native-edit-context')
        || ae.classList?.contains('monaco-editor')
      )
      if (!isInputLike) focusEditor()
    })
  })
}

// 切换 tab 时换 model
watch(activeTabPath, (path) => {
  if (!editorInstance.value || !path) return
  const tab = tabs.value.find(t => t.path === path)
  if (!tab) return
  const model = getOrCreateModel(tab)
  editorInstance.value.setModel(model)
  // 切换 tab 后把键盘焦点交给 Monaco。
  // 否则焦点会停留在被点击的 tab 按钮或文件树节点上：
  //   - 焦点在 button 上时，空格键会被浏览器当作按钮点击（无法输入）；
  //   - 焦点在 body 上时，空格键会触发页面滚动（无法输入）。
  // 这是用户反馈"编辑器不能输入空格"的根因。
  nextTick(() => focusEditor())
  // 切过来的这个标签可能在后台被改过，顺手对一次账（详见 syncActiveTabWithDisk）
  void syncActiveTabWithDisk(path)
})

// 把键盘焦点交还给 Monaco。
// 同时处理两种渲染模式：
//   1. 经典 textarea 模式（.monaco-editor textarea.inputarea）
//   2. EditContext API 模式（Chrome 121+/Edge，焦点元素是 .native-edit-context DIV）
// 这两种情况下，editor.focus() 都能正确把输入事件路由到 Monaco。
function focusEditor() {
  if (!editorInstance.value) return
  editorInstance.value.focus()
  // EditContext 模式下 editor.focus() 不一定能把 DOM 焦点转移到 .native-edit-context 上，
  // 显式补一次 DOM focus 兜底（EditContext 节点本身就是可聚焦的）。
  const ec = document.querySelector('.monaco-editor .native-edit-context') as HTMLElement | null
  if (ec && document.activeElement !== ec) {
    // 不能在每个 tick 都抢焦点，只在 Monaco 已 focus 但 activeElement 漂移时纠正一次。
    requestAnimationFrame(() => ec.focus?.())
  }
}

// ── 与磁盘对账：外部改动自动进到当前标签 ────────────────────────
// 背景：编辑器只在"打开一个此前没打开过的文件"时读一次盘。AI 面板写文件、别的编辑器、
// 命令行工具改完之后，已打开的标签会一直显示旧正文，一保存还把外部改动覆盖回去。
// 这里补一条"用户看得见就对一次账"的路径，触发点是三个：
//   ① 窗口重新聚焦（切出去用别的工具改完再切回来）
//   ② 切到某个标签（后台被改过的文件切过来就是新的）
//   ③ 切回文件空间视图（在别的视图 / AI 面板里改完再切回来）
// 不给每个标签挂常驻轮询：对账只在用户正看着这个文件时才有意义，
// 而且一次只 stat 一个文件，比文件树那套 60s 整树轮询便宜得多。
//
// 对账结果：盘上变了且标签没有未保存改动 → 静默换成新正文（保住光标位置与撤销栈）；
//           有未保存改动 → 绝不自动覆盖，弹一次让用户选"重新加载 / 保留我的"。
let diskSyncSeq = 0
// path → 已经提示过的盘上 mtime。同一版只烦用户一次；盘上再变（新 mtime）会重新提示。
const diskConflictPromptedAt = new Map<string, number>()

async function fetchFileMeta(path: string): Promise<{ mtimeMs: number } | null> {
  try {
    const resp = await fetch(`/api/editor/file?path=${encodeURIComponent(path)}&meta=1`)
    const data = await resp.json()
    if (!data?.success || typeof data.mtimeMs !== 'number') return null
    return { mtimeMs: data.mtimeMs }
  } catch {
    // 网络抖动 / 后端重启：当作"这轮没对上"，下次触发再试
    return null
  }
}

async function fetchFileContent(path: string): Promise<{ content: string; mtimeMs: number | null } | null> {
  try {
    const resp = await fetch(`/api/editor/file?path=${encodeURIComponent(path)}`)
    const data = await resp.json()
    if (!data?.success) return null
    return { content: data.content, mtimeMs: typeof data.mtimeMs === 'number' ? data.mtimeMs : null }
  } catch {
    return null
  }
}

// 把盘上的新正文写进标签。有 model 时走 pushEditOperations 而不是 setValue ——
// setValue 会清空撤销栈，用户接着按 Ctrl+Z 就回不去了；顺带保住光标 / 滚动位置。
function applyDiskContent(tab: Tab, content: string, mtimeMs: number | null) {
  tab.content = content
  // 先落 originalContent 再动 model：model 变更会同步回调 onDidChangeModelContent，
  // 那里按 originalContent 重算 isDirty，顺序反了会闪一下"未保存"
  tab.originalContent = content
  tab.isDirty = false
  tab.diskMtimeMs = mtimeMs
  const model = modelCache.get(tab.path)
  if (!model || model.isDisposed()) return
  const editor = editorInstance.value
  if (!editor || editor.getModel() !== model) {
    // 没挂在编辑器上（后台标签）：换掉正文即可，光标无从谈起
    model.setValue(content)
    return
  }
  const viewState = editor.saveViewState()
  model.pushEditOperations([], [{ range: model.getFullModelRange(), text: content }], () => null)
  editor.restoreViewState(viewState)
}

// 对当前标签做一次"盘上还是不是这份"的检查。传进来的 path 一律是当时激活的标签 ——
// 只对账用户正看着的这个文件；切到别的标签时各自会触发一次。
async function syncActiveTabWithDisk(path: string | null) {
  if (!path) return
  const tab = tabs.value.find(t => t.path === path)
  // diskMtimeMs 为 null = 不参与对账（图片 / Office 标签，正文在预览面板里）
  if (!tab || tab.diskMtimeMs === null) return
  const seq = ++diskSyncSeq
  const meta = await fetchFileMeta(path)
  // 期间用户切走了 / 又点了别的标签 → 这轮作废，别拿过期结果去改标签
  if (seq !== diskSyncSeq) return
  if (tabs.value.find(t => t.path === path) !== tab) return
  if (!meta || meta.mtimeMs === tab.diskMtimeMs) return

  // 有未保存改动：不自动覆盖，让用户决定（同一版只弹一次）
  if (tab.isDirty) {
    if (diskConflictPromptedAt.get(path) === meta.mtimeMs) return
    diskConflictPromptedAt.set(path, meta.mtimeMs)
    try {
      await ElMessageBox.confirm(
        $t('@EDITOR:这个文件在磁盘上已被改动，你这边也有未保存的编辑。重新加载会丢弃你的改动。'),
        $t('@EDITOR:文件已被外部改动'),
        {
          confirmButtonText: $t('@EDITOR:重新加载'),
          cancelButtonText: $t('@EDITOR:保留我的'),
          type: 'warning',
        },
      )
    } catch {
      // 选了"保留我的"：基线不动，用户接着保存就是他说了算
      return
    }
    // 用户在弹窗上停留期间可能又敲了几个字 → 重新确认一次
    if (tab.isDirty) return
  }

  const fresh = await fetchFileContent(path)
  if (!fresh || tabs.value.find(t => t.path === path) !== tab) return
  applyDiskContent(tab, fresh.content, fresh.mtimeMs)
}

// 窗口重新聚焦 / 页面由后台转前台 → 对当前标签对一次账
function handleWindowFocus() {
  // visibilitychange 在"转后台"那一下也会触发，那种时候没什么可对的
  if (document.hidden) return
  void syncActiveTabWithDisk(activeTabPath.value)
}

// 上面三个触发点都是"用户做了什么"（切窗口 / 切标签 / 切回本视图）。
// 盖不住"同一个窗口里 AI 面板把文件改了、用户全程没切焦点"—— 那正是最常撞上的场景。
// 补一个 30s 兜底：最坏半分钟内也能看到外部改动，代价是每分钟两次 stat。
// 独立于「文件树自动刷新」那个开关 —— 名字对不上，关掉树刷新不该顺手废掉跟盘同步。
const DISK_SYNC_POLL_MS = 30000
let diskSyncTimer: ReturnType<typeof setInterval> | null = null

function startDiskSyncPolling() {
  stopDiskSyncPolling()
  diskSyncTimer = setInterval(() => {
    // 标签页隐藏时不发请求（浏览器会节流，而且用户看不到）
    if (document.hidden) return
    void syncActiveTabWithDisk(activeTabPath.value)
  }, DISK_SYNC_POLL_MS)
}

function stopDiskSyncPolling() {
  if (diskSyncTimer) {
    clearInterval(diskSyncTimer)
    diskSyncTimer = null
  }
}

// 同步"未保存文件数"到 editorTabs store（供活动栏显示徽标）。
// 只统计真实文件 tab：图片 tab 的 content 始终为空字符串、isDirty 恒为 false，
// 这里统一用 isDirty 过滤即可，无需区分类型。
watch(
  () => tabs.value.filter(t => t.isDirty).length,
  (n) => { editorTabsStore.setDirtyCount(n) },
  { immediate: true },
)
// 同步"当前激活文件"到 editorTabs store：右下角 g ai dock 在编辑器视图激活时，
// 靠它给对话附带当前文件上下文（openFilePath 请求级注入，与旧 EditorAgentPanel 同口径）。
// 关闭全部 tab 时同步清空，避免 dock 还带着上一个文件的上下文。
watch(
  activeTabPath,
  (p) => {
    const tab = tabs.value.find(t => t.path === p) ?? null
    editorTabsStore.setActiveFile(tab?.path ?? '', tab?.name ?? '')
  },
  { immediate: true },
)
// 组件卸载时清零，避免空 tab 列表后徽标仍显示历史数字
onBeforeUnmount(() => editorTabsStore.setDirtyCount(0))

// 跟随系统主题 — useThemeObserver 集中管理,与 App.vue / SourceMapView / MonacoEditor 共用
useThemeObserver(() => {
  const isDark = document.documentElement.getAttribute('data-theme') === 'dark'
  monaco.editor.setTheme(isDark ? 'vs-dark' : 'vs')
})

// 监听编辑器视图的可见性变化：
// 用户点击活动栏切换视图时，父容器 (.editor-pane) 的 v-show 会切换 display。
// 切回编辑器视图后，焦点往往停留在被点击的活动栏按钮上（button 默认可聚焦），
// 此时 Monaco 收不到键盘输入，空格键反而会触发按钮点击 —— 表现为"不能输入空格"。
// 用 MutationObserver 监听 display，视图变可见且有打开的文件时把焦点交还给 Monaco。
let viewVisibilityObserver: MutationObserver | null = null
function setupViewVisibilityObserver() {
  if (viewVisibilityObserver || !containerRef.value) return
  // 观察自身及祖先链上最近的 display 控制节点（.editor-pane / .view-pane）
  const targets: Element[] = [containerRef.value]
  let p: Element | null = containerRef.value.parentElement
  while (p) {
    if (p.classList.contains('view-pane') || p.classList.contains('editor-pane')) {
      targets.push(p)
      break
    }
    p = p.parentElement
  }
  viewVisibilityObserver = new MutationObserver(() => {
    const visible = containerRef.value && containerRef.value.offsetParent !== null
    if (visible && activeTabPath.value && editorInstance.value) {
      // 切回文件空间时也对一次账：在别的视图 / AI 面板里改完再切回来的场景（详见
      // syncActiveTabWithDisk）。这里会在每次 display 变化时触发，但一次只 stat 一个
      // 文件、mtime 没变就直接 return，代价可以忽略。
      void syncActiveTabWithDisk(activeTabPath.value)
      // 延迟一帧，确保 display 切换已应用
      requestAnimationFrame(() => {
        // 仅当当前焦点不在输入框（搜索框/重命名/内联新建）时才抢焦点，
        // 避免打断用户在这些输入框里的操作
        const ae = document.activeElement as HTMLElement | null
        const isInputLike = ae && (
          ae.tagName === 'INPUT'
          || ae.tagName === 'TEXTAREA'
          || ae.isContentEditable
          // Chrome 121+/Edge 在 Monaco 上启用 EditContext API 后，
          // 焦点元素是 <div class="native-edit-context">（不是 contenteditable）。
          // 此时焦点已经在 Monaco 内，不要再抢。
          || ae.classList?.contains('native-edit-context')
          || ae.classList?.contains('monaco-editor')
        )
        if (!isInputLike) focusEditor()
      })
    }
  })
  const observer = viewVisibilityObserver
  targets.forEach(t =>
    observer.observe(t, { attributes: true, attributeFilter: ['style', 'class', 'hidden'] }),
  )
}

onMounted(async () => {
  mountEditor()
  await initTree()
  // 「最近修改」与树并行即可，但等 initTree 能让首屏顺序稳定（树先出、榜后到）
  void loadRecentFiles(true)
  // 恢复上次的工作区（树展开态 + 打开的标签）。必须在 initTree 之后：
  // initTree 把 treeNodes 覆盖成"只有根、全折叠"，先恢复会被它冲掉。
  await restoreWorkspace()
  // useThemeObserver 已自动注册观察者,无需在此再 observe
  setupViewVisibilityObserver()
  // 启动文件树 60s 轮询,捕获外部修改(详见 startTreePolling 注释)
  startTreePolling()
  // 窗口重新聚焦 / 页面由后台转前台时对当前标签对一次账(详见 syncActiveTabWithDisk)。
  // visibilitychange 与 focus 都要挂:同一窗口内切标签页不触发 focus,只触发前者。
  window.addEventListener('focus', handleWindowFocus)
  document.addEventListener('visibilitychange', handleWindowFocus)
  // 同窗口里的外部改动（AI 面板写文件）没人切焦点，靠这个 30s 兜底
  startDiskSyncPolling()
  // 首次 mount 时若已有打开的文件，主动把焦点交给 Monaco，避免初次进入编辑器视图时空格键失效。
  if (activeTabPath.value) {
    nextTick(() => focusEditor())
  }
})

onBeforeUnmount(() => {
  // useThemeObserver 自动 disconnect,无需手动清理
  containerRef.value?.removeEventListener('mousedown', onEditorMouseDownCapture, true)
  viewVisibilityObserver?.disconnect()
  viewVisibilityObserver = null
  window.removeEventListener('focus', handleWindowFocus)
  document.removeEventListener('visibilitychange', handleWindowFocus)
  editorInstance.value?.dispose()
  modelCache.forEach(m => m.dispose())
  modelCache.clear()
})

// ── 保存文件 ───────────────────────────────────────────
async function saveCurrentFile(silent = false) {
  const tab = activeTab()
  if (!tab) return
  // 图片 / Office / 音视频 tab 的 content 恒为空串（正文在预览里），
  // 放行保存等于把二进制文件写成 0 字节 —— 这里直接拒掉
  if (activeTabIsImage.value || activeTabIsOffice.value || activeTabIsMedia.value) return
  try {
    const resp = await fetch('/api/editor/file', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: tab.path, content: tab.content }),
    })
    const data = await resp.json()
    if (!data.success) {
      ElMessage.error(`${$t('@EDITOR:保存失败: ')}${data.error}`)
      return
    }
    tab.originalContent = tab.content
    tab.isDirty = false
    // 推进基线：这一笔是我们自己写的，不该在下次聚焦时被当成外部改动再重载一遍
    if (typeof data.mtimeMs === 'number') tab.diskMtimeMs = data.mtimeMs
    if (!silent) ElMessage.success($t('@EDITOR:已保存'))
  } catch (e: any) {
    ElMessage.error(`${$t('@EDITOR:保存失败: ')}${e.message}`)
  }
}

// Ctrl+S 保存
function handleKeydown(e: KeyboardEvent) {
  // 标签页右键菜单开着时，Esc 优先收菜单，别让它漏给 Monaco / 搜索框
  if (e.key === 'Escape' && tabCtxMenu.value) {
    e.preventDefault()
    closeTabContextMenu()
    return
  }
  // 预览全屏态：Esc 退出全屏，回到左右分栏
  if (e.key === 'Escape' && previewFullscreen.value) {
    e.preventDefault()
    previewFullscreen.value = false
    return
  }
  const mod = e.ctrlKey || e.metaKey
  if (mod && e.key.toLowerCase() === 'f') {
    // Ctrl/Cmd+F:聚焦到资源管理器的搜索框(类似 VS Code)
    e.preventDefault()
    focusSearchInput()
    return
  }
  if (mod && e.key === 's') {
    e.preventDefault()
    saveCurrentFile()
  }
}

onMounted(() => window.addEventListener('keydown', handleKeydown))
onBeforeUnmount(() => window.removeEventListener('keydown', handleKeydown))

// ── 拖拽调整左侧宽度 ────────────────────────────────────
// 宽度是**全局持久化**的（configStore.ui.editorSidebarWidth，落盘到 config.json）。
// 拖拽过程中只改本地 ref，松手时才写一次，避免每帧都发一次配置写请求。
const containerRef = ref<HTMLElement | null>(null)
const sidebarWidth = ref(configStore.ui.editorSidebarWidth)
let isResizing = false
let resizeStartX = 0
let resizeStartW = 0

function startSidebarResize(e: MouseEvent) {
  isResizing = true
  resizeStartX = e.clientX
  resizeStartW = sidebarWidth.value
  document.addEventListener('mousemove', onSidebarResize)
  document.addEventListener('mouseup', stopSidebarResize)
  e.preventDefault()
}

function onSidebarResize(e: MouseEvent) {
  if (!isResizing) return
  const delta = e.clientX - resizeStartX
  sidebarWidth.value = Math.max(EDITOR_SIDEBAR_MIN_WIDTH, Math.min(EDITOR_SIDEBAR_MAX_WIDTH, resizeStartW + delta))
}

function stopSidebarResize() {
  isResizing = false
  document.removeEventListener('mousemove', onSidebarResize)
  document.removeEventListener('mouseup', stopSidebarResize)
  // 只在值真变了时写：单纯点一下分隔条（mousedown 后没动）不该产生一次配置写
  if (sidebarWidth.value !== configStore.ui.editorSidebarWidth) {
    configStore.setEditorSidebarWidth(sidebarWidth.value)
  }
}

// ── 文件图标 ──────────────────────────────────────
// 给 inline SVG 用的 sprite id（已包含 icon- 前缀），EditorView 自己的 inline 树用这个
function getNodeSpriteId(node: TreeNode): string {
  if (node.type === 'directory') return getFolderIconClass(node.name)
  return getFileIconClass(node.name)
}

// ── 新建 / 重命名 / 删除 ────────────────────────────────
// inline 输入状态
interface InlineInput {
  parentPath: string
  afterNode: TreeNode | null   // 在此节点后面插入
  kind: 'file' | 'directory'
  value: string
  depth: number               // 缩进层级
}

interface RenameInput {
  node: TreeNode
  value: string
}

const inlineInput = ref<InlineInput | null>(null)
const renameInput = ref<RenameInput | null>(null)
const inlineInputRef = ref<HTMLInputElement | null>(null)
const renameInputRef = ref<HTMLInputElement | null>(null)

// 根据 selectedNode 计算插入目标
function getTargetDir(): { parentPath: string; afterNode: TreeNode | null; depth: number } {
  const sel = selectedNode.value
  if (sel) {
    if (sel.type === 'directory') {
      // 在选中目录内创建 → afterNode 是该目录，depth+1
      return { parentPath: sel.path, afterNode: sel, depth: sel.depth + 1 }
    } else {
      // 与选中文件同级创建
      const parent = sel.path.includes('/') || sel.path.includes('\\')
        ? sel.path.replace(/[\\/][^\\/]+$/, '')
        : configStore.currentDirectory ?? ''
      return { parentPath: parent, afterNode: sel, depth: sel.depth }
    }
  }
  return { parentPath: configStore.currentDirectory ?? '', afterNode: null, depth: 0 }
}

async function startNewFile() {
  const target = getTargetDir()
  if (selectedNode.value?.type === 'directory' && !selectedNode.value.expanded) {
    await toggleDir(selectedNode.value)
  }
  inlineInput.value = { ...target, kind: 'file', value: '' }
  await nextTick()
  inlineInputRef.value?.focus()
}

async function startNewFolder() {
  const target = getTargetDir()
  if (selectedNode.value?.type === 'directory' && !selectedNode.value.expanded) {
    await toggleDir(selectedNode.value)
  }
  inlineInput.value = { ...target, kind: 'directory', value: '' }
  await nextTick()
  inlineInputRef.value?.focus()
}

function cancelInlineInput() {
  inlineInput.value = null
}

async function confirmInlineInput() {
  const inp = inlineInput.value
  if (!inp || !inp.value.trim()) {
    inlineInput.value = null
    return
  }
  const name = inp.value.trim()
  const newPath = inp.parentPath.replace(/[/\\]$/, '') + '/' + name
  if (inp.kind === 'file') {
    const resp = await fetch('/api/editor/file', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: newPath }),
    })
    const data = await resp.json()
    if (!data.success) { ElMessage.error(data.error); return }
    ElMessage.success($t('@EDITOR:创建成功'))
  } else {
    const resp = await fetch('/api/editor/directory', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: newPath }),
    })
    const data = await resp.json()
    if (!data.success) { ElMessage.error(data.error); return }
    ElMessage.success($t('@EDITOR:创建成功'))
  }
  inlineInput.value = null
  await refreshTree()
}

function handleInlineKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') { e.preventDefault(); confirmInlineInput() }
  if (e.key === 'Escape') { e.preventDefault(); cancelInlineInput() }
}

// 右键菜单
interface CtxMenu { x: number; y: number; node: TreeNode }
const ctxMenu = ref<CtxMenu | null>(null)
const ctxMenuRef = ref<HTMLElement | null>(null)

// 标签页右键菜单（参考 VS Code：关闭 / 关闭其他 / 关闭右侧 / 关闭已保存 / 全部关闭 …）
interface TabCtxMenu { x: number; y: number; path: string }
const tabCtxMenu = ref<TabCtxMenu | null>(null)
// 估算值只用于贴边右键时把菜单往回收，避免整块被推出视口
const TAB_CTX_MENU_WIDTH = 190
const TAB_CTX_MENU_HEIGHT = 400

function openContextMenu(e: MouseEvent, node: TreeNode) {
  e.preventDefault()
  tabCtxMenu.value = null
  ctxMenu.value = { x: e.clientX, y: e.clientY, node }
}

function closeContextMenu() {
  ctxMenu.value = null
  tabCtxMenu.value = null
}

function openTabContextMenu(e: MouseEvent, tab: Tab) {
  e.preventDefault()
  ctxMenu.value = null
  const x = Math.max(4, Math.min(e.clientX, window.innerWidth - TAB_CTX_MENU_WIDTH - 4))
  const y = Math.max(4, Math.min(e.clientY, window.innerHeight - TAB_CTX_MENU_HEIGHT - 4))
  tabCtxMenu.value = { x, y, path: tab.path }
}

function closeTabContextMenu() {
  tabCtxMenu.value = null
}

async function ctxNewFile() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (node) selectedNode.value = node
  if (node?.type === 'directory' && !node.expanded) await toggleDir(node)
  const target = getTargetDir()
  inlineInput.value = { ...target, kind: 'file', value: '' }
  await nextTick()
  inlineInputRef.value?.focus()
}

async function ctxNewFolder() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (node) selectedNode.value = node
  if (node?.type === 'directory' && !node.expanded) await toggleDir(node)
  const target = getTargetDir()
  inlineInput.value = { ...target, kind: 'directory', value: '' }
  await nextTick()
  inlineInputRef.value?.focus()
}

async function ctxRename() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  renameInput.value = { node, value: node.name }
  await nextTick()
  renameInputRef.value?.focus()
  renameInputRef.value?.select()
}

async function confirmRename() {
  const r = renameInput.value
  if (!r || !r.value.trim() || r.value.trim() === r.node.name) {
    renameInput.value = null
    return
  }
  const newName = r.value.trim()
  const dir = r.node.path.replace(/[\\/][^\\/]+$/, '')
  const newPath = dir.replace(/[/\\]$/, '') + '/' + newName
  const resp = await fetch('/api/editor/rename', {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ oldPath: r.node.path, newPath }),
  })
  const data = await resp.json()
  if (!data.success) { ElMessage.error(data.error); return }
  // 如果重命名的是当前打开的 tab，更新 tab 信息
  const tab = tabs.value.find(t => t.path === r.node.path)
  if (tab) {
    tab.path = newPath
    tab.name = newName
    if (activeTabPath.value === r.node.path) activeTabPath.value = newPath
  }
  renameInput.value = null
  await refreshTree()
}

function handleRenameKeydown(e: KeyboardEvent) {
  if (e.key === 'Enter') { e.preventDefault(); confirmRename() }
  if (e.key === 'Escape') { e.preventDefault(); renameInput.value = null }
}

async function ctxDelete() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  const label = node.type === 'directory' ? $t('@EDITOR:文件夹') : $t('@EDITOR:文件')
  if (!confirm(`${$t('@EDITOR:确认删除')} ${label} "${node.name}"？`)) return
  const resp = await fetch(`/api/editor/entry?path=${encodeURIComponent(node.path)}`, { method: 'DELETE' })
  const data = await resp.json()
  if (!data.success) { ElMessage.error(data.error); return }
  // 关掉已打开的 tab
  const idx = tabs.value.findIndex(t => t.path === node.path)
  if (idx !== -1) {
    tabs.value.splice(idx, 1)
    if (activeTabPath.value === node.path) {
      activeTabPath.value = tabs.value[Math.max(0, idx - 1)]?.path ?? null
    }
  }
  ElMessage.success($t('@EDITOR:已删除'))
  await refreshTree()
}

async function ctxRevealInExplorer() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  try {
    const resp = await fetch('/api/editor/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: node.path }),
    })
    const data = await resp.json()
    if (!data.success) ElMessage.error(data.error)
  } catch (error: any) {
    ElMessage.error(error?.message || String(error))
  }
}

// 把绝对路径转成相对工作区根的相对路径(正斜杠)
function toWorkspaceRelative(absPath: string): string {
  const root = configStore.currentDirectory
  if (!root) return absPath
  const norm = (p: string) => p.replace(/\\/g, '/').replace(/\/+$/, '')
  const r = norm(root)
  const p = norm(absPath)
  if (p === r) return '.'
  if (p.startsWith(r + '/')) return p.slice(r.length + 1)
  // 跨盘符 / 路径不在 root 下,fallback 返回绝对
  return p
}

async function ctxCopyAbsolutePath() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  const ok = await copyTextToClipboard(node.path)
  if (ok) ElMessage.success($t('@EDITOR:已复制到剪贴板'))
  else ElMessage.error($t('@EDITOR:复制失败'))
}

async function ctxCopyRelativePath() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  const rel = toWorkspaceRelative(node.path)
  const ok = await copyTextToClipboard(rel)
  if (ok) ElMessage.success($t('@EDITOR:已复制到剪贴板'))
  else ElMessage.error($t('@EDITOR:复制失败'))
}

async function ctxOpenInVscode() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  try {
    const resp = await fetch('/api/editor/open-in-vscode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: node.path }),
    })
    const data = await resp.json()
    if (!data.success) {
      ElMessage.error(data.error || $t('@EDITOR:VSCode 未安装'))
    }
  } catch (error: any) {
    ElMessage.error(error?.message || String(error))
  }
}

// 浏览器能直接渲染的扩展名 —— 只有这些才给右键"在浏览器中打开"。
// 其它类型(图片 / PDF / Office)交给系统默认程序或 VSCode 更合适,
// 塞进浏览器只会变成下载或一片空白。
const BROWSER_OPEN_EXTS = new Set(['html', 'htm'])

const ctxMenuCanOpenInBrowser = computed(() => {
  const node = ctxMenu.value?.node
  if (!node || node.type !== 'file') return false
  const ext = node.name.slice(node.name.lastIndexOf('.') + 1).toLowerCase()
  return BROWSER_OPEN_EXTS.has(ext)
})

// 用系统默认浏览器打开一个文件：文件树右键与 HTML 预览 header 共用
async function openPathInBrowser(filePath: string) {
  try {
    const resp = await fetch('/api/editor/open-in-browser', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: filePath }),
    })
    const data = await resp.json()
    if (!data.success) {
      ElMessage.error(data.error || $t('@EDITOR:浏览器打开失败'))
    }
  } catch (error: any) {
    ElMessage.error(error?.message || String(error))
  }
}

async function ctxOpenInBrowser() {
  const node = ctxMenu.value?.node
  closeContextMenu()
  if (!node) return
  await openPathInBrowser(node.path)
}

// ── 标签页右键菜单动作 ────────────────────────────────
const tabCtxTarget = computed(() => {
  const path = tabCtxMenu.value?.path
  return path ? tabs.value.find(t => t.path === path) ?? null : null
})
const tabCtxIndex = computed(() => {
  const path = tabCtxMenu.value?.path
  return path ? tabs.value.findIndex(t => t.path === path) : -1
})
const tabCtxHasOthers = computed(() => tabs.value.length > 1)
const tabCtxHasRight = computed(() => tabCtxIndex.value >= 0 && tabCtxIndex.value < tabs.value.length - 1)
const tabCtxHasSaved = computed(() => tabs.value.some(t => !t.isDirty))

// 一次性移除多个标签。若当前激活的标签被关掉，按"被关掉的位置"就近挑剩余标签，
// 避免关闭右侧 / 关闭其他之后编辑器停在空态。
function removeTabs(paths: string[]) {
  if (!paths.length) return
  const removed = new Set(paths)
  const activeRemoved = !!activeTabPath.value && removed.has(activeTabPath.value)
  if (!activeRemoved) {
    tabs.value = tabs.value.filter(t => !removed.has(t.path))
    return
  }
  const lastIdx = paths.reduce(
    (max, p) => Math.max(max, tabs.value.findIndex(t => t.path === p)),
    -1,
  )
  tabs.value = tabs.value.filter(t => !removed.has(t.path))
  activeTabPath.value = tabs.value[Math.min(lastIdx, tabs.value.length - 1)]?.path ?? null
}

function closeTabsWithConfirm(targets: Tab[]) {
  if (!targets.length) return
  const dirty = targets.filter(t => t.isDirty).length
  if (dirty > 0 && !confirm($t('@EDITOR:有 {n} 个未保存的文件，确认关闭？', { n: dirty }))) return
  removeTabs(targets.map(t => t.path))
}

function ctxCloseTab() {
  const path = tabCtxMenu.value?.path
  closeTabContextMenu()
  if (path) closeTab(path)
}

function ctxCloseOtherTabs() {
  const path = tabCtxMenu.value?.path
  closeTabContextMenu()
  if (!path) return
  closeTabsWithConfirm(tabs.value.filter(t => t.path !== path))
}

function ctxCloseTabsToRight() {
  const idx = tabCtxIndex.value
  closeTabContextMenu()
  if (idx < 0) return
  closeTabsWithConfirm(tabs.value.slice(idx + 1))
}

function ctxCloseSavedTabs() {
  closeTabContextMenu()
  closeTabsWithConfirm(tabs.value.filter(t => !t.isDirty))
}

function ctxCloseAllTabs() {
  closeTabContextMenu()
  closeTabsWithConfirm([...tabs.value])
}

async function ctxCopyTabPath(relative: boolean) {
  const tab = tabCtxTarget.value
  closeTabContextMenu()
  if (!tab) return
  const ok = await copyTextToClipboard(relative ? toWorkspaceRelative(tab.path) : tab.path)
  if (ok) ElMessage.success($t('@EDITOR:已复制到剪贴板'))
  else ElMessage.error($t('@EDITOR:复制失败'))
}

async function ctxRevealTabInExplorer() {
  const tab = tabCtxTarget.value
  closeTabContextMenu()
  if (!tab) return
  try {
    const resp = await fetch('/api/editor/reveal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: tab.path }),
    })
    const data = await resp.json()
    if (!data.success) ElMessage.error(data.error)
  } catch (error: any) {
    ElMessage.error(error?.message || String(error))
  }
}

async function ctxOpenTabInVscode() {
  const tab = tabCtxTarget.value
  closeTabContextMenu()
  if (!tab) return
  try {
    const resp = await fetch('/api/editor/open-in-vscode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ path: tab.path }),
    })
    const data = await resp.json()
    if (!data.success) ElMessage.error(data.error)
  } catch (error: any) {
    ElMessage.error(error?.message || String(error))
  }
}

// 点击全局关闭右键菜单
onMounted(() => {
  document.addEventListener('click', closeContextMenu)
  window.addEventListener('scroll', closeTabContextMenu)
})
onBeforeUnmount(() => {
  document.removeEventListener('click', closeContextMenu)
  window.removeEventListener('scroll', closeTabContextMenu)
})

// ── 预览面板 ────────────────────────────────────────────
const PREVIEW_TEXT_EXTS = new Set(['md', 'html', 'htm', 'svg'])
const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'ico', 'bmp'])

const showPreview = ref(false)
// 思维导图模式:整篇 markdown 渲染为一张大导图。与 showPreview 互斥。
const showMindmap = ref(false)
/**
 * 预览面板全屏：面板从右侧分栏里脱出来，absolute 铺满整个编辑区，
 * 读长文档时不必再跟编辑区平分宽度（Markdown / HTML / 图片 / 思维导图都吃这一套）。
 * 左栏文件树照旧可点，全屏状态下一路换文件不用先退出去。
 * 关闭面板时一并复位 —— 否则下次打开会莫名其妙直接铺满。
 */
const previewFullscreen = ref(false)
// 0 = 默认占满右半边（flex-grow 平分）；拖过分隔条后是面板的**实际像素宽**
// （`flex: 0 0 Npx`，不再参与平分 —— 否则「变宽」和「变窄」会被 grow 重新摊掉一半）
const previewWidth = ref(0)

const activeTabRef = computed(() => tabs.value.find(t => t.path === activeTabPath.value) ?? null)

/** 当前 tab 是否为图片（content 为空、language 为 'plaintext'，由 openFile 设置） */
const activeTabIsImage = computed(() => activeTabRef.value?.language === 'plaintext' && activeTabRef.value?.content === '')
const activeTabIsOffice = computed(() => activeTabRef.value?.language === 'office')
/** 音视频 tab：主区域直接放播放器，不占用右侧预览面板 */
const activeTabIsMedia = computed(() => activeTabRef.value?.language === 'media')

const activeExt = computed(() => {
  const name = activeTabRef.value?.name ?? ''
  return name.split('.').pop()?.toLowerCase() ?? ''
})

// 预览 header 的「在浏览器中打开」：只在 HTML 预览时出现（与右键菜单同一个扩展名白名单）
const previewCanOpenInBrowser = computed(() =>
  showPreview.value
  && !showMindmap.value
  && !!activeTabRef.value
  && BROWSER_OPEN_EXTS.has(activeExt.value)
)

function openActivePreviewInBrowser() {
  const p = activeTabRef.value?.path
  if (p) void openPathInBrowser(p)
}

const isPreviewable = computed(() =>
  PREVIEW_TEXT_EXTS.has(activeExt.value) || IMAGE_EXTS.has(activeExt.value) || isOfficeFile(activeExt.value)
)
// 思维导图只对 markdown 开放,且需要至少有一个 # 标题才值得预览
const mindmapTitleCount = computed(() => {
  const md = activeTabRef.value?.content ?? ''
  return (md.match(/^#{1,6}\s+/gm) || []).length
})
const isMindmapable = computed(() => activeExt.value === 'md' && mindmapTitleCount.value > 0)

const tabsScrollRef = ref<HTMLElement | null>(null)

/** tab 条会横向滚动（滚动条隐藏），新开的文件可能落在可视区外，把当前 tab 带进来 */
async function scrollActiveTabIntoView() {
  await nextTick()
  const box = tabsScrollRef.value
  if (!box) return
  const active = box.querySelector<HTMLElement>('.editor-tab.active')
  if (!active) return
  const boxRect = box.getBoundingClientRect()
  const tabRect = active.getBoundingClientRect()
  if (tabRect.left < boxRect.left) box.scrollLeft -= boxRect.left - tabRect.left
  else if (tabRect.right > boxRect.right) box.scrollLeft += tabRect.right - boxRect.right
}

// 切换文件时,若当前文件不可预览则自动关闭预览 / 思维导图
watch(activeTabPath, () => {
  if (showPreview.value && !isPreviewable.value) {
    showPreview.value = false
    previewFullscreen.value = false
  }
  if (showMindmap.value && !isMindmapable.value) {
    showMindmap.value = false
    previewFullscreen.value = false
  }
  scrollActiveTabIntoView()
})

function togglePreview() {
  if (!isPreviewable.value) return
  // 互斥:打开 HTML 预览时关掉思维导图
  if (!showPreview.value) {
    showMindmap.value = false
  }
  showPreview.value = !showPreview.value
  if (!showPreview.value) previewFullscreen.value = false
}

function toggleMindmap() {
  if (!isMindmapable.value) return
  if (!showMindmap.value) {
    showPreview.value = false
  }
  showMindmap.value = !showMindmap.value
  if (!showMindmap.value) previewFullscreen.value = false
}

/** 关闭右侧面板（预览 / 思维导图共用）：全屏态一并退出，回到正常的左右分栏。 */
function closePreviewPane() {
  showPreview.value = false
  showMindmap.value = false
  previewFullscreen.value = false
}

/** 全屏开关：只点了面板 header 上的按钮（或按 Esc）才会走到这里 */
function togglePreviewFullscreen() {
  previewFullscreen.value = !previewFullscreen.value
}

/** 右侧面板（预览 / 思维导图）的宽度样式：没拖过就平分，拖过就是钉死的像素宽 */
const rightPaneStyle = computed(() => {
  // 没有打开的文件 = 编辑区是空的，面板直接占满（否则还留着上次拖出来的窄条 + 左边一片空）
  if (previewWidth.value <= 0 || tabs.value.length === 0) return { flexBasis: '0px' }
  return { flex: `0 0 ${previewWidth.value}px`, maxWidth: 'calc(100% - 320px)' }
})

// ── Markdown 预览复制（导出到公众号 / 富文本编辑器）─────────────────────
const mdPreviewRef = ref<InstanceType<typeof MarkdownPreview> | null>(null)
const mdCopyBusy = ref(false)
const mdCopyMenuOpen = ref(false)
const mdCopiedType = ref<'' | 'md' | 'html' | 'rich'>('')
/** 复制时是否把同源图片转成 Base64（默认开：本机图不内嵌，粘到外部平台就是裂图）。 */
const mdCopyInlineImages = ref(true)
let mdCopiedTimer: ReturnType<typeof setTimeout> | null = null

/** 复制按钮栏只在 markdown 预览时出现（思维导图不参与）。 */
const mdCopyAvailable = computed(() =>
  !showMindmap.value && showPreview.value && activeExt.value === 'md' && !!activeTabRef.value
)

function mdSourceText(): string {
  return activeTabRef.value?.content ?? ''
}

function mdDocTitle(): string {
  const match = mdSourceText().match(/^\s*#\s+(.+?)\s*(?:\r?\n|$)/)
  return match?.[1]?.trim() ?? ''
}

function mdCopyFeedback(ok: boolean, leftover: number, type: 'md' | 'html' | 'rich') {
  if (!ok) { ElMessage.error($t('@EDITOR:复制失败')); return }
  mdCopiedType.value = type
  if (mdCopiedTimer) clearTimeout(mdCopiedTimer)
  mdCopiedTimer = setTimeout(() => { mdCopiedType.value = '' }, 1800)
  if (leftover > 0) ElMessage.warning($t('@EDITOR:{n} 张图片未能转成 Base64，已保留原地址', { n: leftover }))
  else ElMessage.success($t('@EDITOR:已复制'))
}

async function copyMarkdownSource() {
  mdCopyMenuOpen.value = false
  const ok = await copyTextToClipboard(mdSourceText())
  mdCopyFeedback(ok, 0, 'md')
}

async function copyRenderedHtml() {
  const root = mdPreviewRef.value?.getRenderedElement()
  if (!root) return
  mdCopyMenuOpen.value = false
  mdCopyBusy.value = true
  try {
    const { html, leftover } = await prepareHtml(root, mdCopyInlineImages.value)
    const ok = await copyTextToClipboard(html)
    mdCopyFeedback(ok, leftover, 'html')
  } finally {
    mdCopyBusy.value = false
  }
}

/** 选区兜底：部分浏览器不允许脚本写富文本剪贴板，用一次选区复制顶上。 */
function copyRichTextBySelection(html: string): boolean {
  const holder = document.createElement('div')
  holder.style.cssText = 'position:fixed;top:-9999px;left:-9999px;opacity:0;'
  holder.innerHTML = html
  document.body.appendChild(holder)
  try {
    const sel = window.getSelection()
    const range = document.createRange()
    range.selectNodeContents(holder)
    sel?.removeAllRanges()
    sel?.addRange(range)
    const ok = document.execCommand('copy')
    sel?.removeAllRanges()
    return ok
  } catch {
    return false
  } finally {
    document.body.removeChild(holder)
  }
}

async function copyRichTextToClipboard() {
  const root = mdPreviewRef.value?.getRenderedElement()
  if (!root) return
  mdCopyMenuOpen.value = false
  mdCopyBusy.value = true
  try {
    const { html, leftover } = await prepareRichText(root, {
      inline: mdCopyInlineImages.value,
      title: mdDocTitle(),
    })
    const plain = mdSourceText()
    let ok = false
    try {
      if (navigator.clipboard?.write && typeof ClipboardItem !== 'undefined') {
        await navigator.clipboard.write([
          new ClipboardItem({
            'text/html': new Blob([html], { type: 'text/html' }),
            'text/plain': new Blob([plain], { type: 'text/plain' })
          })
        ])
        ok = true
      }
    } catch { ok = false }
    if (!ok) ok = copyRichTextBySelection(html)
    mdCopyFeedback(ok, leftover, 'rich')
  } finally {
    mdCopyBusy.value = false
  }
}

// 生成 iframe srcdoc（md / html / htm / svg）
const previewSrcdoc = computed(() => {
  const tab = activeTabRef.value
  if (!tab) return ''
  const ext = activeExt.value

  const isDark = document.documentElement.getAttribute('data-theme') !== 'light'
  const bg = isDark ? '#0d1117' : '#ffffff'

  if (ext === 'html' || ext === 'htm') {
    // 直接将用户 HTML 作为 srcdoc，沙箱内运行：JS 可执行(交互可用)但不透明 origin，
    // 无法访问宿主应用；storage/cookie 访问注入内存 shim 兜底
    return injectHtmlPreviewShims(tab.content)
  }
  if (ext === 'svg') {
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>html,body{margin:0;padding:0;background:${bg};display:flex;align-items:center;justify-content:center;min-height:100vh;}svg{max-width:100%;max-height:90vh;}</style></head><body>${tab.content}</body></html>`
  }
  return ''
})

// 预览 / 对话面板拖拽调整宽度
// 基准取"面板**当前**宽度"，不取 previewWidth：0 的意思是"平分"，不是 0 像素。
// 手指向左拖 = 面板变宽（分隔条在面板左边缘），与左栏拖拽的方向相反。
const PREVIEW_MIN_WIDTH = 300
const EDITOR_MIN_WIDTH = 320
let isPreviewResizing = false
let previewResizeStartX = 0
let previewResizeStartW = 0
let previewResizeMaxW = 0

function startPreviewResize(e: MouseEvent) {
  const handle = e.currentTarget as HTMLElement
  const body = handle.parentElement
  if (!body) return
  const bodyRect = body.getBoundingClientRect()
  const handleRect = handle.getBoundingClientRect()
  isPreviewResizing = true
  previewResizeStartX = e.clientX
  // 面板占的就是分隔条右侧到容器右缘那一段（不用找兄弟节点：隐藏的 v-show 面板宽度是 0）
  previewResizeStartW = bodyRect.right - handleRect.right
  previewResizeMaxW = Math.max(PREVIEW_MIN_WIDTH, bodyRect.width - EDITOR_MIN_WIDTH)
  document.addEventListener('mousemove', onPreviewResize)
  document.addEventListener('mouseup', stopPreviewResize)
  document.body.style.cursor = 'var(--cursor-col-resize)'
  document.body.style.userSelect = 'none'
  e.preventDefault()
}

function onPreviewResize(e: MouseEvent) {
  if (!isPreviewResizing) return
  // 向左拖 → delta 为正 → 面板变宽
  const delta = previewResizeStartX - e.clientX
  previewWidth.value = Math.round(
    Math.max(PREVIEW_MIN_WIDTH, Math.min(previewResizeMaxW, previewResizeStartW + delta))
  )
}

function stopPreviewResize() {
  isPreviewResizing = false
  document.removeEventListener('mousemove', onPreviewResize)
  document.removeEventListener('mouseup', stopPreviewResize)
  document.body.style.cursor = ''
  document.body.style.userSelect = ''
}
</script>

<template>
  <div class="editor-view" ref="containerRef">
    <!-- 左侧文件树 -->
    <div class="editor-sidebar" :style="{ width: sidebarWidth + 'px' }">
      <div class="sidebar-header">
        <span class="sidebar-title">{{ $t('@EDITOR:资源管理器') }}</span>
        <div class="sidebar-actions">
          <el-tooltip :content="$t('@EDITOR:新建文件')" placement="bottom" :show-after="300">
            <button class="sidebar-action-btn" @click="startNewFile">
              <!-- file-plus.svg（Tabler icons，MIT） -->
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M14 3v4a1 1 0 0 0 1 1h4" />
                <path d="M17 21h-10a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2" />
                <path d="M12 11l0 6" />
                <path d="M9 14l6 0" />
              </svg>
            </button>
          </el-tooltip>
          <el-tooltip :content="$t('@EDITOR:新建文件夹')" placement="bottom" :show-after="300">
            <button class="sidebar-action-btn" @click="startNewFolder">
              <!-- folder-plus.svg（Tabler icons，MIT） -->
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M12 19h-7a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v3.5" />
                <path d="M16 19h6" />
                <path d="M19 16v6" />
              </svg>
            </button>
          </el-tooltip>
          <el-tooltip :content="$t('@EDITOR:刷新')" placement="bottom" :show-after="300">
            <button class="sidebar-action-btn" @click="refreshTree({ notifyOnError: true })">
              <!-- refresh.svg（Tabler icons，MIT） -->
              <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M20 11a8.1 8.1 0 0 0-15.5-2m-.5-4v4h4" />
                <path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />
              </svg>
            </button>
          </el-tooltip>
        </div>
      </div>

      <div class="sidebar-search">
        <svg class="sidebar-search-icon" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <circle cx="11" cy="11" r="7"/>
          <line x1="21" y1="21" x2="16.65" y2="16.65"/>
        </svg>
        <input
          ref="searchInputRef"
          v-model="searchQuery"
          type="text"
          class="sidebar-search-input"
          :placeholder="$t('@EDITOR:搜索文件名或内容...')"
          :title="$t('@EDITOR:搜索文件名或内容...')"
          spellcheck="false"
          autocomplete="off"
          @keydown.escape="onSearchEscape"
        />
        <button
          v-if="searchQuery"
          class="sidebar-search-clear"
          :title="$t('@EDITOR:清除搜索')"
          :aria-label="$t('@EDITOR:清除搜索')"
          @click="clearSearch"
        >
          <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18"/>
            <line x1="6" y1="6" x2="18" y2="18"/>
          </svg>
        </button>
      </div>

      <div class="sidebar-tree" v-if="!treeLoading">
        <!-- 搜索态下给上方森林一个分组标题：下面还有「内容匹配」，不标一下分不清两块 -->
        <div v-if="searchQueryLower && visibleTree.length > 0" class="search-section-head">
          {{ $t('@EDITOR:名称匹配') }}
        </div>
        <template v-for="node in flattenTree(visibleTree)" :key="node.path">
          <!-- 重命名时用输入框替换节点 -->
          <div
            v-if="renameInput && renameInput.node.path === node.path"
            class="tree-node tree-inline-input-row"
            :style="{ paddingLeft: (12 + node.depth * 14) + 'px' }"
          >
            <span v-if="node.type === 'directory'" class="tree-arrow" :class="{ expanded: node.expanded }">
              <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"/>
              </svg>
            </span>
            <span v-else class="tree-arrow-spacer" />
            <svg class="tree-icon mit-icon" aria-hidden="true">
              <use :xlink:href="`#${getNodeSpriteId(node)}`" />
            </svg>
            <input
              ref="renameInputRef"
              v-model="renameInput.value"
              @keydown="handleRenameKeydown"
              @blur="confirmRename"
              @click.stop
            />
          </div>
          <!-- 普通节点 -->
          <div
            v-else
            class="tree-node"
            :class="{
              'tree-node--dir': node.type === 'directory',
              'tree-node--file': node.type === 'file',
              'tree-node--active': activeTabPath === node.path,
              'tree-node--selected': selectedNode?.path === node.path && activeTabPath !== node.path,
            }"
            :style="{ paddingLeft: (12 + node.depth * 14) + 'px' }"
            :data-path="node.path"
            @click="openFile(node)"
            @contextmenu="openContextMenu($event, node)"
          >
            <!-- 展开箭头 -->
            <span v-if="node.type === 'directory'" class="tree-arrow" :class="{ expanded: node.expanded }">
              <svg viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">
                <polyline points="9 18 15 12 9 6"/>
              </svg>
            </span>
            <span v-else class="tree-arrow-spacer" />
            <!-- 图标 -->
            <svg
              v-if="node.type === 'directory'"
              class="tree-icon mit-icon"
              aria-hidden="true"
            >
              <use :xlink:href="`#${getNodeSpriteId(node)}`" />
            </svg>
            <svg v-else class="tree-icon mit-icon" aria-hidden="true">
              <use :xlink:href="`#${getNodeSpriteId(node)}`" />
            </svg>
            <!-- 名称(命中关键字高亮) -->
            <span class="tree-name" :title="node.path">
              <template v-for="(part, i) in highlightText(node.name)" :key="i">
                <span v-if="part.hit" class="tree-name-hit">{{ part.text }}</span>
                <template v-else>{{ part.text }}</template>
              </template>
            </span>
            <span v-if="node.loading" class="tree-loading" />
          </div>

          <!-- 内联新建输入框：紧跟在 afterNode 之后 -->
          <div
            v-if="inlineInput && inlineInput.afterNode?.path === node.path"
            class="tree-node tree-inline-input-row"
            :style="{ paddingLeft: (12 + inlineInput.depth * 14) + 'px' }"
          >
            <span class="tree-arrow-spacer" />
            <svg v-if="inlineInput.kind === 'directory'" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color: var(--color-warning-dark)">
              <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
            </svg>
            <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color: var(--text-meta)">
              <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/>
            </svg>
            <input
              ref="inlineInputRef"
              class="tree-inline-input"
              v-model="inlineInput.value"
              :placeholder="inlineInput.kind === 'file' ? $t('@EDITOR:输入文件名') : $t('@EDITOR:输入文件夹名')"
              @keydown="handleInlineKeydown"
              @blur="cancelInlineInput"
              @click.stop
            />
          </div>
        </template>

        <!-- 根级输入框（无选中节点时出现在列表末尾） -->
        <div
          v-if="inlineInput && inlineInput.afterNode === null"
          class="tree-node tree-inline-input-row"
          :style="{ paddingLeft: '12px' }"
        >
          <span class="tree-arrow-spacer" />
          <svg v-if="inlineInput.kind === 'directory'" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color: var(--color-warning-dark)">
            <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/>
          </svg>
          <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" style="flex-shrink:0;color: var(--text-meta)">
            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/><polyline points="14 2 14 8 20 8"/>
          </svg>
          <input
            ref="inlineInputRef"
            class="tree-inline-input"
            v-model="inlineInput.value"
            :placeholder="inlineInput.kind === 'file' ? $t('@EDITOR:输入文件名') : $t('@EDITOR:输入文件夹名')"
            @keydown="handleInlineKeydown"
            @blur="cancelInlineInput"
            @click.stop
          />
        </div>

        <!-- 全库名称匹配：树只加载「根 + 已展开目录」，没展开过的深层文件夹/文件
             只能靠后端全盘 readdir 兜住。已在树里渲染过的节点不重复列。 -->
        <div
          v-if="searchQueryLower && !nameSearching && (extraDirHits.length > 0 || extraFileHits.length > 0)"
          class="name-results"
          :data-query="nameQuery"
        >
          <template v-if="extraDirHits.length > 0">
            <div class="search-section-head">
              <span>{{ $t('@EDITOR:文件夹匹配') }}</span>
              <span class="search-section-count">{{ extraDirHits.length }}</span>
              <span v-if="nameTruncated" class="search-section-note">{{ $t('@EDITOR:结果过多，已截断') }}</span>
            </div>
            <div
              v-for="hit in extraDirHits"
              :key="hit.path"
              class="name-hit name-hit--dir"
              :title="hit.relPath"
              @click="revealDirHit(hit)"
            >
              <svg class="name-hit-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
                <path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z" />
              </svg>
              <span class="name-hit-name">
                <template v-for="(part, i) in highlightText(hit.name)" :key="i">
                  <span v-if="part.hit" class="name-hit-mark">{{ part.text }}</span>
                  <template v-else>{{ part.text }}</template>
                </template>
              </span>
              <span class="name-hit-dir">{{ hit.dir }}</span>
            </div>
          </template>
          <template v-if="extraFileHits.length > 0">
            <div class="search-section-head">
              <span>{{ $t('@EDITOR:文件匹配') }}</span>
              <span class="search-section-count">{{ extraFileHits.length }}</span>
              <span v-if="nameTruncated" class="search-section-note">{{ $t('@EDITOR:结果过多，已截断') }}</span>
            </div>
            <div
              v-for="hit in extraFileHits"
              :key="hit.path"
              class="name-hit name-hit--file"
              :title="hit.relPath"
              @click="openNameFileHit(hit)"
            >
              <svg class="tree-icon mit-icon" aria-hidden="true">
                <use :xlink:href="`#${getFileIconClass(hit.name)}`" />
              </svg>
              <span class="name-hit-name">
                <template v-for="(part, i) in highlightText(hit.name)" :key="i">
                  <span v-if="part.hit" class="name-hit-mark">{{ part.text }}</span>
                  <template v-else>{{ part.text }}</template>
                </template>
              </span>
              <span class="name-hit-dir">{{ hit.dir }}</span>
            </div>
          </template>
        </div>

        <!-- 内容匹配：搜索框的第二块结果。名称在树里已经能懒加载，内容命中只能平铺 -->
        <div v-if="searchQueryLower" class="content-results" :data-query="contentQuery">
          <div v-if="contentSearching" class="content-results-status">
            <span class="content-search-spin" />
            <span>{{ $t('@EDITOR:正在搜索文件内容...') }}</span>
          </div>
          <template v-else-if="contentHits.length > 0">
            <div class="search-section-head">
              <span>{{ $t('@EDITOR:内容匹配') }}</span>
              <span class="search-section-count">{{ contentTotalMatches }}</span>
              <span v-if="contentTruncated" class="search-section-note">{{ $t('@EDITOR:结果过多，已截断') }}</span>
            </div>
            <div v-for="hit in contentHits" :key="hit.path" class="content-hit">
              <div
                class="content-hit-file"
                :title="hit.relPath"
                @click="openContentHit(hit, hit.matches[0]?.line)"
              >
                <svg class="tree-icon mit-icon" aria-hidden="true">
                  <use :xlink:href="`#${getFileIconClass(hit.name)}`" />
                </svg>
                <span class="content-hit-name">{{ hit.name }}</span>
                <span class="content-hit-dir">{{ hit.dir }}</span>
                <span class="content-hit-total">{{ hit.total }}</span>
              </div>
              <div
                v-for="m in hit.matches"
                :key="`${hit.path}:${m.line}`"
                class="content-hit-line"
                :title="$t('@EDITOR:点击跳到该行')"
                @click="openContentHit(hit, m.line)"
              >
                <span class="content-hit-ln">{{ m.line }}</span>
                <span class="content-hit-text">
                  <template v-for="(part, i) in highlightText(m.text)" :key="i">
                    <span v-if="part.hit" class="content-hit-mark">{{ part.text }}</span>
                    <template v-else>{{ part.text }}</template>
                  </template>
                </span>
              </div>
            </div>
          </template>
        </div>

        <div v-if="!inlineInput && (noAnySearchResults || treeNodes.length === 0)" class="tree-empty">
          {{ noAnySearchResults ? $t('@EDITOR:未找到匹配文件') : $t('@EDITOR:暂无文件') }}
        </div>
      </div>
      <div v-else class="sidebar-loading">
        <span class="spin-icon" />
      </div>

      <!-- 最近修改：按磁盘 mtime 排序（不是打开历史）。同步盘里别的电脑改过的文件也在这 -->
      <div v-if="configStore.currentDirectory" class="recent-files">
        <div class="recent-files-head">
          <div
            class="recent-files-toggle"
            role="button"
            tabindex="0"
            :aria-expanded="!recentFilesCollapsed"
            :title="$t('@EDITOR:最近修改的文件')"
            @click="toggleRecentFiles"
            @keydown.enter.prevent="toggleRecentFiles"
            @keydown.space.prevent="toggleRecentFiles"
          >
            <svg class="recent-files-chevron" :class="{ expanded: !recentFilesCollapsed }" viewBox="0 0 24 24" width="10" height="10" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <polyline points="9 18 15 12 9 6" />
            </svg>
            <span class="recent-files-title">{{ $t('@EDITOR:最近修改的文件') }}</span>
            <span v-if="recentFiles.length" class="recent-files-count">{{ recentFiles.length }}</span>
          </div>
          <button
            class="sidebar-action-btn recent-files-refresh"
            :title="$t('@EDITOR:刷新')"
            :aria-label="$t('@EDITOR:刷新')"
            @click="loadRecentFiles(true)"
          >
            <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M20 11a8.1 8.1 0 0 0-15.5-2m-.5-4v4h4" />
              <path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />
            </svg>
          </button>
        </div>
        <div v-show="!recentFilesCollapsed" class="recent-files-body">
          <div v-if="recentFilesLoading && recentFiles.length === 0" class="recent-files-status">
            <span class="spin-icon" />
          </div>
          <div v-else-if="recentFiles.length === 0" class="recent-files-empty">
            {{ $t('@EDITOR:暂无最近修改的文件') }}
          </div>
          <template v-else>
            <div
              v-for="file in recentFiles"
              :key="file.path"
              class="recent-file"
              :class="{ 'recent-file--active': activeTabPath === file.path }"
              :title="file.relPath"
              @click="openRecentFile(file)"
            >
              <svg class="tree-icon mit-icon" aria-hidden="true">
                <use :xlink:href="`#${getFileIconClass(file.name)}`" />
              </svg>
              <span class="recent-file-main">
                <span class="recent-file-top">
                  <span class="recent-file-name">{{ file.name }}</span>
                  <span class="recent-file-time">{{ recentFileTime(file) }}</span>
                </span>
                <span v-if="file.dir" class="recent-file-dir">{{ file.dir }}</span>
              </span>
            </div>
          </template>
        </div>
      </div>
    </div>

    <!-- 拖拽分隔条 -->
    <div class="editor-resizer" @mousedown="startSidebarResize" />

    <!-- 右侧编辑区 -->
    <div class="editor-main">
      <!-- 标签栏：没有打开文件时也留着（空的 tab 条 + 右端按钮）。
           左半边是横向滚动的 tab 条，右端按钮固定在栏内 —— 以前按钮和 tab 挤在同一个
           滚动容器里，tab 一多就把「预览 / 思维导图」推出可视区（滚动条还隐藏了），
           表现为"预览按钮不见了"。 -->
      <div class="editor-tabs">
        <div class="editor-tabs-scroll" ref="tabsScrollRef">
          <div
            v-for="tab in tabs"
            :key="tab.path"
            class="editor-tab"
            :class="{ active: activeTabPath === tab.path, dirty: tab.isDirty }"
            @click="activeTabPath = tab.path"
            @contextmenu.prevent="openTabContextMenu($event, tab)"
            :title="tab.path"
          >
            <span class="tab-name">{{ tab.name }}</span>
            <span v-if="tab.isDirty" class="tab-dirty-dot" />
            <button class="tab-close" @click="closeTab(tab.path, $event)">
              <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
        </div>
        <div class="editor-tabs-actions">
          <!-- 预览切换按钮 -->
          <button
            v-if="isPreviewable"
            class="preview-toggle-btn"
            :class="{ active: showPreview }"
            :title="showPreview ? $t('@EDITOR:关闭预览') : $t('@EDITOR:打开预览')"
            @click="togglePreview"
          >
            <!-- eye.svg（Tabler icons，MIT） -->
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M10 12a2 2 0 1 0 4 0a2 2 0 0 0-4 0" />
              <path d="M21 12c-2.4 4-5.4 6-9 6c-3.6 0-6.6-2-9-6c2.4-4 5.4-6 9-6c3.6 0 6.6 2 9 6" />
            </svg>
            <span>{{ $t('@EDITOR:预览') }}</span>
          </button>
          <!-- 思维导图:整篇 markdown 渲染为一张大导图 -->
          <button
            v-if="isMindmapable"
            class="preview-toggle-btn mindmap-toggle-btn"
            :class="{ active: showMindmap, disabled: !isMindmapable }"
            :disabled="!isMindmapable"
            :title="isMindmapable ? (showMindmap ? $t('@EDITOR:关闭思维导图') : $t('@EDITOR:打开思维导图')) : $t('@EDITOR:需要至少一个 # 标题')"
            @click="toggleMindmap"
          >
            <!-- topology-star.svg（Tabler icons，MIT）：中心节点 + 四向辐射（与左栏「思维导图」同款） -->
            <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M8 18a2 2 0 1 0-4 0a2 2 0 0 0 4 0" />
              <path d="M20 6a2 2 0 1 0-4 0a2 2 0 0 0 4 0" />
              <path d="M8 6a2 2 0 1 0-4 0a2 2 0 0 0 4 0" />
              <path d="M20 18a2 2 0 1 0-4 0a2 2 0 0 0 4 0" />
              <path d="M14 12a2 2 0 1 0-4 0a2 2 0 0 0 4 0" />
              <path d="M7.5 7.5l3 3" />
              <path d="M7.5 16.5l3-3" />
              <path d="M13.5 13.5l3 3" />
              <path d="M16.5 7.5l-3 3" />
            </svg>
            <span>{{ $t('@EDITOR:思维导图') }}</span>
          </button>
        </div>
      </div>

      <!-- 无文件打开时的提示 -->
      <EmptyState
        v-if="tabs.length === 0"
        class="editor-empty"
        :title="$t('@EDITOR:从左侧选择文件打开')"
        :hint="$t('@EDITOR:Ctrl+S 保存')"
      >
        <template #icon>
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/>
            <polyline points="14 2 14 8 20 8"/>
          </svg>
        </template>
      </EmptyState>

      <!-- Monaco 容器（始终挂载，tab 为空或 image tab 时隐藏） -->
      <div class="editor-body">
        <div
          class="monaco-container"
          :class="{ hidden: tabs.length === 0 || activeTabIsImage || activeTabIsOffice || activeTabIsMedia }"
          ref="editorContainerRef"
        />
        <!-- 音视频 tab：播放器直接铺满主区域（不走右侧预览面板 —— 音频没必要和空编辑区平分） -->
        <MediaPreview
          v-if="activeTabIsMedia && activeTabRef"
          :key="activeTabRef.path"
          :file-path="activeTabRef.path"
          :file-name="activeTabRef.name"
        />
        <!-- 图片 tab 时的占位提示（主预览区在右侧 preview-panel） -->
        <div
          v-if="activeTabIsImage && tabs.length > 0 && !showPreview && !showMindmap"
          class="image-tab-placeholder"
        >
          <svg viewBox="0 0 24 24" width="56" height="56" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round" style="opacity:.35">
            <rect x="3" y="3" width="18" height="18" rx="2"/>
            <circle cx="9" cy="9" r="2"/>
            <path d="m21 15-5-5L5 21"/>
          </svg>
          <p class="image-tab-placeholder-title">{{ activeTabRef?.name }}</p>
          <p class="image-tab-placeholder-hint">{{ $t('@EDITOR:这是图片文件，已在右侧预览面板中打开') }}</p>
        </div>
        <!-- 分隔条：贴在右侧面板的**左边缘**（DOM 顺序在面板之前），向左拖 = 面板变宽。
             以前靠 order:99 挂在容器最右端，用户根本分不清拖的是哪条边。
             全屏时面板 absolute 铺满编辑区、已经没有可拖的边，分隔条一并隐藏。 -->
        <div
          v-if="(showPreview || showMindmap) && tabs.length > 0 && !previewFullscreen"
          class="preview-resizer"
          @mousedown="startPreviewResize"
        />
        <!-- 预览面板 -->
        <div
          v-if="(showPreview || showMindmap) && tabs.length > 0"
          class="preview-panel"
          :class="{ 'preview-panel--fullscreen': previewFullscreen }"
          :style="previewFullscreen ? undefined : rightPaneStyle"
        >
          <div class="preview-header">
            <span class="preview-title">{{ showMindmap ? $t('@EDITOR:思维导图') : $t('@EDITOR:预览') }}</span>
            <span class="preview-ext-badge">{{ activeExt.toUpperCase() }}</span>
            <div class="preview-header-spacer" />
            <!-- Markdown 复制菜单：收进 header 的悬浮弹层，不再常驻占一行 -->
            <el-popover
              v-if="mdCopyAvailable"
              v-model:visible="mdCopyMenuOpen"
              trigger="click"
              placement="bottom-end"
              :width="248"
              :show-arrow="false"
              popper-class="md-copy-popover"
            >
              <template #reference>
                <button
                  class="preview-header-btn preview-copy-trigger"
                  :class="{ active: mdCopyMenuOpen, done: !!mdCopiedType && !mdCopyBusy }"
                  :disabled="mdCopyBusy"
                  :title="$t('@EDITOR:复制')"
                >
                  <!-- copy（Tabler icons，MIT） -->
                  <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M7 7m0 2.667a2.667 2.667 0 0 1 2.667 -2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667z" />
                    <path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1" />
                  </svg>
                  <span>{{ mdCopyBusy ? $t('@EDITOR:转换图片中…') : (mdCopiedType ? $t('@EDITOR:已复制') : $t('@EDITOR:复制')) }}</span>
                  <!-- chevron-down（Tabler icons，MIT） -->
                  <svg viewBox="0 0 24 24" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                    <path d="M6 9l6 6l6 -6" />
                  </svg>
                </button>
              </template>
              <div class="md-copy-menu">
                <button class="md-copy-item" :disabled="mdCopyBusy" @click="copyMarkdownSource">
                  <span class="md-copy-item-icon">{ }</span>
                  <span class="md-copy-item-text">
                    <span class="md-copy-item-title">{{ $t('@EDITOR:复制 Markdown 源码') }}</span>
                  </span>
                </button>
                <button class="md-copy-item" :disabled="mdCopyBusy" @click="copyRenderedHtml">
                  <span class="md-copy-item-icon">&lt;/&gt;</span>
                  <span class="md-copy-item-text">
                    <span class="md-copy-item-title">{{ $t('@EDITOR:复制渲染后的 HTML（图片按开关内嵌）') }}</span>
                  </span>
                </button>
                <button class="md-copy-item md-copy-item--primary" :disabled="mdCopyBusy" @click="copyRichTextToClipboard">
                  <span class="md-copy-item-icon">⊞</span>
                  <span class="md-copy-item-text">
                    <span class="md-copy-item-title">{{ $t('@EDITOR:复制富文本') }}</span>
                    <span class="md-copy-item-desc">{{ $t('@EDITOR:复制为富文本，可直接粘贴到公众号编辑器') }}</span>
                  </span>
                </button>
                <div class="md-copy-sep" />
                <label
                  class="md-copy-embed"
                  :title="$t('@EDITOR:复制时把本地图片转成 Base64 内嵌，关闭后保留原图地址')"
                >
                  <input v-model="mdCopyInlineImages" type="checkbox" />
                  <span>{{ $t('@EDITOR:图片转 Base64') }}</span>
                </label>
              </div>
            </el-popover>
            <!-- HTML 预览：在系统默认浏览器里看真实渲染效果（相对资源可按文件路径解析） -->
            <button
              v-if="previewCanOpenInBrowser"
              type="button"
              class="preview-header-btn preview-browser-btn"
              :title="$t('@EDITOR:在浏览器中打开')"
              :aria-label="$t('@EDITOR:在浏览器中打开')"
              @click="openActivePreviewInBrowser"
            >
              <!-- external-link（Tabler icons，MIT） -->
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round">
                <path d="M12 6h6v6" />
                <path d="M18 6l-8 8" />
                <path d="M18 13v4a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4" />
              </svg>
            </button>
            <!-- 全屏：面板铺满整个编辑区（左栏照旧可点，Esc 也能退出） -->
            <button
              class="preview-header-btn preview-fullscreen-btn"
              :class="{ active: previewFullscreen }"
              :title="previewFullscreen ? $t('@EDITOR:退出全屏预览') : $t('@EDITOR:全屏预览')"
              @click="togglePreviewFullscreen"
            >
              <!-- 展开：四角朝外；收起：四角朝内（Tabler maximize / minimize，与 g ai 对话面板同款） -->
              <svg v-if="!previewFullscreen" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M4 8V5a1 1 0 0 1 1-1h3"/><path d="M16 4h3a1 1 0 0 1 1 1v3"/>
                <path d="M20 16v3a1 1 0 0 1-1 1h-3"/><path d="M8 20H5a1 1 0 0 1-1-1v-3"/>
              </svg>
              <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M5 9h3a1 1 0 0 0 1-1V5"/><path d="M15 5v3a1 1 0 0 0 1 1h3"/>
                <path d="M19 15h-3a1 1 0 0 0-1 1v3"/><path d="M9 19v-3a1 1 0 0 0-1-1H5"/>
              </svg>
            </button>
            <button
              class="preview-header-btn preview-close-btn"
              :title="showMindmap ? $t('@EDITOR:关闭思维导图') : $t('@EDITOR:关闭预览')"
              @click="closePreviewPane"
            >
              <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round">
                <line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>
              </svg>
            </button>
          </div>
          <div class="preview-body">
            <!-- 思维导图:整篇 markdown → 一张大导图 -->
            <MindmapPreview
              v-if="showMindmap && activeExt === 'md' && activeTabRef"
              :content="activeTabRef.content"
              class="preview-mindmap"
            />
            <!-- Markdown → in-app 渲染 -->
            <!-- :key 按文件路径切 —— 预览的滚动容器就是这个组件自己的根节点
                 (.preview-markdown[overflow:auto])，不换 key 时切 tab 走的是同类型
                 组件 → Vue 复用同一个 DOM 节点、只把内容换掉，scrollTop 不在 patch
                 范围里，会从上一个文件原样带过来（表现为"新文件预览停在上一个文件的
                 滚动位置"）。key 随路径变 → 重建节点，天然回到顶部。
                 注意 key 只取 path、不取 content：同一个文件里改字时预览是实时镜像，
                 那种情况下不该把用户踢回顶部。 -->
            <MarkdownPreview
              v-else-if="showPreview && activeExt === 'md' && activeTabRef"
              ref="mdPreviewRef"
              :key="activeTabRef.path"
              :content="activeTabRef.content"
              :base-path="activeTabRef.path"
              class="preview-markdown"
            />
            <!-- HTML / SVG → sandboxed iframe (JS 可执行,不透明 origin 隔离宿主) -->
            <iframe
              v-else-if="showPreview && ['html', 'htm', 'svg'].includes(activeExt)"
              class="preview-iframe"
              :sandbox="PREVIEW_IFRAME_SANDBOX"
              :srcdoc="previewSrcdoc"
            />
            <!-- 图片预览（使用增强版 ImagePreview，支持缩放/拖拽） -->
            <ImagePreview
              v-else-if="showPreview && IMAGE_EXTS.has(activeExt) && activeTabRef"
              :file-path="activeTabRef.path"
              :file-name="activeTabRef.name"
            />
            <OfficePreview
              v-else-if="showPreview && activeTabIsOffice && activeTabRef"
              :file-path="activeTabRef.path"
            />
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- 右键菜单 -->
  <teleport to="body">
    <div
      v-if="ctxMenu"
      ref="ctxMenuRef"
      class="ctx-menu"
      :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
      @click.stop
    >
      <button class="ctx-menu-item" @click="ctxNewFile">
        <!-- file-plus.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M14 3v4a1 1 0 0 0 1 1h4" />
          <path d="M17 21h-10a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2" />
          <path d="M12 11l0 6" />
          <path d="M9 14l6 0" />
        </svg>
        {{ $t('@EDITOR:新建文件') }}
      </button>
      <button class="ctx-menu-item" @click="ctxNewFolder">
        <!-- folder-plus.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 19h-7a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v3.5" />
          <path d="M16 19h6" />
          <path d="M19 16v6" />
        </svg>
        {{ $t('@EDITOR:新建文件夹') }}
      </button>
      <div class="ctx-menu-sep" />
      <button class="ctx-menu-item" @click="ctxCopyAbsolutePath">
        <!-- copy.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M7 9.667a2.667 2.667 0 0 1 2.667-2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1-2.667 2.667h-8.666a2.667 2.667 0 0 1-2.667-2.667l0-8.666" />
          <path d="M4.012 16.737a2.005 2.005 0 0 1-1.012-1.737v-10c0-1.1.9-2 2-2h10c.75 0 1.158.385 1.5 1" />
        </svg>
        {{ $t('@EDITOR:复制绝对路径') }}
      </button>
      <button class="ctx-menu-item" @click="ctxCopyRelativePath">
        <!-- link.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M9 15l6-6" />
          <path d="M11 6l.463-.536a5 5 0 0 1 7.071 7.072l-.534.464" />
          <path d="M13 18l-.397.534a5.068 5.068 0 0 1-7.127 0a4.972 4.972 0 0 1 0-7.071l.524-.463" />
        </svg>
        {{ $t('@EDITOR:复制相对路径') }}
      </button>
      <div class="ctx-menu-sep" />
      <!-- 只有 HTML 才有"用浏览器打开"：浏览器能直接渲染出结果 -->
      <button v-if="ctxMenuCanOpenInBrowser" class="ctx-menu-item" @click="ctxOpenInBrowser">
        <!-- world.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0-18 0" />
          <path d="M3.6 9h16.8" />
          <path d="M3.6 15h16.8" />
          <path d="M11.5 3a17 17 0 0 0 0 18" />
          <path d="M12.5 3a17 17 0 0 1 0 18" />
        </svg>
        {{ $t('@EDITOR:在浏览器中打开') }}
      </button>
      <button class="ctx-menu-item" @click="ctxRevealInExplorer">
        <!-- folder-open.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M5 19l2.757-7.351a1 1 0 0 1 .936-.649h12.307a1 1 0 0 1 .986 1.164l-.996 5.211a2 2 0 0 1-1.964 1.625h-14.026a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v2" />
        </svg>
        {{ $t('@EDITOR:在资源管理器中打开') }}
      </button>
      <button class="ctx-menu-item" @click="ctxOpenInVscode">
        <svg-icon icon-class="vscode" class-name="ctx-menu-icon" />
        {{ $t('@EDITOR:在 VSCode 中打开') }}
      </button>
      <button class="ctx-menu-item" @click="ctxRename">
        <!-- edit.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M7 7h-1a2 2 0 0 0-2 2v9a2 2 0 0 0 2 2h9a2 2 0 0 0 2-2v-1" />
          <path d="M20.385 6.585a2.1 2.1 0 0 0-2.97-2.97l-8.415 8.385v3h3l8.385-8.415" />
          <path d="M16 5l3 3" />
        </svg>
        {{ $t('@EDITOR:重命名') }}
      </button>
      <button class="ctx-menu-item ctx-menu-item--danger" @click="ctxDelete">
        <!-- trash.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M4 7l16 0" />
          <path d="M10 11l0 6" />
          <path d="M14 11l0 6" />
          <path d="M5 7l1 12a2 2 0 0 0 2 2h8a2 2 0 0 0 2-2l1-12" />
          <path d="M9 7v-3a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v3" />
        </svg>
        {{ $t('@EDITOR:删除') }}
      </button>
    </div>
  </teleport>

  <!-- 标签页右键菜单（参考 VS Code：关闭 / 关闭其他 / 关闭右侧 / 关闭已保存 / 全部关闭） -->
  <teleport to="body">
    <div
      v-if="tabCtxMenu && tabCtxTarget"
      class="ctx-menu tab-ctx-menu"
      :style="{ left: tabCtxMenu.x + 'px', top: tabCtxMenu.y + 'px' }"
      @click.stop
      @contextmenu.prevent
    >
      <button class="ctx-menu-item" @click="ctxCloseTab">
        <!-- x.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <line x1="18" y1="6" x2="6" y2="18" />
          <line x1="6" y1="6" x2="18" y2="18" />
        </svg>
        {{ $t('@EDITOR:关闭') }}
      </button>
      <button
        class="ctx-menu-item"
        :class="{ 'ctx-menu-item--disabled': !tabCtxHasOthers }"
        @click="tabCtxHasOthers && ctxCloseOtherTabs()"
      >
        <!-- stack-2.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 4l-8 4l8 4l8 -4l-8 -4" />
          <path d="M4 12l8 4l8 -4" />
          <path d="M4 16l8 4l8 -4" />
        </svg>
        {{ $t('@EDITOR:关闭其他') }}
      </button>
      <button
        class="ctx-menu-item"
        :class="{ 'ctx-menu-item--disabled': !tabCtxHasRight }"
        @click="tabCtxHasRight && ctxCloseTabsToRight()"
      >
        <!-- chevrons-right.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M7 7l5 5l-5 5" />
          <path d="M13 7l5 5l-5 5" />
        </svg>
        {{ $t('@EDITOR:关闭右侧标签页') }}
      </button>
      <button
        class="ctx-menu-item"
        :class="{ 'ctx-menu-item--disabled': !tabCtxHasSaved }"
        @click="tabCtxHasSaved && ctxCloseSavedTabs()"
      >
        <!-- device-floppy.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M6 4h10l4 4v10a2 2 0 0 1 -2 2h-12a2 2 0 0 1 -2 -2v-12a2 2 0 0 1 2 -2" />
          <circle cx="12" cy="14" r="2" />
          <path d="M14 4l0 4l-6 0l0 -4" />
        </svg>
        {{ $t('@EDITOR:关闭已保存的标签页') }}
      </button>
      <button class="ctx-menu-item" @click="ctxCloseAllTabs">
        <!-- square-x.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M9 9l6 6" />
          <path d="M15 9l-6 6" />
        </svg>
        {{ $t('@EDITOR:全部关闭') }}
      </button>
      <div class="ctx-menu-sep" />
      <button class="ctx-menu-item" @click="ctxCopyTabPath(false)">
        <!-- copy.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M7 9.667a2.667 2.667 0 0 1 2.667-2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1 -2.667 2.667h-8.666a2.667 2.667 0 0 1 -2.667 -2.667l0 -8.666" />
          <path d="M4.012 16.737a2.005 2.005 0 0 1 -1.012 -1.737v-10c0 -1.1 .9 -2 2 -2h10c.75 0 1.158 .385 1.5 1" />
        </svg>
        {{ $t('@EDITOR:复制绝对路径') }}
      </button>
      <button class="ctx-menu-item" @click="ctxCopyTabPath(true)">
        <!-- link.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M9 15l6 -6" />
          <path d="M11 6l.463 -.536a5 5 0 0 1 7.071 7.072l-.534 .464" />
          <path d="M13 18l-.397 .534a5.068 5.068 0 0 1 -7.127 0a4.972 4.972 0 0 1 0 -7.071l.524 -.463" />
        </svg>
        {{ $t('@EDITOR:复制相对路径') }}
      </button>
      <div class="ctx-menu-sep" />
      <button class="ctx-menu-item" @click="ctxRevealTabInExplorer">
        <!-- folder-open.svg（Tabler icons，MIT） -->
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M5 19l2.757 -7.351a1 1 0 0 1 .936 -.649h12.307a1 1 0 0 1 .986 1.164l-.996 5.211a2 2 0 0 1 -1.964 1.625h-14.026a2 2 0 0 1 -2 -2v-11a2 2 0 0 1 2 -2h4l3 3h7a2 2 0 0 1 2 2v2" />
        </svg>
        {{ $t('@EDITOR:在资源管理器中打开') }}
      </button>
      <button class="ctx-menu-item" @click="ctxOpenTabInVscode">
        <svg-icon icon-class="vscode" class-name="ctx-menu-icon" />
        {{ $t('@EDITOR:在 VSCode 中打开') }}
      </button>
    </div>
  </teleport>
</template>

<style scoped>
.editor-view {
  display: flex;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg-container);
  border-radius: 0;
  box-shadow: var(--shadow-sm);
}

/* ── 侧边文件树 ─────────────────────────────── */
.editor-sidebar {
  display: flex;
  flex-direction: column;
  flex-shrink: 0;
  overflow: hidden;
  background: var(--bg-panel);
}

.sidebar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px 6px;
  flex-shrink: 0;
}

.sidebar-title {
  /* 2026-12-25 字号阶梯：侧栏标题 11 → 12 */
  font-size: var(--font-size-sm);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-secondary);
  user-select: none;
}

.sidebar-action-btn {
  background: none;
  border: none;
  padding: 3px;
  cursor: pointer;
  color: var(--text-meta);
  border-radius: var(--radius-base);
  display: flex;
  align-items: center;
}

.sidebar-action-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.sidebar-search {
  position: relative;
  display: flex;
  align-items: center;
  padding: 6px 10px;
  flex-shrink: 0;
}

.sidebar-search-icon {
  position: absolute;
  left: 18px;
  color: var(--text-meta);
  pointer-events: none;
}

.sidebar-search-input {
  flex: 1;
  min-width: 0;
  /* 2026-12-25：26 → 28，与全站小号控件（24/28）同一档，不再是独一份的 26 */
  height: 28px;
  padding: 0 24px 0 26px;
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  background: var(--bg-input, rgba(255, 255, 255, 0.04));
  border: 1px solid var(--border-color);
  border-radius: var(--radius-base);
  outline: none;
  transition: border-color var(--transition-fast), background var(--transition-fast);
}

.sidebar-search-input::placeholder {
  color: var(--text-meta);
}

.sidebar-search-input:hover {
  border-color: var(--text-tertiary);
}

.sidebar-search-input:focus {
  border-color: var(--color-primary);
  background: var(--bg-panel);
}

.sidebar-search-clear {
  position: absolute;
  right: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  padding: 0;
  background: transparent;
  border: none;
  border-radius: 50%;
  cursor: pointer;
  color: var(--text-meta);
  transition: background var(--transition-fast), color var(--transition-fast);
}

.sidebar-search-clear:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

/* 节点名搜索命中高亮(沿用主题色 + 柔和背景) */
.tree-name-hit {
  color: var(--color-warning-light);
  background: rgba(245, 158, 11, 0.15);
  border-radius: var(--radius-xs);
  padding: 0 1px;
}

/* ── 内容匹配结果 ───────────────────────────────
   平铺行 + hover 底色（不套卡片边框）；分区标题用一条头发丝线跟上方树隔开，
   且只有内容块真的渲染时才画线 —— 空 div 不留痕迹。 */
.search-section-head {
  display: flex;
  align-items: center;
  gap: 6px;
  /* 2026-12-25 字号阶梯：搜索分区标题 11 → 12 */
  padding: 7px 12px 3px;
  font-size: var(--font-size-sm);
  font-weight: 600;
  letter-spacing: 0.04em;
  color: var(--text-meta);
  user-select: none;
}

.search-section-count {
  min-width: 14px;
  padding: 0 4px;
  /* 2026-12-25：10px off-scale → 11（计数角标） */
  font-size: var(--font-size-xs);
  line-height: 14px;
  text-align: center;
  color: var(--text-meta);
  background: var(--bg-hover);
  border-radius: var(--radius-xs);
}

.search-section-note {
  margin-left: auto;
  font-size: var(--font-size-sm);
  font-weight: 400;
  color: var(--text-meta);
}

.content-results {
  margin-top: 6px;
  padding-bottom: 6px;
}

/* ── 全库名称匹配（文件夹 / 文件）───────────────
   和内容匹配同一套骨架：分区标题 + 平铺行 + hover 底色，不套卡片边框。 */
.name-results {
  margin-top: 6px;
}

.name-results > .search-section-head {
  border-top: 1px solid var(--border-color);
}

.name-hit {
  display: flex;
  align-items: center;
  gap: 6px;
  height: 24px;
  padding: 0 8px 0 12px;
  cursor: pointer;
  color: var(--text-primary);
  transition: background var(--transition-fast);
}

.name-hit:hover {
  background: var(--bg-hover);
}

.name-hit-icon {
  flex-shrink: 0;
  width: 13px;
  height: 13px;
  color: var(--color-warning-dark);
}

.name-hit-name {
  font-size: var(--font-size-mid);
  white-space: nowrap;
}

.name-hit-mark {
  color: var(--color-warning-light);
  background: rgba(245, 158, 11, 0.15);
  border-radius: var(--radius-xs);
  padding: 0 1px;
}

.name-hit-dir {
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.content-results > .search-section-head,
.content-results-status {
  border-top: 1px solid var(--border-color);
}

.content-results-status {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}

.content-search-spin {
  flex-shrink: 0;
  width: 11px;
  height: 11px;
  border: 1.5px solid var(--color-primary);
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

.content-hit-file {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 24px;
  padding: 0 8px 0 12px;
  cursor: pointer;
  color: var(--text-primary);
  transition: background var(--transition-fast);
}

.content-hit-file:hover,
.content-hit-line:hover {
  background: var(--bg-hover);
}

.content-hit-name {
  font-size: var(--font-size-mid);
  white-space: nowrap;
}

.content-hit-dir {
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.content-hit-total {
  flex-shrink: 0;
  min-width: 16px;
  /* 2026-12-25：10px off-scale → 11（命中计数角标） */
  font-size: var(--font-size-xs);
  line-height: 14px;
  text-align: center;
  color: var(--text-meta);
  background: var(--bg-hover);
  border-radius: var(--radius-xs);
}

.content-hit-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  padding: 1px 10px 1px 24px;
  cursor: pointer;
}

.content-hit-ln {
  flex-shrink: 0;
  width: 30px;
  text-align: right;
  font-family: 'JetBrains Mono', Consolas, monospace;
  /* 2026-12-25：10.5px off-scale → 11（行号） */
  font-size: var(--font-size-xs);
  color: var(--text-meta);
}

.content-hit-text {
  flex: 1;
  min-width: 0;
  font-family: 'JetBrains Mono', Consolas, monospace;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  white-space: pre;
  overflow: hidden;
  text-overflow: ellipsis;
}

.content-hit-mark {
  color: var(--color-warning-light);
  background: rgba(245, 158, 11, 0.15);
  border-radius: var(--radius-xs);
  padding: 0 1px;
}

.sidebar-tree {
  flex: 1;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 4px 0;
}

.tree-node {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  cursor: pointer;
  border-radius: var(--radius-base);
  padding-right: 8px;
  user-select: none;
  color: var(--text-primary);
  font-size: var(--font-size-mid);
  transition: background var(--transition-fast);
  white-space: nowrap;
  overflow: hidden;
}

.tree-node:hover {
  background: var(--bg-hover);
}

.tree-node--active {
  background: var(--tint-primary-12);
  color: var(--color-primary);
}

.tree-node--selected {
  background: rgba(99, 179, 237, 0.15);
  outline: 1px solid rgba(99, 179, 237, 0.35);
  outline-offset: -1px;
}

.tree-arrow {
  display: flex;
  align-items: center;
  flex-shrink: 0;
  color: var(--text-meta);
  transition: transform var(--transition-fast);
  width: 12px;
}

.tree-arrow.expanded {
  transform: rotate(90deg);
}

.tree-arrow-spacer {
  width: 12px;
  flex-shrink: 0;
}

.tree-icon {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  font-size: var(--font-size-base);
  line-height: 1;
}

.tree-icon.mit-icon {
  width: 14px;
  height: 14px;
  fill: currentColor;
  display: inline-block;
  vertical-align: middle;
}

.tree-icon--dir {
  color: #e8b84b;
}

.tree-name {
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  min-width: 0;
  font-size: var(--font-size-mid);
}

.tree-loading {
  display: inline-block;
  width: 10px;
  height: 10px;
  border: 1.5px solid var(--color-primary);
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
  flex-shrink: 0;
}

.tree-empty {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  text-align: center;
  padding: 24px 12px;
}

.sidebar-loading {
  display: flex;
  align-items: center;
  justify-content: center;
  flex: 1;
}

.spin-icon {
  display: inline-block;
  width: 20px;
  height: 20px;
  border: 2px solid var(--color-primary);
  border-top-color: transparent;
  border-radius: 50%;
  animation: spin 0.8s linear infinite;
}

@keyframes spin {
  to { transform: rotate(360deg); }
}

/* ── 最近修改（左栏底部，可折叠）─────────────────────────────
   平铺列表 + hover 底色：不加卡片/圆角/边框，只有一条顶部分隔线区分区域。
   收起时只剩标题行，高度立刻回落到 40px 以内。 */
.recent-files {
  flex: 0 0 auto;
  display: flex;
  flex-direction: column;
  min-height: 0;
  max-height: 45%;
  border-top: 1px solid var(--border-color);
}

.recent-files-head {
  display: flex;
  align-items: center;
  gap: 4px;
  height: 30px;
  padding: 0 6px 0 0;
  flex-shrink: 0;
  color: var(--text-secondary);
  transition: background var(--transition-fast);
}

.recent-files-head:hover {
  background: var(--bg-hover);
}

.recent-files-toggle {
  display: flex;
  align-items: center;
  gap: 6px;
  flex: 1;
  min-width: 0;
  height: 100%;
  padding-left: 10px;
  cursor: pointer;
  user-select: none;
}

.recent-files-chevron {
  flex-shrink: 0;
  color: var(--text-meta);
  transition: transform var(--transition-fast);
}

.recent-files-chevron.expanded {
  transform: rotate(90deg);
}

.recent-files-title {
  /* 2026-12-25 字号阶梯：区块标题 11 → 12 */
  font-size: var(--font-size-sm);
  font-weight: 700;
  letter-spacing: 0.08em;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.recent-files-count {
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.recent-files-refresh {
  flex-shrink: 0;
}

.recent-files-body {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  overflow-x: hidden;
  padding: 2px 0 6px;
}

.recent-files-status {
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 14px 0;
}

.recent-files-status .spin-icon {
  width: 14px;
  height: 14px;
  border-width: 1.5px;
}

.recent-files-empty {
  padding: 14px 12px;
  text-align: center;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}

.recent-file {
  display: flex;
  align-items: flex-start;
  gap: 6px;
  padding: 4px 10px;
  cursor: pointer;
  color: var(--text-primary);
  transition: background var(--transition-fast);
}

.recent-file:hover {
  background: var(--bg-hover);
}

.recent-file--active {
  background: var(--tint-primary-12);
  color: var(--color-primary);
}

.recent-file > .tree-icon {
  margin-top: 2px;
}

.recent-file-main {
  display: flex;
  flex-direction: column;
  gap: 1px;
  flex: 1;
  min-width: 0;
}

.recent-file-top {
  display: flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

.recent-file-name {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: var(--font-size-mid);
}

.recent-file-time {
  flex-shrink: 0;
  color: var(--text-meta);
  font-size: var(--font-size-sm);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
}

.recent-file-dir {
  color: var(--text-meta);
  font-size: var(--font-size-sm);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* ── 拖拽分隔条 ─────────────────────────────── */
.editor-resizer {
  width: 6px;
  flex-shrink: 0;
  cursor: var(--cursor-col-resize);
  position: relative;
  background: transparent;
  transition: background var(--transition-fast);
  z-index: 2;
}

.editor-resizer::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 2px;
  height: 32px;
  background: var(--color-gray-300);
  border-radius: var(--radius-xs);
  transition: background var(--transition-fast), height var(--transition-fast);
}

.editor-resizer:hover {
  background: var(--tint-primary-06);
}

.editor-resizer:hover::after {
  background: var(--color-primary);
  height: 48px;
  box-shadow: 0 0 8px rgba(59, 130, 246, 0.4);
}

/* ── 编辑区 ─────────────────────────────────── */
.editor-main {
  flex: 1;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.editor-tabs {
  display: flex;
  align-items: stretch;
  flex-shrink: 0;
  background: var(--bg-panel);
}

/* tab 条自己横向滚动；右端按钮在滚动区**之外**，所以永不随 tab 溢出被推走 */
.editor-tabs-scroll {
  display: flex;
  flex: 1 1 auto;
  min-width: 0;
  overflow-x: auto;
  overflow-y: hidden;
  scrollbar-width: none;
}

.editor-tabs-scroll::-webkit-scrollbar {
  display: none;
}

.editor-tabs-actions {
  display: flex;
  align-items: center;
  flex-shrink: 0;
}

.editor-tab {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 12px;
  height: 34px;
  cursor: pointer;
  font-size: var(--font-size-mid);
  color: var(--text-secondary);
  flex-shrink: 0;
  transition: background var(--transition-fast), color var(--transition-fast);
  max-width: 200px;
  min-width: 80px;
  user-select: none;
}

.editor-tab:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.editor-tab.active {
  background: var(--bg-container);
  color: var(--text-primary);
  border-bottom: 2px solid var(--color-primary);
}

.tab-name {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.tab-dirty-dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-warning);
  flex-shrink: 0;
}

.tab-close {
  background: none;
  border: none;
  padding: 2px;
  cursor: pointer;
  color: var(--text-meta);
  border-radius: var(--radius-base);
  display: flex;
  align-items: center;
  flex-shrink: 0;
  opacity: 0;
  transition: opacity var(--transition-fast), background var(--transition-fast);
}

.editor-tab:hover .tab-close,
.editor-tab.active .tab-close {
  opacity: 1;
}

.tab-close:hover {
  background: var(--bg-hover);
  color: var(--color-danger-dark);
}

/* 空态只剩「占满这块区域」这一件事，图标/标题/说明的排版全部交给 EmptyState */
.editor-empty {
  flex: 1;
}

.monaco-container {
  flex: 1;
  overflow: hidden;
  min-width: 0;
}

.monaco-container.hidden {
  display: none;
}

/* 图片 tab 时的占位（无预览时显示） */
.image-tab-placeholder {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-sm);
  color: var(--text-secondary);
  background: var(--bg-container);
  text-align: center;
  padding: var(--spacing-lg);
}

.image-tab-placeholder-title {
  font-size: var(--font-size-md);
  font-weight: var(--font-weight-medium);
  color: var(--text-primary);
  margin: 0;
  word-break: break-all;
}

.image-tab-placeholder-hint {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  margin: 0;
}

/* ── 预览面板 ──────────────────────────────── */
.editor-body {
  flex: 1;
  display: flex;
  overflow: hidden;
  min-height: 0;
  position: relative;
}

/*
  右侧面板的分隔条：贴在面板**左边缘**，向左拖 = 面板变宽。
  宽 7px 是为了好点中，视觉上只有正中间 1px 那条线（不要圆角胶囊）。
*/
.preview-resizer {
  width: 7px;
  flex-shrink: 0;
  cursor: var(--cursor-col-resize);
  position: relative;
  background: transparent;
  z-index: 2;

  &::after {
    content: '';
    position: absolute;
    top: 0;
    bottom: 0;
    left: 50%;
    width: 1px;
    transform: translateX(-50%);
    background: var(--border-color);
    transition: background var(--transition-fast), width var(--transition-fast);
  }

  &:hover {
    background: var(--tint-primary-06);

    &::after {
      width: 2px;
      background: var(--color-primary);
    }
  }
}

.preview-panel {
  display: flex;
  flex-direction: column;
  flex-grow: 1;             /* 默认占满右侧剩余空间 */
  flex-shrink: 1;
  flex-basis: 0;            /* 让 flex-grow 均匀分配，避免首屏从 0 起跳 */
  background: var(--bg-panel);
  overflow: hidden;
  min-width: 200px;
}

/*
  预览全屏：面板从右侧分栏里脱出来，absolute 铺满整个编辑区（左栏文件树照旧可点，
  途中换文件不用先退出全屏）。跟 g ai 对话面板的全屏同一套做法 —— 改 flex-basis
  会触发 Monaco 重排，absolute 只是盖上去，编辑器状态不重建。
  - 底色换成不透明的 --bg-container：常态那份 --bg-panel 在深色主题下是半透明 rgba，
    直接盖在 Monaco 上会透出下面的代码。
  - 全屏时模板不再传 rightPaneStyle（那套 flex-basis / maxWidth 是给分栏用的），
    右侧分隔条也按 v-if 隐藏 —— 铺满之后已经无可拖的边。
*/
.preview-panel--fullscreen {
  position: absolute;
  inset: 0;
  z-index: 20;
  flex: none;
  min-width: 0;
  max-width: none;
  background: var(--bg-container);
}

.preview-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 10px;
  height: 34px;
  flex-shrink: 0;
  background: var(--bg-panel);
}

.preview-title {
  font-size: var(--font-size-xs);
  font-weight: 700;
  letter-spacing: 0.08em;
  text-transform: uppercase;
  color: var(--text-secondary);
  user-select: none;
}

.preview-ext-badge {
  font-size: var(--font-size-xs);
  font-weight: 600;
  padding: 1px 5px;
  border-radius: var(--radius-base);
  background: var(--tint-primary-16);
  color: var(--color-primary);
  letter-spacing: 0.04em;
}

.preview-header-spacer {
  flex: 1;
}

/* 面板 header 里的小图标按钮（全屏 / 关闭）：外观共用一套，语义色各自加 */
.preview-header-btn {
  background: none;
  border: none;
  padding: 3px;
  cursor: pointer;
  color: var(--text-meta);
  border-radius: var(--radius-base);
  display: flex;
  align-items: center;
  transition: color var(--transition-fast), background var(--transition-fast);
}

.preview-header-btn:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

/* 全屏中：按钮高亮，提示"再点一次退出" */
.preview-fullscreen-btn.active {
  color: var(--color-primary);
  background: var(--tint-primary-08);
}

.preview-close-btn:hover {
  color: var(--color-danger-dark);
  background: var(--bg-hover);
}

.preview-body {
  flex: 1;
  overflow: hidden;
  display: flex;
  flex-direction: column;
}

/* header 里的「复制 ▾」触发器 + 悬浮菜单（仅 markdown 预览） */
.preview-copy-trigger {
  gap: 4px;
  padding: 3px 6px;
  font-size: var(--font-size-xs);
  font-weight: 600;
  white-space: nowrap;
}

.preview-copy-trigger.active,
.preview-copy-trigger.done {
  color: var(--color-primary);
  background: var(--tint-primary-08);
}

.preview-copy-trigger:disabled {
  opacity: 0.6;
  cursor: default;
}

.preview-copy-trigger svg {
  flex-shrink: 0;
}

.md-copy-menu {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.md-copy-item {
  display: flex;
  align-items: flex-start;
  gap: 8px;
  width: 100%;
  padding: 7px 8px;
  background: none;
  border: none;
  border-radius: var(--radius-base);
  cursor: pointer;
  text-align: left;
  color: var(--text-primary);
  transition: background var(--transition-fast);
}

.md-copy-item:hover:not(:disabled) {
  background: var(--bg-hover);
}

.md-copy-item:disabled {
  opacity: 0.6;
  cursor: default;
}

.md-copy-item-icon {
  width: 24px;
  flex-shrink: 0;
  padding-top: 1px;
  font-family: monospace;
  font-size: var(--font-size-xs);
  font-weight: 700;
  text-align: center;
  color: var(--text-meta);
}

.md-copy-item--primary .md-copy-item-icon {
  color: var(--color-primary);
}

.md-copy-item-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.md-copy-item-title {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.md-copy-item--primary .md-copy-item-title {
  color: var(--color-primary);
}

.md-copy-item-desc {
  font-size: var(--font-size-xs);
  line-height: 1.35;
  color: var(--text-meta);
}

.md-copy-sep {
  height: 1px;
  margin: 4px 2px;
  background: var(--border-color);
}

.md-copy-embed {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 6px 8px;
  border-radius: var(--radius-base);
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  user-select: none;
  transition: background var(--transition-fast);
}

.md-copy-embed:hover {
  background: var(--bg-hover);
}

.md-copy-embed input {
  margin: 0;
  accent-color: var(--color-primary);
}

.preview-iframe {
  flex: 1;
  width: 100%;
  height: 100%;
  border: none;
  background: transparent;
}

/* 只负责铺满面板 + 滚动。底色与文字色必须留给 flowdash-md-preview 的主题:
   这个 class 是直接落在 MarkdownPreview 的根节点上的,而根节点自己就带 .md-preview,
   `.preview-markdown[data-v-*]` 的特异性高于 `.md-preview`,一旦在这里写 background/color
   就会把主题的底色盖成纯白 —— 与设置页的主题预览卡片对不上(暗色主题下尤其明显)。 */
.preview-markdown {
  flex: 1;
  width: 100%;
  height: 100%;
  overflow: auto;
}

.preview-mindmap {
  flex: 1;
  width: 100%;
  height: 100%;
  overflow: hidden;
  background: var(--bg-container, #ffffff);
  display: flex;
  flex-direction: column;
}

.mindmap-toggle-btn.disabled {
  opacity: 0.45;
  cursor: not-allowed;
}
.mindmap-toggle-btn.active {
  /* Override accent for mindmap so it reads as a separate mode */
  background: linear-gradient(180deg, #6366f1 0%, #4f46e5 100%);
  color: #fff;
  border-color: #4f46e5;
}

.preview-image-wrap {
  flex: 1;
  overflow: auto;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 16px;
  background: var(--bg-container);
}

.preview-image-wrap img {
  max-width: 100%;
  max-height: 100%;
  object-fit: contain;
  border-radius: var(--radius-base);
  box-shadow: 0 2px 12px rgba(0, 0, 0, 0.2);
}

/* ── tabs 右侧预览按钮 ─────────────────────── */

.preview-toggle-btn {
  display: flex;
  align-items: center;
  gap: 5px;
  height: 34px;
  padding: 0 10px;
  border: none;
  background: none;
  cursor: pointer;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  white-space: nowrap;
  transition: background var(--transition-fast), color var(--transition-fast);
  flex-shrink: 0;
}

.preview-toggle-btn:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.preview-toggle-btn.active {
  color: var(--color-primary);
  background: var(--tint-primary-08);
}

/* ── sidebar header actions ─────────────────── */
.sidebar-actions {
  display: flex;
  align-items: center;
  gap: 2px;
}

/* ── 内联输入框 ─────────────────────────────── */
.tree-inline-input-row {
  cursor: default;
  background: var(--bg-hover);
}

.tree-inline-input {
  flex: 1;
  min-width: 0;
  height: 20px;
  font-size: var(--font-size-mid);
  background: var(--bg-container);
  border: 1px solid var(--color-primary);
  border-radius: var(--radius-base);
  color: var(--text-primary);
  padding: 0 5px;
  outline: none;
  font-family: inherit;
}

/* ── 右键菜单 ────────────────────────────────── */
.ctx-menu {
  position: fixed;
  z-index: var(--z-menu-float);
  /* 使用容器背景而非面板背景:深色主题下 --bg-panel 是半透明 rgba,
     会导致右键菜单"通透",文字与底层内容重叠看不清。 */
  background: var(--bg-container);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  padding: 4px;
  min-width: 160px;
  user-select: none;
}

.ctx-menu-icon {
  width: 13px;
  height: 13px;
  flex-shrink: 0;
}

.ctx-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  background: none;
  border: none;
  border-radius: var(--radius-base);
  cursor: pointer;
  font-size: var(--font-size-mid);
  color: var(--text-primary);
  text-align: left;
  transition: background var(--transition-fast);
}

.ctx-menu-item:hover {
  background: var(--bg-hover);
}

.ctx-menu-item--danger {
  color: var(--color-danger-dark);
}

.ctx-menu-item--danger:hover {
  background: rgba(239, 68, 68, 0.1);
}

.ctx-menu-item--disabled,
.ctx-menu-item--disabled:hover {
  background: none;
  color: var(--text-primary);
  opacity: var(--disabled-opacity);
  cursor: default;
}

.tab-ctx-menu {
  min-width: 190px;
}

.ctx-menu-sep {
  height: 1px;
  background: var(--border-color);
  margin: 4px 2px;
}
</style>

<style>
/* el-popover 弹层 teleport 到 body，scoped 选择器命不中 popper 外层 */
.md-copy-popover {
  padding: 4px !important;
  border-radius: var(--radius-md) !important;
  border: 1px solid var(--border-color) !important;
  background: var(--bg-container) !important;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35) !important;
}
</style>
