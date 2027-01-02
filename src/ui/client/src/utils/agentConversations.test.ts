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
// 对话容器共享配置（MESSAGE_RAIL_CONFIG）的回归测试。
//
// 背景（2026-10-08）：用户连着两次在截图里圈出"这里没显示 XXX"——先是思考块耗时，
// 再是消息侧边条。两次的形态一模一样：**库支持、宿主没接**。
//
// 侧边条这一项尤其容易再漏：它是库的**默认关闭项**（`enable` 默认 false，要接入方
// 显式打开），而全仓有五个地方各自渲染 `<ChatContainer>`，漏一处就那一页没有 ——
// 不报错、不红测，只有用户能看见。所以这里钉三组断言：
//   1. 共享配置的形状（库认的开关字段就是 `enable`）
//   2. 真挂 ChatContainer：接上配置 + 两轮对话 → 侧边条真的画出来；只有一轮 → 不画
//   3. 源码守卫：**凡是渲染 ChatContainer 的 .vue 都得把配置接上**（新增对话容器
//      忘了接会在这里红，而不是等用户在截图里圈）

import { afterEach, describe, expect, test, vi } from 'vitest'
import { mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { ChatContainer, ConversationList } from 'zen-ai-chat-ui'
import type { ChatMessage } from 'zen-ai-chat-ui'
import { $t } from '@/lang/static'
import { BUILTIN_ENGINE_NAME } from './agentEngine'
import { EXECUTOR_ICON_SRC } from './executorIcons'
import {
  buildConversationItems,
  filterSessionsBySource,
  formatSessionDate,
  isConversationSearchInput,
  MESSAGE_META_CONFIG,
  MESSAGE_RAIL_CONFIG,
} from './agentConversations'

// 默认仍是 vitest.setup.ts 的 identity mock（其它用例依赖 `{n}` 原样保留）；
// formatSessionDate 的「昨天 {time}」用例在测试内临时换成真插值实现，afterEach 还原。
vi.mock('@/lang/static', () => ({
  $t: vi.fn((key: string) => key),
}))
const tMock = vi.mocked($t)
function useInterpolatingT() {
  tMock.mockImplementation((key: string, params?: Record<string, unknown>) => {
    let out = String(key)
    for (const [k, v] of Object.entries(params || {})) out = out.split(`{${k}}`).join(String(v))
    return out
  })
}

describe('MESSAGE_RAIL_CONFIG', () => {
  test('开关字段是 enable（库的 MessageRailConfig 只认这一个）', () => {
    expect(MESSAGE_RAIL_CONFIG).toEqual({ enable: true })
  })
})

// 本轮元信息（MessageMeta 的 duration / tokens / time 三项）。与侧边条同一形态的
// 「库支持、宿主没接」，但它还多一层：**位置**得由宿主 CSS 拆开 —— 用时钉到气泡头部，
// token 用量 + 对话结束时间留在气泡下方操作栏那一行（见下面第三条守卫）。
describe('MESSAGE_META_CONFIG', () => {
  test('形状：整行悬停才显示（visibility:hover）+ 用时 / token 用量 / 时间三项', () => {
    expect(MESSAGE_META_CONFIG).toEqual({
      enable: true,
      items: ['duration', 'tokens', 'time'],
      visibility: 'hover',
    })
  })
})

describe('本轮用时真的画出来了（真挂库的 ChatContainer）', () => {
  const proto = Element.prototype as unknown as { scrollTo?: () => void }
  if (!proto.scrollTo) proto.scrollTo = () => {}

  function withAnswer(meta?: ChatMessage['meta']): ChatMessage[] {
    return [
      { id: 'u1', role: 'user', content: '跑一个长任务', status: 'done', createdAt: Date.now() },
      {
        id: 'a1',
        role: 'assistant',
        content: '跑完了',
        status: 'done',
        createdAt: Date.now(),
        meta
      }
    ]
  }

  test('回答带 meta.durationMs → 气泡上出现格式化后的耗时', async () => {
    const wrapper = mount(ChatContainer, {
      props: { messages: withAnswer({ durationMs: 3200 }), messageMetaConfig: MESSAGE_META_CONFIG },
      global: { mocks: { $t: (k: string) => k } }
    })
    await new Promise(r => setTimeout(r, 0))

    const item = wrapper.find('.acu-bubble-row.is-assistant .acu-meta-item.is-duration')
    expect(item.exists()).toBe(true)
    expect(item.text()).toBe('3.2s')
  })

  test('回答带 meta.usage → 显示 token 用量；time 取对话结束时刻(finishedAt)；整行带 is-meta-hover（悬停才淡入）', async () => {
    const createdAt = new Date(2026, 9, 9, 13, 5, 0).getTime()
    const finishedAt = new Date(2026, 9, 9, 13, 36, 0).getTime()
    const wrapper = mount(ChatContainer, {
      props: {
        messages: [
          { id: 'u1', role: 'user', content: '跑一个长任务', status: 'done', createdAt },
          {
            id: 'a1',
            role: 'assistant',
            content: '跑完了',
            status: 'done',
            createdAt,
            finishedAt,
            meta: { durationMs: 3200, usage: { prompt: 123, completion: 678, total: 801, cached: 50, reasoning: 20 } }
          }
        ],
        messageMetaConfig: MESSAGE_META_CONFIG
      },
      global: { mocks: { $t: (k: string) => k } }
    })
    await new Promise(r => setTimeout(r, 0))

    const row = wrapper.find('.acu-bubble-row.is-assistant')
    expect(row.find('.acu-meta-item.is-duration').text()).toBe('3.2s')
    expect(row.find('.acu-meta-item.is-tokens').text()).toBe('↑123 ↓678')
    const time = row.find('.acu-meta-item.is-time')
    expect(time.text()).toBe('13:36')
    // 整行走 hover：库给行挂 is-meta-hover（非悬停时 .acu-message-meta opacity:0），
    // 三项（含 tokens）都不再靠 hoverItems 单项隐藏 —— 所以这里不出现 is-hover-only
    expect(row.classes()).toContain('is-meta-hover')
    expect(row.findAll('.acu-meta-item.is-hover-only')).toHaveLength(0)
  })

  test('没有用时 / usage 的消息（老会话）→ 只显示时间（无 finishedAt 退回 createdAt），duration / tokens 不留占位', async () => {
    const wrapper = mount(ChatContainer, {
      props: { messages: withAnswer(), messageMetaConfig: MESSAGE_META_CONFIG },
      global: { mocks: { $t: (k: string) => k } }
    })
    await new Promise(r => setTimeout(r, 0))

    const row = wrapper.find('.acu-bubble-row.is-assistant')
    expect(row.find('.acu-meta-item.is-duration').exists()).toBe(false)
    expect(row.find('.acu-meta-item.is-tokens').exists()).toBe(false)
    expect(row.find('.acu-meta-item.is-time').exists()).toBe(true)
  })

  test('连 createdAt 都没有的消息 → 整行不画', async () => {
    const wrapper = mount(ChatContainer, {
      props: {
        messages: [{ id: 'a1', role: 'assistant', content: '老消息', status: 'done' }],
        messageMetaConfig: MESSAGE_META_CONFIG
      },
      global: { mocks: { $t: (k: string) => k } }
    })
    await new Promise(r => setTimeout(r, 0))

    expect(wrapper.find('.acu-bubble-row.is-assistant .acu-message-meta').exists()).toBe(false)
  })
})

describe('侧边条真的画出来了（真挂库的 ChatContainer）', () => {
  // jsdom 没实现 Element.scrollTo，ChatContainer 挂载时会自动贴底 —— 与本次改动无关的环境缺口
  const proto = Element.prototype as unknown as { scrollTo?: () => void }
  if (!proto.scrollTo) proto.scrollTo = () => {}

  /** n 轮问答（一轮 = 一条 user + 一条 assistant） */
  function turns(n: number): ChatMessage[] {
    const list: ChatMessage[] = []
    for (let i = 0; i < n; i++) {
      list.push({
        id: `u${i}`,
        role: 'user',
        content: `第 ${i + 1} 问：${'问'.repeat(i * 20)}`,
        status: 'done',
        createdAt: Date.now()
      })
      list.push({
        id: `a${i}`,
        role: 'assistant',
        content: `第 ${i + 1} 答：${'答'.repeat(i * 40)}`,
        status: 'done',
        createdAt: Date.now()
      })
    }
    return list
  }

  test('两轮对话 → 左边缘两根条，条宽落在配置区间里', async () => {
    const wrapper = mount(ChatContainer, {
      props: { messages: turns(2), messageRailConfig: MESSAGE_RAIL_CONFIG },
      global: { mocks: { $t: (k: string) => k } }
    })
    await new Promise(r => setTimeout(r, 0))

    expect(wrapper.find('.acu-rail').exists()).toBe(true)
    const bars = wrapper.findAll('.acu-rail-bar')
    expect(bars).toHaveLength(2)
    for (const bar of bars) {
      // 可见的那根是条里的 `.acu-rail-mark`：`.acu-rail-bar` 自己只带高度（点击热区），
      // 宽度来自 messageRailConfig，落在 mark 的 inline style 上（库 beta.34 的结构）。
      // 读外层会拿到 ''，parseFloat → NaN，看着像"没画出来"，其实是量错了元素。
      const mark = bar.find('.acu-rail-mark')
      expect(mark.exists()).toBe(true)
      const w = parseFloat((mark.element as HTMLElement).style.width)
      expect(w).toBeGreaterThanOrEqual(8)
      expect(w).toBeLessThanOrEqual(26)
    }
  })

  test('只有一轮 → 库自己不画（单轮场景不需要宿主另做判断）', async () => {
    const wrapper = mount(ChatContainer, {
      props: { messages: turns(1), messageRailConfig: MESSAGE_RAIL_CONFIG },
      global: { mocks: { $t: (k: string) => k } }
    })
    await new Promise(r => setTimeout(r, 0))

    expect(wrapper.find('.acu-rail').exists()).toBe(false)
  })
})

describe('源码守卫：渲染 ChatContainer 的地方都得接上侧边条', () => {
  const allSources = import.meta.glob('../**/*.vue', {
    query: '?raw',
    import: 'default',
    eager: true
  }) as Record<string, string>

  /**
   * 白名单：只渲染**单轮**对话的容器不必接 —— 一个 job 就是一轮问答
   * （prompt + 回答），库在只有一轮时本来就不画侧边条，接了也是死配置。
   * 往这里加新条目之前先问一句：它真的永远只有一轮吗？
   */
  const SINGLE_TURN_SURFACES = ['../components/JobLogDetails.vue']

  /**
   * 用时的豁免名单：接了侧边条、但**故意**不接本轮用时的容器。
   * 目前只有工作台任务对话流：那条浮层的头部细栏本来就给着「用时 x / 已运行 x」
   * （与看板卡片逐字一致），气泡上再来一份是重复；而且 job 的起止（含 CLI spawn、
   * 排队等待）与"一轮对话"不是同一个口径，要加得先把那个口径单独定下来。
   */
  const META_EXEMPT_SURFACES = ['../views/WorkbenchView.vue']

  test('四个对话容器都传了 :message-rail-config="MESSAGE_RAIL_CONFIG"', () => {
    const consumers = Object.entries(allSources).filter(([, src]) => src.includes('<ChatContainer'))
    // 兜底：glob 没扫到就是守卫自己坏了，不是"全都没接"。
    // 2026-10-25 工作台控制台的对话面（AgentChatSurface）删除，5 → 4。
    expect(consumers.length).toBeGreaterThanOrEqual(4)

    for (const [file, src] of consumers) {
      if (SINGLE_TURN_SURFACES.includes(file)) continue
      expect(src, `${file} 渲染了 ChatContainer 却没接 :message-rail-config（侧边条会缺在这一页）`)
        .toContain(':message-rail-config="MESSAGE_RAIL_CONFIG"')
    }
  })

  test('白名单里的单轮容器确实不在五个多轮容器之列（防止有人把它糊进来绕开守卫）', () => {
    const consumers = Object.keys(allSources).filter(f => allSources[f].includes('<ChatContainer'))
    // 白名单条目必须真的存在，否则是"规则过时了"
    for (const f of SINGLE_TURN_SURFACES) {
      expect(consumers, `白名单里的 ${f} 已经不再渲染 ChatContainer，规则该删了`).toContain(f)
    }
  })

  test('接了侧边条的容器也要接本轮用时（同一批容器，别只接一半）', () => {
    for (const [file, src] of Object.entries(allSources)) {
      if (!src.includes(':message-rail-config="MESSAGE_RAIL_CONFIG"')) continue
      if (SINGLE_TURN_SURFACES.includes(file) || META_EXEMPT_SURFACES.includes(file)) continue
      expect(src, `${file} 接了侧边条却没接 :message-meta-config（这一页看不到本轮用时）`)
        .toContain(':message-meta-config="MESSAGE_META_CONFIG"')
    }
  })

  test('豁免名单里的容器确实还在渲染 ChatContainer（防止规则过时）', () => {
    const consumers = Object.keys(allSources).filter(f => allSources[f].includes('<ChatContainer'))
    for (const f of META_EXEMPT_SURFACES) {
      expect(consumers, `豁免名单里的 ${f} 已经不再渲染 ChatContainer，规则该删了`).toContain(f)
    }
  })

  // 元信息的**位置**由宿主 CSS 拆开：用时钉在气泡头部右端，token 用量 + 发送时间留在
  // 气泡下方操作栏那一行（库只给 inline / below，都没有"只挪单项"的能力）。
  //
  // 规则是一组，缺任何一个都是「页面照样渲染、只有位置不对」的静默失效，所以钉在源码上：
  //   ① 定位基准（assistant 行的 .acu-bubble-main）—— 少了它绝对定位会跑到更外层去；
  //   ② 基准必须**钉住宽度** —— 库只给 max-width，这一列是 shrink-to-fit 的，内容一短
  //      （pending 的三个点 / 一句「好的」）右缘就缩到名字旁边，用时会跟着跑到左边压在
  //      「g ai」上（用户 2026-10-09 第二次截图：同一屏里长回答在右、短回答在左）；
  //   ③ 气泡本体继续按内容收窄 —— 否则基准被钉宽后，短回答的气泡也跟着被拉满；
  //   ④ 只有 .is-duration 项绝对定位到右上角，整条 .acu-message-meta 不能再绝对定位
  //      （否则 tokens / time 也会跟着飞到头部，操作栏那行反而空了）；
  //   ⑤ 隐藏紧跟用时项后面那项的前置「·」（否则 footer 行会以「· ↑…」开头）。
  test('接了元信息的容器：用时项钉到气泡头部，整行留在操作栏且隐藏行首分隔点', () => {
    const consumers = Object.entries(allSources)
      .filter(([, src]) => src.includes(':message-meta-config="MESSAGE_META_CONFIG"'))
    // 2026-10 整合：常用目录追问区（RecentDirectoriesChat）与工作台控制台的
    // 对话面（AgentChatSurface）先后删除，消费方只剩智能体视图 / 文件空间（思维导图）等。
    // 兜底下限跟着降；真正的契约是下面每个消费方都必须带齐这组规则。
    expect(consumers.length).toBeGreaterThanOrEqual(2)

    for (const [file, src] of consumers) {
      // 整条元信息行回到 footer 的 inline flex 流里：任何 .acu-message-meta 规则都不该再绝对定位
      for (const m of src.matchAll(/:deep\([^)]*\.acu-message-meta[^)]*\)\s*\{[^}]*\}/g)) {
        expect(m[0], `${file} 的 .acu-message-meta 又绝对定位了 —— tokens/time 会跟着飞到头部`).not.toMatch(/position:\s*absolute/)
      }

      const durationRule = /:deep\(\.acu-bubble-row\.is-assistant \.acu-meta-item\.is-duration\)\s*\{[^}]*\}/.exec(src)
      expect(durationRule, `${file} 少了「只把用时项钉到气泡头部」的规则`).toBeTruthy()
      expect(durationRule![0]).toContain('position: absolute')
      expect(durationRule![0]).toMatch(/top:\s*0\s*;/)
      expect(durationRule![0]).toMatch(/right:\s*0\s*;/)

      const sepRule = /:deep\(\.acu-meta-item\.is-duration \+ \.acu-meta-item::before\)\s*\{[^}]*\}/.exec(src)
      expect(sepRule, `${file} 少了「隐藏用时项之后那个分隔点」的规则`).toBeTruthy()
      expect(sepRule![0]).toMatch(/content:\s*(none|''|"")\s*;/)

      const mainRule = /:deep\(\.acu-bubble-row\.is-assistant \.acu-bubble-main\)\s*\{[^}]*\}/.exec(src)
      expect(mainRule, `${file} 少了 assistant 行的定位基准（少了它绝对定位会跑到更外层去）`).toBeTruthy()
      expect(mainRule![0]).toContain('position: relative')
      // 注意别写成 toContain('width: var(--acu-bubble-max-width)')：`max-width: var(...)`
      // 里**含有**这个子串，断言会恒绿（反向验证时就是这么骗过我的）。钉在声明开头。
      expect(
        mainRule![0],
        `${file} 的定位基准没钉宽度 —— 短气泡会把它缩回名字旁边，用时又跑到左边`
      ).toMatch(/(^|[;{\s])width:\s*var\(--acu-bubble-max-width\)/)

      const bubbleRule = /:deep\(\.acu-bubble-row\.is-assistant \.acu-bubble\)\s*\{[^}]*\}/.exec(src)
      expect(bubbleRule, `${file} 少了「气泡本体仍按内容收窄」那条（短回答的气泡会被拉满）`).toBeTruthy()
      expect(bubbleRule![0]).toContain('align-self: flex-start')
    }
  })
})

