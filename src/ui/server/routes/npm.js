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
import express from 'express';
import logger from '../utils/logger.js'
import fs from 'fs/promises';
import fsSync from 'fs';
import path from 'path';
import os from 'os';
import { exec, spawn } from 'child_process';
import { fileURLToPath } from 'url';
import { getRegistryPath } from '../utils/instanceRegistry.js';
// 目录剪枝清单与 AI 侧共用一份；这里保留原名 IGNORED_DIRS，两处使用点不必改
import { SCAN_IGNORED_DIRS as IGNORED_DIRS } from '../../../utils/skipPatterns.js';
// 自升级选源：并行探测多个 npm 镜像，选「有目标版本且最快」的那个
import {
  MIRROR_CANDIDATES,
  probeAllMirrors,
  resolveLatestVersion,
  formatSpeed,
} from './registryMirrors.js'

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// 自升级操作的包名（探测、安装、手动命令三处共用）
export const PKG_NAME = 'zen-gitsync'

// ── 环境探测（模块级纯函数，便于单测）───────────────────────────────────
//
// 判定"要不要 sudo 才能全局装包"这件事，历史上翻过两次车：
//   ① 曾写成 `process.platform === 'win32'`：MSYS/Cygwin 的 Node 是伪 Unix 构建
//      (platform 报 'linux')，于是走进 Unix 分支去调 sudo —— 而 MSYS 自带的 sudo
//      只是个只会输出 "sudo: a password is required" 的桩程序，跟真实密码无关；
//   ② 只看 uid：真 Unix 的普通用户一律加 sudo。可 nvm / n / ~/.npm-global 这类
//      用户级 prefix 本来就归用户自己所有，`npm install -g` 完全写得进去，
//      凭空多出来的 sudo 只会撞上"需要密码"把升级卡死。
//
// 正确做法（对齐 npm 自身的思路）：
//   1. 不是真 Unix（win32 / MSYS / Cygwin）→ 永远不需要 sudo；
//   2. 是真 Unix 但已经是 root（uid 0，如装了 setuid 的 node）→ 不需要 sudo；
//   3. 真 Unix 普通用户，但全局 prefix 目录当前可写（nvm 等用户级安装）→ 不需要 sudo；
//   4. 其余（真 Unix 普通用户 + 系统级 prefix）→ 需要 sudo。

// 推导 npm 全局 prefix，等价于 `npm prefix -g`：
//   Unix / nvm / n / 官方安装器：<prefix>/bin/node   → <prefix>
//   Windows 官方安装器：          <prefix>\node.exe → <prefix>
// 用户显式配置优先（npm 会把 .npmrc 的 prefix 注入成 npm_config_prefix）。
export function detectGlobalPrefix({
  execPath = process.execPath,
  env = process.env,
  platform = process.platform,
} = {}) {
  const explicit = env.npm_config_prefix || env.PREFIX
  if (explicit) return explicit
  const binDir = path.dirname(execPath || '')
  if (!binDir || binDir === '.') return null
  if (platform !== 'win32' && path.basename(binDir).toLowerCase() === 'bin') {
    return path.dirname(binDir)
  }
  return binDir
}

// prefix 目录对当前进程可写 → `npm install -g` 无需提权。
// nvm / 用户级 prefix 是常态，系统级 /usr/local 则不可写。
export function isDirWritable(dir, {
  accessSync = fsSync.accessSync,
  W_OK = fsSync.constants.W_OK,
} = {}) {
  if (!dir) return false
  try {
    accessSync(dir, W_OK)
    return true
  } catch {
    return false
  }
}

export function needsSudo({
  platform = process.platform,
  env = process.env,
  getuid = process.getuid,
  // 可注入：prefix 目录路径 / 该目录是否可写（测试与"已知答案"场景用）
  prefix,
  writable,
} = {}) {
  // MSYS / Cygwin 会把这两个变量注入进程环境，是识别伪 Unix 最可靠的信号
  const isMsysLike = !!(env.MSYSTEM || env.CYGWIN)
  if (isMsysLike) return false
  if (platform === 'win32') return false
  if (typeof getuid === 'function') {
    try {
      if (getuid() === 0) return false
    } catch { /* getuid 在某些环境会抛，继续往下判 */ }
  }
  // 真 Unix 非 root：全局 prefix 若本就归当前用户（nvm 等），裸装即可，不要 sudo
  const dir = prefix !== undefined ? prefix : detectGlobalPrefix({ platform, env })
  const canWrite = writable !== undefined ? writable : isDirWritable(dir)
  return !canWrite
}

// 根据环境决定 npm 可执行文件名 / 是否需要 sudo / 是否要走 shell。
// npm 在 Windows 上是 .cmd 批处理，spawn 必须配合 shell:true 才能找到；
// MSYS 环境有 node 前缀里的 `npm`(sh shim)，直接 spawn 即可。
export function resolveUpgradeCommand(pkgArgs, opts) {
  const { platform = process.platform, env = process.env } = opts || {}
  const isMsysLike = !!(env.MSYSTEM || env.CYGWIN)
  const isWin = platform === 'win32'
  const sudo = needsSudo({ ...opts, platform, env })

  if (sudo) {
    // -n 非交互：免密则直接过，需要密码就立刻失败，不把 GUI 挂死在密码提示上
    return { cmd: 'sudo', args: ['-n', 'npm', ...pkgArgs], useShell: false, sudo }
  }
  if (isWin) {
    return { cmd: 'npm.cmd', args: pkgArgs, useShell: true, sudo }
  }
  // 包含 MSYS/Cygwin：用裸 npm，绝不碰 sudo
  return { cmd: 'npm', args: pkgArgs, useShell: false, sudo, isMsysLike }
}

