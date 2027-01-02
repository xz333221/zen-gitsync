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
// 回归测试:Git 用户信息(user.name / user.email)的读取与回填。
//
// 背景:user.name / user.email 是用户级/全局属性,与"当前目录是否为 Git
// 仓库"无关。但调用方曾把它锁在 isGitRepo 分支里,导致打开非 Git 仓库
// 目录时 userName 停留在初始空串,右上角误报"未配置"。
// 本文件锁定两件事:
//   1. getUserInfo() 自身不依赖 isGitRepo,且缺项时如实回填已有那一项;
//   2. $reset() 确实会清空用户信息 —— 这正是切目录后必须重拉的缘由。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useConfigStore } from './configStore'
import { nextTick } from 'vue'
import { useGitStore, DEFAULT_INITIAL_COMMIT_MESSAGE, findGeneratedDirPrefix, buildInitialCommitGitignoreRules } from './gitStore'
import { ElMessage, ElMessageBox } from 'element-plus'

function stubUserInfo(payload: unknown, { fail = false }: { fail?: boolean } = {}) {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/user-info') {
      if (fail) throw new Error('network down')
      return new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }
    return new Response(JSON.stringify({}), { status: 200 })
  }))
}

describe('gitStore.getUserInfo', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('name 与 email 齐全时都回填', async () => {
    stubUserInfo({ name: 'xuze', email: '569552263@qq.com' })
    const store = useGitStore()

    await store.getUserInfo()

    expect(store.userName).toBe('xuze')
    expect(store.userEmail).toBe('569552263@qq.com')
  })

  test('回归:只配了 name 没配 email 时,name 仍应显示', async () => {
    // 旧实现是 `if (data.name && data.email)` —— 任一项缺失就整体不赋值,
    // 已配好的 name 被一起吞掉,UI 反而误报"未配置"。只配 name 是很常见的
    // 状态,必须能正常显示,由 UI 侧 (!userName || !userEmail) 决定提示。
    stubUserInfo({ name: 'xuze', email: '' })
    const store = useGitStore()

    await store.getUserInfo()

    expect(store.userName).toBe('xuze')
    expect(store.userEmail).toBe('')
  })

  test('回归:只配了 email 没配 name 时,email 仍应回填', async () => {
    stubUserInfo({ name: '', email: '569552263@qq.com' })
    const store = useGitStore()

    await store.getUserInfo()

    expect(store.userEmail).toBe('569552263@qq.com')
    expect(store.userName).toBe('')
  })

  test('用户信息不依赖 isGitRepo,非 Git 仓库目录同样能拿到', async () => {
    // 后端走 `git config user.name`(不带 --global),按 local > global >
    // system 层级读取,在非仓库目录也会 fallback 到全局值。
    stubUserInfo({ name: 'xuze', email: '569552263@qq.com' })
    const store = useGitStore()
    store.isGitRepo = false

    await store.getUserInfo()

    expect(store.isGitRepo).toBe(false)
    expect(store.userName).toBe('xuze')
    expect(store.userEmail).toBe('569552263@qq.com')
  })

  test('请求失败时静默降级,不抛出且保留原值', async () => {
    stubUserInfo(null, { fail: true })
    const store = useGitStore()
    store.userName = 'cached'

    await expect(store.getUserInfo()).resolves.toBeUndefined()

    expect(store.userName).toBe('cached')
  })

  test('$reset() 会清空用户信息 —— 故切目录后必须重拉', async () => {
    // 这条锁定 DirectorySelector 里 `$reset(); getUserInfo()` 的必要性:
    // 少了后面那句,切到非 Git 仓库目录后右上角就会误报"未配置"。
    stubUserInfo({ name: 'xuze', email: '569552263@qq.com' })
    const store = useGitStore()
    await store.getUserInfo()
    expect(store.userName).toBe('xuze')

    store.$reset()
    expect(store.userName).toBe('')
    expect(store.userEmail).toBe('')

    await store.getUserInfo()
    expect(store.userName).toBe('xuze')
  })
})