// ── 侧栏全文检索（2026-12-09） ─────────────────────────────────────────────
//
// 检索本身在服务端（正文 100+ MB，不可能下发）。前端这一半只有两件事，都必须钉住：
//   1. 命中项的 meta 换成「命中 N 处 · 摘要」—— 用户要能在列表里看出**为什么**命中
//   2. searchText 塞进输入框原串 —— 组件库还会拿它自己对 title+searchText 再筛一遍，
//      正文命中的会话标题里往往没有这个词，不塞就会被库二次筛掉（表现为"服务端说命中了
//      但列表是空的"）
describe('buildConversationItems · 全文检索态', () => {
  const session = (id: string, title: string) => ({
    sessionId: id,
    title,
    updatedAt: '2026-12-09T03:00:00.000Z',
    messageCount: 12,
    model: 'deepseek-v3',
  })
  const sessions = [session('ag-1', '统计口径'), session('ag-2', '另一个会话')]
  const none = () => false

  test('没有检索态：照旧走库本地过滤（searchText 含原始标题与模型名）', () => {
    const items = buildConversationItems(sessions, none)
    expect(items.map(i => i.id)).toEqual(['ag-1', 'ag-2'])
    expect(items[0].searchText).toBe('统计口径 deepseek-v3')
    expect(items[0].meta).toContain('12')
  })

  test('检索中（hits 为 null）：返回空列表，交由 loading 态显示「加载会话中...」', () => {
    const items = buildConversationItems(sessions, none, { query: '统计', hits: null })
    expect(items).toEqual([])
  })

  test('有命中：只留命中的会话，meta 换成命中次数 + 摘要', () => {
    const hits = new Map([['ag-1', { count: 3, snippet: '…我来查一下统计口径的代码实现。' }]])
    const items = buildConversationItems(sessions, none, { query: '统计口径', hits })
    expect(items).toHaveLength(1)
    expect(items[0].id).toBe('ag-1')
    expect(items[0].meta).toContain('…我来查一下统计口径的代码实现。')
    // 命中次数走 i18n（测试里 $t 是 identity，含 {n} 占位符）
    expect(items[0].meta).toContain('{n}')
    // 关键：原串进 searchText，库的本地过滤不会再把它筛掉
    expect(items[0].searchText).toBe('统计口径')
    expect(items[0].searchText).toContain('统计口径')
  })

  test('命中项不在当前列表里：忽略，不产生幽灵行', () => {
    const hits = new Map([['ag-999', { count: 5, snippet: '别的项目的会话' }]])
    expect(buildConversationItems(sessions, none, { query: '别的', hits })).toEqual([])
  })

  test('只有标题命中（无摘要）：meta 只显示次数', () => {
    const hits = new Map([['ag-2', { count: 1, snippet: '' }]])
    const items = buildConversationItems(sessions, none, { query: '另一个', hits })
    expect(items[0].id).toBe('ag-2')
    expect(items[0].meta).not.toContain('·')
  })

  test('检索框被清空（query 为空白）：回到普通列表', () => {
    const hits = new Map([['ag-1', { count: 3, snippet: 'x' }]])
    expect(buildConversationItems(sessions, none, { query: '   ', hits })).toHaveLength(2)
  })
})

