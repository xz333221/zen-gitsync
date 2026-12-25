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
import {
  ref,
  onMounted,
  computed,
  watch,
  onBeforeUnmount,
  nextTick,
} from "vue";
import type { TableInstance } from "element-plus";
import {
  ElTable,
  ElTableColumn,
  ElTag,
  ElButton,
  ElSelect,
  ElOption,
  ElDatePicker,
  ElInput,
  ElMessage,
  ElMessageBox,
} from "element-plus";
import { RotateCw as RefreshRight, Filter, Fullscreen as FullScreen, Copy as CopyDocument, FileText as Document, Minimize } from 'kubai-icons-vue/line'
import { useGitStore } from "@stores/gitStore";
import { useToolsStore } from "@stores/toolsStore";
import { extractPureMessage } from "@utils/index.ts";
import { computeCommitGraph, computeBranchSets, type GraphRowLayout } from "@utils/commitGraph";
import FileDiffViewer from "@components/FileDiffViewer.vue";
import CommonDialog from "@components/CommonDialog.vue";
import IconButton from "@components/IconButton.vue";
import CommitGraphCell from "./CommitGraphCell.vue";

interface LogItem {
  hash: string;
  date: string;
  author: string;
  email: string;
  message: string;
  branch?: string;
  parents?: string[];
}

// 使用Git状态和日志Store
const gitStore = useGitStore();
const toolsStore = useToolsStore();

// 获取日志数据(直接用 ref,删除中间数组 logsData,避免双倍拷贝)
const logs = ref<LogItem[]>([]);
const errorMessage = ref("");
// 定义本地加载状态，而不是依赖于computed
const localLoading = ref(false);
const isLoading = computed(() => gitStore.isLoadingLog || localLoading.value);
const showAllCommits = ref(false);

// 分支图(Git Graph)开关, 记住用户偏好
const GRAPH_STORAGE_KEY = "zen-gitsync:log-show-graph";
const showGraph = ref(localStorage.getItem(GRAPH_STORAGE_KEY) !== "false");
watch(showGraph, (v) => {
  localStorage.setItem(GRAPH_STORAGE_KEY, String(v));
});

// 分支图布局: 由 logs(hash + parents) 计算轨道分配
const graphResult = computed(() =>
  showGraph.value && logs.value.length > 0
    ? computeCommitGraph(logs.value)
    : null
);
const graphRowMap = computed(() => {
  const map = new Map<string, GraphRowLayout>();
  if (graphResult.value) {
    for (const row of graphResult.value.rows) {
      map.set(row.hash, row);
    }
  }
  return map;
});
const graphColumnWidth = computed(() =>
  Math.max(graphResult.value?.width ?? 0, 28)
);

// 提交 → 所属分支列表(不依赖分支图开关, 详情弹窗需要独立展示)
// 与图一样, 只能算出当前已加载/筛选列表范围内的分支归属, 分页/筛选截断时可能不完整
const commitBranchesMap = computed(() => computeBranchSets(logs.value));

// 分页相关变量（部分已移到store中）
const isLoadingMore = ref(false);
const loadTimerInterval = ref<number | null>(null);

// 添加提交详情弹窗相关变量
const commitDetailVisible = ref(false);
const selectedCommit = ref<LogItem | null>(null);
const commitFiles = ref<Array<{ path: string; type?: string }>>([]);
const commitDiff = ref("");
const isLoadingCommitDetail = ref(false);
const selectedCommitFile = ref("");

type CommitFileViewMode = 'diff' | 'full-new' | 'full-old'
const commitFileViewMode = ref<CommitFileViewMode>('full-new')

const commitCompareOriginal = ref('')
const commitCompareModified = ref('')

// 当前查看的提交所属的分支列表(IDEA git 面板风格)
const selectedCommitBranches = computed(() =>
  selectedCommit.value ? commitBranchesMap.value.get(selectedCommit.value.hash) ?? [] : []
)

// commit message 折叠：标题(第一行)始终显示,body(剩余行)默认收起,长 message 才显示展开按钮
const commitMessageExpanded = ref(false)
const commitMessageTitle = computed(() => {
  if (!selectedCommit.value?.message) return ''
  return selectedCommit.value.message.split('\n')[0].trim()
})
const commitMessageBody = computed(() => {
  if (!selectedCommit.value?.message) return ''
  const parts = selectedCommit.value.message.split('\n')
  return parts.slice(1).join('\n').trim()
})
const hasCommitMessageBody = computed(() => commitMessageBody.value.length > 0)
const commitMessageBodyHtml = computed(() =>
  commitMessageBody.value.replace(/\n/g, '<br>')
)

// 添加筛选相关变量
const filterVisible = ref(false);
const authorFilter = ref<string[]>([]);
const messageFilter = ref("");
const dateRangeFilter = ref<any>(null);
const availableAuthors = ref<string[]>([]);
// 添加分支筛选
const branchFilter = ref<string[]>([]);
const availableBranches = ref<string[]>([]);
// 添加右键菜单相关变量
const contextMenuVisible = ref(false);
const contextMenuTop = ref(0);
const contextMenuLeft = ref(0);
const selectedContextCommit = ref<LogItem | null>(null);
// 右键菜单元素引用，用于计算尺寸进行防溢出定位
const contextMenuRef = ref<HTMLElement | null>(null);

// 应用筛选后的日志
const filteredLogs = computed(() => {
  // 不再在前端进行筛选，直接使用加载的日志
  return logs.value;
});

// 为提交组件准备文件列表
const commitFilesForViewer = computed(() => {
  return commitFiles.value.map(file => ({
    path: file.path,
    name: file.path.split('/').pop() || file.path,
    // type 透传给 FileDiffViewer：列表左色条 / 树状视图状态标签都靠它区分 added/modified/deleted
    type: file.type
  }));
});

// 加载提交历史
async function loadLog(all = false, page = 1) {
  // 从gitStore获取仓库状态
  const gitStore = useGitStore();

  // 检查是否是Git仓库
  if (!gitStore.isGitRepo) {
    errorMessage.value = "当前目录不是Git仓库";
    return;
  }

  try {
    // 设置加载状态
    if (page > 1) {
      isLoadingMore.value = true;
    } else {
      localLoading.value = true;
    }

    // 构建查询参数
    const queryParams = new URLSearchParams();
    queryParams.append("page", page.toString());
    queryParams.append("all", all.toString());
    queryParams.append("with_parents", "true"); // 添加参数请求父提交信息

    // 添加筛选参数
    if (authorFilter.value.length > 0) {
      queryParams.append("author", authorFilter.value.join(","));
    }

    // 添加分支筛选参数
    if (branchFilter.value.length > 0) {
      queryParams.append("branch", branchFilter.value.join(","));
    }

    if (messageFilter.value) {
      queryParams.append("message", messageFilter.value);
    }

    if (
      dateRangeFilter.value &&
      Array.isArray(dateRangeFilter.value) &&
      dateRangeFilter.value.length === 2
    ) {
      queryParams.append("dateFrom", dateRangeFilter.value[0]);
      queryParams.append("dateTo", dateRangeFilter.value[1]);
    }

    // 添加时间戳防止缓存
    queryParams.append("_t", Date.now().toString());

    const response = await fetch(`/api/log?${queryParams.toString()}`);
    const result = await response.json();

    // 确保result有正确的数据结构
    if (!result || !result.data || !Array.isArray(result.data)) {
      errorMessage.value = "加载提交历史失败: 服务器返回数据格式不正确";
      return;
    }

    const isLoadMore = page > 1;

    // 处理结果:加载更多时追加,否则替换,直接走响应式 ref,避免中间数组
    if (isLoadMore && Array.isArray(result.data)) {
      logs.value = logs.value.concat(result.data as LogItem[])
    } else if (Array.isArray(result.data)) {
      logs.value = result.data as LogItem[]
    }

    // 更新当前页码
    gitStore.currentPage = page;

    // 更新总数和分页标记
    gitStore.totalCommits = result.total ?? logs.value.length;
    gitStore.hasMoreData = result.hasMore === true;

    // 表格视图：设置滚动监听并检查是否需要加载更多
    if (!isLoadMore && !all) {
      nextTick(() => {
        setupTableScrollListener();
        setTimeout(checkAndLoadMore, 200);
      });
    }

    errorMessage.value = "";
  } catch (error) {
    errorMessage.value =
      "加载提交历史失败: " +
      (error instanceof Error ? error.message : String(error));

    // 如果加载更多失败，标记没有更多数据
    if (page > 1) {
      gitStore.hasMoreData = false;
    }
  } finally {
    // 重置加载状态
    if (page > 1) {
      isLoadingMore.value = false;
    } else {
      localLoading.value = false;
    }
  }
}

