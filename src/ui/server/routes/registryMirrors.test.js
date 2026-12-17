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
// 镜像探测与选源回归测试（2026-11-29）
//
// 守住的契约：
//   1. 只选「确实有目标版本」的源——镜像滞后时不能因为快就装旧版；
//   2. 同等多源可用时选实测最快的；
//   3. 慢源不能拖住整个探测（提前收敛）；
//   4. 版本号以 npmjs 为准，镜像只在官方源不可达时兜底并标注非权威。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  joinRegistryUrl,
  formatSpeed,
  probeMirror,
  probeAllMirrors,
  sortProbeResults,
  resolveLatestVersion,
  MIRROR_CANDIDATES,
} from './registryMirrors.js'

const PKG = 'zen-gitsync'
const VER = '2.19.29'

const mirror = (id, registry) => ({ id, label: id, registry })

function jsonResponse(obj, status = 200) {
  return new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function tarballResponse(bytes = 512) {
  return new Response(new Uint8Array(bytes), { status: 206 })
}

/** 元数据成功 + tarball 可下载的源 */
function goodFetch(tarballUrl = `https://cdn.example.com/${PKG}-${VER}.tgz`) {
  return async (url) => {
    if (url.endsWith('.tgz')) return tarballResponse()
    return jsonResponse({ version: VER, dist: { tarball: tarballUrl } })
  }
}

// ── URL / 格式化 ─────────────────────────────────────────────────────

test('joinRegistryUrl: registry 有无结尾斜杠都能拼对', () => {
  assert.equal(
    joinRegistryUrl('https://registry.npmjs.org/', `${PKG}/latest`),
    'https://registry.npmjs.org/zen-gitsync/latest'
  )
  assert.equal(
    joinRegistryUrl('https://mirrors.cloud.tencent.com/npm', `${PKG}/${VER}`),
    'https://mirrors.cloud.tencent.com/npm/zen-gitsync/2.19.29'
  )
})

test('formatSpeed: KB/MB 分档，0 值不给假数字', () => {
  assert.equal(formatSpeed(0), '—')
  assert.equal(formatSpeed(null), '—')
  assert.equal(formatSpeed(88 * 1024), '88 KB/s')
  assert.equal(formatSpeed(1.92 * 1024 * 1024), '1.92 MB/s')
})

// ── probeMirror ─────────────────────────────────────────────────────

test('probeMirror: 有目标版本 → ok，且能解析相对 tarball 路径（华为云的实际行为）', async () => {
  const calls = []
  const fetchImpl = async (url) => {
    calls.push(url)
    if (url.endsWith('.tgz')) return tarballResponse()
    // 华为云返回的是 /zen-gitsync/-/... 这种站内绝对路径
    return jsonResponse({ version: VER, dist: { tarball: `/zen-gitsync/-/${PKG}-${VER}.tgz` } })
  }
  const r = await probeMirror(mirror('huawei', 'https://mirrors.huaweicloud.com/repository/npm'), {
    pkg: PKG,
    version: VER,
    fetchImpl,
    sampleBytes: 512,
  })
  assert.equal(r.ok, true)
  assert.equal(r.reason, 'OK')
  assert.equal(r.version, VER)
  assert.ok(r.speedBps > 0, '应算出正的速度')
  assert.equal(
    r.tarball,
    'https://mirrors.huaweicloud.com/zen-gitsync/-/zen-gitsync-2.19.29.tgz'
  )
  // 第一次请求 metadata，第二次请求 tarball
  assert.equal(calls.length, 2)
})

test('probeMirror: 404 → MISS（镜像还没同步这个版本）', async () => {
  const r = await probeMirror(mirror('npmmirror', 'https://registry.npmmirror.com/'), {
    pkg: PKG,
    version: VER,
    fetchImpl: async () => jsonResponse({ error: 'not found' }, 404),
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'MISS')
})

test('probeMirror: 超时 → TIMEOUT，不抛异常', async () => {
  const hangingFetch = (_url, init) =>
    new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    })
  const r = await probeMirror(mirror('npmjs', 'https://registry.npmjs.org/'), {
    pkg: PKG,
    version: VER,
    fetchImpl: hangingFetch,
    timeoutMs: 30,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'TIMEOUT')
})

test('probeMirror: 响应头已返回但 body 卡住 → 仍受总超时约束，判 TIMEOUT', async () => {
  const stalledFetch = (_url, init) => Promise.resolve({
    ok: true,
    status: 200,
    json: () => new Promise((_resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
      })
    }),
  })
  const t0 = Date.now()
  const r = await probeMirror(mirror('npmjs', 'https://registry.npmjs.org/'), {
    pkg: PKG,
    version: VER,
    fetchImpl: stalledFetch,
    timeoutMs: 30,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'TIMEOUT')
  assert.ok(Date.now() - t0 < 1000, '超时必须覆盖读 body，不能等它自然结束')
})

