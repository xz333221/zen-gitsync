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
// 浏览器（系统级）通知封装 —— 任务执行结束提示用。
//
// 为什么要单独一层，而不是在调用点直接 new Notification()：
//   1. 环境可能不支持（非安全上下文 / 老浏览器），`Notification` 引用本身就是 undefined；
//   2. 权限未授予时构造会抛 TypeError（有些浏览器是静默丢弃），调用点不该各自 try/catch；
//   3. 「页面在前台就别再弹系统窗口」这条策略要跟调用点分开 —— 那是展示决策，不是通知能力。
// 所以这里全部收敛成「返回布尔值、绝不抛」，业务侧只关心"这条提示有没有发出去"。
//
// 2026-10-05：通知权限不再"页面内首次点击自动申请"。此前浏览器通知没有自己的开关
// （默认开），于是在页面内第一次点击就 requestPermission —— 用户反馈"每次开 GUI 都弹
// 授权框"。之后浏览器通知改成设置里一个默认关的独立开关，权限只在拨开它时申请。
// 2026-12-09：开关默认值改回**开**，权限改由"首次用户手势申请一次"（App.vue 的
// armNotifyPermissionPrompt）—— 既不加载即弹，也不至于默认开却永远没权限。
// 2026-01-02：首次任意手势太打扰（点 Git 就弹授权框），改为在任务真正开始运行时
// 由 TaskNotifyOptIn 给出「完成后通知我」入口，只有点它才在 click 手势里申请权限。

export type NotifyPermission = 'granted' | 'denied' | 'default' | 'unsupported'

/** 任务运行时的「完成后通知我」提示：用户做过选择（点了 / 关了）后记在本地 */
export const NOTIFY_OPTIN_STORAGE_KEY = 'zen-gitsync-notify-optin-choice'

export function hasNotifyOptInChoice(): boolean {
  try {
    return typeof localStorage !== 'undefined' && localStorage.getItem(NOTIFY_OPTIN_STORAGE_KEY) === '1'
  } catch {
    return false
  }
}

export function rememberNotifyOptInChoice(): void {
  try {
    if (typeof localStorage !== 'undefined') localStorage.setItem(NOTIFY_OPTIN_STORAGE_KEY, '1')
  } catch {
    /* 隐私模式等不可用场景：本次会话内仍由内存状态兜住 */
  }
}

/**
 * 任务刚开始跑时是否展示「完成后通知我」入口。
 * 只在任务运行中、偏好开着、权限还是 default 且用户没做过选择时出现；
 * 已授权 / 已拒绝 / 不支持一律不显示。
 */
export function shouldPromptNotifyPermission(opts: {
  running: boolean
  prefEnabled: boolean
  permission: NotifyPermission
  decided: boolean
}): boolean {
  return opts.running && opts.prefEnabled && opts.permission === 'default' && !opts.decided
}

/** 当前环境的通知能力（顺带把权限状态取回来，省得调用点自己判 typeof） */
export function notificationPermission(): NotifyPermission {
  if (typeof window === 'undefined') return 'unsupported'
  const N = (window as unknown as { Notification?: typeof Notification }).Notification
  if (!N) return 'unsupported'
  const p = N.permission
  return p === 'granted' || p === 'denied' || p === 'default' ? p : 'default'
}

/**
 * 申请通知权限。
 * ⚠️ 浏览器只在**用户手势**里响应 requestPermission（点开关、点按钮都算）；
 * 在定时器/SSE 回调里调用会直接返回 'default'（Chrome 不再弹窗），所以设置页必须在
 * 用户点击那一刻调它，而不是等任务跑完再补申请。
 */
export async function requestNotificationPermission(): Promise<NotifyPermission> {
  const current = notificationPermission()
  if (current === 'unsupported' || current === 'granted' || current === 'denied') return current
  try {
    const N = (window as unknown as { Notification: typeof Notification }).Notification
    const result = await N.requestPermission()
    return result === 'granted' || result === 'denied' ? result : 'default'
  } catch {
    return 'default'
  }
}

/**
 * 这一帧该用**系统通知**还是**应用内提示**？
 *
 * 页面在前台可见且持有焦点时，用户看得见应用内提示，再弹一个系统窗口纯属打扰；
 * 一旦切到别的标签页 / 别的窗口（任务跑完时人通常就在别处），应用内提示等于没提示，
 * 必须走系统通知 —— 这正是这个功能存在的理由。
 *
 * 开关组合的处理（页面提示 / 浏览器通知是两个独立开关）：
 *   - 浏览器通知关着 → 永不发（页面提示那边自己决定弹不弹）
 *   - 只有浏览器通知开着（页面提示关）→ 前台也发。系统通知是用户唯一要的通道，
 *     再按"前台不发"压掉就等于他什么都没收到
 *   - 两个都开着 → 保持老行为按前台/后台二选一，避免同一件事弹两遍
 */
export function shouldUseSystemNotification(switches: { page: boolean; browser: boolean }): boolean {
  if (!switches.browser) return false
  if (!switches.page) return true
  if (typeof document === 'undefined') return false
  if (document.visibilityState !== 'visible') return true
  // jsdom 里 hasFocus 恒为 true；真浏览器里"窗口在但被别的窗口盖住"这里才会是 false
  return typeof document.hasFocus === 'function' ? !document.hasFocus() : false
}

/**
 * 发一条系统通知。返回是否真的发出去了（权限不足 / 不支持 / 构造失败 → false，
 * 调用点据此退回应用内提示，别让用户什么都收不到）。
 *
 * tag 传 job.id：同一个任务的多次提示互相替换，不会在通知中心堆一列（终态只会推一次，
 * 这里主要是兜 reconnect 之类的重复帧）。
 */
export function notifySystem(opts: { title: string; body?: string; tag?: string }): boolean {
  if (notificationPermission() !== 'granted') return false
  try {
    const N = (window as unknown as { Notification: typeof Notification }).Notification
    const n = new N(opts.title, {
      body: opts.body || '',
      tag: opts.tag || undefined,
      // 不要 requireInteraction：任务提示是"知道了"级别的信息，不该赖在屏幕上等点击
      requireInteraction: false,
      silent: false
    })
    n.onclick = () => {
      try { window.focus() } catch { /* 部分浏览器禁用 focus，忽略 */ }
      try { n.close() } catch { /* ignore */ }
    }
    return true
  } catch {
    return false
  }
}
