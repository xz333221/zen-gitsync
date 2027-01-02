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
// 本机站点反查表（2026-12-31）：从本机 nginx 的 `sites/*.conf` 解析出
// `本机反代端口 → 站点域名 / 根目录`，给系统监控页的端口表标出「这是哪个站点」。
//
// 为什么放服务端读配置文件、而不是前端去猜或发网络请求：
//   · 站点清单只存在本机 nginx 配置里，前端拿不到；也不能为了认站点去访问外部
//     域名（监控页应当纯本机、零外网请求）；
//   · 不硬编码站点表 —— nginx 装在哪、conf 在哪全从本机 PATH / `nginx -V` 现问，
//     配置文件改了下一轮（缓存过期后）自动跟上。
// 解析失败一律静默降级为空表：监控页最坏退回"只显示进程名"，不影响端口列表本身。

import fs from 'fs/promises'
import path from 'path'
import { execFile } from 'child_process'
import { promisify } from 'util'
import logger from './logger.js'

const execFileP = promisify(execFile)

// 站点配置极少变动，但端口表 3s 轮询一次；缓存 60s，避免每次都去 spawn where/nginx。
const SITE_MAP_TTL_MS = 60000
let _siteMapCache = null
let _siteMapCacheTime = 0

export function resetSiteMapCache() {
  _siteMapCache = null
  _siteMapCacheTime = 0
}

