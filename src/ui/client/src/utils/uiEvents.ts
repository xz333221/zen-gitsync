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
// 流式事件的**唯一入口**：一条 socket.io 连接，承载原来 4 条常驻 SSE 的全部事件
// （workbench 任务×2、定时任务、智能体会话目录）。
//
// 为什么不用 EventSource 了：
//   浏览器对同一 origin 的 HTTP/1.1 并发连接上限是 6，4 条 SSE 加上长轮询随时占满，
//   普通 fetch（设置面板、列表刷新）就得排队；实测能排到十几秒，甚至一直等到刷新。
//   WebSocket 升级后不占这个池子，所以全部收进 socket.io，只留一条连接。
//
// 语义保持与原 SSE 等价（消费方不用改解析逻辑）：
//   · 'wb'       —— 载荷就是 { event, payload }，与原 /api/workbench/events 每帧一致；
//   · 'schedule' —— 载荷就是原 /api/schedules/events 的 evt（hello / tasks_changed …）；
//   · 'agent'    —— 只推 { type: 'sessions_changed' }（服务端也只推"变了"这个事实）。
//
// 首帧快照（原 SSE 的 hello）：服务端在每个连接建立时推一次 ui:hello，这里缓存下来，
// 之后才订阅的消费方会立刻收到一帧同形状的 hello —— 否则「先打开面板后挂监听」
// 的组件会一直等不到初始数据。
import { io, type Socket } from 'socket.io-client'
import { backendUrl } from '@/utils/backendUrl'

export type UiEventTopic = 'wb' | 'schedule' | 'agent'

type Handler = (payload: any) => void

const listeners = new Map<UiEventTopic, Set<Handler>>()
let socket: Socket | null = null

/** 最近一次 ui:hello 的原始载荷（重连后会被新快照覆盖） */
let lastHello: { jobs?: any[]; runningSchedules?: any[]; ts?: string } | null = null

function dispatch(topic: UiEventTopic, payload: any) {
  const set = listeners.get(topic)
  if (!set || set.size === 0) return
  // 拷贝一份再遍历：订阅者在回调里退订/新增，不该影响本轮分发
  for (const fn of [...set]) {
    try {
      fn(payload)
    } catch {
      /* 单个订阅者抛错不能拖垮其它订阅者（与 SSE 的坏帧忽略同口径） */
    }
  }
}

/** 把缓存的快照按某个 topic 翻译成与原 SSE 一致的首帧 */
function replayHello(topic: UiEventTopic, only?: Handler) {
  if (!lastHello) return
  const payload = topic === 'wb'
    ? { event: 'hello', payload: { jobs: lastHello.jobs || [] } }
    : topic === 'schedule'
      ? { type: 'hello', running: lastHello.runningSchedules || [] }
      : { type: 'hello' }
  if (only) {
    try {
      only(payload)
    } catch { /* 订阅者自己的错，忽略 */ }
    return
  }
  dispatch(topic, payload)
}

function ensureSocket(): Socket | null {
  if (socket) return socket
  // 单测 / SSR 环境没有 window：不连，订阅照旧登记（消费方拿到的是空通道）
  if (typeof window === 'undefined') return null

  socket = io(backendUrl(), {
    // 先试 WebSocket：它不占 HTTP/1.1 的 6 连接池，这才是这次改造的目的。
    // polling 只作为被代理挡住时的兜底（此时会临时占 1 个槽，仍远好于原来的 4 条）。
    transports: ['websocket', 'polling'],
    reconnection: true,
    reconnectionDelay: 1000,
    reconnectionDelayMax: 10000,
    reconnectionAttempts: Infinity,
    timeout: 20000
  })

  socket.on('ui:hello', (payload: any) => {
    lastHello = {
      jobs: Array.isArray(payload?.jobs) ? payload.jobs : [],
      runningSchedules: Array.isArray(payload?.runningSchedules) ? payload.runningSchedules : [],
      ts: payload?.ts
    }
    // 重连后重新推一遍：消费方拿到 hello 会整体覆盖快照，正好补上断线期间的丢失
    replayHello('wb')
    replayHello('schedule')
    replayHello('agent')
  })
  socket.on('ui:wb-event', (evt: any) => dispatch('wb', evt))
  socket.on('ui:schedule-event', (evt: any) => dispatch('schedule', evt))
  socket.on('ui:agent-sessions-changed', () => dispatch('agent', { type: 'sessions_changed' }))

  return socket
}

/**
 * 订阅一类流式事件。
 * @returns 退订函数（幂等）
 */
export function onUiEvent(topic: UiEventTopic, handler: Handler): () => void {
  if (typeof handler !== 'function') return () => {}
  ensureSocket()

  let set = listeners.get(topic)
  if (!set) {
    set = new Set()
    listeners.set(topic, set)
  }
  set.add(handler)

  // 已经有快照：新订阅者立刻补一帧 hello（等价于"连上 SSE 马上收到 hello"）。
  // 用微任务而不是同步调用，避免订阅方在 onUiEvent 还没返回时就先收到数据。
  if (lastHello) queueMicrotask(() => {
    if (set?.has(handler)) replayHello(topic, handler)
  })

  return () => {
    const s = listeners.get(topic)
    if (!s) return
    s.delete(handler)
    if (s.size === 0) listeners.delete(topic)
  }
}

/** 仅测试用：清掉连接与订阅状态，避免用例之间互相污染 */
export function __resetUiEvents() {
  listeners.clear()
  lastHello = null
  socket?.close()
  socket = null
}
