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
// src/ui/server/routes/gitOps.js POST /api/sync-remote 回归测试。
// 语义需与 CLI judgeRemote() 对齐：无上游/离线/未落后跳过，落后则 git pull，
// 拉取失败返回错误（含冲突判定）且不影响其他路由。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerGitOpsRoutes, syncRemoteFromUpstream } from './gitOps.js'

function makeApp() {
  const handlers = new Map()
  return {
    get(p, ...fns) { handlers.set(`GET ${p}`, fns[fns.length - 1]) },
    post(p, ...fns) { handlers.set(`POST ${p}`, fns[fns.length - 1]) },
    invoke(method, p, req = { body: {} }, res = makeRes()) {
      const key = `${method} ${p}`
      const handler = handlers.get(key)
      assert.ok(handler, `no handler for ${key}`)
      return handler(req, res, () => {})
    }
  }
}

function makeRes() {
  return {
    statusCode: 200,
    payload: null,
    status(c) { this.statusCode = c; return this },
    json(p) { this.payload = p; return this }
  }
}

function setup(execGitCommand) {
  const app = makeApp()
  const calls = []
  registerGitOpsRoutes({
    app,
    execGitCommand: async (args, opts) => {
      calls.push({ args, opts })
      return execGitCommand(args, opts)
    },
    configManager: { getLockedFiles: async () => [] },
    execGitAddWithLockFilter: async () => ({}),
    addCommandToHistory: () => {},
    clearCommandHistory: () => {},
    checkAndClearGitLock: async () => true,
    getIsGitRepo: () => true,
    setIsGitRepo: () => {},
    setRecentPushStatus: () => {}
  })
  return { app, calls }
}

function mockGit(handlers) {
  return async (args) => {
    const key = args[0]
    if (key === 'rev-parse' && args[1] === '--abbrev-ref') {
      return handlers.upstream ?? { stdout: 'origin/main\n' }
    }
    if (key === 'remote' && args[1] === 'update') {
      return handlers.update ?? { stdout: '' }
    }
    if (key === 'rev-list') {
      return handlers.behind ?? { stdout: '0\n' }
    }
    if (key === 'pull') {
      if (handlers.pullError) throw handlers.pullError
      return handlers.pull ?? { stdout: 'Fast-forward\n' }
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  }
}

test('sync-remote: 无上游 → 跳过 success:true reason=no-upstream', async () => {
  const { app, calls } = setup(mockGit({
    upstream: { stdout: '', stderr: 'fatal: no upstream configured', error: new Error('no upstream') }
  }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload, { success: true, pulled: false, reason: 'no-upstream' })
  assert.deepEqual(calls.map(c => c.args), [['rev-parse', '--abbrev-ref', '@{u}']])
  assert.equal(calls[0].opts.ignoreError, true)
  assert.equal(calls[0].opts.log, false)
})

test('sync-remote: remote update 失败(离线) → 跳过 success:true reason=offline', async () => {
  const { app, calls } = setup(mockGit({
    update: { stdout: '', stderr: 'fatal: unable to access', error: new Error('offline') }
  }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload, { success: true, pulled: false, reason: 'offline' })
  assert.deepEqual(calls.map(c => c.args), [
    ['rev-parse', '--abbrev-ref', '@{u}'],
    ['remote', 'update']
  ])
  assert.equal(calls[1].opts.ignoreError, true)
})

test('sync-remote: 未落后(behind=0) → 不 pull', async () => {
  const { app, calls } = setup(mockGit({ behind: { stdout: '0\n' } }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload, { success: true, pulled: false, behind: 0 })
  assert.deepEqual(calls.map(c => c.args), [
    ['rev-parse', '--abbrev-ref', '@{u}'],
    ['remote', 'update'],
    ['rev-list', 'HEAD..@{u}', '--count']
  ])
})

test('sync-remote: 落后 behind=3 → 执行 git pull 并返回 pulled:true', async () => {
  const { app, calls } = setup(mockGit({ behind: { stdout: '3\n' } }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload, { success: true, pulled: true, behind: 3 })
  assert.deepEqual(calls.map(c => c.args), [
    ['rev-parse', '--abbrev-ref', '@{u}'],
    ['remote', 'update'],
    ['rev-list', 'HEAD..@{u}', '--count'],
    ['pull']
  ])
})

test('sync-remote: 拉取冲突失败 → 500 + needsMerge/behind/fullError', async () => {
  const err = Object.assign(new Error('Command failed: git pull'), {
    code: 1,
    stdout: '',
    stderr: 'CONFLICT (content): Merge conflict in a.txt\nautomatic merge failed'
  })
  const { app } = setup(mockGit({ behind: { stdout: '2\n' }, pullError: err }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.payload.success, false)
  assert.equal(res.payload.behind, 2)
  assert.equal(res.payload.needsMerge, true)
  assert.match(res.payload.error, /CONFLICT/)
  assert.match(res.payload.fullError, /CONFLICT/)
  assert.equal(res.payload.pullOutput, '')
})

test('sync-remote: 拉取失败非冲突 → needsMerge:false, 透传 stderr', async () => {
  const err = Object.assign(new Error('Command failed: git pull'), {
    code: 128,
    stdout: 'some output',
    stderr: 'fatal: unable to access remote'
  })
  const { app } = setup(mockGit({ behind: { stdout: '1\n' }, pullError: err }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.payload.success, false)
  assert.equal(res.payload.behind, 1)
  assert.equal(res.payload.needsMerge, false)
  assert.match(res.payload.error, /unable to access/)
  assert.equal(res.payload.pullOutput, 'some output')
})

test('sync-remote: pull 时 ENOENT → 返回 GIT_NOT_FOUND 指引', async () => {
  const err = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
  const { app } = setup(mockGit({ behind: { stdout: '1\n' }, pullError: err }))
  const res = makeRes()
  await app.invoke('POST', '/api/sync-remote', {}, res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.payload.success, false)
  assert.equal(res.payload.behind, 1)
  assert.equal(res.payload.errorCode, 'GIT_NOT_FOUND')
  assert.match(res.payload.error, /找不到 git 命令/)
})

test('syncRemoteFromUpstream: rev-list 失败 → 跳过 reason=check-failed', async () => {
  const result = await syncRemoteFromUpstream(mockGit({
    behind: { stdout: '', error: new Error('bad revision') }
  }))
  assert.deepEqual(result, { success: true, pulled: false, reason: 'check-failed' })
})
