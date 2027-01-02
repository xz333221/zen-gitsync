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
import { ref, computed, onMounted, onUnmounted, h, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { io, Socket } from 'socket.io-client'
import { useConfigStore } from './configStore'
import { backendUrl } from '@/utils/backendUrl'
import { describePushFailure } from '@/utils/pushFailure'
import { unquoteGitStatusPath } from '@/utils/gitPathUnquote'

// getBranchStatus 检测到 ahead/behind/upstream 变化时,自动刷新右侧提交历史(log)
// 的最小间隔(毫秒)。防止 refresh 按钮连点 / 用户连续 commit 时反复触发 fetchLog。
const AUTO_LOG_REFRESH_INTERVAL_MS = 2000

// 页面重新聚焦时,若"刷新前后的工作区状态"不同,派发这个 window 事件,
// 让右侧提交历史(LogList)带自己的筛选条件重新拉第一页。
//
// 为什么派事件而不是直接调 store.fetchLog():LogList 组件里有作者 / 分支 / 关键词 /
// 日期筛选,fetchLog 拉的是**不带筛选**的原始第一页,直接写 gitStore.log 会被
// LogList 的 watch 整段覆盖 —— 用户正按作者筛选看历史,切回窗口一聚焦,筛选就被
// 悄悄清空了。走事件让 LogList 用自己的 loadLog 刷新,筛选与滚动位置都保留。
const GIT_LOG_AUTO_REFRESH_EVENT = 'git-log-auto-refresh'

// "初始化并提交"流程使用的首次提交信息。
// 刻意不走 i18n:提交信息是写进 git 历史的实体数据,不应该随界面语言变化。
export const DEFAULT_INITIAL_COMMIT_MESSAGE = 'chore: init'

// ── "初始化并提交"的规模预检 ────────────────────────────────────────────────
//
// 为什么需要它:一键初始化会对整个目录执行 `git add .`。目录里没有 .gitignore
// 时,node_modules / dist 这类生成目录会被整体纳入首个提交 —— 实测一个只有
// 20 多个源文件的 Vue 项目因此提交了 4298 个文件(node_modules 占 4272 个 /
// 114MB),推到远端后仓库 20MB,最后只能重写历史才清得掉。
//
// 判断数据来自 fileList(即 /api/status_porcelain,已带 --untracked-files=all),
// 统计的正是 `git add .` 会纳入的文件;已被 .gitignore 忽略的文件根本不在列表里,
// 所以忽略规则写好的项目不会被误报。
const INIT_COMMIT_FILE_COUNT_LIMIT = 1000

// 几乎不该进版本库的生成目录名(小写比较)。命中即视为可疑,不看文件总数 ——
// 小项目里 node_modules 可能只有几百个文件,单靠总数阈值抓不住。
const GENERATED_DIR_NAMES = new Set([
  // JS / TS
  'node_modules', 'bower_components', 'jspm_packages',
  'dist', 'build', 'out', 'coverage',
  '.next', '.nuxt', '.output', '.svelte-kit', '.parcel-cache', '.turbo', '.cache',
  // Python
  '.venv', 'venv', '__pycache__', '.tox', '.mypy_cache', '.pytest_cache',
  // 其他生态
  '.gradle', 'target', 'Pods'
])

export interface InitialCommitScopeEntry {
  // 相对仓库根的目录路径(生成目录可能是多级,如 frontend/node_modules)
  path: string
  count: number
}

export interface InitialCommitScope {
  // 即将进入首个提交的文件总数
  total: number
  // 命中的生成目录,按文件数倒序
  generated: InitialCommitScopeEntry[]
  // 文件数最多的前几个顶层目录,用来给出"大头在哪"的直觉
  topDirs: InitialCommitScopeEntry[]
  // 是否需要用户先确认再提交
  suspicious: boolean
}

// git status 单个文件的完整状态。
// staged / unstaged 分开表达，避免把「部分暂存(MM)」误当成纯已暂存：
//   MM → staged=true, unstaged=true（已暂存 + 另有未暂存修改）
//   M  → staged=true,  unstaged=false（仅已暂存）
//    M → staged=false, unstaged=true（仅未暂存）
// 重命名条目额外带 oldPath（旧路径），供提交接口传结构化 { path, from }。
export interface GitFileStatus {
  path: string
  type: string
  oldPath?: string
  indexStatus?: string
  workTreeStatus?: string
  // 真实 porcelain 解析出来的条目恒带这两个标志；允许可选以兼容调用方手写 { path, type } 夹具，
  // 读取时走 isStatusFileStaged / isStatusFileUnstaged 的兜底判据。
  staged?: boolean
  unstaged?: boolean
}

// POST /api/commit 的 paths 协议：普通路径字符串，或重命名 { path: 新路径, from: 旧路径 }
export type CommitPathSpec = string | { path: string; from?: string }

function classifyGitFileStatus(code: string, path: string, oldPath?: string): GitFileStatus {
  const indexStatus = code.charAt(0) || ' '
  const workTreeStatus = code.charAt(1) || ' '
  const conflictedCodes = new Set(['UU', 'AA', 'DD', 'AU', 'UA', 'DU', 'UD'])
  if (conflictedCodes.has(code)) {
    return { path, type: 'conflicted', indexStatus, workTreeStatus, staged: false, unstaged: false, ...(oldPath ? { oldPath } : {}) }
  }
  const isUntracked = code === '??'
  // intent-to-add(` A`): index 仅注册空 blob，实际内容在工作区，不算已暂存
  const staged = !isUntracked && indexStatus !== ' ' && indexStatus !== '?' && indexStatus !== '!'
  const unstaged = isUntracked
    || (workTreeStatus !== ' ' && workTreeStatus !== '?' && workTreeStatus !== '!')
  let type = 'other'
  if (isUntracked) {
    type = 'untracked'
  } else if (staged) {
    type = 'added'
  } else if (indexStatus === ' ' && workTreeStatus === 'M') {
    type = 'modified'
  } else if (indexStatus === ' ' && workTreeStatus === 'D') {
    type = 'deleted'
  } else if (indexStatus === ' ' && workTreeStatus === 'A') {
    type = 'intent-to-add'
  }
  return {
    path,
    type,
    indexStatus,
    workTreeStatus,
    staged,
    unstaged,
    ...(oldPath ? { oldPath } : {}),
  }
}

function isStatusFileStaged(file: { type: string; staged?: boolean }): boolean {
  return typeof file.staged === 'boolean' ? file.staged : file.type === 'added'
}

function isStatusFileUnstaged(file: { type: string; unstaged?: boolean }): boolean {
  return typeof file.unstaged === 'boolean'
    ? file.unstaged
    : ['modified', 'deleted', 'untracked', 'intent-to-add'].includes(file.type)
}

// 解析 git status porcelain 输出：
//   - 优先 NUL 分隔（git status --porcelain -z）：重命名是两条记录（新路径\0旧路径\0），
//     path / oldPath 各自独立，不靠 " -> " 字符串拼接。
//   - 兼容旧换行格式（历史单测 / 旧服务端），按行解析。
function parsePorcelainStatusText(statusText: string): GitFileStatus[] {
  if (!statusText) return []
  if (statusText.includes('\0')) {
    const records = statusText.split('\0')
    const files: GitFileStatus[] = []
    for (let i = 0; i < records.length; i++) {
      const record = records[i]
      if (!record || record.length < 3) continue
      const code = record.slice(0, 2)
      if (code === '!!') continue
      const path = record.slice(3)
      let oldPath: string | undefined
      if (code.charAt(0) === 'R' || code.charAt(0) === 'C') {
        oldPath = records[++i] || undefined
      }
      files.push(classifyGitFileStatus(code, path, oldPath))
    }
    return files
  }

  const files: GitFileStatus[] = []
  for (const line of statusText.split(/\r?\n/)) {
    const match = line.match(/^([ MADRCU\?TA!]{2})\s+(.+)$/)
    if (!match) continue
    const code = match[1]
    if (code === '!!') continue
    const rawPath = match[2]
    let path = unquoteGitStatusPath(rawPath)
    let oldPath: string | undefined
    if ((code.charAt(0) === 'R' || code.charAt(0) === 'C') && rawPath.includes(' -> ')) {
      const idx = rawPath.indexOf(' -> ')
      const oldRaw = rawPath.slice(0, idx)
      const newRaw = rawPath.slice(idx + 4)
      oldPath = unquoteGitStatusPath(oldRaw)
      path = unquoteGitStatusPath(newRaw)
    }
    files.push(classifyGitFileStatus(code, path, oldPath))
  }
  return files
}

// 找出仓库相对路径中第一个"生成目录"段,返回截止该段的目录前缀。
//   frontend/node_modules/vite/dist/x.js → frontend/node_modules
// 只检查目录段(不含最后一段文件名),避免把恰好叫 dist 的普通文件算进来。
export function findGeneratedDirPrefix(relPath: string): string | null {
  const segments = String(relPath || '').split('/').filter(Boolean)
  for (let i = 0; i < segments.length - 1; i++) {
    if (GENERATED_DIR_NAMES.has(segments[i].toLowerCase())) {
      return segments.slice(0, i + 1).join('/')
    }
  }
  return null
}

// 工具自身会在项目根留下的运行产物,同样不该进版本库。
//   .port —— `g ui` 启动时把实际监听端口写进 `cwd/.port`
//            (见 src/ui/server/utils/createSavePortToFile.js),供其它进程读取。
//            本仓库自己的 .gitignore 也忽略了它,用户项目里没有理由跟踪。
// 注意:这些是文件而非目录,所以不带 / 后缀。
export const RUNTIME_ARTIFACT_IGNORES: readonly string[] = ['.port']

// 「补充 .gitignore」实际要写入的规则 = 命中的生成目录(带 / 后缀)
//                                       + 工具运行产物。
// 抽成独立函数是为了可单测:规则拼错会直接写坏用户的 .gitignore。
export function buildInitialCommitGitignoreRules(scope: InitialCommitScope | null): string[] {
  const rules = (scope?.generated ?? []).map(item => `${item.path}/`)
  for (const extra of RUNTIME_ARTIFACT_IGNORES) {
    if (!rules.includes(extra)) rules.push(extra)
  }
  return rules
}

// 远程仓库信息(与后端 GET /api/remotes 的返回元素对应)
export interface RemoteInfo {
  name: string
  fetchUrl: string
  pushUrls: string[]
  hasExplicitPushUrls: boolean
  isPushDefault: boolean
  isUpstream: boolean
}

// 一键推送全部的逐远程结果(与 POST /api/push-all-remotes 的 results 元素对应)
export interface PushAllResult {
  name: string
  ok: boolean
  error?: string
}

export const useGitStore = defineStore('git', () => {
  // 获取configStore实例
  const configStore = useConfigStore()
  
  // 状态
  const currentBranch = ref('')
  const allBranches = ref<string[]>([])
  const userName = ref('')
  const userEmail = ref('')
  const isChangingBranch = ref(false)
  const isCreatingBranch = ref(false)
  const isGitRepo = ref(false) // 当前目录是否是Git仓库
  const lastCheckedTime = ref(0) // 上次检查Git仓库状态的时间戳

  // 添加远程仓库地址状态
  const remoteUrl = ref('') // 远程仓库地址
  const isLoadingRemoteUrl = ref(false) // 加载远程仓库地址的状态

  // 多远程仓库管理
  const remotes = ref<RemoteInfo[]>([]) // 全部远程仓库列表
  const isLoadingRemotes = ref(false)
  // 竞态保护：每次请求递增，只接受最新一次请求的响应（旧响应丢弃）
  let remotesRequestSeq = 0
  let statusRequestSeq = 0
  const pushDefaultRemote = ref('') // git remote.pushDefault 配置(可为空)
  const isRemoteManagerVisible = ref(false) // 远程管理弹窗可见性(RemoteRepoCard / PushButton 共用入口)
  const hasMultipleRemotes = computed(() => remotes.value.length > 1)
  // 最近一次「全部远程推送」的逐条结果,供远程管理弹窗展示明细
  const lastPushAllResults = ref<PushAllResult[]>([])

  // 新增Git操作状态
  const isPushing = ref(false)         // 推送中状态
  const isGitPulling = ref(false)      // 拉取中状态
  const isGitFetching = ref(false)     // 获取远程分支信息状态
  const isGitMerging = ref(false)      // 合并分支状态
  const isMergeInProgress = ref(false) // 是否处于 MERGING 中间状态（需要提交合并）

  // 添加分支状态相关变量
  const branchAhead = ref(0) // 当前分支领先远程分支的提交数
  const branchBehind = ref(0) // 当前分支落后远程分支的提交数
  const hasUpstream = ref(false) // 当前分支是否有上游分支
  const upstreamBranch = ref('') // 上游分支名称
  // 添加上次获取分支列表的时间戳
  const lastBranchesTime = ref(0)

  // 合并失败时待填充的默认合并消息
  const pendingMergeMessage = ref('')

  // 从 gitLogStore 导入的状态
  // Socket.io 实例
  const socketRef = ref<Socket | null>(null);
  
  // 当前项目信息
  const currentProjectPath = ref('')
  const currentProjectRoomId = ref('')
  
  // 状态
  const log = ref<any[]>([])
  const status = ref<{ staged: string[], unstaged: string[], untracked: string[] }>({
    staged: [],
    unstaged: [],
    untracked: []
  })
  // 移除不再使用的statusText，只保留解析后的文件列表
  // 添加fileList状态用于保存porcelain格式的状态（含 staged/unstaged 结构化标志）
  const fileList = ref<GitFileStatus[]>([])
  const isLoadingLog = ref(false)
  const isLoadingStatus = ref(false)
  // 状态读取的三态之一：idle(尚未读取) / loading(读取中) / success(已确认) / error(读取失败)
  // 失败时不清空 fileList，保留同一仓库上一次成功结果，由 UI 标注「未更新」并重试。
  const statusLoadState = ref<'idle' | 'loading' | 'success' | 'error'>('idle')
  const lastStatusError = ref('')
  // 用户配置(user.name / user.email)**问过服务端一次没有**。只服务一件事：让提交区在
  // "还不知道配置"时不要擅自按"未配置"渲染出引导卡（见 commitAreaNeeded）。
  // getUserInfo() 一回来就置位（失败也置位 —— 读不到就按未配置如实提示）。
  const userInfoLoadedOnce = ref(false)
  const isAddingFiles = ref(false)
  const isCommiting = ref(false)
  const isResetting = ref(false)
  
  // 提交历史分页状态
  const currentPage = ref(1)
  const hasMoreData = ref(true)
  const totalCommits = ref(0)

  // 自动刷新提交历史的节流时间戳(模块级,store 单例共享)
  // 用于 getBranchStatus 内 ahead/behind 变化时,2s 内只刷一次 log
  let lastAutoLogRefresh = 0

  // refreshStatusOnFocus 是否正在跑。visibilitychange 与 window focus 在
  // 切回标签页时同时触发,靠它去重(见 refreshStatusOnFocus)。
  let isFocusRefreshing = false

  // 最近一次「提交成功后的发布分支提示」实例与上下文快照。
  // 切分支 / 切项目 / 远程变更时只关闭这一条提示，不触碰其它 ElMessage。
  let activePublishToast: any = null
  function closePublishToast() {
    const toast = activePublishToast
    activePublishToast = null
    try { toast?.close?.() } catch { /* ignore */ }
  }
  // 发布提示只在当时的仓库/分支/远程上下文里有效：任一变化就关掉旧提示
  watch(currentBranch, closePublishToast)
  watch(() => configStore.currentDirectory, closePublishToast)
  watch(remotes, closePublishToast, { deep: true })
  watch(pushDefaultRemote, closePublishToast)
  
  // 在状态部分添加stash相关的状态变量
  const stashes = ref<{ id: string; description: string }[]>([])
  const isLoadingStashes = ref(false)
  const isApplyingStash = ref(false)
  const isDroppingStash = ref(false)
  const isSavingStash = ref(false)
  
  // 添加重置方法
  function $reset() {
    currentBranch.value = ''
    allBranches.value = []
    userName.value = ''
    userEmail.value = ''
    isChangingBranch.value = false
    isCreatingBranch.value = false
    isGitRepo.value = false
    lastCheckedTime.value = 0
    branchAhead.value = 0
    branchBehind.value = 0
    hasUpstream.value = false
    upstreamBranch.value = ''
    lastBranchesTime.value = 0
    isPushing.value = false
    isGitPulling.value = false
    isGitFetching.value = false
    isGitMerging.value = false
    remoteUrl.value = '' // 重置远程仓库地址
    isLoadingRemoteUrl.value = false
    remotes.value = []
    isLoadingRemotes.value = false
    pushDefaultRemote.value = ''
    isRemoteManagerVisible.value = false
    lastPushAllResults.value = []
    
    // 重置gitLogStore的状态
    log.value = []
    status.value = {
      staged: [],
      unstaged: [],
      untracked: []
    }
    fileList.value = []
    isLoadingLog.value = false
    isLoadingStatus.value = false
    statusLoadState.value = 'idle'
    lastStatusError.value = ''
    userInfoLoadedOnce.value = false
    isAddingFiles.value = false
    isCommiting.value = false
    isResetting.value = false
    // 作废在途远程请求，避免旧仓库的响应写回新仓库
    remotesRequestSeq++
    statusRequestSeq++
    // 清理选择模式与发布提示，防止旧仓库/旧分支状态残留
    exitSelectionMode()
    closePublishToast()
    
    // 重置提交历史分页状态
    currentPage.value = 1
    hasMoreData.value = true
    totalCommits.value = 0
  }

  // 工作区状态的指纹:文件列表(类型 + 路径)的 32 位 FNV-1a。
  //
  // 为什么需要它:页面聚焦只能看到"分支状态 + 文件列表"这两个便宜的信号,
  // 但用户真正关心的是"这段时间仓库被动过没有"。用户在 VSCode / CLI / 本项目
  // 的编排台里提交后回来,左侧列表要更新、右侧提交历史也要跟上;
  // 只靠 ahead/behind 会漏掉"提交后又 push 回同步"和"分支没变但文件变了"的情况。
  //
  // 逐字符算而不是 JSON.stringify / join:大仓库下 untracked 能到几千文件,
  // join 会额外分配几 MB 字符串,而 focus 是 alt-tab 就能触发的高频路径。
  function statusFingerprint(): string {
    const list = fileList.value
    let hash = 0x811c9dc5
    for (let i = 0; i < list.length; i++) {
      const key = `${list[i].type}:${list[i].path}`
      for (let j = 0; j < key.length; j++) {
        hash = (hash ^ key.charCodeAt(j)) >>> 0
        hash = Math.imul(hash, 0x01000193) >>> 0
      }
      // 条目分隔符:避免 ['a:b','c'] 与 ['a','b:c'] 撞成同一个指纹
      hash = Math.imul(hash ^ 0x0a, 0x01000193) >>> 0
    }
    return `${list.length}:${hash.toString(16)}`
  }

  // 页面重新聚焦(窗口 focus / 标签页可见)时的静默刷新。
  //
  // 刷新文件状态 + 分支上下游;只有"刷新前后的工作区指纹不同"才通知右侧
  // 提交历史重拉 —— focus 在 alt-tab 时非常频繁,没变化就不该有任何额外请求。
  // 与 getBranchStatus 里的自动刷 log 共用 lastAutoLogRefresh 节流,
  // 一次聚焦里两个信号都命中也只刷一次。
  //
  // forceBranch:手动点"刷新"时传 true,让分支状态绕过服务端的 5s 缓存
  // (聚焦刷新用 false,省掉一次多余的 symbolic-ref)。
  async function refreshStatusOnFocus(forceBranch = false) {
    // 非 Git 目录连 fileList 都没有,直接短路(下面两处 isGitRepo 判断是
    // fetchStatus / getBranchStatus 自己的守卫,这里提前返回省掉两次 Promise)
    if (!isGitRepo.value) return

    // visibilitychange 与 window focus 在"切回标签页"时会**同时**触发,
    // 不去重就是同一轮刷新跑两遍(两倍 git 子进程 + 两倍网络请求)
    if (isFocusRefreshing) return
    isFocusRefreshing = true

    try {
      const before = statusFingerprint()
      await Promise.all([
        fetchStatus(),            // 刷新文件状态
        getBranchStatus(forceBranch) // 刷新上下游信息
      ])
      const after = statusFingerprint()

      // 没变化 = 用户只是切了一下窗口,不该有任何额外请求。
      // 拿"刷新前的 fileList"当基线是刻意的:启动后第一次聚焦时 fileList 已经有值,
      // 所以这里天然有"之前"可比,不需要额外的持久化基线字段。
      if (before === after) return

      const now = Date.now()
      if (now - lastAutoLogRefresh < AUTO_LOG_REFRESH_INTERVAL_MS) {
        console.log(
          `[refreshStatusOnFocus] 工作区状态已变化,但在 ${AUTO_LOG_REFRESH_INTERVAL_MS}ms 节流窗口内,跳过自动刷新提交历史`
        )
        return
      }
      lastAutoLogRefresh = now

      console.log(
        `[refreshStatusOnFocus] 检测到工作区状态变化(${before} → ${after}),自动刷新右侧提交历史`
      )
      window.dispatchEvent(new CustomEvent(GIT_LOG_AUTO_REFRESH_EVENT, {
        detail: { reason: 'status-changed-on-focus' }
      }))
    } catch (error) {
      console.error('[refreshStatusOnFocus] 刷新失败:', error)
    } finally {
      isFocusRefreshing = false
    }
  }

  // 获取分支状态（领先/落后远程）
  async function getBranchStatus(forceRefresh = false, countOnly = false) {
    if (!isGitRepo.value) return;

    try {
      console.log($t('@C298B:获取分支状态...'));
      // 构建URL参数
      let url = '/api/branch-status';
      const params = [];
      if (forceRefresh) params.push('force=true');
      if (countOnly) params.push('countOnly=true');
      if (params.length > 0) url += '?' + params.join('&');

      const response = await fetch(url);
      const data = await response.json();

      if (data) {
        // 记录变更前的状态,用于检测是否需要自动刷新右侧提交历史
        // (LogList 只 watch gitStore.log,感知不到 branchAhead/branchBehind 变化,
        //  所以这里需要主动触发 fetchLog,否则红框的"领先 N 个提交"亮起时 log 不会跟着刷)
        const prevAhead = branchAhead.value
        const prevBehind = branchBehind.value
        const prevHasUpstream = hasUpstream.value
        const prevUpstreamBranch = upstreamBranch.value

        branchAhead.value = data.ahead || 0;
        branchBehind.value = data.behind || 0;
        hasUpstream.value = data.hasUpstream || false;
        upstreamBranch.value = data.upstreamBranch || '';

        // 添加调试日志
        console.log(`${$t('@C298B:分支状态更新：领先 ')}${branchAhead.value}${$t('@C298B: 个提交，落后 ')}${branchBehind.value}${$t('@C298B: 个提交，上游分支：')}${hasUpstream.value ? upstreamBranch.value : $t('@C298B:无')}`);

        // 检测 ahead / behind / upstream 任意一项变化 → 自动刷新提交历史
        // 覆盖场景:
        //   1. 用户在另一工具(CLI/VSCode) commit 后,本地 ahead 变化
        //   2. git fetch --all 后 behind 变化(新远程 commit 到达)
        //   3. 切换分支 / 设置上游后 upstream 变化(首次 push -u 后)
        // 节流 2s:避免用户连续 commit 时刷多次 log / focus 反复触发时刷多次
        const stateChanged =
          branchAhead.value !== prevAhead ||
          branchBehind.value !== prevBehind ||
          hasUpstream.value !== prevHasUpstream ||
          upstreamBranch.value !== prevUpstreamBranch

        if (stateChanged) {
          const now = Date.now()
          if (now - lastAutoLogRefresh >= AUTO_LOG_REFRESH_INTERVAL_MS) {
            lastAutoLogRefresh = now
            console.log(
              `[getBranchStatus] 检测到分支状态变化 ` +
              `(ahead: ${prevAhead}→${branchAhead.value}, ` +
              `behind: ${prevBehind}→${branchBehind.value}, ` +
              `upstream: ${prevUpstreamBranch || '无'}→${upstreamBranch.value || '无'}), ` +
              `自动刷新右侧提交历史`
            )
            // fire-and-forget:不阻塞 getBranchStatus 的返回,
            // 让 refresh 按钮 / focus 响应保持快速
            void fetchLog(false)
          } else {
            console.log(
              `[getBranchStatus] 分支状态变化但在 ${AUTO_LOG_REFRESH_INTERVAL_MS}ms 节流窗口内,跳过自动刷新`
            )
          }
        }
      }
    } catch (error) {
      console.error('获取分支状态失败:', error);
      // 出错时重置状态
      branchAhead.value = 0;
      branchBehind.value = 0;
      hasUpstream.value = false;
      upstreamBranch.value = '';
    }
  }

  // 检查当前目录是否是Git仓库
  async function checkGitRepo() {
    // 如果距离上次检查不到1秒，直接返回缓存的结果
    const now = Date.now()
    if (now - lastCheckedTime.value < 1000) {
      console.log('使用缓存的Git仓库状态:', isGitRepo.value ? '是' : $t('@C298B:不是'))
      return isGitRepo.value
    }
    
    try {
      const response = await fetch('/api/current_directory')
      const data = await response.json()
      isGitRepo.value = data.isGitRepo === true
      lastCheckedTime.value = now // 更新检查时间
      console.log(`${$t('@C298B:当前目录')}${isGitRepo.value ? $t('@C298B:是') : $t('@C298B:不是')}${$t('@C298B:Git仓库')}`)
      return isGitRepo.value
    } catch (error) {
      console.error('检查Git仓库状态失败:', error)
      isGitRepo.value = false
      lastCheckedTime.value = now // 即使失败也更新检查时间，避免频繁重试
      return false
    }
  }

  // 获取当前分支（优化版本 - 支持强制刷新）
  async function getCurrentBranch(forceRefresh = false) {
    try {
      // 传递force参数到后端API
      const url = forceRefresh ? '/api/branch?force=true' : '/api/branch';
      const response = await fetch(url);
      const data = await response.json();
      if (data.branch) {
        currentBranch.value = data.branch;
        console.log(`${$t('@C298B:当前分支更新为: ')}${data.branch}${forceRefresh ? $t('@C298B: (强制刷新)') : ''}`);
        // 不再在这里调用 getBranchStatus
      }
    } catch (error) {
      console.error('获取分支信息失败:', error);
    }
  }

  // 获取所有分支
  async function getAllBranches() {
    if (!isGitRepo.value) return;
    
    // 移除时间戳缓存判断，简化逻辑
    try {
      console.log($t('@C298B:获取所有分支...'));
      const response = await fetch('/api/branches')
      const data = await response.json()
      if (data.branches && Array.isArray(data.branches)) {
        allBranches.value = data.branches
        // 更新获取时间戳
        lastBranchesTime.value = Date.now();
        console.log(`${$t('@C298B:获取到')}${data.branches.length}${$t('@C298B:个分支')}`);
      }
    } catch (error) {
      console.error('获取所有分支信息失败:', error)
    }
  }

  // 切换分支
  async function changeBranch(branch: string) {
    console.log('切换到分支:', branch)
    
    try {
      isChangingBranch.value = true
      const response = await fetch('/api/checkout', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ branch })
      })
      
      const result = await response.json()
      if (result.success) {
        // 分支切换后旧分支的勾选路径可能已不在新分支的工作区，保留会误提交别的文件；
        // 这里直接退出选择模式并清空勾选（用现有 helper）。
        exitSelectionMode()
        // 选中远程分支时服务端会切到/创建同名本地分支，提示以实际分支名为准
        ElMessage({
          message: `${$t('@C298B:已切换到分支: ')}${result.branch || branch}`,
          type: 'success'
        })
        
        // 分别刷新分支信息和分支状态（强制刷新）
        await getCurrentBranch(true) // 强制刷新分支名
        await getBranchStatus(true)  // 强制刷新分支状态
        
        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:切换分支失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:切换分支失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isChangingBranch.value = false
    }
  }

  // 获取Git用户信息
  // 注意:user.name / user.email 是用户级/全局属性,与当前目录是否为 Git
  // 仓库无关。调用方(App.vue 初始化 / DirectorySelector 切目录)不应把它
  // 锁在 isGitRepo 分支里,否则非仓库目录会一直误报"未配置"。
  async function getUserInfo() {
    try {
      const response = await fetch('/api/user-info')
      const data = await response.json()
      // 分别赋值,而非旧的 `if (data.name && data.email)`:只配了 name 没配
      // email 是很常见的状态,旧写法会让已配好的 name 也一起不显示,反而
      // 掩盖了真正缺的那一项。是否"未配置"交给 UI 侧
      // (!userName || !userEmail) 判断,这里只负责如实回填。
      userName.value = data.name || ''
      userEmail.value = data.email || ''
    } catch (error) {
      console.error('获取用户信息失败:', error)
    } finally {
      // 失败也算"问过了"：读不到配置就按未配置如实提示，别让引导卡永远不出现
      userInfoLoadedOnce.value = true
    }
  }

  // 创建新分支
  async function createBranch(newBranchName: string, baseBranch: string) {
    if (!newBranchName.trim()) {
      ElMessage({
        message: $t('@C298B:分支名称不能为空'),
        type: 'warning'
      })
      return false
    }
    
    try {
      isCreatingBranch.value = true
      
      const response = await fetch('/api/create-branch', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          newBranchName,
          baseBranch: baseBranch || currentBranch.value
        })
      })
      
      const result = await response.json()
      if (result.success) {
        exitSelectionMode()
        ElMessage({
          message: `${$t('@C298B:已创建并切换到分支: ')}${newBranchName}`,
          type: 'success'
        })
        
        // 分别刷新分支信息和状态（强制刷新）
        await getCurrentBranch(true) // 强制刷新分支名
        await getBranchStatus(true)  // 强制刷新分支状态
        await getAllBranches()       // 刷新分支列表
        
        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:创建分支失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:创建分支失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isCreatingBranch.value = false
    }
  }

  // 清除Git用户配置
  async function clearUserConfig() {
    try {
      const response = await fetch('/api/clear-user-config', {
        method: 'POST'
      });
      
      const result = await response.json();
      if (result.success) {
        // 清空本地状态
        userName.value = '';
        userEmail.value = '';
        ElMessage({
          message: $t('@C298B:已清除Git用户配置'),
          type: 'success'
        });
        return true;
      } else {
        ElMessage({
          message: `${$t('@C298B:清除配置失败: ')}${result.error}`,
          type: 'error'
        });
        return false;
      }
    } catch (error) {
      ElMessage({
          message: `${$t('@C298B:清除配置失败: ')}${(error as Error).message}`,
          type: 'error'
        });
      return false;
    }
  }

  // 恢复Git用户配置
  async function restoreUserConfig(name: string, email: string) {
    try {
      const response = await fetch('/api/restore-user-config', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ name, email })
      });
      
      const result = await response.json();
      if (result.success) {
        // 更新本地状态
        userName.value = name;
        userEmail.value = email;
        ElMessage({
          message: $t('@C298B:已恢复Git用户配置'),
          type: 'success'
        });
        return true;
      } else {
        ElMessage({
          message: `${$t('@C298B:恢复配置失败: ')}${result.error}`,
          type: 'error'
        });
        return false;
      }
    } catch (error) {
      ElMessage({
          message: `${$t('@C298B:恢复配置失败: ')}${(error as Error).message}`,
          type: 'error'
        });
      return false;
    }
  }

  // 执行git pull操作
  // 返回值：成功返回 { success: true }，失败返回 { success: false, needsMerge, error, fullError, pullOutput }
  async function gitPull() {
    if (!isGitRepo.value) {
      ElMessage({
        message: $t('@C298B:当前目录不是Git仓库'),
        type: 'warning'
      });
      return { success: false, needsMerge: false, error: $t('@C298B:当前目录不是Git仓库'), fullError: '', pullOutput: '' };
    }

    try {
      // 显示加载中状态
      isGitPulling.value = true;
      const response = await fetch('/api/pull', {
        method: 'POST'
      });
      
      const result = await response.json();
      if (result.success) {
        ElMessage({
          message: $t('@C298B:拉取成功'),
          type: 'success'
        });

        // 并行刷新分支状态 + 分支列表 + 提交历史。
        // getBranchStatus(true):ahead/behind 与当前分支名立即更新(强制绕过缓存)
        // getAllBranches():新建的远程分支立即出现在左下角列表
        // refreshLog():右侧提交历史立即显示新提交(不再依赖 stdout 正则误判)
        await Promise.all([
          getBranchStatus(true),
          getAllBranches(),
          refreshLog(),
        ]);
        return { success: true, hadChanges: true };
      } else {
        // 返回结构化错误信息，由调用方决定如何展示
        return {
          success: false,
          needsMerge: result.needsMerge || false,
          error: result.error || '',
          fullError: result.fullError || result.error || '',
          pullOutput: result.pullOutput || ''
        };
      }
    } catch (error) {
      return {
        success: false,
        needsMerge: false,
        error: (error as Error).message,
        fullError: (error as Error).message,
        pullOutput: ''
      };
    } finally {
      // 隐藏加载中状态
      isGitPulling.value = false;
    }
  }

  // 启动时静默 fetch --all,如有新内容触发 fetchLog 刷新右侧 commit 历史
  // 只在以下情况执行:已经加载为 Git 仓库、有上游分支(否则 ahead/behind 没意义)
  // 不挂在 visibilitychange/focus:启动期一次性,避免高频触发网络请求
  async function bootFetch() {
    if (!isGitRepo.value) return false
    if (!hasUpstream.value) {
      console.log('[bootFetch] no upstream, skip')
      return false
    }

    try {
      isGitFetching.value = true
      const beforeBehind = branchBehind.value
      console.log(`[bootFetch] start silent fetch --all, beforeBehind=${beforeBehind}`)

      const response = await fetch('/api/fetch-all', { method: 'POST' })
      const result = await response.json()
      if (!result.success) {
        console.warn('[bootFetch] fetch --all failed:', result.error)
        return false
      }

      // 重新计算 ahead/behind(fetch 改变了 FETCH_HEAD,必须 force 重算)
      await getBranchStatus(true)

      const afterBehind = branchBehind.value
      // fetch 后 behind 变小 = 远端推了新 commit 但被我们 fetch 到了
      const hasNewRemoteCommits = afterBehind < beforeBehind
      console.log(`[bootFetch] afterBehind=${afterBehind}, hasNewRemoteCommits=${hasNewRemoteCommits}`)

      if (hasNewRemoteCommits) {
        await fetchLog(true)
        return true
      }
      return false
    } catch (error) {
      console.warn('[bootFetch] silent fetch error (ignored):', (error as Error).message)
      return false
    } finally {
      isGitFetching.value = false
    }
  }

  // 执行git fetch --all操作
  async function gitFetchAll() {
    if (!isGitRepo.value) {
      ElMessage({
        message: $t('@C298B:当前目录不是Git仓库'),
        type: 'warning'
      });
      return false;
    }

    try {
      isGitFetching.value = true;
      const response = await fetch('/api/fetch-all', {
        method: 'POST'
      });
      
      const result = await response.json();
      if (result.success) {
        ElMessage({
          message: $t('@C298B:获取所有远程分支信息成功'),
          type: 'success'
        });

        // 并行刷新分支状态 + 分支列表:新拉到的远程分支能立刻在左下角出现
        await Promise.all([getBranchStatus(true), getAllBranches()]);
        return true;
      } else {
        ElMessage({
          message: `${$t('@C298B:获取远程分支信息失败: ')}${result.error}`,
          type: 'error'
        });
        return false;
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:获取远程分支信息失败: ')}${(error as Error).message}`,
        type: 'error'
      });
      return false;
    } finally {
      isGitFetching.value = false;
    }
  }

  // 从 gitLogStore 合并过来的方法
  // Socket.io连接处理
  async function initSocketConnection() {
    // 如果已经有socket连接，先清理监听器再断开
    if (socketRef.value) {
      cleanupSocketListeners()
      socketRef.value.disconnect()
    }
    
    try {
      // 使用后端端口连接Socket.IO服务器
      const socketUrl = backendUrl()
      
      console.log('尝试连接Socket.IO服务器:', socketUrl)
      
      socketRef.value = io(socketUrl, {
        reconnectionDelayMax: 10000,
        reconnection: true,
        reconnectionAttempts: 10,
        reconnectionDelay: 1000, // 初始重连延迟1秒
        timeout: 20000, // 连接超时时间
        autoConnect: true, // 自动连接
        forceNew: true, // 强制创建新连接
        transports: ['websocket', 'polling'] // 优先使用WebSocket
      })
      
      // 检查socket是否成功创建
      if (!socketRef.value) {
        console.error('Socket.IO初始化失败: socket为null')
        return
      }
      console.log($t('@C298B:Socket.IO客户端已创建，开始注册事件监听器...'))

      // 监听连接事件
      socketRef.value.on('connect', () => {
        console.log('✅ Socket.IO连接成功，事件监听器已生效，Socket ID:', socketRef.value?.id)
      })
      
      // 监听项目信息
      socketRef.value.on('project_info', (data) => {
        currentProjectPath.value = data.projectPath
        currentProjectRoomId.value = data.projectRoomId
        console.log(`${$t('@C298B:当前项目: ')}${data.projectPath}`)
        console.log(`${$t('@C298B:房间ID: ')}${data.projectRoomId}`)
      })
      
      // 监听项目切换事件
      socketRef.value.on('project_changed', (data) => {
        console.log(`${$t('@C298B:项目已切换: ')}${data.oldProjectPath} -> ${data.newProjectPath}`)
        
        // 更新当前项目信息
        currentProjectPath.value = data.newProjectPath
        currentProjectRoomId.value = data.newProjectRoomId
        
        // 重新加入新的项目房间
        if (socketRef.value) {
          socketRef.value.emit('join_room', data.newProjectRoomId)
        }
        
        console.log(`${$t('@C298B:已加入新项目房间: ')}${data.newProjectRoomId}`)
      })
      
      // 监听断开连接事件
      socketRef.value.on('disconnect', (reason) => {
        console.log('与Socket.IO服务器断开连接:', reason)
      })
      
      // 监听Git状态更新事件
      socketRef.value.on('git_status_update', (data) => {
        console.log('✅ 成功监听到 git_status_update 事件:', new Date().toLocaleTimeString())
        console.log(`git_status_update data ==>`, data)
        console.log(`currentProjectPath.value ==>`, currentProjectPath.value)
        console.log(`data.projectPath ==>`, data.projectPath)

        // 验证消息来源，确保只处理当前项目的更新
        if (data.projectPath && currentProjectPath.value && 
            data.projectPath !== currentProjectPath.value) {
          console.log(`${$t('@C298B:忽略不同项目的状态更新: ')}${data.projectPath}`)
          return
        }
        
        console.log($t('@C298B:正在更新 Git 文件状态...'))
        
        // 更新文件列表
        if (data.porcelain !== undefined) {
          parseStatusPorcelain(data.porcelain)
        }
      })
      
      // 添加额外的连接问题诊断
      socketRef.value.on('connect_error', (error) => {
        console.error('Socket连接错误:', error.message)
      })
      
      socketRef.value.on('connect_timeout', () => {
        console.error($t('@C298B:Socket连接超时'))
      })
      
      socketRef.value.on('reconnect', (attemptNumber) => {
        console.log(`${$t('@C298B:Socket重连成功，尝试次数: ')}${attemptNumber}`)
      })
      
      socketRef.value.on('reconnect_attempt', (attemptNumber) => {
        console.log(`${$t('@C298B:Socket尝试重连，第 ')}${attemptNumber}${$t('@C298B: 次尝试')}`)
      })
      
      socketRef.value.on('reconnect_error', (error) => {
        console.error('Socket重连错误:', error.message)
      })
      
      socketRef.value.on('reconnect_failed', () => {
        console.error($t('@C298B:Socket重连失败，已达到最大重试次数'))
      })
      
      // 事件监听器注册完成
      console.log($t('@C298B:Socket.IO事件监听器注册完成：connect, project_info, project_changed, git_status_update, monitoring_status'))
      
      // 手动尝试连接
      if (socketRef.value && !socketRef.value.connected) {
        console.log($t('@C298B:Socket未连接，尝试手动连接...'))
        socketRef.value.connect()
      }
    } catch (error) {
      console.error('Socket.IO连接初始化失败:', error)
    }
  }
  
  // 解析 git status --porcelain 输出，提取文件及类型
  function parseStatusPorcelain(statusText: string) {
    if (statusText === undefined || statusText === '') {
      // 如果状态为空字符串，清空文件列表
      fileList.value = []
      return
    }
    fileList.value = parsePorcelainStatusText(statusText)
  }
  
  // 获取提交日志
  async function fetchLog(showMessage = true) {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      console.log($t('@C298B:当前目录不是Git仓库，跳过加载提交历史'))
      return
    }
    
    try {
      isLoadingLog.value = true
      console.log($t('@C298B:开始加载提交历史...'))
      
      // 增加时间戳参数避免缓存，确保获取最新数据
      // with_parents=true 必须带上: 否则后端不返回 %P(父提交), 分支图会把每条提交
      // 都当成没有父节点的"分支头", 渲染成互不相连的彩色圆点(拉取后刷新一次才恢复正常)
      const timestamp = new Date().getTime()
      const response = await fetch(`/api/log?page=1&with_parents=true&_t=${timestamp}`)
      const data = await response.json()
      
      if (data && data.data && Array.isArray(data.data)) {
        // 清空并更新日志数组
        log.value = [...data.data]
        // 分页标记必须认服务端的 hasMore：/api/log 是按 limit 分页的（默认 50 条），
        // 这里只取了第 1 页，不能当成"全量已加载"，否则提交历史滚到底不会加载下一页
        currentPage.value = 1
        hasMoreData.value = data.hasMore === true
        console.log(`${$t('@C298B:提交历史加载完成，共 ')}${log.value.length}${$t('@C298B: 条记录')}`)
      } else {
        console.warn('API返回的提交历史格式不正确:', data)
        log.value = [] // 如果数据格式不对，清空日志
      }
    } catch (error) {
      console.error('获取提交历史失败:', error)
      if (showMessage) {
        ElMessage({
          message: `${$t('@C298B:获取提交历史失败: ')}${(error as Error).message}`,
          type: 'error'
        })
      }
    } finally {
      isLoadingLog.value = false
    }
  }
  
  // 刷新提交历史（供其他组件使用）
  async function refreshLog() {
    console.log($t('@C298B:刷新提交历史...'))
    
    // 重置分页状态：hasMoreData 交给 fetchLog 按服务端返回的 hasMore 决定
    // （/api/log 是按 limit 分页的，fetchLog 只取第 1 页，不能在这里当成"没有更多"）
    currentPage.value = 1

    await fetchLog(true)
    
    // 更新总数
    totalCommits.value = log.value.length
    
    console.log($t('@C298B:提交历史刷新完成'))
  }
  
  // 获取Git状态 (优化版本 - 只获取porcelain格式)
  // 返回是否读取成功：true=已确认（含确实无变更），false=读取失败
  async function fetchStatus(): Promise<boolean> {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      console.log($t('@C298B:当前目录不是Git仓库，跳过加载Git状态'))
      return true
    }

    try {
      isLoadingStatus.value = true
      statusLoadState.value = 'loading'
      // 直接获取porcelain格式的状态，不再获取完整的git status
      return await fetchStatusPorcelain()
    } catch (error) {
      console.error('获取Git状态失败:', error)
      const message = (error as Error).message || String(error)
      lastStatusError.value = message
      statusLoadState.value = 'error'
      ElMessage({
        message: `${$t('@C298B:获取Git状态失败: ')}${message}`,
        type: 'error'
      })
      return false
    } finally {
      isLoadingStatus.value = false
    }
  }
  
  // 获取Git状态 (porcelain格式)
  // 失败时保留 fileList（同一仓库上次成功结果），并记录 statusLoadState/lastStatusError
  async function fetchStatusPorcelain(): Promise<boolean> {
    console.log($t('@C298B:开始获取Git状态(porcelain格式)...'))
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      console.log($t('@C298B:当前目录不是Git仓库，跳过加载Git状态'))
      return true
    }
    const seq = ++statusRequestSeq
    const contextDir = configStore.currentDirectory || ''
    const isStale = () =>
      seq !== statusRequestSeq || (configStore.currentDirectory || '') !== contextDir
    
    try {
      const response = await fetch('/api/status_porcelain')
      let data: any = null
      try { data = await response.json() } catch { /* 非 JSON 响应走 HTTP 状态兜底 */ }
      if (isStale()) return false
      if (!response.ok || data?.success === false) {
        throw new Error(data?.error || data?.message || `HTTP ${response.status}`)
      }
      if (data && data.status !== undefined) {
        parseStatusPorcelain(data.status)
      } else if (data && data.error) {
        throw new Error(String(data.error))
      } else {
        // 如果没有收到有效的 status 字段，清空文件列表
        fileList.value = []
      }
      isMergeInProgress.value = Boolean(data?.isMergeInProgress)
      // 若处于 MERGING 状态且有默认合并信息，且用户尚未手动填写，则自动填入
      if (data?.isMergeInProgress && data?.mergeMessage && !pendingMergeMessage.value) {
        pendingMergeMessage.value = String(data.mergeMessage)
      }
      statusLoadState.value = 'success'
      lastStatusError.value = ''
      return true
    } catch (error) {
      if (isStale()) return false
      console.error('获取Git状态(porcelain)失败:', error)
      const message = (error as Error).message || String(error)
      lastStatusError.value = message
      statusLoadState.value = 'error'
      ElMessage({
        message: `${$t('@C298B:获取Git状态(porcelain)失败: ')}${message}`,
        type: 'error'
      })
      // 不清空 fileList：保留当前仓库上一次成功读取的结果（UI 标注「未更新」）
      return false
    }
  }

  // 切换仓库时清空状态读取态，避免旧仓库的错误/成功标记残留
  function resetStatusLoadState() {
    statusRequestSeq++
    statusLoadState.value = 'idle'
    lastStatusError.value = ''
  }
  
  // 添加文件到暂存区 (过滤锁定文件)
  async function addToStage() {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    
    try {
      isAddingFiles.value = true
      
      // 获取当前文件列表，过滤掉锁定的文件
      const filesToAdd = fileList.value.filter(file => {
        const normalizedPath = file.path.replace(/\\/g, '/')
        const isLocked = configStore.lockedFiles.some(lockedFile => {
          const normalizedLocked = lockedFile.replace(/\\/g, '/')
          return normalizedPath === normalizedLocked
        })
        return !isLocked
      })
      
      if (filesToAdd.length === 0) {
        ElMessage({
          message: $t('@C298B:没有需要暂存的文件（所有文件都被锁定）'),
          type: 'warning'
        })
        return false
      }
      
      // 如果所有文件都没有被锁定，使用 git add . 提高效率
      if (filesToAdd.length === fileList.value.length) {
        const response = await fetch('/api/add', {
          method: 'POST'
        })
        
        const result = await response.json()
        if (result.success) {
          ElMessage({
            message: $t('@C298B:文件已添加到暂存区'),
            type: 'success'
          })
          // 刷新porcelain状态，确保fileList及时更新（避免一键提交流程中按钮状态不变）
          await fetchStatusPorcelain()
          return true
        } else {
          ElMessage({
            message: `${$t('@C298B:添加文件失败: ')}${result.error}`,
            type: 'error'
          })
          return false
        }
      } else {
        // 有锁定文件，使用后端的过滤逻辑
        const response = await fetch('/api/add-filtered', {
          method: 'POST'
        })
        
        const result = await response.json()
        if (result.success) {
          const lockedCount = fileList.value.length - filesToAdd.length
          let message = `${$t('@C298B:已添加 ')}${filesToAdd.length}${$t('@C298B: 个文件到暂存区')}`
          if (lockedCount > 0) {
            message += `${$t('@C298B:，跳过 ')}${lockedCount}${$t('@C298B: 个锁定文件')}`
          }
          
          ElMessage({
            message,
            type: 'success'
          })
          // 刷新porcelain状态，确保fileList及时更新
          await fetchStatusPorcelain()
          return true
        } else {
          ElMessage({
            message: `${$t('@C298B:添加文件失败: ')}${result.error}`,
            type: 'error'
          })
          return false
        }
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:添加文件失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isAddingFiles.value = false
    }
  }
  
  // 直接添加所有文件到暂存区 (git add . 不考虑锁定文件)
  async function addAllToStage(options: { silent?: boolean } = {}) {
    // silent=true 时不弹成功 toast,供"初始化并提交"这类串联流程使用:
    // 否则会先弹"所有文件已添加到暂存区"再弹"提交成功",两条提示叠加;
    // 而且空目录场景下那句"已添加"本身就是误导。
    const { silent = false } = options
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    
    try {
      isAddingFiles.value = true
      const response = await fetch('/api/add-all', {
        method: 'POST'
      })
      
      const result = await response.json()
      if (result.success) {
        if (!silent) {
          ElMessage({
            message: $t('@C298B:所有文件已添加到暂存区'),
            type: 'success'
          })
        }

        // 刷新porcelain状态，确保fileList及时更新（避免一键提交流程中按钮状态不变）
        await fetchStatusPorcelain()

        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:添加文件失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:添加文件失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isAddingFiles.value = false
    }
  }
  
  // 添加单个文件到暂存区
  async function addFileToStage(filePath: string) {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    
    try {
      isAddingFiles.value = true
      const response = await fetch('/api/add-file', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ filePath })
      })
      
      const result = await response.json()
      if (result.success) {
        ElMessage({
          message: $t('@C298B:文件已暂存'),
          type: 'success'
        })
        
        // 刷新状态
        fetchStatus()
        
        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:暂存文件失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:暂存文件失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isAddingFiles.value = false
    }
  }
  
  // 取消暂存单个文件
  async function unstageFile(filePath: string) {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    
    try {
      isResetting.value = true
      const response = await fetch('/api/unstage-file', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ filePath })
      })
      
      const result = await response.json()
      if (result.success) {
        ElMessage({
          message: $t('@C298B:已取消暂存文件'),
          type: 'success'
        })
        
        // 刷新状态
        fetchStatus()
        
        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:取消暂存失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:取消暂存失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isResetting.value = false
    }
  }
  
  // 解析"发布分支"要用的远程名：优先上游/origin，其次唯一远程，否则列表第一个。
  // 不硬编码 origin —— 仅配置了非 origin 远程时也能正确发布。
  function resolvePublishRemoteName(preferred?: string): string {
    const names = remotes.value
      .map(r => r?.name)
      .filter((n): n is string => typeof n === 'string' && n.length > 0)
    if (preferred && preferred.trim()) return preferred.trim()
    if (names.length === 1) return names[0]
    if (names.length > 1) {
      if (names.includes('origin')) return 'origin'
      return names[0]
    }
    // 远程列表尚未加载时的兼容兜底：有 remoteUrl 才认为存在远程
    return remoteUrl.value ? 'origin' : ''
  }

  // 显式发布当前分支并建立上游（git push -u <remote> <branch>）。
  // 普通提交绝不自动调用它；只在用户点「发布分支」或初始化向导显式要求时执行。
  async function publishCurrentBranch(remoteName?: string) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    if (!currentBranch.value || currentBranch.value === 'HEAD') {
      ElMessage.warning($t('@C298B:当前分支为 detached HEAD，无法发布分支'))
      return false
    }
    let targetRemote = remoteName && remoteName.trim() ? remoteName.trim() : ''
    if (!targetRemote) {
      if (remotes.value.length === 0) {
        await fetchRemotes()
      }
      targetRemote = resolvePublishRemoteName()
    }
    if (!targetRemote) {
      ElMessage.warning($t('@C298B:未配置远程仓库，无法发布分支'))
      return false
    }
    try {
      isPushing.value = true
      const pushRes = await fetch('/api/git/push-with-upstream', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ branch: currentBranch.value, remote: targetRemote })
      })
      const pushData = await pushRes.json()
      if (pushData.success) {
        hasUpstream.value = true
        upstreamBranch.value = `${targetRemote}/${currentBranch.value}`
        branchAhead.value = 0
        branchBehind.value = 0
        ElMessage.success($t('@C298B:已发布分支到 {remote}', { remote: targetRemote }))
        await getAllBranches()
        void getBranchStatus(true)
        return true
      }
      if (pushData.errorCode === 'EMPTY_REPO') {
        ElMessage.warning(pushData.error || $t('@C298B:当前仓库没有任何提交，请先暂存并提交至少一个文件后再推送。'))
      } else {
        ElMessage.error(`${$t('@C298B:发布分支失败: ')}${pushData.error || ''}`)
      }
      return false
    } catch (pushErr) {
      ElMessage.error(`${$t('@C298B:发布分支失败: ')}${(pushErr as Error).message}`)
      return false
    } finally {
      isPushing.value = false
    }
  }

  // 提交更改 (git commit)
  async function commitChanges(
    message: string,
    noVerify = false,
    options: {
      autoRefresh?: boolean
      paths?: CommitPathSpec[]
      publish?: boolean
      // 失败时是否显示「重试原提交」入口（选择模式提交；重试复用同一份信息与范围，不重复暂存）
      allowRetry?: boolean
      retryPaths?: CommitPathSpec[]
      // 提交成功后再清空这些选中路径（失败保留选择，重试成功同样清空）
      clearSelectionOnSuccess?: string[]
    } = {}
  ) {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }

    const { autoRefresh = true, paths, publish = false, allowRetry = false } = options
    
    try {
      isCommiting.value = true
      const requestBody: Record<string, any> = {
        message,
        hasNewlines: message.includes('\n'),
        noVerify
      }
      if (Array.isArray(paths) && paths.length > 0) {
        requestBody.paths = paths
      }
      const response = await fetch('/api/commit', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify(requestBody)
      })
      
      const result = await response.json()
      if (result.success) {
        if (Array.isArray(options.clearSelectionOnSuccess) && options.clearSelectionOnSuccess.length > 0) {
          const next = new Set(selectedFiles.value)
          for (const p of options.clearSelectionOnSuccess) next.delete(p)
          selectedFiles.value = next
        }
        // 如果服务端跳过了锁定文件，在成功提示中附加说明
        const skipped = Array.isArray(result.skippedLockedFiles) ? result.skippedLockedFiles : []
        let successMsg = $t('@C298B:提交成功')
        if (skipped.length > 0) {
          successMsg += $t('@C298B:，已跳过 ') + skipped.length + $t('@C298B: 个锁定文件')
        }

        if (autoRefresh) {
          // 1) 立刻刷新porcelain状态，保证fileList/未暂存数量等UI正确
          await fetchStatusPorcelain()
          // 2) 刷新提交历史
          await fetchLog(false)
          // 3) 更新分支ahead/behind（不阻塞返回）
          void getBranchStatus(true)
        }

        // 普通提交只做本地提交。只有初始化向导显式传 publish:true 时
        // 才在提交后紧接着发布分支；其余场景在提示里给「发布分支」按钮，
        // 用户点击后才执行 push -u。
        if (publish) {
          const targetRemote = !hasUpstream.value && currentBranch.value
            ? resolvePublishRemoteName()
            : ''
          if (targetRemote) {
            const published = await publishCurrentBranch(targetRemote)
            if (!published) {
              ElMessage.warning($t('@C298B:分支已提交到本地，但发布失败'))
            }
          } else {
            ElMessage({ message: successMsg, type: 'success' })
          }
        } else {
          const targetRemote = !hasUpstream.value && currentBranch.value
            ? resolvePublishRemoteName()
            : ''
          if (targetRemote) {
            const snapshot = {
              directory: configStore.currentDirectory || '',
              branch: currentBranch.value,
              remote: targetRemote,
            }
            const msgText = successMsg + $t('@C298B:（尚无上游分支，可发布到 {remote}）', { remote: targetRemote })
            closePublishToast()
            const toastInstance: any = ElMessage({
              message: h('span', { style: 'display: inline-flex; align-items: center; gap: 8px; flex-wrap: wrap;' }, [
                h('span', msgText),
                h('button', {
                  type: 'button',
                  class: 'el-button el-button--primary el-button--small',
                  onClick: () => {
                    closePublishToast()
                    const currentRepo = configStore.currentDirectory || ''
                    if (currentRepo !== snapshot.directory || currentBranch.value !== snapshot.branch) {
                      ElMessage.warning($t('@13D1C:操作已过期，当前分支或仓库已变化'))
                      return
                    }
                    void publishCurrentBranch(snapshot.remote)
                  }
                }, $t('@13D1C:发布 {branch} 到 {remote}', { branch: snapshot.branch, remote: snapshot.remote }))
              ]),
              type: 'success',
              duration: 5000,
              onClose: () => {
                if (activePublishToast === toastInstance) activePublishToast = null
              }
            })
            activePublishToast = toastInstance
          } else {
            ElMessage({
              message: successMsg,
              type: 'success'
            })
          }
        }

        return true
      } else {
        // 服务端可能返回 "所有暂存文件都被锁定" 等业务级失败
        const skipped = Array.isArray(result.skippedLockedFiles) ? result.skippedLockedFiles : []
        let errorMsg = result.error || ''
        if (skipped.length > 0) {
          errorMsg += `（${$t('@C298B:跳过 ')}${skipped.length}${$t('@C298B: 个锁定文件')}）`
        }
        if (allowRetry) {
          // 失败时选择保留；提示哪些文件已经暂存，并提供「重试原提交」入口，
          // 直接按同一份提交信息 / 同一文件范围重试提交，不重复暂存。
          const retryPathList = (options.retryPaths ?? paths ?? []).map((p) =>
            typeof p === 'string' ? p : (p.from ? `${p.from} -> ${p.path}` : p.path)
          )
          let toastInstance: any = null
          const retry = () => {
            try { toastInstance?.close?.() } catch (_) { /* ignore */ }
            void commitChanges(message, noVerify, { ...options, allowRetry: true })
          }
          toastInstance = ElMessage({
            message: h('div', { style: 'display: flex; flex-direction: column; gap: 6px; align-items: flex-start;' }, [
              h('div', null, `${$t('@C298B:提交失败: ')}${errorMsg}`),
              ...(retryPathList.length > 0
                ? [h('div', { style: 'font-size: 12px; opacity: 0.9;' },
                    `${$t('@C298B:以下文件已暂存：')}${retryPathList.join('、')}`)]
                : []),
              h('button', {
                type: 'button',
                class: 'el-button el-button--primary el-button--small',
                onClick: retry
              }, $t('@C298B:重试原提交'))
            ]),
            type: 'error',
            duration: 8000
          })
        } else {
          ElMessage({
            message: `${$t('@C298B:commitChanges 提交失败: ')}${errorMsg}`,
            type: "error",
          });
        }
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:提交失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isCommiting.value = false
    }
  }
  
  // 推送到远程
  async function pushToRemote() {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }

    try {
      isPushing.value = true
      const response = await fetch('/api/push', {
        method: 'POST'
      })

      const result = await response.json()
      if (result.success) {
        // 推送成功后，逻辑上本地和远程必定同步，直接设置状态
        branchAhead.value = 0;  // 推送成功后，本地不再领先
        branchBehind.value = 0; // 推送成功后，本地不再落后

        // 只刷新文件状态和提交日志，不需要重新计算分支状态
        await Promise.all([
          fetchStatus(),  // 刷新文件状态
          fetchLog(),     // 刷新提交日志
        ])

        console.log('推送成功，分支状态已设置为同步 (ahead=0, behind=0)');

        return true
      } else {
        // EMPTY_REPO: 后端返回的中文提示已经够清楚,
        // 用 warning 而非 error 提示用户"先提交再推送",不再是红色的 git 错误信息
        if (result.errorCode === 'EMPTY_REPO') {
          ElMessage({
            message: result.error || $t('@C298B:当前仓库没有任何提交，请先暂存并提交至少一个文件后再推送。'),
            type: 'warning'
          })
        } else {
          ElMessage({
            message: `${$t('@C298B:推送失败: ')}${describePushFailure(result)}`,
            type: 'error'
          })
        }
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:推送失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isPushing.value = false
    }
  }

  // 带进度的推送到远程。remote 可选:指定推送到哪个远程(多远程场景),
  // 不传 = 裸 push 走当前分支上游,行为与历史一致。
  async function pushToRemoteWithProgress(onProgress?: (data: any) => void, remote?: string) {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }

    return new Promise<boolean>((resolve) => {
      try {
        isPushing.value = true

        // 使用fetch的ReadableStream API接收SSE
        fetch('/api/push-with-progress', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(remote ? { remote } : {})
        }).then(response => {
          const reader = response.body?.getReader()
          const decoder = new TextDecoder()
          
          if (!reader) {
            throw new Error('无法读取响应流')
          }

          const readStream = async () => {
            try {
              while (true) {
                const { done, value } = await reader.read()
                
                if (done) {
                  break
                }
                
                // 解码数据
                const chunk = decoder.decode(value, { stream: true })
                const lines = chunk.split('\n')
                
                for (const line of lines) {
                  if (line.startsWith('data: ')) {
                    try {
                      const data = JSON.parse(line.slice(6))
                      
                      // 调用进度回调
                      if (onProgress) {
                        onProgress(data)
                      }

                      // 处理 EMPTY_REPO 错误事件（后端 SSE 流在 spawn 之前就短路返回）
                      if (data.type === 'error') {
                        isPushing.value = false
                        if (data.errorCode === 'EMPTY_REPO') {
                          ElMessage({
                            message: data.error || $t('@C298B:当前仓库没有任何提交，请先暂存并提交至少一个文件后再推送。'),
                            type: 'warning'
                          })
                        } else {
                          ElMessage({
                            message: `${$t('@C298B:推送失败: ')}${data.error || $t('@C298B:未知错误')}`,
                            type: 'error'
                          })
                        }
                        resolve(false)
                        return
                      }

                      // 处理完成事件
                      if (data.type === 'complete') {
                        isPushing.value = false

                        if (data.success) {
                          // 推送成功
                          branchAhead.value = 0
                          branchBehind.value = 0

                          // 刷新状态
                          Promise.all([
                            fetchStatus(),
                            fetchLog(),
                          ])

                          resolve(true)
                        } else {
                          // 推送失败
                          ElMessage({
                            message: `${$t('@C298B:推送失败: ')}${describePushFailure(data)}`,
                            type: 'error'
                          })
                          resolve(false)
                        }
                      }
                    } catch (e) {
                      console.error('解析SSE数据失败:', e)
                    }
                  }
                }
              }
            } catch (error) {
              console.error('读取流失败:', error)
              isPushing.value = false
              ElMessage({
                message: `${$t('@C298B:推送失败: ')}${(error as Error).message}`,
                type: 'error'
              })
              resolve(false)
            }
          }
          
          readStream()
        }).catch(error => {
          isPushing.value = false
          ElMessage({
            message: `${$t('@C298B:推送失败: ')}${error.message}`,
            type: 'error'
          })
          resolve(false)
        })
        
      } catch (error) {
        isPushing.value = false
        ElMessage({
          message: `${$t('@C298B:推送失败: ')}${(error as Error).message}`,
          type: 'error'
        })
        resolve(false)
      }
    })
  }
  
  // 合并分支
  async function mergeBranch(branch: string, options: { 
    noCommit?: boolean, 
    noFf?: boolean, 
    squash?: boolean, 
    message?: string 
  } = {}) {
    if (!isGitRepo.value) {
      ElMessage({
        message: $t('@C298B:当前目录不是Git仓库'),
        type: 'warning'
      });
      return false;
    }

    if (!branch) {
      ElMessage({
        message: $t('@C298B:请选择要合并的分支'),
        type: 'warning'
      });
      return false;
    }

    // 防止自己合并自己
    if (branch === currentBranch.value) {
      ElMessage({
        message: $t('@C298B:不能合并当前分支到自身'),
        type: 'warning'
      });
      return false;
    }

    // 生成默认合并消息（用于冲突时自动填充）
    const defaultMergeMsg = `Merge branch '${branch}' into ${currentBranch.value}`

    try {
      isGitMerging.value = true;

      const response = await fetch('/api/merge', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          branch,
          ...options
        })
      });

      const result = await response.json();

      if (response.status === 409) {
        // 合并冲突，保存默认合并消息供后续使用
        pendingMergeMessage.value = options.message || defaultMergeMsg
        ElMessage({
          message: $t('@C298B:合并分支时发生冲突，请手动解决'),
          type: 'warning',
          duration: 5000
        });
        return false;
      }

      // 合并成功，清空待处理消息
      pendingMergeMessage.value = ''

      if (result.success) {
        ElMessage({
          message: `${$t('@C298B:成功合并分支 ')}${branch}${$t('@C298B: 到 ')}${currentBranch.value}`,
          type: 'success'
        });

        // 刷新Git状态（合并会产生新提交，强制重查分支状态）
        await fetchStatus();
        await getBranchStatus(true);

        return true;
      } else {
        ElMessage({
          message: `${$t('@C298B:合并分支失败: ')}${result.error}`,
          type: 'error'
        });
        return false;
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:合并分支失败: ')}${(error as Error).message}`,
        type: 'error'
      });
      return false;
    } finally {
      isGitMerging.value = false;
    }
  }
  
  // 暂存并提交
  async function addAndCommit(message: string, noVerify = false) {
    console.log($t('@C298B:开始暂存并提交操作...'))
    const addResult = await addToStage()
    if (!addResult) return false

    // addToStage 已 await 接口与状态刷新，不再需要固定等待
    console.log($t('@C298B:开始提交更改...'))
    const commitResult = await commitChanges(message, noVerify)
    console.log($t('@C298B:暂存并提交操作完成'))
    return commitResult
  }
  
  // 暂存、提交并推送（优化版本 - 减少重复的状态查询）
  async function addCommitAndPush(message: string, noVerify = false) {
    try {
      // 第一步：暂存文件
      console.log($t('@C298B:开始暂存文件...'))
      const addResult = await addToStage()
      if (!addResult) return false

      // 第二步：提交更改（addToStage 已 await 完成，无需固定等待）
      console.log($t('@C298B:开始提交更改...'))
      const commitResult = await commitChanges(message, noVerify)
      if (!commitResult) return false

      // 第三步：推送到远程（pushToRemote会统一刷新所有状态）
      console.log($t('@C298B:开始推送到远程...'))
      const pushResult = await pushToRemote()

      console.log($t('@C298B:一键推送操作完成，状态已统一刷新'))
      return pushResult
    } catch (error) {
      console.error('一键推送操作失败:', error)

      // 如果发生错误，尝试删除 index.lock 文件
      try {
        const response = await fetch('/api/remove-lock', {
          method: 'POST'
        })
        const result = await response.json()
        if (result.success) {
          ElMessage({
            message: $t('@C298B:检测到Git锁定文件冲突，已自动清理，请重试操作'),
            type: 'warning'
          })
        }
      } catch (e) {
        console.error('清理锁定文件失败:', e)
      }
      
      ElMessage({
        message: `${$t('@C298B:操作失败: ')}${(error as Error).message}`,
        type: 'error'
      })

      // 即使出错也要刷新状态
      try {
        await Promise.all([
          fetchStatus(),
          fetchLog(),
          getBranchStatus(true)
        ])
      } catch (refreshError) {
        console.error('刷新状态失败:', refreshError)
      }

      return false
    }
  }

  // 选择模式提交范围决策：检测暂存区里是否有「所选范围之外」的已暂存文件，
  // 有则先拦截让用户选「仅提交所选」或「包含已暂存」，无则直接返回 scoped。
  // 对话框对涉及文件逐一标注「已暂存」「另有未暂存修改」「未暂存」。
  async function resolveSelectedCommitDecision(
    selected: GitFileStatus[],
    extraStaged: GitFileStatus[]
  ): Promise<
    { mode: 'scoped'; commitPaths: CommitPathSpec[] }
    | { mode: 'all'; stagedPaths: string[] }
    | { mode: 'cancel' }
  > {
    const commitPaths: CommitPathSpec[] = selected.map((file) => {
      if (isStatusFileStaged(file) && file.oldPath) {
        return { path: file.path, from: file.oldPath }
      }
      return file.path
    })

    if (extraStaged.length === 0) {
      return { mode: 'scoped', commitPaths }
    }

    const tagStyle = 'margin-left: 6px; font-size: 12px; padding: 1px 6px; border-radius: 3px; background: var(--bg-panel); color: var(--text-secondary);'
    const rowStyle = 'font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace; word-break: break-all; line-height: 1.6;'
    const fileName = (file: GitFileStatus) => file.oldPath ? `${file.oldPath} → ${file.path}` : file.path
    const stateTags = (file: GitFileStatus) => {
      const tags: any[] = []
      const staged = isStatusFileStaged(file)
      const unstaged = isStatusFileUnstaged(file)
      if (staged) {
        tags.push(h('span', { style: tagStyle }, $t('@C298B:已暂存')))
      }
      if (staged && unstaged) {
        tags.push(h('span', { style: tagStyle }, $t('@C298B:另有未暂存修改')))
      } else if (!staged && unstaged) {
        tags.push(h('span', { style: tagStyle }, $t('@C298B:未暂存')))
      }
      return tags
    }
    const renderRow = (file: GitFileStatus) => h('li', {
      key: `${file.oldPath || ''}:${file.path}`,
      style: rowStyle
    }, [h('span', null, fileName(file)), ...stateTags(file)])

    const hasUnstagedSelected = selected.some((f) => isStatusFileUnstaged(f))
    const totalCount = selected.length + extraStaged.length
    const content = h('div', null, [
      h('div', null, $t('@C298B:本次所选文件：')),
      h('ul', {
        style: 'margin: 6px 0; padding-left: 18px; max-height: 120px; overflow-y: auto;'
      }, selected.map(renderRow)),
      h('div', { style: 'margin-top: 8px;' }, $t('@C298B:以下已暂存文件不在本次所选范围内：')),
      h('ul', {
        style: 'margin: 6px 0; padding-left: 18px; max-height: 150px; overflow-y: auto;'
      }, extraStaged.map(renderRow)),
      ...(hasUnstagedSelected
        ? [h('div', { style: 'margin-top: 8px; font-size: 12px; color: var(--text-secondary);' },
            $t('@C298B:默认仅提交已暂存内容，未暂存修改将保留在工作区'))]
        : [])
    ])
    try {
      await ElMessageBox.confirm(content, $t('@C298B:提交范围确认'), {
        distinguishCancelAndClose: true,
        confirmButtonText: $t('@C298B:仅提交所选 {count} 个', { count: selected.length }),
        cancelButtonText: $t('@C298B:包含已暂存，共 {count} 个', { count: totalCount }),
        type: 'warning'
      })
      return { mode: 'scoped', commitPaths }
    } catch (action) {
      if (action === 'cancel') {
        return { mode: 'all', stagedPaths: [...selected.map(f => f.path), ...extraStaged.map(f => f.path)] }
      }
      return { mode: 'cancel' }
    }
  }

  // 选择模式公共流程：范围决策 → 只暂存「未暂存」的所选文件 → 按范围提交（或全量提交）
  async function commitSelectedScope(message: string, noVerify = false) {
    const selectedSnapshot = selectedCommitFiles.value.slice()
    if (selectedSnapshot.length === 0) {
      ElMessage.warning($t('@C298B:请选择要提交的文件'))
      return false
    }
    const pathsToStage = selectedUnstagedPaths.value.slice()
    const lockedSet = new Set(configStore.lockedFiles.map(f => f.replace(/\\/g, '/')))
    const selectedNormalized = new Set(selectedSnapshot.map(f => f.path.replace(/\\/g, '/')))
    const extraStagedFiles = fileList.value.filter((file) =>
      isStatusFileStaged(file)
      && !lockedSet.has(file.path.replace(/\\/g, '/'))
      && !selectedNormalized.has(file.path.replace(/\\/g, '/'))
    )
    const decision = await resolveSelectedCommitDecision(selectedSnapshot, extraStagedFiles)
    if (decision.mode === 'cancel') return false
    if (pathsToStage.length > 0) {
      console.log($t('@C298B:开始暂存所选文件并提交...', { n: pathsToStage.length }))
      const stageResult = await stageFiles(pathsToStage)
      if (!stageResult) return false
    }
    const successSelectionPaths = selectedSnapshot.map(f => f.path)
    let commitResult: boolean
    if (decision.mode === 'all') {
      commitResult = await commitChanges(message, noVerify, {
        allowRetry: true,
        retryPaths: decision.stagedPaths,
        clearSelectionOnSuccess: successSelectionPaths
      })
    } else {
      commitResult = await commitChanges(message, noVerify, {
        paths: decision.commitPaths,
        allowRetry: true,
        retryPaths: decision.commitPaths,
        clearSelectionOnSuccess: successSelectionPaths
      })
    }
    return commitResult
  }

  // 选择模式下：仅暂存并提交已勾选的文件
  async function stageSelectedAndCommit(message: string, noVerify = false) {
    if (!isSelectionMode.value || selectedFiles.value.size === 0) {
      // 未进入选择模式或未勾选文件，回退到全量
      return addAndCommit(message, noVerify)
    }
    return commitSelectedScope(message, noVerify)
  }

  // 选择模式下：仅暂存所选 → 提交 → 推送
  async function stageSelectedAndCommitAndPush(message: string, noVerify = false) {
    if (!isSelectionMode.value || selectedFiles.value.size === 0) {
      return addCommitAndPush(message, noVerify)
    }
    const commitResult = await commitSelectedScope(message, noVerify)
    if (!commitResult) return false
    return pushToRemote()
  }

  // 重置暂存区 (git reset HEAD)
  async function resetHead() {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    
    try {
      isResetting.value = true
      const response = await fetch('/api/reset-head', {
        method: 'POST'
      })
      
      const result = await response.json()
      if (result.success) {
        ElMessage({
          message: $t('@C298B:已重置暂存区'),
          type: 'success'
        })
        
        // 刷新状态
        fetchStatus()
        
        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:重置暂存区失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:重置暂存区失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isResetting.value = false
    }
  }
  
  // 重置当前分支到远程状态
  async function resetToRemote(branch: string) {
    // 检查是否是Git仓库
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    
    try {
      isResetting.value = true
      const response = await fetch('/api/reset-to-remote', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ branch })
      })
      
      const result = await response.json()
      if (result.success) {
        ElMessage({
          message: `${$t('@C298B:已重置分支 ')}${branch}${$t('@C298B: 到远程状态')}`,
          type: 'success'
        })

        // 刷新状态、日志以及当前分支信息
        // 强制刷新分支名与分支列表，避免左下角状态条停留在 reset 之前的旧分支
        fetchStatus()
        fetchLog()
        await getCurrentBranch(true)
        await getAllBranches()

        return true
      } else {
        ElMessage({
          message: `${$t('@C298B:重置分支失败: ')}${result.error}`,
          type: 'error'
        })
        return false
      }
    } catch (error) {
      ElMessage({
        message: `${$t('@C298B:重置分支失败: ')}${(error as Error).message}`,
        type: 'error'
      })
      return false
    } finally {
      isResetting.value = false
    }
  }

  // 清除本地所有更改 (包括未跟踪文件)
  async function discardAllChanges() {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }

    try {
      isResetting.value = true
      const response = await fetch('/api/discard-all-changes', {
        method: 'POST'
      })

      const result = await response.json()
      if (result.success) {
        ElMessage.success($t('@C298B:已清除所有本地更改'))

        // 刷新状态和日志
        fetchStatus()
        fetchLog()

        return true
      } else {
        ElMessage.error(`${$t('@C298B:操作失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@C298B:操作失败: ')}${(error as Error).message}`)
      return false
    } finally {
      isResetting.value = false
    }
  }

  // 清除所选文件的本地更改（未跟踪的删除，已修改的 checkout 还原）
  // 调用后端 /api/revert_files，传入 paths 数组
  async function discardSelectedFiles(paths: string[]) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    if (!Array.isArray(paths) || paths.length === 0) {
      ElMessage.warning($t('@C298B:未选择任何文件'))
      return false
    }

    try {
      isResetting.value = true
      const response = await fetch('/api/revert_files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePaths: paths })
      })

      const result = await response.json()
      if (result.success) {
        const count = Number(result?.count ?? paths.length)
        const failed: string[] = Array.isArray(result?.results)
          ? result.results.filter((r: any) => !r?.success).map((r: any) => String(r?.path || ''))
          : []
        if (failed.length > 0) {
          ElMessage.warning(
            `${$t('@C298B:已清除 ')}${count - failed.length}${$t('@C298B: 个文件，失败 ')}${failed.length}${$t('@C298B: 个')}`,
          )
        } else {
          ElMessage.success(`${$t('@C298B:已清除 ')}${count}${$t('@C298B: 个所选文件')}`)
        }

        fetchStatus()
        fetchLog()
        return true
      } else {
        ElMessage.error(`${$t('@C298B:操作失败: ')}${result.error}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@C298B:操作失败: ')}${(error as Error).message}`)
      return false
    } finally {
      isResetting.value = false
    }
  }
  
  // 获取远程仓库地址。
  // 远程数据的唯一来源是 GET /api/remotes（remotes + remoteUrl 同源推导），
  // 不再单独请求 /api/remote-url —— 否则只读 origin 的 /api/remote-url
  // 晚返回时会把仅配置 upstream 的 remoteUrl 覆盖成空。
  async function getRemoteUrl() {
    await fetchRemotes()
  }

  // 初始化Git仓库
  async function gitInit() {
    try {
      const response = await fetch('/api/git-init', { method: 'POST' });
      const data = await response.json();
      if (data.success) {
        await checkGitRepo();
        return true;
      } else {
        ElMessage.error(data.error || $t('@C298B:Git仓库初始化失败'));
        return false;
      }
    } catch (error) {
      ElMessage.error(`${$t('@C298B:Git仓库初始化失败: ')}${(error as Error).message}`);
      return false;
    }
  }

  // 添加远程仓库
  async function addRemote(url: string, name = 'origin') {
    try {
      const response = await fetch('/api/add-remote', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url })
      });
      const data = await response.json();
      if (data.success) {
        await fetchRemotes();
        return true;
      } else {
        ElMessage.error(data.error || $t('@C298B:添加远程仓库失败'));
        return false;
      }
    } catch (error) {
      ElMessage.error(`${$t('@C298B:添加远程仓库失败: ')}${(error as Error).message}`);
      return false;
    }
  }

  // ── 多远程仓库管理 ─────────────────────────────────────────────────────

  // 获取全部远程仓库列表。顺带修正 remoteUrl(底部状态栏展示用):
  // 优先上游 remote 的 fetchUrl,其次 origin,其次列表第一个 ——
  // 解决多 remote 下状态栏只认 remote.origin.url 的偏差;单 remote 行为不变。
  async function fetchRemotes() {
    if (!isGitRepo.value) return;
    const seq = ++remotesRequestSeq;
    const contextDir = configStore.currentDirectory || '';
    try {
      isLoadingRemotes.value = true;
      const response = await fetch('/api/remotes');
      const data = await response.json();
      // 过期响应（晚返回的旧请求 / 旧仓库请求）直接丢弃，避免覆盖更新的远程列表/地址
      if (seq !== remotesRequestSeq || (configStore.currentDirectory || '') !== contextDir) return;
      if (data.success) {
        remotes.value = data.remotes || [];
        pushDefaultRemote.value = data.pushDefault || '';
        const upstream = remotes.value.find(r => r.isUpstream);
        const origin = remotes.value.find(r => r.name === 'origin');
        const preferred = upstream || origin || remotes.value[0];
        remoteUrl.value = preferred?.fetchUrl || '';
        isLoadingRemoteUrl.value = false;
      }
    } catch (error) {
      if (seq !== remotesRequestSeq) return;
      console.error('获取远程仓库列表失败:', error);
    } finally {
      if (seq === remotesRequestSeq) isLoadingRemotes.value = false;
    }
  }

  // 变更类操作后统一刷新:远程列表 + 分支状态(上游标记可能已变)
  async function refreshAfterRemoteChange() {
    await Promise.all([fetchRemotes(), getBranchStatus(true)]);
  }

  // 重命名远程仓库
  async function renameRemote(oldName: string, newName: string) {
    try {
      const response = await fetch('/api/remote/rename', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ oldName, newName })
      });
      const data = await response.json();
      if (data.success) {
        ElMessage.success($t('@C298B:远程仓库已重命名'));
        await refreshAfterRemoteChange();
        return true;
      }
      ElMessage.error(data.error || $t('@C298B:重命名远程仓库失败'));
      return false;
    } catch (error) {
      ElMessage.error(`${$t('@C298B:重命名远程仓库失败: ')}${(error as Error).message}`);
      return false;
    }
  }

  // 删除远程仓库。若删的是当前分支上游指向的 remote,后端会自动解除上游跟踪,
  // 这里据 wasUpstream 补充提示。
  async function removeRemote(name: string) {
    try {
      const response = await fetch('/api/remote/remove', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name })
      });
      const data = await response.json();
      if (data.success) {
        ElMessage.success($t('@C298B:远程仓库已删除'));
        if (data.wasUpstream) {
          ElMessage.info($t('@C298B:已解除当前分支的上游跟踪'));
        }
        await refreshAfterRemoteChange();
        return true;
      }
      ElMessage.error(data.error || $t('@C298B:删除远程仓库失败'));
      return false;
    } catch (error) {
      ElMessage.error(`${$t('@C298B:删除远程仓库失败: ')}${(error as Error).message}`);
      return false;
    }
  }

  // 修改远程地址(fetch + 默认 push)。显式配置的 pushurl 不受影响,据返回值提示。
  async function setRemoteUrl(name: string, url: string) {
    try {
      const response = await fetch('/api/remote/set-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, url })
      });
      const data = await response.json();
      if (data.success) {
        ElMessage.success($t('@C298B:远程地址已更新'));
        if (data.hasExplicitPushUrls) {
          ElMessage.info($t('@C298B:该远程配置了独立的推送地址,不受本次修改影响'));
        }
        await refreshAfterRemoteChange();
        return true;
      }
      ElMessage.error(data.error || $t('@C298B:更新远程地址失败'));
      return false;
    } catch (error) {
      ElMessage.error(`${$t('@C298B:更新远程地址失败: ')}${(error as Error).message}`);
      return false;
    }
  }

  // 幂等设置某个 remote 的 push URL 列表(空数组 = 回落 fetch URL)
  async function setRemotePushUrls(name: string, pushUrls: string[]) {
    try {
      const response = await fetch('/api/remote/push-urls', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name, pushUrls })
      });
      const data = await response.json();
      if (data.success) {
        ElMessage.success($t('@C298B:推送地址已更新'));
        await fetchRemotes();
        return true;
      }
      ElMessage.error(data.error || $t('@C298B:更新推送地址失败'));
      return false;
    } catch (error) {
      ElMessage.error(`${$t('@C298B:更新推送地址失败: ')}${(error as Error).message}`);
      return false;
    }
  }

  // 一键推送全部远程:逐个 push,单个失败不中断。
  // 全部成功才清零 ahead/behind;部分失败列出明细提示重试。
  async function pushAllRemotes() {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return false;
    }
    try {
      isPushing.value = true;
      lastPushAllResults.value = [];
      const response = await fetch('/api/push-all-remotes', { method: 'POST' });
      const data = await response.json();
      // 无论成败都留下逐条结果,供远程管理弹窗展示明细
      if (Array.isArray(data.results)) {
        lastPushAllResults.value = data.results;
      }
      if (data.success) {
        branchAhead.value = 0;
        branchBehind.value = 0;
        ElMessage.success($t('@C298B:全部远程推送完成'));
        await Promise.all([fetchStatus(), fetchLog(), fetchRemotes()]);
        return true;
      }
      if (Array.isArray(data.results) && data.results.length > 0) {
        const failed = data.results.filter((r: { ok: boolean }) => !r.ok);
        ElMessage.error(
          `${$t('@C298B:部分远程推送失败: ')}${failed.map((r: { name: string }) => r.name).join(', ')}`
        );
      } else {
        ElMessage.warning(data.error || $t('@C298B:推送失败'));
      }
      return false;
    } catch (error) {
      ElMessage.error(`${$t('@C298B:推送失败: ')}${(error as Error).message}`);
      return false;
    } finally {
      isPushing.value = false;
    }
  }

  // 初始化/添加远程后自动关联远程分支
  // 远程已有提交且本地无提交时,检出远程默认分支并建立跟踪;
  // 返回后端结果,toast 与刷新都在这里处理,调用方只需 await。
  async function attachRemoteBranch() {
    try {
      const response = await fetch('/api/attach-remote-branch', { method: 'POST' });
      const data = await response.json();
      if (!data.success) {
        ElMessage.warning(`${$t('@C298B:关联远程分支失败: ')}${data.error || ''}`);
        return data;
      }
      if (data.attached) {
        ElMessage.success($t('@C298B:已检出远程分支 {branch} 并建立跟踪', { branch: data.branch }));
        // 检出后全量刷新分支/历史/状态
        await Promise.all([
          getCurrentBranch(true),
          getAllBranches(),
          getBranchStatus(true),
          fetchLog(false),
          fetchStatusPorcelain()
        ]);
      } else if (data.empty) {
        ElMessage.info($t('@C298B:远程仓库为空，提交首个 commit 后可一键推送建上游'));
      }
      // hasLocalCommits: 本地已有提交,静默保留现状(交给"设置上游并推送"卡片)
      return data;
    } catch (error) {
      ElMessage.warning(`${$t('@C298B:关联远程分支失败: ')}${(error as Error).message}`);
      return { success: false, error: (error as Error).message };
    }
  }

  // 最近一次"初始化并提交"的规模预检结果。
  // createInitialCommit 命中可疑规模时会写入这里,调用方据此渲染确认框明细。
  const initialCommitScope = ref<InitialCommitScope | null>(null)

  // 统计"即将进入首个提交"的文件规模。
  // 只读 fileList,不发请求;调用前请确保状态是新的
  // (GitStatus.initGitRepo 里是在 loadStatus / fetchLog 之后调用的)。
  function inspectInitialCommitScope(): InitialCommitScope {
    const generatedCounts = new Map<string, number>()
    const dirCounts = new Map<string, number>()
    let total = 0

    for (const file of fileList.value) {
      const relPath = String(file.path || '')
      if (!relPath) continue
      total += 1
      const generatedPrefix = findGeneratedDirPrefix(relPath)
      if (generatedPrefix) {
        generatedCounts.set(generatedPrefix, (generatedCounts.get(generatedPrefix) || 0) + 1)
      } else {
        // 仓库根下的直属文件用 '.' 归一组,方便在确认框里一并展示
        const topDir = relPath.includes('/') ? relPath.slice(0, relPath.indexOf('/')) : '.'
        dirCounts.set(topDir, (dirCounts.get(topDir) || 0) + 1)
      }
    }

    const toEntries = (map: Map<string, number>): InitialCommitScopeEntry[] =>
      [...map.entries()]
        .map(([path, count]) => ({ path, count }))
        .sort((a, b) => b.count - a.count)

    const generated = toEntries(generatedCounts)
    return {
      total,
      generated,
      topDirs: toEntries(dirCounts).slice(0, 5),
      suspicious: total >= INIT_COMMIT_FILE_COUNT_LIMIT || generated.length > 0
    }
  }

  // 把规则合并进工作区根目录的 .gitignore(不存在则创建)。
  //
  // 只追加缺失的规则:已有内容原样保留,已存在的规则不重复添加,
  // 因此对用户自己维护的 .gitignore 是安全的。
  // 返回本次新增的规则,便于调用方提示"到底加了什么"。
  async function ensureGitignore(rules: string[]): Promise<{ ok: boolean; added: string[]; error?: string }> {
    const desired = [...new Set(rules.map(rule => String(rule).trim()).filter(Boolean))]
    if (!desired.length) return { ok: true, added: [] }

    try {
      // 1) 读现有 .gitignore。文件不存在时后端返回 success:false,按空文件处理
      let existing = ''
      const readRes = await fetch('/api/editor/file?path=.gitignore')
      const readData = await readRes.json().catch(() => ({}))
      if (readData?.success && typeof readData.content === 'string') {
        existing = readData.content
      }

      // 2) 只补缺失的规则。逐行归一化比较(去首尾空白、去结尾斜杠),
      //    避免把 `node_modules/` 与 `node_modules` 当成两条重复规则加进去。
      const normalize = (line: string) => line.trim().replace(/\/+$/, '')
      const present = new Set(
        existing
          .split(/\r?\n/)
          .filter(line => line.trim() && !line.trim().startsWith('#'))
          .map(normalize)
      )
      const added = desired.filter(rule => !present.has(normalize(rule)))
      if (!added.length) return { ok: true, added: [] }

      // 3) 追加写入:原有内容以换行结尾时不额外留空行,否则先补一个换行
      const base = existing.length ? (existing.endsWith('\n') ? existing : `${existing}\n`) : ''
      const writeRes = await fetch('/api/editor/file', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path: '.gitignore', content: `${base}${added.join('\n')}\n` })
      })
      const writeData = await writeRes.json().catch(() => ({}))
      if (!writeData?.success) {
        return { ok: false, added: [], error: writeData?.error || $t('@C298B:写入 .gitignore 失败') }
      }
      return { ok: true, added }
    } catch (error) {
      return { ok: false, added: [], error: (error as Error).message }
    }
  }

  // 初始化仓库后的"首次提交"一步到位。
  //
  // 只串联 addAllToStage + commitChanges,不新增后端接口。
  // 这里属于"初始化向导"的一步式流程，显式传 publish:true 让 commitChanges
  // 在提交后紧接着发布分支并建立上游；普通提交不会自动推送。
  //
  // 返回值(调用方据此决定提示文案):
  //   'committed'           已创建首次提交
  //   'skipped-has-commits' 仓库已有提交(重复初始化 / 目录被外部并发 init),不补提交
  //   'skipped-no-files'    没有可提交的文件(空目录 / 文件全被 .gitignore 忽略)
  //   'confirm-required'    待提交规模可疑(疑似缺 .gitignore),需调用方确认后带 force 重试
  //   'failed'              暂存或提交失败(具体原因已由内层 toast 呈现)
  async function createInitialCommit(
    message = DEFAULT_INITIAL_COMMIT_MESSAGE,
    options: { force?: boolean } = {}
  ) {
    const { force = false } = options

    // 1) 已有提交就不补"首次提交",避免在既有历史上多压一个无关提交。
    //    刚 git init 的仓库处于 unborn HEAD,git log 返回空,所以 log 为空
    //    正是"还没有任何提交"。isGitRepo=true 时该面板本就不渲染,这里是
    //    防御性检查(例如页面加载后目录被外部 git init 并发处理)。
    if (log.value.length > 0) {
      return 'skipped-has-commits' as const
    }

    // 2) 规模预检。这在"文件写进 Git 历史之前"拦一下 —— 一旦提交再 push,
    //    想清掉就只能重写历史。force=true 表示用户已经看过明细并选择继续。
    const scope = inspectInitialCommitScope()
    initialCommitScope.value = scope
    if (scope.suspicious && !force) {
      return 'confirm-required' as const
    }

    // 3) 暂存全部文件。静默执行,避免"已添加到暂存区"与"提交成功"两条 toast 叠加
    const staged = await addAllToStage({ silent: true })
    if (!staged) {
      return 'failed' as const
    }

    // 4) 暂存区为空 → 目录里没有任何可提交的文件。
    //    此时直接提交会抛 git 原始的 "nothing to commit",提前拦掉交给调用方
    //    提示更友好。porcelain 中 index 侧有变更的文件统一为 'added'
    //    (见 parseStatusPorcelain:暂存的 A/M/D/R 都归到 'added')。
    const hasStagedFile = fileList.value.some(file => file.type === 'added')
    if (!hasStagedFile) {
      return 'skipped-no-files' as const
    }

    // 5) 提交。空消息会让 git commit 直接失败,这里兜底默认文案。
    // 显式传 publish:true 保留"初始化 → 提交 → 发布"一步式流程。
    const ok = await commitChanges(
      message.trim() || DEFAULT_INITIAL_COMMIT_MESSAGE,
      false,
      { publish: true }
    )
    return ok ? ('committed' as const) : ('failed' as const)
  }

  // 复制当前全量 Diff 到剪贴板
  async function copyCurrentDiff() {
    try {
      const response = await fetch('/api/diff-head');
      const data = await response.json();
      if (!data.success) {
        ElMessage({ message: `${$t('@C298B:复制失败: ')}${data.error}`, type: 'error' });
        return false;
      }
      if (!data.diff) {
        ElMessage({ message: $t('@C298B:没有可复制的 Diff'), type: 'warning' });
        return false;
      }
      await navigator.clipboard.writeText(data.diff);
      ElMessage({ message: $t('@C298B:已复制全量 Diff'), type: 'success' });
      return true;
    } catch (error) {
      ElMessage({ message: `${$t('@C298B:复制失败: ')}${(error as Error).message}`, type: 'error' });
      return false;
    }
  }

  // 把 remoteUrl 转成可访问的 web URL
  // - https/http 形式:剥掉末尾的 .git 后缀,直接打开
  // - ssh 形式 (git@host:user/repo.git):仅当 host 在已知 web 平台白名单内时转 https,
  //   未知 host 不冒猜(自建域的 ssh 端口往往不等于 https 端口,直接拼容易跳错地址)
  // 返回 null 表示无法生成可访问的 web URL
  const KNOWN_WEB_HOSTS = ['github.com', 'gitlab.com', 'bitbucket.org', 'gitee.com', 'coding.net', 'codeup.aliyun.com']
  const remoteWebUrl = computed<string | null>(() => {
    const url = remoteUrl.value.trim()
    if (!url) return null

    // 已经是 http(s) 形式:直接可用,去掉 .git 后缀避免 404
    if (/^https?:\/\//i.test(url)) {
      return url.replace(/\.git$/i, '')
    }

    // SSH 形式:git@host:user/repo.git 或 ssh://git@host:port/user/repo.git
    const sshShorthand = url.match(/^[\w.-]+@([^:]+):(.+?)(?:\.git)?$/i)
    if (sshShorthand) {
      const host = sshShorthand[1]
      const path = sshShorthand[2]
      if (KNOWN_WEB_HOSTS.includes(host.toLowerCase())) {
        return `https://${host}/${path}`
      }
      return null
    }

    const sshUri = url.match(/^ssh:\/\/(?:[\w.-]+@)?([^/:]+)(?::\d+)?\/(.+?)(?:\.git)?$/i)
    if (sshUri) {
      const host = sshUri[1]
      const path = sshUri[2]
      if (KNOWN_WEB_HOSTS.includes(host.toLowerCase())) {
        return `https://${host}/${path}`
      }
      return null
    }

    return null
  })

  const isRemoteBrowsable = computed(() => remoteWebUrl.value !== null)

  function openRemoteWebUrl() {
    const webUrl = remoteWebUrl.value
    if (!webUrl) {
      ElMessage({
        message: $t('@C298B:该远程仓库地址无法识别为可访问的网页地址'),
        type: 'warning'
      })
      return false
    }
    window.open(webUrl, '_blank', 'noopener,noreferrer')
    return true
  }

  // 复制远程仓库地址到剪贴板
  async function copyRemoteUrl() {
    if (!remoteUrl.value) {
      ElMessage({
        message: $t('@C298B:没有可复制的远程仓库地址'),
        type: 'warning'
      });
      return false;
    }
    
    try {
      await navigator.clipboard.writeText(remoteUrl.value);
      ElMessage({
        message: $t('@C298B:已复制远程仓库地址'),
        type: 'success'
      });
      return true;
    } catch (error) {
      console.error('复制远程仓库地址失败:', error);
      ElMessage({
        message: `${$t('@C298B:复制失败: ')}${(error as Error).message}`,
        type: 'error'
      });
      return false;
    }
  }

  // 复制克隆命令到剪贴板
  async function copyCloneCommand() {
    if (!remoteUrl.value) {
      ElMessage({
        message: $t('@C298B:没有可复制的远程仓库地址'),
        type: 'warning'
      });
      return false;
    }
    
    try {
      const cloneCommand = `git clone ${remoteUrl.value}`;
      await navigator.clipboard.writeText(cloneCommand);
      ElMessage({
        message: $t('@F13B4:已复制克隆命令'),
        type: 'success'
      });
      return true;
    } catch (error) {
      console.error('复制克隆命令失败:', error);
      ElMessage({
        message: `${$t('@C298B:复制失败: ')}${(error as Error).message}`,
        type: 'error'
      });
      return false;
    }
  }
  
  // 在组件挂载时初始化socket连接
  onMounted(() => {
    // 初始化Socket连接
    initSocketConnection()
  })
  
  // 在组件卸载时断开socket连接
  function disconnectSocket() {
    if (socketRef.value) {
      cleanupSocketListeners()
      socketRef.value.disconnect();
      socketRef.value = null;
    }
  }

  function cleanupSocketListeners() {
    if (socketRef.value) {
      const events = ['connect', 'project_info', 'project_changed', 'disconnect', 'git_status_update', 'connect_error', 'connect_timeout', 'reconnect', 'reconnect_attempt', 'reconnect_error', 'reconnect_failed']
      for (const event of events) {
        try { socketRef.value.off(event) } catch (_) {}
      }
    }
  }

  // 在组件卸载时断开socket连接
  onUnmounted(() => {
    disconnectSocket();
  })

  // 获取stash列表
  async function getStashList() {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return [];
    }
    
    try {
      isLoadingStashes.value = true;
      
      const response = await fetch('/api/stash-list');
      const data = await response.json();
      
      if (data.success) {
        stashes.value = data.stashes;
        return data.stashes;
      } else {
        ElMessage.error(`${$t('@C298B:获取stash列表失败: ')}${data.error}`);
        return [];
      }
    } catch (error) {
      console.error('获取stash列表失败:', error);
      ElMessage.error(`${$t('@C298B:获取stash列表失败: ')}${(error as Error).message}`);
      return [];
    } finally {
      isLoadingStashes.value = false;
    }
  }

  // 保存stash
  async function saveStash(message?: string, includeUntracked = false, excludeLocked = true) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return false;
    }
    
    try {
      isSavingStash.value = true;
      
      const response = await fetch('/api/stash-save', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          message,
          includeUntracked,
          excludeLocked
        })
      });
      
      const result = await response.json();
      
      if (result.success) {
        ElMessage.success(result.message);
        // 刷新stash列表和Git状态
        await getStashList();
        await fetchStatus();
        return true;
      } else {
        ElMessage.warning(result.message);
        return false;
      }
    } catch (error) {
      console.error('保存stash失败:', error);
      ElMessage.error(`${$t('@C298B:保存stash失败: ')}${(error as Error).message}`);
      return false;
    } finally {
      isSavingStash.value = false;
    }
  }

  // 保存部分文件的stash
  async function savePartialStash(files: string[], message?: string, includeUntracked = false) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return false;
    }

    if (!files || files.length === 0) {
      ElMessage.warning($t('@C298B:请选择要储藏的文件'));
      return false;
    }
    
    try {
      isSavingStash.value = true;
      
      const response = await fetch('/api/stash-save-partial', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          files,
          message,
          includeUntracked
        })
      });
      
      const result = await response.json();
      
      if (result.success) {
        ElMessage.success(result.message);
        // 刷新stash列表和Git状态
        await getStashList();
        await fetchStatus();
        return true;
      } else {
        ElMessage.warning(result.message);
        return false;
      }
    } catch (error) {
      console.error('保存部分stash失败:', error);
      ElMessage.error(`${$t('@C298B:保存stash失败: ')}${(error as Error).message}`);
      return false;
    } finally {
      isSavingStash.value = false;
    }
  }

  // 应用stash
  async function applyStash(stashId: string, pop = false) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return false;
    }
    
    try {
      isApplyingStash.value = true;
      
      const response = await fetch('/api/stash-apply', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ stashId, pop })
      });
      
      const result = await response.json();
      
      if (response.status === 409) {
        // 合并冲突
        ElMessage.warning($t('@C298B:应用stash时发生冲突，请手动解决'));
        return false;
      }
      
      if (result.success) {
        ElMessage.success(result.message);
        // 刷新stash列表和Git状态
        await getStashList();
        await fetchStatus();
        return true;
      } else {
        ElMessage.error(`${$t('@C298B:应用stash失败: ')}${result.error}`);
        return false;
      }
    } catch (error) {
      console.error('应用stash失败:', error);
      ElMessage.error(`${$t('@C298B:应用stash失败: ')}${(error as Error).message}`);
      return false;
    } finally {
      isApplyingStash.value = false;
    }
  }

  // 删除stash
  async function dropStash(stashId: string) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return false;
    }
    
    try {
      isDroppingStash.value = true;
      
      const response = await fetch('/api/stash-drop', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ stashId })
      });
      
      const result = await response.json();
      
      if (result.success) {
        ElMessage.success(result.message);
        // 刷新stash列表
        await getStashList();
        return true;
      } else {
        ElMessage.error(`${$t('@C298B:删除stash失败: ')}${result.error}`);
        return false;
      }
    } catch (error) {
      console.error('删除stash失败:', error);
      ElMessage.error(`${$t('@C298B:删除stash失败: ')}${(error as Error).message}`);
      return false;
    } finally {
      isDroppingStash.value = false;
    }
  }

  // 清空所有stash
  async function clearAllStashes() {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'));
      return false;
    }
    
    try {
      isDroppingStash.value = true;
      
      const response = await fetch('/api/stash-clear', {
        method: 'POST'
      });
      
      const result = await response.json();
      
      if (result.success) {
        ElMessage.success(result.message);
        // 刷新stash列表
        stashes.value = [];
        return true;
      } else {
        ElMessage.error(`${$t('@C298B:清空stash失败: ')}${result.error}`);
        return false;
      }
    } catch (error) {
      console.error('清空stash失败:', error);
      ElMessage.error(`${$t('@C298B:清空stash失败: ')}${(error as Error).message}`);
      return false;
    } finally {
      isDroppingStash.value = false;
    }
  }

  // 计算是否有冲突文件
  const hasConflictedFiles = computed(() => {
    return fileList.value.some(file => file.type === 'conflicted')
  })

  // ── 提交区"无事可做"：g ui 主面板顶部那块（动作按钮 + 提交信息表单）收起的唯一判据 ──
  // 用户 2026-10-06 两轮：「如果上面这些按钮全都是禁用状态的话，那上面这块区域就可以隐藏不展示了」
  //   → 第二天的「这个还是没改好，是不是应该把上边高度默认设成 0 呢」。
  //
  // 所以判据**反着写**：默认收起，只列出"确知要展示"的那几种情形（commitAreaNeeded），
  // idle 是它的取反。理由就是用户那句话 —— 面板高度必须**从 0 起步**：
  //   首屏挂载、切回页面、切目录的那一瞬间，工作区状态与用户配置都还没回来。若按
  //   "没变更 → 收起"这种正向判据写，那些未知会被当成"有东西可展示"而先渲染成展开态，
  //   数据一到再收回去 —— 下面的提交历史就跟着跳一下（用户看到的"从下边过渡上去"）。
  //   未知一律算收起，这一下就没了；真有变更时面板再滑出来（过渡仍留在展开方向）。
  // 各条与旧的正向判据一一对应，只是从"排除项"翻成了"包含项"：
  //   · 用户配置：**问过服务端**才敢判"未配置"（userInfoLoadedOnce）—— 否则首屏会先亮
  //     "Git 用户未配置"引导卡、配置回来再收起来，同样是跳一下。
  //   · fileList 用**原始**列表（不吃 lockedFiles 过滤）：宁可多展示一次，也别把
  //     "还有锁定文件没处理"的状况一起藏掉；与左栏空状态同源（GitStatus 是
  //     v-if="gitStore.fileList.length"），收起后用户仍能从左栏读到"工作区是干净的"。
  //   · branchAhead !== 0 要展示：有本地提交待推送时「AI 提交并推送」走"纯推送"路径
  //     **是可用**的，那种情况不属于"全都禁用"。
  //   · 合并中 / 三个在跑标志：要显示"请输入提交信息完成合并"，以及让"正在提交/推送"可见。
  //
  // ⚠️ 判据里不要放 isLoadingStatus 这类**在途请求标志**：一回到这个页面就有静默刷新
  //   （切 ActivityBar 回 Git 视图 / 切回浏览器标签页）把它反复置位，收起态跟着翻两次
  //   = 提交历史被推下去又滑上来。数据没变就不该动布局。
  const commitAreaNeeded = computed(() => (
    isGitRepo.value
    && (
      (userInfoLoadedOnce.value && (userName.value === '' || userEmail.value === ''))
      || fileList.value.length > 0
      || branchAhead.value !== 0
      || isMergeInProgress.value
      || isAddingFiles.value
      || isCommiting.value
      || isPushing.value
    )
  ))
  const commitAreaIdle = computed(() => !commitAreaNeeded.value)

  // ============= 文件多选状态（与 GitStatus 选择模式共享） =============
  // 选择模式开关：开启后文件列表出现复选框
  const isSelectionMode = ref(false)
  // 已勾选的文件路径集合
  const selectedFiles = ref<Set<string>>(new Set())

  // 切换选择模式
  function toggleSelectionMode() {
    isSelectionMode.value = !isSelectionMode.value
    if (!isSelectionMode.value) {
      selectedFiles.value = new Set()
    }
  }

  // 进入选择模式（不清空已有选择）
  function enterSelectionMode() {
    isSelectionMode.value = true
  }

  // 退出选择模式并清空
  function exitSelectionMode() {
    isSelectionMode.value = false
    selectedFiles.value = new Set()
  }

  // 切换单个文件的选择状态
  function toggleFileSelection(filePath: string) {
    const next = new Set(selectedFiles.value)
    if (next.has(filePath)) {
      next.delete(filePath)
    } else {
      next.add(filePath)
    }
    selectedFiles.value = next
  }

  // 全选当前文件列表
  function selectAllFiles() {
    selectedFiles.value = new Set(fileList.value.map(f => f.path))
  }

  // 清空选择（不退出选择模式）
  function clearSelection() {
    selectedFiles.value = new Set()
  }

  // 计算"勾选且需要暂存"的文件路径（即已勾选、类型属于可暂存、未被锁定）
  const selectedUnstagedPaths = computed<string[]>(() => {
    if (!isSelectionMode.value) return []
    const lockedSet = new Set(configStore.lockedFiles.map(f => f.replace(/\\/g, '/')))
    const out: string[] = []
    for (const path of selectedFiles.value) {
      const normalized = path.replace(/\\/g, '/')
      if (lockedSet.has(normalized)) continue
      const file = fileList.value.find(f => f.path === path)
      if (!file) continue
      if (!['modified', 'deleted', 'untracked', 'intent-to-add'].includes(file.type)) continue
      out.push(path)
    }
    return out
  })

  // 是否有"需要被暂存"的勾选文件
  const hasSelectableFiles = computed(() => selectedUnstagedPaths.value.length > 0)

  // 已勾选且可提交的文件（包括只有已暂存内容的文件；锁定/冲突/不存在的排除）
  const selectedCommitFiles = computed<GitFileStatus[]>(() => {
    if (!isSelectionMode.value) return []
    const lockedSet = new Set(configStore.lockedFiles.map(f => f.replace(/\\/g, '/')))
    const out: GitFileStatus[] = []
    for (const path of selectedFiles.value) {
      const normalized = path.replace(/\\/g, '/')
      if (lockedSet.has(normalized)) continue
      const file = fileList.value.find(f => f.path === path)
      if (!file) continue
      if (file.type === 'conflicted') continue
      if (!isStatusFileStaged(file) && !isStatusFileUnstaged(file)) continue
      out.push(file)
    }
    return out
  })

  // 勾选文件的提交范围协议（重命名传 { path, from }，其余传路径字符串）
  const selectedCommitPaths = computed<CommitPathSpec[]>(() => {
    return selectedCommitFiles.value.map((file) => {
      if (isStatusFileStaged(file) && file.oldPath) {
        return { path: file.path, from: file.oldPath }
      }
      return file.path
    })
  })

  // 是否有"可提交"的勾选文件（只选已暂存文件也允许提交）
  const hasSelectedCommittable = computed(() => selectedCommitPaths.value.length > 0)

  // 批量暂存指定文件列表（调用 /api/add-files，一次 git add 避免 index.lock）
  async function stageFiles(filePaths: string[]) {
    if (!isGitRepo.value) {
      ElMessage.warning($t('@C298B:当前目录不是Git仓库'))
      return false
    }
    const unique = [...new Set(filePaths.filter(p => typeof p === 'string' && p.length > 0))]
    if (unique.length === 0) {
      ElMessage.warning($t('@C298B:请选择要暂存的文件'))
      return false
    }

    try {
      isAddingFiles.value = true
      const response = await fetch('/api/add-files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ filePaths: unique })
      })
      const result = await response.json()
      if (result.success) {
        const count = result.successCount ?? unique.length
        ElMessage.success(
          count > 0
            ? `${$t('@C298B:已暂存 ')}${count}${$t('@C298B: 个所选文件')}`
            : $t('@C298B:文件已添加到暂存区')
        )
        // 注意：不在暂存成功后清空勾选 —— 提交失败时用户需要保留原选择直接重试，
        // 只有 commitSelectedScope 提交成功后才清空。
        await fetchStatusPorcelain()
        return true
      } else {
        ElMessage.error(`${$t('@C298B:暂存失败: ')}${result.error || ''}`)
        return false
      }
    } catch (error) {
      ElMessage.error(`${$t('@C298B:暂存失败: ')}${(error as Error).message}`)
      return false
    } finally {
      isAddingFiles.value = false
    }
  }

  return {
    // 状态
    currentBranch,
    allBranches,
    userName,
    userEmail,
    isChangingBranch,
    isCreatingBranch,
    isGitRepo,
    lastCheckedTime,
    branchAhead,
    branchBehind,
    hasUpstream,
    upstreamBranch,
    lastBranchesTime,
    remoteUrl,
    isLoadingRemoteUrl,
    remotes,
    isLoadingRemotes,
    pushDefaultRemote,
    isRemoteManagerVisible,
    hasMultipleRemotes,
    lastPushAllResults,
    remoteWebUrl,
    isRemoteBrowsable,
    openRemoteWebUrl,
    hasConflictedFiles,
    commitAreaIdle,
    
    // stash相关状态
    stashes,
    isLoadingStashes,
    isApplyingStash,
    isDroppingStash,
    isSavingStash,
    
    // 从 gitLogStore 合并的状态
    log,
    status,
    fileList,
    isLoadingLog,
    isLoadingStatus,
    statusLoadState,
    lastStatusError,
    userInfoLoadedOnce,
    isAddingFiles,
    isCommiting,
    isResetting,
    
    // 提交历史分页状态
    currentPage,
    hasMoreData,
    totalCommits,
    
    // Git操作状态
    isPushing,
    isGitPulling,
    isGitFetching,
    isGitMerging,
    isMergeInProgress,

    // 合并相关
    pendingMergeMessage,

    // 选择状态
    isSelectionMode,
    selectedFiles,
    selectedUnstagedPaths,
    selectedCommitFiles,
    selectedCommitPaths,
    hasSelectableFiles,
    hasSelectedCommittable,
    toggleSelectionMode,
    enterSelectionMode,
    exitSelectionMode,
    toggleFileSelection,
    selectAllFiles,
    clearSelection,

    // 方法
    $reset,
    checkGitRepo,
    getCurrentBranch,
    getAllBranches,
    changeBranch,
    getUserInfo,
    createBranch,
    clearUserConfig,
    restoreUserConfig,
    getBranchStatus,
    refreshStatusOnFocus,
    gitPull,
    gitFetchAll,
    bootFetch,
    initSocketConnection,
    parseStatusPorcelain,
    fetchLog,
    refreshLog,
    fetchStatus,
    fetchStatusPorcelain,
    resetStatusLoadState,
    addToStage,
    addAllToStage,
    addFileToStage,
    stageFiles,
    unstageFile,
    commitChanges,
    publishCurrentBranch,
    resolvePublishRemoteName,
    pushToRemote,
    pushToRemoteWithProgress,
    addAndCommit,
    addCommitAndPush,
    stageSelectedAndCommit,
    stageSelectedAndCommitAndPush,
    resetHead,
    resetToRemote,
    discardAllChanges,
    discardSelectedFiles,
    getRemoteUrl,
    addRemote,
    fetchRemotes,
    renameRemote,
    removeRemote,
    setRemoteUrl,
    setRemotePushUrls,
    pushAllRemotes,
    attachRemoteBranch,
    gitInit,
    createInitialCommit,
    initialCommitScope,
    inspectInitialCommitScope,
    ensureGitignore,
    copyRemoteUrl,
    copyCloneCommand,
    copyCurrentDiff,
    mergeBranch,
    // stash相关方法
    getStashList,
    saveStash,
    savePartialStash,
    applyStash,
    dropStash,
    clearAllStashes,
    socket: socketRef,
    disconnectSocket
  }
}) 
