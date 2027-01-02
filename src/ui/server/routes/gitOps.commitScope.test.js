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
// POST /api/commit 与 /api/add-files 的提交范围/路径正确性回归测试（真实临时 git 仓库）：
//   - 字面路径（GIT_LITERAL_PATHSPECS）：[id].ts 不会匹配 i.ts / d.ts
//   - 范围提交按暂存区内容提交（MM 的未暂存修改留在工作区）
//   - 未选文件/未跟踪/删除/重命名/结构化的 { path, from }
//   - 路径校验在修改 index 之前完成，允许 -draft.txt，拒绝参数注入/绝对路径/..
//   - 锁定文件跳过、hooks 失败不破坏暂存区、多行提交信息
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
      env: { ...process.env, GIT_TERMINAL_PROMPT: '0', ...(opts.env || {}) }
    })
    if (res.status !== 0) {
      const error = Object.assign(new Error(`git ${args.join(' ')} failed: ${res.stderr || res.stdout}`), {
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

async function invoke(handlers, method, route, body) {
  let statusCode = 200
  let payload = null
  const res = {
    status(code) { statusCode = code; return this },
    json(data) { payload = data; return this }
  }
  await handlers.get(`${method} ${route}`)({ body }, res, () => {})
  return { statusCode, payload }
}

async function invokeCommit(handlers, body) {
  return invoke(handlers, 'POST', '/api/commit', body)
}

async function invokeAddFiles(handlers, filePaths) {
  return invoke(handlers, 'POST', '/api/add-files', { filePaths })
}

function read(repo, rel) {
  return fs.readFileSync(path.join(repo, rel), 'utf8')
}

function write(repo, rel, content) {
  fs.mkdirSync(path.dirname(path.join(repo, rel)), { recursive: true })
  fs.writeFileSync(path.join(repo, rel), content)
}

function stagedNames(repo) {
  return git(repo, 'diff', '--cached', '--name-only').trim().split('\n').filter(Boolean).sort()
}

function committedNames(repo) {
  return git(repo, 'show', '--name-only', '--pretty=format:', 'HEAD').trim().split('\n').filter(Boolean).sort()
}

test('字面路径：add-files 与 scoped commit 对 [id].ts / 动态路由目录只匹配自身', async () => {
  const repo = makeRepo()
  try {
    write(repo, '[id].ts', 'v1\n')
    write(repo, 'i.ts', 'v1\n')
    write(repo, 'd.ts', 'v1\n')
    write(repo, 'pages/[id]/index.ts', 'v1\n')
    write(repo, 'pages/i/index.ts', 'v1\n')
    write(repo, 'pages/d/index.ts', 'v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    write(repo, '[id].ts', 'v2\n')
    write(repo, 'i.ts', 'v2\n')
    write(repo, 'd.ts', 'v2\n')
    write(repo, 'pages/[id]/index.ts', 'v2\n')
    write(repo, 'pages/i/index.ts', 'v2\n')
    write(repo, 'pages/d/index.ts', 'v2\n')

    const { handlers, calls } = register(repo)
    const add = await invokeAddFiles(handlers, ['[id].ts', 'pages/[id]/index.ts'])
    assert.equal(add.statusCode, 200)
    assert.equal(add.payload.success, true)
    assert.deepEqual(stagedNames(repo), ['[id].ts', 'pages/[id]/index.ts'])
    assert.match(git(repo, 'status', '--porcelain'), /^ M i\.ts$/m)
    assert.match(git(repo, 'status', '--porcelain'), /^ M d\.ts$/m)
    assert.match(git(repo, 'status', '--porcelain'), /^ M pages\/i\/index\.ts$/m)

    // add-files 调用带上字面路径环境变量
    const addCall = calls.find((c) => c.args[0] === 'add')
    assert.equal(addCall.opts.env?.GIT_LITERAL_PATHSPECS, '1')

    const commit = await invokeCommit(handlers, {
      message: 'only bracket files',
      paths: ['[id].ts', 'pages/[id]/index.ts']
    })
    assert.equal(commit.statusCode, 200)
    assert.equal(commit.payload.success, true)
    assert.deepEqual(committedNames(repo), ['[id].ts', 'pages/[id]/index.ts'])
    assert.equal(git(repo, 'show', 'HEAD:[id].ts'), 'v2\n')
    assert.equal(git(repo, 'show', 'HEAD:pages/[id]/index.ts'), 'v2\n')

    // 其余文件仍在未暂存
    const status = git(repo, 'status', '--porcelain')
    for (const p of ['i.ts', 'd.ts', 'pages/i/index.ts', 'pages/d/index.ts']) {
      assert.match(status, new RegExp(`^ M ${p.replace(/[[\]]/g, '\\$&')}$`, 'm'))
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('部分暂存(MM)：勾选它和另一个文件，只提交 a 的暂存版本，未暂存行留在工作区', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'line1\nline2\n')
    write(repo, 'b.txt', 'b v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    // a.txt 暂存 line2 staged，再在工作区追加未暂存的 line2 worktree
    write(repo, 'a.txt', 'line1\nline2 staged\n')
    git(repo, 'add', 'a.txt')
    write(repo, 'a.txt', 'line1\nline2 worktree\n')
    assert.match(git(repo, 'status', '--porcelain'), /^MM a\.txt$/m)

    // b.txt 修改后由前端暂存
    write(repo, 'b.txt', 'b v2\n')
    git(repo, 'add', 'b.txt')

    const { handlers } = register(repo)
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'staged content only',
      paths: ['a.txt', 'b.txt']
    })
    assert.equal(statusCode, 200)
    assert.equal(payload.success, true)
    assert.deepEqual(committedNames(repo), ['a.txt', 'b.txt'])
    assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'line1\nline2 staged\n')
    assert.equal(git(repo, 'show', 'HEAD:b.txt'), 'b v2\n')
    // 未暂存修改仍在工作区，且不再处于暂存区
    assert.equal(read(repo, 'a.txt'), 'line1\nline2 worktree\n')
    assert.match(git(repo, 'status', '--porcelain'), /^ M a\.txt$/m)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('暂存后再次保存：提交内容 = 暂存版本，工作区保留新保存内容', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    write(repo, 'a.txt', 'v2 staged\n')
    git(repo, 'add', 'a.txt')
    // 暂存与提交之间编辑器又保存了新版本
    write(repo, 'a.txt', 'v3 saved after stage\n')

    const { handlers } = register(repo)
    const { payload } = await invokeCommit(handlers, { message: 'staged v2', paths: ['a.txt'] })
    assert.equal(payload.success, true)
    assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'v2 staged\n')
    assert.equal(read(repo, 'a.txt'), 'v3 saved after stage\n')
    assert.match(git(repo, 'status', '--porcelain'), /^ M a\.txt$/m)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('未选部分暂存文件 / 未跟踪文件保持原状；删除/新增可范围提交', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'other.txt', 'line1\nline2\n')
    write(repo, 'selected.txt', 's v1\n')
    write(repo, 'del.txt', 'to delete\n')
    write(repo, 'keep.txt', 'keep v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    // 未选的 MM 文件：暂存版本 + 工作区未暂存版本
    write(repo, 'other.txt', 'line1\nline2 staged\n')
    git(repo, 'add', 'other.txt')
    write(repo, 'other.txt', 'line1\nline2 worktree\n')
    // 未选的纯暂存文件
    write(repo, 'keep.txt', 'keep staged\n')
    git(repo, 'add', 'keep.txt')
    // 所选：已暂存修改 + 暂存删除 + 暂存新增 + 未跟踪
    write(repo, 'selected.txt', 's v2\n')
    git(repo, 'add', 'selected.txt')
    fs.rmSync(path.join(repo, 'del.txt'))
    git(repo, 'add', '-A', 'del.txt')
    write(repo, 'new.txt', 'new file\n')
    git(repo, 'add', 'new.txt')
    write(repo, 'draft.txt', 'untracked\n')

    const { handlers } = register(repo)
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'scoped mixed',
      paths: ['selected.txt', 'del.txt', 'new.txt']
    })
    assert.equal(statusCode, 200)
    assert.equal(payload.success, true)
    assert.deepEqual(committedNames(repo), ['del.txt', 'new.txt', 'selected.txt'])
    assert.equal(git(repo, 'show', 'HEAD:selected.txt'), 's v2\n')

    // 未选的 MM 文件：index 仍保留 staged 版本，工作区仍是 worktree；未选纯暂存文件也保持
    assert.equal(git(repo, 'show', ':other.txt'), 'line1\nline2 staged\n')
    assert.equal(read(repo, 'other.txt'), 'line1\nline2 worktree\n')
    assert.equal(git(repo, 'show', ':keep.txt'), 'keep staged\n')
    assert.deepEqual(stagedNames(repo), ['keep.txt', 'other.txt'])
    assert.match(git(repo, 'status', '--porcelain'), /^\?\? draft\.txt$/m)
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('重命名结构化提交：{ path, from } + 另一文件，旧路径消失、新路径存在、未选文件原样', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'a\n')
    write(repo, 'b.txt', 'b v1\n')
    write(repo, 'staged-other.txt', 'o v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    git(repo, 'mv', 'a.txt', 'new.txt')
    write(repo, 'b.txt', 'b v2\n')
    git(repo, 'add', 'b.txt')
    write(repo, 'staged-other.txt', 'o v2\n')
    git(repo, 'add', 'staged-other.txt')

    const { handlers } = register(repo)
    const { statusCode, payload } = await invokeCommit(handlers, {
      message: 'rename and b',
      paths: [{ path: 'new.txt', from: 'a.txt' }, 'b.txt']
    })
    assert.equal(statusCode, 200)
    assert.equal(payload.success, true)

    const names = committedNames(repo)
    assert.deepEqual(names, ['b.txt', 'new.txt'])
    assert.equal(git(repo, 'show', 'HEAD:new.txt'), 'a\n')
    assert.equal(git(repo, 'show', 'HEAD:b.txt'), 'b v2\n')
    // 旧路径在 HEAD 中不存在
    const oldRes = spawnSync('git', ['cat-file', '-e', 'HEAD:a.txt'], { cwd: repo, encoding: 'utf8' })
    assert.notEqual(oldRes.status, 0)
    // 未选已暂存文件仍留在暂存区
    assert.deepEqual(stagedNames(repo), ['staged-other.txt'])
    assert.equal(git(repo, 'show', ':staged-other.txt'), 'o v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('以 - 开头的合法文件名 -draft.txt 可暂存并提交', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')

    write(repo, '-draft.txt', 'draft content\n')
    const { handlers } = register(repo)
    const add = await invokeAddFiles(handlers, ['-draft.txt'])
    assert.equal(add.statusCode, 200)
    assert.deepEqual(stagedNames(repo), ['-draft.txt'])

    const commit = await invokeCommit(handlers, { message: 'add dash file', paths: ['-draft.txt'] })
    assert.equal(commit.statusCode, 200)
    assert.equal(commit.payload.success, true)
    assert.deepEqual(committedNames(repo), ['-draft.txt'])
    assert.equal(git(repo, 'show', 'HEAD:-draft.txt'), 'draft content\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('非法路径在修改 index 之前被拒：add-files / commit 返回 400 且暂存区不变', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'a\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    write(repo, 'staged.txt', 'staged v2\n')
    git(repo, 'add', 'staged.txt')
    write(repo, 'new.txt', 'untracked\n')

    const headBefore = git(repo, 'rev-parse', 'HEAD').trim()
    const indexBefore = git(repo, 'ls-files', '-s')
    const { handlers } = register(repo)

    for (const bad of [['new.txt', '../outside.txt'], ['new.txt', '/etc/passwd'], ['new.txt', 'C:\\Windows\\x'], ['new.txt', '--output=x'], ['new.txt', 'a\x00b']]) {
      const res = await invokeAddFiles(handlers, bad)
      assert.equal(res.statusCode, 400, `add-files should reject ${JSON.stringify(bad)}`)
      assert.equal(res.payload.success, false)
    }
    // add-files 被拒后 new.txt 仍未暂存、index 完全没变
    assert.equal(git(repo, 'ls-files', '-s'), indexBefore)
    assert.match(git(repo, 'status', '--porcelain'), /^\?\? new\.txt$/m)

    for (const bad of [
      ['staged.txt', '../outside.txt'],
      ['staged.txt', '/etc/passwd'],
      ['staged.txt', '--output=x'],
      [{ path: 'staged.txt', from: '../old.txt' }],
      [{ path: '../bad.txt', from: 'a.txt' }]
    ]) {
      const res = await invokeCommit(handlers, { message: 'bad', paths: bad })
      assert.equal(res.statusCode, 400, `commit should reject ${JSON.stringify(bad)}`)
      assert.equal(res.payload.success, false)
    }
    for (const badPaths of [[], 'staged.txt', [123], [{}]]) {
      const res = await invokeCommit(handlers, { message: 'bad', paths: badPaths })
      assert.equal(res.statusCode, 400, `commit should reject ${JSON.stringify(badPaths)}`)
    }
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore)
    assert.equal(git(repo, 'ls-files', '-s'), indexBefore)
    assert.equal(git(repo, 'show', ':staged.txt'), 'staged v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('未暂存的未跟踪路径提交失败且不破坏原有暂存状态（混选也一样）', async () => {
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
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim()
    for (const paths of [['fresh.txt'], ['staged.txt', 'fresh.txt']]) {
      const { statusCode, payload } = await invokeCommit(handlers, { message: 'fail', paths })
      assert.equal(statusCode, 500)
      assert.equal(payload.success, false)
      assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore)
      assert.equal(git(repo, 'show', ':staged.txt'), 'staged v2\n')
      assert.match(git(repo, 'status', '--porcelain'), /^\?\? fresh\.txt$/m)
    }
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('所选范围里的锁定文件被跳过并回报，其余所选正常提交', async () => {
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
    assert.deepEqual(committedNames(repo), ['normal.txt'])
    // 锁定文件仍保持暂存
    assert.equal(git(repo, 'show', ':locked.txt'), 'locked v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})

test('钩子拒绝提交时暂存区不变；noVerify 可跳过钩子；多行提交信息走临时文件', async () => {
  const repo = makeRepo()
  try {
    write(repo, 'a.txt', 'v1\n')
    git(repo, 'add', '.')
    git(repo, 'commit', '-q', '-m', 'init')
    write(repo, 'a.txt', 'v2\n')
    git(repo, 'add', 'a.txt')

    const hookPath = path.join(repo, '.git', 'hooks', 'pre-commit')
    fs.mkdirSync(path.dirname(hookPath), { recursive: true })
    fs.writeFileSync(hookPath, '#!/bin/sh\necho "hook rejected" >&2\nexit 1\n')

    const { handlers } = register(repo)
    const headBefore = git(repo, 'rev-parse', 'HEAD').trim()
    const failed = await invokeCommit(handlers, { message: 'blocked', paths: ['a.txt'] })
    assert.equal(failed.statusCode, 500)
    assert.equal(failed.payload.success, false)
    assert.equal(git(repo, 'rev-parse', 'HEAD').trim(), headBefore)
    assert.equal(git(repo, 'show', ':a.txt'), 'v2\n')

    // 重试：跳过钩子 + 多行信息（-F 临时文件）
    const retry = await invokeCommit(handlers, {
      message: 'line one\nline two',
      hasNewlines: true,
      noVerify: true,
      paths: ['a.txt']
    })
    assert.equal(retry.statusCode, 200)
    assert.equal(retry.payload.success, true)
    assert.equal(git(repo, 'log', '-1', '--pretty=%B').trim(), 'line one\nline two')
    assert.equal(git(repo, 'show', 'HEAD:a.txt'), 'v2\n')
  } finally {
    fs.rmSync(repo, { recursive: true, force: true })
  }
})
