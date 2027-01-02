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
import { ref, onMounted, computed, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { RotateCw as Refresh, FileText as Document, ArrowUp, ArrowDown, Lock, LockOpen as Unlock, Info as InfoFilled, TriangleAlert as WarningFilled, LoaderCircle as Loading, Folder, GitPullRequest, GitPullRequestDraft, CloudDownload, ListChecks } from 'kubai-icons-vue/line'
import TreeIcon from '@/components/icons/TreeIcon.vue'
import IconButton from '@/components/IconButton.vue'
import ListIcon from '@/components/icons/ListIcon.vue'
import { useGitStore, DEFAULT_INITIAL_COMMIT_MESSAGE, buildInitialCommitGitignoreRules } from '@stores/gitStore'
import { useConfigStore } from '@stores/configStore'
import { useToolsStore } from '@stores/toolsStore'
import { isFilePathLocked } from '@/utils/fileLock'
import FileDiffViewer from '@components/FileDiffViewer.vue'
import CommonDialog from '@components/CommonDialog.vue'
import VirtualFileList from '@/components/VirtualFileList.vue'
import VirtualFileTree from '@/components/VirtualFileTree.vue'
import { buildListRows, type FileGroupKey } from '@/utils/fileListRows'
import { buildTreeRows } from '@/utils/fileTreeRows'
import { isImageFile } from '@/utils/fileKind'
import NpmScriptsPanel from '@components/NpmScriptsPanel.vue'
import ProjectStartupAiPanel from '@components/ProjectStartupAiPanel.vue'
import StashChangesButton from '@/components/buttons/StashChangesButton.vue'
import StashListButton from '@/components/buttons/StashListButton.vue'
import StashSelectedFilesButton from '@/components/buttons/StashSelectedFilesButton.vue'
import MergeBranchButton from '@/components/buttons/MergeBranchButton.vue'
import UnstageAllButton from '@/components/buttons/UnstageAllButton.vue'
import ResetToRemoteButton from '@/components/buttons/ResetToRemoteButton.vue'
import DiscardAllChangesButton from '@/components/buttons/DiscardAllChangesButton.vue'
import GitOperationsButton from '@/components/buttons/GitOperationsButton.vue'
import { buildFileTree, mergeTreeExpandState, toggleNodeExpanded, type TreeNode } from '@/utils/fileTree'

// 定义props
const props = defineProps({
  initialDirectory: {
    type: String,
    default: ''
  }
})

const gitStore = useGitStore()
const configStore = useConfigStore()
const toolsStore = useToolsStore()
const isRefreshing = computed(() => gitStore.isLoadingStatus)
const selectedFile = ref('')
const diffContent = ref('')
const diffStats = ref<{added: number, deleted: number} | null>(null)
const diffDialogVisible = ref(false)
const isLoadingDiff = ref(false)
// 添加当前文件索引
const currentFileIndex = ref(-1)

type DiffViewMode = 'diff' | 'compare'
const diffViewMode = ref<DiffViewMode>('compare')
const compareOriginal = ref('')
const compareModified = ref('')

// 每个文件的锁定/解锁加载状态
const lockingFiles = ref<Record<string, boolean>>({})
function isLocking(filePath: string) {
  return !!lockingFiles.value[filePath]
}

// npm脚本面板状态（已移至面板内部）

// 文件选择状态 — 已迁移到 gitStore，便于 StageButton 等其它组件读取
const selectedFiles = computed<Set<string>>(() => gitStore.selectedFiles)
const isSelectionMode = computed<boolean>(() => gitStore.isSelectionMode)

// 切换选择模式
function toggleSelectionMode() {
  const entering = !gitStore.isSelectionMode
  // 树状视图没有复选框：进入选择模式时自动切回列表视图，保证勾选可见
  if (entering && viewMode.value === 'tree') {
    viewMode.value = 'list'
  }
  gitStore.toggleSelectionMode()
}

// 切换文件视图：选择模式只在列表视图提供复选框，切到树状时保持列表视图
function setViewMode(mode: 'list' | 'tree') {
  if (mode === 'tree' && gitStore.isSelectionMode) {
    return
  }
  viewMode.value = mode
}

// 切换文件选择状态
function toggleFileSelection(filePath: string) {
  gitStore.toggleFileSelection(filePath)
}

// 全选/取消全选
function toggleSelectAll() {
  if (gitStore.selectedFiles.size === gitStore.fileList.length) {
    gitStore.clearSelection()
  } else {
    gitStore.selectAllFiles()
  }
}

// 检查文件是否被选中
function isFileSelected(filePath: string): boolean {
  return gitStore.selectedFiles.has(filePath)
}

// 计算选中的文件列表
const selectedFilesList = computed(() => {
  return Array.from(gitStore.selectedFiles)
})

// 为FileDiffViewer组件准备数据
const gitFilesForViewer = computed(() => {
  return gitStore.fileList.map(file => ({
    path: file.path,
    name: file.path.split('/').pop() || file.path,
    type: file.type,
    locked: isFileLocked(file.path)
  }))
})

// 处理FileDiffViewer组件的文件选择
async function handleGitFileSelect(filePath: string) {
  if (diffViewMode.value === 'compare') {
    await getFileCompare(filePath)
  } else {
    await getFileDiff(filePath)
  }
}

// 处理打开文件
async function handleOpenFile(filePath: string, context: string) {
  try {
    const response = await fetch('/api/open-file', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filePath,
        context
      })
    });
    
    const result = await response.json();
    
    if (result.success) {
      ElMessage.success(result.message);
    } else {
      ElMessage.error(result.error || $t('@13D1C:打开文件失败'));
    }
  } catch (error) {
    ElMessage.error(`${$t('@13D1C:打开文件失败: ')}${(error as Error).message}`);
  }
}

// 处理用VSCode打开文件
async function handleOpenWithVSCode(filePath: string, context: string) {
  try {
    const response = await fetch('/api/open-with-vscode', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        filePath,
        context
      })
    });
    
    const result = await response.json();
    
    if (result.success) {
      ElMessage.success(result.message);
    } else {
      ElMessage.error(result.error || $t('@13D1C:用VSCode打开文件失败'));
    }
  } catch (error) {
    ElMessage.error(`${$t('@13D1C:用VSCode打开文件失败: ')}${(error as Error).message}`);
  }
}

// 在内置编辑器(Monaco)中打开文件
// FileDiffViewer emit 'open-in-editor' → App.vue 切到 editor 视图 → EditorView 调 openFile
function handleOpenInEditor(filePath: string, _context: string) {
  console.log('[debug-open-in-editor] GitStatus handleOpenInEditor dispatching, filePath=', filePath)
  // 关闭文件差异弹窗,免得切到编辑器后还被弹窗盖着看不到
  diffDialogVisible.value = false
  window.dispatchEvent(new CustomEvent('zen-gitsync:open-file-in-editor', {
    detail: { filePath }
  }))
}
// 锁定文件对话框状态
const showLockedFilesDialog = ref(false)
// 添加文件组折叠状态
const collapsedGroups = ref<Record<'staged' | 'unstaged' | 'untracked' | 'conflicted' | 'intent-to-add', boolean>>({
  staged: false,    // 已暂存的更改
  unstaged: false,  // 未暂存的更改
  untracked: false, // 未跟踪的文件
  conflicted: false, // 冲突文件
  'intent-to-add': false, // 已声明添加（待暂存）: git add -N 的产物
})
// 视图模式：列表或树状（从 configStore.ui.fileListViewMode 读取）
// 该值持久化到 ~/.zen-gitsync/config.json（之前在 localStorage，因随机端口启动失效）
const viewMode = computed<'list' | 'tree'>({
  get: () => configStore.ui.fileListViewMode,
  set: (v) => { configStore.ui.fileListViewMode = v }
});

// 列表视图的分组标题（顺序与 utils/fileListRows.ts 的 GROUP_ORDER 对应）
const groupTitles = computed<Record<FileGroupKey, string>>(() => ({
  conflicted: $t('@13D1C:冲突文件'),
  staged: $t('@13D1C:已暂存的更改'),
  unstaged: $t('@13D1C:未暂存的更改'),
  'intent-to-add': $t('@13D1C:已声明添加（待暂存）'),
  untracked: $t('@13D1C:未跟踪的文件'),
}));

// 列表视图的行数组（分组标题 + 未折叠分组的文件），交给 VirtualFileList 虚拟滚动。
// 原实现是 5 个 FileGroup 各自全量 v-for，5000+ 文件时首帧 ~11s、刷新重渲染 ~2.8s。
const listRows = computed(() => buildListRows(gitStore.fileList, collapsedGroups.value, groupTitles.value));

const currentDirectory = ref(props.initialDirectory || '');
// 状态读取三态：失败 / 加载中 / 已确认无变更（undefined 视为兼容旧 mock 的 success）
const statusLoadState = computed<'idle' | 'loading' | 'success' | 'error'>(() => {
  return (gitStore.statusLoadState as any) ?? 'success'
})
const lastStatusError = computed<string>(() => {
  return (gitStore.lastStatusError as any) || ''
})
async function loadStatus() {
  try {
    // 如果没有初始目录，才需要请求当前目录
    if (!currentDirectory.value) {
      const responseDir = await fetch('/api/current_directory')
      const dirData = await responseDir.json()
      currentDirectory.value = dirData.directory || $t('@13D1C:未知目录')
    }
    // 如果不是Git仓库，直接显示提示并返回
    if (!gitStore.isGitRepo) {
      return
    }

    // 使用gitStore获取Git状态（只获取文件状态）
    const ok = await gitStore.fetchStatus()

    // 分支状态(ahead/behind/upstream)由 App.vue onMounted 的 getBranchStatus(true) 强制刷新过,
    // 这里不再重复调用 —— 之前重复 fetch 会被启动期的 bootFetch (git fetch --all) 阻塞,
    // 实测多耗 3s+,且数据无变化(性能修复)。

    // 读取失败时绝不提示「Git 状态已刷新」
    if (ok === false) {
      return
    }

    ElMessage({
      message: $t('@13D1C:Git 状态已刷新'),
      type: 'success',
      // 默认 top:20 正好压在顶栏的目录胶囊和工具入口上；这条提示是高频动作
      // （每次刷新都来一次），把它挪到顶栏下面，别挡手。
      offset: 72,
    })
  } catch (error) {
    ElMessage({
      message: '刷新失败: ' + (error as Error).message,
      type: 'error',
    })
  }
}

function retryLoadStatus() {
  void loadStatus()
}

// 解锁单个文件（带确认）
async function confirmUnlockFile(filePath: string) {
  try {
    await ElMessageBox.confirm(
      `确认解锁该文件？\n${filePath}`,
      $t('@13D1C:确认解锁'),
      {
        type: 'warning',
        confirmButtonText: $t('@13D1C:解锁'),
        cancelButtonText: $t('@13D1C:取消'),
      }
    )
    await configStore.unlockFile(filePath)
  } catch (e) {
    // 用户取消
  }
}

// 解锁全部锁定文件（带确认）
async function confirmUnlockAll() {
  if (!configStore.lockedFiles.length) return
  try {
    await ElMessageBox.confirm(
      `${$t('@13D1C:确认解锁所有已锁定文件？共 ')}${configStore.lockedFiles.length}${$t('@13D1C: 个。')}`,
      $t('@13D1C:清空全部锁定'),
      {
        type: 'warning',
        confirmButtonText: $t('@13D1C:全部解锁'),
        cancelButtonText: $t('@13D1C:取消'),
      }
    )
    // 复制数组，防止过程中列表变化
    const files = [...configStore.lockedFiles]
    await Promise.all(files.map(f => configStore.unlockFile(f)))
    await configStore.loadLockedFiles()
    ElMessage.success($t('@13D1C:已清空所有文件锁定'))
  } catch (e) {
    // 用户取消
  }
}



