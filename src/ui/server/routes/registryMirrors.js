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
// ── npm 镜像源探测与选优 ───────────────────────────────────────────────
//
// 自升级曾把 registry 写死成 https://registry.npmjs.org/，国内直连实测只有
// ~70 KB/s，9.8MB 的包要 144s；同一个包走 npmmirror 是 5.3s（27 倍差距）。
// 但镜像有同步延迟——刚 publish 的版本可能还没同步（实测 npmmirror 一度只到
// 2.19.28，2.19.29 的 tarball 直接 404）。所以「无条件走镜像」会把用户留在旧版，
// 「无条件走官方」又慢得离谱。
//
// 正确做法：升级前并行探测多个源，只采用「确实有目标版本」且「实测下载最快」的
// 那个；安装失败再按排名依次降级。探测本身也要花钱（每个源一次 metadata +
// 一次 512KB 采样），所以做了提前收敛：第一个跑到达标速度的源直接胜出，不必等
// 慢源超时。
//
// 2026-11-29 实测（本机，2.19.29）：
//   npmmirror  140ms / 0.90-1.02 MB/s   ← 通常胜出
//   腾讯云      748-863ms / 0.52-0.90 MB/s
//   华为云      180ms / 0.10 MB/s
//   npmjs 官方 4665-5947ms / 0.09-0.10 MB/s
//   阿里云 mirrors.aliyun.com/npm 对该包直接 404，已剔除候选

const USER_AGENT = 'zen-gitsync-app'

/** 单源 metadata 请求超时。慢源拖过这个时间就按 TIMEOUT 记为不可用。 */
const DEFAULT_TIMEOUT_MS = 6000

/** 测速采样量：512KB 足够拉开快慢差距，又不至于在慢源上耗太久。 */
const DEFAULT_SAMPLE_BYTES = 512 * 1024

/** 提前收敛阈值：某源实测达标就不用等其它源了。 */
const FAST_ENOUGH_BPS = 800 * 1024

/**
 * 可用下限：低于这个速度的源即使能下也视为"不可用"。
 * 实测过 1 KB/s 的源被选为最优 → 9.8MB 的包要装两小时，最后 ECONNRESET 卡了
 * 整整 5 分钟才失败。与其让用户等，不如把这类源标成 SLOW 直接跳过；
 * 只有当所有源都不达标时，才退回用它们里最快的那个（见 probeAllMirrors 的兜底）。
 */
const MIN_USABLE_BPS = 50 * 1024

/**
 * 候选源。顺序即"同等速度下的偏好"，但实际选择取决于探测结果。
 * 只收支持 `/<pkg>/latest` 轻量端点的源——全量 metadata 有几百 KB，探测本身就慢。
 */
export const MIRROR_CANDIDATES = [
  { id: 'npmmirror', label: 'npmmirror（淘宝）', registry: 'https://registry.npmmirror.com/' },
  { id: 'tencent', label: '腾讯云', registry: 'https://mirrors.cloud.tencent.com/npm/' },
  { id: 'huawei', label: '华为云', registry: 'https://mirrors.huaweicloud.com/repository/npm/' },
  { id: 'npmjs', label: 'npmjs 官方', registry: 'https://registry.npmjs.org/' },
]

/** 发布源：版本号以它为准，镜像只负责加速。 */
export const AUTHORITATIVE_MIRROR_ID = 'npmjs'

/** 拼 registry 路径。registry 有无结尾斜杠都要能工作。 */
export function joinRegistryUrl(registry, path) {
  const base = registry.endsWith('/') ? registry : `${registry}/`
  return new URL(path, base).href
}

/** 语义化版本比较：a > b → 1，a < b → -1，相等 → 0（只比前三段） */
function compareSemver(a, b) {
  const pa = String(a).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0)
  const pb = String(b).replace(/^v/, '').split('.').map((n) => parseInt(n, 10) || 0)
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) > (pb[i] || 0)) return 1
    if ((pa[i] || 0) < (pb[i] || 0)) return -1
  }
  return 0
}

/** 人类可读速度，用于升级日志 */
export function formatSpeed(bps) {
  if (!bps || bps <= 0) return '—'
  if (bps >= 1024 * 1024) return `${(bps / 1024 / 1024).toFixed(2)} MB/s`
  return `${Math.round(bps / 1024)} KB/s`
}