// 格式化分支名（实现该函数，因为在模板中调用了）
function formatBranchName(ref: string) {
  // 处理HEAD、远程分支等情况
  if (ref.includes("HEAD -> ")) {
    return ref.replace("HEAD -> ", "");
  }
  if (ref.includes("origin/")) {
    return ref;
  }
  return ref.trim();
}

// 获取分支标签类型（实现该函数，因为在模板中调用了）
function getBranchTagType(ref: string) {
  if (ref.includes("HEAD")) return "success";
  if (ref.includes("origin/")) return "warning";
  return "info";
}

/**
 * 判断 commit message 是否需要 tooltip 预览。
 * 单行省略号判断：超过 60 个字符或包含换行就显示 tooltip。
 * 配合模板里 el-tooltip 的 :disabled 实现"短消息不打扰"。
 */
function isMessageTruncated(message: string): boolean {
  if (!message) return false;
  if (message.length > 60) return true;
  return message.includes("\n");
}
// 添加对表格实例的引用
const tableRef = ref<TableInstance | null>(null);
const tableBodyWrapper = ref<HTMLElement | null>(null);

// 监听表格滚动事件的处理函数(RAF 节流:60fps 合并到显示器刷新率)
let scrollRafId: number | null = null
function scheduleScrollCheck(event: Event) {
  if (scrollRafId !== null) return
  scrollRafId = requestAnimationFrame(() => {
    scrollRafId = null
    handleTableScroll(event)
  })
}

function handleTableScroll(event: Event) {
  if (
    !gitStore.hasMoreData ||
    isLoadingMore.value ||
    isLoading.value
  ) {
    return;
  }

  const target = event.target as HTMLElement;
  const { scrollTop, scrollHeight, clientHeight } = target;
  const scrollDistance = scrollHeight - scrollTop - clientHeight;

  // 当滚动到距离底部20px时触发加载
  if (scrollDistance <= 20) {
    loadMoreLogs();
  }
}

// 设置表格滚动监听
function setupTableScrollListener() {
  if (!tableRef.value) {
    return;
  }

  // 获取表格的body-wrapper
  const bodyWrapper = tableRef.value.$el.querySelector(".el-table__body-wrapper");

  if (!bodyWrapper) {
    return;
  }

  tableBodyWrapper.value = bodyWrapper;

  // 先移除旧的监听器，避免重复
  if (tableBodyWrapper.value) {
    tableBodyWrapper.value.removeEventListener("scroll", scheduleScrollCheck, true);
    tableBodyWrapper.value.addEventListener("scroll", scheduleScrollCheck, true);
  }
}

// 移除表格滚动监听
function removeTableScrollListener() {
  if (tableBodyWrapper.value) {
    tableBodyWrapper.value.removeEventListener("scroll", scheduleScrollCheck, true);
    tableBodyWrapper.value = null;
  }
  if (scrollRafId !== null) { cancelAnimationFrame(scrollRafId); scrollRafId = null }
}

// 添加键盘事件处理函数
function handleKeyDown(event: KeyboardEvent) {
  // 按ESC键退出全屏模式
  if (event.key === 'Escape' && isFullscreen.value) {
    isFullscreen.value = false;
  }
}

// 页面聚焦时 gitStore 检测到"工作区状态和上次不同",会派发这个事件
// (见 stores/gitStore.ts 的 refreshStatusOnFocus 与 GIT_LOG_AUTO_REFRESH_EVENT)。
//
// 为什么不直接改 gitStore.log:store.fetchLog 拉的是**不带筛选**的第一页,
// LogList 的 watch 会把它整段覆盖 —— 用户正按作者/分支筛选看历史,切回窗口
// 一聚焦,筛选就被悄悄清空了。走事件让本组件用自己的 loadLog 刷新,
// 作者/分支/关键词/日期筛选全部保留。
const handleAutoRefresh = () => {
  if (!gitStore.isGitRepo) return;
  if (localLoading.value || isLoadingMore.value) return; // 正在加载就不插队
  void refreshLog();
};

onMounted(() => {
  window.addEventListener('git-log-auto-refresh', handleAutoRefresh);
  // 检查gitStore中是否已有数据
  if (gitStore.isGitRepo) {
    if (gitStore.log.length > 0) {
      // 如果已经有数据,直接给 logs 赋值(响应式接管)
      logs.value = gitStore.log as LogItem[]
      gitStore.totalCommits = gitStore.log.length
    } else {
      // 否则加载数据
      loadLog();
    }

    // 加载所有可能的作者列表
    fetchAllAuthors();

    // 不再在这里直接设置 availableBranches，改为通过 watch 监听 gitStore.allBranches 的变化
  } else {
    errorMessage.value = "当前目录不是Git仓库";
  }

  // 在下一个tick中设置表格滚动监听
  nextTick(() => {
    setTimeout(() => {
      setupTableScrollListener();
    }, 500); // 给表格足够的时间来渲染
  });



  // 添加对表格的监听，确保表格创建后设置滚动监听
  watch(() => tableRef.value, (newTableRef) => {
    if (newTableRef && !showAllCommits.value) {
      nextTick(() => {
        setupTableScrollListener();
      });
    }
  });

  // 添加键盘事件监听
  window.addEventListener('keydown', handleKeyDown);
});

// 添加对 gitStore.allBranches 的监听
watch(
  () => gitStore.allBranches,
  (newBranches) => {
    if (newBranches && newBranches.length > 0) {
      availableBranches.value = [...newBranches].sort();
    } else {
      availableBranches.value = [];
    }
  },
  { immediate: true }
); // immediate: true 确保组件创建时立即执行一次

onBeforeUnmount(() => {
  // 清除表格滚动监听
  removeTableScrollListener();

  // 清除定时器
  if (loadTimerInterval.value !== null) {
    window.clearInterval(loadTimerInterval.value);
    loadTimerInterval.value = null;
  }

  // 移除键盘事件监听
  window.removeEventListener('keydown', handleKeyDown);
  window.removeEventListener('git-log-auto-refresh', handleAutoRefresh);
});



// 刷新提交历史
async function refreshLog() {
  // 重置分页状态
  gitStore.currentPage = 1;
  gitStore.hasMoreData = true;
  
  // 调用loadLog重新加载第一页数据，这样会正确重置所有状态
  await loadLog(showAllCommits.value, 1);
  
  // 刷新后滚动到表格顶部
  nextTick(() => {
    // Element Plus表格实际滚动的是 .el-scrollbar__wrap 元素
    if (tableRef.value) {
      const scrollWrapper = tableRef.value.$el.querySelector('.el-scrollbar__wrap');
      if (scrollWrapper) {
        scrollWrapper.scrollTop = 0;
      }
    }
  });
}

// 监听仓库状态变化:初始化 git / 切换目录后,自愈"当前目录不是Git仓库"
// 的陈旧错误提示与空列表(此前只在 onMounted 判断一次,之后不更新)
watch(
  () => gitStore.isGitRepo,
  (isRepo) => {
    if (isRepo) {
      errorMessage.value = "";
      loadLog(showAllCommits.value, 1);
      fetchAllAuthors();
    } else {
      errorMessage.value = "当前目录不是Git仓库";
      logs.value = [];
    }
  }
);

// 监听store中的日志变化
watch(
  () => gitStore.log,
  (newLogs) => {
    try {
      // 直接赋值给 logs(响应式接管),避免中间数组 + 浅拷贝双倍开销
      if (Array.isArray(newLogs)) {
        logs.value = newLogs as LogItem[]
      }

      // 更新计数器
      gitStore.totalCommits = logs.value.length;

      // 重置当前页为第1页。注意**不要**在这里把 hasMoreData 清成 false：
      // store 的 fetchLog 也会更新 log（页面初始化、每次 git 操作后都会刷），
      // 清掉之后表格滚到底的"加载更多"就被永久挡住，只剩服务端第一页的 50 条。
      // 分页标记只认 /api/log 返回的 hasMore（store.fetchLog 与本组件 loadLog 各自写入）。
      gitStore.currentPage = 1;
    } catch (error) {
      // 静默处理错误
    }
  },
  { immediate: true }
);