// ---------------------------------------------------------------------------
// createInitialCommit:空态面板"初始化并提交"一键流程的回归测试。
//
// 背景:此前"初始化 Git 仓库"按钮只做 git init(+ 可选 add remote),
// 用户还得回提交框手敲一句提交信息才能产生首个 commit。现在把
// addAllToStage + commitChanges 串进同一个点击里,commitChanges 内部已含
// "首次提交后自动 push -u 建上游",所以一次点击可以从 init 走到 push。
//
// 本组锁定 4 件事:
//   1. 有可提交文件 → 暂存 + 提交,提交信息用默认值;
//   2. 空目录(暂存区为空)→ 返回 skipped-no-files 且绝不调用 commit,
//      否则 git 会抛原始的 "nothing to commit" 给用户看;
//   3. 仓库已有提交 → 返回 skipped-has-commits 且不做任何 git 操作
//      (防御目录被外部 git init 的并发场景,避免在既有历史上多压提交);
//   4. 提交失败 → 如实返回 failed,不谎报成功。
// ---------------------------------------------------------------------------
describe('gitStore.createInitialCommit', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // 桩掉一键流程会碰到的所有后端接口,并记录调用顺序与请求体便于断言
  function stubRepoApi(options: {
    porcelain?: string
    commitOk?: boolean
    addAllOk?: boolean
  } = {}) {
    const calls: string[] = []
    const commitBodies: any[] = []

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
      const target = String(url)
      calls.push(target)
      const json = (payload: unknown) => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })

      if (target.startsWith('/api/add-all')) {
        return json({ success: options.addAllOk !== false })
      }
      if (target.startsWith('/api/status_porcelain')) {
        // 代表 add-all 之后的暂存区状态:index 侧有变更 → parseStatusPorcelain 归为 'added'
        return json({ status: options.porcelain ?? '' })
      }
      if (target.startsWith('/api/commit')) {
        commitBodies.push(JSON.parse(init?.body || '{}'))
        return json({ success: options.commitOk !== false })
      }
      if (target.startsWith('/api/log')) {
        // fetchLog 在 commitChanges 的 autoRefresh 里被 await,必须返回合法形状
        return json({ data: [] })
      }
      return json({})
    }))

    return { calls, commitBodies }
  }

  test('有可提交文件时:暂存并提交,提交信息用默认值', async () => {
    const { calls, commitBodies } = stubRepoApi({ porcelain: 'A  index.html\nA  README.md' })
    const store = useGitStore()
    store.isGitRepo = true

    const result = await store.createInitialCommit()

    expect(result).toBe('committed')
    expect(calls.some(u => u.startsWith('/api/add-all'))).toBe(true)
    expect(calls.some(u => u.startsWith('/api/commit'))).toBe(true)
    expect(commitBodies[0].message).toBe(DEFAULT_INITIAL_COMMIT_MESSAGE)
  })

  test('回归:空目录时跳过提交,不把 "nothing to commit" 抛给用户', async () => {
    // 目录里没有任何可提交文件(空目录 / 文件全被 .gitignore 忽略)时,
    // 直接 git commit 会失败并弹出 git 原始报错。必须提前拦掉。
    const { calls } = stubRepoApi({ porcelain: '' })
    const store = useGitStore()
    store.isGitRepo = true

    const result = await store.createInitialCommit()

    expect(result).toBe('skipped-no-files')
    expect(calls.some(u => u.startsWith('/api/add-all'))).toBe(true)
    expect(calls.some(u => u.startsWith('/api/commit'))).toBe(false)
  })

  test('回归:仓库已有提交时不补首次提交,且不执行任何 git 操作', async () => {
    const { calls } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true
    // log 非空 == 已经有提交(刚 init 的仓库处于 unborn HEAD,log 为空)
    store.log = [{ hash: 'deadbeef', message: 'existing' } as any]

    const result = await store.createInitialCommit()

    expect(result).toBe('skipped-has-commits')
    expect(calls.length).toBe(0)
  })

  test('提交失败时如实返回 failed', async () => {
    stubRepoApi({ porcelain: 'A  index.html', commitOk: false })
    const store = useGitStore()
    store.isGitRepo = true

    const result = await store.createInitialCommit()

    expect(result).toBe('failed')
  })

  test('传入空白消息时回退到默认提交信息', async () => {
    const { commitBodies } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true

    await store.createInitialCommit('   ')

    expect(commitBodies[0].message).toBe(DEFAULT_INITIAL_COMMIT_MESSAGE)
  })

  test('非 Git 仓库时暂存失败,返回 failed 而不是提交', async () => {
    const { calls } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = false

    const result = await store.createInitialCommit()

    expect(result).toBe('failed')
    expect(calls.length).toBe(0)
  })

  // ── 规模预检:疑似漏了 .gitignore ──────────────────────────────────────
  //
  // 背景:一键初始化会对整个目录执行 `git add .`。目录缺 .gitignore 时
  // node_modules / dist 会被整体写进首个提交 —— 实测一个只有 20 多个源文件的
  // Vue 项目因此提了 4298 个文件(node_modules 占 4272 / 114MB),推到远端后
  // 仓库 20MB,最后只能重写历史才清得掉。
  //
  // 本组锁定:可疑规模必须在**暂存之前**就拦下并交回调用方,而不是先提交再提示
  // (那时文件已经进 Git 历史了)。同时要保证正常项目不被误拦。
  test('文件数超过阈值时返回 confirm-required,且不暂存不提交', async () => {
    const { calls } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true
    // 1100 个普通源文件:不命中生成目录,只能靠总数阈值触发
    store.fileList = Array.from({ length: 1100 }, (_, i) => ({ path: `src/f${i}.ts`, type: 'untracked' }))

    const result = await store.createInitialCommit()

    expect(result).toBe('confirm-required')
    expect(calls.some(u => u.startsWith('/api/add-all'))).toBe(false)
    expect(calls.some(u => u.startsWith('/api/commit'))).toBe(false)
    expect(store.initialCommitScope?.total).toBe(1100)
    expect(store.initialCommitScope?.suspicious).toBe(true)
  })

  test('命中生成目录时即使文件很少也拦截,并识别多级路径', async () => {
    const { calls } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true
    // node_modules 不在仓库根(在 frontend 下),所以不能只看顶层目录名
    store.fileList = [
      { path: 'README.md', type: 'untracked' },
      { path: 'frontend/node_modules/vue/index.js', type: 'untracked' },
      { path: 'frontend/node_modules/vue/package.json', type: 'untracked' }
    ]

    const result = await store.createInitialCommit()

    expect(result).toBe('confirm-required')
    expect(calls.some(u => u.startsWith('/api/add-all'))).toBe(false)
    expect(store.initialCommitScope?.total).toBe(3)
    // 明细里要给出"到底是哪个目录",否则确认框无从判断
    expect(store.initialCommitScope?.generated).toEqual([
      { path: 'frontend/node_modules', count: 2 }
    ])
  })

  test('规模正常的项目不被误拦,直接走到提交', async () => {
    const { calls, commitBodies } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true
    store.fileList = [
      { path: 'README.md', type: 'untracked' },
      { path: 'src/index.ts', type: 'untracked' },
      // 文件名里含 dist,但它不是"目录段",不该被当成生成目录
      { path: 'docs/dist.md', type: 'untracked' }
    ]

    const result = await store.createInitialCommit()

    expect(result).toBe('committed')
    expect(calls.some(u => u.startsWith('/api/add-all'))).toBe(true)
    expect(commitBodies[0].message).toBe(DEFAULT_INITIAL_COMMIT_MESSAGE)
  })

  test('force=true 时跳过预检(用户已看过明细并选择继续)', async () => {
    const { calls, commitBodies } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true
    store.fileList = Array.from({ length: 1100 }, (_, i) => ({ path: `node_modules/p${i}/index.js`, type: 'untracked' }))

    const result = await store.createInitialCommit(DEFAULT_INITIAL_COMMIT_MESSAGE, { force: true })

    expect(result).toBe('committed')
    expect(calls.some(u => u.startsWith('/api/add-all'))).toBe(true)
    expect(commitBodies[0].message).toBe(DEFAULT_INITIAL_COMMIT_MESSAGE)
  })

  test('预检不做任何网络请求(只读已有状态)', async () => {
    const { calls } = stubRepoApi({ porcelain: 'A  index.html' })
    const store = useGitStore()
    store.isGitRepo = true
    store.fileList = [{ path: 'node_modules/vue/index.js', type: 'untracked' }]

    await store.createInitialCommit()

    // 拦住之后必须一个请求都没发出去 —— 否则"拦截"就没意义了
    expect(calls.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// refreshStatusOnFocus:页面重新聚焦时的静默刷新。
//
// 背景:窗口 focus / 标签页 visible 时会重拉文件状态 + 分支上下游,但右侧
// 提交历史只 watch gitStore.log,感知不到这些变化 —— 用户在 VSCode / CLI /
// 本项目的编排台里提交完切回窗口,左侧列表更新了、右侧提交历史还是旧的。
// 所以聚焦刷新要多做一件事:比对刷新前后的工作区状态指纹,**变了**才派发
// git-log-auto-refresh 让 LogList 重拉(LogList 那边保留自己的筛选条件)。
//
// 本组锁定 3 件事:
//   1. 状态没变 → 一个事件都不派(alt-tab 是高频路径,不能每次都刷 log);
//   2. 状态变了 → 派且只派一次(visibilitychange 与 focus 会同时触发);
//   3. 非 Git 仓库 / 重复调用都不产生额外请求。
// ---------------------------------------------------------------------------
describe('gitStore.refreshStatusOnFocus', () => {
  // porcelain 可变的桩:测试中途改它就能模拟"用户在外面动了仓库"
  function stubFocusApi(getPorcelain: () => string) {
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const target = String(url)
      calls.push(target)
      const json = (payload: unknown) => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
      if (target.startsWith('/api/status_porcelain')) {
        return json({ status: getPorcelain() })
      }
      if (target.startsWith('/api/branch-status')) {
        // 恒定不变 → getBranchStatus 自己的自动刷 log 分支不会掺进来
        return json({ hasUpstream: false, ahead: 0, behind: 0 })
      }
      return json({})
    }))
    return calls
  }

  let autoRefreshEvents: Event[] = []
  const onAutoRefresh = (e: Event) => { autoRefreshEvents.push(e) }

  beforeEach(() => {
    setActivePinia(createPinia())
    autoRefreshEvents = []
    window.addEventListener('git-log-auto-refresh', onAutoRefresh)
  })

  afterEach(() => {
    window.removeEventListener('git-log-auto-refresh', onAutoRefresh)
    vi.unstubAllGlobals()
  })

  test('工作区状态没变 → 不派事件(切一下窗口不该刷提交历史)', async () => {
    let porcelain = ' M src/a.ts'
    const calls = stubFocusApi(() => porcelain)
    const store = useGitStore()
    store.isGitRepo = true

    await store.fetchStatus()      // 建立基线:fileList = [src/a.ts]
    await store.refreshStatusOnFocus()

    expect(autoRefreshEvents.length).toBe(0)
    // 状态确实重拉了,只是没连带刷 log
    expect(calls.some(u => u.startsWith('/api/status_porcelain'))).toBe(true)
  })

  test('工作区状态变了 → 派发事件让右侧提交历史重拉', async () => {
    // 这正是编排台 agent 的典型流程:提交并 push 后,工作区从"有改动"变干净,
    // 而 ahead/behind 全程是 0 —— 只靠分支状态永远发现不了 log 该刷
    let porcelain = ' M src/a.ts'
    const calls = stubFocusApi(() => porcelain)
    const store = useGitStore()
    store.isGitRepo = true

    await store.fetchStatus()
    porcelain = ''                  // 外部提交完成
    await store.refreshStatusOnFocus()

    expect(autoRefreshEvents.length).toBe(1)
    expect(calls.some(u => u.startsWith('/api/status_porcelain'))).toBe(true)
  })

  test('同一时刻重复调用只跑一轮(visibilitychange 与 window focus 同时触发)', async () => {
    let porcelain = ' M src/a.ts'
    const calls = stubFocusApi(() => porcelain)
    const store = useGitStore()
    store.isGitRepo = true

    await store.fetchStatus()
    porcelain = ' M src/a.ts\nA  src/b.ts'
    await Promise.all([store.refreshStatusOnFocus(), store.refreshStatusOnFocus()])

    // 基线那一次 + 两轮并发里跑成的一轮 = 2 次,不能是 3 次
    expect(calls.filter(u => u.startsWith('/api/status_porcelain')).length).toBe(2)
    expect(autoRefreshEvents.length).toBe(1)
  })

  test('非 Git 仓库直接短路,不发任何请求', async () => {
    const calls = stubFocusApi(() => '')
    const store = useGitStore()
    store.isGitRepo = false

    await store.refreshStatusOnFocus()

    expect(calls.length).toBe(0)
    expect(autoRefreshEvents.length).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// ensureGitignore:补 .gitignore 的安全边界。
//
// 这是"拦截 → 一键补忽略规则"里的写盘环节,风险在于改动用户自己维护的
// .gitignore。锁定三点:已有内容原样保留、重复规则不重复追加、
// 无可加规则时不写文件(避免无谓地改动文件 mtime)。
// ---------------------------------------------------------------------------
describe('gitStore.ensureGitignore', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  // GET 走 /api/editor/file?path=...,没有 init;写入走同一路径的 PUT
  function stubEditorFile(
    options: { existing?: string | null; writeOk?: boolean; writeError?: string } = {}
  ) {
    const putBodies: any[] = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: any) => {
      const json = (payload: unknown) => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
      if (init?.method === 'PUT') {
        putBodies.push(JSON.parse(init.body || '{}'))
        return json(options.writeOk === false
          ? { success: false, error: options.writeError ?? 'boom' }
          : { success: true })
      }
      // existing === null 表示文件不存在(后端返回 success:false)
      return options.existing === null
        ? json({ success: false, error: 'ENOENT' })
        : json({ success: true, content: options.existing ?? '' })
    }))
    return { putBodies }
  }

  test('保留原有内容,只追加缺失规则', async () => {
    const { putBodies } = stubEditorFile({ existing: '# 我的规则\nnode_modules\n*.log\n' })
    const store = useGitStore()

    const result = await store.ensureGitignore(['node_modules/', 'dist/'])

    expect(result.ok).toBe(true)
    // node_modules 已在(.gitignore 里带不带斜杠都算同一条),只该补 dist/
    expect(result.added).toEqual(['dist/'])
    expect(putBodies.length).toBe(1)
    expect(putBodies[0].path).toBe('.gitignore')
    expect(putBodies[0].content).toBe('# 我的规则\nnode_modules\n*.log\ndist/\n')
  })

  test('.gitignore 不存在时创建并写入规则', async () => {
    const { putBodies } = stubEditorFile({ existing: null })
    const store = useGitStore()

    const result = await store.ensureGitignore(['frontend/node_modules/'])

    expect(result.ok).toBe(true)
    expect(result.added).toEqual(['frontend/node_modules/'])
    expect(putBodies[0].content).toBe('frontend/node_modules/\n')
  })

  test('规则都已存在时不写文件', async () => {
    const { putBodies } = stubEditorFile({ existing: 'node_modules/\ndist/\n' })
    const store = useGitStore()

    const result = await store.ensureGitignore(['node_modules/', 'dist/'])

    expect(result.ok).toBe(true)
    expect(result.added).toEqual([])
    expect(putBodies.length).toBe(0)
  })

  test('写入失败时如实返回 ok=false 与原因,不谎报成功', async () => {
    const { putBodies } = stubEditorFile({ existing: null, writeOk: false, writeError: '磁盘只读' })
    const store = useGitStore()

    const result = await store.ensureGitignore(['node_modules/'])

    expect(putBodies.length).toBe(1)
    expect(result.ok).toBe(false)
    expect(result.error).toBe('磁盘只读')
  })
})

