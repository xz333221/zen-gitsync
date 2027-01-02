// useTaskNotifier 的回归测试。
//
// 这个 composable 最容易出错的不是"能不能弹提示"，而是**什么时候不该弹**：
// SSE 重连后的 hello 快照、重复的终态帧、页面刚打开时看到的一堆历史 job。
// 所以用例里"不该弹"的部分比"该弹"的部分还多。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

// vi.hoisted：mock 工厂会在 import 期就执行，直接用普通 let 会撞 TDZ
// 三个通道各自一个开关（页面提示 / 浏览器通知 / 提示音），默认全关 ——
// 用例里显式打开自己关心的那个，避免"某个用例其实靠默认值通过"。
const state = vi.hoisted(() => ({ page: false, browser: false, sound: true }))
const sys = vi.hoisted(() => ({ useSystem: false, canSend: true, sent: [] as any[] }))

vi.mock('@stores/configStore', () => ({
  useConfigStore: () => ({
    get notifyPageOnTaskDone() {
      return state.page
    },
    get notifyBrowserOnTaskDone() {
      return state.browser
    },
    get notifySoundOnTaskDone() {
      return state.sound
    },
  }),
}))

vi.mock('@/utils/taskNotify', () => ({
  // 真实的"前台/后台"判定在 taskNotify.test.ts 里测；这里只保住它与开关的耦合关系：
  // 浏览器通知关着就不该走系统通知那条路（忽略开关的桩会让"关着开关"的用例假通过）。
  shouldUseSystemNotification: (sw: { browser: boolean }) => sys.useSystem && sw.browser,
  notifySystem: (opts: any) => {
    sys.sent.push(opts)
    return sys.canSend
  },
}))

// 提示音在这里只记"响了哪种"，真实的 Audio 行为在 utils/taskSound.test.ts 里测。
// 不 mock 的话 jsdom 会为每次 play()/currentTime 赋值吐一堆 "Not implemented" 噪音。
const snd = vi.hoisted(() => ({ played: [] as string[] }))

vi.mock('@/utils/taskSound', () => ({
  playFinishSound: (kind: string) => {
    snd.played.push(kind)
    return true
  },
}))

// 共享事件总线（utils/uiEvents）的假实现：只保留被测代码用到的 onUiEvent，
// 暴露 emit 让我们手动推帧。2026-12-13 起订阅从 EventSource 换到 socket.io 单连接，
// 语义不变（topic='wb' 的载荷仍是 { event, payload }），所以用例主体不用动。
const ui = vi.hoisted(() => {
  const handlers: Record<string, Set<(p: any) => void>> = {}
  const emit = (topic: string, payload: any) => {
    for (const fn of [...(handlers[topic] || [])]) fn(payload)
  }
  return {
    handlers,
    emit,
    onUiEvent: vi.fn((topic: string, fn: (p: any) => void) => {
      if (!handlers[topic]) handlers[topic] = new Set()
      handlers[topic].add(fn)
      return () => {
        handlers[topic]?.delete(fn)
        if (handlers[topic] && handlers[topic].size === 0) delete handlers[topic]
      }
    }),
    count: (topic: string) => handlers[topic]?.size || 0,
    reset: () => {
      for (const k of Object.keys(handlers)) delete handlers[k]
    },
  }
})

vi.mock('@/utils/uiEvents', () => ({ onUiEvent: ui.onUiEvent }))

import { ElMessage } from 'element-plus'
import { createTestPinia } from '@/test-utils/createTestPinia'
import { useWorkbenchStatusStore } from '@stores/workbenchStatus'
import {
  useTaskNotifier,
  isLiveJobStatus,
  finishKind,
  shouldAnnounce,
  jobNoticeTitle,
  jobNoticeDetail,
} from './useTaskNotifier'

const successCalls = () => (ElMessage.success as unknown as { mock: { calls: any[][] } }).mock.calls
const errorCalls = () => (ElMessage.error as unknown as { mock: { calls: any[][] } }).mock.calls
const infoCalls = () => (ElMessage.info as unknown as { mock: { calls: any[][] } }).mock.calls

