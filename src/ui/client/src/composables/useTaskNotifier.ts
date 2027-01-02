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
// 任务执行结束提示（2026-09-22）。
//
// 为什么要在 App 层单独订阅一次，而不是只靠工作台那一份：
//   工作台的数据层由 WorkbenchView 在 mount/unmount 时连断（App.vue 用的是
//   `v-if="activeView === 'workbench'"`）。也就是说用户一旦切到 Git / 编辑器 /
//   AI Agent 视图，那条订阅就没了 —— 而"任务跑完时我正看着别的面板"恰恰是这个
//   功能要解决的主场景。所以这里独立订阅一次，只做一件事：把「跑着 → 结束」的
//   状态跃迁翻译成一条提示。
//   2026-12-13 起订阅走 utils/uiEvents 的共享 socket.io 连接（原来这里单开一条
//   EventSource，工作台再开一条；4 条常驻 SSE 会把浏览器同源 6 个 HTTP 连接占满，
//   普通 fetch 排队到刷新为止）。共享连接下多一个订阅者零成本。
//
// 提示形态由三个**平级且互相独立**的开关决定（设置 → 通用设置，见 configStore）：
//   页面提示     —— 页面内弹一条 ElMessage
//   浏览器通知   —— 系统提示（要权限）
//   提示音       —— 一声"叮"，与"人看不看得到页面"无关
// 只有浏览器通知一个通道开着时，前台也发系统通知（否则用户什么都收不到）；
// 页面提示与浏览器通知都开着时按前台/后台二选一，避免同一件事弹两遍
// （判定见 taskNotify.shouldUseSystemNotification）。
//
// 2026-10-05 之前这里只有"总开关 + 提示音子开关"，浏览器通知还默认开且会在页面内
// 首次点击时自动申请权限 —— 用户反馈"每次开 GUI 都弹授权框"。拆成三个开关后浏览器
// 通知先默认关了一阵（权限只在用户拨开它时申请）；2026-12-09 改回默认开，权限改由
// "首次用户手势"申请一次（见 App.vue 的 armNotifyPermissionPrompt）。
// 2026-01-02：不再拦截全局首次手势，改为跑任务时由 TaskNotifyOptIn 提供入口；
// useTaskNotifier 顺带从 SSE 维护 hasLiveJob（是否有任务在跑），供 App 驱动该入口。

import { ref } from 'vue'
import { ElMessage } from 'element-plus'
import { $t } from '@/lang/static'
import { useConfigStore } from '@stores/configStore'
import { useWorkbenchStatusStore } from '@stores/workbenchStatus'
import { notifySystem, shouldUseSystemNotification } from '@/utils/taskNotify'
import { playFinishSound } from '@/utils/taskSound'
import { onUiEvent } from '@/utils/uiEvents'

export type JobFinishKind = 'done' | 'error' | 'cancelled'

/** 三个提示通道的开关（从 configStore 读一次传进来，别在 announce 里再读一遍 store） */
export interface NotifySwitches {
  /** 页面内提示条 */
  page: boolean
  /** 浏览器系统通知（需要权限） */
  browser: boolean
  /** 提示音 */
  sound: boolean
}

/** 三个通道全关 = 这条链路整条不走 */
export function anyChannelOn(sw: NotifySwitches): boolean {
  return sw.page || sw.browser || sw.sound
}

/** 还在跑的状态：由这些状态变成终态才算「执行完了」 */
export function isLiveJobStatus(s: unknown): boolean {
  return s === 'pending' || s === 'running'
}

/** 终态 → 提示类型；非终态返回 null */
export function finishKind(status: unknown): JobFinishKind | null {
  if (status === 'done') return 'done'
  if (status === 'error') return 'error'
  if (status === 'cancelled') return 'cancelled'
  return null
}

/**
 * 这一帧该不该提示：**上一帧还在跑、这一帧是终态**。
 * 用跃迁判定而不是"看到终态就提示"，是因为同一条 job 的终态帧可能重复到达
 * （SSE 重连后的 hello 快照、多实例广播），而"页面刚打开时看到一堆已完成的老 job"
 * 也绝不该触发提示。
 */
export function shouldAnnounce(prev: unknown, next: unknown): boolean {
  return isLiveJobStatus(prev) && finishKind(next) !== null
}

/**
 * 提示里显示的任务名。
 * job.title 现在直接是任务标题（sub 只是运行载体，标题同源）。
 * 旧数据里可能存在 `${task.title} / ${sub.title}` 这种形态，两半完全相同时折叠掉，
 * 避免显示成 "xxx / xxx" 复读；只在两半相同时折叠，不会改坏真含 " / " 的标题。
 */
export function jobNoticeTitle(job: { title?: unknown } | null | undefined): string {
  const raw = String(job?.title ?? '').trim()
  if (!raw) return $t('@WORKBENCH:未命名任务')
  const parts = raw.split(' / ')
  if (parts.length === 2 && parts[0] === parts[1]) return parts[0]
  return raw
}

