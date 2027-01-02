// gitOps.js 推送路由回归测试:
// 无 remote 时 /api/git/push-with-upstream 与 /api/push 必须返回 400 NO_REMOTE,
// 而不是让 git push 失败冒成 500(前端网络层会把 5xx 误判成"本地服务断开")。
// 同时保留 GIT_NOT_FOUND 语义,并在 git 失败响应里附带原始输出 details 供前端折叠展示。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerGitOpsRoutes } from './gitOps.js'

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

function setup(execImpl) {
  const app = makeApp()
  const calls = []
  registerGitOpsRoutes({
    app,
    execGitCommand: async (args, opts) => {
      calls.push({ args, opts })
      return execImpl(args, opts)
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

test('push-with-upstream: 无 remote → 400 NO_REMOTE 且不执行 git push', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'remote') return { stdout: '' }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main' } }, res)
  assert.equal(res.statusCode, 400)
  assert.equal(res.payload.errorCode, 'NO_REMOTE')
  assert.match(res.payload.error, /还没有配置远程仓库/)
  assert.equal(calls.some((c) => c.args[0] === 'push'), false)
})

test('push-with-upstream: 有 origin remote → 正常 push -u origin main', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'remote') return { stdout: 'origin\n' }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    if (args[0] === 'push') return { stdout: 'Everything up-to-date\n' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.success, true)
  assert.equal(res.payload.remote, 'origin')
  assert.deepEqual(calls.find((c) => c.args[0] === 'push').args, ['push', '-u', 'origin', 'main'])
})

test('push-with-upstream: 缺省 remote 且仓库只有 upstream 唯一远程 → 用 upstream', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'remote') return { stdout: 'upstream\n' }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    if (args[0] === 'push') return { stdout: 'ok\n' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.success, true)
  assert.equal(res.payload.remote, 'upstream')
  assert.deepEqual(calls.find((c) => c.args[0] === 'push').args, ['push', '-u', 'upstream', 'main'])
})

test('push-with-upstream: 多远程且无 origin、未指定 remote → 400 AMBIGUOUS_REMOTE 并列出可用远程', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'remote') return { stdout: 'backup\nmirror\n' }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main' } }, res)
  assert.equal(res.statusCode, 400)
  assert.equal(res.payload.success, false)
  assert.equal(res.payload.errorCode, 'AMBIGUOUS_REMOTE')
  assert.match(res.payload.error, /backup/)
  assert.match(res.payload.error, /mirror/)
  assert.deepEqual(res.payload.remotes, ['backup', 'mirror'])
  assert.equal(calls.some((c) => c.args[0] === 'push'), false)
})

test('push-with-upstream: 多远程包含 origin → 缺省仍选 origin', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'remote') return { stdout: 'backup\norigin\n' }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    if (args[0] === 'push') return { stdout: 'ok\n' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.remote, 'origin')
  assert.deepEqual(calls.find((c) => c.args[0] === 'push').args, ['push', '-u', 'origin', 'main'])
})

test('push-with-upstream: 显式 remote 照常校验并使用指定远程', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'remote') return { stdout: 'backup\nmirror\n' }
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    if (args[0] === 'push') return { stdout: 'ok\n' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main', remote: 'backup' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.remote, 'backup')
  assert.deepEqual(calls.find((c) => c.args[0] === 'push').args, ['push', '-u', 'backup', 'main'])

  const missing = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main', remote: 'nope' } }, missing)
  assert.equal(missing.statusCode, 400)
  assert.equal(missing.payload.errorCode, 'NO_REMOTE')
  assert.match(missing.payload.error, /nope/)
})

test('push-with-upstream: PATH 没有 git → 仍是 500 GIT_NOT_FOUND(不被 NO_REMOTE 吞掉)', async () => {
  const { app } = setup(async (args) => {
    if (args[0] === 'remote') {
      const err = Object.assign(new Error('spawn git ENOENT'), { code: 'ENOENT' })
      return { stdout: '', stderr: '', error: err }
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/git/push-with-upstream', { body: { branch: 'main' } }, res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.payload.errorCode, 'GIT_NOT_FOUND')
})

test('/api/push: 无 remote → 400 NO_REMOTE', async () => {
  const { app, calls } = setup(async (args) => {
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    if (args[0] === 'remote') return { stdout: '' }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/push', { body: {} }, res)
  assert.equal(res.statusCode, 400)
  assert.equal(res.payload.errorCode, 'NO_REMOTE')
  assert.equal(calls.some((c) => c.args[0] === 'push'), false)
})

test('/api/push: 有 remote → 执行 push;失败响应附带 details 原始输出', async () => {
  const { app } = setup(async (args) => {
    if (args[0] === 'rev-parse') return { stdout: 'abc123\n' }
    if (args[0] === 'remote') return { stdout: 'origin\n' }
    if (args[0] === 'push') {
      const err = Object.assign(new Error('Command failed: git push'), {
        code: 128,
        stdout: '',
        stderr: 'fatal: unable to access remote\n'
      })
      throw err
    }
    throw new Error(`unexpected git args: ${args.join(' ')}`)
  })
  const res = makeRes()
  await app.invoke('POST', '/api/push', { body: {} }, res)
  assert.equal(res.statusCode, 500)
  assert.equal(res.payload.success, false)
  assert.equal(res.payload.errorCode, null)
  assert.equal(res.payload.exitCode, 128)
  assert.match(res.payload.details, /fatal: unable to access remote/)
})