/**
 * 建一个实例 + 订阅总线。
 * 返回值仍叫 es 是为了不改用例主体：frame / emit 两个方法照旧可用，
 * 只是底层从"往假 EventSource 塞文本帧"变成"往总线推对象"。
 */
function connect() {
  const notifier = useTaskNotifier()
  notifier.start()
  const es = {
    frame: (event: string, payload: unknown) => ui.emit('wb', { event, payload }),
    emit: (obj: unknown) => {
      // 真 SSE 里坏帧是解析失败的 JSON 文本；socket 层不会有这种帧，
      // 这里保持"非对象直接丢弃"，用例仍验证「不抛错、后续帧正常」。
      if (!obj || typeof obj !== 'object') return
      ui.emit('wb', obj as any)
    },
  }
  return { notifier, es }
}

const runningJob = (id: string, title = '写代码 / 写代码') => ({ id, title, status: 'running' })

beforeEach(() => {
  ui.reset()
  state.page = false
  state.browser = false
  state.sound = false
  sys.useSystem = false
  sys.canSend = true
  sys.sent = []
  snd.played = []
  vi.clearAllMocks()
})

afterEach(() => {
  vi.unstubAllGlobals()
  vi.useRealTimers()
})

// ── 纯函数口径 ───────────────────────────────────────────────────────────

describe('isLiveJobStatus / finishKind', () => {
  it('只有 pending / running 算"还在跑"', () => {
    expect(isLiveJobStatus('pending')).toBe(true)
    expect(isLiveJobStatus('running')).toBe(true)
    for (const s of ['done', 'error', 'cancelled', '', undefined, null, 'foo']) {
      expect(isLiveJobStatus(s)).toBe(false)
    }
  })

  it('三个终态各有各的提示类型，其它状态返回 null', () => {
    expect(finishKind('done')).toBe('done')
    expect(finishKind('error')).toBe('error')
    expect(finishKind('cancelled')).toBe('cancelled')
    expect(finishKind('running')).toBeNull()
    expect(finishKind(undefined)).toBeNull()
  })
})

describe('shouldAnnounce', () => {
  it('只有"上一帧在跑、这一帧终态"才提示', () => {
    expect(shouldAnnounce('running', 'done')).toBe(true)
    expect(shouldAnnounce('pending', 'error')).toBe(true)
  })

  it('重复的终态帧不提示（SSE 重连 / 多实例广播会重复到达）', () => {
    expect(shouldAnnounce('done', 'done')).toBe(false)
    expect(shouldAnnounce('error', 'error')).toBe(false)
  })

  it('第一次见到就是终态不提示（页面刚打开时的一堆历史 job）', () => {
    expect(shouldAnnounce(undefined, 'done')).toBe(false)
    expect(shouldAnnounce(undefined, 'error')).toBe(false)
  })

  it('还在跑不提示', () => {
    expect(shouldAnnounce('pending', 'running')).toBe(false)
    expect(shouldAnnounce('running', 'running')).toBe(false)
  })
})

describe('jobNoticeTitle', () => {
  it('折叠"任务名 / 任务名"这种复读（历史数据的 job.title 两半相同）', () => {
    expect(jobNoticeTitle({ title: '写代码 / 写代码' })).toBe('写代码')
  })

  it('两半不同时原样保留（子任务 / 真的含 " / " 的标题不能被改坏）', () => {
    expect(jobNoticeTitle({ title: '大任务 / 子任务 A' })).toBe('大任务 / 子任务 A')
    expect(jobNoticeTitle({ title: 'a / b / c' })).toBe('a / b / c')
  })

  it('标题为空时回落到 i18n 文案（测试环境 $t 是 identity，直接拿到 key）', () => {
    expect(jobNoticeTitle({ title: '   ' })).toBe('@WORKBENCH:未命名任务')
    expect(jobNoticeTitle(null)).toBe('@WORKBENCH:未命名任务')
  })
})