function clip(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max - 1)}…` : text
}

/** 通知正文的第二行：出错给错误信息，正常完成给最后一行输出（通常就是模型的结论） */
export function jobNoticeDetail(job: Record<string, any> | null | undefined): string {
  if (!job) return ''
  const err = typeof job.error === 'string' ? job.error.trim() : ''
  if (err) return clip(err.replace(/\s+/g, ' '), 200)
  const out = typeof job.output === 'string' ? job.output : ''
  const lines = out.split('\n').map(l => l.trim()).filter(Boolean)
  return lines.length ? clip(lines[lines.length - 1], 200) : ''
}

// 文案一律写成字面量（形如「美元符号 t 左括号 ' 命名空间:键 '）」：
// i18n 体检脚本按字面量提取引用点，收进 Record 里当"值"用的 key 会被它判成
// "定义了但零引用"（见 scripts/verify-i18n-keys.mjs）。
// ⚠️ 也别在注释里写出完整的调用样例 —— 那个脚本是纯文本匹配，注释里的样例同样会被算作引用点。

export function useTaskNotifier() {
  let off: (() => void) | null = null
  let stopped = false
  /** jobId → 上一次看到的状态。只做跃迁判定，不缓存 job 本体 */
  const lastStatus = new Map<string, string>()
  /** 是否有任务正在跑（供 App 决定是否展示通知授权入口；只读观察，不影响提示逻辑） */
  const hasLiveJob = ref(false)

  function syncLiveJob() {
    let live = false
    for (const s of lastStatus.values()) {
      if (isLiveJobStatus(s)) {
        live = true
        break
      }
    }
    hasLiveJob.value = live
  }

  /**
   * 发一条提示。系统通知发不出去（权限被拒 / 不支持）时退回应用内 toast。
   *
   * sw 由调用点从配置里读好传进来（见 handleJob），不在这里再读一次 store ——
   * 三个开关要一起判，分成两处读容易只更新一处。
   */
  function announce(kind: JobFinishKind, job: Record<string, any>, sw: NotifySwitches) {
    const name = jobNoticeTitle(job)
    const detail = jobNoticeDetail(job)
    const tag = `zen-gitsync-job-${job.id || ''}`
    // 先出声：这一句跟"页面在不在前台"没关系，也跟另外两个通道无关
    // （用户可能只要声音、不要任何视觉提示）。被自动播放策略拦下/环境不支持
    // 都只是返回 false，不用管。
    if (sw.sound) playFinishSound(kind)
    if (shouldUseSystemNotification(sw)) {
      let sent = false
      if (kind === 'done') {
        sent = notifySystem({ title: $t('@WORKBENCH:任务执行完成'), body: detail ? `${name}\n${detail}` : name, tag })
      } else if (kind === 'error') {
        sent = notifySystem({ title: $t('@WORKBENCH:任务执行出错'), body: detail ? `${name}\n${detail}` : name, tag })
      } else {
        sent = notifySystem({ title: $t('@WORKBENCH:任务已停止'), body: name, tag })
      }
      if (sent) return
    }
    // 页面提示关着就到此为止：浏览器通知发不出去（权限被拒）是用户自己的选择，
    // 不该拿一条他没要的 toast 顶上（真发不出去时设置页里也如实标了"已拒绝"）。
    if (!sw.page) return
    if (kind === 'done') ElMessage.success($t('@WORKBENCH:已完成：{name}', { name }))
    else if (kind === 'error') ElMessage.error($t('@WORKBENCH:执行出错：{name}', { name }))
    else ElMessage.info($t('@WORKBENCH:已停止：{name}', { name }))
  }

  function handleJob(job: Record<string, any> | null | undefined) {
    if (!job || typeof job.id !== 'string' || !job.id) return
    const prev = lastStatus.get(job.id)
    const next = String(job.status || '')
    lastStatus.set(job.id, next)
    syncLiveJob()
    if (!shouldAnnounce(prev, next)) return
    const kind = finishKind(next)
    if (!kind) return
    // 未读完成角标（2026-12-31）：只要看到「在跑 → done」的跃迁就累加，**不依赖下面
    // 三个提示通道开关** —— 用户把页面提示/浏览器通知/提示音全关了，左栏图标上的
    // 未读小角标就是唯一的「刚才有任务跑完了」提醒。重复终态由 shouldAnnounce 挡掉，
    // hello 首帧走 handleRaw 的单独分支不经过这里。store 不可用（单测 / 极早启动期）
    // 时静默跳过，不能因为角标计数把整条提示链路带崩。
    if (kind === 'done') {
      try {
        useWorkbenchStatusStore().markDoneUnseen()
      } catch { /* store 不可用 → 不计数 */ }
    }
    // 开关在 config.json（全局），每次读实时值：用户在设置里关掉后立刻生效
    const sw: NotifySwitches = { page: false, browser: false, sound: false }
    try {
      const store = useConfigStore()
      sw.page = !!store.notifyPageOnTaskDone
      sw.browser = !!store.notifyBrowserOnTaskDone
      sw.sound = !!store.notifySoundOnTaskDone
    } catch { /* store 不可用（单测 / 极早的启动期）→ 三个都保持 false，即不提示 */ }
    if (!anyChannelOn(sw)) return
    announce(kind, job, sw)
  }

  function handleRaw(evt: string, payload: any) {
    if (evt === 'hello') {
      // 首帧快照只记状态：页面刚打开时看到的一堆"已完成"是老账，不该弹提示
      for (const j of (Array.isArray(payload?.jobs) ? payload.jobs : [])) {
        if (j && typeof j.id === 'string') lastStatus.set(j.id, String(j.status || ''))
      }
      syncLiveJob()
      return
    }
    if (evt === 'job:update') handleJob(payload)
  }

  function start() {
    // 共享 socket 自带重连，这里不用再写 3 秒重试；重复 start 也只是重复订阅一次
    if (off || stopped) return
    off = onUiEvent('wb', (data: any) => handleRaw(data?.event, data?.payload))
  }

  function stop() {
    stopped = true
    off?.()
    off = null
    hasLiveJob.value = false
  }

  return { start, stop, hasLiveJob }
}
