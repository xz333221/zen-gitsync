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
// 把进程内的三类事件源（任务事件总线 / 定时任务调度器 / 智能体会话目录）
// 桥接到 **socket.io 一条连接** 上。
//
// 为什么必须换掉 SSE：
//   浏览器对同一 origin 的 HTTP/1.1 并发连接上限是 6。页面里原本有 4 条常驻
//   EventSource（workbench 两条、schedules、agent）各占一条，加上 ai-context
//   长轮询与 monitor 轮询，槽位随时会被占满。一旦占满，普通 fetch 就要排队
//   ——2026-12-13 实测：「跨机器」设置面板的 /api/peer-settings 打开 20 秒仍是
//   默认值（已停止 / 昵称空），因为它的请求排在 4 条 SSE 后面；只有刷新页面
//   （连接重建、请求抢到早位）才恢复。WebSocket 升级后不占这个池子，这是根治点。
//
// SSE 端点**保留不动**：CLI、旧版前端、外部脚本还在用它们。
// 本模块只做「额外广播」，不改变原端点行为，回滚只需不调用 attachUiEventBridge。

import { bus, snapshotJobs, refreshJobsFromDisk } from '../routes/workbench/jobStore.js'
import { subscribeAgentSessionChanges } from '../routes/workbench/agentSessionEvents.js'
import logger from '../utils/logger.js'

/** 单进程只挂一次：io.on('connection') 重复注册会让快照推两遍 */
let attached = false

/**
 * @param {object} deps
 * @param {import('socket.io').Server} deps.io
 * @param {object} [deps.scheduler] 定时任务调度器（有 onEvent / getRunningTasks）
 * 下面四个是**单测注入口**：不传就用真实的模块级实现，避免测试去碰真实
 * jobs.json / 真实会话目录 / 真实 fs watcher（那样用例之间会互相污染）。
 * @param {import('node:events').EventEmitter} [deps.bus]
 * @param {(cb: () => void) => () => void} [deps.subscribeSessions]
 * @param {() => any[]} [deps.snapshot]
 * @param {() => Promise<void>} [deps.refreshJobs]
 * @returns {() => void} 卸载函数（测试用，生产不调用）
 */
export function attachUiEventBridge({
  io,
  scheduler,
  bus: jobBus = bus,
  subscribeSessions = subscribeAgentSessionChanges,
  snapshot = snapshotJobs,
  refreshJobs = refreshJobsFromDisk
} = {}) {
  if (!io || attached) return () => {}
  attached = true

  // ① 任务事件（job:update / job:output-delta / task:* …）——原样转发，
  //    载荷形状与 /api/workbench/events 的帧完全一致，前端消费方不用改解析。
  const onJobEvent = (evt) => {
    io.emit('ui:wb-event', evt)
  }
  jobBus.on('event', onJobEvent)

  // ② 定时任务事件（hello / tasks_changed / run start|end）
  const stopSchedule = typeof scheduler?.onEvent === 'function'
    ? scheduler.onEvent((evt) => { io.emit('ui:schedule-event', evt) })
    : () => {}

  // ③ 会话目录变化：只推「变了」这个事实，前端自己去重 + 节流后重拉列表
  const stopAgent = subscribeSessions(() => {
    io.emit('ui:agent-sessions-changed')
  })

  // ④ 新连接先补一帧快照，等价于原 SSE 首帧的 hello
  //    （不补的话：新开的窗口要等到下一次事件才有数据，任务完成通知也少了基准态）
  const onConnection = async (socket) => {
    try {
      // 与 /api/workbench/events 同样的原因：别的 g ui 进程跑的 job 只在 jobs.json 里
      await refreshJobsFromDisk()
    } catch { /* 读盘失败就用内存快照，不该因为一份文件把连接踢掉 */ }
    let runningSchedules = []
    try {
      runningSchedules = typeof scheduler?.getRunningTasks === 'function' ? scheduler.getRunningTasks() : []
    } catch { /* 调度器没起来就当作没有在跑的任务 */ }
    socket.emit('ui:hello', {
      jobs: snapshot(),
      runningSchedules,
      ts: new Date().toISOString()
    })
  }
  io.on('connection', onConnection)

  logger.info('[ui-events] 事件桥已挂到 socket.io（替代 4 条常驻 SSE）')

  return () => {
    attached = false
    jobBus.off('event', onJobEvent)
    stopSchedule()
    stopAgent()
    io.off('connection', onConnection)
  }
}