test('probeMirror: metadata 缺 dist.tarball → NO_TARBALL', async () => {
  const r = await probeMirror(mirror('x', 'https://x.example.com/'), {
    pkg: PKG,
    version: VER,
    fetchImpl: async () => jsonResponse({ version: VER }),
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'NO_TARBALL')
})

test('probeMirror: tarball 下载失败 → BAD_RESPONSE（不能当可用源）', async () => {
  const fetchImpl = async (url) => {
    if (url.endsWith('.tgz')) return new Response('', { status: 500 })
    return jsonResponse({ version: VER, dist: { tarball: `https://cdn.example.com/x.tgz` } })
  }
  const r = await probeMirror(mirror('x', 'https://x.example.com/'), {
    pkg: PKG,
    version: VER,
    fetchImpl,
    sampleBytes: 128,
  })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'BAD_RESPONSE')
})

test('probeMirror: 能下但极慢 → ok=true 且标 SLOW（上层据此不选它当首选）', async () => {
  // 1024 字节拖 100ms ≈ 10KB/s，远低于 50KB/s 的可用下限
  const slowFetch = async (url) => {
    if (url.endsWith('.tgz')) {
      await new Promise((r) => setTimeout(r, 100))
      return tarballResponse(1024)
    }
    return jsonResponse({ version: VER, dist: { tarball: 'https://cdn.example.com/x.tgz' } })
  }
  const r = await probeMirror(mirror('crawl', 'https://crawl.example.com/'), {
    pkg: PKG,
    version: VER,
    fetchImpl: slowFetch,
    sampleBytes: 1024,
  })
  assert.equal(r.ok, true, '能下就算可用，不能直接判定失败')
  assert.equal(r.slow, true)
  assert.equal(r.reason, 'SLOW')
  assert.ok(r.speedBps < 50 * 1024)
})

// ── 排序 / 提前收敛 ─────────────────────────────────────────────────

test('sortProbeResults: 可用优先，其次速度降序', () => {
  const sorted = sortProbeResults([
    { id: 'slow', ok: true, speedBps: 100 * 1024, metaMs: 100 },
    { id: 'dead', ok: false, reason: 'MISS' },
    { id: 'fast', ok: true, speedBps: 2 * 1024 * 1024, metaMs: 300 },
    { id: 'mid', ok: true, speedBps: 900 * 1024, metaMs: 50 },
  ])
  assert.deepEqual(sorted.map((x) => x.id), ['fast', 'mid', 'slow', 'dead'])
})

test('probeAllMirrors: 快源达标后立即返回，不等慢源超时', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('slow.example.com')) {
      await new Promise((r) => setTimeout(r, 400))
    }
    if (url.endsWith('.tgz')) return tarballResponse(512 * 1024)
    return jsonResponse({ version: VER, dist: { tarball: `https://cdn.example.com/x.tgz` } })
  }
  const t0 = Date.now()
  const { fast, all } = probeAllMirrors(
    [
      mirror('quick', 'https://quick.example.com/'),
      mirror('slow', 'https://slow.example.com/'),
    ],
    {
      pkg: PKG,
      version: VER,
      fetchImpl,
      sampleBytes: 512 * 1024,
      timeoutMs: 2000,
      // 测试里显式给阈值：mock 的耗时接近 0，速度换算不可控，不能依赖默认 800KB/s
      fastEnoughBps: 100 * 1024,
    }
  )
  const winner = await fast
  const fastAt = Date.now() - t0
  assert.equal(winner.id, 'quick')
  assert.ok(fastAt < 350, `应提前收敛，实际耗时 ${fastAt}ms`)

  const full = await all
  assert.equal(full.length, 2, '完整结果仍要收齐慢源')
  assert.equal(full[0].id, 'quick')
})

test('probeAllMirrors: 全部不可用时 fast 为 null，结果仍完整', async () => {
  const { fast, all } = probeAllMirrors(
    [mirror('a', 'https://a.example.com/'), mirror('b', 'https://b.example.com/')],
    {
      pkg: PKG,
      version: VER,
      fetchImpl: async () => jsonResponse({}, 404),
    }
  )
  assert.equal(await fast, null)
  const full = await all
  assert.equal(full.length, 2)
  assert.ok(full.every((x) => x.ok === false))
})

