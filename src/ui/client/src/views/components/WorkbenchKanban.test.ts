// WorkbenchKanban · 待处理列的已取消卡片排序与弱化标记。
//
// 契约：已取消（lastJobStatus === 'cancelled'）的任务仍在待处理列（列归属由服务端
// deriveTaskColumn 推导，前端不改），但展示顺序沉到该列末尾、同组内保持原序，
// 卡片挂 is-cancelled 弱化类并带「已取消」标。
import { describe, test, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest'
import { ref, nextTick } from 'vue'
import { flushPromises } from '@vue/test-utils'
import { mountWithSetup } from '@/test-utils/mount'
import WorkbenchKanban from './WorkbenchKanban.vue'
import type { BoardTask } from '@/types/workbench'

beforeAll(() => {
  if (typeof globalThis.requestAnimationFrame !== 'function') {
    globalThis.requestAnimationFrame = ((cb: FrameRequestCallback) => {
      cb(0)
      return 0
    }) as any
  }
})

const mk = (id: string, lastJobStatus: string | null, column: BoardTask['column'] = 'todo'): BoardTask => ({
  id,
  title: id,
  desc: '',
  projectPath: 'D:\ws\demo',
  column,
  attachmentCount: 0,
  images: [],
  runningJobs: 0,
  live: null,
  lastReply: null,
  lastJobAgent: '',
  lastJobStatus,
  lastJobEndedAt: null,
  lastDurationMs: null,
  lastJobStartedAt: null,
  createdAt: '2026-10-01T00:00:00.000Z',
  updatedAt: '2026-10-01T00:00:00.000Z',
})

function mountKanban(
  tasks: BoardTask[],
  opts: { props?: Record<string, unknown>; provide?: Record<string, unknown> } = {}
) {
  return mountWithSetup(WorkbenchKanban, {
    props: {
      tasks,
      projectLabels: {},
      projects: [],
      showProjectLabel: false,
      view: 'kanban',
      search: '',
      openedTaskId: null,
      ...opts.props,
    },
    global: {
      provide: opts.provide || {},
      stubs: {
        Teleport: true,
        WorkbenchTaskMoveMenu: true,
        'el-image-viewer': true,
      },
    },
  })
}

describe('WorkbenchKanban · 待处理列已取消沉底', () => {
  test('正常待办（含报错）在前、已取消沉底；组内保持原序', () => {
    const tasks = [
      mk('c1', 'cancelled'),
      mk('n1', 'done'),
      mk('e1', 'error'),
      mk('c2', 'cancelled'),
      mk('n2', null),
    ]
    // 注意 n1 的 column 是 todo + lastJobStatus done（手动标完成后又退回等场景），不是已取消
    const w = mountKanban(tasks)
    const cards = w.findAll('.kb-col--todo .kb-card')
    expect(cards.map(c => c.attributes('data-task-id'))).toEqual(['n1', 'e1', 'n2', 'c1', 'c2'])
  })

  test('已取消卡片挂 is-cancelled 并渲染「已取消」标，普通卡不挂', () => {
    const w = mountKanban([mk('c1', 'cancelled'), mk('n1', null)])
    const cancelled = w.find('.kb-card[data-task-id="c1"]')
    const normal = w.find('.kb-card[data-task-id="n1"]')
    expect(cancelled.classes()).toContain('is-cancelled')
    expect(cancelled.find('.kb-card__cancelled').exists()).toBe(true)
    expect(normal.classes()).not.toContain('is-cancelled')
    expect(normal.find('.kb-card__cancelled').exists()).toBe(false)
  })

  test('已完成列的已完成任务不受影响（不按待处理列规则重排）', () => {
    const done = [mk('d1', 'done', 'done'), mk('d2', 'done', 'done')]
    const w = mountKanban(done)
    expect(w.findAll('.kb-col--done .kb-card').map(c => c.attributes('data-task-id')))
      .toEqual(['d1', 'd2'])
  })
})

describe('WorkbenchKanban · 定位（筛选隐藏 / 重复点击 / 已完成分页）', () => {
  const LOCATE_KEY = 'wb:locate-request'
  let scrollSpy: ReturnType<typeof vi.fn>

  beforeEach(() => {
    scrollSpy = vi.fn()
    ;(Element.prototype as any).scrollIntoView = scrollSpy
  })

  afterEach(() => {
    delete (Element.prototype as any).scrollIntoView
  })

  test('目标被搜索隐藏时出现提示；点「清除筛选并定位」后清掉搜索并滚动到卡片', async () => {
    const request = ref<{ taskId: string; nonce: number } | null>(null)
    const w = mountKanban([mk('a', null), mk('b', null)], {
      props: { search: 'zzz' },
      provide: { [LOCATE_KEY]: request },
    })
    const onUpdate = vi.fn((v: string) => { void w.setProps({ search: v }) })
    await w.setProps({ 'onUpdate:search': onUpdate } as any)

    request.value = { taskId: 'a', nonce: 1 }
    await flushPromises()

    expect(w.find('.kb-locate-hint').exists()).toBe(true)
    expect(w.find('.kb-locate-hint').text()).toContain('任务被当前筛选隐藏')
    expect(w.find('.kb-card[data-task-id="a"]').exists()).toBe(false)
    expect(scrollSpy).not.toHaveBeenCalled()

    await w.find('.kb-locate-hint__btn').trigger('click')
    await flushPromises()
    await nextTick()

    expect(onUpdate).toHaveBeenCalledWith('')
    expect(w.find('.kb-locate-hint').exists()).toBe(false)
    const card = w.find('.kb-card[data-task-id="a"]')
    expect(card.exists()).toBe(true)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(card.classes()).toContain('is-locate-flash')
  })

  test('同一张可见卡连续定位两次：两次都触发滚动并重新挂上高亮', async () => {
    const request = ref<{ taskId: string; nonce: number } | null>(null)
    const w = mountKanban([mk('a', null)], { provide: { [LOCATE_KEY]: request } })

    request.value = { taskId: 'a', nonce: 1 }
    await flushPromises()
    await nextTick()
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(w.find('.kb-card[data-task-id="a"]').classes()).toContain('is-locate-flash')

    request.value = { taskId: 'a', nonce: 2 }
    await flushPromises()
    await nextTick()
    expect(scrollSpy).toHaveBeenCalledTimes(2)
    expect(w.find('.kb-card[data-task-id="a"]').classes()).toContain('is-locate-flash')
  })

  test('高亮在短暂停留后自动消退', async () => {
    vi.useFakeTimers()
    try {
      const request = ref<{ taskId: string; nonce: number } | null>(null)
      const w = mountKanban([mk('a', null)], { provide: { [LOCATE_KEY]: request } })
      request.value = { taskId: 'a', nonce: 1 }
      await nextTick()
      await nextTick()
      await nextTick()
      expect(w.find('.kb-card[data-task-id="a"]').classes()).toContain('is-locate-flash')

      vi.advanceTimersByTime(1000)
      await nextTick()
      expect(w.find('.kb-card[data-task-id="a"]').classes()).not.toContain('is-locate-flash')
    } finally {
      vi.useRealTimers()
    }
  })

  test('已完成列目标在默认 30 条之外时，先展开再滚动定位', async () => {
    const tasks = Array.from({ length: 35 }, (_, i) => {
      const t = mk(`d${i}`, 'done', 'done')
      t.lastJobEndedAt = new Date(Date.UTC(2026, 9, 1, 0, i)).toISOString()
      return t
    })
    const request = ref<{ taskId: string; nonce: number } | null>(null)
    const w = mountKanban(tasks, { provide: { [LOCATE_KEY]: request } })
    expect(w.find('.kb-card[data-task-id="d0"]').exists()).toBe(false)

    request.value = { taskId: 'd0', nonce: 1 }
    await flushPromises()
    await nextTick()

    expect(w.find('.kb-card[data-task-id="d0"]').exists()).toBe(true)
    expect(scrollSpy).toHaveBeenCalledTimes(1)
    expect(w.find('.kb-card[data-task-id="d0"]').classes()).toContain('is-locate-flash')
  })
})
