// ProjectStartupAiPanel 默认折叠回归:
// 未检测到启动方式(no-facts / empty)时默认收起只留标题行;有建议(done)时默认展开。
import { describe, test, expect, vi, beforeEach } from 'vitest'
import { ref } from 'vue'

const state = {
  status: ref<'idle' | 'loading' | 'done' | 'empty' | 'no-facts' | 'error' | 'no-model'>('idle'),
  suggestions: ref<any[]>([]),
  errorText: ref(''),
  runningId: ref(''),
  launchedIds: ref(new Set<string>()),
  hasModel: ref(true),
  sync: vi.fn(),
  analyze: vi.fn(),
  launch: vi.fn(),
}

vi.mock('@/composables/useProjectStartupSuggestions', () => ({
  useProjectStartupSuggestions: () => state,
}))
vi.mock('@stores/configStore', () => ({
  useConfigStore: () => ({ currentDirectory: '/repo', models: [] }),
}))

import ProjectStartupAiPanel from './ProjectStartupAiPanel.vue'
import { mountWithSetup } from '@/test-utils/mount'

function mountPanel() {
  return mountWithSetup(ProjectStartupAiPanel as any, {
    global: {
      stubs: {
        'el-icon': { template: '<i><slot /></i>' },
        'el-button': { template: '<button><slot /></button>' },
        SvgIcon: true,
        IconButton: true,
      },
    },
  })
}

describe('ProjectStartupAiPanel', () => {
  beforeEach(() => {
    state.status.value = 'idle'
    state.suggestions.value = []
    state.sync.mockClear()
  })

  test('PS-01: no-facts 空态默认收起(标题仍在,body 收起)', async () => {
    state.status.value = 'no-facts'
    const w = mountPanel()
    await w.vm.$nextTick()
    expect(w.find('.startup-ai-panel').exists()).toBe(true)
    expect(w.find('.startup-ai-panel').classes()).toContain('is-collapsed')
    expect(w.find('.panel-header').exists()).toBe(true)
    expect(w.find('.panel-body').isVisible()).toBe(false)
  })

  test('PS-02: empty(无建议)默认收起,点标题可展开看空态说明', async () => {
    state.status.value = 'empty'
    const w = mountPanel()
    await w.vm.$nextTick()
    expect(w.find('.startup-ai-panel').classes()).toContain('is-collapsed')
    await w.find('.panel-header').trigger('click')
    expect(w.find('.startup-ai-panel').classes()).not.toContain('is-collapsed')
    expect(w.find('.panel-body').text()).toContain('@NPM02:没有分析出启动方式')
  })

  test('PS-03: done(有建议)维持默认展开', async () => {
    state.status.value = 'done'
    state.suggestions.value = [{
      id: 'npm:.:dev', kind: 'npm', title: '启动', order: 1,
      packagePath: '/repo', scriptName: 'dev', command: 'npm run dev',
    }]
    const w = mountPanel()
    await w.vm.$nextTick()
    expect(w.find('.startup-ai-panel').classes()).not.toContain('is-collapsed')
    expect(w.find('.suggestion-item').exists()).toBe(true)
  })
})