// 暴露方法给父组件
defineExpose({
  refreshLog,
});

// 查看提交详情
async function viewCommitDetail(commit: LogItem | null) {
  if (!commit) return;

  selectedCommit.value = commit;
  commitDetailVisible.value = true;
  isLoadingCommitDetail.value = true;
  commitFiles.value = [];
  commitDiff.value = "";
  selectedCommitFile.value = "";
  commitFileViewMode.value = 'full-new'
  commitCompareOriginal.value = ''
  commitCompareModified.value = ''
  commitMessageExpanded.value = false

  try {
    // 确保哈希值有效
    if (!commit.hash || commit.hash.length < 7) {
      commitDiff.value = "无效的提交哈希值";
      isLoadingCommitDetail.value = false;
      return;
    }

    // 获取提交的变更文件列表
    const filesResponse = await fetch(`/api/commit-files?hash=${commit.hash}`);
    const filesData = await filesResponse.json();

    if (filesData.success && Array.isArray(filesData.files)) {
      // 新接口返回 { path, type }；兼容旧格式（纯路径字符串）
      commitFiles.value = filesData.files
        .map((item: any) => typeof item === 'string'
          ? { path: item, type: 'modified' }
          : { path: String(item?.path || ''), type: typeof item?.type === 'string' ? item.type : 'modified' })
        .filter((file: { path: string }) => file.path);

      // 如果有文件，自动加载第一个文件的差异
      if (commitFiles.value.length > 0) {
        await loadCommitFileCompare(commit.hash, commitFiles.value[0].path)
      } else {
        commitDiff.value = "该提交没有变更文件";
      }
    } else {
      commitDiff.value = `${$t('@A1833:获取文件列表失败: ')}${filesData.error || "未知错误"}`;
    }
  } catch (error) {
    commitDiff.value = `${$t('@A1833:获取提交详情失败: ')}${(error as Error).message}`;
  } finally {
    isLoadingCommitDetail.value = false;
  }
}

async function getCommitFileContent(hash: string, filePath: string, version: 'new' | 'old') {
  isLoadingCommitDetail.value = true
  selectedCommitFile.value = filePath

  try {
    const resp = await fetch(
      `/api/commit-file-content?hash=${hash}&file=${encodeURIComponent(filePath)}&version=${version}`
    )
    const data = await resp.json()

    if (data.success) {
      commitDiff.value = data.content || ''
    } else {
      commitDiff.value = `${$t('@A1833:获取文件内容失败: ')}${data.error || '未知错误'}`
    }
  } catch (error) {
    commitDiff.value = `${$t('@A1833:获取文件内容失败: ')}${(error as Error).message}`
  } finally {
    isLoadingCommitDetail.value = false
  }
}

async function getCommitCompareContent(hash: string, filePath: string) {
  isLoadingCommitDetail.value = true
  selectedCommitFile.value = filePath

  try {
    const [oldResp, newResp] = await Promise.all([
      fetch(`/api/commit-file-content?hash=${hash}&file=${encodeURIComponent(filePath)}&version=old`),
      fetch(`/api/commit-file-content?hash=${hash}&file=${encodeURIComponent(filePath)}&version=new`),
    ])
    const [oldData, newData] = await Promise.all([oldResp.json(), newResp.json()])

    commitCompareOriginal.value = oldData?.success
      ? (oldData.content || '')
      : `${$t('@A1833:获取文件内容失败: ')}${oldData?.error || '未知错误'}`
    commitCompareModified.value = newData?.success
      ? (newData.content || '')
      : `${$t('@A1833:获取文件内容失败: ')}${newData?.error || '未知错误'}`

    commitDiff.value = ''
  } catch (error) {
    const msg = `${$t('@A1833:获取文件内容失败: ')}${(error as Error).message}`
    commitCompareOriginal.value = msg
    commitCompareModified.value = msg
    commitDiff.value = ''
  } finally {
    isLoadingCommitDetail.value = false
  }
}

async function loadCommitFileView(hash: string, filePath: string, mode: CommitFileViewMode) {
  commitFileViewMode.value = mode
  if (mode === 'diff') {
    commitCompareOriginal.value = ''
    commitCompareModified.value = ''
    await getCommitFileDiff(hash, filePath)
  } else if (mode === 'full-old') {
    commitCompareOriginal.value = ''
    commitCompareModified.value = ''
    await getCommitFileContent(hash, filePath, 'old')
  } else {
    commitCompareOriginal.value = ''
    commitCompareModified.value = ''
    await getCommitFileContent(hash, filePath, 'new')
  }
}

async function loadCommitFileCompare(hash: string, filePath: string) {
  commitFileViewMode.value = 'full-new'
  await getCommitCompareContent(hash, filePath)
}

// 获取提交中特定文件的差异
async function getCommitFileDiff(hash: string, filePath: string) {
  isLoadingCommitDetail.value = true;
  selectedCommitFile.value = filePath;

  try {
    const diffResponse = await fetch(
      `/api/commit-file-diff?hash=${hash}&file=${encodeURIComponent(filePath)}`
    );
    const diffData = await diffResponse.json();

    if (diffData.success) {
      commitDiff.value = diffData.diff || "没有变更内容";
    } else {
      commitDiff.value = `${$t('@A1833:获取差异失败: ')}${diffData.error || "未知错误"}`;
    }
  } catch (error) {
    commitDiff.value = `${$t('@A1833:获取差异失败: ')}${(error as Error).message}`;
  } finally {
    isLoadingCommitDetail.value = false;
  }
}

// 处理提交文件选择
function handleCommitFileSelect(filePath: string) {
  if (selectedCommit.value) {
    if (commitFileViewMode.value === 'diff') {
      loadCommitFileView(selectedCommit.value.hash, filePath, 'diff')
    } else {
      loadCommitFileCompare(selectedCommit.value.hash, filePath)
    }
  }
}

function handleCommitDiffOnly() {
  if (!selectedCommit.value || !selectedCommitFile.value) {
    commitFileViewMode.value = 'diff'
    return
  }
  loadCommitFileView(selectedCommit.value.hash, selectedCommitFile.value, 'diff')
}

function handleCommitFullCompare() {
  if (!selectedCommit.value || !selectedCommitFile.value) {
    commitFileViewMode.value = 'full-new'
    return
  }
  loadCommitFileCompare(selectedCommit.value.hash, selectedCommitFile.value)
}

async function copyCommitFileDiff() {
  if (!selectedCommit.value || !selectedCommitFile.value) {
    return
  }
  let content = commitDiff.value
  if (!content) {
    // 比较模式下 commitDiff 为空，按需获取 diff
    try {
      const response = await fetch(
        `/api/commit-file-diff?hash=${selectedCommit.value.hash}&file=${encodeURIComponent(selectedCommitFile.value)}`
      )
      const data = await response.json()
      content = data.diff || ''
    } catch {
      // ignore
    }
  }
  if (!content) {
    return
  }
  navigator.clipboard.writeText(content)
    .then(() => {
      ElMessage.success($t('@A1833:差异已复制到剪贴板'))
    })
    .catch(() => {
      ElMessage.error($t('@A1833:复制失败'))
    })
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
      ElMessage.error(result.error || $t('@A1833:打开文件失败'));
    }
  } catch (error) {
    ElMessage.error(`${$t('@A1833:打开文件失败: ')}${(error as Error).message}`);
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
      ElMessage.error(result.error || $t('@A1833:用VSCode打开文件失败'));
    }
  } catch (error) {
    ElMessage.error(`${$t('@A1833:用VSCode打开文件失败: ')}${(error as Error).message}`);
  }
}

// 在内置编辑器(Monaco)中打开文件
// FileDiffViewer emit 'open-in-editor' → App.vue 切到 editor 视图 → EditorView 调 openFile
function handleOpenInEditor(filePath: string, _context: string) {
  // 关闭提交详情弹窗,免得切到编辑器后还被弹窗盖着看不到
  commitDetailVisible.value = false
  window.dispatchEvent(new CustomEvent('zen-gitsync:open-file-in-editor', {
    detail: { filePath }
  }))
}

