// uiEventBridge 的行为契约：三类事件源必须**真的**广播到对应 socket 频道，
// 新连接必须补一帧 hello。
//
// 为什么值得单独测：这段代码是「4 条 SSE → 1 条 socket」的唯一转接口，
// 一旦某条线接错（少一个 bus.on、频道名拼错），表现是"任务跑完了界面不刷新"
// —— 不报错、不崩，只有用户觉得"卡住了"。端到端又很难覆盖（要真跑任务）。
// 这里用假 io + 假事件源，把三条线钉死在测试里。
//
// 注入口见 attachUiEventBridge 的注释：不碰真实 jobs.json / 会话目录 / fs watcher。

import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'

import { attachUiEventBridge } from './uiEventBridge.js'

/** 只实现被测代码用到的两个成员：emit 记录、on 记录 connection 回调 */
function fakeIo() {
  const emitted = []
  const connections = []
  return {
    emitted,
    connections,
    emit(channel, payload) {
      emitted.push({ channel, payload })
    },
    on(event, fn) {
      if (event === 'connection') connections.push(fn)
    },
    off(event, fn) {
      const i = connections.indexOf(fn)
      if (i >= 0) connections.splice(i, 1)
    },
  }
}

/** socket.io 的 socket 只需要 emit */
function fakeSocket() {
  const emitted = []
  return { emitted, emit(channel, payload) { emitted.push({ channel, payload }) } }
}

function attach() {
  const io = fakeIo()
  const bus = new EventEmitter()
  const scheduleHandlers = []
  const sessionHandlers = []
  const scheduler = {
    onEvent(fn) {
      scheduleHandlers.push(fn)
      return () => {
        const i = scheduleHandlers.indexOf(fn)
        if (i >= 0) scheduleHandlers.splice(i, 1)
      }
    },
    getRunningTasks: () => [{ id: 's1' }],
  }
  const detach = attachUiEventBridge({
    io,
    scheduler,
    bus,
    subscribeSessions: (cb) => {
      sessionHandlers.push(cb)
      return () => {
        const i = sessionHandlers.indexOf(cb)
        if (i >= 0) sessionHandlers.splice(i, 1)
      }
    },
    snapshot: () => [{ id: 'job-1' }],
    refreshJobs: async () => {},
  })
  return { io, bus, scheduleHandlers, sessionHandlers, detach }
}

test('任务事件原样转发到 ui:wb-event（载荷形状与 SSE 帧一致）', () => {
  const { io, bus, detach } = attach()
  const frame = { event: 'job:update', payload: { id: 'j1', status: 'done' } }
  bus.emit('event', frame)
  const hit = io.emitted.filter((e) => e.channel === 'ui:wb-event')
  assert.equal(hit.length, 1)
  assert.deepEqual(hit[0].payload, frame)
  detach()
})

test('定时任务事件转发到 ui:schedule-event', () => {
  const { io, scheduleHandlers, detach } = attach()
  assert.equal(scheduleHandlers.length, 1)
  scheduleHandlers[0]({ type: 'tasks_changed' })
  const hit = io.emitted.filter((e) => e.channel === 'ui:schedule-event')
  assert.deepEqual(hit.map((e) => e.payload), [{ type: 'tasks_changed' }])
  detach()
})

test('会话目录变化只推"变了"这个事实（不带任何 payload）', () => {
  const { io, sessionHandlers, detach } = attach()
  assert.equal(sessionHandlers.length, 1)
  sessionHandlers[0]()
  const hit = io.emitted.filter((e) => e.channel === 'ui:agent-sessions-changed')
  assert.equal(hit.length, 1)
  assert.equal(hit[0].payload, undefined)
  detach()
})

test('新连接补一帧 ui:hello：jobs 快照 + 正在跑的定时任务', async () => {
  const { io, detach } = attach()
  assert.equal(io.connections.length, 1)
  const socket = fakeSocket()
  await io.connections[0](socket)
  const hello = socket.emitted.find((e) => e.channel === 'ui:hello')
  assert.ok(hello, '连接后必须收到 ui:hello')
  assert.deepEqual(hello.payload.jobs, [{ id: 'job-1' }])
  assert.deepEqual(hello.payload.runningSchedules, [{ id: 's1' }])
  assert.equal(typeof hello.payload.ts, 'string')
  detach()
})

test('调度器没起来（只有 io）也要能挂上，hello 里 runningSchedules 为空', async () => {
  const io = fakeIo()
  const bus = new EventEmitter()
  const detach = attachUiEventBridge({
    io,
    bus,
    subscribeSessions: () => () => {},
    snapshot: () => [],
    refreshJobs: async () => {},
  })
  const socket = fakeSocket()
  await io.connections[0](socket)
  const hello = socket.emitted.find((e) => e.channel === 'ui:hello')
  assert.deepEqual(hello.payload, { jobs: [], runningSchedules: [], ts: hello.payload.ts })
  detach()
})

test('卸载后三个事件源都解绑，不再往 io 推（热重载不会重复广播）', () => {
  const { io, bus, scheduleHandlers, sessionHandlers, detach } = attach()
  detach()
  assert.equal(scheduleHandlers.length, 0)
  assert.equal(sessionHandlers.length, 0)
  assert.equal(io.connections.length, 0)
  const before = io.emitted.length
  bus.emit('event', { event: 'job:update', payload: {} })
  assert.equal(io.emitted.length, before)
})

test('重复 attach 被忽略（单进程只挂一次，避免 hello 推两遍）', () => {
  const first = attach()
  const io2 = fakeIo()
  const detach2 = attachUiEventBridge({
    io: io2,
    bus: new EventEmitter(),
    subscribeSessions: () => () => {},
  })
  assert.equal(io2.connections.length, 0, '第二次 attach 不该再注册 connection')
  // 第二次返回的是 no-op：调用它也不能把第一次已经挂好的桥拆掉
  detach2()
  assert.equal(first.io.connections.length, 1)
  first.detach()
})
