// WorkbenchBoard · 搜索框收起后仍保留可读的筛选标签与匹配计数。
//
// 契约：
//   · 关键词非空时收起输入框，搜索按钮旁保留「搜索 <词> ×」标签 + 「匹配数 / 总数」；
//   · 点 × 清空关键词，标签消失，全部卡片恢复；
//   · 收起态输入框退出 Tab 焦点顺序（tabindex=-1 + aria-hidden），展开后恢复；
//   · 无关键词时收起不显示标签；
//   · 计数口径与看板过滤一致（标题 / 描述包含关键词，覆盖所有列、不受列内分页影响）。
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

// 按参数插值，验证真实渲染出的文案（「搜索 alpha」「1 / 2」）而非 key。
vi.mock('@/lang/static', () => ({
  $t: (k: string, params?: Record<string, unknown>) =>
    k.replace(/^@WORKBENCH:/, '').replace(/\{(\w+)\}/g, (_, n) => String(params?.[n] ?? '')),
}))
import { flushPromises } from '@vue/test-utils'
import WorkbenchBoard from './WorkbenchBoard.vue'
import { mountWithSetup } from '@/test-utils/mount'
import type { BoardTask } from '@/types/workbench'

const mk = (id: string, title: string, column: BoardTask['column'] = 'todo'): BoardTask => ({
  id,
  title,
  desc: '',
  projectPath: 'C:\\ws\\demo',
  column,
  attachmentCount: 0,
  images: [],
  runningJobs: 0,
  live: null,
  lastReply: null,
  lastJobAgent: '',
  lastJobStatus: null,
  lastJobEndedAt: null,
  lastDurationMs: null,
  lastJobStartedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
})

let wrapper: ReturnType<typeof mountWithSetup> | null = null

async function mountBoard(tasks: BoardTask[]) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => ({
    json: async () => {
      if (url.includes('/api/workbench/projects')) {
        return { success: true, projects: [], tasks, currentProjectPath: '' }
      }
      if (url.includes('/api/workbench/orchestrator/reports')) {
        return { success: true, reports: [] }
      }
      return { success: true }
    },
  })))
  const w = mountWithSetup(WorkbenchBoard, {
    props: { openedTaskId: null },
    global: {
      stubs: {
        WorkbenchProjectPanel: true,
        OrchestratorConsole: true,
        WorkbenchDefaultPromptDialog: true,
        Teleport: true,
        WorkbenchTaskMoveMenu: true,
        'el-image-viewer': true,
      },
    },
  })
  wrapper = w
  await flushPromises()
  await flushPromises()
  return w
}

beforeEach(() => {
  localStorage.clear()
})

afterEach(() => {
  wrapper?.unmount()
  wrapper = null
})

describe('WorkbenchBoard · 搜索收起态标签', () => {
  test('搜索 alpha 后收起：标签显示「搜索 alpha」+ 计数「1 / 2」，看板仍 1 张', async () => {
    const w = await mountBoard([mk('a', 'alpha 任务'), mk('b', 'beta 任务')])
    expect(w.findAll('.kb-card')).toHaveLength(2)

    await w.find('.board__search-btn').trigger('click')
    const input = w.find('.board__search-input')
    await input.setValue('alpha')
    expect(w.findAll('.kb-card')).toHaveLength(1)

    // 再点搜索按钮收起
    await w.find('.board__search-btn').trigger('click')
    const chip = w.find('.board__search-chip')
    expect(chip.exists()).toBe(true)
    expect(chip.find('.board__search-chip-text').text()).toBe('搜索 alpha')
    expect(chip.find('.board__search-chip-count').text()).toBe('1 / 2')
    expect(w.findAll('.kb-card')).toHaveLength(1)
  })

  test('点标签 × 后清空关键词、标签消失、恢复 2 张卡', async () => {
    const w = await mountBoard([mk('a', 'alpha 任务'), mk('b', 'beta 任务')])
    await w.find('.board__search-btn').trigger('click')
    await w.find('.board__search-input').setValue('alpha')
    await w.find('.board__search-btn').trigger('click')
    expect(w.find('.board__search-chip').exists()).toBe(true)

    await w.find('.board__search-chip-clear').trigger('click')
    expect(w.find('.board__search-chip').exists()).toBe(false)
    expect((w.find('.board__search-input').element as HTMLInputElement).value).toBe('')
    expect(w.findAll('.kb-card')).toHaveLength(2)
  })

  test('输入框收起态退出焦点顺序，展开后恢复', async () => {
    const w = await mountBoard([mk('a', 'alpha 任务')])
    const input = w.find('.board__search-input')
    expect(input.attributes('tabindex')).toBe('-1')
    expect(input.attributes('aria-hidden')).toBe('true')

    await w.find('.board__search-btn').trigger('click')
    expect(input.attributes('tabindex')).toBeUndefined()
    expect(input.attributes('aria-hidden')).toBeUndefined()

    await w.find('.board__search-btn').trigger('click')
    expect(input.attributes('tabindex')).toBe('-1')
    expect(input.attributes('aria-hidden')).toBe('true')
  })

  test('无关键词时收起不显示标签', async () => {
    const w = await mountBoard([mk('a', 'alpha 任务'), mk('b', 'beta 任务')])
    expect(w.find('.board__search-chip').exists()).toBe(false)
    await w.find('.board__search-btn').trigger('click')
    await w.find('.board__search-btn').trigger('click')
    expect(w.find('.board__search-chip').exists()).toBe(false)
  })
})