// 获取文件差异
async function getFileDiff(filePath: string) {
  try {
    isLoadingDiff.value = true
    // 先清空之前的内容
    diffContent.value = ''
    compareOriginal.value = ''
    compareModified.value = ''
    diffStats.value = null
    selectedFile.value = filePath
    // 设置当前文件索引
    currentFileIndex.value = gitStore.fileList.findIndex(file => file.path === filePath)
    
    // 获取当前文件的状态类型
    const currentFile = gitStore.fileList[currentFileIndex.value]

    // 对图片文件：清空 diff 内容，FileDiffViewer 会检测 isImage 显示图片预览
    if (isImageFile(filePath)) {
      diffContent.value = ''
      diffStats.value = null
      return
    }

    // 对未跟踪文件特殊处理
    if (currentFile && currentFile.type === 'untracked') {
      try {
        // 获取未跟踪文件的内容
        const response = await fetch(`/api/file-content?file=${encodeURIComponent(filePath)}`)
        const data = await response.json()
        
        if (data.success && data.content) {
          // 构建一个类似diff的格式来显示新文件内容
          diffContent.value = `diff --git a/${filePath} b/${filePath}\n` +
            `${$t('@13D1C:新文件: ')}${filePath}\n` +
            `--- /dev/null\n` +
            `+++ b/${filePath}\n` +
            `@@ -0,0 +1,${data.content.split('\n').length} @@\n` +
            data.content.split('\n').map((line: string) => `+${line}`).join('\n')
        } else {
          diffContent.value = '这是一个新文件，尚未被Git跟踪。\n添加到暂存区后可以提交该文件。'
        }
      } catch (error) {
        console.error('获取未跟踪文件内容失败:', error)
        diffContent.value = '这是一个新文件，尚未被Git跟踪。\n添加到暂存区后可以提交该文件。'
      }
    } else if (currentFile && currentFile.type === 'added') {
      // 对于已暂存的文件，使用 diff --cached 获取差异
      const response = await fetch(`/api/diff-cached?file=${encodeURIComponent(filePath)}`)
      const data = await response.json()
      diffContent.value = data.diff || $t('@13D1C:没有变更')
      diffStats.value = data.stats || null
    } else {
      // 对于未暂存的文件，获取常规差异
      const response = await fetch(`/api/diff?file=${encodeURIComponent(filePath)}`)
      const data = await response.json()
      diffContent.value = data.diff || $t('@13D1C:没有变更')
      diffStats.value = data.stats || null
    }
  } catch (error) {
    ElMessage({
      message: '获取文件差异失败: ' + (error as Error).message,
      type: 'error',
    })
    diffContent.value = '获取差异失败: ' + (error as Error).message
  } finally {
    isLoadingDiff.value = false
  }
}

async function fetchGitFileContent(filePath: string, rev: 'HEAD' | ':') {
  const response = await fetch(`/api/git-file-content?rev=${encodeURIComponent(rev)}&file=${encodeURIComponent(filePath)}`)
  const data = await response.json()
  if (data && data.success) {
    // 如果文件在指定 rev 中不存在，返回特殊标记（含 notFound 信息）
    if (data.notFound) return '\x00NOT_FOUND\x00'
    return data.content || ''
  }
  return data?.error ? `⚠️ ${data.error}` : ''
}

/** 检查 fetchGitFileContent 的返回值是否表示 "文件在 git 历史中不存在" */
function isContentNotFound(content: string): boolean {
  return content === '\x00NOT_FOUND\x00'
}

async function fetchWorkspaceFileContent(filePath: string) {
  const response = await fetch(`/api/file-content?file=${encodeURIComponent(filePath)}`)
  const data = await response.json()
  if (data && data.success) return data.content || ''
  return data?.error ? `⚠️ ${data.error}` : ''
}

async function getFileCompare(filePath: string) {
  try {
    isLoadingDiff.value = true
    diffContent.value = ''
    diffStats.value = null
    selectedFile.value = filePath
    currentFileIndex.value = gitStore.fileList.findIndex(file => file.path === filePath)
    const currentFile = gitStore.fileList[currentFileIndex.value]

    // untracked: 尝试获取 index(:) 作为 old，没有则用空；new=工作区
    if (currentFile && currentFile.type === 'untracked') {
      // 对于 untracked 文件，尝试从暂存区获取（如果已被 git add 过）
      const stagedContent = await fetchGitFileContent(filePath, ':')
      // 如果暂存区有内容（不是 notFound），用它作为 original；否则留空
      compareOriginal.value = isContentNotFound(stagedContent) ? '' : stagedContent
      compareModified.value = await fetchWorkspaceFileContent(filePath)
      return
    }

    // deleted: old=HEAD, new为空
    if (currentFile && currentFile.type === 'deleted') {
      compareOriginal.value = await fetchGitFileContent(filePath, 'HEAD')
      compareModified.value = ''
      return
    }

    // added(已暂存的更改):
    //   对新增文件 index 中可能是空 blob(例如 git add 之后又修改了文件),
    //   此时拿 index 作 modified 会让 diff 看起来"空",无法反映实际将提交的变更。
    //   改为: modified 拿工作区内容(用户即将提交的最终内容),
    //   original 拿 HEAD(新增文件不存在则为空)。
    if (currentFile && currentFile.type === 'added') {
      const oldText = await fetchGitFileContent(filePath, 'HEAD')
      compareOriginal.value = isContentNotFound(oldText) ? '' : oldText
      compareModified.value = await fetchWorkspaceFileContent(filePath)
      return
    }

    // 其他：
    // - 未暂存修改：old=HEAD, new=工作区
    // - 已暂存修改：old=HEAD, new=index(:)
    const isStaged = currentFile && (currentFile.type === 'staged' || currentFile.type === 'modified-staged' || currentFile.type === 'added')
    const headContent = await fetchGitFileContent(filePath, 'HEAD')

    // 如果 HEAD 返回 notFound，说明该文件在 git 历史中从未存在过
    // 尝试用暂存区内容作为 original（如果有的话），否则留空（这是正确行为：新文件确实没有旧版本）
    if (isContentNotFound(headContent)) {
      const possibleStaged = isStaged ? await fetchGitFileContent(filePath, ':') : ''
      compareOriginal.value = isContentNotFound(possibleStaged) ? '' : possibleStaged
    } else {
      compareOriginal.value = headContent
    }

    compareModified.value = isStaged
      ? await fetchGitFileContent(filePath, ':')
      : await fetchWorkspaceFileContent(filePath)
  } finally {
    isLoadingDiff.value = false
  }
}




// 处理文件点击
function handleFileClick(file: {path: string, type: string}) {
  // 打开差异对话框，然后获取首个文件的差异
  diffDialogVisible.value = true
  diffViewMode.value = 'compare'
  // 如果有文件列表，默认选中点击的文件，否则选中第一个
  if (gitStore.fileList.length > 0) {
    const targetFile = gitStore.fileList.find(f => f.path === file.path) || gitStore.fileList[0]
    getFileCompare(targetFile.path)
  }
}

function showDiffOnly() {
  diffViewMode.value = 'diff'
  if (selectedFile.value) void getFileDiff(selectedFile.value)
}

function showFullCompare() {
  diffViewMode.value = 'compare'
  if (selectedFile.value) void getFileCompare(selectedFile.value)
}

async function copyCurrentFileDiff() {
  if (!selectedFile.value) {
    ElMessage.warning($t('@13D1C:没有变更'))
    return
  }
  let content = diffContent.value
  if (!content) {
    // 比较模式下 diffContent 为空，按需获取 diff
    try {
      const currentFile = gitStore.fileList.find(f => f.path === selectedFile.value)
      if (currentFile?.type === 'added') {
        const response = await fetch(`/api/diff-cached?file=${encodeURIComponent(selectedFile.value)}`)
        const data = await response.json()
        content = data.diff || ''
      } else if (currentFile?.type !== 'untracked') {
        const response = await fetch(`/api/diff?file=${encodeURIComponent(selectedFile.value)}`)
        const data = await response.json()
        content = data.diff || ''
      }
    } catch {
      // ignore
    }
  }
  if (!content) {
    ElMessage.warning($t('@13D1C:没有变更'))
    return
  }
  navigator.clipboard.writeText(content)
    .then(() => {
      ElMessage.success($t('@13D1C:差异已复制到剪贴板'))
    })
    .catch(() => {
      ElMessage.error($t('@13D1C:复制失败'))
    })
}

// 暂存单个文件
async function stageFile(filePath: string) {
  await gitStore.addFileToStage(filePath)
}

// 取消暂存单个文件
async function unstageFile(filePath: string) {
  await gitStore.unstageFile(filePath)
}

// 刷新Git状态的方法（包含分支领先/落后信息，强制刷新绕过缓存）
async function refreshStatus() {
  try {
    if (!gitStore.isGitRepo) return
    // 走 store 的同一个入口：文件状态 + 分支上下游（force=true 绕过后端 5s 缓存）；
    // 工作区状态和刷新前不同时，右侧提交历史会跟着重拉 —— 与聚焦刷新行为一致，
    // 不然"手动刷新了状态、右侧 log 还是旧的"会很误导
    await gitStore.refreshStatusOnFocus(true)
    ElMessage.success({ message: $t('@13D1C:Git 状态已刷新'), offset: 72 })
  } catch (error) {
    ElMessage.error(`${$t('@13D1C:刷新失败: ')}${(error as Error).message}`)
  }
}

// git fetch --all:拉取所有远程信息,只更新远端引用不合并/变基到本地
// 用于在不动工作区的前提下,查看 ahead/behind 与右侧提交历史是否需要拉取
async function handleFetchAll() {
  if (gitStore.isGitFetching) return
  await gitStore.gitFetchAll()
}

// Pull 错误弹窗
const pullErrorDialogVisible = ref(false)
const pullErrorInfo = ref({ needsMerge: false, error: '', fullError: '', pullOutput: '' })

// Stash Pull Pop 操作状态
const isStashPulling = ref(false)

// 添加git pull操作方法
async function handleGitPull() {
  try {
    // 使用store中的状态变量，而不是本地变量
    const result = await gitStore.gitPull()
    if (result.success) {
      // 刷新Git状态
      await loadStatus()
    } else {
      // 弹窗展示完整错误信息
      pullErrorInfo.value = {
        needsMerge: result.needsMerge,
        error: result.error,
        fullError: result.fullError,
        pullOutput: result.pullOutput
      }
      pullErrorDialogVisible.value = true
    }
  } catch (error) {
    console.error('拉取操作发生错误:', error)
  }
}

// Stash → Pull → Stash Pop 一键操作
async function handleStashPullPop() {
  if (isStashPulling.value) return
  isStashPulling.value = true
  try {
    // 1. stash 储藏当前更改（不排除锁定文件）
    const stashOk = await gitStore.saveStash(undefined, false, false)
    if (!stashOk) {
      isStashPulling.value = false
      return
    }

    // 2. git pull
    const pullResult = await gitStore.gitPull()

    // 3. stash pop 还原储藏（无论 pull 是否成功都要还原）
    await gitStore.applyStash('stash@{0}', true)

    if (!pullResult.success) {
      pullErrorInfo.value = {
        needsMerge: pullResult.needsMerge,
        error: pullResult.error,
        fullError: pullResult.fullError,
        pullOutput: pullResult.pullOutput
      }
      pullErrorDialogVisible.value = true
      return
    }

    await loadStatus()
  } catch (error) {
    console.error('Stash Pull Pop 操作发生错误:', error)
  } finally {
    isStashPulling.value = false
  }
}

