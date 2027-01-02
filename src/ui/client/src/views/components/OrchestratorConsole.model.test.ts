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
// 派发栏的模型下拉：只在模型中心可用时出现；默认项值空（服务端回落默认模型）；
// 选了模型后 dispatch payload 带上它；选项与按钮带模型 logo / 家族角标 / 供应商。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { nextTick } from 'vue'

// configStore 用真实的 reactive 对象：模型列表刷新要能触发组件里的 computed / watch，
// 普通字面量对象赋值不会重算（AgentView 那套是重挂载，这里验的是运行期刷新）。
const configState = vi.hoisted(() => ({}) as any)
vi.mock('@stores/configStore', async () => {
  const { reactive } = await import('vue')
  const state = reactive({
    models: [] as { id?: string; name?: string; model?: string; baseURL?: string; isDefault?: boolean }[],
    modelHubAvailable: false,
    ui: { dispatchExecutorPriority: [] as string[], lastTaskExecutor: 'claude' as string | null },
    resolvedTaskExecutor: 'claude',
    resolvedTheme: 'light' as 'light' | 'dark',
    setLastTaskExecutor: vi.fn(async () => {}),
  })
  Object.assign(configState, { get state() { return state } })
  return { useConfigStore: () => state }
})
/** 用例里读写的是这个 reactive 状态本身 */
const cfg = () => configState.state

vi.mock('@/stores/toolsStore', () => ({
  useToolsStore: () => ({
    claudeAvailable: true,
    opencodeAvailable: false,
    codexAvailable: false,
    codebuddyAvailable: false,
    piAvailable: false,
    codeartsAvailable: false,
    qoderAvailable: false,
    mcodeAvailable: false,
    dshAvailable: false,
    lastCheckedAt: Date.now(),
    fetchExecutorModels: vi.fn(async () => {}),
    executorModelText: () => '',
    executorModelDetail: () => '',
  }),
}))

import OrchestratorConsole from './OrchestratorConsole.vue'
import { mountWithSetup } from '@/test-utils/mount'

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
    name: '',
    model: 'agnes-3.0-flash',
    baseURL: 'https://apihub.agnes-ai.com/v1',
    isDefault: false,
  },
]

function mountConsole() {
  return mountWithSetup(OrchestratorConsole, {
    props: {
      running: [],
      selectedProject: null,
      dispatching: false,
      todayDone: 0,
    },
    global: {
      stubs: {
        AttachmentZone: true,
        MarkdownPreview: true,
        TaskExecutorPicker: { template: '<span class="stub-tep" />' },
        'el-icon': { template: '<i><slot /></i>' },
      },
    },
  })
}

async function pickModel(wrapper: any, value: string) {
  const dropdown = wrapper.findComponent({ name: 'ElDropdown' })
  expect(dropdown.exists()).toBe(true)
  // el-dropdown 的 command 由菜单项点击触发；直接调它的 command 处理与点选同口径
  dropdown.vm.$emit('command', value)
  await nextTick()
}

/** 下拉菜单里的模型选项项（过滤掉 command 为空的「默认模型」项），返回组件 wrapper */
function modelMenuItems(wrapper: any) {
  return wrapper
    .findAllComponents({ name: 'ElDropdownItem' })
    .filter((it: any) => !!it.props('command'))
}

beforeEach(() => {
  cfg().models = []
  cfg().modelHubAvailable = false
  cfg().resolvedTheme = 'light'
})