export function registerNpmRoutes({
  app,
  getCurrentProjectPath,
  httpServer,
  stopPeer,
  startPeer
}) {
  // 标记是否有升级任务在跑（防并发）
  let activeUpgrade = false;
  // 标记是否有重启任务在跑（防并发）
  let activeRestart = false;
  // 自拉起重启相关常量
  const RESTART_TIMEOUT_MS = 15000;  // 子进程必须在此时间内注册到 instanceRegistry（Windows 冷启动偏慢）
  const REGISTRY_POLL_MS = 250;      // 轮询注册表文件间隔
  const EXIT_DELAY_MS = 100;         // 子进程就绪后给前端的最后缓冲时间

  // ========== 应用自升级相关 API ==========

  // 解析"自拉起"要 spawn 的入口绝对路径。
  // 优先 process.argv[1](开发态 server.js / 生产态 src/gitCommit.js 都是绝对路径),
  // 但 launch.json 的 backend 是 `node -e "...process.argv = [...]; require('./server.js')"`,
  // 这种篡改出来的 argv[1] 是相对路径 "server.js",不能直接 spawn。
  // 回退: 用 __dirname 推导 src/ui/server/index.js 的同级 server.js(仓库根)
  function resolveRestartEntry() {
    const arg = process.argv[1]
    if (arg && path.isAbsolute(arg) && fsSync.existsSync(arg)) {
      return { entry: arg, args: process.argv.slice(2) }
    }
    // 回退到仓库根的 server.js(开发态入口),保留原 PORT 等环境变量
    const fallback = path.resolve(__dirname, '../../../..', 'server.js')
    if (fsSync.existsSync(fallback)) {
      // 透传用户原始 argv[2..](--no-open 等);如果原 argv[1] 是 "server.js" 这类相对路径,
      // 用户大概率没传任何 args,所以空数组也合理
      const originalArgs = (arg && !path.isAbsolute(arg)) ? process.argv.slice(2) : []
      return { entry: fallback, args: originalArgs }
    }
    return null
  }

  // 环境探测 / 升级命令拼装 已提到模块顶部（见 import 之后的 needsSudo、resolveUpgradeCommand）

  // 当前安装的版本（从外层 package.json 读取）
  function getCurrentVersion() {
    try {
      // src/ui/server/routes/npm.js -> ../../../../package.json
      const pkgPath = path.resolve(__dirname, '../../../..', 'package.json')
      if (fsSync.existsSync(pkgPath)) {
        const pkg = JSON.parse(fsSync.readFileSync(pkgPath, 'utf8'))
        return pkg.version || '0.0.0'
      }
    } catch (err) {
      logger.error('读取本地 package.json 版本失败:', err)
    }
    return '0.0.0'
  }

  // 简单的 semver 比较：a > b 返回 1, a < b 返回 -1, 相等返回 0
  function compareSemver(a, b) {
    const pa = a.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0)
    const pb = b.replace(/^v/, '').split('.').map(n => parseInt(n, 10) || 0)
    for (let i = 0; i < 3; i++) {
      if ((pa[i] || 0) > (pb[i] || 0)) return 1
      if ((pa[i] || 0) < (pb[i] || 0)) return -1
    }
    return 0
  }

  // 缓存 npm registry latest 结果 10 分钟
  let latestVersionCache = { value: null, at: 0 }
  const LATEST_TTL_MS = 10 * 60 * 1000

  // 多源并发取最新版本号：单查 registry.npmjs.org 在国内常要 5s 以上甚至超时，
  // 而 npmmirror 140ms 就能给答案。版本号仍以 npmjs 为准（发布源），镜像只在
  // 官方源不可达时兜底——代价是可能滞后一版，所以 /api/app-version 的 hasUpdate
  // 判断要能接受这种情况（宁可晚一点提示，也不要把旧版当最新）。
  async function fetchLatestFromRegistry() {
    const { version } = await resolveLatestVersion(MIRROR_CANDIDATES, {
      pkg: PKG_NAME,
      timeoutMs: 5000,
    })
    if (!version) throw new Error('所有 registry 源均不可用')
    return version
  }

  async function getLatestVersion() {
    const now = Date.now()
    if (latestVersionCache.value && now - latestVersionCache.at < LATEST_TTL_MS) {
      return latestVersionCache.value
    }
    const v = await fetchLatestFromRegistry()
    latestVersionCache = { value: v, at: now }
    return v
  }

  // GET /api/app-version
  app.get('/api/app-version', async (_req, res) => {
    const current = getCurrentVersion()
    try {
      const latest = await getLatestVersion()
      const hasUpdate = !!latest && compareSemver(latest, current) > 0
      res.json({ success: true, current, latest, hasUpdate })
    } catch (err) {
      // 拉取失败时仍返回当前版本，前端据此决定是否显示升级按钮
      res.json({
        success: false,
        current,
        latest: null,
        hasUpdate: false,
        error: err.message
      })
    }
  })

  // POST /api/app-upgrade  - 流式 NDJSON: { type: 'stdout'|'stderr'|'done'|'error', ... }
  //
  // 不再写死 registry.npmjs.org：先并行探测多个镜像「有没有目标版本 + 实测多快」，
  // 选最快可用的源安装；装失败再按速度排名依次降级到下一个源。
  // 国内实测（2026-11-29，包 9.8MB）：官方源 0.09MB/s 需 144s，npmmirror 1MB/s 只需 5s。
  app.post('/api/app-upgrade', (req, res) => {
    // 防并发：同一时刻只允许一个升级任务
    if (activeUpgrade) {
      res.status(409).json({ success: false, error: '已有升级任务在进行中' })
      return
    }

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8')
    res.setHeader('Cache-Control', 'no-cache')
    res.setHeader('Connection', 'keep-alive')
    res.flushHeaders?.()

    // 客户端断开后 res.write 会抛 EPIPE。这里必须吞掉:
    // 异常若从 child.stdout 的 'data' 监听器冒泡出去,会变成 uncaughtException,
    // 命中 index.js 的 fatalExit → 整个 GUI 服务退出,而不仅仅是这一个请求失败。
    let clientClosed = false
    const send = (obj) => {
      if (clientClosed) return
      try {
        res.write(JSON.stringify(obj) + '\n')
      } catch {
        // res 已关闭,忽略
      }
    }
    const finish = () => { try { res.end() } catch { /* ignore */ } }

    activeUpgrade = send
    const cleanup = () => { activeUpgrade = null }

    // 当前正在跑的 npm 子进程，断连时要用它 kill
    let currentChild = null

    // 单次安装的硬上限。实测 npm 遇到 ECONNRESET 会自己重试很久（一次观测到 5 分钟），
    // 不设上限的话用户就干等着，明明换个源 5 秒就能装完。
    // 180s 留足余量：官方源 0.07MB/s 装 9.8MB 实测 144s，属正常范围。
    const INSTALL_TIMEOUT_MS = 180000

    /**
     * 单次安装尝试：spawn npm 并把输出透传给前端，resolve 退出码。
     * 超时被 kill 时 resolve -2（区别于 npm 自己的非零退出码）。
     * 升级命令按"运行环境"而非"操作系统名"决定要不要 sudo，并且真 Unix 上还要看
     * 全局 prefix 是否本就归当前用户（nvm / ~/.npm-global 等）——可写就裸装。
     * 详见 needsSudo / resolveUpgradeCommand 的注释。
     */
    const runInstall = (args) => new Promise((resolve) => {
      const { cmd, args: finalArgs, useShell } = resolveUpgradeCommand(args)
      let child
      try {
        child = spawn(cmd, finalArgs, {
          env: { ...process.env, FORCE_COLOR: '0' },
          windowsHide: true,
          // Windows 下调用 .cmd 必须 shell:true
          shell: useShell
        })
      } catch (err) {
        send({ type: 'error', message: `启动升级进程失败: ${err.message}` })
        resolve(-1)
        return
      }
      currentChild = child

      let timedOut = false
      const killer = setTimeout(() => {
        timedOut = true
        send({
          type: 'stderr',
          message: `\n⏱ 安装超过 ${INSTALL_TIMEOUT_MS / 1000}s 未完成，放弃这个源\n`
        })
        try { child.kill('SIGTERM') } catch { /* ignore */ }
        setTimeout(() => {
          try { child.kill('SIGKILL') } catch { /* ignore */ }
        }, 3000)
      }, INSTALL_TIMEOUT_MS)

      send({ type: 'stdout', message: `$ ${cmd} ${finalArgs.join(' ')}\n` })
      child.stdout.on('data', (buf) => send({ type: 'stdout', message: buf.toString() }))
      child.stderr.on('data', (buf) => send({ type: 'stderr', message: buf.toString() }))
      child.on('error', (err) => {
        send({ type: 'error', message: `升级进程错误: ${err.message}` })
      })
      child.on('close', (code) => {
        clearTimeout(killer)
        currentChild = null
        resolve(timedOut ? -2 : code)
      })
    })

    // 探测结果打印成一行：✓ 源名 · 速度 · 延迟 / ✗ 源名 · 原因
    const probeLine = (r) => {
      const detail = r.ok
        ? `${formatSpeed(r.speedBps)} · ${r.metaMs}ms${r.slow ? '（过慢）' : ''}`
        : (r.detail || r.reason)
      return `  ${r.ok ? '✓' : '✗'} ${r.label}  ${detail}\n`
    }

    // 安装开始后就不再打印迟到的探测结果，否则会插进 npm 输出里，日志顺序会很乱
    let probePhaseDone = false

    ;(async () => {
      // ── 1. 确定目标版本 ────────────────────────────────────────────
      // 前端点「升级到 2.19.29」时会把界面上显示的版本带过来，直接用它可以省掉
      // 一轮「问各源最新版是多少」的往返——npmjs 那次请求实测要 5-6s，是整条链上
      // 最慢的一环，而答案其实早就显示在用户眼前了。
      // 没有传（curl 直调、旧版前端）才回退到多源解析。
      const qVersion = typeof req.query?.version === 'string' ? req.query.version.trim() : ''
      const knownVersion = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(qVersion) ? qVersion : null

      let targetVersion = knownVersion
      if (targetVersion) {
        send({ type: 'stdout', message: `目标版本 ${targetVersion}，正在检测 ${MIRROR_CANDIDATES.length} 个 npm 源…\n` })
      } else {
        send({ type: 'stdout', message: `正在解析最新版本并检测 ${MIRROR_CANDIDATES.length} 个 npm 源…\n` })
        try {
          const latest = await resolveLatestVersion(MIRROR_CANDIDATES, {
            pkg: PKG_NAME,
            timeoutMs: 6000,
          })
          targetVersion = latest.version
          if (targetVersion && !latest.authoritative) {
            send({
              type: 'stdout',
              message: `  （npmjs 不可达，改用 ${latest.source} 报告的 ${targetVersion}，可能滞后一版）\n`
            })
          }
        } catch (err) {
          logger.warn('[app-upgrade] 解析最新版本失败:', err?.message || err)
        }
      }

      // ── 2. 并行探测各源：有没有这个版本 + 实测多快 ─────────────────────
      const { fast, all } = probeAllMirrors(MIRROR_CANDIDATES, {
        pkg: PKG_NAME,
        version: targetVersion,
        onProbe: (r) => {
          if (!probePhaseDone) send({ type: 'stdout', message: probeLine(r) })
        },
      })

      const winner = await fast
      probePhaseDone = true

      if (!winner) {
        // fast 为 null 时 all 必然已完成（没有一个源达标）
        const results = await all
        const hints = results.map((r) => `  ${r.label}: ${r.detail || r.reason}`).join('\n')
        send({
          type: 'stderr',
          message: `\n所有源都拿不到这个版本（刚发布时镜像可能还没同步）\n${hints}\n`
            + `\n请稍后重试，或手动执行：npm install -g ${PKG_NAME}${targetVersion ? '@' + targetVersion : ''}\n`
        })
        send({ type: 'done', code: -1 })
        finish()
        cleanup()
        return
      }

      send({
        type: 'stdout',
        message: `\n选用 ${winner.label}（${formatSpeed(winner.speedBps)}）`
          + (winner.slow ? ' —— 所有源都偏慢，先拿最快的这个试试' : '')
          + '\n'
      })

      const buildArgs = (m) => [
        'install', '-g',
        targetVersion ? `${PKG_NAME}@${targetVersion}` : PKG_NAME,
        '--registry', m.registry,
        // audit 会额外打一次 registry，国内慢网下能省几秒，升级场景没有意义
        '--no-audit', '--no-fund',
        // 网络抖动时 npm 默认会自己重试好几轮（观测到卡 5 分钟），
        // 与其死磕一个源，不如快速失败交给下一个源
        '--fetch-retries=1',
      ]

      // ── 3. 先试最快的源 ────────────────────────────────────────────
      let code = await runInstall(buildArgs(winner))
      if (code === 0) {
        send({ type: 'stdout', message: '\n✅ 升级完成，新版本已全局安装。\n' })
        // 清理缓存，强制下次重新拉 latest
        latestVersionCache = { value: null, at: 0 }
        send({ type: 'done', code: 0, mirror: winner.registry, version: targetVersion })
        finish()
        cleanup()
        return
      }

      // ── 4. 失败才等探测收尾，按速度降级到下一个源 ────────────────────
      const results = await all
      const rest = results.filter((r) => r.ok && r.id !== winner.id)
      // -2 是我们自己的超时 kill，别让用户看到"退出码 -2"这种费解的东西
      const failText = (m, c) => (c === -2
        ? `\n${m.label} 安装超时（${INSTALL_TIMEOUT_MS / 1000}s 未完成）\n`
        : `\n${m.label} 安装失败（退出码 ${c}）\n`)
      send({ type: 'stderr', message: failText(winner, code) })
      // 记住最后尝试的源，失败时前端据此给"带对源"的手动命令
      let lastMirror = winner.registry

      for (let i = 0; i < rest.length; i++) {
        if (clientClosed) return
        const m = rest[i]
        lastMirror = m.registry
        send({
          type: 'stdout',
          message: `\n── 换源重试（${i + 2}/${results.filter((r) => r.ok).length}）：${m.label} ──\n`
        })
        code = await runInstall(buildArgs(m))
        if (code === 0) {
          send({ type: 'stdout', message: '\n✅ 升级完成，新版本已全局安装。\n' })
          latestVersionCache = { value: null, at: 0 }
          send({ type: 'done', code: 0, mirror: m.registry, version: targetVersion })
          finish()
          cleanup()
          return
        }
        send({ type: 'stderr', message: failText(m, code) })
      }

      // ── 5. 所有源都失败：给可自救的手动命令 ──────────────────────────
      const { sudo } = resolveUpgradeCommand([])
      let hint = ''
      if (sudo) {
        // 只有真的走了 sudo 分支才提示提权；Windows / MSYS / root 都不该看到这句
        hint = '（提示：全局安装需要管理员权限，请用管理员权限重启 GUI 后再试，'
          + `或手动执行 npm install -g ${PKG_NAME}）`
      } else {
        // 无 sudo 仍失败：大概率是 npm prefix 目录无写权限，给出可自救的手动命令
        hint = `（提示：可手动执行 npm install -g ${PKG_NAME} 后重启 GUI；`
          + '若报 EACCES，请检查 npm prefix -g 目录的写权限）'
      }
      const why = code === -2 ? '安装超时' : `退出码 ${code}`
      send({ type: 'error', message: `\n升级失败（${why}）${hint ? ' ' + hint : ''}\n` })
      send({ type: 'done', code, mirror: lastMirror, version: targetVersion })
      finish()
      cleanup()
    })().catch((err) => {
      send({ type: 'error', message: `\n升级流程异常：${err?.message || err}\n` })
      send({ type: 'done', code: -1 })
      finish()
      cleanup()
    })

    // 客户端断连 → 主动 kill,防止孤儿 npm 进程;同时必须 cleanup(),
    // 否则 activeUpgrade 一直非 null,后续升级请求会永久返回 409。
    req.on('close', () => {
      if (clientClosed) return
      clientClosed = true
      const child = currentChild
      if (child && !child.killed) {
        try {
          child.kill('SIGTERM')
          setTimeout(() => {
            if (!child.killed) {
              try { child.kill('SIGKILL') } catch { /* ignore */ }
            }
          }, 2000)
        } catch (e) {
          logger.warn('[app-upgrade] 客户端断连后 kill 子进程失败:', e?.message || e)
        }
      }
      finish()
      cleanup()
    })
  })


  // 同步读取 instanceRegistry 文件并返回 Map<pid, entry>
  // npm.js 在自拉起重启场景下需要轮询此文件判断子进程是否已绑定端口
  function readRegistrySync(p) {
    const m = new Map();
    try {
      const raw = fsSync.readFileSync(p, 'utf-8');
      const obj = JSON.parse(raw);
      const instances = (obj && obj.instances) || {};
      for (const [pidStr, entry] of Object.entries(instances)) {
        const pid = Number(pidStr);
        if (Number.isFinite(pid) && entry && typeof entry === 'object') {
          m.set(pid, entry);
        }
      }
    } catch (_) {
      // 文件不存在或 JSON 损坏 → 返回空 Map，调用方按"还没注册"处理
    }
    return m;
  }

  // POST /api/app-restart  - 自拉起重启：spawn 当前进程入口 + 轮询 instanceRegistry
  //                           拿到子进程端口后通过 NDJSON 流告知前端；旧进程再退出
  app.post('/api/app-restart', (_req, res) => {
    if (activeRestart) {
      res.status(409).json({ success: false, error: '已有重启任务在进行中' });
      return;
    }
    activeRestart = true;

    res.setHeader('Content-Type', 'application/x-ndjson; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();

    const send = (obj) => { try { res.write(JSON.stringify(obj) + '\n') } catch (_) {} };
    const finish = () => { try { res.end() } catch (_) {} };
    const release = () => { activeRestart = false };

    // 1. 记录当前所有 instance,后续用"出现的新 pid"判定子进程
    const registryPath = getRegistryPath();
    const before = readRegistrySync(registryPath);
    const start = Date.now();
    const spawnAt = Date.now();

    // 2. 准备子进程 ready 信号文件 —— startServerOnAvailablePort 在 listen 成功后会写入
    //    （instanceRegistry 在 EPERM 环境下不可用,这是回退通道）
    const notifyPath = path.join(
      os.tmpdir(),
      `zen-gitsync-restart-${process.pid}-${Date.now()}.port`
    );
    try { fsSync.unlinkSync(notifyPath) } catch (_) {}  // 清掉旧同名文件

    const entryInfo = resolveRestartEntry();
    if (!entryInfo) {
      send({ type: 'error', message: '无法解析重启入口（process.argv[1] 既不是绝对路径,仓库根也没有 server.js）' });
      finish();
      release();
      return;
    }

    // 子进程 stdout/stderr 写到临时日志文件，便于诊断"cmd 闪退"
    const childLogFile = path.join(
      os.tmpdir(),
      `zen-gitsync-restart-${process.pid}-${Date.now()}.log`
    );
    let childLogFd;
    try {
      childLogFd = fsSync.openSync(childLogFile, 'a');
    } catch (err) {
      send({ type: 'error', message: `打开子进程日志文件失败: ${err?.message || err}` });
      finish();
      release();
      return;
    }

    // 固定端口死锁：旧进程占着端口等子进程就绪，而固定端口模式（hub --port）的
    // 子进程撞 EADDRINUSE 会直接退出，两边互等。所以 spawn 前先释放主监听和
    // peer 端口（close 只关监听 socket，本 NDJSON 响应是活跃连接，不受影响）；
    // 失败分支再绑回原端口恢复服务，保住"旧进程不退出、可手动刷新"的兜底。
    const savedAddr = httpServer.address();
    let listenerClosed = false;
    if (savedAddr) {
      listenerClosed = true;
      stopPeer();
      try { httpServer.close(); } catch (_) {}
      httpServer.closeIdleConnections?.();
    }

    let restored = false;
    const restoreListener = () => {
      if (!listenerClosed || restored) return;
      restored = true;
      const attempt = (tries) => {
        const onErr = () => {
          if (tries > 0) setTimeout(() => attempt(tries - 1), 300);
          else logger.warn('[app-restart] 恢复旧进程监听失败，请手动重启');
        };
        httpServer.once('error', onErr);
        try {
          httpServer.listen(savedAddr.port, savedAddr.address, () => {
            httpServer.removeListener('error', onErr);
            startPeer(savedAddr.port);
          });
        } catch (_) {
          httpServer.removeListener('error', onErr);
          onErr();
        }
      };
      attempt(10);
    };

    let child;
    try {
      // spawn 当前进程当时是怎么被 node 启的同一个入口（开发态 server.js / 生产态 gitCommit.js）
      // detached: true + stdio 指向日志文件 + child.unref() → Windows 上父进程 exit 不会带走子进程
      child = spawn(process.execPath, [entryInfo.entry, ...entryInfo.args], {
        detached: true,
        stdio: ['ignore', childLogFd, childLogFd],
        windowsHide: true,
        env: { ...process.env, ZEN_RESTART_NOTIFY_PATH: notifyPath }
      });
      child.unref();
    } catch (err) {
      send({ type: 'error', message: `拉起子进程失败: ${err?.message || err}` });
      restoreListener();
      try { fsSync.closeSync(childLogFd) } catch (_) {}
      try { fsSync.unlinkSync(notifyPath) } catch (_) {}
      try { fsSync.unlinkSync(childLogFile) } catch (_) {}
      finish();
      release();
      return;
    }

    send({ type: 'stdout', message: `[restart] 已在 PID ${child.pid} 拉起子进程 (${entryInfo.entry})，等待端口就绪…\n` });
    send({ type: 'stdout', message: `[restart] 子进程日志: ${childLogFile}\n` });

    // 监听子进程异常退出，避免"cmd 闪一下没了却没人知道为什么"
    let childDead = false;
    child.on('error', (err) => {
      if (childDead) return;
      childDead = true;
      send({ type: 'error', message: `子进程 spawn 失败: ${err?.message || err}` });
      restoreListener();
      try { fsSync.closeSync(childLogFd) } catch (_) {}
      try { fsSync.unlinkSync(notifyPath) } catch (_) {}
      finish();
      release();
    });
    child.on('exit', (code, signal) => {
      if (childDead) return;
      childDead = true;
      // 读子进程日志尾部，把崩溃原因推给前端
      let tail = '';
      try {
        const buf = fsSync.readFileSync(childLogFile, 'utf8');
        tail = buf.slice(-2000);
      } catch (_) {}
      send({
        type: 'error',
        message: `子进程提前退出 (code=${code} signal=${signal})${tail ? `\n--- 子进程日志尾部 ---\n${tail}` : ''}`
      });
      restoreListener();
      try { fsSync.closeSync(childLogFd) } catch (_) {}
      try { fsSync.unlinkSync(notifyPath) } catch (_) {}
      finish();
      release();
    });

    const poll = setInterval(() => {
      if (Date.now() - start > RESTART_TIMEOUT_MS) {
        clearInterval(poll);
        childDead = true;  // 阻止 exit 监听器再发一次 error，避免和 timeout 重复
        try { child.kill('SIGTERM') } catch (_) {}
        restoreListener();
        // 读子进程日志尾部，帮助诊断为啥超时
        let tail = '';
        try { tail = fsSync.readFileSync(childLogFile, 'utf8').slice(-2000) } catch (_) {}
        send({
          type: 'error',
          message: `子进程 ${RESTART_TIMEOUT_MS / 1000}s 内未就绪（未读到 ${notifyPath}），已 kill${tail ? `\n--- 子进程日志尾部 ---\n${tail}` : ''}`
        });
        send({ type: 'timeout' });
        finish();
        try { fsSync.closeSync(childLogFd) } catch (_) {}
        try { fsSync.unlinkSync(notifyPath) } catch (_) {}
        try { fsSync.unlinkSync(childLogFile) } catch (_) {}
        // 关键：超时分支旧进程不退出，用户仍可继续手动刷新页面
        release();
        return;
      }

      // 优先判定：子进程是否写了 notify 文件（最可靠,不走 instanceRegistry）
      let notifiedPort = null;
      try {
        const raw = fsSync.readFileSync(notifyPath, 'utf8').trim();
        const p = Number(raw);
        if (Number.isInteger(p) && p > 0 && p < 65536) notifiedPort = p;
      } catch (_) {}

      // 兜底：instanceRegistry 里出现的新 pid + port（用于没有 savePort 的环境）
      let registryPort = null;
      if (!notifiedPort) {
        const after = readRegistrySync(registryPath);
        for (const [pid, entry] of after) {
          if (
            !before.has(pid) &&
            Number.isInteger(entry.port) && entry.port > 0 &&
            (entry.lastHeartbeat ?? entry.startedAt ?? 0) >= spawnAt
          ) {
            registryPort = entry.port;
            break;
          }
        }
      }

      const newPort = notifiedPort ?? registryPort;
      if (newPort) {
        clearInterval(poll);
        childDead = true;  // 子进程已就绪，阻止 exit 监听器误报 error
        // 给 EXIT_DELAY_MS 让新进程稳定，再通知前端 + 旧进程退出
        setTimeout(() => {
          send({ type: 'ready', port: newPort });
          finish();
          try { fsSync.unlinkSync(notifyPath) } catch (_) {}
          try { fsSync.closeSync(childLogFd) } catch (_) {}
          // 成功分支不删 childLogFile：子进程仍可能往里写新日志，便于下次诊断；交给 OS 临时文件清理
          logger.info('[app-restart] 子进程已就绪，退出当前进程');
          process.exit(0);
        }, EXIT_DELAY_MS);
        return;
      }
    }, REGISTRY_POLL_MS);
  });


  // 读取 package.json 文件内容
  app.post('/api/read-package-json', express.json(), async (req, res) => {
    try {
      const { packageJsonPath } = req.body
      
      // 确定 package.json 的路径
      let pkgPath
      if (packageJsonPath && packageJsonPath.trim()) {
        pkgPath = path.isAbsolute(packageJsonPath) 
          ? packageJsonPath 
          : path.join(getCurrentProjectPath(), packageJsonPath)
      } else {
        pkgPath = path.join(getCurrentProjectPath(), 'package.json')
      }
      
      // 检查文件是否存在
      try {
        const stats = await fs.stat(pkgPath)
        if (stats.isDirectory()) {
          pkgPath = path.join(pkgPath, 'package.json')
        }
        await fs.access(pkgPath)
      } catch (err) {
        return res.status(404).json({ 
          success: false, 
          error: `未找到 package.json 文件: ${pkgPath}` 
        })
      }
      
      // 读取 package.json
      const pkgContent = await fs.readFile(pkgPath, 'utf8')
      const pkg = JSON.parse(pkgContent)
      
      res.json({ 
        success: true, 
        dependencies: pkg.dependencies || {},
        devDependencies: pkg.devDependencies || {},
        peerDependencies: pkg.peerDependencies || {},
        peerDependenciesMeta: pkg.peerDependenciesMeta || {},
        version: pkg.version
      })
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })
  
  // 版本号递增或依赖版本修改
  app.post('/api/version-bump', express.json(), async (req, res) => {
    try {
      const { bumpType, packageJsonPath, versionTarget, dependencyName, dependencyVersion, dependencyVersionBump, dependencyType, versionValue } = req.body
      
      // 确定 package.json 的路径
      let pkgPath
      if (packageJsonPath && packageJsonPath.trim()) {
        pkgPath = path.isAbsolute(packageJsonPath) 
          ? packageJsonPath 
          : path.join(getCurrentProjectPath(), packageJsonPath)
      } else {
        pkgPath = path.join(getCurrentProjectPath(), 'package.json')
      }
      
      // 检查文件是否存在（使用 Node.js 原生方法）
      try {
        await fs.access(pkgPath)
      } catch (err) {
        return res.status(404).json({ 
          success: false, 
          error: `未找到 package.json 文件: ${pkgPath}` 
        })
      }
      
      // 读取 package.json
      const pkgContent = await fs.readFile(pkgPath, 'utf8')
      const pkg = JSON.parse(pkgContent)
      
      // 判断是修改 version 还是 dependency
      if (versionTarget === 'dependency') {
        // 修改依赖版本
        const depType = dependencyType || 'dependencies'
        
        if (!pkg[depType]) {
          return res.status(400).json({ 
            success: false, 
            error: `package.json 中未找到 ${depType} 字段` 
          })
        }
        
        if (!pkg[depType][dependencyName]) {
          return res.status(400).json({ 
            success: false, 
            error: `在 ${depType} 中未找到依赖包: ${dependencyName}` 
          })
        }
        
        const oldVersion = pkg[depType][dependencyName]
        let newVersion
        
        // 判断是自动递增还是手动输入
        if (dependencyVersionBump) {
          // 自动递增模式：解析当前版本号并递增
          // 提取版本号中的数字部分（去除 ^, ~, >=, 等前缀）
          const versionMatch = oldVersion.match(/(\^|~|>=|>|<=|<)?(\d+\.\d+\.\d+)/)
          if (!versionMatch) {
            return res.status(400).json({ 
              success: false, 
              error: `无法解析版本号: ${oldVersion}，应为 x.y.z 格式（可带 ^, ~ 等前缀）` 
            })
          }
          
          const prefix = versionMatch[1] || ''
          const versionNumber = versionMatch[2]
          const versionParts = versionNumber.split('.').map(Number)
          
          if (versionParts.length !== 3 || versionParts.some(isNaN)) {
            return res.status(400).json({ 
              success: false, 
              error: `无效的版本号格式: ${versionNumber}` 
            })
          }
          
          // 根据类型递增版本号
          let [major, minor, patch] = versionParts
          if (dependencyVersionBump === 'major') {
            major += 1
            minor = 0
            patch = 0
          } else if (dependencyVersionBump === 'minor') {
            minor += 1
            patch = 0
          } else { // patch
            patch += 1
          }
          
          newVersion = `${prefix}${major}.${minor}.${patch}`
        } else {
          // 手动输入模式
          newVersion = dependencyVersion
        }
        
        pkg[depType][dependencyName] = newVersion
        
        // 写回 package.json（保持格式化）
        await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        
        res.json({ 
          success: true, 
          oldVersion, 
          newVersion,
          filePath: pkgPath,
          dependencyName,
          dependencyType: depType
        })
      } else {
        // 修改 version 字段
        if (!pkg.version) {
          return res.status(400).json({ 
            success: false, 
            error: 'package.json 中未找到 version 字段' 
          })
        }
        
        const oldVersion = pkg.version

        // 直接设置版本号（来自版本节点输入配置）
        const direct = typeof versionValue === 'string' ? versionValue.trim() : ''
        if (direct) {
          const versionParts = direct.split('.').map(Number)
          if (versionParts.length !== 3 || versionParts.some(isNaN)) {
            return res.status(400).json({
              success: false,
              error: `无效的版本号格式: ${direct}，应为 x.y.z 格式`
            })
          }

          pkg.version = direct
          await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')

          return res.json({
            success: true,
            oldVersion,
            newVersion: direct,
            filePath: pkgPath
          })
        }
        
        // 解析版本号
        const versionParts = oldVersion.split('.').map(Number)
        if (versionParts.length !== 3 || versionParts.some(isNaN)) {
          return res.status(400).json({ 
            success: false, 
            error: `无效的版本号格式: ${oldVersion}，应为 x.y.z 格式` 
          })
        }
        
        // 根据类型递增版本号
        let [major, minor, patch] = versionParts
        if (bumpType === 'major') {
          major += 1
          minor = 0
          patch = 0
        } else if (bumpType === 'minor') {
          minor += 1
          patch = 0
        } else { // patch
          patch += 1
        }
        
        const newVersion = `${major}.${minor}.${patch}`
        pkg.version = newVersion
        
        // 写回 package.json（保持格式化）
        await fs.writeFile(pkgPath, JSON.stringify(pkg, null, 2) + '\n', 'utf8')
        
        res.json({ 
          success: true, 
          oldVersion, 
          newVersion,
          filePath: pkgPath
        })
      }
    } catch (error) {
      res.status(500).json({ success: false, error: error.message })
    }
  })

  // ========== NPM 脚本管理相关 API ==========
  
  // 存储正在进行的扫描任务
  let currentScanAbortController = null;
  
  // 扫描项目目录及子目录下的所有package.json，并提取scripts
  app.get('/api/scan-npm-scripts', async (req, res) => {
    // 取消之前的扫描
    if (currentScanAbortController) {
      currentScanAbortController.aborted = true;
    }
    
    // 创建新的abort controller
    currentScanAbortController = { 
      aborted: false,
      abort() { this.aborted = true; }
    };
    const scanController = currentScanAbortController;
    try {
      const projectRoot = process.cwd();
      const packageJsons = [];
      const startTime = Date.now();
      
      
      // 目录剪枝清单见 src/utils/skipPatterns.js（与另一处扫描共用）
      
      // 优先扫描的子目录（monorepo常见结构）
      const PRIORITY_DIRS = ['packages', 'apps', 'libs', 'services', 'modules'];
      
      let scannedCount = 0;
      let skippedCount = 0;
      let fileReadCount = 0; // 统计实际读取的文件数量
      
      // 检查指定目录下是否有package.json
      async function checkPackageJson(dir) {
        if (scanController.aborted) return false;
        
        try {
          const packagePath = path.join(dir, 'package.json');
          
          // 先检查文件是否存在，避免不必要的读取
          try {
            await fs.access(packagePath);
          } catch {
            // 文件不存在，直接返回
            return false;
          }
          
          // 检查文件大小，避免读取异常大的文件
          const stats = await fs.stat(packagePath);
          const fileSizeMB = stats.size / (1024 * 1024);
          if (fileSizeMB > 1) {
            // package.json超过1MB是异常情况，跳过
            logger.info(`[NPM扫描] 跳过超大文件 (${fileSizeMB.toFixed(2)}MB): ${packagePath}`);
            return false;
          }
          
          fileReadCount++; // 只有文件存在且大小合理时才计数
          const content = await fs.readFile(packagePath, 'utf8');
          const packageData = JSON.parse(content);
          
          // 只有当scripts存在且至少有一个脚本时才添加
          if (packageData.scripts && Object.keys(packageData.scripts).length > 0) {
            const relativePath = path.relative(projectRoot, dir);
            packageJsons.push({
              path: dir,
              relativePath: relativePath || '.',
              name: packageData.name || path.basename(dir),
              scripts: packageData.scripts,
              version: packageData.version || '0.0.0',
              repository: packageData.repository
            });
            return true;
          }
        } catch (error) {
          // 文件不存在或解析失败，忽略
        }
        return false;
      }
      
      // 递归扫描目录，最大深度4层
      const MAX_DEPTH = 4;
      const MAX_DIRS_PER_LEVEL = 50; // 每层最多扫描50个子目录
      
      // 统计每层深度的扫描数量
      const depthStats = Array(MAX_DEPTH + 1).fill(0).map(() => ({ count: 0, time: 0 }));
      
      async function scanDirectory(dir, depth = 0) {
        if (scanController.aborted) return;
        if (depth > MAX_DEPTH) return;
        
        const depthStart = Date.now();
        scannedCount++;
        depthStats[depth].count++;
        
        // 检查当前目录的package.json
        await checkPackageJson(dir);
        
        // 如果已经达到最大深度，不再继续
        if (depth >= MAX_DEPTH) return;
        
        // 读取子目录
        try {
          if (scanController.aborted) return;
          
          const items = await fs.readdir(dir, { withFileTypes: true });
          const subDirs = [];
          
          // 收集所有子目录
          for (const item of items) {
            if (scanController.aborted) return;
            if (!item.isDirectory()) continue;
            
            const dirName = item.name;
            
            // 跳过忽略的目录
            if (IGNORED_DIRS.has(dirName) || dirName.startsWith('.')) {
              skippedCount++;
              continue;
            }
            
            subDirs.push(item);
          }
          
          // 限制每层扫描的子目录数量
          const dirsToScan = subDirs.slice(0, MAX_DIRS_PER_LEVEL);
          if (subDirs.length > MAX_DIRS_PER_LEVEL) {
            skippedCount += subDirs.length - MAX_DIRS_PER_LEVEL;
          }
          
          // 优先处理优先目录
          const priorityDirs = dirsToScan.filter(item => PRIORITY_DIRS.includes(item.name));
          const normalDirs = dirsToScan.filter(item => !PRIORITY_DIRS.includes(item.name));
          
          // 先扫描优先目录
          for (const item of priorityDirs) {
            if (scanController.aborted) return;
            const subDirPath = path.join(dir, item.name);
            await scanDirectory(subDirPath, depth + 1);
          }
          
          // 再扫描普通目录
          for (const item of normalDirs) {
            if (scanController.aborted) return;
            const subDirPath = path.join(dir, item.name);
            await scanDirectory(subDirPath, depth + 1);
          }
          
        } catch (error) {
          // 忽略无法访问的目录
        }
        
        // 记录该深度的耗时
        depthStats[depth].time += Date.now() - depthStart;
      }
      
      // 执行递归扫描
      const scanStart = Date.now();
      await scanDirectory(projectRoot, 0);
      
      // 扫描完成，清除abort controller
      if (currentScanAbortController === scanController) {
        currentScanAbortController = null;
      }
      
      const scanTime = Date.now() - startTime;
      
      if (scanController.aborted) {
        logger.info(`npm脚本扫描被取消，耗时${scanTime}ms`);
        return res.json({ 
          success: true, 
          packages: [],
          totalScripts: 0,
          cancelled: true
        });
      }
      
      // 输出每层深度的统计
      const depthInfo = depthStats
        .map((stat, depth) => stat.count > 0 ? `深度${depth}:${stat.count}个(${stat.time}ms)` : null)
        .filter(Boolean)
        .join(', ');
      
      
      res.json({ 
        success: true, 
        packages: packageJsons,
        totalScripts: packageJsons.reduce((sum, pkg) => sum + Object.keys(pkg.scripts).length, 0)
      });
    } catch (error) {
      logger.error('扫描npm脚本失败:', error);
      res.status(500).json({ 
        success: false, 
        error: `扫描npm脚本失败: ${error.message}` 
      });
    }
  });
  
  // 扫描项目目录下的所有package.json文件（用于版本管理）
  app.get('/api/scan-package-files', async (req, res) => {
    try {
      // 支持通过查询参数指定扫描目录，如果没有指定则使用当前工作目录
      const customDirectory = req.query.directory;
      const projectRoot = customDirectory || process.cwd();
      
      // 验证目录是否存在且可访问
      try {
        const stats = await fs.stat(projectRoot);
        if (!stats.isDirectory()) {
          return res.status(400).json({ 
            success: false, 
            error: '指定的路径不是一个有效的目录' 
          });
        }
      } catch (error) {
        return res.status(400).json({ 
          success: false, 
          error: `无法访问指定的目录: ${error.message}` 
        });
      }
      
      const packageFiles = [];
      const startTime = Date.now();
      
      // 目录剪枝清单见 src/utils/skipPatterns.js（与另一处扫描共用）
      
      let scannedCount = 0;
      let fileReadCount = 0;
      
      // 检查指定目录下是否有package.json
      async function checkPackageJson(dir) {
        try {
          const packagePath = path.join(dir, 'package.json');
          
          // 先检查文件是否存在
          try {
            await fs.access(packagePath);
          } catch {
            return false;
          }
          
          // 检查文件大小
          const stats = await fs.stat(packagePath);
          const fileSizeMB = stats.size / (1024 * 1024);
          if (fileSizeMB > 1) {
            return false;
          }
          
          fileReadCount++;
          const content = await fs.readFile(packagePath, 'utf8');
          const packageData = JSON.parse(content);
          
          // 添加所有有效的package.json文件（不仅仅是有scripts的）
          if (packageData.name || packageData.version) {
            const relativePath = path.relative(projectRoot, dir);
            packageFiles.push({
              path: dir,
              relativePath: relativePath || '.',
              name: packageData.name || path.basename(dir),
              version: packageData.version || '0.0.0',
              displayName: packageData.name ? `${packageData.name} (${packageData.version || '0.0.0'})` : `${path.basename(dir)} (${packageData.version || '0.0.0'})`,
              fullPath: packagePath
            });
            return true;
          }
        } catch (error) {
          // 文件不存在或解析失败，忽略
        }
        return false;
      }
      
      // 递归扫描目录，最大深度4层
      const MAX_DEPTH = 4;
      const MAX_DIRS_PER_LEVEL = 50;
      
      async function scanDirectory(dir, depth = 0) {
        if (depth > MAX_DEPTH) return;
        
        scannedCount++;
        
        // 检查当前目录的package.json
        await checkPackageJson(dir);
        
        // 如果已经达到最大深度，不再继续
        if (depth >= MAX_DEPTH) return;
        
        // 读取子目录
        try {
          const items = await fs.readdir(dir, { withFileTypes: true });
          const subDirs = [];
          
          // 收集所有子目录
          for (const item of items) {
            if (!item.isDirectory()) continue;
            
            const dirName = item.name;
            
            // 跳过忽略的目录
            if (IGNORED_DIRS.has(dirName) || dirName.startsWith('.')) {
              continue;
            }
            
            subDirs.push(item);
          }
          
          // 限制每层扫描的子目录数量
          const dirsToScan = subDirs.slice(0, MAX_DIRS_PER_LEVEL);
          
          // 递归扫描子目录
          for (const item of dirsToScan) {
            const subDirPath = path.join(dir, item.name);
            await scanDirectory(subDirPath, depth + 1);
          }
        } catch (error) {
          // 忽略无法读取的目录
        }
      }
      
      // 开始扫描
      await scanDirectory(projectRoot);
      
      const scanTime = Date.now() - startTime;
      
      res.json({ 
        success: true, 
        packages: packageFiles,
        scanTime,
        scannedCount,
        fileReadCount
      });
    } catch (error) {
      logger.error('扫描package.json文件失败:', error);
      res.status(500).json({ 
        success: false, 
        error: `扫描package.json文件失败: ${error.message}` 
      });
    }
  });
  
  // 在新终端中执行npm脚本
  app.post('/api/run-npm-script', async (req, res) => {
    try {
      const { packagePath, scriptName } = req.body;
      
      if (!packagePath || !scriptName) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数：packagePath 和 scriptName'
        });
      }
      
            logger.info(`执行npm脚本: ${scriptName} in ${packagePath}`);

      // SEC-INJ-5 防御:scriptName 严格白名单(只允许 package.json scripts key),
      // packagePath 规范化后必须存在,所有 spawn 走 argv 数组
      if (!/^[a-zA-Z0-9_:-]+$/.test(String(scriptName))) {
        return res.status(400).json({
          success: false,
          error: 'scriptName 只能包含字母数字下划线短横线冒号'
        });
      }
      const resolvedPkgPath = path.resolve(String(packagePath));
      let pkgStat;
      try {
        pkgStat = fsSync.statSync(resolvedPkgPath);
      } catch (e) {
        return res.status(404).json({
          success: false,
          error: `packagePath 目录不存在: ${resolvedPkgPath}`
        });
      }
      if (!pkgStat.isDirectory()) {
        return res.status(400).json({
          success: false,
          error: 'packagePath 必须是目录路径'
        });
      }

      const npmCommand = `npm run ${scriptName}`;
      const platform = process.platform;

      try {
        if (platform === 'win32') {
          // Windows: argv 数组启动 start "" /D path cmd /k npm run script
          spawn('cmd', ['/c', 'start', '', '/D', resolvedPkgPath, 'cmd', '/k', 'npm', 'run', String(scriptName)], {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
          }).unref();
        } else if (platform === 'darwin') {
          // macOS: 直接打开 Terminal.app 到目标目录(避免 osascript 字符串拼接)
          spawn('open', ['-a', 'Terminal', resolvedPkgPath], {
            detached: true,
            stdio: 'ignore'
          }).unref();
        } else {
          // Linux: gnome-terminal 数组模式,内部命令作为 bash 的 argv 元素
          spawn('gnome-terminal', [
            '--working-directory', resolvedPkgPath,
            '--', 'bash', '-c', `npm run ${String(scriptName)}; exec bash`,
          ], {
            detached: true,
            stdio: 'ignore'
          }).unref();
        }
      } catch (err) {
        logger.error('打开终端失败:', err);
      }

      // 只响应一次。原先这里连续调用了两次 res.json() → ERR_HTTP_HEADERS_SENT,
      // 且第二次还把未经校验的原始 packagePath 直接回给了前端。
      res.json({
        success: true,
        message: `已在新终端中执行: ${scriptName}`,
        command: npmCommand,
        path: resolvedPkgPath
      });
    } catch (error) {
      logger.error('执行npm脚本失败:', error);
      res.status(500).json({ 
        success: false, 
        error: `执行npm脚本失败: ${error.message}` 
      });
    }
  });

  // API: 更新npm版本号
  app.post('/api/update-npm-version', async (req, res) => {
    try {
      const { packagePath, versionType } = req.body;
      
      if (!packagePath || !versionType) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数: packagePath, versionType'
        });
      }

      // 确保路径指向package.json文件
      let packageJsonPath = path.resolve(packagePath);
      if (fsSync.existsSync(packageJsonPath) && fsSync.statSync(packageJsonPath).isDirectory()) {
        packageJsonPath = path.join(packageJsonPath, 'package.json');
      }
      
      // 检查文件是否存在
      if (!fsSync.existsSync(packageJsonPath)) {
        return res.status(404).json({
          success: false,
          error: '找不到package.json文件'
        });
      }

      // 读取package.json
      const packageJson = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8'));
      
      if (!packageJson.version) {
        return res.status(400).json({
          success: false,
          error: 'package.json中没有version字段'
        });
      }

      const oldVersion = packageJson.version;
      const versionParts = oldVersion.split('.').map(Number);
      
      // 根据类型增加版本号
      switch (versionType) {
        case 'major':
          versionParts[0]++;
          versionParts[1] = 0;
          versionParts[2] = 0;
          break;
        case 'minor':
          versionParts[1]++;
          versionParts[2] = 0;
          break;
        case 'patch':
          versionParts[2]++;
          break;
        default:
          return res.status(400).json({
            success: false,
            error: '无效的版本类型，必须是 major, minor 或 patch'
          });
      }

      const newVersion = versionParts.join('.');
      packageJson.version = newVersion;
      
      // 写回文件
      fsSync.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
      
      logger.info(`已更新npm版本号: ${oldVersion} → ${newVersion} (${packagePath})`);
      
      res.json({
        success: true,
        oldVersion,
        newVersion
      });
    } catch (error) {
      logger.error('更新版本号失败:', error);
      res.status(500).json({
        success: false,
        error: `更新版本号失败: ${error.message}`
      });
    }
  });

  // API: 添加npm脚本
  app.post('/api/add-npm-script', async (req, res) => {
    try {
      const { packagePath, scriptName, scriptCommand } = req.body;
      
      if (!packagePath || !scriptName || !scriptCommand) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数: packagePath, scriptName, scriptCommand'
        });
      }

      // 确保路径指向package.json文件
      let packageJsonPath = path.resolve(packagePath);
      if (fsSync.existsSync(packageJsonPath) && fsSync.statSync(packageJsonPath).isDirectory()) {
        packageJsonPath = path.join(packageJsonPath, 'package.json');
      }
      
      // 检查文件是否存在
      if (!fsSync.existsSync(packageJsonPath)) {
        return res.status(404).json({
          success: false,
          error: '找不到package.json文件'
        });
      }
      
      // 读取package.json
      const packageJson = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8'));
      
      // 确保scripts对象存在
      if (!packageJson.scripts) {
        packageJson.scripts = {};
      }
      
      // 检查脚本是否已存在
      if (packageJson.scripts[scriptName]) {
        return res.status(400).json({
          success: false,
          error: `脚本 "${scriptName}" 已存在`
        });
      }
      
      // 添加脚本
      packageJson.scripts[scriptName] = scriptCommand;
      
      // 写回文件（保持格式化）
      fsSync.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
      
      logger.info(`已添加npm脚本: ${scriptName} = ${scriptCommand} (${packagePath})`);
      
      res.json({
        success: true,
        scriptName,
        scriptCommand
      });
    } catch (error) {
      logger.error('添加npm脚本失败:', error);
      res.status(500).json({
        success: false,
        error: `添加npm脚本失败: ${error.message}`
      });
    }
  });

  // API: 更新npm脚本
  app.post('/api/update-npm-script', async (req, res) => {
    try {
      const { packagePath, scriptName, scriptCommand, oldScriptName } = req.body;
      
      if (!packagePath || !scriptName || !scriptCommand) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数: packagePath, scriptName, scriptCommand'
        });
      }

      // 确保路径指向package.json文件
      let packageJsonPath = path.resolve(packagePath);
      if (fsSync.existsSync(packageJsonPath) && fsSync.statSync(packageJsonPath).isDirectory()) {
        packageJsonPath = path.join(packageJsonPath, 'package.json');
      }
      
      // 检查文件是否存在
      if (!fsSync.existsSync(packageJsonPath)) {
        return res.status(404).json({
          success: false,
          error: '找不到package.json文件'
        });
      }

      // 读取package.json
      const packageJson = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8'));
      
      // 确保scripts对象存在
      if (!packageJson.scripts) {
        packageJson.scripts = {};
      }

      // 如果改了脚本名称，删除旧的
      if (oldScriptName && oldScriptName !== scriptName) {
        delete packageJson.scripts[oldScriptName];
      }

      // 更新脚本
      packageJson.scripts[scriptName] = scriptCommand;
      
      // 写回文件
      fsSync.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
      
      logger.info(`已更新npm脚本: ${scriptName} = ${scriptCommand} (${packagePath})`);
      
      res.json({
        success: true,
        scriptName,
        scriptCommand
      });
    } catch (error) {
      logger.error('更新npm脚本失败:', error);
      res.status(500).json({
        success: false,
        error: `更新npm脚本失败: ${error.message}`
      });
    }
  });

  // API: 删除npm脚本
  app.post('/api/delete-npm-script', async (req, res) => {
    try {
      const { packagePath, scriptName } = req.body;
      
      if (!packagePath || !scriptName) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数: packagePath, scriptName'
        });
      }

      // 确保路径指向package.json文件
      let packageJsonPath = path.resolve(packagePath);
      if (fsSync.existsSync(packageJsonPath) && fsSync.statSync(packageJsonPath).isDirectory()) {
        packageJsonPath = path.join(packageJsonPath, 'package.json');
      }
      
      // 检查文件是否存在
      if (!fsSync.existsSync(packageJsonPath)) {
        return res.status(404).json({
          success: false,
          error: '找不到package.json文件'
        });
      }

      // 读取package.json
      const packageJson = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8'));
      
      // 检查scripts对象和脚本是否存在
      if (!packageJson.scripts || !packageJson.scripts[scriptName]) {
        return res.status(404).json({
          success: false,
          error: `脚本 "${scriptName}" 不存在`
        });
      }

      // 删除脚本
      delete packageJson.scripts[scriptName];
      
      // 写回文件
      fsSync.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
      
      logger.info(`已删除npm脚本: ${scriptName} (${packagePath})`);
      
      res.json({
        success: true,
        scriptName
      });
    } catch (error) {
      logger.error('删除npm脚本失败:', error);
      res.status(500).json({
        success: false,
        error: `删除npm脚本失败: ${error.message}`
      });
    }
  });

  // API: 置顶npm脚本
  app.post('/api/pin-npm-script', async (req, res) => {
    try {
      const { packagePath, scriptName } = req.body;
      
      if (!packagePath || !scriptName) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数: packagePath, scriptName'
        });
      }

      // 确保路径指向package.json文件
      let packageJsonPath = path.resolve(packagePath);
      if (fsSync.existsSync(packageJsonPath) && fsSync.statSync(packageJsonPath).isDirectory()) {
        packageJsonPath = path.join(packageJsonPath, 'package.json');
      }
      
      // 检查文件是否存在
      if (!fsSync.existsSync(packageJsonPath)) {
        return res.status(404).json({
          success: false,
          error: '找不到package.json文件'
        });
      }

      // 读取package.json
      const packageJson = JSON.parse(fsSync.readFileSync(packageJsonPath, 'utf8'));
      
      // 检查scripts对象和脚本是否存在
      if (!packageJson.scripts || !packageJson.scripts[scriptName]) {
        return res.status(404).json({
          success: false,
          error: `脚本 "${scriptName}" 不存在`
        });
      }

      // 保存要置顶的脚本内容
      const scriptCommand = packageJson.scripts[scriptName];
      
      // 删除该脚本
      delete packageJson.scripts[scriptName];
      
      // 创建新的scripts对象，将置顶脚本放在最前面
      const newScripts = {
        [scriptName]: scriptCommand,
        ...packageJson.scripts
      };
      
      packageJson.scripts = newScripts;
      
      // 写回文件
      fsSync.writeFileSync(packageJsonPath, JSON.stringify(packageJson, null, 2) + '\n', 'utf8');
      
      logger.info(`已置顶npm脚本: ${scriptName} (${packagePath})`);
      
      res.json({
        success: true,
        scriptName
      });
    } catch (error) {
      logger.error('置顶npm脚本失败:', error);
      res.status(500).json({
        success: false,
        error: `置顶npm脚本失败: ${error.message}`
      });
    }
  });
}