// 添加git fetch --all操作方法（已禁用）
// async function handleGitFetchAll() {
//   try {
//     // 使用store中的状态变量，而不是本地变量
//     await gitStore.gitFetchAll()
//     // 刷新Git状态
//     await loadStatus()
//   } catch (error) {
//     // 错误处理已经在store中完成
//     console.error('获取远程分支信息操作发生错误:', error)
//   }
// }

// 一键设置上游并推送
const isSettingUpstream = ref(false)
// 推送失败就地展示(主因 + 可折叠的原始 git 输出),不再只弹口令或冒成全站断网
const upstreamActionError = ref<{ message: string; detail: string } | null>(null)

// 添加远程仓库
const newRemoteUrl = ref('')
const isAddingRemote = ref(false)
// 紧凑行式提示默认只露摘要,点击展开后才露出远程地址输入框
const noRemoteExpanded = ref(false)
async function addRemoteAndSetUpstream() {
  if (!newRemoteUrl.value.trim()) {
    ElMessage.warning($t('@13D1C:请输入远程仓库地址'))
    return
  }
  isAddingRemote.value = true
  try {
    const ok = await gitStore.addRemote(newRemoteUrl.value.trim())
    if (ok) {
      ElMessage.success($t('@13D1C:已添加远程仓库'))
      newRemoteUrl.value = ''
      // 本地无提交且远程已有提交时,自动检出远程默认分支并建跟踪
      await gitStore.attachRemoteBranch()
    }
  } finally {
    isAddingRemote.value = false
  }
}

// 非 Git 仓库空态下的"打开其他目录"按钮:复用 DirectorySelector 顶部唯一的目录切换弹窗
// 通过全局事件通知它打开,避免在 GitStatus 再造一份。
function openDirectoryDialog() {
  window.dispatchEvent(new CustomEvent('zen-gitsync:open-directory-dialog'))
}

// 初始化Git仓库
const isInitializingRepo = ref(false)

// "初始化并提交"的规模确认。
//
// 背景:一键初始化会对整个目录 git add . ,漏了 .gitignore 时 node_modules /
// dist 会被整体写进首个提交,一旦 push 就只能重写历史才清得掉。所以
// gitStore.createInitialCommit 在规模可疑时会返回 confirm-required 而不提交,
// 由这里把明细摊开让用户选:取消 / 仍要提交 / 补充 .gitignore 后提交。
//
// 用 Promise 把弹窗包成可 await 的,避免把 initGitRepo 拆成一串回调。
type InitScopeDecision = 'cancel' | 'force' | 'gitignore'
const initScopeDialogVisible = ref(false)
let resolveInitScopeDecision: ((decision: InitScopeDecision) => void) | null = null

function askInitScopeDecision(): Promise<InitScopeDecision> {
  initScopeDialogVisible.value = true
  return new Promise<InitScopeDecision>((resolve) => {
    resolveInitScopeDecision = resolve
  })
}

function decideInitScope(decision: InitScopeDecision) {
  // 先取走 resolver 再关弹窗:关闭会触发 CommonDialog 的 @close,而 @close 也会
  // 调 decideInitScope('cancel')。先把 resolver 置空,后面那次调用就是纯 no-op,
  // 不会覆盖用户的选择,也不会让 Promise 悬着。
  const resolve = resolveInitScopeDecision
  resolveInitScopeDecision = null
  initScopeDialogVisible.value = false
  resolve?.(decision)
}

// 确认框要展示的明细。取自 store 里最近一次预检结果,
// 用 computed 包一层(而不是在模板里直接解构可选链),避免模板侧的类型告警。
const initScopeTotal = computed(() => gitStore.initialCommitScope?.total ?? 0)
const initScopeGenerated = computed(() => gitStore.initialCommitScope?.generated ?? [])
const initScopeTopDirs = computed(() => gitStore.initialCommitScope?.topDirs ?? [])

// "最近项目"列表已抽出为独立组件 @/components/RecentProjectsList.vue
// 在 App.vue 中间空态(非 git 仓库时)和原本的 Git 仓库初始化卡片一起展示
async function initGitRepo() {
  isInitializingRepo.value = true
  try {
    const ok = await gitStore.gitInit()
    if (ok) {
      ElMessage.success($t('@13D1C:Git仓库初始化成功'))
      if (newRemoteUrl.value.trim()) {
        const remoteOk = await gitStore.addRemote(newRemoteUrl.value.trim())
        if (remoteOk) {
          // 远程已有提交时自动检出默认分支并建跟踪;远程为空则提示后走
          // "提交首个 commit → 自动 push -u" 流程(见 gitStore.commitChanges)
          await gitStore.attachRemoteBranch()
        }
        newRemoteUrl.value = ''
      }
      await loadStatus()
      // 初始化前加载的分支/历史等状态是陈旧的(底部"当前目录不是Git仓库"、
      // 头部"未知当前分支"),这里强制刷新一遍
      await gitStore.getCurrentBranch(true)
      await gitStore.getAllBranches()
      await gitStore.getBranchStatus(true)
      await gitStore.fetchLog(false)

      // 一步到位:暂存全部文件并创建首次提交。
      // 暂存区为空(空目录 / 文件全被 .gitignore 忽略)时 store 内部会跳过并返回
      // skipped-no-files,由这里提示;配置了远程时 commitChanges 内部会自动接着
      // push -u 建上游,所以"初始化 → 提交 → 推送"一次点击就全部走完。
      // 必须放在 fetchLog 之后:createInitialCommit 用 log 是否为空判断当前是否
      // 已有提交,用来防御"目录已被外部 git init"的并发场景。
      let initCommitResult = await gitStore.createInitialCommit()

      // 待提交规模可疑(疑似漏了 .gitignore):先把"要提交什么"给用户看清楚。
      // 这里必须发生在 addAllToStage 之前,否则文件已经进了 Git 历史。
      if (initCommitResult === 'confirm-required') {
        const decision = await askInitScopeDecision()
        if (decision === 'cancel') {
          ElMessage.info($t('@13D1C:已取消首次提交，补充 .gitignore 后可以重新点击初始化'))
          return
        }
        if (decision === 'gitignore') {
          const totalBefore = gitStore.initialCommitScope?.total ?? 0
          // 规则 = 命中的生成目录 + 工具运行产物(.port),见 buildInitialCommitGitignoreRules
          const rules = buildInitialCommitGitignoreRules(gitStore.initialCommitScope)
          const ensured = await gitStore.ensureGitignore(rules)
          if (!ensured.ok) {
            // 写 .gitignore 失败就不继续提交 —— 否则等于把用户明确拒绝的文件
            // 又提了上去,比直接报错更糟
            ElMessage.error(`${$t('@13D1C:补充 .gitignore 失败: ')}${ensured.error || ''}`)
            return
          }
          // 刷新状态:被忽略的文件会从 fileList 里消失,再提交就只剩源码
          await loadStatus()
          const totalAfter = gitStore.inspectInitialCommitScope().total
          ElMessage.success($t('@13D1C:已补充 .gitignore，排除了 {removed} 个文件', {
            removed: Math.max(totalBefore - totalAfter, 0)
          }))
        }
        // 走到这里说明用户已明确要继续(主动选"仍要提交",或补完 .gitignore),
        // 带 force 放行预检
        initCommitResult = await gitStore.createInitialCommit(
          DEFAULT_INITIAL_COMMIT_MESSAGE,
          { force: true }
        )
      }

      if (initCommitResult === 'skipped-no-files') {
        ElMessage.info($t('@13D1C:目录中没有可提交的文件，已跳过首次提交'))
      }
    }
  } finally {
    isInitializingRepo.value = false
  }
}

// 当前发布目标远程（与 store 的发布提示共用同一套选择逻辑）
const publishTargetRemote = computed(() => {
  const name = gitStore.resolvePublishRemoteName?.() || ''
  return name
})

async function setUpstreamAndPush() {
  if (!gitStore.currentBranch) {
    ElMessage.warning($t('@13D1C:未知当前分支'))
    return
  }
  if (gitStore.currentBranch === 'HEAD') {
    ElMessage.warning($t('@13D1C:当前为 detached HEAD,无法设置上游分支'))
    return
  }
  upstreamActionError.value = null
  try {
    isSettingUpstream.value = true
    // 远程列表未加载时先拉取，再与提交成功提示走同一套远程选择逻辑
    if ((gitStore.remotes?.length ?? 0) === 0 && typeof gitStore.fetchRemotes === 'function') {
      try { await gitStore.fetchRemotes() } catch { /* ignore */ }
    }
    // 始终显式传 remote，避免服务端默认 origin 在仅配置 upstream 等场景选错
    const targetRemote = gitStore.resolvePublishRemoteName?.() || 'origin'
    const res = await fetch('/api/git/push-with-upstream', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ branch: gitStore.currentBranch, remote: targetRemote })
    })
    const data = await res.json().catch(() => ({}))
    if (res.ok && data.success) {
      ElMessage.success($t('@13D1C:已推送并设置上游分支'))
      // 刷新分支列表与当前分支，确保 footer 下拉实时更新
      await gitStore.getAllBranches()
      await gitStore.getCurrentBranch(true)
      await gitStore.getBranchStatus(true)
    } else {
      // 业务失败就地展示在提示行下方,原始输出收进「详情」;
      // 后端 400 NO_REMOTE / EMPTY_REPO 等都带明确中文原因。
      const fallback = data.errorCode === 'EMPTY_REPO'
        ? $t('@13D1C:当前仓库没有任何提交，请先暂存并提交至少一个文件后再推送。')
        : $t('@13D1C:设置上游失败')
      upstreamActionError.value = {
        message: data.error || fallback,
        detail: typeof data.details === 'string' ? data.details : ''
      }
    }
  } catch (e) {
    upstreamActionError.value = {
      message: `${$t('@13D1C:设置上游失败: ')}${(e as Error).message}`,
      detail: ''
    }
  } finally {
    isSettingUpstream.value = false
  }
}

// 添加撤回文件修改的方法
async function revertFileChanges(filePath: string) {
  try {
    // 请求用户确认
    await ElMessageBox.confirm(
      `${$t('@13D1C:确定要撤回文件 "')}${filePath}${$t('@13D1C:" 的所有修改吗？此操作无法撤销。')}`,
      $t('@13D1C:撤回修改'),
      {
        confirmButtonText: $t('@13D1C:确定'),
        cancelButtonText: $t('@13D1C:取消'),
        type: 'warning'
      }
    )
    
    // 发送请求到后端API
    const response = await fetch('/api/revert_file', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ filePath })
    })
    
    const result = await response.json()
    
    if (result.success) {
      ElMessage.success($t('@13D1C:已撤回文件修改'))
      // 刷新Git状态
      await loadStatus()
    } else {
      // 使用自定义错误信息，避免显示undefined
      ElMessage.error(result.error ? `${$t('@13D1C:撤回失败: ')}${result.error}` : $t('@13D1C:撤回文件修改失败，请重试'))
    }
  } catch (error) {
    // 用户取消操作不显示错误
    if ((error as any) === 'cancel' || (error as Error).message === 'cancel') {
      // 用户取消操作，不做任何处理，也不显示错误
      return
    }
    
    // 其他错误情况才显示错误消息
    // 避免显示undefined错误信息
    const errorMessage = (error as Error).message || $t('@13D1C:未知错误');
    if (errorMessage !== 'undefined') {
      ElMessage.error(`${$t('@13D1C:撤回文件修改失败: ')}${errorMessage}`)
    } else {
      ElMessage.error($t('@13D1C:撤回文件修改失败，请重试'))
    }
  }
}

