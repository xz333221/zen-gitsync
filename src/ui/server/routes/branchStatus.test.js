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
// src/ui/server/routes/branchStatus.js 单元测试。
// 验证 GET /api/branch-status 的缓存与"push 后10秒同步状态"策略。
//
// 测试不真起 Express,直接调 registerBranchStatusRoutes 注入一个
// mock app,再用 supertest 风格的 mock req/res 触发 handler。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerBranchStatusRoutes } from './branchStatus.js'

/** 最小 express app mock:只实现 get/post + handler 调用 */
function makeApp() {
  const handlers = new Map()  // key = "METHOD path" → handler
  return {
    get(path, handler) { handlers.set(`GET ${path}`, handler) },
    post(path, handler) { handlers.set(`POST ${path}`, handler) },
    invoke(method, path, req = { query: {} }, res = makeRes()) {
      const key = `${method} ${path}`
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

// ========== /api/branch-status 缓存与同步状态 ==========

test('branchStatus: 非 git 仓库 → hasUpstream:false + ahead/behind 0', async () => {
  const app = makeApp()
  const execGitCommandCalls = []
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => { execGitCommandCalls.push(args); return { stdout: '' } },
    getIsGitRepo: () => false,
    getBranchStatusCache: () => ({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }),
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload, { hasUpstream: false, ahead: 0, behind: 0 })
  assert.equal(execGitCommandCalls.length, 0, '非 git 仓库应直接返回,不打 git 子命令')
})

test('branchStatus: push 后 10 秒内 → 直接返回 ahead/behind 0', async () => {
  const app = makeApp()
  let execGitCommandCalls = 0
  const recentPushStatus = {
    justPushed: true,
    pushTime: Date.now() - 3000,  // 3 秒前 push
    validDuration: 10000  // 10 秒有效
  }
  registerBranchStatusRoutes({
    app,
    execGitCommand: async () => { execGitCommandCalls++; return { stdout: 'main' } },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({
      currentBranch: 'feature-x',
      upstreamBranch: 'origin/feature-x',
      lastUpdate: Date.now(),
      cacheTimeout: 5000
    }),
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => recentPushStatus,
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.hasUpstream, true)
  assert.equal(res.payload.upstreamBranch, 'origin/feature-x', '快捷返回也只能用缓存里真实的上游分支名')
  assert.equal(res.payload.ahead, 0)
  assert.equal(res.payload.behind, 0)
  assert.equal(execGitCommandCalls, 0, 'push 同步窗口内不应打 git 子命令')
})

test('branchStatus: push 后 10 秒内但缓存没有 upstream → 不猜 origin/main,走 git 查询', async () => {
  const app = makeApp()
  let execGitCommandCalls = 0
  const recentPushStatus = {
    justPushed: true,
    pushTime: Date.now() - 3000,
    validDuration: 10000
  }
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      execGitCommandCalls++
      if (args[0] === 'symbolic-ref') return { stdout: 'ux-check\n' }
      if (args[0] === 'rev-parse') return { stdout: 'origin/ux-check\n' }
      if (args[0] === 'rev-list') return { stdout: '1\t0\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }),
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => recentPushStatus,
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.upstreamBranch, 'origin/ux-check', '禁止回退猜 origin/main')
  assert.equal(res.payload.ahead, 1)
  assert.ok(execGitCommandCalls >= 3, '缓存未命中必须真的查 git')
})

test('branchStatus: 回归(推送后马上再提交) force=true 绕过 push 快捷返回 + 5秒缓存 → ahead 1', async () => {
  const app = makeApp()
  const calls = []
  let pushStatusSet = null
  const recentPushStatus = {
    justPushed: true,
    pushTime: Date.now() - 2000,
    validDuration: 10000
  }
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      calls.push(args)
      if (args[0] === 'symbolic-ref') return { stdout: 'ux-check\n' }
      if (args[0] === 'rev-parse') return { stdout: 'origin/ux-check\n' }
      if (args[0] === 'rev-list') return { stdout: '1\t0\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({
      currentBranch: 'ux-check',
      upstreamBranch: 'origin/ux-check',
      lastUpdate: Date.now(),
      cacheTimeout: 5000
    }),
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => recentPushStatus,
    setRecentPushStatus: (v) => { pushStatusSet = v }
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: { force: 'true' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.upstreamBranch, 'origin/ux-check')
  assert.equal(res.payload.ahead, 1, '推送后新提交在 force 下必须如实显示 ahead 1')
  assert.equal(res.payload.behind, 0)
  assert.deepEqual(
    calls.map(c => c[0]),
    ['symbolic-ref', 'rev-parse', 'rev-list'],
    'force=true 必须真正执行 git 查询'
  )
  assert.equal(pushStatusSet?.justPushed, false, '真实查询后应清掉 push 快捷标记')
})

test('branchStatus: 切换分支清缓存后 → 重新查 git,不返回旧分支缓存', async () => {
  const app = makeApp()
  let cache = {
    currentBranch: 'old-branch',
    upstreamBranch: 'origin/old-branch',
    lastUpdate: Date.now(),
    cacheTimeout: 5000
  }
  let currentBranch = 'old-branch'
  let upstreamBranch = 'origin/old-branch'
  let calls = 0
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      calls++
      if (args[0] === 'symbolic-ref') return { stdout: `${currentBranch}\n` }
      if (args[0] === 'rev-parse') return { stdout: `${upstreamBranch}\n` }
      if (args[0] === 'rev-list') return { stdout: '3\t1\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => cache,
    setBranchStatusCache: (v) => { cache = v },
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })
  const res1 = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res1)
  assert.equal(res1.payload.upstreamBranch, 'origin/old-branch')
  const callsAfterFirst = calls

  // 模拟 checkout 后 clearBranchCache()（index.js / git.js）
  currentBranch = 'new-branch'
  upstreamBranch = 'origin/new-branch'
  cache = { currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }

  const res2 = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res2)
  assert.equal(res2.payload.upstreamBranch, 'origin/new-branch', '切分支后不能串旧分支缓存')
  assert.equal(res2.payload.ahead, 3)
  assert.ok(calls > callsAfterFirst, '缓存已清应重新打 git 子命令')
})

