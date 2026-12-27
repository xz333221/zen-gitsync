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
// 选了模型后 dispatch payload 带上它。
import { describe, expect, it, vi, beforeEach } from 'vitest'
import { nextTick } from 'vue'

// configStore 用真实的 reactive 对象：模型列表刷新要能触发组件里的 computed / watch，
// 普通字面量对象赋值不会重算（AgentView 那套是重挂载，这里验的是运行期刷新）。
const configState = vi.hoisted(() => ({}) as any)
vi.mock('@stores/configStore', async () => {
  const { reactive } = await import('vue')
  const state = reactive({
    models: [] as { id?: string; name?: string; model?: string; isDefault?: boolean }[],
    modelHubAvailable: false,
    ui: { dispatchExecutorPriority: [] as string[], lastTaskExecutor: 'claude' as string | null },
    resolvedTaskExecutor: 'claude',
    resolvedTheme: 'light',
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
  { id: 'm1', name: 'DeepSeek Flash', model: 'deepseek-flash', isDefault: true },
  { id: 'm2', name: '', model: 'agnes-3.0-flash', isDefault: false },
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

beforeEach(() => {
  cfg().models = []
  cfg().modelHubAvailable = false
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
    expect(w.find('.oc__model-name').text()).toBe('@WORKBENCH:默认模型')

    // 菜单项（el-dropdown-menu 在本组件内，测试环境可读）
    const items = w.findAllComponents({ name: 'ElDropdownItem' })
    expect(items.length).toBe(3)
    expect(items[0].props('command')).toBe('')
    expect(items[1].props('command')).toBe('deepseek-flash')
    expect(items[2].props('command')).toBe('agnes-3.0-flash')
  })

  it('选了模型：按钮显示模型名，派发 payload 带 model；默认项则返回空串', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()
    await w.find('.oc__input').setValue('用指定模型跑')

    const emittedPayloads = () => (w.emitted('dispatch') || []).map(e => e[0] as { model?: string; text?: string })

    // 默认项：payload.model 为空串
    await w.find('.oc__send').trigger('click')
    expect(emittedPayloads()[0]?.model).toBe('')

    // 选第二个模型
    await pickModel(w, 'agnes-3.0-flash')
    expect(w.find('.oc__model-name').text()).toBe('agnes-3.0-flash')
    await w.find('.oc__send').trigger('click')
    const payload = emittedPayloads()[1]
    expect(payload.model).toBe('agnes-3.0-flash')
    expect(payload.text).toBe('用指定模型跑')

    // 切回默认项
    await pickModel(w, '')
    expect(w.find('.oc__model-name').text()).toBe('@WORKBENCH:默认模型')
    await w.find('.oc__send').trigger('click')
    expect(emittedPayloads()[2]?.model).toBe('')
  })

  it('模型列表刷新后原选项消失：自动退回默认模型', async () => {
    cfg().models = MODELS
    cfg().modelHubAvailable = true
    const w = mountConsole()
    await nextTick()
    await pickModel(w, 'agnes-3.0-flash')
    expect(w.find('.oc__model-name').text()).toBe('agnes-3.0-flash')

    cfg().models = MODELS.slice(0, 1)
    await nextTick()
    await nextTick()
    expect(w.find('.oc__model-name').text()).toBe('@WORKBENCH:默认模型')
  })
})
