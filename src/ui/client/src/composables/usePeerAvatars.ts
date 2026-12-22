// 对端头像（跨机器提问的会话在会话列表里的图标）。
//
// 会话标题里带着提问方昵称（`〔跨机器提问 · 来自另一台机器「xxx」…`），而头像要
// 从 `/api/peer-settings` 的对端清单里拿 —— 对方在线时探活会把它自报的头像带回来
// （builtin:xxx.webp / data URL / emoji，形状与「跨机器」设置里那份一致）。
//
// 为什么单开一个模块缓存：会话列表每次刷新都会重算一遍 icon，每次都去探活
// （离线对端要等 2.5s 超时）既慢又吵。探一次缓存住，进页面时拉一次即可；
// 对端头像改了/新加了就靠下次进页面重新拉。
import { reactive } from 'vue'

/** 对端昵称 → 头像值（peers.json 那套：builtin:xxx / data:image / emoji）。 */
const byName = reactive<Record<string, string>>({})

let inflight: Promise<void> | null = null
let loaded = false

/** 拉一次对端头像表（幂等；并发调用共用同一个请求）。force=true 强制重拉。 */
export function loadPeerAvatars(force = false): Promise<void> {
  if (!force && loaded) return Promise.resolve()
  if (inflight) return inflight
  inflight = fetch('/api/peer-settings')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const map: Record<string, string> = {}
      for (const p of data?.peers || []) {
        const name = String(p?.name || '').trim()
        const avatar = String(p?.avatar || '').trim()
        if (name && avatar) map[name] = avatar
      }
      for (const k of Object.keys(byName)) delete byName[k]
      Object.assign(byName, map)
      loaded = true
    })
    .catch(() => {
      // 老服务端 / 离线都无所谓：拿不到就回落成通用跨机器图标
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/** 组件里用：返回响应式的 昵称→头像 表，并在首次使用时拉一次。 */
export function usePeerAvatars() {
  void loadPeerAvatars()
  return byName
}