// ---------------------------------------------------------------------------
// findGeneratedDirPrefix / buildInitialCommitGitignoreRules
//
// 前者决定"哪些文件算生成产物",后者决定"往用户 .gitignore 里写什么"。
// 两者串起来就是"拦截 → 一键补规则"的判定核心:
//   - 判错 → 要么漏拦(node_modules 进了首个提交),要么误拦(正常源码项目被卡)
//   - 规则拼错 → 直接写坏用户的 .gitignore
// 所以单独锁死边界。
// ---------------------------------------------------------------------------
describe('findGeneratedDirPrefix', () => {
  test('命中根级生成目录', () => {
    expect(findGeneratedDirPrefix('node_modules/vue/index.js')).toBe('node_modules')
    expect(findGeneratedDirPrefix('dist/bundle.js')).toBe('dist')
  })

  test('命中多级路径,返回截止生成目录的前缀', () => {
    expect(findGeneratedDirPrefix('frontend/node_modules/vue/index.js')).toBe('frontend/node_modules')
    expect(findGeneratedDirPrefix('packages/a/.next/server/x.js')).toBe('packages/a/.next')
  })

  test('大小写不敏感(node_modules / NODE_MODULES 都算)', () => {
    expect(findGeneratedDirPrefix('NODE_MODULES/vue/index.js')).toBe('NODE_MODULES')
  })

  test('只看目录段:恰好叫 dist 的文件不算生成产物', () => {
    // 这是最容易写错的地方 —— 若改成对整条路径 includes(),
    // docs/dist.md 会被误判成生成产物,导致正常项目被拦。
    expect(findGeneratedDirPrefix('docs/dist.md')).toBeNull()
    expect(findGeneratedDirPrefix('src/build.ts')).toBeNull()
  })

  test('普通源文件与空路径返回 null', () => {
    expect(findGeneratedDirPrefix('src/index.ts')).toBeNull()
    expect(findGeneratedDirPrefix('README.md')).toBeNull()
    expect(findGeneratedDirPrefix('')).toBeNull()
  })

  test('生成目录本身作为最后一段时不算(由上层保证只传文件路径)', () => {
    // 传入 'node_modules' 这种纯目录名时,最后一段被当作文件名,不命中
    expect(findGeneratedDirPrefix('node_modules')).toBeNull()
  })
})

