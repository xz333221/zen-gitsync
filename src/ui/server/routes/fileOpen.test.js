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
// findDshExecutable 回归测试(2026-09-05)
// 旧实现只查 %APPDATA%\npm + npm prefix -g,在 nvm4w 用户(全局包在
// C:\nvm4w\nodejs\) 上"未安装"误报。改用 where.exe dsh 优先后,这里守住
// "返回的路径必须真实存在"这条契约。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import { fetchLatestVersion, findCodeArtsExecutable, findDshExecutable, getToolInstallers, parseVersionOutput, registerFileOpenRoutes } from './fileOpen.js'

// ── parseVersionOutput(版本号采集,2026-09-05 check-tools 增强)────────────

test('parseVersionOutput: 各工具的 --version 输出都能提取 semver', () => {
  assert.equal(parseVersionOutput('0.1.1-rc.2\n'), '0.1.1-rc.2')               // dsh(带 prerelease)
  assert.equal(parseVersionOutput('1.0.60 (Claude Code)'), '1.0.60')           // claude
  assert.equal(parseVersionOutput('1.92.0 abc123def (commit)\n'), '1.92.0')    // vscode
  assert.equal(parseVersionOutput('opencode 0.1.30\n'), '0.1.30')              // opencode 前缀
  assert.equal(parseVersionOutput('codex-cli 0.9.2+build.1'), '0.9.2+build.1') // build 元数据
})

test('parseVersionOutput: 边界输入返回 null', () => {
  assert.equal(parseVersionOutput(''), null)
  assert.equal(parseVersionOutput(null), null)
  assert.equal(parseVersionOutput(undefined), null)
  assert.equal(parseVersionOutput('no version here'), null)
  // 多段数字但不是 semver(如日期 2026.09.05 会被提取——可接受,总比没有强)
  assert.ok(parseVersionOutput('version: 2.16.42\nsomething 1.0.0').startsWith('2.16.42'))
})

test('findDshExecutable: Windows 上返回 string 或 null,且非 null 时路径必须存在', async () => {
  const result = await findDshExecutable()
  if (process.platform !== 'win32') {
    // 非 win32 平台走 commandExists('dsh') 路径:要么是 'dsh'(which 命中),
    // 要么是 null。不强求特定值,只断言类型。
    assert.ok(result === null || typeof result === 'string')
    return
  }
  if (result !== null) {
    assert.equal(typeof result, 'string')
    // 核心契约:返回的路径必须真实存在且是文件。
    // 这正是这次修复要解决的:不允许再出现"返回看似合法但 fs.stat 不到的路径"
    // (旧实现里 APPDATA/npm/dsh.cmd + npm prefix -g 拼出的废地址都是 fs.stat 不到的)。
    const stat = await fs.stat(result)
    assert.equal(stat.isFile(), true, `${result} 不是文件`)
  }
})

// ── 工具升级(updateCommand)──────────────────────────────────────────
// 2026-09-05 新增:右键工具 → 更新。install 与 update 命令动词不同
// (npm @latest / winget upgrade / brew upgrade / snap refresh / kimi 脚本重跑)。

test('getToolInstallers: npm 包工具的升级变体带 @latest', () => {
  const installers = getToolInstallers('win32', () => true)
  for (const tool of ['claude', 'codex', 'opencode', 'codebuddy', 'pi', 'dsh']) {
    const inst = installers[tool]
    assert.match(inst.updateCommand, /@latest$/, `${tool}.updateCommand 应带 @latest`)
    assert.ok(inst.updateExecutable, `${tool}.updateExecutable 缺失`)
    assert.ok(
      inst.updateArgs.at(-1).endsWith('@latest'),
      `${tool}.updateArgs 最后一项应带 @latest`,
    )
    // 安装命令不被升级字段污染
    assert.doesNotMatch(inst.command, /@latest/, `${tool}.command 不应带 @latest`)
  }
})

test('getToolInstallers: codearts 只给手动安装卡片（没有 npm 包，不提供一键安装）', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const inst = getToolInstallers(platform, () => true).codearts
    // 缺这条时前端弹窗会一直停在「正在获取安装方式」（2026-10-25 实测）
    assert.ok(inst, `${platform} 缺 codearts 安装信息`)
    // 官方只有 PowerShell / bash 安装脚本，代跑等于把远程脚本塞进用户终端
    assert.equal(inst.supported, false)
    assert.equal(inst.packageManager, 'official-script')
    assert.match(inst.command, /codearts\/cli_tui\/install_script\/install\.(ps1|sh)/)
    assert.equal(inst.docsUrl, 'https://codearts.huaweicloud.com/download.html')
    // 没有升级变体：升级靠它自己的 `codearts upgrade`
    assert.equal(inst.updateCommand, undefined)
  }
})