test('branchStatus: 切换目录后缓存不串(非 git 清缓存 → 切到新仓库重新查)', async () => {
  const app = makeApp()
  let cache = { currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }
  let isGitRepo = true
  let repo = 'A'
  const calls = []
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      calls.push(args)
      if (args[0] === 'symbolic-ref') return { stdout: repo === 'A' ? 'branch-a\n' : 'branch-b\n' }
      if (args[0] === 'rev-parse') return { stdout: repo === 'A' ? 'origin/branch-a\n' : 'origin/branch-b\n' }
      if (args[0] === 'rev-list') return { stdout: repo === 'A' ? '0\t0\n' : '2\t4\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => isGitRepo,
    getBranchStatusCache: () => cache,
    setBranchStatusCache: (v) => { cache = v },
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })

  const resA = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, resA)
  assert.equal(resA.payload.upstreamBranch, 'origin/branch-a')

  // 切到非 git 目录：isGitRepo=false，请求应清空旧仓库缓存
  isGitRepo = false
  const resNonGit = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, resNonGit)
  assert.deepEqual(resNonGit.payload, { hasUpstream: false, ahead: 0, behind: 0 })
  assert.equal(cache.currentBranch, null, '非 git 目录应清掉旧仓库分支缓存')

  // 再切到仓库 B：即使 5s 内也不应复用仓库 A 的分支名
  repo = 'B'
  isGitRepo = true
  const before = calls.length
  const resB = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, resB)
  assert.equal(resB.payload.upstreamBranch, 'origin/branch-b')
  assert.equal(resB.payload.ahead, 2)
  assert.equal(resB.payload.behind, 4)
  assert.ok(calls.length > before, '仓库切换后必须重新查 git')
})

test('branchStatus: push 后 11 秒 → 失效,走 git 子命令', async () => {
  const app = makeApp()
  let execGitCommandCalls = 0
  const recentPushStatus = {
    justPushed: true,
    pushTime: Date.now() - 11000,  // 11 秒前,刚过窗口
    validDuration: 10000
  }
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      execGitCommandCalls++
      if (args[0] === 'symbolic-ref') return { stdout: 'main\n' }
      // rev-list 必须在 rev-parse 之前匹配(都是 rev- 前缀)
      if (args[0] === 'rev-list') return { stdout: '2\t3\n' }
      if (args[0] === 'rev-parse') return { stdout: 'origin/main\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }),
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => recentPushStatus,
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.hasUpstream, true)
  assert.equal(res.payload.ahead, 2)
  assert.equal(res.payload.behind, 3)
  assert.ok(execGitCommandCalls >= 1, '过期后应执行 git 子命令')
})