describe('buildInitialCommitGitignoreRules', () => {
  test('生成目录带 / 后缀,并补上工具运行产物 .port', () => {
    const rules = buildInitialCommitGitignoreRules({
      total: 10,
      generated: [
        { path: 'node_modules', count: 8 },
        { path: 'frontend/dist', count: 2 }
      ],
      topDirs: [],
      suspicious: true
    })

    expect(rules).toEqual(['node_modules/', 'frontend/dist/', '.port'])
  })

  test('即使没有命中生成目录,也要带上 .port', () => {
    // `g ui` 会把监听端口写进 cwd/.port。若这里不带上,用户点完"补充 .gitignore"
    // 首个提交仍会带上 .port —— 正是本功能想避免的那类噪音。
    const rules = buildInitialCommitGitignoreRules({
      total: 1200,
      generated: [],
      topDirs: [{ path: 'src', count: 1200 }],
      suspicious: true
    })

    expect(rules).toEqual(['.port'])
  })

  test('scope 为 null 时仍返回 .port,不抛异常', () => {
    // 确认框渲染依赖 store.initialCommitScope,理论上不会为 null;
    // 但模板侧已按可选链取值,这里保证不会因为 null 崩掉。
    expect(buildInitialCommitGitignoreRules(null)).toEqual(['.port'])
  })

  test('幂等:同一 scope 反复调用结果一致', () => {
    const scope = {
      total: 3,
      generated: [{ path: 'node_modules', count: 3 }],
      topDirs: [],
      suspicious: true
    }

    expect(buildInitialCommitGitignoreRules(scope)).toEqual(buildInitialCommitGitignoreRules(scope))
  })
})

// ---------------------------------------------------------------------------
// 提交范围（选择模式）+ 发布分支（普通提交不自动推送）回归测试
// ---------------------------------------------------------------------------
function stubCommitApi(options: {
  porcelain?: string
  branchStatus?: any
  commitSuccess?: boolean
  pushSuccess?: boolean
} = {}) {
  const calls: { url: string; body?: any }[] = []
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
    const target = String(url)
    const body = init?.body ? JSON.parse(init.body) : undefined
    calls.push({ url: target, body })
    const json = (payload: unknown) => new Response(JSON.stringify(payload), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    })
    if (target.startsWith('/api/add-files')) {
      return json({ success: true, successCount: body?.filePaths?.length ?? 0 })
    }
    if (target.startsWith('/api/add-all')) return json({ success: true })
    if (target.startsWith('/api/status_porcelain')) return json({ status: options.porcelain ?? '' })
    if (target.startsWith('/api/commit')) return json({ success: options.commitSuccess !== false })
    if (target.startsWith('/api/log')) return json({ data: [] })
    if (target.startsWith('/api/branch-status')) {
      return json(options.branchStatus ?? { hasUpstream: false, ahead: 0, behind: 0 })
    }
    if (target.startsWith('/api/branches')) return json({ branches: [] })
    if (target.startsWith('/api/git/push-with-upstream')) {
      return json(options.pushSuccess !== false ? { success: true } : { success: false, error: 'boom' })
    }
    if (target.startsWith('/api/push')) return json({ success: true })
    return json({})
  }))
  return { calls }
}

function collectVNodeText(node: any): string {
  if (typeof node === 'string') return node
  if (Array.isArray(node)) return node.map(collectVNodeText).join('')
  if (node && typeof node === 'object') return collectVNodeText(node.children)
  return ''
}

function findVNode(node: any, predicate: (n: any) => boolean): any {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findVNode(child, predicate)
      if (found) return found
    }
    return null
  }
  if (predicate(node)) return node
  if (node.children !== undefined) return findVNode(node.children, predicate)
  return null
}