// 提取文件名和目录
function getFileName(path: string): string {
  const parts = path.split('/')
  return parts[parts.length - 1]
}

function getFileDirectory(path: string): string {
  const parts = path.split('/')
  if (parts.length <= 1) return ''

  // 保留所有除最后一个部分的路径
  return parts.slice(0, -1).join('/')
}

// 检查文件是否被锁定(底层逻辑见 utils/fileLock.ts)
function isFileLocked(filePath: string): boolean {
  return isFilePathLocked(filePath, configStore.lockedFiles)
}

// 切换文件锁定状态
async function toggleFileLock(filePath: string) {
  if (lockingFiles.value[filePath]) return
  lockingFiles.value[filePath] = true
  try {
    const isLocked = isFilePathLocked(filePath, configStore.lockedFiles)
    if (isLocked) {
      await configStore.unlockFile(filePath)
    } else {
      await configStore.lockFile(filePath)
    }
  } finally {
    // 使用 nextTick 也可，但这里直接清理状态
    delete lockingFiles.value[filePath]
  }
}

// 切换文件组的折叠状态
function toggleGroupCollapse(groupType: 'staged' | 'unstaged' | 'untracked' | 'conflicted' | 'intent-to-add') {
  collapsedGroups.value[groupType] = !collapsedGroups.value[groupType]
}

// 树状视图数据（使用ref保持展开状态）
const conflictedTreeData = ref<TreeNode[]>([]);
const stagedTreeData = ref<TreeNode[]>([]);
const unstagedTreeData = ref<TreeNode[]>([]);
const intentToAddTreeData = ref<TreeNode[]>([]);
const untrackedTreeData = ref<TreeNode[]>([]);

// 更新树状视图数据
function updateTreeData() {
  // 冲突文件（优先级最高）
  const conflictedFiles = gitStore.fileList.filter(f => f.type === 'conflicted').map(file => ({
    path: file.path,
    type: file.type,
    locked: isFileLocked(file.path)
  }));
  const newConflictedTree = buildFileTree(conflictedFiles);
  if (conflictedTreeData.value.length > 0) {
    mergeTreeExpandState(newConflictedTree, conflictedTreeData.value);
  }
  conflictedTreeData.value = newConflictedTree;
  
  // 已暂存
  const stagedFiles = gitStore.fileList.filter(f => f.type === 'added').map(file => ({
    path: file.path,
    type: file.type,
    locked: isFileLocked(file.path)
  }));
  const newStagedTree = buildFileTree(stagedFiles);
  if (stagedTreeData.value.length > 0) {
    mergeTreeExpandState(newStagedTree, stagedTreeData.value);
  }
  stagedTreeData.value = newStagedTree;
  
  // 未暂存
  const unstagedFiles = gitStore.fileList.filter(f => f.type === 'modified' || f.type === 'deleted').map(file => ({
    path: file.path,
    type: file.type,
    locked: isFileLocked(file.path)
  }));
  const newUnstagedTree = buildFileTree(unstagedFiles);
  if (unstagedTreeData.value.length > 0) {
    mergeTreeExpandState(newUnstagedTree, unstagedTreeData.value);
  }
  unstagedTreeData.value = newUnstagedTree;
  
  // 未跟踪
  const untrackedFiles = gitStore.fileList.filter(f => f.type === 'untracked').map(file => ({
    path: file.path,
    type: file.type,
    locked: isFileLocked(file.path)
  }));
  const newUntrackedTree = buildFileTree(untrackedFiles);
  if (untrackedTreeData.value.length > 0) {
    mergeTreeExpandState(newUntrackedTree, untrackedTreeData.value);
  }
  untrackedTreeData.value = newUntrackedTree;

  // 已声明添加（git add -N）：独立分组,不会被算进已暂存
  const intentToAddFiles = gitStore.fileList.filter(f => f.type === 'intent-to-add').map(file => ({
    path: file.path,
    type: file.type,
    locked: isFileLocked(file.path)
  }));
  const newIntentToAddTree = buildFileTree(intentToAddFiles);
  if (intentToAddTreeData.value.length > 0) {
    mergeTreeExpandState(newIntentToAddTree, intentToAddTreeData.value);
  }
  intentToAddTreeData.value = newIntentToAddTree;
}

// 监听文件列表变化，更新树数据
watch(() => gitStore.fileList, () => {
  if (viewMode.value === 'tree') {
    updateTreeData();
  }
}, { deep: true });

// 监听视图模式变化，切换到树视图时初始化数据
// 持久化由 configStore 的 watch(ui.value.fileListViewMode) 自动处理
// 保留自定义事件作为冗余通知通道（防其他未直接绑 store 的组件）
watch(viewMode, (newMode) => {
  if (newMode === 'tree' && gitStore.isSelectionMode) {
    // 选择模式没有树形复选框，切树状时回退列表，避免勾选状态不可见
    viewMode.value = 'list';
    return;
  }
  if (newMode === 'tree') {
    updateTreeData();
  }
  // 触发自定义事件，通知其他视图模式已变化
  window.dispatchEvent(new CustomEvent('file-list-view-mode-change', {
    detail: { mode: newMode }
  }));
});

// 选择模式开启时（无论入口在哪）都保证停在列表视图，勾选状态始终可见可控
watch(() => gitStore.isSelectionMode, (on) => {
  if (on && viewMode.value === 'tree') {
    viewMode.value = 'list';
  }
});

// 各分组的文件数（树状视图标题行的角标用）。一次遍历算完，别在 computed 里做 5 次 filter。
const groupCounts = computed<Record<FileGroupKey, number>>(() => {
  const counts: Record<FileGroupKey, number> = {
    conflicted: 0, staged: 0, unstaged: 0, 'intent-to-add': 0, untracked: 0,
  };
  for (const f of gitStore.fileList) {
    if (f.type === 'conflicted') counts.conflicted++;
    else if (f.type === 'added') counts.staged++;
    else if (f.type === 'modified' || f.type === 'deleted') counts.unstaged++;
    else if (f.type === 'intent-to-add') counts['intent-to-add']++;
    else if (f.type === 'untracked') counts.untracked++;
  }
  return counts;
});

// 树状视图的行数组：分组标题 + 各分组里「可见的」节点（折叠目录的子节点不进数组）。
// 原实现是 FileTreeView → TreeNodeItem 递归全量渲染（buildFileTree 默认 expanded:true），
// 5073 个文件 = 5078 行全进 DOM，实测首帧 ~9.5s / 11.6 万节点。
const treeRows = computed(() => buildTreeRows([
  { key: 'conflicted', title: groupTitles.value.conflicted, count: groupCounts.value.conflicted, tree: conflictedTreeData.value },
  { key: 'staged', title: groupTitles.value.staged, count: groupCounts.value.staged, tree: stagedTreeData.value },
  { key: 'unstaged', title: groupTitles.value.unstaged, count: groupCounts.value.unstaged, tree: unstagedTreeData.value },
  { key: 'intent-to-add', title: groupTitles.value['intent-to-add'], count: groupCounts.value['intent-to-add'], tree: intentToAddTreeData.value },
  { key: 'untracked', title: groupTitles.value.untracked, count: groupCounts.value.untracked, tree: untrackedTreeData.value },
], collapsedGroups.value));

// 点目录 → 展开/折叠。改的是树里的真节点（VirtualFileTree 传上来的就是真节点），
// treeRows 靠响应式重算（会自动少渲染/多渲染子层），不需要旧 FileTreeView 的 updateKey 强刷。
function handleTreeNodeClick(node: TreeNode) {
  toggleNodeExpanded(node);
}

onMounted(() => {
  // App.vue已经加载了Git相关数据，此时只需加载状态
  loadStatus()
  // 加载配置和锁定文件列表
  configStore.loadConfig()
  configStore.loadLockedFiles()
  
  // 如果初始视图模式是树状，初始化树状数据（选择模式开启时强制回列表，保证勾选可见）
  if (gitStore.isSelectionMode && viewMode.value === 'tree') {
    viewMode.value = 'list';
  }
  if (viewMode.value === 'tree') {
    updateTreeData();
  }
  
  // 监听其他组件的视图模式变化事件，实现同步
  const handleViewModeChange = (e: Event) => {
    const customEvent = e as CustomEvent<{ mode: 'list' | 'tree' }>;
    const newMode = customEvent.detail.mode;
    if (viewMode.value !== newMode) {
      viewMode.value = newMode;
    }
  };
  
  // 监听 Git 状态刷新事件（例如解决冲突后）
  const handleGitStatusRefresh = () => {
    loadStatus();
    // 如果当前有选中的文件，根据当前视图模式重新获取差异
    if (selectedFile.value) {
      if (diffViewMode.value === 'compare') {
        void getFileCompare(selectedFile.value);
      } else {
        void getFileDiff(selectedFile.value);
      }
    }
  };

  // 切换目录成功后关闭旧项目的差异面板与旧错误提示
  const handleDirectoryChanged = () => {
    diffDialogVisible.value = false;
    selectedFile.value = '';
    diffContent.value = '';
    compareOriginal.value = '';
    compareModified.value = '';
    diffStats.value = null;
    upstreamActionError.value = null;
  };
  
  window.addEventListener('file-list-view-mode-change', handleViewModeChange);
  window.addEventListener('git-status-refresh', handleGitStatusRefresh);
  window.addEventListener('zen-gitsync:directory-changed', handleDirectoryChanged);
  
  // 监听页面可见性变化，类似VSCode的做法：标签页激活时自动刷新git状态
  // 静默刷新，不弹提示；store 内部会比对刷新前后的工作区状态，
  // 只有真的变了才通知右侧提交历史(LogList)跟着重拉 —— alt-tab 不产生额外请求。
  const handleVisibilityChange = () => {
    if (document.visibilityState === 'visible') {
      console.log('[页面可见性] 标签页已激活，刷新Git状态和分支信息');
      void gitStore.refreshStatusOnFocus();
    }
  };
  
  // 监听窗口获得焦点事件：从其他应用（如VSCode）切换回浏览器时刷新
  // 与上面的 visibilitychange 走同一条路（store 内有 in-flight 去重：
  // 切回标签页时两个事件会同时触发）
  const handleWindowFocus = () => {
    console.log('[窗口焦点] 浏览器窗口已激活，刷新Git状态和分支信息');
    void gitStore.refreshStatusOnFocus();
  };
  
  document.addEventListener('visibilitychange', handleVisibilityChange);
  window.addEventListener('focus', handleWindowFocus);
  
  // 组件卸载时移除监听
  return () => {
    window.removeEventListener('file-list-view-mode-change', handleViewModeChange);
    window.removeEventListener('git-status-refresh', handleGitStatusRefresh);
    window.removeEventListener('zen-gitsync:directory-changed', handleDirectoryChanged);
    document.removeEventListener('visibilitychange', handleVisibilityChange);
    window.removeEventListener('focus', handleWindowFocus);
  };
})

