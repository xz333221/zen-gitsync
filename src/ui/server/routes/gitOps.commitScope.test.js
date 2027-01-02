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
// POST /api/commit 的提交范围（paths）回归测试：用真实临时 git 仓库验证
// 「只提交所选文件，其他已暂存/部分暂存/未跟踪文件保持原状」。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { spawnSync } from 'node:child_process'
import { registerGitOpsRoutes } from './gitOps.js'

function git(repo, ...args) {
  const res = spawnSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  })
  if (res.status !== 0) {
    throw new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`)
  }
  return res.stdout
}

function makeRepo() {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'zg-commit-scope-'))
  git(repo, 'init', '-q')
  git(repo, 'config', 'user.email', 'test@example.com')
  git(repo, 'config', 'user.name', 'tester')
  git(repo, 'config', 'core.autocrlf', 'false')
  git(repo, 'config', 'core.quotepath', 'false')
  return repo
}

function makeExec(repo) {
  const calls = []
  const execGitCommand = async (args, opts = {}) => {
    calls.push({ args, opts })
    const res = spawnSync('git', args, {
      cwd: opts.cwd || repo,
      encoding: 'utf8',
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }
    })
    if (res.status !== 0) {
      const error = Object.assign(new Error(`git ${args.join(' ')} failed`), {
        code: res.status,
        stdout: res.stdout || '',
        stderr: res.stderr || ''
      })
      if (opts.ignoreError) {
        return { stdout: res.stdout || '', stderr: res.stderr || '', error }
      }
      throw error
    }
    return { stdout: res.stdout || '', stderr: res.stderr || '' }
  }
  return { execGitCommand, calls }
}

function register(repo, lockedFiles = []) {
  const handlers = new Map()
  const app = {
    get(p, ...fns) { handlers.set(`GET ${p}`, fns[fns.length - 1]) },
    post(p, ...fns) { handlers.set(`POST ${p}`, fns[fns.length - 1]) }
  }
  const { execGitCommand, calls } = makeExec(repo)
  registerGitOpsRoutes({
    app,
    execGitCommand,
    configManager: { getLockedFiles: async () => lockedFiles },
    execGitAddWithLockFilter: async () => ({}),
    addCommandToHistory: () => {},
    clearCommandHistory: () => {},
    checkAndClearGitLock: async () => true,
    getIsGitRepo: () => true,
    setIsGitRepo: () => {},
    setRecentPushStatus: () => {}
  })
  return { handlers, calls }
}

async function invokeCommit(handlers, body) {
  let statusCode = 200
  let payload = null
  const res = {
    status(code) { statusCode = code; return this },
    json(data) { payload = data; return this }
  }
  await handlers.get('POST /api/commit')({ body }, res, () => {})
  return { statusCode, payload }
}

function read(repo, rel) {
  return fs.readFileSync(path.join(repo, rel), 'utf8')
}

function write(repo, rel, content) {
  fs.writeFileSync(path.join(repo, rel), content)
}

test('scoped commit: 只提交所选路径，其他已暂存文件/未跟踪文件保持原状', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'app.js', 'app v1\n')
    write(repo, 'notes.txt', 'notes v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    write(repo, 'app.js', 'app v2\n')
    git(repo, 'add', 'app.js')
    write(repo, 'notes.txt', 'notes v2\n')
    write(repo, 'draft.txt', 'draft\n')
    // 前端 stageSelected 会先把所选文件 add 进暂存区
    git(repo, 'add', 'notes.txt')

    const { handlers } = register(repo)
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'only notes',
      paths: ['notes.txt']
    })
    assert.equal(statusCode, 200)
    assert.equal(payload.success, true)

    const committed = git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').trim().split('\n').filter(Boolean)
    assert.deepEqual(committed, ['notes.txt'])
    assert.equal(git(repo, 'show', 'HEAD:notes.txt'), 'notes v2\n')

    // app.js 的暂存状态原样保留（仍暂存着 v2）
    const staged = git(repo, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean)
    assert.deepEqual(staged, ['app.js'])
    assert.equal(git(repo, 'show', ':app.js'), 'app v2\n')
    // draft.txt 仍未被跟踪
    const status = git(repo, 'status', '--porcelain')
    assert.match(status, /\?\? draft\.txt/)
    assert.match(status, /^M  app\.js$/m)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('scoped commit: 未选中的部分暂存文件保持原暂存内容；选中的部分暂存文件整文件提交', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'other.txt', 'other v1\n')
    write(repo, 'selected.txt', 'line1\nline2\nline3\n')
    write(repo, 'unselected.txt', 'line1\nline2\nline3\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    write(repo, 'other.txt', 'other v2\n')
    git(repo, 'add', 'other.txt')
    // 两个部分暂存文件：index 与 worktree 内容不同
    write(repo, 'selected.txt', 'line1\nline2 staged\nline3\n')
    git(repo, 'add', 'selected.txt')
    write(repo, 'selected.txt', 'line1\nline2 worktree\nline3\n')
    write(repo, 'unselected.txt', 'line1\nline2 staged\nline3\n')
    git(repo, 'add', 'unselected.txt')
    write(repo, 'unselected.txt', 'line1\nline2 worktree\nline3\n')
    // 前端对所选文件做整文件暂存
    git(repo, 'add', 'selected.txt')

    const { handlers } = register(repo)
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'partial scope',
      paths: ['selected.txt']
    })
    assert.equal(statusCode, 200)
    assert.equal(payload.success, true)

    const committed = git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').trim().split('\n').filter(Boolean)
    assert.deepEqual(committed, ['selected.txt'])
    assert.equal(git(repo, 'show', 'HEAD:selected.txt'), 'line1\nline2 worktree\nline3\n')
    // 未选中的部分暂存文件：暂存区内容仍是原来的 staged 版本，工作区改动仍在
    assert.equal(git(repo, 'show', ':unselected.txt'), 'line1\nline2 staged\nline3\n')
    assert.equal(read(repo, 'unselected.txt'), 'line1\nline2 worktree\nline3\n')
    // 其他已暂存文件也未被 reset
    assert.equal(git(repo, 'show', ':other.txt'), 'other v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('scoped commit: 支持新增未跟踪（已暂存）与删除文件', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'a\n')
    write(repo, 'del.txt', 'del\n')
    write(repo, 'keep.txt', 'keep v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    fs.rmSync(path.join(repo, 'del.txt'))
    git(repo, 'add', '-A', 'del.txt')
    write(repo, 'new.txt', 'new\n')
    git(repo, 'add', 'new.txt')
    write(repo, 'keep.txt', 'keep v2\n')
    git(repo, 'add', 'keep.txt')

    const { handlers } = register(repo)
    const { payload } = await invokeCommit(handlers, {
      message: 'add+delete scoped',
      paths: ['new.txt', 'del.txt']
    })
    assert.equal(payload.success, true)
    const committed = git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').trim().split('\n').filter(Boolean).sort()
    assert.deepEqual(committed, ['del.txt', 'new.txt'])
    // keep.txt 仍然暂存
    assert.equal(git(repo, 'show', ':keep.txt'), 'keep v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('scoped commit: 非法路径（- 开头 / .. 越界 / 绝对路径）返回 400 且不提交', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim()
    const { handlers } = register(repo)

    for (const bad of [['-n'], ['../outside.txt'], ['/etc/passwd']]) {
      const { statusCode, payload } = await invokeCommit(handlers, {
        message: 'bad',
        paths: bad
      })
      assert.equal(statusCode, 400)
      assert.equal(payload.success, false)
    }
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('scoped commit: 所选范围里的锁定文件被跳过并回报，其余所选正常提交', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'locked.txt', 'locked v1\n')
    write(repo, 'normal.txt', 'normal v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    write(repo, 'locked.txt', 'locked v2\n')
    git(repo, 'add', 'locked.txt')
    write(repo, 'normal.txt', 'normal v2\n')
    git(repo, 'add', 'normal.txt')

    const { handlers } = register(repo, [path.join(repo, 'locked.txt')])
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'skip locked',
      paths: ['locked.txt', 'normal.txt']
    })
    assert.equal(statusCode, 200)
    assert.equal(payload.success, true)
    assert.deepEqual(payload.skippedLockedFiles, ['locked.txt'])
    const committed = git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').trim().split('\n').filter(Boolean)
    assert.deepEqual(committed, ['normal.txt'])
    // 锁定文件仍保持暂存
    assert.equal(git(repo, 'show', ':locked.txt'), 'locked v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('scoped commit: 未暂存的未跟踪路径提交失败且不破坏原有暂存状态', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'a\n')
    write(repo, 'staged.txt', 'staged v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    write(repo, 'staged.txt', 'staged v2\n')
    git(repo, 'add', 'staged.txt')
    write(repo, 'fresh.txt', 'fresh\n')

    const { handlers } = register(repo)
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'fail',
      paths: ['fresh.txt']
    })
    assert.equal(statusCode, 500)
    assert.equal(payload.success, false)
    assert.equal(git(repo, 'show', ':staged.txt'), 'staged v2\n')
    assert.match(git(repo, 'status', '--porcelain'), /\?\? fresh\.txt/)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})
