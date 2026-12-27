// 跨机器「对端」清单（/api/peer-settings）：两处用同一份缓存 ——
//   · 会话列表的图标（跨机器提问的会话用那台对端自己的头像，见 usePeerAvatars）
//   · 智能体引擎选择器里的「跨机器 g ai」分组（选了就把这一轮交给那台对端的 g ai）
//
// 为什么要缓存：三个 AgentEngineSelector（智能体页 / 文件空间面板 / 工作台）与会话列表
// 都会读；每次各拉一遍就是每次都探活一遍（离线对端要等 2.5s 超时），又慢又吵。
// 拉一次存住，进页面时拉一次即可；对端增删/改名后下次进页面会重新拉。
import { reactive } from 'vue'

/** 对端一行（/api/peer-settings 的 peers[] 里用得到的那几个字段） */
export interface PeerRow {
  id: string
  name: string
  /** peers.json 那套头像值：builtin:xxx.webp / data:image/… / emoji */
  avatar: string
  online: boolean
  version?: string
  url?: string
}

const peers = reactive<PeerRow[]>([])
/**
 * 头像查表：**对端昵称** 与 **对端 id** 都指向同一个头像值。
 *   · 昵称 —— 会话标题里带「昵称」（〔跨机器提问 · 来自另一台机器「xx」…〕）
 *   · id   —— 会话被重命名后标题里的昵称就没了，只能靠 engine=`peer:<对端 id>` 认人
 * 两个键塞同一张表（对端 id 是 node-xxxxxxxx 这种形态，和人起的昵称撞不上）。
 */
const byName = reactive<Record<string, string>>({})

let inflight: Promise<void> | null = null
let loaded = false

/** 拉一次对端清单（幂等；并发调用共用同一个请求）。force=true 强制重拉。 */
export function loadPeers(force = false): Promise<void> {
  if (!force && loaded) return Promise.resolve()
  if (inflight) return inflight
  inflight = fetch('/api/peer-settings')
    .then((r) => (r.ok ? r.json() : null))
    .then((data) => {
      const rows: PeerRow[] = []
      const map: Record<string, string> = {}
      for (const p of data?.peers || []) {
        const id = String(p?.id || '').trim()
        const name = String(p?.name || '').trim()
        if (!id || !name) continue
        const avatar = String(p?.avatar || '').trim()
        rows.push({
          id,
          name,
          avatar,
          online: p?.online === true,
          version: String(p?.version || ''),
          url: String(p?.url || ''),
        })
        if (avatar) {
          map[name] = avatar
          map[id] = avatar
        }
      }
      peers.splice(0, peers.length, ...rows)
      for (const k of Object.keys(byName)) delete byName[k]
      Object.assign(byName, map)
      loaded = true
    })
    .catch(() => {
      // 老服务端 / 请求失败都无所谓：选择器里不显示跨机器的项、会话图标回落通用图标
    })
    .finally(() => {
      inflight = null
    })
  return inflight
}

/** 组件里用：返回响应式的对端清单，并在首次使用时拉一次。 */
export function usePeers() {
  void loadPeers()
  return peers
}

/** 组件里用：返回响应式的 对端昵称/对端 id → 头像 表（两者都是键，见 byName 处注释），并在首次使用时拉一次。 */
export function usePeerAvatars() {
  void loadPeers()
  return byName
}
