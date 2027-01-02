// CommitForm.vue 单元测试。
// 覆盖:AI generate(成功 + 5 个错误码)、handleEnterKey 早退分支、模板填字段、watcher pendingMergeMessage。
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'

// 全屏遮罩的调用要能在测试里断言 —— mock 工厂在 import 期就执行，
// 直接引用普通 const 会撞 TDZ，所以走 vi.hoisted
const { mockGlobalLoading } = vi.hoisted(() => ({
  mockGlobalLoading: {
    loadingState: { value: false },
    setLoadingText: vi.fn(),
    show: vi.fn(),
    hide: vi.fn(),
  },
}))

vi.mock('@stores/gitStore', () => ({ useGitStore: () => mockGitStore }))
vi.mock('@stores/configStore', () => ({ useConfigStore: () => mockConfigStore }))
vi.mock('@stores/localeStore', () => ({ useLocaleStore: () => mockLocaleStore }))
vi.mock('@/composables/useGlobalLoading', () => ({
  useGlobalLoading: () => mockGlobalLoading,
}))
vi.mock('@/composables/useSuccessModal', () => ({
  useSuccessModal: () => ({ successState: { value: false }, show: vi.fn() }),
}))
vi.mock('@/utils/fileLock', () => ({ isFilePathLocked: vi.fn().mockReturnValue(false) }))

import CommitForm from './CommitForm.vue'
import { mockGitStore, mockConfigStore, mockLocaleStore } from '@/test-utils/mockStores'
import { mountWithSetup } from '@/test-utils/mount'
import { mockFetchResponse, resetFetch } from '@/test-utils/mockFetch'
import { ElMessage } from 'element-plus'

let _lastWrapper: any = null
const GitActionButtonsStub = {
  name: 'GitActionButtons',
  emits: ['beforePush', 'pushStart', 'afterPush', 'afterCommit', 'clearFields', 'aiQuickPush'],
  template: '<div><slot /></div>',
}
function mountCommitForm() {
  if (_lastWrapper) { try { _lastWrapper.unmount() } catch {} }
  _lastWrapper = mountWithSetup(CommitForm, {
    global: { stubs: {
      TemplateManager: true,
      GitCommandPreview: true,
      GitActionButtons: GitActionButtonsStub,
      GlobalLoading: true,
      SuccessModal: true,
      IconButton: true,
    } },
  })
  return _lastWrapper
}

// ========== 真实联动链（GitActionButtons → QuickActionsDropdown → QuickPushButton） ==========
// 回车快捷键必须走真实按钮引擎的 canTriggerQuickPush，不能用基坑 stub 测。
const tooltipStub = {
  props: ['content'],
  template: '<div class="tt" :data-content="content"><slot /></div>',
}
const progressStub = {
  template: '<div class="progress-stub" />',
  methods: { reset() {}, setPulling() {}, handleProgress() {} },
}
const dropdownStub: any = {
  emits: ['command'],
  provide() {
    return { __ddEmit: (cmd: unknown) => this.$emit('command', cmd) }
  },
  template: '<div class="dd-stub"><slot /><div class="dd-menu-stub"><slot name="dropdown" /></div></div>',
}
const dropdownMenuStub = { template: '<div class="ddm-stub"><slot /></div>' }
const dropdownItemStub: any = {
  props: { disabled: Boolean, command: [String, Number, Object] },
  inject: ['__ddEmit'],
  emits: ['click'],
  methods: {
    onClick(this: any) {
      if (this.disabled) return
      this.$emit('click')
      this.__ddEmit(this.command)
    },
  },
  template: '<div class="ddi-stub" :data-disabled="disabled" @click="onClick"><slot /></div>',
}