// 自动更新开关已隐藏 - 文件监控默认禁用，改为使用手动刷新和标签页激活刷新
// watch(() => gitStore.autoUpdateEnabled, async (newValue, oldValue) => {
//   console.log(`${$t('@13D1C:自动更新状态变更: ')}${oldValue} -> ${newValue}`)
//   
//   // 如果是从关闭到打开，显示确认弹窗
//   if (newValue === true && oldValue === false) {
//     try {
//       await ElMessageBox.confirm(
//         '开启自动更新后，系统将监控文件变化并实时刷新Git状态。\n\n⚠️ 注意：在大型项目（特别是monorepo）中可能会导致：\n• 高CPU占用\n• 初始化耗时较长（可能几分钟）\n• 风扇噪音增大\n\n建议：\n✅ 小型项目可以开启\n❌ 大型项目建议使用手动刷新或标签页激活刷新\n\n确定要开启自动更新吗？',
//         '性能提示',
//         {
//           confirmButtonText: '确定开启',
//           cancelButtonText: '取消',
//           type: 'warning',
//           customClass: 'auto-update-confirm-dialog',
//           dangerouslyUseHTMLString: false
//         }
//       );
//       
//       // 用户确认后，调用store中的方法来实现服务器通信功能
//       gitStore.toggleAutoUpdate()
//     } catch (error) {
//       // 用户取消，恢复开关状态
//       console.log('用户取消开启自动更新');
//       gitStore.autoUpdateEnabled = false;
//     }
//   } else {
//     // 关闭开关，直接执行
//     gitStore.toggleAutoUpdate()
//   }
// }, { immediate: false })

// onUnmounted(() => {
//   socket.disconnect()
// })
// 暴露刷新方法给父组件
defineExpose({
  refreshStatus
})
</script>

