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
// src/utils/reopenTerminal.js 纯函数单元测试(node:test 内置):
// 发版成功后"在新终端窗口把被停掉的 g ui 重新打开"的窗口清单与启动命令。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildReopenPlan, buildTerminalLaunch, openInNewTerminal } from './reopenTerminal.js'

// ========== buildReopenPlan ==========

test('buildReopenPlan: hub 带 --role=hub 与原端口, 项目用 --path 指到项目目录', () => {
  const plan = buildReopenPlan([
    { pid: 1, port: 5599, projectName: '000000', projectPath: 'C:\\Users\\000000', role: 'hub' },
    { pid: 2, port: 4661, projectName: 'zen-gitsync', projectPath: 'C:\\workspace\\github_workspace\\zen-gitsync', role: 'project' },
  ])
  assert.equal(plan.length, 2)
  assert.equal(plan[0].cwd, 'C:\\Users\\000000')
  assert.equal(plan[0].command, 'g ui --role=hub --port=5599')
  assert.match(plan[0].title, /hub/)
  assert.equal(plan[1].cwd, 'C:\\workspace\\github_workspace\\zen-gitsync')
  assert.equal(plan[1].command, 'g ui --path="C:\\workspace\\github_workspace\\zen-gitsync"')
  assert.equal(plan[1].title, 'g ui · zen-gitsync')
})

test('buildReopenPlan: 没 projectPath 的条目跳过;空输入返回 []', () => {
  assert.deepEqual(buildReopenPlan([]), [])
  assert.deepEqual(buildReopenPlan(null), [])
  const plan = buildReopenPlan([{ pid: 1, role: 'project' }, { pid: 2, role: 'project', projectPath: 'C:\\a', projectName: 'a' }])
  assert.equal(plan.length, 1)
  assert.equal(plan[0].cwd, 'C:\\a')
})

test('buildReopenPlan: 窗口标题里的 cmd 元字符被洗掉(标题只是给人看的)', () => {
  const plan = buildReopenPlan([{ role: 'project', projectPath: 'C:\\a', projectName: 'a & b | c "d"' }])
  assert.ok(!/[&|<>^"%()]/.test(plan[0].title), plan[0].title)
  assert.match(plan[0].title, /a/)
})

// ========== buildTerminalLaunch ==========

test('buildTerminalLaunch(win32): 用 PowerShell Start-Process 新开可见 cmd 窗口, /k 不关窗', () => {
  const spec = { title: 'g ui · zen', cwd: 'C:\\workspace\\zen', command: 'g ui --path="C:\\workspace\\zen"' }
  const launch = buildTerminalLaunch(spec, { platform: 'win32' })
  assert.equal(launch.cmd, 'powershell.exe')
  const script = launch.args[launch.args.length - 1]
  assert.match(script, /Start-Process/)
  assert.match(script, /cmd\.exe/)
  assert.match(script, /\/k/)
  assert.ok(script.includes('title g ui · zen'))
  assert.ok(script.includes('cd /d "C:\\workspace\\zen"'))
  assert.ok(script.includes('g ui --path="C:\\workspace\\zen"'))
  assert.match(script, /-WorkingDirectory 'C:\\workspace\\zen'/)
})

test('buildTerminalLaunch(win32): 路径/命令里的单引号在 PowerShell 字面量里被转义', () => {
  const spec = { title: "g ui · o'brien", cwd: "C:\\a'b", command: 'g ui --path="C:\\a\'b"' }
  const script = buildTerminalLaunch(spec, { platform: 'win32' }).args.at(-1)
  assert.ok(script.includes("'C:\\a''b'"), script)
})

test('buildTerminalLaunch: darwin / linux 给出各自的终端启动方式', () => {
  const spec = { title: 'g ui · zen', cwd: '/home/me/zen', command: 'g ui --path="/home/me/zen"' }
  const mac = buildTerminalLaunch(spec, { platform: 'darwin' })
  assert.equal(mac.cmd, 'osascript')
  assert.ok(mac.args.join(' ').includes('Terminal'))
  const linux = buildTerminalLaunch(spec, { platform: 'linux' })
  assert.equal(linux.cmd, 'x-terminal-emulator')
  assert.ok(linux.args.includes('-e'))
})

// ========== openInNewTerminal ==========

test('openInNewTerminal: 启动器退出码 0 → true; 失败/抛错 → false(不抛)', () => {
  const spec = { title: 'g ui · zen', cwd: 'C:\\zen', command: 'g ui --path="C:\\zen"' }
  const calls = []
  const okRun = (cmd, args, opts) => { calls.push({ cmd, args, opts }); return { status: 0 } }
  assert.equal(openInNewTerminal(spec, { platform: 'win32', spawnSyncFn: okRun }), true)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].cmd, 'powershell.exe')
  assert.equal(calls[0].opts.timeout, 15000)

  assert.equal(openInNewTerminal(spec, { platform: 'win32', spawnSyncFn: () => ({ status: 1 }) }), false)
  assert.equal(openInNewTerminal(spec, { platform: 'win32', spawnSyncFn: () => ({ status: 0, error: new Error('x') }) }), false)
  assert.equal(openInNewTerminal(spec, { platform: 'win32', spawnSyncFn: () => { throw new Error('boom') } }), false)
})