async function mountCommitFormReal() {
  if (_lastWrapper) { try { _lastWrapper.unmount() } catch {} }
  _lastWrapper = mountWithSetup(CommitForm, {
    global: { stubs: {
      TemplateManager: true,
      GitCommandPreview: true,
      GlobalLoading: true,
      SuccessModal: true,
      IconButton: true,
      ElTooltip: tooltipStub,
      PushProgressModal: progressStub,
      ElDropdown: dropdownStub,
      ElDropdownMenu: dropdownMenuStub,
      ElDropdownItem: dropdownItemStub,
      QuickCommitButton: true,
      StageButton: true,
      CommitButton: true,
      PushButton: true,
      AiQuickPushButton: true,
    } },
  })
  // 等引擎 ref 绑定后的父级重渲染（canTriggerQuickPush 才不是初始兜底值）
  await nextTick()
  await nextTick()
  return _lastWrapper
}

function pressEnter(
  target: Element,
  opts: {
    shiftKey?: boolean; ctrlKey?: boolean; metaKey?: boolean; altKey?: boolean;
    isComposing?: boolean; keyCode?: number; repeat?: boolean; key?: string
  } = {}
) {
  const { isComposing, keyCode, key = 'Enter', ...rest } = opts
  const ev = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...rest })
  if (keyCode !== undefined) Object.defineProperty(ev, 'keyCode', { value: keyCode })
  if (isComposing !== undefined) Object.defineProperty(ev, 'isComposing', { value: isComposing })
  target.dispatchEvent(ev)
  return ev
}

async function mountEnterForm(setup?: () => void) {
  mockConfigStore.isStandardCommit = false
  mockConfigStore.autoQuickPushOnEnter = true
  setup?.()
  const w = await mountCommitFormReal()
  const vm: any = w.vm
  vm.commitMessage = 'feat: x'
  // 等 props.hasUserCommitMessage 传到 QuickPushButton
  await nextTick()
  return w
}

function commitInput(w: any) {
  return w.find('textarea').exists() ? w.find('textarea') : w.find('input')
}