<template>
  <div class="card git-status-card flex flex-col">
    <!-- status-header 只在 git 仓库下显示:非 git 仓库时所有按钮都已隐藏,
         header 整块就是 58px 空占位,直接不渲染 -->
    <div v-if="gitStore.isGitRepo" class="status-header">
      <div class="title-row">
        <div class="header-actions">
          <!-- 添加Git Pull按钮 -->
          <IconButton
            :tooltip="$t('@13D1C:Git Pull (拉取远程更新)')"
            size="medium"
            hover-color="var(--color-primary)"
            :disabled="!gitStore.hasUpstream || gitStore.isGitPulling"
            @click="handleGitPull"
          >
            <el-icon v-if="gitStore.isGitPulling" class="is-loading"><Loading /></el-icon>
            <GitPullRequest v-else size="1em" />
          </IconButton>

          <!-- Stash → Pull → Stash Pop 按钮（仅工作区有变更时显示） -->
          <IconButton
            v-if="gitStore.fileList.length > 0"
            :tooltip="$t('@13D1C:Stash → Pull → Stash Pop (储藏后拉取再还原)')"
            size="medium"
            hover-color="var(--color-primary)"
            :disabled="!gitStore.hasUpstream || gitStore.isGitPulling || isStashPulling"
            @click="handleStashPullPop"
          >
            <el-icon v-if="isStashPulling" class="is-loading"><Loading /></el-icon>
            <GitPullRequestDraft v-else size="1em" />
          </IconButton>
          
          <!-- 添加Git Fetch All按钮 -->
          <!-- <IconButton
            v-show="false"
            :tooltip="$t('@13D1C:Git Fetch All (获取所有远程分支)')"
            size="small"
            hover-color="var(--color-primary)"
            :disabled="gitStore.isGitFetching"
            @click="handleGitFetchAll"
          >
            <el-icon v-if="gitStore.isGitFetching" class="is-loading"><Loading /></el-icon>
            <CloudDownload v-else size="1em" />
          </IconButton> -->

          <!-- 合并分支按钮 -->
          <MergeBranchButton />

          <!-- 取消暂存所有按钮 -->
          <UnstageAllButton from="status" />

          <!-- 储藏更改按钮 -->
          <StashChangesButton v-if="!isSelectionMode" />
          
          <!-- 储藏列表按钮 -->
          <StashListButton />
          
          <!-- 重置到远程按钮 -->
          <ResetToRemoteButton v-if="!isSelectionMode" />
        </div>
        <div class="flex items-center">
          <!-- Git 操作抽屉入口：低频但必须常驻（工作区干净时提交表单会收起），
               2026-12-24 从顶栏搬回 GitStatus 头部，和拉取/刷新同处 Git 语境 -->
          <GitOperationsButton variant="icon" size="medium" />
          <!-- 拉取所有远程信息 (git fetch --all):复制全量 Diff 按钮已迁移到文件差异弹窗 -->
          <IconButton
            :tooltip="$t('@13D1C:拉取所有远程信息')"
            size="medium"
            :disabled="gitStore.isGitFetching"
            hover-color="var(--color-primary)"
            @click="handleFetchAll"
          >
            <CloudDownload size="1em" :class="gitStore.isGitFetching ? 'is-loading' : ''" />
          </IconButton>
          <IconButton
            :tooltip="$t('@13D1C:刷新状态')"
            size="medium"
            :disabled="isRefreshing"
            @click="refreshStatus"
          >
            <el-icon v-if="isRefreshing" class="is-loading"><Loading /></el-icon>
            <el-icon v-else><Refresh /></el-icon>
          </IconButton>
        </div>
      </div>
    </div>

    <!-- 非 git 仓库时,只渲染"非 git 仓库"空态,避免上游分支/未暂存/未跟踪等
         旧状态在切换目录后残留显示(它们原本用 v-if="!hasUpstream" 等独立条件,
         不感知 isGitRepo 变化,导致切到非 git 目录还会渲染陈旧的"未设置上游分支"等提示)。
         真正的"非 git 仓库"空态在下方 <div v-else class="card-content not-git-repo-content"> 分支。 -->
    <div class="card-content" v-if="gitStore.isGitRepo">
      <!-- 顶部 inline 进度条:不遮挡文件列表,只在头部下方显示一条细线 + 文案 -->
      <div
        v-if="gitStore.isGitPulling || gitStore.isGitFetching"
        class="git-status-sync-bar"
        role="status"
        aria-live="polite"
      >
        <span class="git-status-sync-bar__dot" aria-hidden="true"></span>
        <span class="git-status-sync-bar__text">
          {{ gitStore.isGitPulling ? $t('@13D1C:正在拉取代码…') : $t('@13D1C:正在获取远程分支信息…') }}
        </span>
      </div>
      <div class="status-box-wrap">
        <!-- 未配置远程仓库提示:紧凑行式摘要,展开后露出输入框 -->
        <div v-if="!gitStore.remoteUrl" class="no-remote-tip status-tip" :class="{ 'is-expanded': noRemoteExpanded }">
          <div class="tip-header" @click="noRemoteExpanded = !noRemoteExpanded">
            <el-icon class="tip-icon"><WarningFilled /></el-icon>
            <span class="tip-title">{{ $t('@13D1C:尚未配置远程仓库') }}</span>
            <button
              type="button"
              class="tip-toggle"
              :aria-expanded="noRemoteExpanded"
              @click.stop="noRemoteExpanded = !noRemoteExpanded"
            >
              {{ noRemoteExpanded ? $t('@13D1C:收起') : $t('@13D1C:添加远程仓库') }}
            </button>
          </div>
          <div v-if="noRemoteExpanded" class="tip-body">
            <div class="tip-text">{{ $t('@13D1C:添加远程仓库后，即可推送分支并与团队协作。') }}</div>
            <div class="tip-input-row">
              <el-input
                v-model="newRemoteUrl"
                size="small"
                :placeholder="$t('@13D1C:输入远程仓库地址，例如 https://github.com/user/repo.git')"
                :aria-label="$t('@13D1C:请输入远程仓库地址')"
                :disabled="isAddingRemote"
                @keyup.enter="addRemoteAndSetUpstream"
              />
              <el-button
                size="small"
                type="primary"
                plain
                :loading="isAddingRemote"
                :disabled="isAddingRemote || !newRemoteUrl.trim()"
                @click="addRemoteAndSetUpstream"
              >
                {{ $t('@13D1C:添加远程仓库') }}
              </el-button>
            </div>
          </div>
        </div>
        <!-- 无上游分支提示:没有远程时只显示上面的添加远程入口,不再同时露出这个入口 -->
        <div v-if="gitStore.remoteUrl && !gitStore.hasUpstream" class="upstream-tip status-tip">
          <div class="tip-header">
            <el-icon class="tip-icon"><InfoFilled /></el-icon>
            <span class="tip-title">{{ $t('@13D1C:当前分支未设置上游分支') }}</span>
            <span class="tip-text">{{ $t('@13D1C:首次推送后即可建立与远程的跟踪关系，后续可直接 pull/push。') }}</span>
            <span v-if="gitStore.hasMultipleRemotes && publishTargetRemote" class="tip-text">
              {{ $t('@13D1C:发布目标：{remote}', { remote: publishTargetRemote }) }}
            </span>
            <el-button
              size="small"
              type="primary"
              plain
              :loading="isSettingUpstream"
              :disabled="isSettingUpstream"
              @click="setUpstreamAndPush"
            >
              {{ $t('@13D1C:设置上游并推送') }}
            </el-button>
          </div>
          <div v-if="upstreamActionError" class="tip-error" role="alert">
            <div class="tip-error-message">{{ upstreamActionError.message }}</div>
            <details v-if="upstreamActionError.detail" class="tip-error-details">
              <summary>{{ $t('@13D1C:详情') }}</summary>
              <pre>{{ upstreamActionError.detail }}</pre>
            </details>
          </div>
        </div>
        <!-- 分支信息仅在有领先/落后状态时才显示 -->
        <div v-if="gitStore.hasUpstream && (gitStore.branchAhead > 0 || gitStore.branchBehind > 0)" class="branch-status-info">
          <!-- 分支同步状态信息 -->
          <div class="branch-sync-status">
            <div class="sync-status-content">
              <el-tooltip :content="$t('@13D1C:本地分支与远程分支的状态对比')" placement="top" :show-after="200">
                <div class="status-badges">
                  <el-tag v-if="gitStore.branchAhead > 0" size="small" type="warning" class="status-badge">
                    <template #default>
                      <span class="badge-content">
                        <el-icon><ArrowUp /></el-icon> {{ $t('@13D1C:你的分支领先', { branch: `origin/${gitStore.currentBranch}`, count: gitStore.branchAhead }) }}
                      </span>
                    </template>
                  </el-tag>
                  <el-tag v-if="gitStore.branchBehind > 0" size="small" type="info" class="status-badge">
                    <template #default>
                      <span class="badge-content">
                        <el-icon><ArrowDown /></el-icon> {{ $t('@13D1C:你的分支落后', { branch: `origin/${gitStore.currentBranch}`, count: gitStore.branchBehind }) }}
                      </span>
                    </template>
                  </el-tag>
                </div>
              </el-tooltip>
            </div>
          </div>
        </div>
        
        <!-- 状态读取失败：保留同一仓库上次结果，标注「未更新」+ 错误原因 + 重试 -->
        <div
          v-if="statusLoadState === 'error' && gitStore.fileList.length"
          class="status-load-error"
          role="alert"
        >
          <el-icon class="status-load-error-icon"><WarningFilled /></el-icon>
          <span class="status-load-error-badge">{{ $t('@13D1C:未更新') }}</span>
          <span class="status-load-error-text">
            {{ $t('@13D1C:状态读取失败：') }}{{ lastStatusError || $t('@13D1C:未知错误') }}
          </span>
          <el-button size="small" link type="danger" @click="retryLoadStatus">
            {{ $t('@13D1C:重试') }}
          </el-button>
        </div>
        
        <!-- 现代化、简洁的文件列表 -->
        <div v-if="gitStore.fileList.length" class="file-list-wrapper">
          <div class="file-list-header">
            <div class="header-left">
              <!-- 选择模式切换按钮 -->
              <IconButton
                v-if="gitStore.fileList.length > 0"
                :tooltip="isSelectionMode ? $t('@13D1C:退出选择模式') : $t('@13D1C:选择文件')"
                size="small"
                :active="isSelectionMode"
                hover-color="var(--color-primary)"
                @click="toggleSelectionMode"
              >
                <ListChecks size="1em" />
              </IconButton>
              <!-- 储藏选中文件按钮 -->
              <StashSelectedFilesButton 
                v-if="isSelectionMode && selectedFiles.size > 0"
                :selected-files="selectedFilesList"
                @success="toggleSelectionMode"
              />
              <h4>{{ $t('@13D1C:文件列表') }}</h4>
              <span v-if="gitStore.fileList.length > 0" class="file-count">({{ gitStore.fileList.length }})</span>
              <!-- 始终显示"重置"按钮：
                   - 非选择模式：清除所有本地更改
                   - 选择模式且有勾选文件：只清除勾选的文件
                   - 选择模式但未勾选任何文件：仍按"清除所有"兜底（按钮态由按钮内部根据 selectedFiles 长度决定） -->
              <DiscardAllChangesButton
                :selected-files="isSelectionMode ? selectedFilesList : []"
                size="small"
              />
            </div>
            <div class="view-mode-toggle">
              <IconButton
                :tooltip="$t('@E80AC:列表视图')"
                size="small"
                :active="viewMode === 'list'"
                @click="setViewMode('list')"
              >
                <ListIcon style="width: 1em; height: 1em;" />
              </IconButton>
              <IconButton
                :tooltip="$t('@E80AC:树状视图')"
                size="small"
                :active="viewMode === 'tree'"
                @click="setViewMode('tree')"
              >
                <TreeIcon style="width: 1em; height: 1em;" />
              </IconButton>
            </div>
          </div>
          
          <!-- 选择模式提示条 -->
          <div v-if="isSelectionMode" class="selection-mode-banner">
            <div class="banner-content">
              <span class="banner-text">
                {{ $t('@13D1C:已选中') }} <strong>{{ selectedFiles.size }}</strong> {{ $t('@13D1C:个文件') }}
              </span>
            </div>
            <div class="banner-actions">
              <el-button 
                size="small" 
                type="primary" 
                plain
                @click="toggleSelectAll"
              >
                {{ selectedFiles.size === gitStore.fileList.length ? $t('@13D1C:取消全选') : $t('@13D1C:全选') }}
              </el-button>
            </div>
          </div>
          
          <div class="file-list-container">
            <!-- 列表视图：虚拟滚动，只渲染视口内的行。
                 原实现是 5 个 <FileGroup> 各自全量 v-for，5000+ 未跟踪文件时
                 首帧 ~11s、刷新一次重渲染 ~2.8s（见 utils/fileListRows.ts 顶部注释、
                 verify/file-list-perf.mjs 实测）。 -->
            <template v-if="viewMode === 'list'">
              <VirtualFileList
                :rows="listRows"
                :is-file-locked="isFileLocked"
                :is-locking="isLocking"
                :get-file-name="getFileName"
                :get-file-directory="getFileDirectory"
                :is-selection-mode="isSelectionMode"
                :is-file-selected="isFileSelected"
                @toggle-collapse="toggleGroupCollapse"
                @file-click="handleFileClick"
                @toggle-file-lock="toggleFileLock"
                @toggle-file-selection="toggleFileSelection"
                @stage-file="stageFile"
                @unstage-file="unstageFile"
                @revert-file-changes="revertFileChanges"
                @manage-locked-files="showLockedFilesDialog = true"
              />
            </template>
            
            <!-- 树状视图：虚拟滚动（只渲染"可见节点"= 祖先都展开的节点）。
                 原实现是 FileTreeView → TreeNodeItem 递归全量渲染，5073 个文件 = 5078 行
                 全进 DOM（首帧 ~9.5s），见 utils/fileTreeRows.ts 顶部注释。 -->
            <template v-else>
              <VirtualFileTree
                :rows="treeRows"
                :selected-file="''"
                :show-action-buttons="true"
                :is-file-locked="isFileLocked"
                :is-locking="isLocking"
                @toggle-collapse="toggleGroupCollapse"
                @toggle-node="handleTreeNodeClick"
                @file-select="handleFileClick"
                @toggle-lock="toggleFileLock"
                @stage="stageFile"
                @unstage="unstageFile"
                @revert="revertFileChanges"
              />
            </template>
          </div>
        </div>
        <div v-else-if="gitStore.isGitRepo" class="empty-status">
          <!-- 读取失败：明确展示原因与重试，绝不误报「工作区是干净的」 -->
          <template v-if="statusLoadState === 'error'">
            <div class="empty-icon status-load-error-icon">
              <el-icon><WarningFilled /></el-icon>
            </div>
            <div class="empty-text">{{ $t('@13D1C:读取 Git 状态失败') }}</div>
            <div class="empty-subtext status-load-error-text">
              {{ lastStatusError || $t('@13D1C:未知错误') }}
            </div>
            <el-button size="small" type="primary" plain @click="retryLoadStatus">
              {{ $t('@13D1C:重试') }}
            </el-button>
          </template>
          <!-- 加载中：与「已确认无变更」区分 -->
          <template v-else-if="statusLoadState === 'loading' || statusLoadState === 'idle' || isRefreshing">
            <div class="empty-icon">
              <el-icon class="is-loading"><Loading /></el-icon>
            </div>
            <div class="empty-text">{{ $t('@13D1C:正在读取 Git 状态…') }}</div>
          </template>
          <template v-else>
            <div class="empty-icon">
              <el-icon><Document /></el-icon>
            </div>
            <div class="empty-text">{{ $t('@13D1C:没有检测到任何更改') }}</div>
            <div class="empty-subtext">{{ $t('@13D1C:工作区是干净的') }}</div>
          </template>
        </div>
      </div>
    </div>
    <div v-else class="card-content not-git-repo-content">
      <div class="status-box not-git-repo">
        <div class="empty-status">
          <el-icon class="empty-icon"><Folder /></el-icon>
          <p class="empty-title">{{ $t('@13D1C:当前目录不是Git仓库') }}</p>
          <p class="empty-desc">{{ $t('@13D1C:请初始化Git仓库或切换到Git仓库目录') }}</p>
          <!-- 一次性输入"远程仓库地址" + 初始化并提交,减少来回点击。
               没有远程仓库时留空即可,等价于"初始化并提交"。
               点击后的链路:init →(可选)addRemote → attachRemoteBranch →
               暂存全部文件 → 首次提交 →(有远程时)自动 push -u 建上游。 -->
          <div class="empty-status-remote-input">
            <el-input
              v-model="newRemoteUrl"
              size="small"
              :placeholder="$t('@13D1C:输入远程仓库地址，例如 https://github.com/user/repo.git')"
              :aria-label="$t('@13D1C:请输入远程仓库地址')"
              :disabled="isInitializingRepo"
              @keyup.enter="initGitRepo"
            />
          </div>
          <div class="empty-status-actions">
            <el-button
              size="small"
              type="primary"
              plain
              :loading="isInitializingRepo"
              :disabled="isInitializingRepo"
              @click="initGitRepo"
            >
              <el-icon v-if="!isInitializingRepo"><Folder /></el-icon>
              {{ newRemoteUrl.trim() ? $t('@13D1C:初始化、添加远程并提交') : $t('@13D1C:初始化并提交') }}
            </el-button>
            <el-button
              size="small"
              :disabled="isInitializingRepo"
              @click="openDirectoryDialog"
            >
              {{ $t('@13D1C:打开其他目录') }}
            </el-button>
          </div>
          <p class="empty-status-hint">{{ $t('@13D1C:将自动暂存全部文件并创建首次提交；已填远程地址时会一并推送并建立上游。') }}</p>
        </div>
      </div>
    </div>
    
    <!-- AI 启动建议(默认展开,挂在 NPM 脚本面板上面) -->
    <ProjectStartupAiPanel />

    <!-- NPM脚本面板 -->
    <NpmScriptsPanel />
    <!-- 自定义命令快捷面板已拆到"控制台"视图(activeView === 'console') -->
  </div>
  
  <!-- 文件差异对话框 -->
  <CommonDialog
    v-model="diffDialogVisible"
    :title="$t('@13D1C:文件差异')"
    custom-class="file-diff-dialog"
    size="fullscreen"
    type="flex"
    destroy-on-close
    heightMode="fixed"
    >
    <FileDiffViewer
      :files="gitFilesForViewer"
      :diffContent="diffContent"
      :diffStats="diffStats"
      :selectedFile="selectedFile"
      :isLoading="isLoadingDiff"
      :compareMode="diffViewMode === 'compare'"
      :compareOriginal="compareOriginal"
      :compareModified="compareModified"
      context="git-status"
      :showOpenButton="true"
      :showActionButtons="true"
      :showVscodeButton="toolsStore.vscodeAvailable"
      :isFileLocked="isFileLocked"
      :isLocking="isLocking"
      @file-select="handleGitFileSelect"
      @open-file="handleOpenFile"
      @open-with-vscode="handleOpenWithVSCode"
      @open-in-editor="handleOpenInEditor"
      @toggle-lock="toggleFileLock"
      @stage="stageFile"
      @unstage="unstageFile"
      @revert="revertFileChanges"
    >
      <template #header-extra>
        <el-button size="small" :type="diffViewMode === 'diff' ? 'primary' : 'default'" @click="showDiffOnly">
          {{ $t('@13D1C:仅显示差异') }}
        </el-button>
        <el-button size="small" :type="diffViewMode === 'compare' ? 'primary' : 'default'" @click="showFullCompare">
          {{ $t('@13D1C:显示完整对比') }}
        </el-button>
        <el-button size="small" :disabled="!selectedFile" @click="copyCurrentFileDiff">
          {{ $t('@13D1C:复制差异') }}
        </el-button>
      </template>
    </FileDiffViewer>
  </CommonDialog>

  <!-- "初始化并提交":待提交规模可疑(疑似漏了 .gitignore)时的确认框。
       由 initGitRepo 在 createInitialCommit 返回 confirm-required 时弹出。
       三个出口:取消 / 仍要提交全部文件 / 补充 .gitignore 后提交。 -->
  <CommonDialog
    v-model="initScopeDialogVisible"
    :title="$t('@13D1C:即将提交的文件数量异常')"
    width="min(520px, 92vw)"
    custom-class="init-scope-dialog"
    @close="decideInitScope('cancel')"
  >
    <div class="init-scope-body">
      <el-alert
        type="warning"
        :closable="false"
        show-icon
        :title="$t('@13D1C:这次首个提交会包含 {total} 个文件', { total: initScopeTotal })"
      />
      <template v-if="initScopeGenerated.length">
        <p class="init-scope-hint">{{ $t('@13D1C:下面的目录通常是依赖或构建产物，不应该写进 Git 历史：') }}</p>
        <ul class="init-scope-list">
          <li v-for="item in initScopeGenerated" :key="item.path">
            <code>{{ item.path }}</code>
            <span>{{ $t('@13D1C:{count} 个文件', { count: item.count }) }}</span>
          </li>
        </ul>
      </template>
      <template v-else>
        <p class="init-scope-hint">{{ $t('@13D1C:文件数最多的目录：') }}</p>
        <ul class="init-scope-list">
          <li v-for="item in initScopeTopDirs" :key="item.path">
            <code>{{ item.path }}</code>
            <span>{{ $t('@13D1C:{count} 个文件', { count: item.count }) }}</span>
          </li>
        </ul>
      </template>
      <p class="init-scope-tip">{{ $t('@13D1C:建议先补充 .gitignore 再提交。一旦提交并推送，这些文件就会进入 Git 历史，之后只能重写历史才能清理。') }}</p>
    </div>
    <template #footer>
      <div class="init-scope-footer">
        <el-button @click="decideInitScope('cancel')">{{ $t('@13D1C:取消') }}</el-button>
        <div class="init-scope-footer-right">
          <el-button @click="decideInitScope('force')">{{ $t('@13D1C:仍要提交全部文件') }}</el-button>
          <el-button type="primary" @click="decideInitScope('gitignore')">{{ $t('@13D1C:补充 .gitignore 后提交') }}</el-button>
        </div>
      </div>
    </template>
  </CommonDialog>

  <!-- 锁定文件管理对话框 -->
  <CommonDialog
    v-model="showLockedFilesDialog"
    :title="$t('@13D1C:锁定文件管理')"
    size="large"
    destroy-on-close
  >
    <!-- 功能说明 -->
    <div class="lock-feature-description">
      <div class="description-header">
        <el-icon class="description-icon"><InfoFilled /></el-icon>
        <span class="description-title">{{ $t('@13D1C:文件锁定功能说明') }}</span>
      </div>
      <div class="description-content">
        <ul>
          <li>{{ $t('@13D1C:锁定的文件在执行 Git 提交时会被自动跳过，不会被添加到暂存区') }}</li>
        </ul>
      </div>
    </div>


    <div v-if="configStore.lockedFiles.length === 0" class="empty-locked-files">
      <div class="empty-icon">
        <el-icon><Lock /></el-icon>
      </div>
      <p>{{ $t('@13D1C:当前没有锁定的文件') }}</p>
      <p class="empty-tip">{{ $t('@13D1C:您可以在文件列表中点击锁定按钮来锁定文件') }}</p>
    </div>

    <div v-else class="locked-files-list">
      <div class="locked-files-header">
        <span>🔒 已锁定 {{ configStore.lockedFiles.length }} {{ $t('@13D1C:个文件') }}</span>
        <el-tooltip :content="$t('@13D1C:这些文件在提交时会被自动跳过')" placement="top">
          <el-icon class="info-icon"><InfoFilled /></el-icon>
        </el-tooltip>
        <div style="flex:1"></div>
        <el-button
          type="danger"
          size="small"
          plain
          :disabled="!configStore.lockedFiles.length"
          @click="confirmUnlockAll"
        >
          {{ $t('@13D1C:清空全部锁定') }}
        </el-button>
      </div>

      <div class="locked-file-items">
        <div
          v-for="filePath in configStore.lockedFiles"
          :key="filePath"
          class="locked-file-item"
        >
          <div class="file-info">
            <div class="file-status-indicator locked"></div>
            <div class="file-path-container">
              <span class="file-name">{{ getFileName(filePath) }}</span>
              <span class="file-directory">{{ getFileDirectory(filePath) }}</span>
            </div>
          </div>
          <div class="file-actions">
            <IconButton
              :tooltip="$t('@13D1C:解锁文件')"
              size="small"
              hover-color="var(--color-danger)"
              custom-class="file-action-btn"
              @click="confirmUnlockFile(filePath)"
            >
              <el-icon><Unlock /></el-icon>
            </IconButton>
          </div>
        </div>
      </div>
    </div>
  </CommonDialog>

  <!-- Pull 失败错误详情弹窗 -->
  <CommonDialog
    v-model="pullErrorDialogVisible"
    :title="pullErrorInfo.needsMerge ? $t('@13D1C:需要合并更改') : $t('@13D1C:拉取失败')"
    size="medium"
    :show-footer="true"
    :show-cancel="false"
    :confirm-text="$t('@13D1C:我知道了')"
    @confirm="pullErrorDialogVisible = false"
  >
    <div class="pull-error-content">
      <!-- 错误类型提示 -->
      <div class="pull-error-type" :class="pullErrorInfo.needsMerge ? 'is-warning' : 'is-error'">
        <el-icon class="pull-error-icon">
          <InfoFilled />
        </el-icon>
        <span v-if="pullErrorInfo.needsMerge">{{ $t('@13D1C:本地存在未提交的更改，与远程内容冲突，请先处理本地更改后再拉取。') }}</span>
        <span v-else>{{ $t('@13D1C:执行 git pull 时发生错误，请查看详细信息。') }}</span>
      </div>

      <!-- 完整错误信息 -->
      <div class="pull-error-detail">
        <div class="pull-error-label">{{ $t('@13D1C:错误详情') }}：</div>
        <pre class="pull-error-pre">{{ pullErrorInfo.fullError || pullErrorInfo.error }}</pre>
      </div>

      <!-- Pull 输出信息（包含冲突详情） -->
      <div v-if="pullErrorInfo.pullOutput" class="pull-error-detail">
        <div class="pull-error-label">{{ $t('@13D1C:冲突详情') }}：</div>
        <pre class="pull-error-pre">{{ pullErrorInfo.pullOutput }}</pre>
      </div>
    </div>
  </CommonDialog>