describe('isConversationSearchInput · 与组件库的 DOM 契约', () => {
  // 库把搜索框渲染成 <input type="search">，条目内「重命名」是 <input>（无 type）。
  // 这条判据错了不会报错，只会静默退回"只搜标题"—— 所以必须钉住。
  const make = (attrs: Record<string, string>) => {
    const el = document.createElement('input')
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v)
    return el
  }

  test('认 type="search"（库的搜索框）', () => {
    expect(isConversationSearchInput(make({ type: 'search' }))).toBe(true)
  })

  test('不认重命名输入框（type 缺省为 text）', () => {
    expect(isConversationSearchInput(make({ type: 'text' }))).toBe(false)
    expect(isConversationSearchInput(make({}))).toBe(false)
  })

  test('不认非 input 的元素 / null', () => {
    expect(isConversationSearchInput(document.createElement('button'))).toBe(false)
    expect(isConversationSearchInput(null)).toBe(false)
  })
})

describe('buildConversationItems · 文件空间徽标', () => {
  test('会话带 fileSpace 时映射成项目展示项；未设定不产 fileSpace 字段', () => {
    const items = buildConversationItems(
      [
        { sessionId: 's1', title: '带空间', updatedAt: '2026-12-20T01:00:00.000Z', messageCount: 2, fileSpace: 'D:\\ws\\blog' },
        { sessionId: 's2', title: '未设定', updatedAt: '2026-12-20T01:00:00.000Z', messageCount: 1 },
      ],
      () => false,
      null,
      [{ value: 'D:\\ws\\blog', label: 'blog', title: 'D:\\ws\\blog', icon: '/blog.ico' }]
    )
    expect(items[0].fileSpace).toEqual({ label: 'blog', title: 'D:\\ws\\blog', icon: '/blog.ico' })
    expect('fileSpace' in items[1]).toBe(false)
  })

  test('项目清单找不到该路径时用路径末段兜底展示', () => {
    const items = buildConversationItems(
      [{ sessionId: 's1', title: '旧项目', updatedAt: '2026-12-20T01:00:00.000Z', messageCount: 2, fileSpace: 'D:\\ws\\legacy-app' }],
      () => false
    )
    expect(items[0].fileSpace).toEqual({ label: 'legacy-app', title: 'D:\\ws\\legacy-app' })
  })
})