describe('CommitForm.vue', () => {
  beforeEach(() => {
    mockGitStore.isGitRepo = true
    mockGitStore.fileList = []
    mockGitStore.selectedFiles = new Set()
    mockGitStore.isSelectionMode = false
    mockGitStore.hasConflictedFiles = false
    mockGitStore.isCommiting = false
    mockGitStore.isPushing = false
    mockGitStore.isAddingFiles = false
    mockGitStore.hasUpstream = true
    mockGitStore.branchAhead = 0
    mockGitStore.selectedUnstagedPaths = []
    mockGitStore.pendingMergeMessage = ''
    mockGitStore.addAndCommit = vi.fn().mockResolvedValue(true)
    mockGitStore.addCommitAndPush = vi.fn().mockResolvedValue(true)
    mockGitStore.stageSelectedAndCommit = vi.fn().mockResolvedValue(true)
    mockGitStore.stageSelectedAndCommitAndPush = vi.fn().mockResolvedValue(true)
    mockGitStore.pushToRemoteWithProgress = vi.fn().mockResolvedValue(true)
    mockGitStore.gitPull = vi.fn().mockResolvedValue({ success: true })
    mockGitStore.fetchStatus = vi.fn().mockResolvedValue(undefined)
    mockGitStore.getBranchStatus = vi.fn().mockResolvedValue(undefined)
    mockConfigStore.lockedFiles = []
    mockConfigStore.currentDirectory = ''
    mockGitStore.currentBranch = 'main'
    mockConfigStore.pullBeforePush = false
    mockConfigStore.isStandardCommit = true
    mockConfigStore.skipHooks = false
    mockConfigStore.descriptionTemplates = []
    mockConfigStore.scopeTemplates = []
    mockConfigStore.defaultCommitMessage = ''
    mockConfigStore.autoSetDefaultMessage = false
    mockConfigStore.autoQuickPushOnEnter = false
    vi.mocked(ElMessage).mockClear()
    vi.mocked(ElMessage.success).mockClear()
    vi.mocked(ElMessage.error).mockClear()
    mockGlobalLoading.show.mockClear()
    mockGlobalLoading.hide.mockClear()
  })

  afterEach(() => {
    resetFetch()
    // 不要 vi.restoreAllMocks() —— 会清掉 setup.ts 的 matchMedia mock,导致后续测试 @vueuse useMediaQuery 失败
  })

  // ========== AI 生成 ==========

  test('CF-01: AI generate 成功 → 填 commitType/Scope/Description', async () => {
    mockFetchResponse('/api/config/generate-commit-message', {
      success: true, type: 'fix', scope: 'ui', description: '修复按钮',
    })
    const w = mountCommitForm()
    const vm: any = w.vm
    await vm.handleAiGenerateCommit()
    expect(vm.commitType).toBe('fix')
    expect(vm.commitScope).toBe('ui')
    expect(vm.commitDescription).toBe('修复按钮')
    expect(ElMessage.success).toHaveBeenCalled()
  })

  test('CF-02: AI TIMEOUT → ElMessage.error 调 i18n key', async () => {
    mockFetchResponse('/api/config/generate-commit-message', { success: false, code: 'TIMEOUT' })
    const w = mountCommitForm()
    await w.vm.handleAiGenerateCommit()
    expect(ElMessage.error).toHaveBeenCalled()
    const arg = vi.mocked(ElMessage.error).mock.calls[0][0]
    expect(arg).toMatch(/超时|TIMEOUT/i)
  })

  test('CF-03: AI NO_MODEL → 提示配置模型', async () => {
    mockFetchResponse('/api/config/generate-commit-message', { success: false, code: 'NO_MODEL' })
    const w = mountCommitForm()
    await w.vm.handleAiGenerateCommit()
    expect(ElMessage.error).toHaveBeenCalled()
    const arg = vi.mocked(ElMessage.error).mock.calls[0][0]
    expect(arg).toMatch(/模型|model/i)
  })

  test('CF-04: AI PARSE_FAILED → 提示格式无法解析', async () => {
    mockFetchResponse('/api/config/generate-commit-message', { success: false, code: 'PARSE_FAILED' })
    const w = mountCommitForm()
    await w.vm.handleAiGenerateCommit()
    expect(ElMessage.error).toHaveBeenCalled()
  })

  test('CF-05: AI GENERATE_FAILED → 通用失败提示', async () => {
    mockFetchResponse('/api/config/generate-commit-message', { success: false, code: 'GENERATE_FAILED' })
    const w = mountCommitForm()
    await w.vm.handleAiGenerateCommit()
    expect(ElMessage.error).toHaveBeenCalled()
  })

  test('CF-06: AI HTTP_ERR → 兜底失败提示', async () => {
    mockFetchResponse('/api/config/generate-commit-message', { success: false, code: 'HTTP_ERR' })
    const w = mountCommitForm()
    await w.vm.handleAiGenerateCommit()
    expect(ElMessage.error).toHaveBeenCalled()
  })

  test('CF-07: AI 选中模式 → payload.selectedPaths 含选中文件', async () => {
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set(['a.txt', 'b.txt'])
    mockFetchResponse('/api/config/generate-commit-message', { success: true, type: 'feat', description: 'd' })
    const w = mountCommitForm()
    await w.vm.handleAiGenerateCommit()
    expect(globalThis.fetch).toHaveBeenCalled()
    const call = vi.mocked(globalThis.fetch).mock.calls[0]
    const body = JSON.parse((call[1] as any).body)
    expect(body.selectedPaths).toEqual(['a.txt', 'b.txt'])
  })

  test('CF-08: AI 非标准提交模式 → 拼成 commitMessage', async () => {
    mockConfigStore.isStandardCommit = false
    mockFetchResponse('/api/config/generate-commit-message', { success: true, type: 'fix', scope: 'core', description: '修复 bug' })
    const w = mountCommitForm()
    const vm: any = w.vm
    await vm.handleAiGenerateCommit()
    expect(vm.commitMessage).toContain('fix(core)')
    expect(vm.commitMessage).toContain('修复 bug')
  })

  // ========== 模板 ==========

  test('CF-09: useScopeTemplate 填 scope', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.useScopeTemplate('api')
    expect(vm.commitScope).toBe('api')
  })

  test('CF-10: useTemplate 填 description', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.useTemplate('新增功能')
    expect(vm.commitDescription).toBe('新增功能')
  })

  test('CF-11: useMessageTemplate 走 handleMessageSelect', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.handleMessageSelect({ value: 'feat: x' })
    expect(vm.commitMessage).toBe('feat: x')
  })

  // ========== handleEnterKey：与点击共用执行前检查 ==========

  test('CF-12: 选择模式已选 0 个 → Enter 不触发任何提交/推送（禁止回退全量）', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set()
    mockGitStore.selectedUnstagedPaths = []
    const w = await mountEnterForm()
    expect(w.find('.one-push-button').attributes('disabled')).toBeDefined()
    const input = commitInput(w)
    expect(input.exists()).toBe(true)
    pressEnter(input.element)
    await flushPromises()
    expect(mockGitStore.stageSelectedAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.addCommitAndPush).not.toHaveBeenCalled()
    expect(mockGitStore.stageSelectedAndCommitAndPush).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).not.toHaveBeenCalled()
  })

  test('CF-13: 选择模式所选文件全被锁定 → Enter 同样停在按钮层，不回退全量', async () => {
    mockGitStore.fileList = [{ path: 'locked.ts', type: 'modified' }]
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set(['locked.ts'])
    mockGitStore.selectedUnstagedPaths = []
    const w = await mountEnterForm()
    expect(w.find('.one-push-button').attributes('disabled')).toBeDefined()
    pressEnter(commitInput(w).element)
    await flushPromises()
    expect(mockGitStore.stageSelectedAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.addCommitAndPush).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).not.toHaveBeenCalled()
  })

  test('CF-14: 选择模式有可暂存勾选 → Enter 只走暂存所选并提交，不碰全量提交', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set(['a.ts'])
    mockGitStore.selectedUnstagedPaths = ['a.ts']
    const w = await mountEnterForm()
    expect(w.find('.one-push-button').attributes('disabled')).toBeUndefined()
    pressEnter(commitInput(w).element)
    await flushPromises()
    expect(mockGitStore.stageSelectedAndCommit).toHaveBeenCalledTimes(1)
    expect(mockGitStore.stageSelectedAndCommit).toHaveBeenCalledWith('feat: x', false)
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.addCommitAndPush).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).toHaveBeenCalledTimes(1)
  })

  test.each([
    ['isComposing=true', { isComposing: true }],
    ['keyCode=229', { keyCode: 229 }],
  ])('CF-31: 输入法组字中（%s）按 Enter → 不触发', async (_label, opts) => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm()
    pressEnter(commitInput(w).element, opts)
    await flushPromises()
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).not.toHaveBeenCalled()
  })

  test('CF-32: 普通模式按 Enter → 触发一次全量暂存提交 + 推送', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm()
    const ev = pressEnter(commitInput(w).element)
    await flushPromises()
    expect(ev.defaultPrevented).toBe(true)
    expect(mockGitStore.addAndCommit).toHaveBeenCalledTimes(1)
    expect(mockGitStore.addAndCommit).toHaveBeenCalledWith('feat: x', false)
    expect(mockGitStore.stageSelectedAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.addCommitAndPush).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).toHaveBeenCalledTimes(1)
  })

  test('CF-33: Shift+Enter → 不触发（保留换行）', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm()
    pressEnter(commitInput(w).element, { shiftKey: true })
    await flushPromises()
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).not.toHaveBeenCalled()
  })

  test('CF-34: 长按重复（repeat）→ 不重复触发', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm()
    pressEnter(commitInput(w).element, { repeat: true })
    await flushPromises()
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).not.toHaveBeenCalled()
  })

  test.each([
    ['isAddingFiles', 'isAddingFiles'],
    ['isCommiting', 'isCommiting'],
    ['isPushing', 'isPushing'],
  ])('CF-35: 操作进行中（%s）按 Enter → 不触发', async (_label, flag) => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm(() => { mockGitStore[flag] = true })
    pressEnter(commitInput(w).element)
    await flushPromises()
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.pushToRemoteWithProgress).not.toHaveBeenCalled()
  })

  test('CF-36: Ctrl+Enter 作为额外显式快捷键 → 触发一次', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm()
    const ev = pressEnter(commitInput(w).element, { ctrlKey: true })
    await flushPromises()
    expect(ev.defaultPrevented).toBe(true)
    expect(mockGitStore.addAndCommit).toHaveBeenCalledTimes(1)
    expect(mockGitStore.addAndCommit).toHaveBeenCalledWith('feat: x', false)
    expect(mockGitStore.pushToRemoteWithProgress).toHaveBeenCalledTimes(1)
  })

  test('CF-37: Enter 与点击走同一套前置检查（普通模式结果一致）', async () => {
    mockGitStore.fileList = [{ path: 'a.ts', type: 'modified' }]
    const w = await mountEnterForm()
    // 点击真实按钮引擎
    await w.find('.one-push-button').trigger('click')
    await flushPromises()
    expect(mockGitStore.addAndCommit).toHaveBeenCalledTimes(1)
    expect(mockGitStore.pushToRemoteWithProgress).toHaveBeenCalledTimes(1)
    // 推送成功后表单字段被清空，重新填入再按 Enter（次数累加）
    ;(w.vm as any).commitMessage = 'feat: x'
    await nextTick()
    pressEnter(commitInput(w).element)
    await flushPromises()
    expect(mockGitStore.addAndCommit).toHaveBeenCalledTimes(2)
    expect(mockGitStore.pushToRemoteWithProgress).toHaveBeenCalledTimes(2)
  })

  // ========== watcher ==========

  test('CF-15: pendingMergeMessage watcher 填 commitDescription', async () => {
    mockGitStore.pendingMergeMessage = 'merge fix'
    const w = mountCommitForm()
    await w.vm.$nextTick()
    await new Promise(r => setTimeout(r, 50))
    // watcher 应把 pendingMergeMessage 同步到 commitMessage 或 commitDescription
    const vm: any = w.vm
    expect(vm.commitMessage === 'merge fix' || vm.commitDescription === 'merge fix').toBe(true)
  })

  // ========== 模板管理 sentinel ==========

  test('CF-16: openDescriptionSettings → descriptionDialogVisible=true', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.openDescriptionSettings()
    expect(vm.descriptionDialogVisible).toBe(true)
  })

  test('CF-17: openScopeSettings → scopeDialogVisible=true', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.openScopeSettings()
    expect(vm.scopeDialogVisible).toBe(true)
  })

  // ========== loading state hooks ==========

  // 2026-12-24 用户："暂存和提交操作的时候不想要全屏的 loading ... 左边有按钮，
  // loading 放按钮上也可以吧？" —— 暂存/提交阶段的反馈交给左侧按钮自己的
  // :loading（StageButton / CommitButton），CommitForm 不再挂全屏遮罩。
  test('CF-18: 暂存/提交进行中不盖全屏遮罩（loading 只在左侧按钮上）', async () => {
    const w = mountCommitForm()
    const buttons = w.findComponent({ name: 'GitActionButtons' })
    expect(buttons.exists()).toBe(true)
    // 即便旧链路再发 beforePush / pushStart，也不该触发全屏 loading
    buttons.vm.$emit('beforePush')
    buttons.vm.$emit('pushStart')
    mockGitStore.isAddingFiles = true
    await w.vm.$nextTick()
    expect(mockGlobalLoading.show).not.toHaveBeenCalled()
    expect(mockGlobalLoading.hide).not.toHaveBeenCalled()
    mockGitStore.isAddingFiles = false
    mockGitStore.isCommiting = true
    await w.vm.$nextTick()
    expect(mockGlobalLoading.show).not.toHaveBeenCalled()
    expect(mockGlobalLoading.hide).not.toHaveBeenCalled()
    expect(w.findComponent({ name: 'GlobalLoading' }).exists()).toBe(false)
  })

  test('CF-19: handleQuickPushAfter 不再操作全屏 loading', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.handleQuickPushAfter(false)
    vm.handleQuickPushAfter(true)
    expect(mockGlobalLoading.hide).not.toHaveBeenCalled()
    expect(mockGlobalLoading.show).not.toHaveBeenCalled()
    expect(vm.isUpdatingStatus).toBe(true)
  })

  test('CF-20: clearCommitFields 清空 message/description/body/footer,重置 type=feat', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.commitMessage = 'old'
    vm.commitDescription = 'old-desc'
    vm.commitBody = 'old-body'
    vm.commitFooter = 'old-footer'
    vm.commitType = 'fix'
    vm.clearCommitFields()
    expect(vm.commitMessage).toBe('')
    expect(vm.commitDescription).toBe('')
    expect(vm.commitBody).toBe('')
    expect(vm.commitFooter).toBe('')
    expect(vm.commitType).toBe('feat')
  })

  test('CF-21: isStandardCommit computed 双向绑定到 configStore', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.isStandardCommit = false
    expect(mockConfigStore.isStandardCommit).toBe(false)
    vm.isStandardCommit = true
    expect(mockConfigStore.isStandardCommit).toBe(true)
  })

  test('CF-22: skipHooks computed 双向绑定到 configStore', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.skipHooks = true
    expect(mockConfigStore.skipHooks).toBe(true)
  })

  test('CF-23: handleDescriptionSelect 普通项 → useDescriptionTemplate', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.handleDescriptionSelect({ value: 'fix bug' })
    expect(vm.commitDescription).toBe('fix bug')
  })

  test('CF-24: handleDescriptionSelect sentinel → openDescriptionSettings', () => {
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.handleDescriptionSelect({ value: '', isSettings: true })
    expect(vm.descriptionDialogVisible).toBe(true)
  })

  // ========== AI 提交并推送 ==========

  test('CF-25: handleAiQuickPush 有变更 → 先请求 AI 并填字段', async () => {
    mockGitStore.fileList = [{ path: 'a.ts' }]
    mockFetchResponse('/api/config/generate-commit-message', {
      success: true, type: 'fix', scope: 'ui', description: '修复按钮',
    })
    const w = mountCommitForm()
    const vm: any = w.vm
    await vm.handleAiQuickPush()
    expect(globalThis.fetch).toHaveBeenCalled()
    expect(vm.commitType).toBe('fix')
    expect(vm.commitDescription).toBe('修复按钮')
    expect(vm.aiQuickPushing).toBe(false)
  })

  test('CF-26: handleAiQuickPush AI 失败 → 不抛错、提示错误、不填字段', async () => {
    mockGitStore.fileList = [{ path: 'a.ts' }]
    mockFetchResponse('/api/config/generate-commit-message', { success: false, code: 'NO_MODEL' })
    const w = mountCommitForm()
    const vm: any = w.vm
    vm.commitDescription = '原样保留'
    await vm.handleAiQuickPush()
    expect(ElMessage.error).toHaveBeenCalled()
    expect(vm.commitDescription).toBe('原样保留')
    expect(vm.aiQuickPushing).toBe(false)
  })

  test('CF-27: handleAiQuickPush 无本地变更(纯推送) → 不请求 AI', async () => {
    mockGitStore.fileList = []
    const fetchSpy = vi.spyOn(globalThis, 'fetch')
    const w = mountCommitForm()
    const vm: any = w.vm
    await vm.handleAiQuickPush()
    expect(fetchSpy).not.toHaveBeenCalled()
  })

  // 2026-10-10 用户："这个不要搞成全屏的，就在按钮上 loading 就行" ——
  // 「AI 生成提交信息」这一阶段原先 `showLoading({ text: 'AI 正在生成提交信息…' })`
  // 盖一层全屏 GlobalLoading 等网络请求，已撤掉；反馈改由 AiQuickPushButton 的
  // :generating（= aiQuickPushing）承担。这条断言当回归闸：谁把全屏遮罩加回来就红。
  test('CF-29: handleAiQuickPush 生成阶段不盖全屏遮罩，只让按钮转圈', async () => {
    mockGitStore.fileList = [{ path: 'a.ts' }]
    let release: (r: Response) => void = () => {}
    const pending = new Promise<Response>((r) => { release = r })
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => pending as any)

    const w = mountCommitForm()
    const vm: any = w.vm
    const running = vm.handleAiQuickPush()
    await Promise.resolve()

    // 按钮 loading 的唯一来源就是它；同时界面上不该出现全屏遮罩
    expect(vm.aiQuickPushing).toBe(true)
    expect(mockGlobalLoading.show).not.toHaveBeenCalled()

    release(new Response(JSON.stringify({ success: true, type: 'fix', description: '修复按钮' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    await running
    expect(vm.aiQuickPushing).toBe(false)
    expect(vm.commitDescription).toBe('修复按钮')
    expect(mockGlobalLoading.show).not.toHaveBeenCalled()
    expect(mockGlobalLoading.hide).not.toHaveBeenCalled()
  })

  // 暂存/提交阶段（AI 提交并推送 / 一键推送的后半段）同样不盖全屏遮罩：
  // 左侧「暂存 / 提交」按钮本来就绑了 isAddingFiles / isCommiting 的 loading。
  test('CF-30: AI 提交并推送的暂存/提交阶段不盖全屏遮罩', async () => {
    mockGitStore.fileList = [{ path: 'a.ts' }]
    mockFetchResponse('/api/config/generate-commit-message', {
      success: true, type: 'fix', scope: 'ui', description: '修复按钮',
    })
    const w = mountCommitForm()
    const vm: any = w.vm
    await vm.handleAiQuickPush()
    mockGitStore.isAddingFiles = true
    await w.vm.$nextTick()
    mockGitStore.isAddingFiles = false
    mockGitStore.isCommiting = true
    await w.vm.$nextTick()
    expect(mockGlobalLoading.show).not.toHaveBeenCalled()
    expect(mockGlobalLoading.hide).not.toHaveBeenCalled()
  })

  test('CF-28: handleAiQuickPush 非标准模式 → 生成整条 commitMessage', async () => {
    mockGitStore.fileList = [{ path: 'a.ts' }]
    mockConfigStore.isStandardCommit = false
    mockFetchResponse('/api/config/generate-commit-message', {
      success: true, type: 'fix', scope: 'core', description: '修复 bug',
    })
    const w = mountCommitForm()
    const vm: any = w.vm
    await vm.handleAiQuickPush()
    expect(vm.commitMessage).toContain('fix(core)')
    expect(vm.commitMessage).toContain('修复 bug')
  })

  // ========== AI 提交并推送：生成期间上下文变化不自动提交 ==========

  test('CF-38: 生成期间退出选择模式 → 不自动提交，生成内容保留并提示重新生成', async () => {
    mockGitStore.fileList = [
      { path: 'a.txt', type: 'modified' },
      { path: 'b.txt', type: 'modified' },
    ]
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set(['a.txt'])
    mockGitStore.selectedUnstagedPaths = ['a.txt']
    let release: (r: Response) => void = () => {}
    const pending = new Promise<Response>((r) => { release = r })
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => pending as any)

    const w = await mountCommitFormReal()
    const vm: any = w.vm
    const running = vm.handleAiQuickPush()
    await Promise.resolve()
    // 生成请求里的范围确实是所选文件
    const call = vi.mocked(globalThis.fetch).mock.calls[0]
    expect(JSON.parse((call[1] as any).body).selectedPaths).toEqual(['a.txt'])

    // 响应返回前退出选择模式
    mockGitStore.isSelectionMode = false
    mockGitStore.selectedFiles = new Set()
    mockGitStore.selectedUnstagedPaths = []
    release(new Response(JSON.stringify({ success: true, type: 'fix', description: '修复按钮' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    await running
    await nextTick()

    expect(vm.aiStaleContext).toBe(true)
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.stageSelectedAndCommit).not.toHaveBeenCalled()
    expect(vm.commitDescription).toBe('修复按钮')
    expect(w.text()).toContain('@13D1C:上下文已变化，未自动提交')
    expect(w.text()).toContain('@13D1C:按当前选择重新生成')
  })

  test.each([
    ['改选文件', () => { mockGitStore.selectedFiles = new Set(['b.txt']); mockGitStore.selectedUnstagedPaths = ['b.txt'] }],
    ['清空所选', () => { mockGitStore.selectedFiles = new Set(); mockGitStore.selectedUnstagedPaths = [] }],
    ['退出选择模式', () => { mockGitStore.isSelectionMode = false; mockGitStore.selectedFiles = new Set() }],
    ['切项目目录', () => { mockConfigStore.currentDirectory = '/another/repo' }],
    ['切分支', () => { mockGitStore.currentBranch = 'other-branch' }],
  ])('CF-39: 生成期间%s → 不自动提交', async (_label, mutate) => {
    mockGitStore.fileList = [
      { path: 'a.txt', type: 'modified' },
      { path: 'b.txt', type: 'modified' },
    ]
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set(['a.txt'])
    mockGitStore.selectedUnstagedPaths = ['a.txt']
    mockGitStore.currentBranch = 'main'
    mockConfigStore.currentDirectory = '/repo'
    let release: (r: Response) => void = () => {}
    const pending = new Promise<Response>((r) => { release = r })
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => pending as any)

    const w = await mountCommitFormReal()
    const vm: any = w.vm
    const running = vm.handleAiQuickPush()
    await Promise.resolve()
    mutate()
    release(new Response(JSON.stringify({ success: true, type: 'fix', description: '修复按钮' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    await running
    await nextTick()

    expect(vm.aiStaleContext).toBe(true)
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
    expect(mockGitStore.stageSelectedAndCommit).not.toHaveBeenCalled()
  })

  test('CF-40: 上下文未变化 → 仍按原选择自动提交（不回归正常链路）', async () => {
    mockGitStore.fileList = [
      { path: 'a.txt', type: 'modified' },
      { path: 'b.txt', type: 'modified' },
    ]
    mockGitStore.isSelectionMode = true
    mockGitStore.selectedFiles = new Set(['a.txt'])
    mockGitStore.selectedUnstagedPaths = ['a.txt']
    mockGitStore.currentBranch = 'main'
    mockConfigStore.currentDirectory = '/repo'
    let release: (r: Response) => void = () => {}
    const pending = new Promise<Response>((r) => { release = r })
    vi.spyOn(globalThis, 'fetch').mockImplementation(() => pending as any)

    const w = await mountCommitFormReal()
    const vm: any = w.vm
    const running = vm.handleAiQuickPush()
    await Promise.resolve()
    release(new Response(JSON.stringify({ success: true, type: 'fix', description: '修复按钮' }), {
      status: 200, headers: { 'Content-Type': 'application/json' },
    }))
    await running
    await flushPromises()

    expect(vm.aiStaleContext).toBe(false)
    expect(mockGitStore.stageSelectedAndCommit).toHaveBeenCalledTimes(1)
    expect(mockGitStore.addAndCommit).not.toHaveBeenCalled()
  })
})