/**
 * 带超时的 GET JSON：超时覆盖「建连 + 响应头 + 读完 body」整条链路。
 * 之前只把 fetch 包在超时里、拿到响应头就清掉定时器，随后的 res.json() 没有上限——
 * 某个源发完响应头后卡住时，日志里 /api/app-version 会被拖到 16s+（实测）。
 * 定时器现在要等 body 解析完才清，abort 会同时中断还在读的响应流。
 */
async function fetchJsonWithTimeout(url, { timeoutMs, fetchImpl, headers = {} }) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url, { headers, signal: ac.signal, redirect: 'follow' })
    if (!res.ok) {
      // 丢弃 body，避免慢源继续占着连接
      try { await res.body?.cancel() } catch { /* 已结束/无 body，忽略 */ }
      return { ok: false, status: res.status, json: null }
    }
    const json = await res.json()
    return { ok: true, status: res.status, json }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * 采样测速：Range 请求只取前 sampleBytes 字节，读完立刻 cancel。
 * 服务器忽略 Range 返回 200 全量也没关系——读够 sampleBytes 就停。
 * 超时中断时保留已下载字节数，按"已下载 / 已耗时"估算，够判断快慢。
 */
async function measureSpeed(url, { sampleBytes, timeoutMs, fetchImpl }) {
  const ac = new AbortController()
  const timer = setTimeout(() => ac.abort(), timeoutMs)
  const t0 = Date.now()
  let bytes = 0
  try {
    const res = await fetchImpl(url, {
      headers: { Range: `bytes=0-${sampleBytes - 1}`, 'User-Agent': USER_AGENT },
      signal: ac.signal,
      redirect: 'follow',
    })
    if (!res.ok && res.status !== 206) return { bytes: 0, speedBps: 0 }
    if (res.body) {
      const reader = res.body.getReader()
      while (bytes < sampleBytes) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
      }
      try { await reader.cancel() } catch { /* 已读完，cancel 异常无所谓 */ }
    }
  } catch {
    // abort / 网络中断：用已读到的字节算速度
  } finally {
    clearTimeout(timer)
  }
  const secs = Math.max((Date.now() - t0) / 1000, 0.001)
  return { bytes, speedBps: bytes / secs }
}

/**
 * 探测单个源：是否有目标版本 + 实测下载速度。
 *
 * @returns {Promise<{
 *   id: string, label: string, registry: string,
 *   ok: boolean,
 *   reason: 'OK'|'MISS'|'TIMEOUT'|'NETWORK'|'HTTP'|'NO_TARBALL'|'BAD_RESPONSE',
 *   version?: string|null, metaMs?: number, speedBps?: number,
 *   tarball?: string|null, detail?: string
 * }>}
 */
export async function probeMirror(mirror, {
  pkg,
  version = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  sampleBytes = DEFAULT_SAMPLE_BYTES,
  fetchImpl = globalThis.fetch,
} = {}) {
  const base = { id: mirror.id, label: mirror.label, registry: mirror.registry }
  const path = version ? `${pkg}/${version}` : `${pkg}/latest`
  const metaUrl = joinRegistryUrl(mirror.registry, path)
  const t0 = Date.now()

  let meta
  let metaMs
  try {
    const resp = await fetchJsonWithTimeout(metaUrl, {
      timeoutMs,
      fetchImpl,
      headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
    })
    metaMs = Date.now() - t0
    if (resp.status === 404) {
      return { ...base, ok: false, reason: 'MISS', metaMs, detail: '无此版本' }
    }
    if (!resp.ok) {
      return { ...base, ok: false, reason: 'HTTP', metaMs, detail: `HTTP ${resp.status}` }
    }
    meta = resp.json
  } catch (err) {
    const metaMs2 = Date.now() - t0
    const isTimeout = err?.name === 'AbortError' || err?.name === 'TimeoutError'
    return {
      ...base,
      ok: false,
      reason: isTimeout ? 'TIMEOUT' : 'NETWORK',
      metaMs: metaMs2,
      detail: isTimeout ? '连接超时' : (err?.message || '网络错误'),
    }
  }

  if (!meta || !meta.dist || !meta.dist.tarball) {
    return { ...base, ok: false, reason: 'NO_TARBALL', metaMs, detail: '响应缺少 tarball 地址' }
  }

  // 华为云的 metadata 给的是相对路径（/zen-gitsync/-/...），必须按 registry 解析；
  // 直接当绝对 URL 用会抛错。
  let tarball
  try {
    tarball = new URL(meta.dist.tarball, mirror.registry).href
  } catch {
    return { ...base, ok: false, reason: 'NO_TARBALL', metaMs, detail: 'tarball 地址无法解析' }
  }

  const { bytes, speedBps } = await measureSpeed(tarball, { sampleBytes, timeoutMs, fetchImpl })
  if (!bytes) {
    return { ...base, ok: false, reason: 'BAD_RESPONSE', metaMs, tarball, detail: 'tarball 采样失败' }
  }
  // 能下但慢到没法用：仍然保留在结果里（全都不达标时要靠它兜底），
  // 只是标记出来，让上层别把它当首选。
  const slow = speedBps < MIN_USABLE_BPS
  return {
    ...base,
    ok: true,
    slow,
    reason: slow ? 'SLOW' : 'OK',
    version: meta.version || version || null,
    metaMs,
    speedBps,
    tarball,
  }
}