test('branchStatus: 5 秒缓存命中 → 不打 symbolic-ref / rev-parse', async () => {
  const app = makeApp()
  let execGitCommandCalls = 0
  const branchStatusCache = {
    currentBranch: 'cached-branch',
    upstreamBranch: 'origin/cached-branch',
    lastUpdate: Date.now() - 2000,  // 2 秒前,缓存有效
    cacheTimeout: 5000
  }
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      execGitCommandCalls++
      if (args[0] === 'rev-list') return { stdout: '0\t0\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => branchStatusCache,
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  // 缓存命中时 upstreamBranch 从 cache 读出,不会重新打 rev-parse
  assert.equal(res.payload.upstreamBranch, 'origin/cached-branch')
  // symbolic-ref / rev-parse '@{u}' 应被缓存跳过,只剩 rev-list
  assert.equal(execGitCommandCalls, 1, '缓存命中应只打 1 次 rev-list')
})

test('branchStatus: force=true 强制刷新,绕过 5 秒缓存', async () => {
  const app = makeApp()
  let execGitCommandCalls = 0
  const branchStatusCache = {
    currentBranch: 'stale-branch',
    upstreamBranch: 'origin/stale-branch',
    lastUpdate: Date.now() - 1000,  // 1 秒前,缓存有效
    cacheTimeout: 5000
  }
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      execGitCommandCalls++
      if (args[0] === 'symbolic-ref') return { stdout: 'fresh-branch\n' }
      // rev-list 必须在 rev-parse 之前匹配
      if (args[0] === 'rev-list') return { stdout: '1\t1\n' }
      if (args[0] === 'rev-parse') return { stdout: 'origin/fresh-branch\n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => branchStatusCache,
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: { force: 'true' } }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.upstreamBranch, 'origin/fresh-branch', 'force 应绕过缓存读到新值')
  assert.ok(execGitCommandCalls >= 3, 'force 应触发 3 次 git 子命令(symbolic-ref + rev-parse + rev-list)')
})

test('branchStatus: 无 upstream 时 → hasUpstream:false', async () => {
  const app = makeApp()
  let cacheSet = null
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      if (args[0] === 'symbolic-ref') return { stdout: 'main\n' }
      if (args[0] === 'rev-parse') return { stdout: '\n' }  // 空 → 无 upstream
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }),
    setBranchStatusCache: (v) => { cacheSet = v },
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  assert.deepEqual(res.payload, { hasUpstream: false, ahead: 0, behind: 0 })
  assert.ok(cacheSet, '无 upstream 时应清空缓存')
  assert.equal(cacheSet.currentBranch, null)
})

// 回归:真实 git 在新建分支(无 upstream)上跑 rev-parse @{u} 会抛
// "fatal: no upstream configured"。execGitCommand 的 ignoreError 选项应把
// 这个错误吞成 resolve({stdout:''}) 而非 reject,否则 /api/branch-status
// 直接 500(曾发生在线上:切到无 upstream 的 test 分支后接口红)。
// 旧测试用 mock 返回空 stdout 屏蔽了这条抛错路径,这里用真抛 mock 复现。
test('branchStatus: rev-parse @{u} 抛错(no upstream) → ignoreError 吞下,返回 hasUpstream:false(非 500)', async () => {
  const app = makeApp()
  let cacheSet = null
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args, opts) => {
      if (args[0] === 'symbolic-ref') return { stdout: 'test\n' }
      if (args[0] === 'rev-parse' && args.includes('@{u}')) {
        // 复刻真实 git 行为:无 upstream 时非零退出 + stderr
        const err = new Error("Command failed: git rev-parse --abbrev-ref --symbolic-full-name @{u}\nfatal: no upstream configured for branch 'test'\n")
        err.code = 128
        err.stderr = "fatal: no upstream configured for branch 'test'\n"
        err.stdout = ''
        // execGitCommand 真实实现:ignoreError=true → resolve({stdout:''})
        if (opts && opts.ignoreError) return { stdout: '' }
        throw err
      }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 }),
    setBranchStatusCache: (v) => { cacheSet = v },
    getRecentPushStatus: () => ({ justPushed: false, pushTime: 0, validDuration: 10000 }),
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch-status', { query: {} }, res)
  assert.equal(res.statusCode, 200, '应 200,不应 500')
  assert.deepEqual(res.payload, { hasUpstream: false, ahead: 0, behind: 0 })
  assert.ok(cacheSet, '无 upstream 时应清空缓存')
})

// ========== /api/branch ==========

test('branchStatus: /api/branch 返回 trim 后的分支名', async () => {
  const app = makeApp()
  registerBranchStatusRoutes({
    app,
    execGitCommand: async (args) => {
      if (args[0] === 'symbolic-ref') return { stdout: '  develop  \n' }
      return { stdout: '' }
    },
    getIsGitRepo: () => true,
    getBranchStatusCache: () => ({}),
    setBranchStatusCache: () => {},
    getRecentPushStatus: () => ({}),
    setRecentPushStatus: () => {}
  })
  const res = makeRes()
  await app.invoke('GET', '/api/branch', { query: {} }, res)
  assert.equal(res.statusCode, 200)
  assert.equal(res.payload.branch, 'develop', '应 trim 前后空白')
})
