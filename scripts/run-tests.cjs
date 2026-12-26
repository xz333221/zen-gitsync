#!/usr/bin/env node
/**
 * 跨平台 test runner: 递归枚举 test/ + src/**\/ 下的 *.test.{mjs,js,ts} 文件,
 * 交给 node --test 运行。Windows + bash + zsh 都能跑通,避免 glob expansion 差异。
 *
 * 用法:
 *   node scripts/run-tests.cjs                 # 跑全部
 *   node scripts/run-tests.cjs --watch         # watch 模式
 *   node scripts/run-tests.cjs <glob>...       # 只跑匹配的文件(相对仓库根)
 *   node scripts/run-tests.cjs --list          # 列出找到的测试文件,不执行
 *
 * 退出码:
 *   0 = 全绿
 *   1 = 有失败用例
 *   2 = 找不到匹配文件 / 参数错误
 */
'use strict'
const { readdirSync, statSync } = require('fs')
const { join, relative, sep, resolve } = require('path')
const { spawn } = require('child_process')

const ROOT = join(__dirname, '..')
// ⚠️ 这是**显式枚举**，不是通配。新增一个放测试的目录必须手动加一行 ——
// 漏了不会报错，只是那份测试永远不跑（src/memory 就是这么悄悄漏掉的：
// 两份测试文件静静躺在仓库里，npm test 的文件数一动不动）。
// 加新目录时顺手确认一句：`node scripts/run-tests.cjs --list | grep <你的文件>`。
const SCAN_DIRS = [
  join(ROOT, 'test'),
  join(ROOT, 'src', 'utils'),
  join(ROOT, 'src', 'cli'),
  join(ROOT, 'src', 'memory'),
  join(ROOT, 'src', 'mcp'),
  join(ROOT, 'src', 'peer'),
  join(ROOT, 'src', 'cloudRelay'),
  join(ROOT, 'src', 'ui', 'server'),
]
const PATTERNS = /\.(test|spec)\.(mjs|js|ts)$/
const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', 'coverage'])

function walk(dir, acc = []) {
  let entries
  try {
    entries = readdirSync(dir)
  } catch {
    return acc
  }
  for (const name of entries) {
    const p = join(dir, name)
    let st
    try { st = statSync(p) } catch { continue }
    if (st.isDirectory()) {
      if (SKIP_DIRS.has(name) || name.startsWith('.')) continue
      walk(p, acc)
    } else if (PATTERNS.test(name)) {
      acc.push(p)
    }
  }
  return acc
}

const argv = process.argv.slice(2)
const watch = argv.includes('--watch')
const listOnly = argv.includes('--list')
const filters = argv.filter(a => !a.startsWith('--'))

let files = SCAN_DIRS.flatMap(d => walk(d))
if (filters.length) {
  const wanted = filters.map(f => resolve(ROOT, f))
  files = files.filter(p => wanted.some(w => p === w || p.startsWith(w + sep) || p.includes(w)))
}

if (!files.length) {
  console.error('[run-tests] 未找到任何测试文件(检查 SCAN_DIRS / 过滤参数)')
  process.exit(2)
}

console.log(`[run-tests] 找到 ${files.length} 个测试文件:`)
files.forEach(f => console.log('  - ' + relative(ROOT, f).split(sep).join('/')))

if (listOnly) process.exit(0)

// node --test 默认并发 = CPU 核数 - 1。这台机器 32 核 → 一次拉起 31 个测试子进程，
// 每个都要把整张模块图加载一遍、有的还要 spawn 真子进程；实测在高并发下会有个别
// 文件的**用例全跑完但进程一直不退出**，父进程永远等不到它，npm test 就挂在那儿
// （2026-11-11：卡在 agentRoutes.test.js，单跑 3.5s 通过、全量挂 300s+）。
// 压到 4 路后全量 1997/1997 通过、约 91s 正常退出。想临时调大用 ZEN_TEST_CONCURRENCY。
const CONCURRENCY = String(Math.max(1, Number(process.env.ZEN_TEST_CONCURRENCY) || 4))
const args = [
  '--test',
  `--test-concurrency=${CONCURRENCY}`,
  ...(watch ? ['--watch'] : []),
  ...files,
]
const child = spawn(process.execPath, args, { stdio: 'inherit' })
child.on('exit', code => {
  // node --test 退出码 0 = 全过,1 = 有失败。watch 模式被 Ctrl-C 时为 130。
  process.exit(code ?? 0)
})
child.on('error', err => {
  console.error('[run-tests] 启动 node --test 失败:', err.message)
  process.exit(2)
})