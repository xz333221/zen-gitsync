import { beforeEach, describe, expect, test, vi } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useConfigStore } from './configStore'

describe('configStore AI diff summary project setting', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/config/getConfig') {
        return new Response(JSON.stringify({
          currentDirectory: 'C:\\repo-a',
          ui: {
            aiDiffSummaryByProject: {
              'C:\\repo-a': false,
              'C:\\repo-b': true,
              invalid: 'false',
            },
          },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }))
  })

  test('defaults to enabled and keeps explicit values isolated by project', async () => {
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.aiDiffSummaryEnabled).toBe(false)
    store.setCurrentDirectory('C:\\repo-b')
    expect(store.aiDiffSummaryEnabled).toBe(true)
    store.setCurrentDirectory('C:\\new-repo')
    expect(store.aiDiffSummaryEnabled).toBe(true)
  })

  test('updates and persists only the current project entry', async () => {
    const store = useConfigStore()
    await store.loadConfig()
    store.setCurrentDirectory('C:\\repo-b')

    await store.setAiDiffSummaryEnabled(false)

    expect(store.aiDiffSummaryEnabled).toBe(false)
    expect(store.ui.aiDiffSummaryByProject['C:\\repo-b']).toBe(false)
    const fetchCalls = vi.mocked(fetch).mock.calls
    const [url, init] = fetchCalls[fetchCalls.length - 1]
    expect(url).toBe('/api/config/save-ui-settings')
    expect(JSON.parse(String(init?.body))).toMatchObject({
      aiDiffSummaryByProject: { 'C:\\repo-b': false },
    })
  })
})

// 「上次用过哪个执行器」必须活过一次应用重启才算数，而 GUI 每次启动都换一个随机端口
// ——localStorage 按 origin 隔离，所以它曾经永远记不住（2026-09-30 迁到 config.json 的
// ui.lastTaskExecutor）。这里钉住的是**取值链**与**落盘 body**，别让它再退回浏览器侧。
describe('configStore 任务执行器「上次用过」', () => {
  function stubConfig(configData: Record<string, unknown>) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/config/getConfig') {
        return new Response(JSON.stringify({ currentDirectory: 'C:\\repo-a', ...configData }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }))
  }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('没选过时回落设置里的默认值 taskExecutor', async () => {
    stubConfig({ taskExecutor: 'codex' })
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.ui.lastTaskExecutor).toBeNull()
    expect(store.resolvedTaskExecutor).toBe('codex')
  })

  test('选过一次之后，上次用的压过设置里的默认值', async () => {
    stubConfig({ taskExecutor: 'codex', ui: { lastTaskExecutor: 'opencode' } })
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.resolvedTaskExecutor).toBe('opencode')
  })

  test('脏值当没选过（白名单校验，不让手改配置把入口指到不存在的执行器）', async () => {
    stubConfig({ taskExecutor: 'codex', ui: { lastTaskExecutor: 'nope' } })
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.ui.lastTaskExecutor).toBeNull()
    expect(store.resolvedTaskExecutor).toBe('codex')
  })

  test('setLastTaskExecutor 落 ui 字段，且不碰顶层 taskExecutor（默认值不被污染）', async () => {
    stubConfig({ taskExecutor: 'codex' })
    const store = useConfigStore()
    await store.loadConfig()

    await store.setLastTaskExecutor('opencode')

    expect(store.taskExecutor).toBe('codex')
    expect(store.resolvedTaskExecutor).toBe('opencode')
    const fetchCalls = vi.mocked(fetch).mock.calls
    const [url, init] = fetchCalls[fetchCalls.length - 1]
    expect(url).toBe('/api/config/save-ui-settings')
    expect(JSON.parse(String(init?.body))).toEqual({ lastTaskExecutor: 'opencode' })
  })
})