/** 排序：可用优先 → 速度降序 → metadata 时延升序 */
export function sortProbeResults(results) {
  return [...results].sort((a, b) => {
    if (a.ok !== b.ok) return a.ok ? -1 : 1
    if (a.ok && b.ok) {
      if (b.speedBps !== a.speedBps) return b.speedBps - a.speedBps
      return (a.metaMs || 0) - (b.metaMs || 0)
    }
    return 0
  })
}

/**
 * 并行探测全部源，返回两个视图：
 *   - fast: 第一个"可用且速度达标"的源（没有则等全部完成取最快的），用于尽快开工
 *   - all:  按速度排好序的完整结果，用于失败降级
 *
 * 提前收敛是关键：慢源（npmjs 常在 5s 上下）不该拖住本来 1s 就能定的事。
 */
export function probeAllMirrors(mirrors, {
  fastEnoughBps = FAST_ENOUGH_BPS,
  onProbe,
  ...probeOpts
} = {}) {
  const results = []
  let pending = mirrors.length
  let settled = false
  let resolveFast
  const fast = new Promise((r) => { resolveFast = r })
  const fireFast = (value) => {
    if (settled) return
    settled = true
    resolveFast(value)
  }

  const tasks = mirrors.map(async (mirror) => {
    let r
    try {
      r = await probeMirror(mirror, probeOpts)
    } catch (err) {
      r = {
        id: mirror.id,
        label: mirror.label,
        registry: mirror.registry,
        ok: false,
        reason: 'NETWORK',
        detail: err?.message || '探测异常',
      }
    }
    results.push(r)
    try { onProbe?.(r) } catch { /* 回调异常不影响探测 */ }
    if (r.ok && r.speedBps >= fastEnoughBps) fireFast(r)
    if (--pending === 0) {
      const usable = results.filter((x) => x.ok)
      fireFast(usable.length ? sortProbeResults(usable)[0] : null)
    }
    return r
  })

  const all = Promise.allSettled(tasks).then(() => sortProbeResults(results))
  return { fast, all }
}

/**
 * 解析"最新版本号"。
 * 版本号以发布源（npmjs）为准；镜像只用来在官方源不可达时兜底，此时返回
 * authoritative=false，调用方应知道这个版本可能滞后一版。
 */
export async function resolveLatestVersion(mirrors, {
  pkg,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  fetchImpl = globalThis.fetch,
} = {}) {
  const settled = await Promise.allSettled(
    mirrors.map(async (m) => {
      const url = joinRegistryUrl(m.registry, `${pkg}/latest`)
      const resp = await fetchJsonWithTimeout(url, {
        timeoutMs,
        fetchImpl,
        headers: { Accept: 'application/json', 'User-Agent': USER_AGENT },
      })
      if (!resp.ok) throw new Error(`HTTP ${resp.status}`)
      const j = resp.json
      if (!j || !j.version) throw new Error('响应缺少 version')
      return { id: m.id, label: m.label, version: j.version }
    })
  )

  const ok = settled
    .filter((s) => s.status === 'fulfilled')
    .map((s) => s.value)

  if (!ok.length) {
    return { version: null, source: null, authoritative: false, results: [] }
  }

  const auth = ok.find((x) => x.id === AUTHORITATIVE_MIRROR_ID)
  if (auth) {
    return { version: auth.version, source: auth.id, authoritative: true, results: ok }
  }

  // 官方源没拿到：退而用镜像里最高的版本（镜像可能滞后，故 authoritative=false）
  const best = ok.reduce((a, b) => (compareSemver(b.version, a.version) > 0 ? b : a))
  return { version: best.version, source: best.id, authoritative: false, results: ok }
}
