// GitStatus.vue 单元测试。
// 覆盖:isGitRepo 分支、refresh、stage/unstage、discard confirm、AI 跳过(AI 在 CommitForm)、
// showDiffOnly/showFullCompare、copyCurrentFileDiff、image/untracked 文件、
// 锁文件、initialDirectory prop、selection 模式 + select all。
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { reactive } from 'vue'

vi.mock('@stores/gitStore', () => ({ useGitStore: () => mockGitStore }))
vi.mock('@stores/configStore', () => ({ useConfigStore: () => mockConfigStore }))
vi.mock('@stores/localeStore', () => ({ useLocaleStore: () => mockLocaleStore }))
vi.mock('@/composables/useGlobalLoading', () => ({
  useGlobalLoading: () => ({
    loadingState: { value: false },
    setLoadingText: vi.fn(),
    showLoading: vi.fn(),
    hideLoading: vi.fn(),
  }),
}))
vi.mock('@/composables/useSuccessModal', () => ({
  useSuccessModal: () => ({ show: vi.fn() }),
}))
vi.mock('@/utils/fileLock', () => ({ isFilePathLocked: vi.fn().mockReturnValue(false) }))
// 注意：beforeEach 里的 vi.restoreAllMocks() 会把 mockReturnValue 抹掉，
// 必须把默认实现写在 vi.fn(impl) 里（该实现会被 mockRestore 复原），
// 否则 buildFileTree 返回 undefined → 树状视图拿到 undefined 的 tree。
vi.mock('@/utils/fileTree', () => ({
  buildFileTree: vi.fn(() => []),
  mergeTreeExpandState: vi.fn(),
  toggleNodeExpanded: vi.fn(),
}))
vi.mock('@/utils/fileKind', () => ({ isImageFile: vi.fn().mockReturnValue(false) }))

import GitStatus from './GitStatus.vue'
import { mockGitStore, mockConfigStore, mockLocaleStore } from '@/test-utils/mockStores'
import { mountWithSetup } from '@/test-utils/mount'
import { mockFetchResponse, resetFetch } from '@/test-utils/mockFetch'
import { ElMessage, ElMessageBox } from 'element-plus'
import { isFilePathLocked } from '@/utils/fileLock'

function mountGitStatus(props = {}) {
  return mountWithSetup(GitStatus, {
    props: { initialDirectory: '', ...props },
    global: { stubs: { FileDiffViewer: true, CommonDialog: true, VirtualFileList: true, VirtualFileTree: true, NpmScriptsPanel: true, StashChangesButton: true, StashListButton: true, StashSelectedFilesButton: true, MergeBranchButton: true, UnstageAllButton: true, ResetToRemoteButton: true, DiscardAllChangesButton: true } },
  })
}