describe('gitStore 选择模式提交范围', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(ElMessageBox.confirm).mockReset()
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as any)
    ;(ElMessage as any).mockClear?.()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function setupSelection(selection: string[], files: { path: string; type: string }[]) {
    const store = useGitStore()
    store.isGitRepo = true
    store.isSelectionMode = true
    store.selectedFiles = new Set(selection)
    store.fileList = files
    return store
  }

  test('无额外已暂存内容：直接提交所选路径，不多弹确认', async () => {
    const { calls } = stubCommitApi()
    const store = setupSelection(['notes.txt', 'draft.txt'], [
      { path: 'notes.txt', type: 'modified' },
      { path: 'draft.txt', type: 'untracked' },
    ])

    const ok = await store.stageSelectedAndCommit('msg', false)

    expect(ok).toBe(true)
    expect(ElMessageBox.confirm).not.toHaveBeenCalled()
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit?.body.paths.slice().sort()).toEqual(['draft.txt', 'notes.txt'])
    const addFiles = calls.find(c => c.url.startsWith('/api/add-files'))
    expect(addFiles?.body.filePaths.slice().sort()).toEqual(['draft.txt', 'notes.txt'])
  })

  test('存在额外已暂存内容 → 选「仅提交所选」：列出文件且只提交所选', async () => {
    const { calls } = stubCommitApi()
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as any)
    const store = setupSelection(['notes.txt'], [
      { path: 'app.js', type: 'added' },
      { path: 'notes.txt', type: 'modified' },
    ])

    const ok = await store.stageSelectedAndCommit('msg', false)

    expect(ok).toBe(true)
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    const [content, , opts] = vi.mocked(ElMessageBox.confirm).mock.calls[0] as any[]
    expect(collectVNodeText(content)).toContain('app.js')
    expect(opts.confirmButtonText).toBe('@C298B:仅提交所选 {count} 个')
    expect(opts.cancelButtonText).toBe('@C298B:包含已暂存，共 {count} 个')
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit?.body.paths).toEqual(['notes.txt'])
  })

  test('存在额外已暂存内容 → 选「包含已暂存」：走全量提交（不带 paths）', async () => {
    const { calls } = stubCommitApi()
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel' as any)
    const store = setupSelection(['notes.txt'], [
      { path: 'app.js', type: 'added' },
      { path: 'notes.txt', type: 'modified' },
    ])

    const ok = await store.stageSelectedAndCommit('msg', false)

    expect(ok).toBe(true)
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit).toBeTruthy()
    expect(commit?.body.paths).toBeUndefined()
  })

  test('关闭确认框 → 中止，不暂存也不提交', async () => {
    const { calls } = stubCommitApi()
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('close' as any)
    const store = setupSelection(['notes.txt'], [
      { path: 'app.js', type: 'added' },
      { path: 'notes.txt', type: 'modified' },
    ])

    const ok = await store.stageSelectedAndCommit('msg', false)

    expect(ok).toBe(false)
    expect(calls.some(c => c.url.startsWith('/api/add-files'))).toBe(false)
    expect(calls.some(c => c.url.startsWith('/api/commit'))).toBe(false)
  })

  test('一键推送所中也走范围提交，随后才调用 /api/push', async () => {
    const { calls } = stubCommitApi()
    const store = setupSelection(['notes.txt'], [
      { path: 'app.js', type: 'added' },
      { path: 'notes.txt', type: 'modified' },
    ])

    const ok = await store.stageSelectedAndCommitAndPush('msg', false)

    expect(ok).toBe(true)
    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit?.body.paths).toEqual(['notes.txt'])
    const pushIndex = calls.findIndex(c => c.url.startsWith('/api/push'))
    const commitIndex = calls.findIndex(c => c.url.startsWith('/api/commit'))
    expect(pushIndex).toBeGreaterThan(commitIndex)
  }, 10000)
})

describe('gitStore 普通提交不自动推送 / 显式发布分支', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(ElMessageBox.confirm).mockReset()
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as any)
    ;(ElMessage as any).mockClear?.()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function remote(name: string) {
    return {
      name,
      fetchUrl: `git@example.com:${name}.git`,
      pushUrls: [`git@example.com:${name}.git`],
      hasExplicitPushUrls: false,
      isPushDefault: false,
      isUpstream: false,
    }
  }

  test('普通提交无上游时只 POST /api/commit，绝不自动 push-with-upstream', async () => {
    const { calls } = stubCommitApi()
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'feat/scope'
    store.hasUpstream = false
    store.remotes = [remote('backup')]
    store.remoteUrl = 'git@example.com:backup.git'

    const ok = await store.commitChanges('local only', false, { autoRefresh: false })

    expect(ok).toBe(true)
    expect(calls.some(c => c.url.startsWith('/api/commit'))).toBe(true)
    expect(calls.some(c => c.url.startsWith('/api/git/push-with-upstream'))).toBe(false)
  })

  test('提交成功提示附带「发布分支」按钮，点击后才用真实远程名发布', async () => {
    const { calls } = stubCommitApi({
      branchStatus: { hasUpstream: true, upstreamBranch: 'backup/feat/scope', ahead: 0, behind: 0 },
    })
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'feat/scope'
    store.hasUpstream = false
    store.remotes = [remote('backup')]
    store.remoteUrl = 'git@example.com:backup.git'

    await store.commitChanges('local only', false, { autoRefresh: false })

    const messageCalls = (ElMessage as any).mock.calls.map((c: any[]) => c[0])
    const withButton = messageCalls.find((m: any) => m?.message && typeof m.message === 'object')
    expect(withButton).toBeTruthy()
    const button = findVNode(withButton.message, n => n.type === 'button')
    expect(button).toBeTruthy()
    // 按钮文案明确写出目标分支与远程
    expect(collectVNodeText(button)).toContain('@13D1C:发布 {branch} 到 {remote}')
    expect(calls.some(c => c.url.startsWith('/api/git/push-with-upstream'))).toBe(false)

    await button.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))

    const push = calls.find(c => c.url.startsWith('/api/git/push-with-upstream'))
    expect(push?.body).toEqual({ branch: 'feat/scope', remote: 'backup' })
    expect(store.hasUpstream).toBe(true)
    expect(store.upstreamBranch).toBe('backup/feat/scope')
  })

  test('resolvePublishRemoteName：单远程用该远程；多远程优先 origin，否则第一个', () => {
    const store = useGitStore()
    store.remotes = []
    store.remoteUrl = ''
    expect(store.resolvePublishRemoteName()).toBe('')
    store.remoteUrl = 'git@example.com:x.git'
    expect(store.resolvePublishRemoteName()).toBe('origin')

    store.remotes = [remote('backup')]
    expect(store.resolvePublishRemoteName()).toBe('backup')

    store.remotes = [remote('backup'), remote('mirror')]
    expect(store.resolvePublishRemoteName()).toBe('backup')

    store.remotes = [remote('mirror'), remote('origin')]
    expect(store.resolvePublishRemoteName()).toBe('origin')
  })

  test('仅配置非 origin 远程时，publishCurrentBranch 用实际远程名并写对 upstreamBranch', async () => {
    const { calls } = stubCommitApi({
      branchStatus: { hasUpstream: true, upstreamBranch: 'backup/feature-x', ahead: 0, behind: 0 },
    })
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'feature-x'
    store.hasUpstream = false
    store.remotes = [remote('backup')]

    const ok = await store.publishCurrentBranch()

    expect(ok).toBe(true)
    const push = calls.find(c => c.url.startsWith('/api/git/push-with-upstream'))
    expect(push?.body).toEqual({ branch: 'feature-x', remote: 'backup' })
    expect(store.hasUpstream).toBe(true)
    expect(store.upstreamBranch).toBe('backup/feature-x')
  })

  test('初始化向导 createInitialCommit 显式携带发布意图（仅在向导流程自动发布）', async () => {
    const { calls } = stubCommitApi({
      porcelain: 'A  index.html',
      branchStatus: { hasUpstream: true, upstreamBranch: 'backup/main', ahead: 0, behind: 0 },
    })
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'main'
    store.hasUpstream = false
    store.remotes = [remote('backup')]

    const result = await store.createInitialCommit()

    expect(result).toBe('committed')
    const push = calls.find(c => c.url.startsWith('/api/git/push-with-upstream'))
    expect(push?.body).toEqual({ branch: 'main', remote: 'backup' })
  })
  test('发布提示按钮：切分支后点击已过期，提示过期且不发请求', async () => {
    const { calls } = stubCommitApi()
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'ux'
    store.hasUpstream = false
    store.remotes = [remote('backup')]
    store.remoteUrl = 'git@example.com:backup.git'

    await store.commitChanges('local only', false, { autoRefresh: false })
    const messageCalls = (ElMessage as any).mock.calls.map((c: any[]) => c[0])
    const withButton = messageCalls.find((m: any) => m?.message && typeof m.message === 'object')
    const button = findVNode(withButton.message, n => n.type === 'button')
    expect(button).toBeTruthy()

    store.currentBranch = 'second'
    ;(ElMessage as any).warning?.mockClear?.()
    await button.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 10))

    expect(calls.some(c => c.url.startsWith('/api/git/push-with-upstream'))).toBe(false)
    expect((ElMessage as any).warning).toHaveBeenCalledWith('@13D1C:操作已过期，当前分支或仓库已变化')
  })

  test('切分支 / 切项目 / 远程变更会关闭旧的发布提示（只关这一条）', async () => {
    for (const mutate of [
      async (store: any) => { store.currentBranch = 'other' },
      async (store: any) => { store.remotes = [remote('mirror')] },
    ]) {
      setActivePinia(createPinia())
      const close = vi.fn()
      const originalImpl = vi.mocked(ElMessage).getMockImplementation()
      vi.mocked(ElMessage).mockImplementation((() => ({ close })) as any)
      const { calls } = stubCommitApi()
      const store = useGitStore()
      store.isGitRepo = true
      store.currentBranch = 'ux'
      store.hasUpstream = false
      store.remotes = [remote('backup')]
      store.remoteUrl = 'git@example.com:backup.git'

      await store.commitChanges('local only', false, { autoRefresh: false })
      expect(calls.some(c => c.url.startsWith('/api/git/push-with-upstream'))).toBe(false)

      await mutate(store)
      await nextTick()
      expect(close).toHaveBeenCalled()

      vi.mocked(ElMessage).mockImplementation(originalImpl as any)
    }
  })

  test('切项目（currentDirectory 变化）会关闭旧的发布提示', async () => {
    const close = vi.fn()
    const originalImpl = vi.mocked(ElMessage).getMockImplementation()
    vi.mocked(ElMessage).mockImplementation((() => ({ close })) as any)
    stubCommitApi()
    const store = useGitStore()
    const cfg = useConfigStore()
    store.isGitRepo = true
    store.currentBranch = 'ux'
    store.hasUpstream = false
    store.remotes = [remote('backup')]
    store.remoteUrl = 'git@example.com:backup.git'

    await store.commitChanges('local only', false, { autoRefresh: false })
    expect(close).not.toHaveBeenCalled()
    cfg.currentDirectory = '/another/repo'
    await nextTick()
    expect(close).toHaveBeenCalled()
    vi.mocked(ElMessage).mockImplementation(originalImpl as any)
  })
})

