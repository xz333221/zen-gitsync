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
// 发版收尾：在新的终端窗口里重新拉起刚才被停掉的 g ui 实例。
//
// 为什么需要：scripts/release.js 装全局前要把运行中的实例 SIGTERM 掉（Windows 上
// 文件被占用装不上），装完以后它们不会自己回来 —— 回来时 g ui 没了，还得手动到
// 各目录敲 `g ui`。release 又慢（十几分钟），用户走开再回来早就忘了自己开过哪些窗口。
// 所以在发布成功后把被停掉的实例原样在新终端窗口里重新打开：
//   · hub  → `g ui --role=hub --port=<原端口>`（端口钉死，必须带回去）
//   · 项目 → `g ui --path="<项目目录>"`（等价于到那个目录执行 g ui）
//
// 纯函数（buildReopenPlan / buildTerminalLaunch）与真正执行（openInNewTerminal）分开，
// 便于单测；没加 --no-reopen 时才在 release 的成功分支里调用。

import { spawnSync } from 'node:child_process'
import { psQuote } from './desktopNotify.js'

/** 窗口标题里的危险字符：cmd 的元字符 + 引号/括号，一律换成空格（标题只是给人看的）。 */
function sanitizeTitle(value) {
  const clean = String(value ?? '').replace(/[&|<>^"%()]/g, ' ').replace(/\s+/g, ' ').trim()
  return clean.slice(0, 60) || 'g ui'
}

/** POSIX shell 单引号字面量。 */
function shQuote(value) {
  return `'${String(value ?? '').replace(/'/g, `'\\''`)}'`
}

/**
 * 被停掉的实例（实例注册表的条目）→ 要重新打开的终端窗口清单。
 *
 * 返回 `[{ title, cwd, command }]`：cwd 是工作目录，command 是在新终端里敲的那条命令。
 * 没有 projectPath 的条目跳过（没目录就没法起 g ui）；空列表返回 `[]`。
 */
export function buildReopenPlan(instances) {
  const plan = []
  for (const ins of Array.isArray(instances) ? instances : []) {
    if (!ins || !ins.projectPath) continue
    const cwd = String(ins.projectPath)
    const role = String(ins.role || '')
    const name = String(ins.projectName || cwd)
    let command
    let title
    if (role === 'hub') {
      const portArg = ins.port ? ` --port=${ins.port}` : ''
      command = `g ui --role=hub${portArg}`
      title = `g ui · ${name} (hub)`
    } else {
      command = `g ui --path="${cwd}"`
      title = `g ui · ${name}`
    }
    plan.push({ title: sanitizeTitle(title), cwd, command })
  }
  return plan
}

/**
 * 一个窗口规格 → 真正要 spawn 的启动器命令（纯函数）。
 *
 * Windows 用 PowerShell 的 Start-Process 新开一个**可见的** cmd 窗口，`/k` 让命令跑完
 * 不关窗（窗口关了 g ui 就跟着没了）；标题用 cmd 内建的 `title` 设置。
 * 其它平台给一个尽力而为的实现（macOS 用 Terminal.app，Linux 用 x-terminal-emulator）。
 */
export function buildTerminalLaunch({ title, cwd, command }, { platform = process.platform } = {}) {
  const safeTitle = sanitizeTitle(title)
  const dir = String(cwd ?? '')
  const cmd = String(command ?? '')
  if (platform === 'win32') {
    // cmd /k 后面整行就是命令：先设标题，再切到项目目录，再跑 g ui
    const line = `title ${safeTitle} & cd /d "${dir}" && ${cmd}`
    const script = 'Start-Process -FilePath \'cmd.exe\' -ArgumentList \'/k\', '
      + `${psQuote(line)} -WorkingDirectory ${psQuote(dir)}`
    return { cmd: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', script] }
  }
  if (platform === 'darwin') {
    const line = `cd ${shQuote(dir)} && ${cmd}`
    return {
      cmd: 'osascript',
      args: [
        '-e', `tell application "Terminal" to do script ${JSON.stringify(line)}`,
        '-e', 'tell application "Terminal" to activate'
      ]
    }
  }
  const line = `cd ${shQuote(dir)} && ${cmd}; exec bash`
  return { cmd: 'x-terminal-emulator', args: ['-e', 'bash', '-c', line] }
}

/**
 * 真正开一个新的终端窗口跑 spec（同步、带超时，别让发版收尾卡住）。
 * 返回是否成功（启动器退出码 0）；失败不抛错，由调用方打一行提示让用户手动起。
 */
export function openInNewTerminal(spec, { platform = process.platform, spawnSyncFn = spawnSync, timeoutMs = 15000 } = {}) {
  const launch = buildTerminalLaunch(spec, { platform })
  try {
    const res = spawnSyncFn(launch.cmd, launch.args, { stdio: 'ignore', timeout: timeoutMs, windowsHide: true })
    return !res.error && res.status === 0
  } catch {
    return false
  }
}