</template>

<style scoped>

.card .status-header {
  padding: 10px 8px 6px;
  display: flex;
  flex-direction: column;
}

.title-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  width: 100%;
  padding: 4px 6px;
  background: var(--bg-panel);
  border-radius: var(--radius-lg);
}

.status-header h2 {
  margin: 0;
  flex-shrink: 0;
}

.header-actions {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
}

.card-content {
  padding: var(--spacing-sm);
  overflow-y: auto;
  overflow-x: hidden;
  flex: 1;
  display: flex;
  flex-direction: column;
}

/* 顶部 inline 同步进度条 — 替代 v-loading 全屏遮罩
   不遮挡文件列表,只在头部下方显示一行小字 + 旋转点 + 淡背景 */
.git-status-sync-bar {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0 var(--spacing-sm) var(--spacing-sm);
  padding: 6px 10px;
  background: var(--tint-primary-08);
  border: 1px solid var(--tint-primary-22);
  border-radius: var(--radius-md);
  /* 2026-12-25 字号阶梯：同步提示句 11 → 12 */
  font-size: var(--font-size-sm);
  color: var(--color-primary);
  font-weight: 500;
  user-select: none;
  flex-shrink: 0;
}

[data-theme="dark"] .git-status-sync-bar {
  background: color-mix(in srgb, var(--color-primary) 12%, transparent);
  border-color: color-mix(in srgb, var(--color-primary) 28%, transparent);
}

.git-status-sync-bar__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: var(--color-primary);
  box-shadow: 0 0 8px var(--tint-primary-45);
  animation: git-status-sync-bar-pulse 1.1s var(--ease-in-out, ease-in-out) infinite;
  flex-shrink: 0;
}

@keyframes git-status-sync-bar-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50%      { opacity: 0.35; transform: scale(0.7); }
}

.git-status-sync-bar__text {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

/* Git 命令原始输出框（monospace + 200px 高度 + pre-wrap） */
/* 仅作用于未带 .not-git-repo 修饰的 .status-box,后者是友好提示区,要填充满整块面板 */
.status-box:not(.not-git-repo) {
  white-space: pre-wrap;
  font-family: monospace;
  padding: var(--spacing-base);
  border-radius: var(--radius-lg);
  margin-bottom: var(--spacing-base);
  max-height: 200px;
  overflow-y: auto;
  overflow-x: hidden;
  border: 1px solid var(--border-card);
  line-height: 1.5;
  width: 100%;
  box-sizing: border-box;
}



/* 文件列表包装器 */
.file-list-wrapper {
  display: flex;
  flex-direction: column;
  flex: 1;
  overflow: hidden;
}

.file-list-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--spacing-sm) var(--spacing-md);
  background: var(--bg-container);

  h4 {
    margin: 0;
    font-size: var(--font-size-base);
    font-weight: var(--font-weight-semibold);
    letter-spacing: var(--letter-spacing-heading, -0.25px);
    color: var(--color-text-title);
  }
}

.header-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  
  .file-count {
    font-size: var(--font-size-xs);
    color: var(--color-primary);
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    background: var(--tint-primary-10);
    padding: var(--spacing-xs) var(--spacing-sm);
    border-radius: var(--radius-full);
  }
}

.view-mode-toggle {
  display: flex;
  gap: var(--spacing-xs);
  padding: var(--spacing-xs);
  background: var(--bg-panel);
  border-radius: var(--radius-base);
}

/* 文件列表容器 */
.file-list-container {
  overflow-y: auto;
  flex: 1;
  width: 100%;
  box-sizing: border-box;
  /* 宽度由全局统一控制（当前隐藏）；配色保留，恢复时可复用 */
  scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
}

/* Webkit浏览器的滚动条样式 */
.file-list-container::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.file-list-container::-webkit-scrollbar-thumb {
  background-color: rgba(144, 147, 153, 0.3);
  border-radius: var(--radius-base);
}

.file-list-container::-webkit-scrollbar-thumb:hover {
  background-color: rgba(144, 147, 153, 0.5);
}

.file-list-container::-webkit-scrollbar-track {
  background-color: transparent;
}



.empty-status {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  text-align: center;
  background-color: var(--bg-component-area);
  border-radius: var(--radius-lg);
  flex-grow: 1;
}

/* 状态读取失败提示行：纯文字行内提示，不做卡片装饰 */
.status-load-error {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: var(--spacing-xs) var(--spacing-sm);
  font-size: var(--font-size-sm);
  color: var(--color-danger);
}

.status-load-error-icon {
  color: var(--color-danger);
}

.status-load-error-badge {
  font-weight: 600;
  white-space: nowrap;
}

.status-load-error-text {
  color: var(--text-secondary);
  word-break: break-word;
}

.empty-icon {
  width: 64px;
  height: 64px;
  display: flex;
  align-items: center;
  justify-content: center;
  background-color: var(--bg-icon);
  border-radius: 50%;
  margin-bottom: var(--spacing-base);
  font-size: 28px;
  color: var(--text-meta);
  animation: git-status-pulse 2s infinite ease-in-out;
}

@keyframes git-status-pulse {
  0% { transform: scale(1); opacity: 0.7; }
  50% { transform: scale(1.05); opacity: 1; }
  100% { transform: scale(1); opacity: 0.7; }
}

.empty-text {
  font-size: var(--font-size-lg);
  font-weight: 500;
  color: var(--text-secondary);
  margin-bottom: var(--spacing-base);
}

.empty-subtext {
  
  color: var(--text-meta);
  margin-bottom: var(--spacing-base);
}

.status-box-wrap {
  height: 100%;
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
}

/* 非Git仓库空状态 */
.status-box.not-git-repo {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: stretch;
  justify-content: center;
  padding: var(--spacing-lg) var(--spacing-lg) var(--spacing-xl);
  gap: var(--spacing-md);
  background: transparent;
  border: none;
}

.status-box.not-git-repo .empty-status {
  background: transparent;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: var(--spacing-xl) var(--spacing-md) var(--spacing-md);
  gap: 0;
}

.status-box.not-git-repo .empty-icon {
  width: 72px;
  height: 72px;
  font-size: 36px;
  background: var(--bg-icon);
  color: var(--color-gray-400);
  margin-bottom: var(--spacing-lg);
}

.status-box.not-git-repo .empty-title {
  font-size: var(--font-size-lg);
  font-weight: 600;
  color: var(--text-primary);
  margin: 0 0 var(--spacing-xs) 0;
  line-height: 1.4;
}

.status-box.not-git-repo .empty-desc {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  margin: 0 0 var(--spacing-lg) 0;
  line-height: 1.5;
}

/* 远程仓库输入框:撑满可用宽度,但限制最大宽度避免拉得过宽。 */
.status-box.not-git-repo .empty-status-remote-input {
  width: 100%;
  max-width: 420px;
  margin-bottom: var(--spacing-base);
}

.status-box.not-git-repo .empty-status-actions {
  display: flex;
  gap: 8px;
  justify-content: center;
  margin-top: var(--spacing-xs);
  margin-bottom: var(--spacing-base);
}