/** 去掉 nginx 配置里的 `#` 行尾注释（够用：站点配置里的 `#` 不会出现在带引号的路径中） */
function stripComments(text) {
  return text.replace(/#.*$/gm, '')
}

/**
 * 提取配置文件里所有 `server { ... }` 块（按花括号配对，支持块内嵌套 location）。
 * 只导出给单测用；生产解析走 buildSiteMap。
 */
export function extractServerBlocks(text) {
  const src = stripComments(text)
  const blocks = []
  const re = /\bserver\s*\{/g
  let m
  while ((m = re.exec(src))) {
    let depth = 1
    let i = re.lastIndex
    while (i < src.length && depth > 0) {
      const ch = src[i]
      if (ch === '{') depth++
      else if (ch === '}') depth--
      i++
    }
    // i 指向配对 `}` 的下一位，块体是 [re.lastIndex, i - 1)
    blocks.push(src.slice(re.lastIndex, i - 1))
    re.lastIndex = i
  }
  return blocks
}

/**
 * 解析单个 server 块：server_name 列表、root、以及指向本机的 proxy_pass 端口。
 * 只看 127.0.0.1 / localhost / 0.0.0.0 / [::1] 的反代目标；域名目标跳过（那是本机
 * nginx 往外转发，不对应本机监听的某个服务端口）。
 */
export function parseServerBlock(block) {
  const names = []
  const nameRe = /\bserver_name\s+([^;]+);/g
  let m
  while ((m = nameRe.exec(block))) {
    for (const n of m[1].trim().split(/\s+/)) {
      // 跳过占位写法与 IP 字面量（`127.0.0.1` / `192.168.x.x` / `[::1]`）：它们只是
      // 让站点也能用 IP 访问，不是站点名；展示时不要抢走真正的域名。
      if (!n || n === '_' || n === 'localhost') continue
      if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(n) || /^\[?[0-9a-f:]+\]?$/i.test(n)) continue
      names.push(n)
    }
  }
  const rootMatch = block.match(/\broot\s+([^;]+);/)
  const root = rootMatch ? rootMatch[1].trim().replace(/^["']|["']$/g, '') : ''
  const ports = new Set()
  const proxyRe = /\bproxy_pass\s+([^;]+);/g
  while ((m = proxyRe.exec(block))) {
    const target = m[1].trim().replace(/^["']|["']$/g, '')
    const local = target.match(/^https?:\/\/(?:127\.0\.0\.1|localhost|0\.0\.0\.0|\[::1\])(?::(\d+))?(?:[/?#]|$)/i)
    if (!local) continue
    const port = local[1] ? parseInt(local[1], 10) : 80
    if (Number.isFinite(port)) ports.add(port)
  }
  return { names, root, ports: [...ports] }
}

/**
 * 读主配置及其 `include` 到的文件（只处理最后一段带 `*` 的简单通配，如 `sites/*.conf`）。
 * 注意：`sites/*.conf` 不会匹配 `xxx.conf.bak-*`（这些备份不是生效配置）。
 */
export async function collectConfFiles(confPath) {
  const confDir = path.dirname(confPath)
  let main
  try {
    main = await fs.readFile(confPath, 'utf8')
  } catch {
    return []
  }
  const files = [confPath]
  const includeRe = /^\s*include\s+([^;]+);/gm
  let m
  while ((m = includeRe.exec(stripComments(main)))) {
    const pattern = m[1].trim().replace(/^["']|["']$/g, '')
    const full = path.isAbsolute(pattern) ? pattern : path.resolve(confDir, pattern)
    const dir = path.dirname(full)
    const base = path.basename(full)
    if (!base.includes('*')) {
      files.push(full)
      continue
    }
    const re = new RegExp('^' + base.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$')
    let entries = []
    try {
      entries = await fs.readdir(dir)
    } catch {
      continue
    }
    for (const name of entries.sort()) {
      if (re.test(name)) files.push(path.join(dir, name))
    }
  }
  return files
}

/**
 * 建端口 → 站点候选列表的映射。
 * 一个端口可能对应多个站点（如 home / blog 都反代到 6002），所以 value 是数组，
 * 由 enrichPortsWithSites 结合项目目录再挑一个。
 */
export async function buildSiteMap(confPath) {
  const files = await collectConfFiles(confPath)
  const map = new Map()
  for (const f of files) {
    let text
    try {
      text = await fs.readFile(f, 'utf8')
    } catch {
      continue
    }
    for (const block of extractServerBlocks(text)) {
      const info = parseServerBlock(block)
      if (info.ports.length === 0) continue
      // 主域名取第一个非通配 server_name（通配如 *.x.cn 只做兜底）
      const primary = info.names.find(n => !n.includes('*')) || info.names[0] || ''
      for (const port of info.ports) {
        if (!map.has(port)) map.set(port, [])
        const list = map.get(port)
        if (!list.some(c => c.root === info.root && c.site === primary)) {
          list.push({ site: primary, names: info.names, root: info.root })
        }
      }
    }
  }
  return map
}

/**
 * 定位本机 nginx 主配置：`where/which nginx` 找到可执行文件，再 `nginx -V` 里的
 * `--conf-path=` 拿配置路径；相对路径按 nginx.exe 所在目录解析（本机 WinGet 包就是
 * `--prefix= --conf-path=conf/nginx.conf` 这种相对形态）。找不到返回空串。
 */
async function locateNginxConf() {
  let exe = ''
  try {
    const cmd = process.platform === 'win32' ? 'where' : 'which'
    const { stdout } = await execFileP(cmd, ['nginx'], { windowsHide: true, timeout: 3000 })
    exe = String(stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean)[0] || ''
  } catch {
    return ''
  }
  if (!exe) return ''
  let out = ''
  try {
    const r = await execFileP(exe, ['-V'], { windowsHide: true, timeout: 5000 })
    out = `${r.stdout || ''}\n${r.stderr || ''}`
  } catch (e) {
    // 有些构建打印完版本信息后以非 0 退出，输出在 error 对象里
    out = `${e?.stdout || ''}\n${e?.stderr || ''}`
  }
  const m = out.match(/--conf-path=([^\s'"]+)/)
  if (!m) return ''
  const confPath = m[1]
  return path.isAbsolute(confPath) ? confPath : path.resolve(path.dirname(exe), confPath)
}

export async function getSiteMap() {
  const now = Date.now()
  if (_siteMapCache && now - _siteMapCacheTime < SITE_MAP_TTL_MS) return _siteMapCache
  try {
    const confPath = await locateNginxConf()
    _siteMapCache = confPath ? await buildSiteMap(confPath) : new Map()
  } catch (e) {
    logger.warn(`[monitor] 解析本机 nginx 站点配置失败: ${e?.message || e}`)
    _siteMapCache = new Map()
  }
  _siteMapCacheTime = now
  return _siteMapCache
}

function normalizePath(p) {
  return String(p || '').replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase()
}

/**
 * 给端口条目补上 site / project 字段（不认识的端口原样返回，不新增空字段）。
 *   · site    —— nginx 反代该端口的站点主域名（如 todo.flowdash.cn）
 *   · project —— 站点 root 落在某个项目目录下时，对应项目名（取项目目录 basename）
 * 多站点同端口时优先挑 root 能对上项目目录的那一个，让「项目名」尽量有意义。
 * 只读本机配置/项目目录，不发任何网络请求。
 */
export function enrichPortsWithSites(ports, siteMap, projectDirs = []) {
  const dirs = (Array.isArray(projectDirs) ? projectDirs : [])
    .map(raw => {
      const cleaned = String(raw || '').replace(/[\\/]+$/, '')
      return { norm: normalizePath(cleaned), name: path.basename(cleaned) }
    })
    .filter(d => d.norm && d.name)
    // 长路径优先匹配：嵌套项目（a/b 与 a/b/c）时取更具体的那个
    .sort((a, b) => b.norm.length - a.norm.length)

  const matchProject = (root) => {
    const rn = normalizePath(root)
    if (!rn) return ''
    const hit = dirs.find(d => rn === d.norm || rn.startsWith(d.norm + '/'))
    return hit ? hit.name : ''
  }

  return (Array.isArray(ports) ? ports : []).map(p => {
    const candidates = siteMap && typeof siteMap.get === 'function' ? (siteMap.get(Number(p.localPort)) || []) : []
    if (candidates.length === 0) return p
    let chosen = candidates[0]
    let project = matchProject(chosen.root)
    for (const c of candidates) {
      const hit = matchProject(c.root)
      if (hit) {
        chosen = c
        project = hit
        break
      }
    }
    const site = chosen.site || ''
    if (!site && !project) return p
    return { ...p, site, project }
  })
}