// 复制纯净的提交信息
async function copyPureMessage(message: string) {
  try {
    const pureMessage = extractPureMessage(message);
    await navigator.clipboard.writeText(pureMessage);
    ElMessage.success($t('@A1833:提交信息已复制到剪贴板'));
  } catch (error) {
    ElMessage.error($t('@A1833:复制失败'));
  }
}

// 加载更多日志
function loadMoreLogs() {
  if (!gitStore.hasMoreData || isLoadingMore.value || isLoading.value) {
    return;
  }

  loadLog(showAllCommits.value, gitStore.currentPage + 1);
}

// 重置筛选条件并重新加载数据
function resetFilters() {
  authorFilter.value = [];
  branchFilter.value = [];
  messageFilter.value = "";
  dateRangeFilter.value = null;

  // 重置筛选后重新加载数据
  gitStore.currentPage = 1;
  loadLog(showAllCommits.value, 1);
}

// 应用筛选条件
function applyFilters() {
  // 应用筛选时重置到第一页
  gitStore.currentPage = 1;
  loadLog(showAllCommits.value, 1);
}

// 添加获取所有作者的函数
async function fetchAllAuthors() {
  try {
    const response = await fetch("/api/authors");
    const result = await response.json();

    if (result.success && Array.isArray(result.authors)) {
      // 更新可用作者列表
      availableAuthors.value = result.authors.sort();
    } else {
      // 如果获取作者列表失败，但正常获取了日志
      // 从当前加载的日志中提取作者列表作为备选
      extractAuthorsFromLogs();
    }
  } catch (error) {
    // 从当前加载的日志中提取作者列表作为备选
    extractAuthorsFromLogs();
  }
}

// 从已加载的日志中提取作者列表
function extractAuthorsFromLogs() {
  const authors = new Set<string>();
  logs.value.forEach((log) => {
    if (log.author) {
      authors.add(log.author);
    }
  });
  availableAuthors.value = Array.from(authors).sort();
}

// 监听logs.value的变化
watch(
  () => logs.value,
  () => {
    // 图表视图相关逻辑已移除
  },
  { deep: true } // 添加deep选项以确保检测到数组内部元素的变化
);

// 处理右键菜单事件
function handleContextMenu(row: LogItem, _column: any, event: MouseEvent) {
  // 阻止默认右键菜单
  event.preventDefault();

  // 设置右键菜单位置
  contextMenuTop.value = event.clientY;
  contextMenuLeft.value = event.clientX;

  // 设置选中的提交
  selectedContextCommit.value = row;

  // 显示右键菜单
  contextMenuVisible.value = true;

  // 在菜单显示后，根据窗口边界调整位置，避免溢出
  nextTick(() => {
    const el = contextMenuRef.value;
    if (el) {
      const rect = el.getBoundingClientRect();
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const padding = 8; // 与边缘保持最小间距

      let left = event.clientX;
      let top = event.clientY;

      // 若右侧越界，则从左侧弹出
      if (left + rect.width > vw) {
        left = Math.max(padding, event.clientX - rect.width);
      }
      // 若下方越界，则从上方弹出
      if (top + rect.height > vh) {
        top = Math.max(padding, event.clientY - rect.height);
      }

      contextMenuLeft.value = left;
      contextMenuTop.value = top;
    }
  });

  // 点击其他地方时隐藏菜单
  const hideContextMenu = () => {
    contextMenuVisible.value = false;
    document.removeEventListener("click", hideContextMenu);
  };

  // 添加点击监听器
  setTimeout(() => {
    document.addEventListener("click", hideContextMenu);
  }, 0);

  // 把焦点转移到菜单第一个 item,这样键盘导航立即可用
  nextTick(() => {
    const items = contextMenuRef.value?.querySelectorAll<HTMLElement>('[role="menuitem"]')
    if (items && items.length > 0) {
      items[0].focus()
    }
  })
}

// 关闭右键菜单(键盘 Esc)
function closeContextMenu() {
  contextMenuVisible.value = false
  document.removeEventListener('click', () => {}) // 无害,清理可能残留的监听器
}

// 键盘 ↑↓ 在菜单项间循环焦点(roving tabindex)
function moveContextMenuFocus(direction: 1 | -1) {
  const items = contextMenuRef.value?.querySelectorAll<HTMLElement>('[role="menuitem"]')
  if (!items || items.length === 0) return
  const active = document.activeElement as HTMLElement | null
  const currentIndex = active ? Array.from(items).indexOf(active) : -1
  const nextIndex = (currentIndex + direction + items.length) % items.length
  items[nextIndex].focus()
}

// 撤销提交 (Revert)
async function revertCommit(commit: LogItem | null) {
  if (!commit) return;

  try {
    // 询问确认
    await ElMessageBox.confirm(
      `${$t('@A1833:确定要撤销提交 ')}${commit.hash.substring(
        0,
        7
      )}${$t('@A1833: 吗？这将创建一个新的提交来撤销这次提交的更改。')}`,
      "撤销提交确认",
      {
        confirmButtonText: "确认",
        cancelButtonText: "取消",
        type: "warning",
      }
    );

    // 发送请求
    const response = await fetch("/api/revert-commit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: commit.hash }),
    });

    const result = await response.json();

    if (result.success) {
      ElMessage.success(result.message || "已成功撤销提交");
      // 刷新日志
      refreshLog();
      // 刷新Git状态
      gitStore.fetchStatus();
      // 添加: 刷新分支状态
      gitStore.getBranchStatus();
    } else {
      ElMessage.error(result.error || "撤销提交失败");
    }
  } catch (error: any) {
    if (error !== "cancel") {
      ElMessage.error("撤销提交失败: " + (error.message || error));
    }
  }
}

// Cherry-pick提交
async function cherryPickCommit(commit: LogItem | null) {
  if (!commit) return;

  try {
    // 询问确认
    await ElMessageBox.confirm(
      `${$t('@A1833:确定要将提交 ')}${commit.hash.substring(0, 7)}${$t('@A1833: Cherry-Pick 到当前分支吗？')}`,
      "Cherry-Pick确认",
      {
        confirmButtonText: "确认",
        cancelButtonText: "取消",
        type: "warning",
      }
    );

    // 发送请求
    const response = await fetch("/api/cherry-pick-commit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: commit.hash }),
    });

    const result = await response.json();

    if (result.success) {
      ElMessage.success(result.message || "已成功Cherry-Pick提交");
      // 刷新日志
      refreshLog();
      // 刷新Git状态
      gitStore.fetchStatus();
      // 添加: 刷新分支状态
      gitStore.getBranchStatus();
    } else {
      ElMessage.error(result.error || "Cherry-Pick提交失败");
    }
  } catch (error: any) {
    if (error !== "cancel") {
      ElMessage.error("Cherry-Pick提交失败: " + (error.message || error));
    }
  }
}

// 复制提交完整内容（diff）
async function copyCommitContent(commit: LogItem | null) {
  if (!commit) return;
  try {
    const response = await fetch(`/api/commit-diff-full?hash=${encodeURIComponent(commit.hash)}`);
    const result = await response.json();
    if (!result.success) {
      ElMessage.error(`${$t('@A1833:复制提交内容失败: ')}${result.error}`);
      return;
    }
    await navigator.clipboard.writeText(result.content);
    ElMessage.success(`${$t('@A1833:已复制提交内容: ')}${commit.hash.substring(0, 7)}`);
  } catch (error) {
    ElMessage.error(`${$t('@A1833:复制提交内容失败: ')}${(error as Error).message}`);
  }
}

// 复制提交哈希
async function copyCommitHash(commit: LogItem | null) {
  if (!commit) return;
  
  try {
    await navigator.clipboard.writeText(commit.hash);
    ElMessage.success(`${$t('@A1833:已复制提交哈希: ')}${commit.hash.substring(0, 7)}`);
  } catch (error) {
    ElMessage.error(`${$t('@A1833:复制提交哈希失败: ')}${(error as Error).message}`);
  }
}

