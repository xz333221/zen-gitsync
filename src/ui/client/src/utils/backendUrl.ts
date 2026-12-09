/**
 * 后端 URL 工具单点 — 替换 gitStore/instancesStore/CommandConsole 三处复制。
 *
 * 端口探测策略:
 *   - dev 环境: 当前页面跑在 Vite dev server(5173/4173/5544),从 import.meta.env.VITE_BACKEND_PORT 读后端端口
 *   - 生产环境: 后端与前端同源,用 window.location.port
 *   - 兜底: 3000(dev 期找不到 env 时)
 *
 * 注意: history.push 走 vite proxy,所以 fetch('/api/xxx') 不需要拼端口;
 * 只有直连(websocket / 新窗口 / 外部链接)才需要 backendUrl + port。
 */

// Vite dev server 端口白名单 — 与 .claude/launch.json + vite.config strictPort=5544 对齐
const VITE_DEV_PORTS = new Set(['5173', '4173', '5544'])
const DEFAULT_BACKEND_PORT = 3000

/**
 * 探测后端端口。开发期读 VITE_BACKEND_PORT,生产期用当前页面端口。
 */
export function getBackendPort(): number {
  if (typeof window === 'undefined') return DEFAULT_BACKEND_PORT
  const currentPort = window.location.port || '80'

  // dev 期: Vite dev server 端口,需要找真正的后端端口
  if (VITE_DEV_PORTS.has(currentPort)) {
    const envPort = import.meta.env?.VITE_BACKEND_PORT
    if (envPort) {
      const n = parseInt(String(envPort), 10)
      if (!Number.isNaN(n)) return n
    }
    return DEFAULT_BACKEND_PORT
  }

  // 生产期: 同源,直接用当前页面端口
  const n = parseInt(currentPort, 10)
  return Number.isNaN(n) ? DEFAULT_BACKEND_PORT : n
}

/**
 * 本机直连 URL 用的 hostname。
 *
 * 服务默认只绑 IPv4 回环 127.0.0.1；Windows 上 localhost 可能优先解析到 ::1
 * （或被动过 hosts / 安全软件改写），于是浏览器里就出现"localhost 打不开、
 * 127.0.0.1 一切正常"。页面自己从 localhost 打开时，拼给 Socket.IO / 新窗口 /
 * 重启跳转的地址统一换回 127.0.0.1；其余主机名（局域网 IP、主机名、[::1]）原样保留。
 */
export function localHostForLinks(hostname = typeof window !== 'undefined' ? window.location.hostname : ''): string {
  if (!hostname || hostname === 'localhost') return '127.0.0.1'
  return hostname
}

/**
 * 指定端口的同机直连 URL（新窗口 / 重启跳转用）。
 * 用法: urlForPort(5545, '/workbench') = 'http://127.0.0.1:5545/workbench'
 */
export function urlForPort(port: number, path = ''): string {
  const protocol = typeof window !== 'undefined' ? window.location.protocol : 'http:'
  return `${protocol}//${localHostForLinks()}:${port}${path}`
}

/**
 * 拼后端完整 URL(无 path → 根,带 path → 拼到 host)。
 * 用法: backendUrl() = 'http://127.0.0.1:5545', backendUrl('/api/foo') = 'http://127.0.0.1:5545/api/foo'
 */
export function backendUrl(path = ''): string {
  if (typeof window === 'undefined') return `http://127.0.0.1:${DEFAULT_BACKEND_PORT}${path}`
  const { protocol } = window.location
  const port = getBackendPort()
  return `${protocol}//${localHostForLinks()}:${port}${path}`
}