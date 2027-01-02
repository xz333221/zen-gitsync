// DirectorySelector.vue 切目录时的状态清理回归测试：
// - 切换成功：退出选择模式并清空勾选、重置状态读取态、通知 GitStatus 关闭旧差异面板；
// - 切换失败：保留原有选择与列表状态。
import { describe, test, expect, vi, afterEach } from 'vitest'
import { flushPromises } from '@vue/test-utils'
import { mountWithSetup } from '@/test-utils/mount'
import DirectorySelector from './DirectorySelector.vue'

const { mockGitStore } = vi.hoisted(() => ({
  mockGitStore: {
    isGitRepo: true,
    log: [] as any[],
    fileList: [] as any[],
    status: { staged: [] as string[], unstaged: [] as string[], untracked: [] as string[] },
    currentPage: 1,
    totalCommits: 0,
    exitSelectionMode: vi.fn(),
    resetStatusLoadState: vi.fn(),
    getCurrentBranch: vi.fn().mockResolvedValue(undefined),
    getAllBranches: vi.fn().mockResolvedValue(undefined),
    getUserInfo: vi.fn().mockResolvedValue(undefined),
    fetchRemotes: vi.fn().mockResolvedValue(undefined),
    getBranchStatus: vi.fn().mockResolvedValue(undefined),
    refreshLog: vi.fn().mockResolvedValue(undefined),
    fetchStatus: vi.fn().mockResolvedValue(undefined),
    $reset: vi.fn(),
  },
}))

vi.mock('@/stores/gitStore', () => ({ useGitStore: () => mockGitStore }))
vi.mock('local-file-picker/client', () => ({ FilePickerModal: { template: '<div />' } }))

let wrapper: ReturnType<typeof mountWithSetup> | null = null

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
  vi.unstubAllGlobals()
  vi.clearAllMocks()
})

function mountSelector() {
  wrapper = mountWithSetup(DirectorySelector, {
    props: { variant: 'header' },
    shallow: true,
    global: {
      stubs: {
        Warning: true,
        IconButton: {
          props: ['disabled', 'customClass', 'ariaLabel', 'iconClass'],
          emits: ['click'],
          template: '<button :disabled="disabled" @click="$emit(\'click\')"><slot /></button>',
        },
      },
    },
  })
  return wrapper
}

const json = (body: unknown) => new Response(JSON.stringify(body), {
  status: 200,
  headers: { 'Content-Type': 'application/json' },
})

describe('DirectorySelector 切目录清理状态', () => {
  test('切换成功：退出选择模式、重置状态读取态、关闭旧差异面板并清空旧列表', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url
      urls.push(url)
      if (url.includes('/api/change_directory')) {
        return json({ success: true, directory: '/second', isGitRepo: true, iconUrl: '' })
      }
      return json({ success: true })
    }))
    mockGitStore.isGitRepo = true
    mockGitStore.fileList = [{ path: 'a.txt', type: 'modified' }]
    mockGitStore.log = [{ hash: 'abc' }]
    const events: string[] = []
    const onChanged = () => events.push('changed')
    window.addEventListener('zen-gitsync:directory-changed', onChanged)

    const w = mountSelector()
    await flushPromises()
    const vm: any = w.vm
    vm.newDirectoryPath = '/second'
    await vm.changeDirectory()
    await flushPromises()
    window.removeEventListener('zen-gitsync:directory-changed', onChanged)

    expect(mockGitStore.exitSelectionMode).toHaveBeenCalledTimes(1)
    expect(mockGitStore.resetStatusLoadState).toHaveBeenCalledTimes(1)
    expect(mockGitStore.fileList).toEqual([])
    expect(events).toEqual(['changed'])
    // 远程信息只走 fetchRemotes（同一数据源），不再单独请求只读 origin 的 /api/remote-url
    expect(urls.some(u => u.includes('/api/remote-url'))).toBe(false)
    expect(mockGitStore.fetchRemotes).toHaveBeenCalled()
  })

  test('切换失败：保留原有选择模式与文件列表，不发清理事件', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url
      if (url.includes('/api/change_directory')) {
        return json({ success: false, error: 'path not found' })
      }
      return json({ success: true })
    }))
    mockGitStore.isGitRepo = true
    mockGitStore.fileList = [{ path: 'a.txt', type: 'modified' }]
    const events: string[] = []
    const onChanged = () => events.push('changed')
    window.addEventListener('zen-gitsync:directory-changed', onChanged)

    const w = mountSelector()
    await flushPromises()
    const vm: any = w.vm
    vm.newDirectoryPath = '/missing'
    await vm.changeDirectory()
    await flushPromises()
    window.removeEventListener('zen-gitsync:directory-changed', onChanged)

    expect(mockGitStore.exitSelectionMode).not.toHaveBeenCalled()
    expect(mockGitStore.resetStatusLoadState).not.toHaveBeenCalled()
    expect(mockGitStore.fileList).toEqual([{ path: 'a.txt', type: 'modified' }])
    expect(events).toEqual([])
  })
})