describe('jobNoticeDetail', () => {
  it('有错误时优先给错误信息，并把换行压成空格', () => {
    expect(jobNoticeDetail({ error: '  boom\n\n  failed  ' })).toBe('boom failed')
  })

  it('正常完成时给最后一行非空输出（通常就是模型的结论）', () => {
    expect(jobNoticeDetail({ output: '第一步\n\n第二步\n\n' })).toBe('第二步')
  })

  it('输出为空 / 全空白时返回空串，而不是 undefined', () => {
    expect(jobNoticeDetail({ output: '   \n\n' })).toBe('')
    expect(jobNoticeDetail({})).toBe('')
    expect(jobNoticeDetail(null)).toBe('')
  })

  it('超长内容截到 200 字以内并以省略号收尾', () => {
    const detail = jobNoticeDetail({ output: 'x'.repeat(500) })
    expect(detail.length).toBeLessThanOrEqual(200)
    expect(detail.endsWith('…')).toBe(true)
  })
})

// ── 事件订阅与提示决策 ───────────────────────────────────────────────────

describe('useTaskNotifier 订阅', () => {
  it('start 订阅一次 wb 事件，重复 start 不叠加订阅者', () => {
    connect()
    expect(ui.count('wb')).toBe(1)
    expect(ui.onUiEvent).toHaveBeenCalledWith('wb', expect.any(Function))
    const { notifier } = connect()
    // 第二个实例各自订阅一次（同一个共享连接上的两个回调）
    expect(ui.count('wb')).toBe(2)
    notifier.start()
    expect(ui.count('wb')).toBe(2)
  })

  it('start 之后 stop 会退订，再 start 也不重连（终态语义）', () => {
    const { notifier } = connect()
    expect(ui.count('wb')).toBe(1)
    notifier.stop()
    expect(ui.count('wb')).toBe(0)
    notifier.start()
    expect(ui.count('wb')).toBe(0)
  })

  it('hello 快照只记状态，绝不提示（页面刚打开时看到的历史 job 是老账）', () => {
    state.page = true
    state.browser = true
    sys.useSystem = true
    const { es } = connect()
    es.frame('hello', { jobs: [{ id: 'old', title: 't / t', status: 'done' }] })
    expect(sys.sent).toHaveLength(0)
    expect(successCalls()).toHaveLength(0)
  })

  it('坏帧（非 JSON）被忽略，不影响后续帧', () => {
    state.page = true
    const { es } = connect()
    expect(() => es.emit('{ not json')).not.toThrow()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: '写代码 / 写代码', status: 'done' })
    expect(successCalls()).toHaveLength(1)
  })

  it('缺少 id 的 job 帧被忽略', () => {
    state.page = true
    const { es } = connect()
    es.frame('job:update', { title: 'x', status: 'done' })
    es.frame('job:update', null)
    expect(successCalls()).toHaveLength(0)
  })
})

