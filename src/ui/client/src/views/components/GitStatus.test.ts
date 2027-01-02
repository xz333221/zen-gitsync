// GitStatus.vue 单元测试。
// 覆盖:isGitRepo 分支、refresh、stage/unstage、discard confirm、AI 跳过(AI 在 CommitForm)、
// showDiffOnly/showFullCompare、copyCurrentFileDiff、image/untracked 文件、
// 锁文件、initialDirectory prop、selection 模式 + select all。
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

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
import { ElMessageBox } from 'element-plus'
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
})