// 预设提示词（智能体视图欢迎页快捷卡片）：配置读写链路。
// 两条容易踩的语义边界在这里钉住：
//   1. 空数组是**合法值**（= 用内置默认），读取时保持空数组，不在这里注入内置文案
//      —— 内置文案跟着界面语言走，注入到 store 就等于把语言腌进了数据；
//   2. 保存空数组也要真的发出去（恢复内置默认全靠它），不能被"空即省略"的逻辑吃掉。
describe('configStore 预设提示词（agentPresetPrompts）', () => {
  function stubFetch(configData: Record<string, unknown>, saveReply: Record<string, unknown> = { success: true }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/config/getConfig') {
        return new Response(JSON.stringify({ currentDirectory: 'C:\repo-a', ...configData }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify(saveReply), {
        status: 200,
        headers: { 'Content-Type': 'application/json' },
      })
    }))
  }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('load 读取预设；缺 label/prompt 的脏条目被防御性过滤', async () => {
    stubFetch({
      agentPresetPrompts: [
        { id: 'u1', label: '我的', prompt: '跑测试' },
        { id: 'u2', label: '缺内容就被丢' },
        'oops',
      ],
    })
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.agentPresetPrompts).toEqual([{ id: 'u1', label: '我的', prompt: '跑测试' }])
  })

  test('未配置时保持空数组（= 用内置默认，不把内置文案腌进 store）', async () => {
    stubFetch({})
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.agentPresetPrompts).toEqual([])
  })

  test('保存空数组：body 要真的带上 agentPresetPrompts: []（恢复内置默认）', async () => {
    stubFetch({}, { success: true, agentPresetPrompts: [] })
    const store = useConfigStore()
    await store.loadConfig()

    const ok = await store.saveAiSettings({ agentPresetPrompts: [] })

    expect(ok).toBe(true)
    const saveCall = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ai-settings')
    expect(saveCall).toBeTruthy()
    expect(JSON.parse(String(saveCall![1]?.body))).toEqual({ agentPresetPrompts: [] })
    expect(store.agentPresetPrompts).toEqual([])
  })

  test('保存：以回执里的归一化结果回写 store（补 id 等以服务端为准）', async () => {
    stubFetch({}, { success: true, agentPresetPrompts: [{ id: 'preset-1', label: 'a', prompt: 'b' }] })
    const store = useConfigStore()
    await store.loadConfig()

    await store.saveAiSettings({ agentPresetPrompts: [{ id: '', label: 'a', prompt: 'b' }] })

    expect(store.agentPresetPrompts).toEqual([{ id: 'preset-1', label: 'a', prompt: 'b' }])
  })

  // 按板块的那份：读取时只留非空板块（空数组 = 没自定义 = 继承通用那套），
  // 保存空对象也要真的发出去（= 所有板块都恢复内置）。
  test('按板块的预设：load 只留非空板块，保存空对象也真的发出', async () => {
    stubFetch({
      agentPresetPromptsByView: {
        monitor: [{ id: 'm1', label: '看内存', prompt: '看看谁在吃内存' }],
        git: [],
        'no-such-board': [{ id: 'x', label: 'c', prompt: 'd' }],
      },
    })
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.agentPresetPromptsByView).toEqual({
      monitor: [{ id: 'm1', label: '看内存', prompt: '看看谁在吃内存' }],
    })

    vi.mocked(fetch).mockClear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      success: true,
      agentPresetPromptsByView: {},
    }), { status: 200, headers: { 'Content-Type': 'application/json' } })))

    const ok = await store.saveAiSettings({ agentPresetPromptsByView: {} })

    expect(ok).toBe(true)
    const saveCall = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ai-settings')
    expect(JSON.parse(String(saveCall![1]?.body))).toEqual({ agentPresetPromptsByView: {} })
    // 以回执为准：空对象照收（= 全部板块恢复内置）
    expect(store.agentPresetPromptsByView).toEqual({})
  })

  test('agentPresetMode：默认 default；load 读 ai（脏值回落）；保存时进 body 并以回执回写', async () => {
    stubFetch({})
    let store = useConfigStore()
    await store.loadConfig()
    expect(store.agentPresetMode).toBe('default')

    setActivePinia(createPinia())
    stubFetch({ agentPresetMode: 'ai' })
    store = useConfigStore()
    await store.loadConfig()
    expect(store.agentPresetMode).toBe('ai')

    setActivePinia(createPinia())
    stubFetch({ agentPresetMode: 'bogus' })
    store = useConfigStore()
    await store.loadConfig()
    expect(store.agentPresetMode).toBe('default')

    setActivePinia(createPinia())
    stubFetch({}, { success: true, agentPresetMode: 'ai' })
    store = useConfigStore()
    await store.loadConfig()
    const ok = await store.saveAiSettings({ agentPresetMode: 'ai' })
    expect(ok).toBe(true)
    const saveCall = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ai-settings')
    expect(JSON.parse(String(saveCall![1]?.body))).toEqual({ agentPresetMode: 'ai' })
    expect(store.agentPresetMode).toBe('ai')
  })
})