describe('useTaskNotifier 提示决策', () => {
  it('三个通道全关着时跑完什么都不做', () => {
    sys.useSystem = true
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: '写代码 / 写代码', status: 'done' })
    expect(sys.sent).toHaveLength(0)
    expect(successCalls()).toHaveLength(0)
    expect(snd.played).toEqual([])
  })

  it('页面提示 + 浏览器通知都开着、页面在后台 → 走系统通知，且不再叠一条应用内提示', () => {
    state.page = true
    state.browser = true
    sys.useSystem = true
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: '写代码 / 写代码', status: 'done', output: '做完了' })
    expect(sys.sent).toHaveLength(1)
    expect(sys.sent[0]).toMatchObject({
      title: '@WORKBENCH:任务执行完成',
      body: '写代码\n做完了',
      tag: 'zen-gitsync-job-j1',
    })
    expect(successCalls()).toHaveLength(0)
  })

  it('页面在前台 → 应用内提示（标题复用任务名，正文不再重复）', () => {
    state.page = true
    state.browser = true
    sys.useSystem = false
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: '写代码 / 写代码', status: 'done' })
    expect(sys.sent).toHaveLength(0)
    expect(successCalls()).toHaveLength(1)
    // 测试环境的 $t 是 identity（setup 里 mock 掉了真实语言包），所以这里只能断言
    // 用的是"已完成"那条 key；插值进去的任务名在系统通知那条路径上另有断言覆盖。
    expect(successCalls()[0][0]).toBe('@WORKBENCH:已完成：{name}')
  })

  it('前台状态下出错走 error toast、停止走 info toast（提示级别不能一律 success）', () => {
    state.page = true
    state.browser = true
    sys.useSystem = false
    const { es } = connect()
    es.frame('job:update', runningJob('a'))
    es.frame('job:update', { id: 'a', title: '任务A / 任务A', status: 'error', error: 'boom' })
    es.frame('job:update', runningJob('b'))
    es.frame('job:update', { id: 'b', title: '任务B / 任务B', status: 'cancelled' })
    expect(errorCalls()).toHaveLength(1)
    expect(errorCalls()[0][0]).toBe('@WORKBENCH:执行出错：{name}')
    expect(infoCalls()).toHaveLength(1)
    expect(infoCalls()[0][0]).toBe('@WORKBENCH:已停止：{name}')
    expect(successCalls()).toHaveLength(0)
  })

  it('系统通知发不出去（权限被拒）时退回应用内提示，不让用户什么都收不到', () => {
    state.page = true
    state.browser = true
    sys.useSystem = true
    sys.canSend = false
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: '写代码 / 写代码', status: 'done' })
    expect(sys.sent).toHaveLength(1)
    expect(successCalls()).toHaveLength(1)
  })

  it('页面提示关着 + 浏览器通知发不出去 → 不拿一条用户没要的提示条顶上', () => {
    state.page = false
    state.browser = true
    sys.useSystem = true
    sys.canSend = false
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: '写代码 / 写代码', status: 'done' })
    expect(sys.sent).toHaveLength(1)
    expect(successCalls()).toHaveLength(0)
  })

  it('出错 / 主动停止各走各的文案', () => {
    state.page = true
    state.browser = true
    sys.useSystem = true
    const { es } = connect()
    es.frame('job:update', runningJob('a'))
    es.frame('job:update', { id: 'a', title: '任务A / 任务A', status: 'error', error: 'CLI 挂了' })
    expect(sys.sent[0].title).toBe('@WORKBENCH:任务执行出错')
    expect(sys.sent[0].body).toBe('任务A\nCLI 挂了')

    es.frame('job:update', runningJob('b'))
    es.frame('job:update', { id: 'b', title: '任务B / 任务B', status: 'cancelled' })
    expect(sys.sent[1].title).toBe('@WORKBENCH:任务已停止')
    expect(sys.sent[1].body).toBe('任务B')
  })

  it('同一条 job 的重复终态帧只提示一次', () => {
    state.page = true
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(successCalls()).toHaveLength(1)
  })

  it('多条 job 状态互不干扰', () => {
    state.page = true
    const { es } = connect()
    es.frame('job:update', runningJob('a'))
    es.frame('job:update', runningJob('b'))
    es.frame('job:update', { id: 'a', title: 'A / A', status: 'done' })
    es.frame('job:update', { id: 'b', title: 'B / B', status: 'done' })
    expect(successCalls()).toHaveLength(2)
    expect(infoCalls()).toHaveLength(0)
  })

  it('开关是实时读的：任务跑的过程中关掉，结束时就不提示了', () => {
    state.page = true
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    state.page = false
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(successCalls()).toHaveLength(0)
  })
})