// ---------------------------------------------------------------------------
// getBranchStatus 的 force 参数：服务端只有看到 force=true 才会绕过
// "push 后 10 秒直接报同步"和 5 秒分支名缓存。提交成功 / 切换分支 / 切换目录
// 后的刷新必须带 force=true，否则推送后马上再提交会被显示成已同步。
// ---------------------------------------------------------------------------
describe('gitStore.getBranchStatus force 刷新', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubBranchStatusApi() {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const target = String(url)
      urls.push(target)
      const json = (payload: unknown) => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
      if (target.startsWith('/api/branch-status')) {
        return json({ hasUpstream: true, upstreamBranch: 'origin/ux-check', ahead: 1, behind: 0 })
      }
      if (target.startsWith('/api/branch')) {
        return json({ branch: 'ux-check' })
      }
      if (target === '/api/checkout') {
        return json({ success: true, branch: 'ux-check' })
      }
      return json({})
    }))
    return urls
  }

  test('force=true 请求带 force=true，并把真实 ahead 写入 store', async () => {
    const urls = stubBranchStatusApi()
    const store = useGitStore()
    store.isGitRepo = true

    await store.getBranchStatus(true)

    expect(urls).toContain('/api/branch-status?force=true')
    expect(store.branchAhead).toBe(1)
    expect(store.upstreamBranch).toBe('origin/ux-check')
  })

  test('不带 force 的普通刷新不附加 force 参数', async () => {
    const urls = stubBranchStatusApi()
    const store = useGitStore()
    store.isGitRepo = true

    await store.getBranchStatus()

    expect(urls).toContain('/api/branch-status')
    expect(urls.some(u => u.includes('force=true'))).toBe(false)
  })

  test('切换分支成功后强刷分支名与分支状态（两者都带 force=true）', async () => {
    const urls = stubBranchStatusApi()
    const store = useGitStore()
    store.isGitRepo = true

    const ok = await store.changeBranch('ux-check')

    expect(ok).toBe(true)
    expect(urls).toContain('/api/branch?force=true')
    expect(urls).toContain('/api/branch-status?force=true')
  })
})