// 派发优先级 + 主动派活开关：两个都存 ui 段（顶层未知键会被 saveConfig 吞进项目级）。
// 这里钉住**加载期规范化**与**落盘 body** —— 少写一处就会出现"设置完刷新就没了"。
describe('configStore 派发设置', () => {
  function stubConfig(configData: Record<string, unknown>) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/config/getConfig') {
        return new Response(JSON.stringify({ currentDirectory: 'C:\repo-a', ...configData }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
      }
      return new Response(JSON.stringify({ success: true }), { status: 200 })
    }))
  }

  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('加载期：优先级白名单 + 去重 + 保序，主动派活只认布尔', async () => {
    stubConfig({
      ui: {
        dispatchExecutorPriority: ['pi', 'nope', 'claude', 'pi'],
        agentProactiveDispatch: 'yes',
      },
    })
    const store = useConfigStore()
    await store.loadConfig()

    expect(store.ui.dispatchExecutorPriority).toEqual(['pi', 'claude'])
    // 字符串不是布尔 —— 不能靠真值把开关打开（手改配置最容易写出这种）
    expect(store.ui.agentProactiveDispatch).toBe(true)
  })

  test('加载期：显式 false 保住，缺省落默认（默认开）', async () => {
    stubConfig({ ui: { agentProactiveDispatch: false } })
    const store = useConfigStore()
    await store.loadConfig()
    expect(store.ui.agentProactiveDispatch).toBe(false)

    setActivePinia(createPinia())
    stubConfig({})
    const store2 = useConfigStore()
    await store2.loadConfig()
    expect(store2.ui.agentProactiveDispatch).toBe(true)
    expect(store2.ui.dispatchExecutorPriority).toEqual([])
  })

  test('saveDispatchSettings 走 save-ui-settings（不是 saveAll），body 只带这两项', async () => {
    stubConfig({})
    const store = useConfigStore()
    await store.loadConfig()
    vi.mocked(fetch).mockClear()

    await store.saveDispatchSettings({
      dispatchExecutorPriority: ['pi', 'claude'],
      agentProactiveDispatch: false,
    })

    const call = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ui-settings')
    expect(call).toBeTruthy()
    expect(JSON.parse(String(call![1]?.body))).toEqual({
      dispatchExecutorPriority: ['pi', 'claude'],
      agentProactiveDispatch: false,
    })
    expect(store.ui.dispatchExecutorPriority).toEqual(['pi', 'claude'])
    expect(store.ui.agentProactiveDispatch).toBe(false)
  })

  test('加载期：dispatchExecutorModels 只保留字符串值（空串保留），非字符串丢弃、缺省为 {}', async () => {
    stubConfig({
      ui: {
        dispatchExecutorModels: {
          ' claude ': '  model-a  ',
          opencode: '',
          codex: 42,
          pi: null,
          qoder: { model: 'x' },
        },
      },
    })
    const store = useConfigStore()
    await store.loadConfig()
    expect(store.ui.dispatchExecutorModels).toEqual({ claude: 'model-a', opencode: '' })

    // 缺失 / 坏值 → 空对象
    setActivePinia(createPinia())
    stubConfig({})
    const store2 = useConfigStore()
    await store2.loadConfig()
    expect(store2.ui.dispatchExecutorModels).toEqual({})

    setActivePinia(createPinia())
    stubConfig({ ui: { dispatchExecutorModels: 'broken' } })
    const store3 = useConfigStore()
    await store3.loadConfig()
    expect(store3.ui.dispatchExecutorModels).toEqual({})

    setActivePinia(createPinia())
    stubConfig({ ui: { dispatchExecutorModels: ['claude'] } })
    const store4 = useConfigStore()
    await store4.loadConfig()
    expect(store4.ui.dispatchExecutorModels).toEqual({})
  })

  test('saveDispatchSettings 支持 dispatchExecutorModels：落盘归一化后的映射并更新 store', async () => {
    stubConfig({ ui: { dispatchExecutorModels: { claude: 'model-a' } } })
    const store = useConfigStore()
    await store.loadConfig()
    vi.mocked(fetch).mockClear()

    await store.saveDispatchSettings({
      dispatchExecutorModels: { opencode: 'model-b', codex: '', claude: 123 as unknown as string },
    })

    const call = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ui-settings')
    expect(call).toBeTruthy()
    const body = JSON.parse(String(call![1]?.body))
    // 新键带了归一化后的映射；没传的 dispatchExecutorPriority / agentProactiveDispatch 不跟着写
    expect(body.dispatchExecutorModels).toEqual({ opencode: 'model-b', codex: '' })
    expect(body).not.toHaveProperty('dispatchExecutorPriority')
    expect(body).not.toHaveProperty('agentProactiveDispatch')
    expect(store.ui.dispatchExecutorModels).toEqual({ opencode: 'model-b', codex: '' })

    // 再次改单个执行器：整体替换映射（不再带 claude / codex = 清掉了）
    vi.mocked(fetch).mockClear()
    await store.saveDispatchSettings({ dispatchExecutorModels: { opencode: 'model-c' } })
    const call2 = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ui-settings')
    expect(JSON.parse(String(call2![1]?.body)).dispatchExecutorModels).toEqual({ opencode: 'model-c' })
    expect(store.ui.dispatchExecutorModels).toEqual({ opencode: 'model-c' })
  })
})