describe('useTaskNotifier 提示音', () => {
  it('正常跑完"叮"一声 done，出错响 error', () => {
    state.page = true
    state.sound = true
    const { es } = connect()
    es.frame('job:update', runningJob('a'))
    es.frame('job:update', { id: 'a', title: '任务A / 任务A', status: 'done' })
    es.frame('job:update', runningJob('b'))
    es.frame('job:update', { id: 'b', title: '任务B / 任务B', status: 'error', error: 'boom' })
    expect(snd.played).toEqual(['done', 'error'])
  })

  it('三种终态都会问一次 taskSound；"哪个不响"由 taskSound 的音源映射决定', () => {
    // cancelled 照样传下去，是因为"停不停止响"属于音源映射（SOUND_SRC.cancelled = ''），
    // 不该在 composable 里再抄一份判断 —— 两边各写一遍迟早会走岔。
    // playFinishSound('cancelled') 返回 false 且不创建 Audio，见 utils/taskSound.test.ts。
    state.page = true
    state.sound = true
    const { es } = connect()
    es.frame('job:update', runningJob('c'))
    es.frame('job:update', { id: 'c', title: '任务C / 任务C', status: 'cancelled' })
    expect(snd.played).toEqual(['cancelled'])
  })

  it('页面在前台也响 —— 声音不参与「前台 / 后台」二选一，那是系统通知的分流', () => {
    state.page = true
    state.browser = true
    state.sound = true
    sys.useSystem = false
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(snd.played).toEqual(['done'])
    expect(successCalls()).toHaveLength(1)
  })

  it('系统通知权限被拒、退回应用内提示时，声音照样响', () => {
    state.page = true
    state.browser = true
    state.sound = true
    sys.useSystem = true
    sys.canSend = false
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(snd.played).toEqual(['done'])
  })

  it('只开提示音（两个视觉通道都关）→ 只有声音，不弹提示条也不发通知', () => {
    state.page = false
    state.browser = false
    state.sound = true
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(snd.played).toEqual(['done'])
    expect(successCalls()).toHaveLength(0)
    expect(sys.sent).toHaveLength(0)
  })

  it('提示音关着时只弹提示、不出声（声音与视觉是两个独立的键）', () => {
    state.page = true
    state.sound = false
    sys.useSystem = false
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(snd.played).toEqual([])
    expect(successCalls()).toHaveLength(1)
  })

  it('提示音开关也是实时读的：任务跑的过程中关掉，结束时就不响了', () => {
    state.page = true
    state.sound = true
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    state.sound = false
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(snd.played).toEqual([])
    expect(successCalls()).toHaveLength(1)
  })

  it('重复的终态帧只响一次，hello 快照里的历史 job 一声不响', () => {
    state.page = true
    state.sound = true
    const { es } = connect()
    es.frame('hello', { jobs: [{ id: 'old', title: 't / t', status: 'done' }] })
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(snd.played).toEqual(['done'])
  })
})

// ── 工作台未读完成角标（2026-12-31） ─────────────────────────────────────
// 跟上面三组刻意分开：未读计数不看三个通知开关，只要「在跑 → done」就累加。
describe('useTaskNotifier 未读完成角标', () => {
  it('三个提示通道全关时 running → done 照样累加未读数', () => {
    createTestPinia()
    const wb = useWorkbenchStatusStore()
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(wb.doneUnseenCount).toBe(1)
    expect(wb.hasDoneUnseen).toBe(true)
    // 通道确实没走
    expect(successCalls()).toHaveLength(0)
    expect(snd.played).toEqual([])
  })

  it('出错 / 主动停止不算「已完成」，不累加未读', () => {
    createTestPinia()
    const wb = useWorkbenchStatusStore()
    const { es } = connect()
    es.frame('job:update', runningJob('a'))
    es.frame('job:update', { id: 'a', title: 'A / A', status: 'error', error: 'boom' })
    es.frame('job:update', runningJob('b'))
    es.frame('job:update', { id: 'b', title: 'B / B', status: 'cancelled' })
    expect(wb.doneUnseenCount).toBe(0)
  })

  it('hello 快照里的历史 done 帧、以及第一次见到就是 done 的帧都不累加', () => {
    createTestPinia()
    const wb = useWorkbenchStatusStore()
    const { es } = connect()
    es.frame('hello', { jobs: [{ id: 'old', title: 't / t', status: 'done' }] })
    es.frame('job:update', { id: 'never-seen', title: 't / t', status: 'done' })
    expect(wb.doneUnseenCount).toBe(0)
  })

  it('同一条 job 重复到达的 done 帧只计一次', () => {
    createTestPinia()
    const wb = useWorkbenchStatusStore()
    const { es } = connect()
    es.frame('job:update', runningJob('j1'))
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    expect(wb.doneUnseenCount).toBe(1)
  })

  it('多条任务各累加一次；clearDoneUnseen 清零后重新开始计', () => {
    createTestPinia()
    const wb = useWorkbenchStatusStore()
    const { es } = connect()
    es.frame('job:update', runningJob('a'))
    es.frame('job:update', runningJob('b'))
    es.frame('job:update', { id: 'a', title: 'A / A', status: 'done' })
    es.frame('job:update', { id: 'b', title: 'B / B', status: 'done' })
    expect(wb.doneUnseenCount).toBe(2)
    wb.clearDoneUnseen()
    expect(wb.doneUnseenCount).toBe(0)
    expect(wb.hasDoneUnseen).toBe(false)
  })

  it('没有激活的 pinia 时不抛错（角标计数静默跳过）', async () => {
    // 清掉前面用例留下的 activePinia：模拟极早启动期 / 没装 pinia 的单测环境
    const { setActivePinia } = await import('pinia')
    setActivePinia(undefined)
    const { es } = connect()
    expect(() => {
      es.frame('job:update', runningJob('j1'))
      es.frame('job:update', { id: 'j1', title: 't / t', status: 'done' })
    }).not.toThrow()
  })
})