// ---------------------------------------------------------------------------
// 提交范围/内容正确性：结构化文件状态、重命名、按暂存内容提交、失败重试
// ---------------------------------------------------------------------------
describe('gitStore 提交范围正确性', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.mocked(ElMessageBox.confirm).mockReset()
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as any)
    ;(ElMessage as any).mockClear?.()
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubCommitCorrectnessApi(options: {
    porcelain?: string
    commitResults?: boolean[]
  } = {}) {
    const calls: { url: string; body?: any }[] = []
    let commitIndex = 0
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: any) => {
      const target = String(url)
      const body = init?.body ? JSON.parse(init.body) : undefined
      calls.push({ url: target, body })
      const json = (payload: unknown) => new Response(JSON.stringify(payload), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
      if (target.startsWith('/api/add-files')) {
        return json({ success: true, successCount: body?.filePaths?.length ?? 0 })
      }
      if (target.startsWith('/api/add-all')) return json({ success: true })
      if (target.startsWith('/api/status_porcelain')) {
        return json({ status: options.porcelain ?? '' })
      }
      if (target.startsWith('/api/commit')) {
        const ok = options.commitResults
          ? (options.commitResults[commitIndex++] ?? true)
          : true
        return json(ok ? { success: true } : { success: false, error: 'pre-commit hook rejected' })
      }
      if (target.startsWith('/api/log')) return json({ data: [] })
      if (target.startsWith('/api/branch-status')) {
        return json({ hasUpstream: true, ahead: 0, behind: 0 })
      }
      if (target.startsWith('/api/branches')) return json({ branches: [] })
      if (target.startsWith('/api/push')) return json({ success: true })
      return json({})
    }))
    return { calls }
  }

  function setupSelection(selection: string[], files: any[]) {
    const store = useGitStore()
    store.isGitRepo = true
    store.isSelectionMode = true
    store.selectedFiles = new Set(selection)
    store.fileList = files
    store.hasUpstream = true
    return store
  }

  test('parseStatusPorcelain: NUL 输出解析出 path/oldPath 与 staged/unstaged 结构化标志', () => {
    stubCommitCorrectnessApi()
    const store = useGitStore()
    store.parseStatusPorcelain(
      'MM a.txt\0' +
      'R  new.txt\0old.txt\0' +
      '?? -draft.txt\0' +
      ' M spaced name.txt\0'
    )
    const byPath = new Map(store.fileList.map(f => [f.path, f]))

    expect(byPath.get('a.txt')).toMatchObject({
      path: 'a.txt', type: 'added', staged: true, unstaged: true,
    })
    expect(byPath.get('new.txt')).toMatchObject({
      path: 'new.txt', oldPath: 'old.txt', type: 'added', staged: true, unstaged: false,
    })
    // 路径字段不含 "old.txt -> new.txt" 之类的拼接串
    expect(store.fileList.some(f => f.path.includes(' -> '))).toBe(false)
    expect(byPath.get('-draft.txt')).toMatchObject({
      path: '-draft.txt', type: 'untracked', staged: false, unstaged: true,
    })
    expect(byPath.get('spaced name.txt')).toMatchObject({
      path: 'spaced name.txt', type: 'modified', staged: false, unstaged: true,
    })
  })

  test('部分暂存(MM)只提交暂存内容：默认不重复暂存 MM 文件，b 才走 add-files', async () => {
    const { calls } = stubCommitCorrectnessApi()
    const store = setupSelection(['a.txt', 'b.txt'], [
      { path: 'a.txt', type: 'added', staged: true, unstaged: true, indexStatus: 'M', workTreeStatus: 'M' },
      { path: 'b.txt', type: 'modified', staged: false, unstaged: true, indexStatus: ' ', workTreeStatus: 'M' },
    ])

    const ok = await store.stageSelectedAndCommit('staged only', false)

    expect(ok).toBe(true)
    const addFiles = calls.find(c => c.url.startsWith('/api/add-files'))
    expect(addFiles?.body.filePaths).toEqual(['b.txt'])
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit?.body.paths.slice().sort()).toEqual(['a.txt', 'b.txt'])
    // 成功后清空选择
    expect(store.selectedFiles.size).toBe(0)
  })

  test('重命名按 { path, from } 结构化提交，不再把 "old -> new" 当路径', async () => {
    const { calls } = stubCommitCorrectnessApi()
    const store = setupSelection(['new.txt', 'b.txt'], [
      { path: 'new.txt', oldPath: 'old.txt', type: 'added', staged: true, unstaged: false },
      { path: 'b.txt', type: 'modified', staged: false, unstaged: true },
    ])

    const ok = await store.stageSelectedAndCommit('rename', false)

    expect(ok).toBe(true)
    const addFiles = calls.find(c => c.url.startsWith('/api/add-files'))
    expect(addFiles?.body.filePaths).toEqual(['b.txt'])
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit?.body.paths).toEqual([
      { path: 'new.txt', from: 'old.txt' },
      'b.txt',
    ])
  })

  test('只选「已暂存」文件也能提交（无需再暂存）', async () => {
    const { calls } = stubCommitCorrectnessApi()
    const store = setupSelection(['staged.txt'], [
      { path: 'staged.txt', type: 'added', staged: true, unstaged: false },
    ])

    expect(store.selectedUnstagedPaths).toEqual([])
    expect(store.selectedCommitPaths).toEqual(['staged.txt'])
    expect(store.hasSelectedCommittable).toBe(true)

    const ok = await store.stageSelectedAndCommit('only staged', false)

    expect(ok).toBe(true)
    expect(calls.some(c => c.url.startsWith('/api/add-files'))).toBe(false)
    const commit = calls.find(c => c.url.startsWith('/api/commit'))
    expect(commit?.body.paths).toEqual(['staged.txt'])
    expect(store.selectedFiles.size).toBe(0)
  })

  test('拦截对话框对涉及文件逐一标注 已暂存 / 另有未暂存修改 / 未暂存', async () => {
    const { calls } = stubCommitCorrectnessApi()
    const store = setupSelection(['a.txt', 'c.txt'], [
      { path: 'a.txt', type: 'added', staged: true, unstaged: true },
      { path: 'c.txt', type: 'modified', staged: false, unstaged: true },
      { path: 'extra.txt', type: 'added', staged: true, unstaged: true },
    ])

    await store.stageSelectedAndCommit('msg', false)

    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    const [content] = vi.mocked(ElMessageBox.confirm).mock.calls[0] as any[]
    const text = collectVNodeText(content)
    expect(text).toContain('@C298B:已暂存')
    expect(text).toContain('@C298B:另有未暂存修改')
    expect(text).toContain('@C298B:未暂存')
    expect(text).toContain('@C298B:默认仅提交已暂存内容，未暂存修改将保留在工作区')
    // 只暂存真正未暂存的 c.txt，a.txt(MM) 不再被重复暂存
    const addFiles = calls.find(c => c.url.startsWith('/api/add-files'))
    expect(addFiles?.body.filePaths).toEqual(['c.txt'])
  })

  test('提交失败保留选择、提示已暂存文件，并可「重试原提交」且不重复暂存', async () => {
    const { calls } = stubCommitCorrectnessApi({ commitResults: [false, true] })
    const store = setupSelection(['b.txt'], [
      { path: 'b.txt', type: 'modified', staged: false, unstaged: true },
    ])

    const ok = await store.stageSelectedAndCommit('retry me', false)
    expect(ok).toBe(false)
    // 失败后选择保留
    expect(Array.from(store.selectedFiles)).toEqual(['b.txt'])
    expect(calls.filter(c => c.url.startsWith('/api/add-files')).length).toBe(1)
    expect(calls.filter(c => c.url.startsWith('/api/commit')).length).toBe(1)

    // 失败提示里说明已暂存文件，并带「重试原提交」按钮
    const errorCall = (ElMessage as any).mock.calls
      .map((c: any[]) => c[0])
      .find((arg: any) => arg && arg.type === 'error')
    expect(errorCall).toBeTruthy()
    const errorText = collectVNodeText(errorCall.message)
    expect(errorText).toContain('@C298B:以下文件已暂存：')
    expect(errorText).toContain('b.txt')
    expect(errorText).toContain('@C298B:重试原提交')
    const retryButton = findVNode(errorCall.message, (n: any) => n.type === 'button')
    expect(retryButton).toBeTruthy()

    await retryButton.props.onClick()
    await new Promise(resolve => setTimeout(resolve, 20))

    // 重试复用同一提交范围与信息，不重复暂存
    expect(calls.filter(c => c.url.startsWith('/api/add-files')).length).toBe(1)
    const commits = calls.filter(c => c.url.startsWith('/api/commit'))
    expect(commits.length).toBe(2)
    expect(commits[1].body.paths).toEqual(['b.txt'])
    expect(commits[1].body.message).toBe('retry me')
    // 成功后清空选择
    expect(store.selectedFiles.size).toBe(0)
  })
})