test('findCodeArtsExecutable: 按安装位置硬找，不依赖当前进程的 PATH', async () => {
  const os = await import('node:os')
  const path = await import('node:path')
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-codearts-inst-'))
  const binDir = path.join(home, '.codeartsdoer', 'installers')
  await fs.mkdir(binDir, { recursive: true })
  const shim = path.join(binDir, 'codearts.cmd')
  await fs.writeFile(shim, '@echo off\r\n')

  const prev = process.env.USERPROFILE
  process.env.USERPROFILE = home
  try {
    // 关键契约：安装脚本只改了**用户 PATH**，已运行的进程看不到 —— 必须硬找成功，
    // 否则界面永远显示「未安装」，用户重启前怎么点都修复不了（2026-10-25 实测）
    if (process.platform === 'win32') {
      assert.equal(await findCodeArtsExecutable(), shim)
    }
  } finally {
    if (prev === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = prev
  }
})

test('getToolInstallers: 各平台 vscode 升级用各自的 upgrade 动词', () => {
  const win = getToolInstallers('win32', () => true)
  assert.match(win.vscode.updateCommand, /^winget upgrade/)
  assert.deepEqual(win.vscode.updateArgs.slice(0, 2), ['upgrade', '--id'])

  const mac = getToolInstallers('darwin', () => true)
  assert.match(mac.vscode.updateCommand, /^brew upgrade/)

  const linux = getToolInstallers('linux', () => true)
  assert.match(linux.vscode.updateCommand, /^sudo snap refresh/)
})

test('getToolInstallers: kimi 升级复用幂等脚本,zcode 不支持一键升级', () => {
  const installers = getToolInstallers('win32', () => true)
  assert.equal(installers.kimi.updateKind, 'script')
  assert.match(installers.kimi.updateCommand, /install\.ps1/)
  // zcode 是桌面应用,updateCommand 必须为空 → /api/update-tool 对它返回 400
  assert.equal(installers.zcode.updateCommand, undefined)
})

test('getToolInstallers: mcode 一键安装跑官方脚本,升级复用同一条幂等脚本', () => {
  for (const platform of ['win32', 'darwin', 'linux']) {
    const inst = getToolInstallers(platform, () => true).mcode
    assert.ok(inst, `${platform} 缺 mcode 安装信息`)
    assert.equal(inst.supported, true, 'mcode 应提供一键安装按钮')
    assert.equal(inst.kind, 'script')
    assert.match(inst.command, /filecdn\.minimax\.chat\/public\/install\.(ps1|sh)/)
    // 升级走同一条脚本:脚本自己 Resolve-InstallAction(fresh/update/repair/current)
    assert.equal(inst.updateKind, 'script')
    assert.equal(inst.updateCommand, inst.command)
    // win32 必须给 executionCommand(编码后喂 powershell -EncodedCommand,绕开 cmd 截获管道符)
    if (platform === 'win32') {
      assert.match(inst.executionCommand, /Invoke-RestMethod .*install\.ps1.*Invoke-Expression/)
      // 两处实测坑(2026-12-12),顺序不能反:
      // 1) System32 的 bsdtar 必须排在 Git 的 GNU tar 前面(否则解 SQLite 资产必失败)
      // 2) 脚本失败时 exit 1 会关掉我们的窗口 → 必须放子进程跑,外层等回车
      assert.match(inst.executionCommand, /System32.*powershell\.exe .*-Command.*Read-Host/)
      assert.equal(inst.updateExecutionCommand, inst.executionCommand)
    } else {
      assert.equal(inst.executionCommand, undefined)
    }
  }
})

test('update-tool 路由: zcode(无 updateCommand)返回 400 且不启动任何进程', async () => {
  // zcode 的 400 在 launchToolInstaller 之前抛出,本测试不会真的打开终端窗口。
  const routes = new Map()
  const app = {
    get(path, handler) { routes.set(`GET ${path}`, handler) },
    post(path, handler) { routes.set(`POST ${path}`, handler) },
  }
  registerFileOpenRoutes({ app })
  const handler = routes.get('POST /api/update-tool')
  assert.ok(handler, 'POST /api/update-tool 路由未注册')

  let statusCode = 200
  let payload = null
  const res = {
    status(code) { statusCode = code; return this },
    json(value) { payload = value; return this },
  }
  await handler({ method: 'POST', path: '/api/update-tool', body: { tool: 'zcode' } }, res, () => {})

  assert.equal(statusCode, 400)
  assert.equal(payload.success, false)
  assert.match(payload.error, /不支持一键更新|桌面应用/)
})

test('update-tool 路由: 未知工具 id 返回 400', async () => {
  const routes = new Map()
  const app = {
    get(path, handler) { routes.set(`GET ${path}`, handler) },
    post(path, handler) { routes.set(`POST ${path}`, handler) },
  }
  registerFileOpenRoutes({ app })
  const handler = routes.get('POST /api/update-tool')

  let statusCode = 200
  let payload = null
  const res = {
    status(code) { statusCode = code; return this },
    json(value) { payload = value; return this },
  }
  await handler({ method: 'POST', path: '/api/update-tool', body: { tool: 'not-a-tool' } }, res, () => {})

  assert.equal(statusCode, 400)
  assert.equal(payload.success, false)
})

// ── fetchLatestVersion / latest-tool-versions(2026-09-05 更新菜单「当前→最新」)──

test('fetchLatestVersion: 非法包名直接返回 null,不发请求', async () => {
  let fetchCalls = 0
  const fakeFetch = async () => { fetchCalls++; return { ok: true, json: async () => ({ version: '1.0.0' }) } }
  assert.equal(await fetchLatestVersion(''), null)
  assert.equal(await fetchLatestVersion(null), null)
  assert.equal(await fetchLatestVersion('bad pkg name with spaces'), null)
  assert.equal(await fetchLatestVersion('../etc/passwd'), null)
  assert.equal(fetchCalls, 0, '非法包名不应触发任何网络请求')
})

test('fetchLatestVersion: 命中 registry 返回 version;非 200 / 抛异常 / 字段缺失都降级为 null', async () => {
  const okFetch = async () => ({ ok: true, json: async () => ({ version: '2.3.4' }) })
  assert.equal(await fetchLatestVersion('opencode-ai', { fetchImpl: okFetch }), '2.3.4')

  const notOkFetch = async () => ({ ok: false, json: async () => ({}) })
  assert.equal(await fetchLatestVersion('opencode-ai', { fetchImpl: notOkFetch }), null)

  const throwFetch = async () => { throw new Error('network down') }
  assert.equal(await fetchLatestVersion('opencode-ai', { fetchImpl: throwFetch }), null)

  const missingFieldFetch = async () => ({ ok: true, json: async () => ({ name: 'opencode-ai' }) })
  assert.equal(await fetchLatestVersion('opencode-ai', { fetchImpl: missingFieldFetch }), null)
})

test('latest-tool-versions 路由: tools 非数组 / 含未知工具 → 400,且不发请求', async () => {
  const routes = new Map()
  const app = {
    get(path, handler) { routes.set(`GET ${path}`, handler) },
    post(path, handler) { routes.set(`POST ${path}`, handler) },
  }
  registerFileOpenRoutes({ app })
  const handler = routes.get('POST /api/latest-tool-versions')
  assert.ok(handler, 'POST /api/latest-tool-versions 路由未注册')

  const makeRes = () => {
    let statusCode = 200
    let payload = null
    return {
      res: { status(code) { statusCode = code; return this }, json(value) { payload = value; return this } },
      get status() { return statusCode },
      get payload() { return payload },
    }
  }

  let ctx = makeRes()
  await handler({ method: 'POST', body: { tools: 'claude' } }, ctx.res, () => {})
  assert.equal(ctx.status, 400)

  ctx = makeRes()
  await handler({ method: 'POST', body: { tools: [123] } }, ctx.res, () => {})
  assert.equal(ctx.status, 400)

  ctx = makeRes()
  await handler({ method: 'POST', body: { tools: ['claude', 'zcode'] } }, ctx.res, () => {})
  // zcode 不在 TOOL_INSTALL_PACKAGES(npm 工具白名单)里 → 400
  assert.equal(ctx.status, 400)
  assert.match(ctx.payload.error, /不支持的工具/)
})

test('latest-tool-versions 路由: 正常路径调 registry 并把结果按 tool id 归还', async () => {
  // 用全局 fetch mock 验证「路由 → fetchLatestVersion → registry URL」整条接线,
  // 测试完必须恢复,不然会污染其它测试。
  const requestedUrls = []
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (url) => {
    requestedUrls.push(String(url))
    return { ok: true, json: async () => ({ version: '9.9.9' }) }
  }
  try {
    const routes = new Map()
    const app = {
      get(path, handler) { routes.set(`GET ${path}`, handler) },
      post(path, handler) { routes.set(`POST ${path}`, handler) },
    }
    registerFileOpenRoutes({ app })
    const handler = routes.get('POST /api/latest-tool-versions')

    let payload = null
    const res = {
      status() { return this },
      json(value) { payload = value; return this },
    }
    await handler({ method: 'POST', body: { tools: ['claude', 'dsh'] } }, res, () => {})

    assert.equal(payload.success, true)
    assert.deepEqual(payload.latest, { claude: '9.9.9', dsh: '9.9.9' })
    assert.equal(requestedUrls.length, 2)
    assert.ok(requestedUrls[0].includes('/@anthropic-ai/claude-code/latest'), `URL 不对: ${requestedUrls[0]}`)
    assert.ok(requestedUrls[1].includes('/@deepseek-ai/dsh/latest'), `URL 不对: ${requestedUrls[1]}`)
  } finally {
    globalThis.fetch = originalFetch
  }
})