describe('OrchestratorConsole 派发模型下拉', () => {
  it('模型中心不可用：不渲染模型下拉，哪怕配置里有模型', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = false
    const w = mountConsole()
    await nextTick()
    expect(w.find('.oc__model').exists()).toBe(false)
  })

  it('模型中心可用：出现下拉，默认项「默认模型」；选项值用 m.model、显示 m.name || m.model', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()
    expect(w.find('.oc__model').exists()).toBe(true)
    expect(w.find('.oc__model-name').text()).toBe('@AGENT:跟随 CLI 自带模型')

    // 菜单项（el-dropdown-menu 在本组件内，测试环境可读）
    const items = w.findAllComponents({ name: 'ElDropdownItem' })
    expect(items.length).toBe(3)
    expect(items[0].props('command')).toBe('')
    expect(items[1].props('command')).toBe('deepseek-flash')
    expect(items[2].props('command')).toBe('agnes-3.0-flash')
  })

  it('选项带模型 logo / 家族角标 / 供应商名：每个模型项渲染主图标、角标与供应商文字', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()

    const items = modelMenuItems(w)
    expect(items.length).toBe(2)

    // 第一项：DeepSeek Flash —— 供应商 logo（deepseek-color）+ 家族角标 + 供应商名 DeepSeek
    const first = items[0]
    const firstLogo = first.find('img.model-opt__logo')
    expect(firstLogo.attributes('src')).toContain('deepseek-color')
    const firstBadge = first.find('img.model-opt__badge-logo')
    expect(firstBadge.attributes('src')).toContain('deepseek-color')
    expect(first.find('.model-opt__provider').text()).toBe('DeepSeek')
    expect(first.find('.oc__model-item-name').text()).toBe('DeepSeek Flash')

    // 第二项：Agnes 3.0 —— 内联 logo（data URI 图片）+ 供应商名 Agnes AI；label 回落 m.model
    const second = items[1]
    const secondLogo = second.find('img.model-opt__logo')
    expect(secondLogo.attributes('src')).toMatch(/^data:image\/png;base64,/)
    expect(second.find('.model-opt__provider').text()).toBe('Agnes AI')
    expect(second.find('.oc__model-item-name').text()).toBe('agnes-3.0-flash')
  })

  it('选了模型：按钮显示模型名，按钮也带模型 logo；派发 payload 带 model', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()
    await w.find('.oc__input').setValue('用指定模型跑')

    // 未选（默认模型）：按钮只显示文字，不带模型 logo
    expect(w.find('.oc__model-btn img.model-opt__logo').exists()).toBe(false)

    const emittedPayloads = () => (w.emitted('dispatch') || []).map(e => e[0] as { model?: string; text?: string })

    // 默认项：payload.model 为空串
    await w.find('.oc__send').trigger('click')
    expect(emittedPayloads()[0]?.model).toBe('')

    // 选第二个模型（Agnes 3.0，内联 logo）
    await pickModel(w, 'agnes-3.0-flash')
    expect(w.find('.oc__model-name').text()).toBe('agnes-3.0-flash')
    const btnLogo = w.find('.oc__model-btn img.model-opt__logo')
    expect(btnLogo.exists()).toBe(true)
    expect(btnLogo.attributes('src')).toMatch(/^data:image\/png;base64,/)
    expect(w.find('.oc__model-btn img.model-opt__badge-logo').exists()).toBe(true)
    // 按钮上不显示供应商名（保持行内 pill 尺寸，与 AgentView 选中项一致）
    expect(w.find('.oc__model-btn .model-opt__provider').exists()).toBe(false)

    await w.find('.oc__send').trigger('click')
    const payload = emittedPayloads()[1]
    expect(payload.model).toBe('agnes-3.0-flash')
    expect(payload.text).toBe('用指定模型跑')

    // 改选第一个模型（供应商 logo），按钮 logo 跟着换
    await pickModel(w, 'deepseek-flash')
    expect(w.find('.oc__model-name').text()).toBe('DeepSeek Flash')
    expect(w.find('.oc__model-btn img.model-opt__logo').attributes('src')).toContain('deepseek-color')

    // 切回默认项
    await pickModel(w, '')
    expect(w.find('.oc__model-name').text()).toBe('@AGENT:跟随 CLI 自带模型')
    expect(w.find('.oc__model-btn img.model-opt__logo').exists()).toBe(false)
    await w.find('.oc__send').trigger('click')
    expect(emittedPayloads()[2]?.model).toBe('')
  })

  it('缺 baseURL / 缺字段的模型温和兜底：主图标退首字母方块、不显示供应商、不报错', async () => {
    cfg().models = [
      { id: 'x1', name: 'Mystery Model', model: 'mystery-1' }, // 没有 baseURL
      { id: 'x2', model: 'bare-model' }, // 没有 name / baseURL
      { id: 'x3', name: 'No Model Field' }, // 没有 model → 跳过
      { id: 'x4', name: 'DeepSeek Duplicate', model: 'mystery-1', baseURL: 'https://api.deepseek.com/v1' }, // 重复 value → 跳过
    ]
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()

    const items = w.findAllComponents({ name: 'ElDropdownItem' })
    // 默认项 + 两条有效模型（无 model 的与重复的都跳过）
    expect(items.length).toBe(3)

    const rows = modelMenuItems(w)
    // x1：没有 baseURL → 供应商 logo 认不出 → 首字母方块 M；无供应商名；无角标
    expect(rows[0].find('img.model-opt__logo').exists()).toBe(false)
    expect(rows[0].find('.model-opt__logo--fallback').text()).toBe('M')
    expect(rows[0].find('.model-opt__provider').exists()).toBe(false)
    expect(rows[0].find('.model-opt__badge').exists()).toBe(false)
    expect(rows[0].find('.oc__model-item-name').text()).toBe('Mystery Model')

    // x2：name 缺省 → 用 value 当 label；首字母 B
    expect(rows[1].find('.model-opt__logo--fallback').text()).toBe('B')
    expect(rows[1].find('.oc__model-item-name').text()).toBe('bare-model')
    expect(rows[1].find('.model-opt__provider').exists()).toBe(false)

    // 选中兜底模型：按钮同样显示首字母方块，不报错
    await pickModel(w, 'mystery-1')
    expect(w.find('.oc__model-name').text()).toBe('Mystery Model')
    expect(w.find('.oc__model-btn .model-opt__logo--fallback').text()).toBe('M')
    expect(w.find('.oc__model-btn img.model-opt__logo').exists()).toBe(false)
  })

  it('主题跟随 configStore.resolvedTheme：单色供应商图标按亮/暗主题切目录', async () => {
    cfg().models = [
      { id: 'm1', name: 'GPT-5', model: 'gpt-5', baseURL: 'https://api.openai.com/v1', isDefault: true },
    ]
    cfg().modelHubAvailable = true
    cfg().resolvedTheme = 'light'
    const w = mountConsole()
    await nextTick()
    const lightSrc = modelMenuItems(w)[0].find('img.model-opt__logo').attributes('src') || ''
    expect(lightSrc).toContain('/light/openai.png')

    // 切暗色主题：同一选项的 logo 换成 dark 目录
    cfg().resolvedTheme = 'dark'
    await nextTick()
    await nextTick()
    const darkSrc = modelMenuItems(w)[0].find('img.model-opt__logo').attributes('src') || ''
    expect(darkSrc).toContain('/dark/openai.png')
  })

  it('模型列表刷新后原选项消失：自动退回默认模型', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()
    await pickModel(w, 'agnes-3.0-flash')
    expect(w.find('.oc__model-name').text()).toBe('agnes-3.0-flash')
    expect(w.find('.oc__model-btn img.model-opt__logo').exists()).toBe(true)

    cfg().models = MODELS.slice(0, 1)
    await nextTick()
    await nextTick()
    expect(w.find('.oc__model-name').text()).toBe('@AGENT:跟随 CLI 自带模型')
    expect(w.find('.oc__model-btn img.model-opt__logo').exists()).toBe(false)
  })
})