// ---------------------------------------------------------------------------
// 分支切换清理选择 + 状态读取失败保留上次结果 + 远程单一数据源/竞态
// ---------------------------------------------------------------------------
describe('gitStore 切换分支清理选择', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubCheckout(ok: boolean) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const target = String(url)
      const json = (payload: unknown) => new Response(JSON.stringify(payload), {
        status: 200, headers: { 'Content-Type': 'application/json' },
      })
      if (target === '/api/checkout') return json({ success: ok, branch: 'second', error: ok ? undefined : 'boom' })
      if (target.startsWith('/api/branch-status')) return json({ hasUpstream: false, ahead: 0, behind: 0 })
      if (target.startsWith('/api/branch')) return json({ branch: 'second' })
      return json({})
    }))
  }

  test('切换分支成功后退出选择模式并清空勾选', async () => {
    stubCheckout(true)
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'main'
    store.isSelectionMode = true
    store.selectedFiles = new Set(['a.txt'])

    const ok = await store.changeBranch('second')

    expect(ok).toBe(true)
    expect(store.isSelectionMode).toBe(false)
    expect(store.selectedFiles.size).toBe(0)
  })

  test('切换分支失败时保留原有选择状态', async () => {
    stubCheckout(false)
    const store = useGitStore()
    store.isGitRepo = true
    store.currentBranch = 'main'
    store.isSelectionMode = true
    store.selectedFiles = new Set(['a.txt'])

    const ok = await store.changeBranch('second')

    expect(ok).toBe(false)
    expect(store.isSelectionMode).toBe(true)
    expect([...store.selectedFiles]).toEqual(['a.txt'])
  })
})

describe('gitStore 状态读取失败保留上次结果', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    ;(ElMessage as any).mockClear?.()
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })

  function stubStatus(handler: () => Promise<Response> | Response) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (String(url).startsWith('/api/status_porcelain')) return handler()
      return new Response(JSON.stringify({}), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
  }
  const json = (payload: unknown, status = 200) => new Response(JSON.stringify(payload), {
    status, headers: { 'Content-Type': 'application/json' },
  })

  test('先成功读取 2 项；随后 500 失败 → 保留旧列表并记录 error 原因', async () => {
    const store = useGitStore()
    store.isGitRepo = true
    stubStatus(() => json({ status: ' M a.txt\n?? b.txt' }))
    expect(await store.fetchStatus()).toBe(true)
    expect(store.statusLoadState).toBe('success')
    expect(store.fileList).toHaveLength(2)
    expect(store.lastStatusError).toBe('')

    stubStatus(() => json({ error: 'status command failed' }, 500))
    expect(await store.fetchStatus()).toBe(false)
    expect(store.statusLoadState).toBe('error')
    expect(store.lastStatusError).toContain('status command failed')
    // 磁盘文件没被删，旧结果不能被清空
    expect(store.fileList).toHaveLength(2)
  })

  test('resetStatusLoadState / $reset 清掉旧仓库的错误状态', async () => {
    const store = useGitStore()
    store.isGitRepo = true
    stubStatus(() => json({ error: 'boom' }, 500))
    await store.fetchStatus()
    expect(store.statusLoadState).toBe('error')

    store.resetStatusLoadState()
    expect(store.statusLoadState).toBe('idle')
    expect(store.lastStatusError).toBe('')

    await store.fetchStatus()
    expect(store.statusLoadState).toBe('error')
    store.$reset()
    expect(store.statusLoadState).toBe('idle')
    expect(store.lastStatusError).toBe('')
    expect(store.isSelectionMode).toBe(false)
    expect(store.selectedFiles.size).toBe(0)
  })
})

describe('gitStore 远程单一数据源与竞态', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })
  afterEach(() => {
    vi.unstubAllGlobals()
  })
  const json = (payload: unknown) => new Response(JSON.stringify(payload), {
    status: 200, headers: { 'Content-Type': 'application/json' },
  })
  const remote = (name: string, isUpstream = false) => ({
    name,
    fetchUrl: `git@example.com:${name}.git`,
    pushUrls: [`git@example.com:${name}.git`],
    hasExplicitPushUrls: false,
    isPushDefault: false,
    isUpstream,
  })

  test('仅配置 upstream 远程时 fetchRemotes 推导出 remoteUrl，且不再请求 /api/remote-url', async () => {
    const urls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      urls.push(String(url))
      if (String(url) === '/api/remotes') {
        return json({ success: true, remotes: [remote('upstream', true)], pushDefault: '' })
      }
      return json({ success: true })
    }))
    const store = useGitStore()
    store.isGitRepo = true

    await store.fetchRemotes()

    expect(store.remotes).toHaveLength(1)
    expect(store.remotes[0].name).toBe('upstream')
    expect(store.remoteUrl).toBe('git@example.com:upstream.git')
    expect(urls).not.toContain('/api/remote-url')
    expect(store.resolvePublishRemoteName()).toBe('upstream')

    urls.length = 0
    await store.getRemoteUrl()
    expect(urls).toEqual(['/api/remotes'])
  })

  test('晚返回的旧远程请求被丢弃，不覆盖较新的列表与地址', async () => {
    const resolvers: Array<(r: Response) => void> = []
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (String(url) === '/api/remotes') {
        return new Promise<Response>((resolve) => { resolvers.push(resolve) })
      }
      return Promise.resolve(json({ success: true }))
    }))
    const store = useGitStore()
    store.isGitRepo = true

    const first = store.fetchRemotes()
    const second = store.fetchRemotes()
    expect(resolvers).toHaveLength(2)

    // 新请求先返回：列表 1 项 upstream，地址有效
    resolvers[1](json({ success: true, remotes: [remote('upstream', true)], pushDefault: '' }))
    await second
    expect(store.remotes).toHaveLength(1)
    expect(store.remoteUrl).toBe('git@example.com:upstream.git')

    // 旧请求晚返回：只认识 origin 且返回空列表/空地址 → 必须被丢弃
    resolvers[0](json({ success: true, remotes: [], pushDefault: '' }))
    await first
    expect(store.remotes).toHaveLength(1)
    expect(store.remoteUrl).toBe('git@example.com:upstream.git')
  })
})