describe('configStore 默认主 Agent（agentEngine）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  function stubFetch(configData: Record<string, unknown>, saveReply: Record<string, unknown> = { success: true }) {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/config/getConfig') {
        return new Response(JSON.stringify({ currentDirectory: 'C:/repo-a', ...configData }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify(saveReply), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))
  }

  test('加载：取 configData.agentEngine；缺省或非法保持默认 gai', async () => {
    stubFetch({ agentEngine: 'claude' })
    const store = useConfigStore()
    await store.loadConfig()
    expect(store.agentEngine).toBe('claude')

    setActivePinia(createPinia())
    stubFetch({})
    const store2 = useConfigStore()
    await store2.loadConfig()
    expect(store2.agentEngine).toBe('gai')

    setActivePinia(createPinia())
    stubFetch({ agentEngine: 'not-an-engine' })
    const store3 = useConfigStore()
    await store3.loadConfig()
    expect(store3.agentEngine).toBe('gai')
  })

  test('保存：saveAiSettings({ agentEngine }) 走 save-ai-settings，值以回执为准', async () => {
    stubFetch({}, { success: true, agentEngine: 'codex' })
    const store = useConfigStore()
    await store.loadConfig()
    vi.mocked(fetch).mockClear()
    vi.mocked(fetch).mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === '/api/config/save-ai-settings') {
        return new Response(JSON.stringify({ success: true, agentEngine: 'codex' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
      }
      return new Response(JSON.stringify({ currentDirectory: 'C:/repo-a' }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    })
    const ok = await store.saveAiSettings({ agentEngine: 'codex' })
    expect(ok).toBe(true)
    const call = vi.mocked(fetch).mock.calls.find(c => c[0] === '/api/config/save-ai-settings')
    expect(call).toBeTruthy()
    expect(JSON.parse(String(call![1]?.body))).toEqual({ agentEngine: 'codex' })
    expect(store.agentEngine).toBe('codex')
  })
})