// 重置到指定提交(hard)
async function resetToCommit(commit: LogItem | null) {
  if (!commit) return;

  try {
    // 询问确认
    await ElMessageBox.confirm(
      `${$t('@A1833:确定要将当前分支重置(hard)到提交 ')}${commit.hash.substring(0, 7)} 吗？
      
      警告：这将丢失该提交之后的所有更改！`,
      "重置确认",
      {
        confirmButtonText: "确认重置",
        cancelButtonText: "取消",
        type: "warning",
        dangerouslyUseHTMLString: true
      }
    );

    // 发送请求 - 创建一个API接口用于重置到指定提交
    const response = await fetch("/api/reset-to-commit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ hash: commit.hash }),
    });

    const result = await response.json();

    if (result.success) {
      ElMessage.success(result.message || "已成功重置到指定提交");
      // 刷新日志
      refreshLog();
      // 刷新Git状态
      gitStore.fetchStatus();
      // 刷新分支状态
      gitStore.getBranchStatus();
    } else {
      ElMessage.error(result.error || "重置到指定提交失败");
    }
  } catch (error: any) {
    if (error !== "cancel") {
      ElMessage.error("重置到指定提交失败: " + (error.message || error));
    }
  }
}

// 检查表格是否滚动到底部并加载更多数据
function checkAndLoadMore() {
  if (
    !gitStore.hasMoreData ||
    isLoadingMore.value ||
    isLoading.value ||
    showAllCommits.value
  ) {
    return;
  }

  if (!tableBodyWrapper.value) {
    setupTableScrollListener();
    return;
  }

  const { scrollTop, scrollHeight, clientHeight } = tableBodyWrapper.value;
  const scrollDistance = scrollHeight - scrollTop - clientHeight;

  if (scrollDistance <= 50) {
    loadMoreLogs();
  }
}

// 添加全屏状态变量
const isFullscreen = ref(false);

// 切换全屏模式
function toggleFullscreen() {
  isFullscreen.value = !isFullscreen.value;
}
</script>