// 会话列表条目左侧图标：飞书消息用飞书图标；跨机器提问用那台对端自己的头像，
// 拿不到就回落通用跨机器图标；其余会话按绑定的引擎出品牌标（g ai / 外部执行器），
// 认不出的 engine 才回落库内默认气泡。
describe('buildConversationItems · 条目图标', () => {
  const FEISHU_TITLE = '〔飞书消息 · 用户正在飞书上给你发指令（可能来自手机）〕 你好'
  const PEER_TITLE = '〔跨机器提问 · 来自另一台机器「xz_GT16」(Windows 11),不是你本机〕 看下状态'

  test('飞书消息会话 → 飞书图标', () => {
    const items = buildConversationItems(
      [{ sessionId: 'f1', title: FEISHU_TITLE, source: 'peer', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 3 }],
      () => false
    )
    expect(items[0].icon?.src).toBeTruthy()
    expect(items[0].icon?.title).toBe($t('@AGENT:飞书消息'))
  })

  test('跨机器提问会话 → 用对端自己的头像（图片 / emoji），拿不到回落通用图标', () => {
    const imgAvatar = 'data:image/png;base64,iVBORw0KGgo='
    const withImg = buildConversationItems(
      [{ sessionId: 'p1', title: PEER_TITLE, source: 'peer', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      { xz_GT16: imgAvatar }
    )
    expect(withImg[0].icon?.src).toBe(imgAvatar)
    expect(withImg[0].icon?.title).toBe($t('@AGENT:来自 {name}', { name: 'xz_GT16' }))

    const withEmoji = buildConversationItems(
      [{ sessionId: 'p2', title: PEER_TITLE, source: 'peer', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      { xz_GT16: '🐭' }
    )
    expect(withEmoji[0].icon).toEqual({ text: '🐭', title: $t('@AGENT:来自 {name}', { name: 'xz_GT16' }) })

    const fallback = buildConversationItems(
      [{ sessionId: 'p3', title: PEER_TITLE, source: 'peer', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect(fallback[0].icon?.text).toBe('🌐')
    expect(fallback[0].icon?.title).toBe($t('@AGENT:来自 {name}', { name: 'xz_GT16' }))
  })

  test('小爱音箱提问的会话（对端 xiaoai-speaker）→ 音箱图标，不是通用 🌐', () => {
    const speakerTitle = '〔跨机器提问 · 来自另一台机器「xiaoai-speaker」(系统未知),不是你本机〕 放首歌'
    const items = buildConversationItems(
      [{ sessionId: 'sp1', title: speakerTitle, source: 'peer', updatedAt: '2027-01-01T06:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect(items[0].icon?.src).toBeTruthy()
    expect(items[0].icon?.src).not.toBe('🌐')
    expect(items[0].icon?.title).toBe($t('@AGENT:小爱音箱'))
    expect(items[0].icon?.text).toBeUndefined()
  })

  test('渠道优先于头像：小爱音箱即使配了自定义头像（按昵称或 peer id 命中），仍返回音箱图标', () => {
    const customAvatar = 'data:image/png;base64,SPEAKER_CUSTOM'
    const speakerTitle = '〔跨机器提问 · 来自另一台机器「xiaoai-speaker」(系统未知),不是你本机〕 放首歌'

    // 1) 按昵称命中头像
    const byName = buildConversationItems(
      [{ sessionId: 'sp-av1', title: speakerTitle, source: 'peer', updatedAt: '2027-01-01T06:00:00.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      { 'xiaoai-speaker': customAvatar }
    )
    expect(byName[0].icon?.src).toBeTruthy()
    expect(byName[0].icon?.src).not.toBe(customAvatar)
    expect(byName[0].icon?.title).toBe($t('@AGENT:小爱音箱'))

    // 2) 重命名后标题里没有机器名，按 engine = peer:xiaoai-speaker 命中头像
    const byId = buildConversationItems(
      [{ sessionId: 'sp-av2', title: 'hi', engine: 'peer:xiaoai-speaker', source: 'peer', updatedAt: '2027-01-01T06:00:00.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      { 'xiaoai-speaker': customAvatar }
    )
    expect(byId[0].icon?.src).not.toBe(customAvatar)
    expect(byId[0].icon?.title).toBe($t('@AGENT:小爱音箱'))
  })

  test('普通跨机器对端：有头像用头像、无头像用 🌐（不被音箱规则误伤）', () => {
    const avatar = 'data:image/png;base64,NORMAL_PEER'
    const title = '〔跨机器提问 · 来自另一台机器「xz_GT16」(Windows 11),不是你本机〕 看下状态'
    const withAvatar = buildConversationItems(
      [{ sessionId: 'np1', title, source: 'peer', engine: 'peer:node-1', updatedAt: '2027-01-01T06:00:00.000Z' }],
      () => false,
      null,
      [],
      { 'node-1': avatar }
    )
    expect(withAvatar[0].icon).toEqual({ src: avatar, title: $t('@AGENT:来自 {name}', { name: 'xz_GT16' }) })

    const noAvatar = buildConversationItems(
      [{ sessionId: 'np2', title, source: 'peer', engine: 'peer:node-1', updatedAt: '2027-01-01T06:00:00.000Z' }],
      () => false,
      null,
      [],
      {}
    )
    expect(noAvatar[0].icon?.text).toBe('🌐')
  })

  test('缺省 engine 的普通会话 → g ai 图标 + 产品名 title', () => {
    const items = buildConversationItems(
      [{ sessionId: 'w1', title: '普通对话', source: 'web', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect(items[0].icon?.src).toBeTruthy()
    expect(items[0].icon?.title).toBe(BUILTIN_ENGINE_NAME)
    expect('icon' in items[0]).toBe(true)
  })

  test('g ai 会话设了自定义头像 → 用自定义头像替代内置图标；外部引擎不受影响', () => {
    const custom = 'data:image/png;base64,AAAA'
    const gai = buildConversationItems(
      [{ sessionId: 'w2', title: '普通对话', engine: 'gai', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      {},
      custom
    )
    expect(gai[0].icon).toEqual({ src: custom, title: BUILTIN_ENGINE_NAME })

    const claude = buildConversationItems(
      [{ sessionId: 'c2', title: 'Claude 会话', engine: 'claude', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      {},
      custom
    )
    expect(claude[0].icon).toEqual({ src: EXECUTOR_ICON_SRC.claude, title: 'Claude Code' })
  })

  test('外部引擎会话 → 各自的品牌标，title 是产品名（不走 i18n）', () => {
    const claude = buildConversationItems(
      [{ sessionId: 'c1', title: 'Claude 会话', engine: 'claude', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect(claude[0].icon).toEqual({ src: EXECUTOR_ICON_SRC.claude, title: 'Claude Code' })

    const codex = buildConversationItems(
      [{ sessionId: 'x1', title: 'Codex 会话', engine: 'codex', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect(codex[0].icon).toEqual({ src: EXECUTOR_ICON_SRC.codex, title: 'Codex' })
    expect(codex[0].icon?.src).not.toBe(claude[0].icon?.src)
  })

  test('认不出的 engine → 不产 icon（回落库内默认气泡）', () => {
    const items = buildConversationItems(
      [{ sessionId: 'u1', title: '未知引擎', engine: 'gemini', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect('icon' in items[0]).toBe(false)
  })

  test('跨机器会话被重命名（标题前缀没了）但 engine=peer:xxx → 仍走跨机器分支，不退回 g ai 图标', () => {
    const items = buildConversationItems(
      [{ sessionId: 'p9', title: '重命名后的提问', engine: 'peer:xz_GT16', updatedAt: '2026-12-22T01:00:00.000Z', messageCount: 2 }],
      () => false
    )
    expect(items[0].icon?.text).toBe('🌐')
    expect(items[0].icon?.title).toBe($t('@AGENT:跨机器提问'))
  })

  test('跨机器会话被重命名后，靠 engine 里的对端 id 仍能查到那台对端的头像', () => {
    // 用户反馈：连着「xz的服务器」的会话被改名成 hi 之后，列表里只剩一个 🌐 ——
    // 标题里没有「昵称」可查了，但 engine 还是 peer:<对端 id>，按 id 要能查到头像。
    const imgAvatar = 'data:image/png;base64,iVBORw0KGgo='
    const items = buildConversationItems(
      [{ sessionId: 'p10', title: 'hi', engine: 'peer:node-ee203d22', updatedAt: '2026-12-25T14:52:18.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      // 表里 id 与昵称都是键（usePeers 同时按两者落一份）；另一台对端的头像不能被串用
      { 'node-ee203d22': imgAvatar, xz_GT16: 'data:image/png;base64,T1RIRVI=' }
    )
    expect(items[0].icon?.src).toBe(imgAvatar)
    expect(items[0].icon?.title).toBe($t('@AGENT:跨机器提问'))

    // 认不出的对端 id → 还是回落通用 🌐（绝不借用别的对端 / 本机头像）
    const unknown = buildConversationItems(
      [{ sessionId: 'p11', title: 'hi', engine: 'peer:node-nobody', updatedAt: '2026-12-25T14:52:18.000Z', messageCount: 2 }],
      () => false,
      null,
      [],
      { 'node-ee203d22': imgAvatar, xz_GT16: '🐭' }
    )
    expect(unknown[0].icon?.text).toBe('🌐')
  })

  test('ConversationList 真的按 icon 画：图片 / 文字 / 不传时默认气泡', () => {
    const wrapper = mount(ConversationList, {
      props: {
        items: [
          { id: 'a', title: '图片图标', icon: { src: 'data:image/png;base64,AAA', title: '飞书消息' } },
          { id: 'b', title: '文字图标', icon: { text: '🐭', title: '来自 xz_GT16' } },
          { id: 'c', title: '默认图标' },
        ],
        showNew: false,
        showSearch: false,
        collapsible: false,
      },
    })
    try {
      const customs = wrapper.findAll('.acu-conv-icon--custom')
      expect(customs).toHaveLength(2)
      expect(customs[0].find('img').attributes('src')).toBe('data:image/png;base64,AAA')
      expect(customs[1].text()).toBe('🐭')
      // 第三条没传 icon → 走库内默认的 svg 气泡
      expect(wrapper.findAll('svg.acu-conv-icon')).toHaveLength(1)
    } finally {
      wrapper.unmount()
    }
  })
})

// 真挂一次组件库的 ConversationList：搜索框到底是不是 `input[type=search]`、
// input 事件会不会冒泡到宿主容器 —— 这两条是整个正文检索的接线前提。
// 判据写错时不会报错、只会静默退回"只搜标题"，所以用真组件钉住，不靠读源码。
describe('ConversationList 搜索框 · 与宿主的接线契约', () => {
  test('库渲染 input[type=search]，其 input 事件冒泡到外层容器', async () => {
    const seen: EventTarget[] = []
    const Harness = {
      components: { ConversationList },
      setup() {
        return {
          items: [{ id: 'ag-a', title: '会话 A', meta: '12:00 · 3 条' }],
          labels: { searchPlaceholder: '搜索会话...' },
          onInput: (e: Event) => { seen.push(e.target as EventTarget) },
        }
      },
      template: '<div class="host" @input="onInput"><ConversationList :items="items" :labels="labels" /></div>',
    }
    const wrapper = mount(Harness)
    try {
      const input = wrapper.find('input[type="search"]')
      expect(input.exists(), '库的搜索框必须是 input[type=search]（宿主靠这条判据区分重命名输入框）').toBe(true)
      await input.setValue('统计口径')
      expect(seen).toHaveLength(1)
      expect(isConversationSearchInput(seen[0])).toBe(true)
    } finally {
      wrapper.unmount()
    }
  })
})

// ── 会话时间标签：按本地日历日差（2027-01-02 修复「昨天 21:09 显示今天时间/0 天前」） ──
describe('formatSessionDate · 本地日历日差', () => {
  afterEach(() => {
    vi.useRealTimers()
    tMock.mockReset()
    tMock.mockImplementation((key: string) => key)
  })

  test('同一天：now=今天 16:56、会话今天 00:01 → 纯 HH:mm', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 0, 2, 16, 56))
    expect(formatSessionDate(new Date(2027, 0, 2, 0, 1).toISOString())).toBe('00:01')
    expect(formatSessionDate(new Date(2027, 0, 2, 16, 50).toISOString())).toBe('16:50')
  })

  test('昨天 21:09（距现在仅 19.8 小时，旧算法会算成今天/0天前）→ 昨天 21:09（含「昨天」）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 0, 2, 16, 56))
    useInterpolatingT()
    const got = formatSessionDate(new Date(2027, 0, 1, 21, 9).toISOString())
    expect(got).toBe('@AGENT:昨天 21:09')
    expect(got).toContain('昨天')
    expect(got).toContain('21:09')
  })

  test('昨天 18:01 与昨天 14:55 都统一显示「昨天 HH:mm」（不受是否满 24 小时影响）', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 0, 2, 16, 56))
    useInterpolatingT()
    expect(formatSessionDate(new Date(2027, 0, 1, 18, 1).toISOString())).toBe('@AGENT:昨天 18:01')
    expect(formatSessionDate(new Date(2027, 0, 1, 14, 55).toISOString())).toBe('@AGENT:昨天 14:55')
  })

  test('跨午夜仅 19 小时（昨天 21:56 vs 今天 16:56）→ 仍算昨天；identity $t 下也走昨天 key', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 0, 2, 16, 56))
    expect(formatSessionDate(new Date(2027, 0, 1, 21, 56).toISOString())).toBe('@AGENT:昨天 {time}')
    useInterpolatingT()
    expect(formatSessionDate(new Date(2027, 0, 1, 23, 59).toISOString())).toBe('@AGENT:昨天 23:59')
  })

  test('2~6 天前 → N天前', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 0, 2, 8, 0))
    expect(formatSessionDate(new Date(2026, 11, 31, 23, 59).toISOString())).toBe(`2${$t('@AGENT:天前')}`)
    expect(formatSessionDate(new Date(2026, 11, 27, 0, 1).toISOString())).toBe(`6${$t('@AGENT:天前')}`)
  })

  test('8 天前且同年 → MM-DD（补零、不带年份）；跨年 ≥7 天 → YYYY-MM-DD', () => {
    vi.useFakeTimers()
    vi.setSystemTime(new Date(2027, 0, 20, 12, 0))
    expect(formatSessionDate(new Date(2027, 0, 12, 15, 0).toISOString())).toBe('01-12')
    expect(formatSessionDate(new Date(2026, 11, 30, 15, 0).toISOString())).toBe('2026-12-30')

    // 1 月 2 日看去年 12 月 26 日：虽只差 7 天，但跨年 → YYYY-MM-DD
    vi.setSystemTime(new Date(2027, 0, 2, 12, 0))
    expect(formatSessionDate(new Date(2026, 11, 26, 12, 0).toISOString())).toBe('2026-12-26')
  })

  test('空串 / 非法日期兜底', () => {
    expect(formatSessionDate()).toBe('')
    expect(formatSessionDate('')).toBe('')
    expect(formatSessionDate('not-a-date')).toBe('not-a-date')
  })
})

// ── 来源筛选（filterSessionsBySource） ─────────────────────────────
describe('filterSessionsBySource · 来源口径', () => {
  const sessions = [
    { sessionId: 'local-1', title: '本机讨论重构', source: 'web', engine: 'gai' },
    { sessionId: 'local-cli', title: 'CLI 会话', source: 'cli', engine: 'claude' },
    { sessionId: 'peer-src', title: '你好', source: 'peer', engine: 'gai' },
    { sessionId: 'peer-engine', title: '远端会话', source: 'web', engine: 'peer:node-9' },
    {
      sessionId: 'peer-prefix',
      title: '〔跨机器提问 · 来自另一台机器「七彩虹的agent」(Windows)…',
      source: 'web',
    },
    {
      sessionId: 'speaker',
      title: '〔跨机器提问 · 来自另一台机器「xiaoai-speaker」〕 放歌',
      source: 'peer',
      cleanTitle: '放歌',
    },
    {
      // 飞书入站 source 也是 peer！必须归飞书、不能归跨机器
      sessionId: 'feishu-1',
      title: '〔飞书消息 · 用户正在飞书上给你发指令（可能来自手机）…',
      source: 'peer',
      cleanTitle: '帮我查下内存',
    },
  ]

  test('all：原样返回全部（返回新数组，不改原数组引用内容）', () => {
    const out = filterSessionsBySource(sessions, 'all')
    expect(out.map(s => s.sessionId)).toEqual(sessions.map(s => s.sessionId))
    expect(out).not.toBe(sessions)
  })

  test('feishu：只看 title 以 〔飞书消息 开头（不被 source=peer 混进跨机器）', () => {
    expect(filterSessionsBySource(sessions, 'feishu').map(s => s.sessionId)).toEqual(['feishu-1'])
  })

  test('peer：非飞书且（source=peer 或 peer engine 或标题前缀），含小爱音箱', () => {
    expect(filterSessionsBySource(sessions, 'peer').map(s => s.sessionId)).toEqual([
      'peer-src', 'peer-engine', 'peer-prefix', 'speaker',
    ])
  })

  test('local：其余本机会话（含 CLI source 的普通会话）', () => {
    expect(filterSessionsBySource(sessions, 'local').map(s => s.sessionId)).toEqual(['local-1', 'local-cli'])
  })
})

// ── 会话标题清洗在列表映射中的接入 + 组件库搜索 / 重命名契约 ──────────────────
describe('buildConversationItems · 剥离系统模板前缀（真挂 ConversationList 验证搜索与重命名）', () => {
  const FEISHU_FULL = '〔飞书消息 · 用户正在飞书上给你发指令（可能来自手机），请简洁回答〕\n帮我查一下今天有几条报警'
  const PEER_RAW_TRUNCATED = '〔跨机器提问 · 来自另一台机器「七彩虹的agent」(Windows 11 (…'

  function makeItems() {
    return buildConversationItems(
      [
        { sessionId: 'f1', title: FEISHU_FULL, source: 'peer', updatedAt: '2027-01-02T01:00:00.000Z', messageCount: 2, model: 'deepseek-v3' },
        {
          sessionId: 'p1',
          title: PEER_RAW_TRUNCATED,
          cleanTitle: '继续刚才前端发布的检查',
          source: 'peer',
          updatedAt: '2027-01-02T01:00:00.000Z',
          messageCount: 4,
          model: 'deepseek-v3',
        },
      ],
      () => false,
      null
    )
  }

  test('映射 title 是清洗后的短标题；原始 title 拼进 searchText（含 飞书 / 机器名 可搜）', () => {
    const items = makeItems()
    expect(items[0].title).toBe('帮我查一下今天有几条报警')
    expect(items[1].title).toBe('继续刚才前端发布的检查')
    // 原始标题进 searchText：搜「飞书」「跨机器」「七彩虹的agent」都能命中
    expect(items[0].searchText).toContain('飞书')
    expect(items[0].searchText).toContain(FEISHU_FULL)
    expect(items[1].searchText).toContain('跨机器')
    expect(items[1].searchText).toContain('七彩虹的agent')
  })

  test('组件库按 title+searchText 本地过滤：搜「飞书」/ 机器名能搜到，展示标题本身不出现前缀', async () => {
    const wrapper = mount(ConversationList, {
      props: { items: makeItems(), showNew: false, collapsible: false },
    })
    try {
      const input = wrapper.find('input[type="search"]')
      await input.setValue('飞书')
      expect(wrapper.findAll('.acu-conv-item')).toHaveLength(1)
      expect(wrapper.find('.acu-conv-item').text()).toContain('帮我查一下今天有几条报警')

      await input.setValue('七彩虹的agent')
      expect(wrapper.findAll('.acu-conv-item')).toHaveLength(1)
      expect(wrapper.find('.acu-conv-item').text()).toContain('继续刚才前端发布的检查')
    } finally {
      wrapper.unmount()
    }
  })

  test('重命名契约：双击进入编辑（初值=清洗后标题）→ 未改直接确认/失焦不 emit rename；改了才 emit rename(清洗后新名)', async () => {
    const wrapper = mount(ConversationList, {
      props: { items: makeItems(), showNew: false, collapsible: false },
    })
    try {
      // 第一次：不改标题直接按 Enter
      await wrapper.find('.acu-conv-main').trigger('dblclick')
      const input1 = wrapper.find('input.acu-conv-rename')
      expect(input1.exists()).toBe(true)
      expect((input1.element as HTMLInputElement).value).toBe('帮我查一下今天有几条报警')
      await input1.trigger('keydown', { key: 'Enter', code: 'Enter' })
      await nextTick()
      expect(wrapper.emitted('rename') || []).toHaveLength(0)

      // 第二次：不改标题直接 blur 也不 emit rename
      await wrapper.find('.acu-conv-main').trigger('dblclick')
      await wrapper.find('input.acu-conv-rename').trigger('blur')
      await nextTick()
      expect(wrapper.emitted('rename') || []).toHaveLength(0)

      // 第三次：输入新名字再 Enter → 才 emit rename，且新名字不含系统前缀
      await wrapper.find('.acu-conv-main').trigger('dblclick')
      const input3 = wrapper.find('input.acu-conv-rename')
      await input3.setValue('飞书报警周报')
      await input3.trigger('keydown', { key: 'Enter', code: 'Enter' })
      await nextTick()
      const emitted = wrapper.emitted('rename') || []
      expect(emitted).toHaveLength(1)
      expect(emitted[0]).toEqual(['f1', '飞书报警周报'])
    } finally {
      wrapper.unmount()
    }
  })
})