describe('useTaskNotifier hasLiveJob（通知授权入口的观察源）', () => {
  it('任务从无到有跑起来 → true；全部结束后 → false', () => {
    const notifier = useTaskNotifier()
    notifier.start()
    expect(notifier.hasLiveJob.value).toBe(false)
    ui.emit('wb', { event: 'job:update', payload: runningJob('j1') })
    expect(notifier.hasLiveJob.value).toBe(true)
    ui.emit('wb', { event: 'job:update', payload: { id: 'j1', title: 't / t', status: 'running' } })
    expect(notifier.hasLiveJob.value).toBe(true)
    ui.emit('wb', { event: 'job:update', payload: { id: 'j1', title: 't / t', status: 'done' } })
    expect(notifier.hasLiveJob.value).toBe(false)
    notifier.stop()
  })

  it('多条任务只要还有一条在跑就保持 true；stop 后归 false', () => {
    const notifier = useTaskNotifier()
    notifier.start()
    ui.emit('wb', { event: 'job:update', payload: runningJob('a') })
    ui.emit('wb', { event: 'job:update', payload: runningJob('b') })
    ui.emit('wb', { event: 'job:update', payload: { id: 'a', title: 'A / A', status: 'done' } })
    expect(notifier.hasLiveJob.value).toBe(true)
    ui.emit('wb', { event: 'job:update', payload: { id: 'b', title: 'B / B', status: 'cancelled' } })
    expect(notifier.hasLiveJob.value).toBe(false)
    ui.emit('wb', { event: 'job:update', payload: runningJob('c') })
    notifier.stop()
    expect(notifier.hasLiveJob.value).toBe(false)
  })
})

describe('useTaskNotifier 订阅生命周期', () => {
  it('多个实例各订阅一次，互不影响（共享同一条 socket 连接）', () => {
    const a = useTaskNotifier()
    const b = useTaskNotifier()
    a.start()
    b.start()
    expect(ui.count('wb')).toBe(2)
    a.stop()
    expect(ui.count('wb')).toBe(1)
    // b 还在订阅：帧照旧能推到它身上（用提示音通道验证 b 仍然生效）
    state.page = true
    ui.emit('wb', { event: 'job:update', payload: runningJob('j9') })
    ui.emit('wb', { event: 'job:update', payload: { id: 'j9', title: 't / t', status: 'done' } })
    expect(successCalls()).toHaveLength(1)
  })

  it('stop 之后总线推帧不再触发任何提示（组件卸载后不该继续响应）', () => {
    state.page = true
    const { notifier } = connect()
    notifier.stop()
    ui.emit('wb', { event: 'job:update', payload: runningJob('j1') })
    ui.emit('wb', { event: 'job:update', payload: { id: 'j1', title: 't / t', status: 'done' } })
    expect(successCalls()).toHaveLength(0)
    // 重复 stop 也不该抛
    expect(() => notifier.stop()).not.toThrow()
  })
})