test('probeAllMirrors: 全部源都过慢时仍返回最快的那个（不空手而归）', async () => {
  // 两个源都只有 ~10KB/s，都标 SLOW，但仍应选出较快的一个去尝试。
  // 注意 tarball 要各自走不同域名，否则两个源共用一个 CDN mock，
  // 测出来的速度会一样，排序退化成比 metaMs（第一版测试就栽在这）。
  const fetchImpl = async (url) => {
    if (url.includes('cdn-a.example.com')) {
      await new Promise((r) => setTimeout(r, 200))
      return tarballResponse(1024)
    }
    if (url.includes('cdn-b.example.com')) {
      await new Promise((r) => setTimeout(r, 80))
      return tarballResponse(1024)
    }
    const host = url.includes('slower.example.com') ? 'cdn-a' : 'cdn-b'
    return jsonResponse({ version: VER, dist: { tarball: `https://${host}.example.com/x.tgz` } })
  }
  const { fast, all } = probeAllMirrors(
    [mirror('slower', 'https://slower.example.com/'), mirror('lessslow', 'https://lessslow.example.com/')],
    {
      pkg: PKG,
      version: VER,
      sampleBytes: 1024,
      timeoutMs: 2000,
      fetchImpl,
    }
  )
  const winner = await fast
  assert.ok(winner, '全慢也要给出一个候选，让上层尝试而不是直接报错')
  assert.equal(winner.id, 'lessslow', '应选相对快的那个')
  const full = await all
  assert.ok(full.every((x) => x.slow === true))
})

test('probeAllMirrors: onProbe 回调逐源上报，异常不影响结果', async () => {
  const seen = []
  const { all } = probeAllMirrors([mirror('a', 'https://a.example.com/')], {
    pkg: PKG,
    version: VER,
    fetchImpl: goodFetch(),
    sampleBytes: 512,
    onProbe: (r) => {
      seen.push(r.id)
      throw new Error('回调故意抛错')
    },
  })
  await all
  assert.deepEqual(seen, ['a'])
})

// ── resolveLatestVersion ────────────────────────────────────────────

test('resolveLatestVersion: 官方源可用时以其为准', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('npmjs.org')) return jsonResponse({ version: '2.19.29' })
    return jsonResponse({ version: '2.19.28' }) // 镜像滞后一版
  }
  const r = await resolveLatestVersion(MIRROR_CANDIDATES, { pkg: PKG, fetchImpl, timeoutMs: 1000 })
  assert.equal(r.version, '2.19.29')
  assert.equal(r.source, 'npmjs')
  assert.equal(r.authoritative, true)
})

test('resolveLatestVersion: 官方源不可达 → 镜像兜底取最高版，并标注非权威', async () => {
  const fetchImpl = async (url) => {
    if (url.includes('npmjs.org')) throw Object.assign(new Error('aborted'), { name: 'AbortError' })
    if (url.includes('npmmirror')) return jsonResponse({ version: '2.19.27' })
    return jsonResponse({ version: '2.19.28' })
  }
  const r = await resolveLatestVersion(MIRROR_CANDIDATES, { pkg: PKG, fetchImpl, timeoutMs: 1000 })
  assert.equal(r.version, '2.19.28', '应取镜像里最高的版本')
  assert.equal(r.source, 'tencent')
  assert.equal(r.authoritative, false, '镜像版本可能滞后，必须标注非权威')
})

test('resolveLatestVersion: 官方源 body 卡住也能被超时切断，不拖住镜像兜底', async () => {
  const fetchImpl = (url, init) => {
    if (url.includes('npmjs.org')) {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          reject(Object.assign(new Error('aborted'), { name: 'AbortError' }))
        })
      })
    }
    if (url.includes('npmmirror')) return Promise.resolve(jsonResponse({ version: '2.19.28' }))
    return Promise.reject(new Error('down'))
  }
  const t0 = Date.now()
  const r = await resolveLatestVersion(MIRROR_CANDIDATES, { pkg: PKG, fetchImpl, timeoutMs: 50 })
  assert.ok(Date.now() - t0 < 1000, `总耗时应受 timeoutMs 约束，实际 ${Date.now() - t0}ms`)
  assert.equal(r.version, '2.19.28')
  assert.equal(r.authoritative, false)
})

test('resolveLatestVersion: 全部失败 → version 为 null，不抛异常', async () => {
  const r = await resolveLatestVersion(MIRROR_CANDIDATES, {
    pkg: PKG,
    fetchImpl: async () => jsonResponse({}, 500),
    timeoutMs: 1000,
  })
  assert.equal(r.version, null)
  assert.equal(r.authoritative, false)
})