.status-box.not-git-repo .empty-status-actions .el-button {
  min-width: 120px;
}

/* 底部提示:用更柔的颜色 + 适当行高,和主操作区分开。 */
.status-box.not-git-repo .empty-status-hint {
  margin: 0;
  font-size: var(--font-size-xs);
  line-height: 1.6;
  color: var(--text-meta);
  text-align: center;
  max-width: 360px;
}

/* 分支信息样式 */
.branch-status-info {
  margin-bottom: 0;
  background-color: var(--bg-container);
  border-radius: var(--radius-lg);
  overflow: hidden;
  border: 1px solid var(--border-card);
  transition: var(--transition-ui-slow);
}

.branch-status-info:hover {
  box-shadow: var(--shadow-md);
}

.branch-sync-status {
  display: flex;
  align-items: center;
  padding: var(--spacing-base);
  margin-bottom: 0;
}

.sync-status-content {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  width: 100%;
}

.status-badges {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
  width: 100%;
}

.status-badge {
  display: flex;
  align-items: center;
  width: 100%;
  border-radius: var(--radius-base);
  padding: var(--spacing-base);
  transition: var(--transition-ui-slow);
}

.status-badge.el-tag--warning {
  border-color: var(--action-amber-border);
  /* --action-amber-deep(#d46b08) 在浅琥珀底上只有 3.3:1（2026-10-16 对比度走查），
     改用主题翻转档：浅色 #b45309 ≈ 4.7:1、暗色亮琥珀，与分支 warning tag 同口径。 */
  color: var(--color-warning-dark);
}

.status-badge.el-tag--info {
  background-color: var(--action-blue-soft);
  border-color: #91d5ff;
  /* 原 --color-primary(#3b82f6) 只有 3.0:1（2026-10-16 对比度走查），
     换 primary 深档 #2563eb ≈ 4.7:1。 */
  color: var(--color-primary-dark);
}

.status-badge:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
}

.badge-content {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  font-size: var(--font-size-sm);
}

/* 按钮悬停效果 */
.el-button {
  transition: var(--transition-ui-slow);
}

.el-button:not(:disabled):hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
}

/* 自定义Git操作加载样式 */
.card-content :deep(.el-loading-mask) {
  background-color: rgba(255, 255, 255, 0.8);
  backdrop-filter: blur(3px);
  z-index: 10;
}

.card-content :deep(.el-loading-spinner) {
  transform: scale(1.2);
}

.card-content :deep(.el-loading-text) {
  font-size: var(--font-size-md);
  color: var(--color-primary);
  font-weight: bold;
  margin-top: var(--spacing-base);
}



/* 锁定文件对话框样式 */
.empty-locked-files {
  text-align: center;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-direction: column;
  padding: var(--spacing-base);
  color: #666;
}

.empty-locked-files .empty-icon {
  font-size: 48px;
  color: #d9d9d9;
  margin-bottom: var(--spacing-base);
}

.empty-locked-files p {
  margin: var(--spacing-base) 0;
}

.empty-tip {
  font-size: var(--font-size-sm);
  color: #999;
}

.locked-files-list {
  max-height: 400px;
  overflow-y: auto;
}

.locked-files-header {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  padding: var(--spacing-base);
  border: 1px solid var(--action-amber-border);
  border-radius: var(--radius-md);
  margin-bottom: var(--spacing-base);
  color: var(--action-amber-deep);
  font-weight: 500;
}

.locked-files-header .info-icon {
  color: var(--action-amber-deep);
  cursor: help;
}

/* 功能说明样式 */
.lock-feature-description {
  background-color: var(--bg-code);
  border: 1px solid #e1e4e8;
  border-radius: var(--radius-lg);
  padding: var(--spacing-base);
}

.description-header {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  margin-bottom: var(--spacing-base);
}

.description-icon {
  color: var(--color-primary);
  font-size: var(--font-size-md);
}

.description-title {
  font-weight: 600;
  color: var(--color-text-title);
  
}

.description-content {
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--el-text-color-regular);
}

.description-content p {
  margin: var(--spacing-base) 0;
}

.description-content ul {
  margin: var(--spacing-sm) 0 var(--spacing-base) 0;
  padding-left: var(--spacing-base);
}

.description-content li {
  margin: var(--spacing-sm) 0;
}

.locked-file-items {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
}
.locked-file-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--spacing-base);
  border: 1px solid var(--action-amber-border);
  border-radius: var(--radius-md);
  transition: var(--transition-ui-base);
}

/* 配置提示统一为紧凑行式布局(弱分隔线,不做圆角描边卡片) */
.status-tip {
  display: flex;
  flex-direction: column;
  padding: 4px 2px 6px;
  border-bottom: 1px solid var(--border-card);
  transition: background var(--transition-base) ease;
}

.status-tip .tip-header {
  display: flex;
  align-items: center;
  gap: 8px;
  min-height: 28px;
  min-width: 0;
}

.status-tip .tip-icon {
  font-size: var(--font-size-md);
  flex-shrink: 0;
}

.no-remote-tip .tip-icon {
  color: var(--color-warning-dark);
}

.upstream-tip .tip-icon {
  color: var(--color-primary);
}

.status-tip .tip-title {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-title);
  white-space: nowrap;
  flex-shrink: 0;
}

.status-tip .tip-text {
  font-size: var(--font-size-xs);
  line-height: 1.5;
  color: var(--text-secondary);
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
}

.no-remote-tip .tip-header {
  cursor: pointer;
  user-select: none;
}

.tip-toggle {
  margin-left: auto;
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border-card);
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--color-primary);
  font-size: var(--font-size-xs);
  cursor: pointer;
  transition: background var(--transition-base) ease, border-color var(--transition-base) ease;
}

.tip-toggle:hover {
  background: var(--bg-input-hover);
  border-color: var(--color-primary);
}

.tip-toggle:focus-visible {
  outline: none;
  box-shadow: 0 0 0 2px var(--focus-ring-color);
}

.status-tip .tip-body {
  padding: 6px 0 2px 22px;
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.status-tip .tip-body .tip-text {
  flex: none;
  white-space: normal;
  overflow: visible;
  font-size: var(--font-size-xs);
}

.status-tip .tip-input-row {
  display: flex;
  gap: 8px;
  align-items: center;
  flex-wrap: wrap;
}

.status-tip .tip-input-row .el-input {
  flex: 1;
  min-width: 180px;
}

.upstream-tip .tip-header .el-button {
  margin-left: auto;
  flex-shrink: 0;
}

.tip-error {
  margin: 4px 0 0 22px;
  padding: 4px 0 0;
  border-top: 1px dashed var(--border-card);
  font-size: var(--font-size-xs);
  color: var(--color-danger-dark);
}

.tip-error-message {
  line-height: 1.5;
  word-break: break-word;
  white-space: pre-wrap;
}

.tip-error-details {
  margin-top: 4px;
}

.tip-error-details summary {
  cursor: pointer;
  color: var(--text-secondary);
  user-select: none;
}

.tip-error-details pre {
  margin: 4px 0 0;
  padding: 6px 8px;
  max-height: 160px;
  overflow: auto;
  font-size: var(--font-size-xs);
  line-height: 1.45;
  color: var(--text-secondary);
  background: var(--bg-subtle);
  white-space: pre-wrap;
  word-break: break-word;
}

/* 选择模式提示条样式 */
.selection-mode-banner {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: var(--spacing-base);
  background: linear-gradient(135deg, var(--tint-primary-10) 0%, var(--tint-primary-06) 100%);
  border: 1px solid var(--tint-primary-30);
  border-radius: var(--radius-lg);
  margin: var(--spacing-sm) 0;
  animation: slideDown var(--transition-slow) ease;
}

@keyframes slideDown {
  from {
    opacity: 0;
    transform: translateY(-10px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.banner-content {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
}

.banner-icon {
  color: var(--color-primary);
  font-size: var(--font-size-lg);
}

.banner-text {
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  
  strong {
    color: var(--color-primary);
    font-weight: var(--font-weight-bold);
    font-size: var(--font-size-md);
  }
}

.banner-actions {
  display: flex;
  gap: var(--spacing-sm);
}

[data-theme="dark"] .selection-mode-banner {
  background: linear-gradient(135deg, var(--tint-primary-16) 0%, var(--tint-primary-08) 100%);
  border-color: var(--tint-primary-35);
}

/* Pull 错误弹窗样式 */
.pull-error-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.pull-error-type {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  font-size: var(--font-size-mid);
  line-height: 1.6;

  &.is-warning {
    background: rgba(250, 173, 20, 0.1);
    border: 1px solid rgba(250, 173, 20, 0.4);
    color: var(--color-warning-dark);
  }

  &.is-error {
    background: rgba(245, 108, 108, 0.08);
    border: 1px solid rgba(245, 108, 108, 0.35);
    color: var(--action-coral);
  }
}

.pull-error-icon {
  margin-top: 2px;
  font-size: var(--font-size-md);
  flex-shrink: 0;
}

.pull-error-detail {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pull-error-label {
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-primary);
}

.pull-error-pre {
  margin: 0;
  padding: 12px 14px;
  background: rgba(0, 0, 0, 0.06);
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: var(--radius-lg);
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 300px;
  overflow-y: auto;
}

[data-theme="dark"] .pull-error-pre {
  background: rgba(255, 255, 255, 0.06);
  border-color: rgba(255, 255, 255, 0.1);
}

[data-theme="dark"] .pull-error-type.is-warning {
  background: rgba(250, 173, 20, 0.12);
  border-color: rgba(250, 173, 20, 0.3);
  color: var(--action-amber-bright);
}

[data-theme="dark"] .pull-error-type.is-error {
  background: rgba(245, 108, 108, 0.12);
  border-color: rgba(245, 108, 108, 0.3);
  color: #f87171;
}

/* —— "初始化并提交"的规模确认框 ——
   颜色一律走变量(--text-secondary / --bg-code / --border-console 在暗色主题里
   都有对应的 -dark 映射),所以这里不需要再写 [data-theme="dark"] 覆盖。 */
.init-scope-body {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
}

.init-scope-hint,
.init-scope-tip {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-secondary);
}

.init-scope-list {
  margin: 0;
  padding: 0;
  list-style: none;
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
  /* 生成目录可能列很长(例如同时命中多个 module 缓存),超过就滚动 */
  max-height: 200px;
  overflow-y: auto;
}

.init-scope-list li {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-base);
  padding: 6px var(--spacing-base);
  background: var(--bg-code);
  border: 1px solid var(--border-console);
  border-radius: var(--radius-md);
}

.init-scope-list code {
  /* 多级生成目录(如 frontend/node_modules)可能很长:允许收缩并断行,
     否则会把整行撑得比弹框还宽 */
  flex: 1 1 auto;
  min-width: 0;
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  word-break: break-all;
}

.init-scope-list span {
  flex: 0 0 auto;
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--color-warning, var(--action-amber-deep));
}

.init-scope-footer {
  display: flex;
  align-items: center;
  justify-content: space-between;
  /* 三个按钮 + 英文文案更长时允许换行,避免撑破弹框右边界 */
  flex-wrap: wrap;
  gap: var(--spacing-base) var(--spacing-md);
  width: 100%;
}

.init-scope-footer-right {
  display: flex;
  align-items: center;
  /* 换行后右组仍整体靠右 */
  flex-wrap: wrap;
  margin-left: auto;
  gap: var(--spacing-base);
}

.init-scope-footer .el-button {
  border-radius: var(--btn-radius);
  /* 取消 el-button 相邻按钮的默认左间距,交给 gap 统一控制 */
  margin-left: 0;
}

</style>