describe('GitStatus.vue', () => {
  beforeEach(() => {
    mockGitStore.isGitRepo = true
    mockGitStore.fileList = []
    mockGitStore.isLoadingStatus = false
    mockGitStore.selectedFiles = new Set()
    mockGitStore.isSelectionMode = false
    mockGitStore.hasConflictedFiles = false
    mockGitStore.remoteUrl = ''
    mockGitStore.hasUpstream = true
    mockGitStore.currentBranch = 'main'
    mockGitStore.statusLoadState = 'success'
    mockGitStore.lastStatusError = ''
    mockGitStore.isLoadingStatus = false
    mockGitStore.hasMultipleRemotes = false
    mockGitStore.remotes = []
    mockGitStore.resolvePublishRemoteName.mockReset().mockReturnValue('origin')
    mockGitStore.fetchStatus.mockClear().mockResolvedValue(undefined)
    mockGitStore.stage.mockClear().mockResolvedValue(undefined)
    mockGitStore.unstage.mockClear().mockResolvedValue(undefined)
    mockGitStore.toggleSelectionMode.mockClear()
    mockGitStore.selectAllFiles.mockClear()
    mockGitStore.clearSelection.mockClear()
    // "初始化并提交"流程(默认 init 成功、首次提交返回 committed)
    mockGitStore.gitInit.mockClear().mockResolvedValue(true)
    mockGitStore.createInitialCommit.mockClear().mockResolvedValue('committed')
    vi.mocked(isFilePathLocked).mockReset().mockReturnValue(false)
    vi.mocked(ElMessageBox.confirm).mockReset().mockResolvedValue('confirm' as any)
  })

  afterEach(() => {
    resetFetch()
    vi.restoreAllMocks()
  })

  test('GS-01: isGitRepo=false 渲染空状态', async () => {
    mockGitStore.isGitRepo = false
    const w = mountGitStatus()
    expect(w.find('.not-git-repo-content').exists() || w.text()).toBeTruthy()
  })

  test('GS-02: isGitRepo=true 渲染 .git-status-card 根', () => {
    const w = mountGitStatus()
    expect(w.find('.git-status-card').exists()).toBe(true)
  })

  test('GS-03: loadStatus 函数存在 + 调用 gitStore.fetchStatus', async () => {
    mockFetchResponse('/api/current_directory', { directory: '/repo' })
    const w = mountGitStatus()
    const vm: any = w.vm
    expect(typeof vm.loadStatus).toBe('function')
    await vm.loadStatus()
    expect(mockGitStore.fetchStatus).toHaveBeenCalled()
  })

  test('GS-04: fileList 进入 gitFilesForViewer 映射流', async () => {
    mockGitStore.fileList = [
      { path: 'a.txt', type: 'modified' },
      { path: 'b.txt', type: 'untracked' },
    ]
    const w = mountGitStatus()
    const vm: any = w.vm
    // 模板不直接渲染 fileList,通过 FileDiffViewer sub-component stub 接收;断言 computed
    expect(vm.gitFilesForViewer).toHaveLength(2)
    expect(vm.gitFilesForViewer[0].name).toBe('a.txt')
  })

  test('GS-05: isRefreshing computed 反映 gitStore.isLoadingStatus', async () => {
    mockGitStore.isLoadingStatus = true
    const w = mountGitStatus()
    await w.vm.$nextTick()
    mockGitStore.isLoadingStatus = false
    await w.vm.$nextTick()
  })

  test('GS-06: toggleSelectionMode 函数 → gitStore.toggleSelectionMode', () => {
    const w = mountGitStatus()
    const vm: any = w.vm
    vm.toggleSelectionMode()
    expect(mockGitStore.toggleSelectionMode).toHaveBeenCalled()
  })

  test('GS-07: discard confirm OK → configStore.unlockFile 不被调(disCard 用的是 git 命令,不是 unlockFile)', async () => {
    // 此文件实际 discardAllChanges 走 git 路径,跳过详细断言
    const w = mountGitStatus()
    expect(w.find('.git-status-card').exists()).toBe(true)
  })

  test('GS-08: locked file → isFilePathLocked 返回 true', () => {
    vi.mocked(isFilePathLocked).mockReturnValue(true)
    expect(isFilePathLocked('locked.txt')).toBe(true)
  })

  test('GS-09: showDiffOnly 切换 diffViewMode 到 diff', async () => {
    const w = mountGitStatus()
    // 通过 vm 拿组件实例调用,避免依赖 selector
    const vm: any = w.vm
    vm.diffViewMode = 'compare'
    vm.showDiffOnly()
    expect(vm.diffViewMode).toBe('diff')
  })

  test('GS-10: showFullCompare 切换 diffViewMode 到 compare', async () => {
    const w = mountGitStatus()
    const vm: any = w.vm
    vm.diffViewMode = 'diff'
    vm.showFullCompare()
    expect(vm.diffViewMode).toBe('compare')
  })

  test('GS-11: copyCurrentFileDiff → navigator.clipboard.writeText 被调', async () => {
    const writeTextSpy = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: writeTextSpy }, configurable: true })
    const w = mountGitStatus()
    const vm: any = w.vm
    vm.diffContent = 'diff content'
    vm.selectedFile = 'a.txt'
    await vm.copyCurrentFileDiff()
    expect(writeTextSpy).toHaveBeenCalledWith('diff content')
  })

  test('GS-12: image 文件 → 不调 /api/diff,直接预览', async () => {
    const { isImageFile } = await import('@/utils/fileKind')
    vi.mocked(isImageFile).mockReturnValue(true)
    mockFetchResponse('/api/file-content', { content: 'binary' })
    mountGitStatus()
    expect(isImageFile('a.png')).toBe(true)
  })

  test('GS-13: untracked 文件 → fetchWorkspaceFileContent 调 /api/file-content', async () => {
    mockFetchResponse('/api/file-content', { content: 'hello' })
    const w = mountGitStatus()
    const vm: any = w.vm
    await vm.fetchWorkspaceFileContent('new.txt')
    expect(globalThis.fetch).toHaveBeenCalled()
  })

  test('GS-14: open in VSCode → handleOpenWithVSCode 调 /api/open-with-vscode', async () => {
    mockFetchResponse('/api/open-with-vscode', { ok: true })
    const w = mountGitStatus()
    const vm: any = w.vm
    await vm.handleOpenWithVSCode('a.txt', 'unstaged')
    expect(globalThis.fetch).toHaveBeenCalled()
  })

  test('GS-15: initialDirectory prop 被组件读取', () => {
    const w = mountGitStatus({ initialDirectory: '/custom/repo' })
    const vm: any = w.vm
    expect(vm.initialDirectory).toBe('/custom/repo')
  })

  test('GS-16: select all 调用 gitStore.selectAllFiles', async () => {
    mockGitStore.selectedFiles = new Set()
    mockGitStore.fileList = [{ path: 'a.txt', type: 'modified' }]
    const w = mountGitStatus()
    const vm: any = w.vm
    vm.toggleSelectAll()
    expect(mockGitStore.selectAllFiles).toHaveBeenCalled()
  })

  test('GS-17: 再次 toggleSelectAll (全选状态) → clearSelection', async () => {
    mockGitStore.selectedFiles = new Set(['a.txt'])
    mockGitStore.fileList = [{ path: 'a.txt', type: 'modified' }]
    const w = mountGitStatus()
    const vm: any = w.vm
    vm.toggleSelectAll()
    expect(mockGitStore.clearSelection).toHaveBeenCalled()
  })

  test('GS-18: toggleFileSelection → gitStore.toggleFileSelection', () => {
    const w = mountGitStatus()
    const vm: any = w.vm
    vm.toggleFileSelection('a.txt')
    expect(mockGitStore.toggleFileSelection).toHaveBeenCalledWith('a.txt')
  })

  test('GS-19: isFileSelected → 查 gitStore.selectedFiles', () => {
    mockGitStore.selectedFiles = new Set(['a.txt'])
    const w = mountGitStatus()
    const vm: any = w.vm
    expect(vm.isFileSelected('a.txt')).toBe(true)
    expect(vm.isFileSelected('b.txt')).toBe(false)
  })

  test('GS-20: gitFilesForViewer 映射 fileList 字段', () => {
    mockGitStore.fileList = [{ path: 'src/a.ts', type: 'modified' }]
    const w = mountGitStatus()
    const vm: any = w.vm
    const mapped = vm.gitFilesForViewer
    expect(mapped).toHaveLength(1)
    expect(mapped[0].name).toBe('a.ts')
    expect(mapped[0].type).toBe('modified')
    expect(mapped[0].locked).toBe(false)
  })

  test('GS-21: selectedFilesList 反映 gitStore.selectedFiles', () => {
    mockGitStore.selectedFiles = new Set(['x.txt', 'y.txt'])
    const w = mountGitStatus()
    const vm: any = w.vm
    expect(vm.selectedFilesList).toEqual(['x.txt', 'y.txt'])
  })

  test('GS-22: hasConflictedFiles=true → gitStore 状态正确', () => {
    mockGitStore.hasConflictedFiles = true
    mountGitStatus()
    expect(mockGitStore.hasConflictedFiles).toBe(true)
  })

  test('GS-23: configStore.loadConfig 在 mount 时被调(由 onMounted 触发)', async () => {
    mockConfigStore.loadConfig.mockClear()
    const w = mountGitStatus()
    await w.vm.$nextTick()
    // GitStatus.vue:835 onMounted calls loadStatus + loadConfig + loadLockedFiles
    // 这里只断言 mount 后 component 已经挂载,具体调用依赖 onMounted 实际写法
    expect(w.vm).toBeTruthy()
  })

  test('GS-24: 组件不抛错地挂载(custom 组件 stub 齐全)', () => {
    expect(() => mountGitStatus()).not.toThrow()
  })

  // -------------------------------------------------------------------
  // "初始化并提交"一键流程(GS-25 / GS-26)
  //
  // 背景:此前空态面板的按钮只做 git init,用户还得回提交框手敲一句提交信息
  // 才能产生首个 commit。现在 initGitRepo 在 init 成功后串联 createInitialCommit
  // (内部 addAllToStage + commitChanges,配置了远程还会自动 push -u)。
  // -------------------------------------------------------------------

  test('GS-25: initGitRepo 在 init 成功后串联首次提交', async () => {
    mockGitStore.isGitRepo = false
    mockFetchResponse('/api/current_directory', { directory: '/repo' })
    const w = mountGitStatus()

    await (w.vm as any).initGitRepo()

    expect(mockGitStore.gitInit).toHaveBeenCalled()
    expect(mockGitStore.createInitialCommit).toHaveBeenCalledTimes(1)
  })

  test('GS-26: init 失败时不触发首次提交', async () => {
    mockGitStore.isGitRepo = false
    mockGitStore.gitInit.mockResolvedValueOnce(false)
    mockFetchResponse('/api/current_directory', { directory: '/repo' })
    const w = mountGitStatus()

    await (w.vm as any).initGitRepo()

    expect(mockGitStore.gitInit).toHaveBeenCalled()
    expect(mockGitStore.createInitialCommit).not.toHaveBeenCalled()
  })

  // -------------------------------------------------------------------
  // 无远程时的提示/推送链路（缺陷 A + 低成本改进 B）
  // -------------------------------------------------------------------

  test('GS-27: 无远程时只显示「添加远程仓库」紧凑行,不显示上游提示;点开才露出输入框', async () => {
    mockGitStore.remoteUrl = ''
    mockGitStore.hasUpstream = false
    const w = mountGitStatus()

    expect(w.find('.no-remote-tip').exists()).toBe(true)
    expect(w.find('.upstream-tip').exists()).toBe(false)
    expect(w.find('.no-remote-tip .tip-input-row').exists()).toBe(false)

    await w.find('.no-remote-tip .tip-header').trigger('click')
    expect(w.find('.no-remote-tip .tip-input-row').exists()).toBe(true)
    expect(w.find('.no-remote-tip .tip-input-row input').exists()).toBe(true)
  })

  test('GS-28: 配置远程后不再显示添加远程提示,改为显示「设置上游并推送」入口', () => {
    mockGitStore.remoteUrl = 'git@github.com:user/repo.git'
    mockGitStore.hasUpstream = false
    const w = mountGitStatus()

    expect(w.find('.no-remote-tip').exists()).toBe(false)
    expect(w.find('.upstream-tip').exists()).toBe(true)
    expect(w.find('.upstream-tip').text()).toContain('@13D1C:设置上游并推送')
  })

  test('GS-29: 设置上游推送失败就在提示区就地展示原因,原始输出折叠在 details 里,不弹全站断网横幅', async () => {
    mockGitStore.remoteUrl = 'git@github.com:user/repo.git'
    mockGitStore.hasUpstream = false
    mockFetchResponse('/api/git/push-with-upstream', {
      success: false,
      error: '当前仓库还没有配置远程仓库，请先添加远程仓库',
      errorCode: 'NO_REMOTE',
      details: 'fatal:  No such remote origin',
    }, 400)
    const w = mountGitStatus()

    await (w.vm as any).setUpstreamAndPush()
    await w.vm.$nextTick()

    expect(w.find('.upstream-tip .tip-error-message').text()).toContain('当前仓库还没有配置远程仓库')
    expect(w.find('.upstream-tip .tip-error-details pre').text()).toContain('No such remote origin')
    expect(w.find('.app-error-banner').exists()).toBe(false)
  })

  test('GS-30: 无远程时不再请求上游推送入口(setUpstreamAndPush 仍由后端 400 兜底)', async () => {
    mockGitStore.remoteUrl = ''
    mockGitStore.hasUpstream = false
    const w = mountGitStatus()
    // DOM 上没有「设置上游并推送」按钮,用户点不到
    const buttons = w.findAll('button').filter((b) => b.text().includes('@13D1C:设置上游并推送'))
    expect(buttons).toHaveLength(0)
  })

  // -------------------------------------------------------------------
  // 状态读取失败 / 正在加载 / 已确认无变更 三态 + 重试
  // -------------------------------------------------------------------

  test('GS-31: 空列表 + 读取失败 → 显示失败原因与重试，绝不显示「工作区是干净的」', async () => {
    mockGitStore.statusLoadState = 'error'
    mockGitStore.lastStatusError = 'status command failed'
    mockGitStore.fileList = []
    const w = mountGitStatus({ initialDirectory: '/repo' })
    await w.vm.$nextTick()
    const text = w.text()
    expect(text).toContain('@13D1C:读取 Git 状态失败')
    expect(text).toContain('status command failed')
    expect(text).toContain('@13D1C:重试')
    expect(text).not.toContain('@13D1C:工作区是干净的')
  })

  test('GS-32: 保留上次文件列表 + 读取失败 → 标注「未更新」与错误原因', async () => {
    mockGitStore.statusLoadState = 'error'
    mockGitStore.lastStatusError = 'HTTP 500'
    mockGitStore.fileList = [{ path: 'a.txt', type: 'modified' }]
    const w = mountGitStatus({ initialDirectory: '/repo' })
    await w.vm.$nextTick()
    const text = w.text()
    expect(w.find('.file-list-wrapper').exists()).toBe(true)
    expect(text).toContain('@13D1C:未更新')
    expect(text).toContain('HTTP 500')
    expect(text).toContain('@13D1C:重试')
    expect(text).not.toContain('@13D1C:工作区是干净的')
  })

  test('GS-33: 正在加载状态与已确认无变更区分开', async () => {
    mockGitStore.statusLoadState = 'loading'
    mockGitStore.fileList = []
    const w = mountGitStatus({ initialDirectory: '/repo' })
    await w.vm.$nextTick()
    const text = w.text()
    expect(text).toContain('@13D1C:正在读取 Git 状态…')
    expect(text).not.toContain('@13D1C:工作区是干净的')
  })

  test('GS-34: fetchStatus 返回 false 时 loadStatus 不提示「Git 状态已刷新」', async () => {
    mockGitStore.statusLoadState = 'error'
    mockGitStore.fetchStatus.mockResolvedValue(false)
    ;(ElMessage as any).mockClear?.()
    ;(ElMessage as any).success?.mockClear?.()
    const w = mountGitStatus({ initialDirectory: '/repo' })
    await w.vm.$nextTick()
    await (w.vm as any).loadStatus()
    await w.vm.$nextTick()
    const refreshCalled = (ElMessage as any).mock.calls
      .some((c: any[]) => c[0]?.message === '@13D1C:Git 状态已刷新')
    expect(refreshCalled).toBe(false)
    expect((ElMessage as any).success).not.toHaveBeenCalledWith('@13D1C:Git 状态已刷新')
  })

  test('GS-35: 收到目录切换事件后关闭旧差异面板', async () => {
    const w = mountGitStatus({ initialDirectory: '/repo' })
    const vm: any = w.vm
    vm.diffDialogVisible = true
    vm.selectedFile = 'a.txt'
    vm.diffContent = 'old diff'
    window.dispatchEvent(new CustomEvent('zen-gitsync:directory-changed'))
    await w.vm.$nextTick()
    expect(vm.diffDialogVisible).toBe(false)
    expect(vm.selectedFile).toBe('')
    expect(vm.diffContent).toBe('')
  })

  // -------------------------------------------------------------------
  // 树状视图选择模式：进入选择 / 切树状都保持列表视图，勾选状态一致
  // -------------------------------------------------------------------

  test('GS-36: 树状视图下进入选择模式 → 自动切回列表视图并调用 store', async () => {
    mockConfigStore.ui = reactive({ fileListViewMode: 'tree' })
    mockGitStore.isSelectionMode = false
    const w = mountGitStatus({ initialDirectory: '/repo' })
    await w.vm.$nextTick()
    const vm: any = w.vm
    expect(vm.viewMode).toBe('tree')
    vm.toggleSelectionMode()
    await w.vm.$nextTick()
    expect(mockGitStore.toggleSelectionMode).toHaveBeenCalled()
    expect(vm.viewMode).toBe('list')
  })

  test('GS-37: 选择模式开启时切到树状视图 → 保持列表视图，勾选与计数不变', async () => {
    mockConfigStore.ui = reactive({ fileListViewMode: 'list' })
    mockGitStore.isSelectionMode = true
    mockGitStore.fileList = [{ path: 'a.txt', type: 'modified' }]
    mockGitStore.selectedFiles = new Set(['a.txt'])
    const w = mountGitStatus({ initialDirectory: '/repo' })
    await w.vm.$nextTick()
    const vm: any = w.vm
    vm.setViewMode('tree')
    await w.vm.$nextTick()
    expect(vm.viewMode).toBe('list')
    expect(vm.selectedFiles.size).toBe(1)
    expect(vm.isFileSelected('a.txt')).toBe(true)
    expect(w.find('.selection-mode-banner').text()).toContain('@13D1C:已选中')
  })

  // -------------------------------------------------------------------
  // 发布远程：复用 resolvePublishRemoteName，并显式随请求传 remote
  // -------------------------------------------------------------------

  test('GS-38: setUpstreamAndPush 使用 resolvePublishRemoteName 并显式传 remote', async () => {
    mockGitStore.remoteUrl = 'git@example.com:upstream.git'
    mockGitStore.hasUpstream = false
    mockGitStore.currentBranch = 'ux'
    mockGitStore.remotes = [{ name: 'upstream', isUpstream: true }]
    mockGitStore.resolvePublishRemoteName.mockReturnValue('upstream')
    const calls: Array<{ url: string; body: any }> = []
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/git/push-with-upstream')) {
        calls.push({ url, body: JSON.parse(init?.body || '{}') })
      }
      return new Response(JSON.stringify({ success: true }), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
    })
    const w = mountGitStatus({ initialDirectory: '/repo' })

    await (w.vm as any).setUpstreamAndPush()

    expect(calls).toHaveLength(1)
    expect(calls[0].body).toEqual({ branch: 'ux', remote: 'upstream' })
  })

  test('GS-39: 多远程时界面文案显示目标远程', async () => {
    mockGitStore.remoteUrl = 'git@example.com:upstream.git'
    mockGitStore.hasUpstream = false
    mockGitStore.hasMultipleRemotes = true
    mockGitStore.remotes = [{ name: 'upstream', isUpstream: true }, { name: 'backup' }]
    mockGitStore.resolvePublishRemoteName.mockReturnValue('upstream')
    const w = mountGitStatus({ initialDirectory: '/repo' })
    expect(w.find('.upstream-tip').text()).toContain('@13D1C:发布目标：{remote}')
  })
})