<template>
  <div class="card" :class="{ 'fullscreen-mode': isFullscreen }">
    <!-- 固定头部区域 -->
    <div class="log-header">
      <div class="header-left">
        <h2>{{ $t('@A1833:提交历史') }}</h2>
      </div>

      <div class="log-actions">
        <!-- 分支图开关 -->
        <IconButton
          :tooltip="showGraph ? $t('@A1833:隐藏分支图') : $t('@A1833:显示分支图')"
          :active="showGraph"
          custom-class="graph-toggle-button"
          @click="showGraph = !showGraph"
        >
          <svg viewBox="0 0 24 24" width="1em" height="1em" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" style="display:block">
            <circle cx="6" cy="5" r="2.2" />
            <circle cx="6" cy="19" r="2.2" />
            <circle cx="18" cy="9" r="2.2" />
            <path d="M6 7.2v9.6" />
            <path d="M18 11.2c0 4-4 4.8-9.2 5.6" />
          </svg>
        </IconButton>

        <!-- 筛选按钮 -->
        <IconButton
          :tooltip="filterVisible ? $t('@A1833:隐藏筛选') : $t('@A1833:显示筛选')"
          :active="filterVisible"
          custom-class="filter-button"
          @click="filterVisible = !filterVisible"
        >
          <el-icon><Filter /></el-icon>
        </IconButton>
        
        <!-- 全屏按钮 -->
        <IconButton
          :tooltip="isFullscreen ? $t('@A1833:退出全屏') : $t('@A1833:全屏显示')"
          :active="isFullscreen"
          custom-class="fullscreen-button"
          @click="toggleFullscreen"
        >
          <el-icon v-if="!isFullscreen"><FullScreen /></el-icon>
          <el-icon v-else><Minimize /></el-icon>
        </IconButton>
        
        <!-- 刷新按钮 -->
        <IconButton
          :tooltip="$t('@A1833:刷新日志')"
          custom-class="refresh-button"
          @click="refreshLog()"
        >
          <el-icon><RefreshRight /></el-icon>
        </IconButton>
      </div>
    </div>

    <!-- 筛选面板放在头部下方，但在内容区域之前 -->
    <div v-if="filterVisible" class="filter-panel-header">
      <div class="filter-form">
        <div class="filter-item">
          <el-select
            v-model="authorFilter"
            :placeholder="$t('@A1833:选择作者')"
            :aria-label="$t('@A1833:作者')"
            multiple
            clearable
            filterable
            class="filter-input"
            size="small"
          >
            <template #prefix>
              <span class="compact-label">{{ $t('@A1833:作者') }}</span>
            </template>
            <el-option
              v-for="author in availableAuthors"
              :key="author"
              :label="author"
              :value="author"
            />
          </el-select>
        </div>

        <div class="filter-item">
          <el-select
            v-model="branchFilter"
            :placeholder="$t('@A1833:选择分支')"
            :aria-label="$t('@A1833:分支')"
            multiple
            clearable
            filterable
            class="filter-input"
            size="small"
          >
            <template #prefix>
              <span class="compact-label">{{ $t('@A1833:分支') }}</span>
            </template>
            <el-option
              v-for="branch in availableBranches"
              :key="branch"
              :label="branch"
              :value="branch"
            />
          </el-select>
        </div>

        <div class="filter-item">
          <el-input
            v-model="messageFilter"
            :placeholder="$t('@A1833:提交信息关键词')"
            :aria-label="$t('@A1833:提交信息关键词')"
            clearable
            class="filter-input"
            size="small"
            @keyup.enter="applyFilters"
          >
            <template #prefix>
              <span class="compact-label">{{ $t('@A1833:信息') }}</span>
            </template>
          </el-input>
        </div>

        <div class="filter-item">
          <el-date-picker
            v-model="dateRangeFilter"
            type="daterange"
            :range-separator="$t('@A1833:至')"
            :start-placeholder="$t('@A1833:开始日期')"
            :end-placeholder="$t('@A1833:结束日期')"
            :aria-label="$t('@A1833:日期')"
            format="YYYY-MM-DD"
            value-format="YYYY-MM-DD"
            class="filter-input date-range"
            size="small"
          >
            <template #prefix>
              <span class="compact-label">{{ $t('@A1833:日期') }}</span>
            </template>
          </el-date-picker>
        </div>

        <div class="filter-actions">
          <el-button
            type="primary"
            size="small"
            @click="applyFilters"
            class="filter-action-button"
            >{{ $t('@A1833:应用') }}</el-button
          >
          <el-button
            type="info"
            size="small"
            @click="resetFilters"
            class="filter-action-button"
            >{{ $t('@A1833:重置') }}</el-button
          >
        </div>
      </div>
    </div>

    <!-- 内容区域，添加上边距以避免被固定头部遮挡 -->
    <div
      class="content-area"  
      :class="{ 'with-filter': filterVisible }"
    >
      <div v-if="errorMessage && gitStore.isGitRepo" role="alert" class="log-error">{{ errorMessage }}</div>
      <div v-else-if="!gitStore.isGitRepo" class="log-empty-state">
        <el-icon class="log-empty-icon"><Document /></el-icon>
        <span class="log-empty-text">{{ $t('@A1833:暂无提交记录') }}</span>
      </div>
      <div class="content-area-content" v-else>
        <!-- 表格视图 -->
        <div class="table-view-container">
          <el-table
            ref="tableRef"
            :data="filteredLogs"
            size="small"
            v-loading="isLoading"
            class="log-table compact-table"
            :empty-text="isLoading ? $t('@A1833:加载中…') : $t('@A1833:没有匹配的提交记录')"
            height="450"
            @row-contextmenu="handleContextMenu"
            @row-click="(row) => viewCommitDetail(row)"
          >

            <!-- Git 分支图列(最左侧) -->
            <el-table-column
              v-if="showGraph"
              :width="graphColumnWidth"
              class-name="graph-column"
              align="center"
            >
              <template #default="scope">
                <CommitGraphCell
                  v-if="graphRowMap.get(scope.row.hash)"
                  :layout="graphRowMap.get(scope.row.hash)!"
                  :width="graphColumnWidth"
                />
              </template>
            </el-table-column>
            <el-table-column :label="$t('@A1833:提交信息')" min-width="300">
              <template #default="scope">
                <div class="commit-message-cell">
                  <!-- 分支信息和提交信息水平排列 -->
                  <div class="message-content">
                    <!-- 分支信息 -->
                    <div v-if="scope.row.branch" class="branch-container">
                      <el-tag
                        v-for="(ref, index) in scope.row.branch.split(',')"
                        :key="index"
                        size="small"
                        :type="getBranchTagType(ref)"
                        class="branch-tag"
                      >
                        {{ formatBranchName(ref) }}
                      </el-tag>
                    </div>
                    <!-- 提交信息（hover 显示完整内容预览） -->
                    <el-tooltip
                      v-if="scope.row.message"
                      :content="scope.row.message"
                      placement="top"
                      :show-after="350"
                      :disabled="!isMessageTruncated(scope.row.message)"
                      popper-class="commit-message-tooltip"
                    >
                      <span class="message-text">{{ scope.row.message }}</span>
                    </el-tooltip>
                    <el-button
                      :icon="CopyDocument"
                      size="small"
                      @click.stop="copyPureMessage(scope.row.message)"
                      class="copy-message-btn"
                      :title="$t('@A1833:复制纯净提交信息（不含类型前缀）')"
                      :aria-label="$t('@A1833:复制纯净提交信息（不含类型前缀）')"
                    />
                  </div>
                </div>
              </template>
            </el-table-column>
            <el-table-column prop="date" class-name="commit-date-cell" :label="$t('@A1833:日期')" min-width="130" width="150" resizable />
            <el-table-column :label="$t('@A1833:作者')" min-width="90" width="120" resizable>
              <template #default="scope">
                <el-tooltip
                  :content="scope.row.email"
                  placement="top"
                  :show-after="200"
                >
                  <span class="author-name">{{ scope.row.author }}</span>
                </el-tooltip>
              </template>
            </el-table-column>
            <el-table-column :label="$t('@A1833:哈希')" min-width="78" width="78" align="center" resizable>
              <template #default="scope">
                <el-tooltip
                  :content="scope.row.hash"
                  placement="top"
                  :show-after="300"
                >
                  <button
                    type="button"
                    class="commit-hash"
                    :title="$t('@A1833:点击复制完整哈希')"
                    :aria-label="$t('@A1833:复制提交哈希 {hash}', { hash: scope.row.hash.substring(0, 7) })"
                    @click.stop="copyCommitHash(scope.row as LogItem)"
                  >{{ scope.row.hash.substring(0, 7) }}</button>
                </el-tooltip>
              </template>
            </el-table-column>
          </el-table>
        </div>
      </div>
    </div>

    <!-- 提交详情弹窗 -->
    <CommonDialog
      v-model="commitDetailVisible"
      :title="`${$t('@A1833:提交详情: ')}${
        selectedCommit?.hash ? selectedCommit.hash : $t('@A1833:未知')
      }`"
      size="fullscreen"
      type="flex"
      heightMode="fixed"
      destroy-on-close
      custom-class="commit-detail-dialog"
    >
      <div v-loading="isLoadingCommitDetail" class="commit-detail-container">
        <!-- 提交基本信息 -->
        <div v-if="selectedCommit" class="commit-info">
          <div class="commit-info-row">
            <div class="info-item date-item">
              <span class="info-label">{{ $t('@A1833:日期') }}</span>
              <span class="info-value">{{ selectedCommit.date }}</span>
            </div>
            <div class="info-item branch-item">
              <span class="info-label">{{ $t('@A1833:所在分支') }}</span>
              <div v-if="selectedCommitBranches.length > 0" class="branch-container">
                <el-tag
                  v-for="name in selectedCommitBranches"
                  :key="name"
                  size="small"
                  :type="getBranchTagType(name)"
                  class="branch-tag"
                >
                  {{ formatBranchName(name) }}
                </el-tag>
              </div>
              <span v-else class="info-value info-value-muted">{{ $t('@A1833:暂不属于任何分支') }}</span>
            </div>
            <div class="info-item message-item">
              <span class="info-label">{{ $t('@A1833:提交信息') }}</span>
              <div class="info-message-wrapper">
                <div class="info-message-title">{{ commitMessageTitle }}</div>
                <div
                  v-if="commitMessageExpanded && hasCommitMessageBody"
                  class="info-message-body"
                  v-html="commitMessageBodyHtml"
                ></div>
              </div>
              <button
                v-if="hasCommitMessageBody"
                class="info-message-toggle"
                @click="commitMessageExpanded = !commitMessageExpanded"
              >
                {{ commitMessageExpanded ? $t('@A1833:收起') : $t('@A1833:展开') }}
                <span
                  class="info-message-toggle-icon"
                  :class="{ 'is-expanded': commitMessageExpanded }"
                >▾</span>
              </button>
            </div>
          </div>
        </div>

        <!-- 变更文件列表和差异 -->
        <FileDiffViewer
          :files="commitFilesForViewer"
          :loading="isLoadingCommitDetail"
          :diffContent="commitDiff"
          :selectedFile="selectedCommitFile"
          :plainText="false"
          :compareMode="commitFileViewMode !== 'diff'"
          :compareOriginal="commitCompareOriginal"
          :compareModified="commitCompareModified"
          context="commit-detail"
          :commit-hash="selectedCommit?.hash"
          :emptyText="$t('@A1833:没有找到变更文件')"
          :show-vscode-button="toolsStore.vscodeAvailable"
          @file-select="handleCommitFileSelect"
          @open-file="handleOpenFile"
          @open-with-vscode="handleOpenWithVSCode"
          @open-in-editor="handleOpenInEditor"
        >
          <template #header-extra>
            <el-button size="small" :type="commitFileViewMode === 'diff' ? 'primary' : 'default'" @click="handleCommitDiffOnly">
              {{ $t('@A1833:仅显示差异') }}
            </el-button>
            <el-button size="small" :type="commitFileViewMode !== 'diff' ? 'primary' : 'default'" @click="handleCommitFullCompare">
              {{ $t('@A1833:显示完整对比') }}
            </el-button>
            <el-button size="small" :disabled="!selectedCommitFile" @click="copyCommitFileDiff">
              {{ $t('@A1833:复制差异') }}
            </el-button>
          </template>
        </FileDiffViewer>
      </div>
    </CommonDialog>
  </div>
  <!-- 添加右键菜单 -->
  <ul
    v-show="contextMenuVisible"
    class="context-menu"
    :class="{ 'fullscreen-context-menu': isFullscreen }"
    :style="{ top: contextMenuTop + 'px', left: contextMenuLeft + 'px' }"
    ref="contextMenuRef"
    role="menu"
    :aria-label="$t('@A1833:提交操作菜单')"
    @keydown.esc.prevent="closeContextMenu"
    @keydown.down.prevent="moveContextMenuFocus(1)"
    @keydown.up.prevent="moveContextMenuFocus(-1)"
  >
    <li
      class="context-menu-item"
      role="menuitem"
      tabindex="-1"
      @click="viewCommitDetail(selectedContextCommit)"
      @keydown.enter.prevent="viewCommitDetail(selectedContextCommit)"
      @keydown.space.prevent="viewCommitDetail(selectedContextCommit)"
    >
      <i class="el-icon-view" aria-hidden="true"></i> {{ $t('@A1833:查看详情') }}
    </li>
    <li class="context-menu-item" role="menuitem" tabindex="-1" @click="copyCommitHash(selectedContextCommit)" @keydown.enter.prevent="copyCommitHash(selectedContextCommit)" @keydown.space.prevent="copyCommitHash(selectedContextCommit)">
      <i class="el-icon-document-copy" aria-hidden="true"></i> {{ $t('@A1833:复制提交哈希') }}
    </li>
    <li class="context-menu-item" role="menuitem" tabindex="-1" @click="copyCommitContent(selectedContextCommit)" @keydown.enter.prevent="copyCommitContent(selectedContextCommit)" @keydown.space.prevent="copyCommitContent(selectedContextCommit)">
      <i class="el-icon-document" aria-hidden="true"></i> {{ $t('@A1833:复制提交内容') }}
    </li>
    <li class="context-menu-item" role="menuitem" tabindex="-1" @click="resetToCommit(selectedContextCommit)" @keydown.enter.prevent="resetToCommit(selectedContextCommit)" @keydown.space.prevent="resetToCommit(selectedContextCommit)">
      <i class="el-icon-refresh-right" aria-hidden="true"></i> {{ $t('@A1833:重置到该提交(hard)') }}
    </li>
    <li class="context-menu-item" role="menuitem" tabindex="-1" @click="revertCommit(selectedContextCommit)" @keydown.enter.prevent="revertCommit(selectedContextCommit)" @keydown.space.prevent="revertCommit(selectedContextCommit)">
      <i class="el-icon-delete" aria-hidden="true"></i> {{ $t('@A1833:撤销提交 (Revert)') }}
    </li>
    <li
      class="context-menu-item"
      role="menuitem"
      tabindex="-1"
      @click="cherryPickCommit(selectedContextCommit)"
      @keydown.enter.prevent="cherryPickCommit(selectedContextCommit)"
      @keydown.space.prevent="cherryPickCommit(selectedContextCommit)"
    >
      <i class="el-icon-edit" aria-hidden="true"></i> Cherry{{ $t('@A1833:-Pick 到当前分支') }}
    </li>
  </ul>
</template>
<style scoped lang="scss">
.fullscreen-mode .log-header {
  margin-bottom: 10px;
  box-shadow: var(--shadow-md);
}

.header-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-lg);
}

.card .log-header {
  padding-inline: var(--spacing-lg);
}

.card .log-header h2 {
  /* 2026-12-25 字号阶梯：区块 H2 14 → 16 */
  font-size: var(--font-size-md);
  font-weight: 600;
  display: flex;
  align-items: center;
  gap: 8px;
}

.card .log-header h2::before {
  content: '';
  width: 4px;
  height: 14px;
  border-radius: var(--radius-xs);
  background: var(--color-primary);
}

.log-actions {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
}

/* 优化按钮样式 */
.action-button {
  padding: var(--spacing-sm) var(--spacing-base);
}

.action-button:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
}




/* 图标按钮专用的更小尺寸 */
.icon-only-button {
  min-width: unset !important;
  padding: var(--spacing-sm) !important;
  width: 28px !important;
  height: 28px !important;
  border-radius: 6px !important;
}

.content-area {
  flex: 1;
  min-height: 100px;
  height: calc(100% - 52px);
  display: flex;
  flex-direction: column;
  overflow: auto;
}

.content-area-content {
  height: 100%;
  display: flex;
  flex-direction: column;
}

/* 空状态 */
.log-empty-state {
  flex: 1;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: var(--spacing-base);
  color: var(--text-meta);
}

.log-empty-icon {
  font-size: 40px;
  opacity: 0.5;
}

.log-empty-text {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.content-area.with-filter {
  height: calc(100% - 52px - 60px); /* 减去header高度和filter高度 */
  padding-top: 0;
}

/* 确保内容区域内的直接子元素占满高度 */
.content-area > div {
  flex: 1;
  display: flex;
  flex-direction: column;
}

/* 优化表格区域 */
.el-table {
  border-radius: var(--radius-lg);
  overflow: hidden;
}

:deep(.el-table__header) th {
  font-weight: 600;
  height: 36px;
  /* 2026-12-25 字号阶梯：表头 12 → 13，与提交消息 13 对齐、与监控端口表 13 一致 */
  font-size: var(--font-size-mid);
}

:deep(.el-table__row) {
  transition: var(--transition-ui-base);
  cursor: pointer;
}

:deep(.el-table__cell) {
  padding: 0;
  font-size: var(--font-size-sm);
}

.branch-container {
  display: flex;
  flex-wrap: wrap;
  gap: var(--spacing-sm);
  margin-right: var(--spacing-sm);
  flex-shrink: 0;
}

.branch-tag {
  margin-right: 0;
  border-radius: var(--radius-base);
  transition: var(--transition-ui-base);
  font-size: var(--font-size-xs);
  padding: 0 var(--spacing-sm);
  height: 14px;
  line-height: 14px;
}

.branch-tag:hover {
  transform: scale(1.02);
  box-shadow: var(--shadow-sm);
}

.branch-tag:active {
  transform: scale(0.98);
}

.branch-tag:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
}

.commit-count {
  margin-bottom: var(--spacing-md);
  
  color: var(--text-secondary);
  text-align: right;
}

.scale-info {
  
  color: var(--text-secondary);
  padding: var(--spacing-sm) 10px;
  border-radius: var(--radius-base);
  border: 1px solid var(--border-card);
}

.author-name {
  cursor: pointer;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  display: inline-block;
  max-width: 100%;
  font-weight: 500;
  font-size: var(--font-size-sm);
}

.commit-hash {
  cursor: pointer;
  color: var(--commit-hash-fg);
  font-family: 'JetBrains Mono', 'Fira Code', 'Consolas', monospace;
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  border-radius: var(--radius-base);
  padding: 2px 5px;
  background-color: var(--commit-hash-bg);
  transition: var(--transition-ui-base);
  /* 按钮重置:保持 span 视觉 */
  border: none;
  font-size: inherit;
  line-height: inherit;
  font-size: var(--font-size-xs);
  letter-spacing: 0.2px;
  user-select: none;
  display: inline-block;
  line-height: 1.4;
}

.commit-hash:hover {
  text-decoration: none;
  background-color: color-mix(in srgb, var(--commit-hash-bg) 70%, var(--color-primary) 30%);
  box-shadow: var(--shadow-sm);
}

.commit-hash:active {
  background-color: color-mix(in srgb, var(--commit-hash-bg) 50%, var(--color-primary) 50%);
  transform: scale(0.96);
}

/* 日期列:等宽数字,避免逐行抖动 */
:deep(.commit-date-cell) {
  font-variant-numeric: tabular-nums;
}

.commit-detail-container {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

/* 提交信息区域 */
.commit-info {
  flex-shrink: 0;
  background: var(--bg-panel);
  border-radius: var(--radius-lg);
  padding: var(--spacing-lg);
  box-shadow: var(--shadow-md);
  transition: var(--transition-all);
}

.commit-info-row {
  display: flex;
  flex-direction: row;
  gap: var(--spacing-2xl);
  align-items: center;
  flex-wrap: wrap;
}

.info-item {
  display: flex;
  gap: var(--spacing-base);
  align-items: center;
}

.date-item {
  flex-shrink: 0;
}

.branch-item {
  flex-shrink: 0;
  max-width: 100%;
}

.info-value-muted {
  color: var(--text-secondary);
  font-weight: 400;
  font-style: italic;
}

.message-item {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: row;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: var(--spacing-base);
}

.info-label {
  font-weight: 600;
  color: var(--color-warning-dark);
  
  flex-shrink: 0;
  white-space: nowrap;
}

.info-value {
  color: var(--text-primary);
  
  font-weight: 500;
  white-space: nowrap;
}

.info-message {
  color: var(--text-primary);

  line-height: 1.6;
  word-break: break-word;
  flex: 1;
}

.info-message-wrapper {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  flex: 1;
  min-width: 0;
}

.info-message-title {
  color: var(--text-primary);
  font-weight: 500;
  line-height: 1.6;
  word-break: break-word;
}

.info-message-body {
  color: var(--text-primary);
  line-height: 1.6;
  word-break: break-word;
  white-space: pre-wrap;
  padding-top: var(--spacing-sm);
  border-top: 1px dashed var(--border-card);
}

.info-message-toggle {
  align-self: center;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  background: transparent;
  border: 1px solid var(--border-card);
  border-radius: var(--radius-base);
  padding: 2px 8px;
  font-size: var(--font-size-xs);
  color: var(--color-primary);
  cursor: pointer;
  transition: var(--transition-ui-base);
}

.info-message-toggle:hover {
  background: var(--bg-panel);
  border-color: var(--color-primary);
}

.info-message-toggle-icon {
  transition: transform var(--transition-base);
  display: inline-block;
}

.info-message-toggle-icon.is-expanded {
  transform: rotate(180deg);
}

/* 提交详情弹窗样式 */
:deep(.commit-detail-dialog .el-dialog__body) {
  display: flex;
  flex-direction: column;
  overflow: hidden;
  background-color: var(--bg-container);
}

/* 滚动条样式 */
.diff-content::-webkit-scrollbar,
.files-list::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.diff-content::-webkit-scrollbar-thumb,
.files-list::-webkit-scrollbar-thumb {
  background-color: rgba(144, 147, 153, 0.3);
  border-radius: var(--radius-base);
}

.diff-content::-webkit-scrollbar-thumb:hover,
.files-list::-webkit-scrollbar-thumb:hover {
  background-color: rgba(144, 147, 153, 0.5);
}

.diff-content::-webkit-scrollbar-track,
.files-list::-webkit-scrollbar-track {
  background-color: transparent;
}

/* Firefox滚动条配色（宽度由全局统一控制，当前隐藏不显示） */
.diff-content,
.files-list {
  scrollbar-color: rgba(144, 147, 153, 0.3) transparent;
}

.filter-panel-header {
  background-color: var(--bg-panel);
  padding: var(--spacing-sm);
  margin-bottom: var(--spacing-base);
  border-radius: var(--radius-lg);
  box-shadow: 0 2px 12px 0 rgba(0, 0, 0, 0.05);
  transition: var(--transition-ui-slow);
  width: 100%;
  position: sticky;
  top: 36px; /* 紧贴log-header下方 */
  z-index: 99;
}

.fullscreen-mode .filter-panel-header {
  position: sticky;
  top: 60px;
  z-index: 9;
  background-color: var(--bg-container);
  width: 100%;
  border-radius: 0;
  box-shadow: var(--shadow-md);
}

.filter-form {
  display: flex;
  gap: var(--spacing-sm);
  align-items: center;
  justify-content: space-between;
}

.filter-item {
  flex: 1;
}

.filter-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  white-space: nowrap;
  flex-shrink: 0;
}

.filter-input {
  width: 100%;
}

.filter-input.date-range {
  width: 100%;
  max-width: 230px;
}

:deep(.el-range-editor.el-range-editor--small) {
  width: 230px !important;
  min-width: 230px !important;
}

:deep(.el-date-editor.date-range) {
  width: 230px !important;
}

.compact-label {
  color: var(--text-meta);
  font-size: var(--font-size-sm);
  margin-right: 4px;
  white-space: nowrap;
  font-weight: bold;
  border-right: 1px solid var(--border-card);
  padding-right: var(--spacing-sm);
}

.filter-action-button {
  padding: var(--spacing-xs) var(--spacing-md);
  border-radius: var(--radius-md);
  transition: var(--transition-ui-slow);
  min-width: 60px;
  font-weight: 500;
}

.filter-action-button:hover {
  transform: translateY(-2px);
  box-shadow: var(--shadow-md);
}

/* 表格视图容器简化 */
.table-view-container {
  height: 100%;
  display: flex;
  flex-direction: column;
  flex: 1;
}

.log-table {
  --el-table-border-color: var(--border-color-light);
  --el-table-header-bg-color: var(--bg-panel);
  --el-table-row-hover-bg-color: var(--tint-primary-06);
  --el-table-header-text-color: var(--text-secondary);
  flex: 1;
  width: 100%;
}

/* 图列: td 相对定位, 让里面的 SVG 包装层 absolute 铺满整个单元格(=实际行高) */
:deep(.graph-column) {
  padding: 0 !important;
  position: relative;
}

:deep(.graph-column .cell) {
  padding: 0 !important;
  line-height: 0;
}

/* 提交信息单元格样式 */
.commit-message-cell {
  display: flex;
  align-items: center;
  min-height: 26px;
}

.message-content {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  width: 100%;
}

.log-table :deep(.commit-date-cell .cell),
.log-table .author-name {
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}

.message-text {
  font-size: var(--font-size-mid);
  font-weight: 400;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  flex: 1;
  min-width: 0;
  line-height: var(--line-height-tight);
  font-feature-settings: "tnum" 1;
  font-variant-numeric: tabular-nums;
  cursor: default;
}

.message-text:hover {
  color: var(--text-primary);
}

:deep(.el-table__cell) {
  color: var(--text-primary);
}

.copy-message-btn {
  opacity: 0;
  transition: opacity var(--transition-base) ease;
  padding: var(--spacing-sm);
  min-width: auto;
  height: auto;
}

.commit-message-cell:hover .copy-message-btn {
  opacity: 1;
}

.copy-message-btn:hover {
  color: var(--color-primary);
}

.copy-hash-btn {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  transition: color var(--transition-base);
}

.copy-hash-btn:hover {
  color: var(--color-primary);
}

.fullscreen-mode .log-table {
  height: 100%;
}

/* 添加底部加载更多相关样式 */
.load-more-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  padding: var(--spacing-base) 0;
  border-top: 1px dashed var(--border-card);
  gap: var(--spacing-base);
}

.pagination-info {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  margin-bottom: var(--spacing-sm);
}

/* 右键菜单样式 */
.context-menu {
  position: fixed;
  background: var(--bg-container);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-base);
  box-shadow: var(--shadow-md);
  padding: 6px 0;
  z-index: var(--z-overlay-page);
  min-width: 200px;
  animation: fadeIn var(--transition-fast) ease-out;
}

@keyframes fadeIn {
  from {
    opacity: 0;
    transform: translateY(5px);
  }
  to {
    opacity: 1;
    transform: translateY(0);
  }
}

.context-menu-item {
  padding: 10px var(--spacing-lg);
  cursor: pointer;
  list-style: none; /* 改用 ul/li 后去掉列表 marker */
  transition: background-color var(--transition-fast);
}

.context-menu-item:focus-visible {
  outline: var(--focus-outline);
  outline-offset: -2px;
  background-color: var(--bg-hover);
}

.context-menu-item {
  display: flex;
  align-items: center;
  transition: var(--transition-ui-base);
  color: var(--text-secondary);
}

.context-menu-item:hover {
  background-color: var(--bg-panel);
  color: var(--color-primary);
}

.context-menu-item i {
  margin-right: var(--spacing-sm);
  font-size: var(--font-size-md);
}

/* 添加全屏模式样式 */
.fullscreen-mode {
  position: fixed;
  top: 0;
  left: 0;
  width: 100vw;
  height: 100vh;
  z-index: var(--z-menu-float);
  margin: 0;
  border-radius: 0;
  border: none;
  box-shadow: none;
  background-color: var(--bg-container);
  display: flex;
  flex-direction: column;
  overflow: auto;
}

/* 全屏模式下的头部区域 */
.fullscreen-mode .log-header {
  position: sticky;
  top: 0;
  z-index: 10;
  background-color: var(--bg-container);
  padding: var(--spacing-lg);
  margin-bottom: 10px;
  width: 100%;
}

/* 全屏模式下的筛选面板 */
.fullscreen-mode .filter-panel-header {
  position: sticky;
  top: 60px;
  z-index: 9;
  background-color: var(--bg-container);
  width: 100%;
}

/* 全屏模式下的内容区域调整 */
.fullscreen-mode .content-area {
  height: calc(100vh); /* 减去头部高度和padding */
  max-height: none;
  flex: 1;
  overflow: auto;
}

/* 全屏模式下表格视图调整 */
.fullscreen-mode .el-table {
  height: calc(100vh - 60px); /* 减去头部和可能的筛选面板高度 */
}

/* 右键菜单样式 */
.context-menu {
  position: fixed;
  background: var(--bg-container);
  border: 1px solid var(--border-card);
  border-radius: var(--radius-lg);
  box-shadow: var(--shadow-lg);
  padding: 6px 0;
  z-index: var(--z-overlay-page);
  min-width: 200px;
  animation: fadeIn var(--transition-fast) ease-out;
}

/* 全屏模式下的右键菜单需要更高的z-index */
.fullscreen-context-menu {
  z-index: var(--z-menu-float-top); /* 增加z-index，确保在全屏模式下显示在最上层 */
}

/* 新增只显示图标的按钮样式 */
.icon-only-button {
  min-width: unset;
  width: 36px;
  height: 36px;
  padding: var(--spacing-base);
  border-radius: var(--radius-lg);
  display: flex;
  align-items: center;
  justify-content: center;
}

.icon-only-button .el-icon {
  margin-right: 0;
}
</style>

<!-- 添加表格列调整样式 -->
<style>
.el-table .el-table__cell .cell {
  word-break: break-all;
}

/* 提交信息 tooltip 气泡:限制宽度,长 commit message 友好换行 */
.el-popper.commit-message-tooltip {
  max-width: 480px;
  line-height: 1.5;
}
.el-popper.commit-message-tooltip .el-tooltip__content {
  white-space: pre-wrap;
  word-break: break-word;
}
</style>

