// 订阅「会话目录变了」（共享 socket.io 单连接上的 agent 事件）。
//
// 为什么需要它：会话文件是整机共享的 —— 远端 peer 提问、另一个 g ui 窗口、CLI、
// 定时任务都会往同一个目录里写，而这些写入方**都不会**在本窗口的 JS 里留任何痕迹。
// 没有这条订阅时，左栏只会在"本窗口自己发起的动作"之后刷新，于是另一台机器问完话，
// 这台机器的会话列表里看不到那条新会话，得切项目 / 刷新页面。
//
// 传输层：2026-12-13 起走 utils/uiEvents 的共享 socket.io 连接（原来是一条独立的
// EventSource）。4 条常驻 SSE 会占满浏览器同源 6 个 HTTP 连接，普通 fetch 排队到
// 刷新为止；服务端仍保留 /api/agent/events 给旧版前端 / 外部脚本。
//
// 服务端只推"变了"一个字，去重、节流都在这里做：一次落盘会连发几个目录事件，
// 重拉列表（要读目录里所有会话文件）不该跟着跑几遍。
import { onUiEvent } from '@/utils/uiEvents'

export function subscribeAgentSessionEvents(
  onChange: () => void,
  { throttleMs = 300 }: { throttleMs?: number } = {}
): () => void {
  let timer: ReturnType<typeof setTimeout> | null = null
  const schedule = () => {
    if (timer) return
    timer = setTimeout(() => {
      timer = null
      onChange()
    }, throttleMs)
  }

  const off = onUiEvent('agent', (data: any) => {
    if (data?.type === 'sessions_changed') schedule()
  })

  return () => {
    if (timer) clearTimeout(timer)
    timer = null
    off()
  }
}
