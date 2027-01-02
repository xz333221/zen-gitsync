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
// DispatchSettings 的「按执行器选模型」接线测试：
//   · 模型中心可用：每个执行器行渲染 el-select，选项 = 默认模型 + configStore.models
//     （带模型 logo / 家族角标 / 供应商名），选中项来自 ui.dispatchExecutorModels；
//   · 改模型立刻 saveDispatchSettings({ dispatchExecutorModels }) 落盘（空串保留 = 跟随默认）；
//   · 模型中心不可用：不渲染下拉，保持原来的只读探测文字；
//   · CLI 配置文件探测信息仍可见（只读文字 + title）。
//
// ⚠️ $t 在测试里是 identity（vitest.setup.ts）：断言文案时写的是 key。

import { describe, it, expect, vi, beforeEach } from 'vitest'
import { nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'

const configState = vi.hoisted(() => ({}) as any)
const toolsState = vi.hoisted(() => ({}) as any)

vi.mock('@stores/configStore', async () => {
  const { reactive } = await import('vue')
  const state = reactive({
    models: [] as { id?: string; name?: string; model?: string; baseURL?: string; isDefault?: boolean }[],
    modelHubAvailable: false,
    agentEngine: 'gai' as string,
    resolvedTheme: 'light' as 'light' | 'dark',
    ui: {
      dispatchExecutorPriority: [] as string[],
      dispatchExecutorModels: {} as Record<string, string>,
      agentProactiveDispatch: true,
    },
    resolvedTaskExecutor: 'claude',
    setLastTaskExecutor: vi.fn(async () => {}),
    saveDispatchSettings: vi.fn(async () => {}),
    saveAiSettings: vi.fn(async () => {}),
  })
  Object.assign(configState, { get state() { return state } })
  return { useConfigStore: () => state }
})

vi.mock('@stores/toolsStore', () => ({
  useToolsStore: () => toolsState,
}))

import DispatchSettings from './DispatchSettings.vue'
import { mountWithSetup } from '@/test-utils/mount'

const cfg = () => configState.state

const MODELS = [
  {
    id: 'm1',
    name: 'DeepSeek Flash',
    model: 'deepseek-flash',
    baseURL: 'https://api.deepseek.com/v1',
    isDefault: true,
  },
  {
    id: 'm2',
    name: 'Agnes 3.0',
    model: 'agnes-3.0-flash',
    baseURL: 'https://apihub.agnes-ai.com/v1',
    isDefault: false,
  },
]

function mountPanel() {
  return mountWithSetup(DispatchSettings, {
    global: {
      stubs: {
        'el-icon': { template: '<i><slot /></i>' },
      },
    },
  })
}

/** 某执行器行里的模型下拉（按行名匹配而不是下标，避免依赖优先级顺序） */
function selectFor(wrapper: any, executorName: string) {
  const row = wrapper.findAll('.dps__item').find(
    (li: any) => li.find('.dps__name').text() === executorName
  )
  expect(row, `找不到执行器行: ${executorName}`).toBeTruthy()
  return { row, select: row.findComponent({ name: 'ElSelect' }) }
}

beforeEach(() => {
  cfg().models = []
  cfg().modelHubAvailable = false
  cfg().resolvedTheme = 'light'
  cfg().agentEngine = 'gai'
  cfg().ui.dispatchExecutorPriority = ['claude', 'opencode']
  cfg().ui.dispatchExecutorModels = {}
  cfg().ui.agentProactiveDispatch = true
  cfg().saveDispatchSettings.mockClear()
  cfg().saveAiSettings.mockClear()
  Object.assign(toolsState, {
    claudeAvailable: true,
    opencodeAvailable: true,
    codexAvailable: false,
    codebuddyAvailable: false,
    piAvailable: false,
    codeartsAvailable: false,
    qoderAvailable: false,
    mcodeAvailable: false,
    dshAvailable: false,
    lastCheckedAt: Date.now(),
    fetchExecutorModels: vi.fn(async () => {}),
    executorModelText: (id: string) => id === 'claude' ? 'deepseek-v4.1-flash' : '',
    executorModelDetail: (id: string) => id === 'claude' ? 'sonnet · DeepSeek' : '',
  })
})

describe('DispatchSettings 执行器模型下拉', () => {
  it('模型中心可用：每个执行器行出现模型下拉，选项 = 默认模型 + 模型列表（带图标/供应商）', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    cfg().ui.dispatchExecutorModels = { claude: 'deepseek-flash' }
    const w = mountPanel()
    await nextTick()

    const { row, select } = selectFor(w, 'Claude Code')
    expect(select.exists()).toBe(true)
    expect(select.props('modelValue')).toBe('deepseek-flash')

    const options = select.findAllComponents({ name: 'ElOption' })
    // 第一项「跟随 CLI 自带模型」（空串）+ 两个模型
    expect(options.length).toBe(3)
    expect(options[0].props('value')).toBe('')
    expect(options[0].props('label')).toBe('@AGENT:跟随 CLI 自带模型')
    expect(options[1].props('value')).toBe('deepseek-flash')
    expect(options[1].props('label')).toBe('DeepSeek Flash')
    expect(options[2].props('value')).toBe('agnes-3.0-flash')
    expect(options[2].props('label')).toBe('Agnes 3.0')

    // 模型选项内部渲染共用组件 ModelPickerOption（logo / 供应商由 buildModelPickerOptions 给）
    const optHtml = options[1].html()
    expect(optHtml).toContain('model-opt')
    // CLI 探测结果仍然可见（只读参考文字 + title）
    const probe = row.find('.dps__model--probe')
    expect(probe.exists()).toBe(true)
    expect(probe.text()).toBe('deepseek-v4.1-flash')
    expect(probe.attributes('title')).toBe('deepseek-v4.1-flash · sonnet · DeepSeek')

    // 没配模型的执行器：下拉值空串（跟随默认），也没探测文字就不渲染只读文字
    const opencode = selectFor(w, 'OpenCode')
    expect(opencode.select.props('modelValue')).toBe('')
    expect(opencode.row.find('.dps__model--probe').exists()).toBe(false)
  })

  it('选项里的模型带 logo 与供应商信息（与派发控制台同一份口径）', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountPanel()
    await nextTick()

    const { select } = selectFor(w, 'Claude Code')
    const options = select.findAllComponents({ name: 'ElOption' })
    const firstModelOption = options[1]
    expect(firstModelOption.find('img.model-opt__logo').attributes('src')).toContain('deepseek-color')
    expect(firstModelOption.find('img.model-opt__badge-logo').attributes('src')).toContain('deepseek-color')
    expect(firstModelOption.find('.model-opt__provider').text()).toBe('DeepSeek')

    const secondModelOption = options[2]
    expect(secondModelOption.find('img.model-opt__logo').attributes('src')).toMatch(/^data:image\/png;base64,/)
    expect(secondModelOption.find('.model-opt__provider').text()).toBe('Agnes AI')
  })

  it('改模型立刻落盘 ui.dispatchExecutorModels；选「跟随 CLI 自带模型」存空串', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountPanel()
    await nextTick()

    const { select } = selectFor(w, 'Claude Code')
    select.vm.$emit('update:modelValue', 'agnes-3.0-flash')
    await flushPromises()
    expect(cfg().saveDispatchSettings).toHaveBeenCalledTimes(1)
    expect(cfg().saveDispatchSettings).toHaveBeenCalledWith({
      dispatchExecutorModels: { claude: 'agnes-3.0-flash' },
    })

    // 给另一个执行器配模型：保留已有映射，补上新的键
    cfg().ui.dispatchExecutorModels = { claude: 'agnes-3.0-flash' }
    await nextTick()
    const opencode = selectFor(w, 'OpenCode')
    opencode.select.vm.$emit('update:modelValue', 'deepseek-flash')
    await flushPromises()
    expect(cfg().saveDispatchSettings).toHaveBeenLastCalledWith({
      dispatchExecutorModels: { claude: 'agnes-3.0-flash', opencode: 'deepseek-flash' },
    })

    // 选回「跟随 CLI 自带模型」：该执行器存空串（不是删键），其它执行器配置保留
    cfg().ui.dispatchExecutorModels = { claude: 'agnes-3.0-flash', opencode: 'deepseek-flash' }
    await nextTick()
    const claude = selectFor(w, 'Claude Code')
    claude.select.vm.$emit('update:modelValue', '')
    await flushPromises()
    expect(cfg().saveDispatchSettings).toHaveBeenLastCalledWith({
      dispatchExecutorModels: { claude: '', opencode: 'deepseek-flash' },
    })
  })

  it('模型中心不可用：不渲染模型下拉，保持原来的只读文字', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = false
    cfg().ui.dispatchExecutorModels = { claude: 'deepseek-flash' }
    const w = mountPanel()
    await nextTick()

    expect(w.findAllComponents({ name: 'ElSelect' }).length).toBe(1) // 只剩「默认主 Agent」那个
    const { row } = selectFor(w, 'Claude Code')
    expect(row.find('.dps__model-select').exists()).toBe(false)
    const model = row.find('.dps__model')
    expect(model.exists()).toBe(true)
    expect(model.classes()).not.toContain('dps__model--probe')
    expect(model.text()).toBe('deepseek-v4.1-flash')
    expect(model.attributes('title')).toBe('deepseek-v4.1-flash · sonnet · DeepSeek')
  })

  it('模型列表为空时：下拉仍渲染（只有「跟随 CLI 自带模型」一项），不报错', async () => {
    cfg().models = []
    cfg().modelHubAvailable = true
    const w = mountPanel()
    await nextTick()
    const { select } = selectFor(w, 'Claude Code')
    expect(select.exists()).toBe(true)
    const options = select.findAllComponents({ name: 'ElOption' })
    expect(options.length).toBe(1)
    expect(options[0].props('value')).toBe('')
  })
})
