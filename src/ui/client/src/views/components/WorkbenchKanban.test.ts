// WorkbenchKanban · 待处理列的已取消卡片排序与弱化标记。
//
// 契约：已取消（lastJobStatus === 'cancelled'）的任务仍在待处理列（列归属由服务端
// deriveTaskColumn 推导，前端不改），但展示顺序沉到该列末尾、同组内保持原序，
// 卡片挂 is-cancelled 弱化类并带「已取消」标。
import { describe, test, expect, beforeAll } from 'vitest'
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

function mountKanban(tasks: BoardTask[]) {
  return mountWithSetup(WorkbenchKanban, {
    props: {
      tasks,
      projectLabels: {},
      projects: [],
      showProjectLabel: false,
      view: 'kanban',
      search: '',
      openedTaskId: null,
    },
    global: {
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
