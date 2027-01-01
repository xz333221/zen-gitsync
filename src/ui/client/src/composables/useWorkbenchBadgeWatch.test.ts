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
// 左栏「工作台」角标全局常驻数源的回归测试：
//   ① 轻量接口把 count 写进 useWorkbenchStatusStore；
//   ② 请求失败不清零、保留旧值；
//   ③ document.hidden 为 true 时不发请求；
//   ④ 轻量接口不可用（404 / 非 success）回退到 /orchestrator 并仍能写出角标数。

import { beforeEach, afterEach, describe, expect, test, vi } from 'vitest'
import { createTestPinia } from '@/test-utils/createTestPinia'
import { useWorkbenchStatusStore } from '@/stores/workbenchStatus'
import { useWorkbenchBadgeWatch } from './useWorkbenchBadgeWatch'

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  }
}

function stubFetch(handler: (url: string) => unknown) {
  const fetchMock = vi.fn(async (url: string) => handler(url))
  vi.stubGlobal('fetch', fetchMock)
  return fetchMock
}

function setHidden(hidden: boolean) {
  Object.defineProperty(document, 'hidden', { configurable: true, get: () => hidden })
}

describe('useWorkbenchBadgeWatch', () => {
  beforeEach(() => {
    createTestPinia()
    vi.unstubAllGlobals()
    setHidden(false)
  })

  afterEach(() => {
    setHidden(false)
    vi.unstubAllGlobals()
  })

  test('轻量接口把 count 写进 store（running+pending 由服务端算好）', async () => {
    const fetchMock = stubFetch(() => jsonResponse({ success: true, count: 3, running: [{}, {}, {}] }))
    const store = useWorkbenchStatusStore()
    const watch = useWorkbenchBadgeWatch()

    await watch.pollOnce()

    expect(store.runningCount).toBe(3)
    expect(fetchMock.mock.calls[0][0]).toBe('/api/workbench/running-count')
  })

  test('请求失败不清零：保留上一次的值', async () => {
    const store = useWorkbenchStatusStore()
    stubFetch(() => jsonResponse({ success: true, count: 2 }))
    const watch = useWorkbenchBadgeWatch()
    await watch.pollOnce()
    expect(store.runningCount).toBe(2)

    // 网络错误
    stubFetch(() => { throw new Error('network down') })
    await watch.pollOnce()
    expect(store.runningCount).toBe(2)

    // success 不为 true
    stubFetch(() => jsonResponse({ success: false, error: 'boom' }))
    await watch.pollOnce()
    expect(store.runningCount).toBe(2)
  })

  test('document.hidden 为 true 时不发请求', async () => {
    setHidden(true)
    const fetchMock = stubFetch(() => jsonResponse({ success: true, count: 5 }))
    const store = useWorkbenchStatusStore()
    const watch = useWorkbenchBadgeWatch()

    await watch.pollOnce()

    expect(fetchMock).not.toHaveBeenCalled()
    expect(store.runningCount).toBe(0)
  })

  test('轻量接口 404 时回退到 /orchestrator 并写出角标数', async () => {
    const fetchMock = stubFetch((url) => {
      if (url === '/api/workbench/running-count') return jsonResponse({ error: 'Not Found' }, 404)
      if (url === '/api/workbench/orchestrator') {
        return jsonResponse({ success: true, running: [{ status: 'running' }, { status: 'pending' }] })
      }
      return jsonResponse({ success: false }, 404)
    })
    const store = useWorkbenchStatusStore()
    const watch = useWorkbenchBadgeWatch()

    await watch.pollOnce()

    expect(store.runningCount).toBe(2)
    const urls = fetchMock.mock.calls.map(c => c[0])
    expect(urls).toEqual(['/api/workbench/running-count', '/api/workbench/orchestrator'])
  })

  test('轻量接口响应缺少 success 时同样回退到 /orchestrator', async () => {
    const fetchMock = stubFetch((url) => {
      if (url === '/api/workbench/running-count') return jsonResponse(null)
      return jsonResponse({ success: true, running: [{ status: 'running' }] })
    })
    const store = useWorkbenchStatusStore()
    const watch = useWorkbenchBadgeWatch()

    await watch.pollOnce()

    expect(store.runningCount).toBe(1)
    expect(fetchMock.mock.calls[1][0]).toBe('/api/workbench/orchestrator')
  })
})
