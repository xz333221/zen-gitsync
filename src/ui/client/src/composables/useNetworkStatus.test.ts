// useNetworkStatus 回归测试:
//   1. 业务接口返回的 JSON 错误(4xx / 5xx 带 success:false / error / errorCode)不算断网
//   2. 真正 fetch reject 与非业务 5xx(网关/HTML)才算离线
//   3. 横幅「重试」语义:幂等 GET 才自动重发;非幂等 POST 只做一次本地健康检查
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { useNetworkStatus } from './useNetworkStatus'

function jsonResponse(payload: unknown, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'Content-Type': 'application/json' },
  })
}

function textResponse(text: string, status = 502, type = 'text/html') {
  return new Response(text, { status, headers: { 'Content-Type': type } })
}

describe('useNetworkStatus', () => {
  let handler: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>
  let fetchMock: ReturnType<typeof vi.fn>
  const ns = useNetworkStatus()

  const installFetch = () => {
    fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => handler(input, init))
    Object.defineProperty(window, 'fetch', {
      value: fetchMock,
      configurable: true,
      writable: true,
    })
  }

  beforeEach(async () => {
    handler = async () => jsonResponse({ success: true })
    installFetch()
    ns.stop()
    ns.start()
    // 清掉上一个用例残留的离线状态(成功请求会复位)
    await window.fetch('/api/__reset__')
    fetchMock.mockClear()
  })

  afterEach(() => {
    ns.stop()
    vi.restoreAllMocks()
  })

  test('NS-01: 后端业务 500 JSON(success:false/errorCode) 不判定为离线', async () => {
    handler = async () => jsonResponse(
      { success: false, error: '当前仓库还没有配置远程仓库，请先添加远程仓库', errorCode: 'NO_REMOTE' },
      500,
    )
    await window.fetch('/api/git/push-with-upstream', { method: 'POST' })
    expect(ns.isOnline.value).toBe(true)
    expect(ns.lastError.value).toBeNull()
    expect(ns.lastFailedRequest.value).toBeNull()
  })

  test('NS-02: 4xx 业务 JSON 同样不判定为离线', async () => {
    handler = async () => jsonResponse({ success: false, error: '缺少 branch 参数' }, 400)
    await window.fetch('/api/git/push-with-upstream', { method: 'POST', body: '{}' })
    expect(ns.isOnline.value).toBe(true)
    expect(ns.lastError.value).toBeNull()
  })

  test('NS-03: 非业务 5xx(网关 HTML) 才算离线并记录失败请求', async () => {
    handler = async () => textResponse('<html>502 Bad Gateway</html>', 502)
    await window.fetch('/api/status_porcelain')
    expect(ns.isOnline.value).toBe(false)
    expect(ns.lastError.value).toContain('502')
    expect(ns.lastFailedRequestLabel.value).toBe('GET /api/status_porcelain')
  })

  test('NS-04: fetch reject(网络层失败) 判定为离线', async () => {
    handler = async () => { throw new TypeError('Failed to fetch') }
    await expect(window.fetch('/api/status_porcelain')).rejects.toThrow()
    expect(ns.isOnline.value).toBe(false)
    expect(ns.lastFailedRequest.value).not.toBeNull()
  })

  test('NS-05: 非幂等 POST 离线后点重试 → 只 GET /api/instance-health,不重发 POST', async () => {
    const postUrl = '/api/git/push-with-upstream'
    handler = async (input) => {
      const url = String(input)
      if (url === postUrl) return textResponse('Bad Gateway', 502)
      if (url === '/api/instance-health') {
        return jsonResponse({ success: true, pid: 1, uptime: 10 })
      }
      return jsonResponse({ success: true })
    }
    await window.fetch(postUrl, { method: 'POST', body: JSON.stringify({ branch: 'main' }) })
    expect(ns.isOnline.value).toBe(false)
    expect(ns.retryIsIdempotent.value).toBe(false)

    fetchMock.mockClear()
    const ok = await ns.retryLast()
    expect(ok).toBe(true)
    expect(ns.isOnline.value).toBe(true)
    const calledUrls = fetchMock.mock.calls.map((c) => String(c[0]))
    expect(calledUrls).toEqual(['/api/instance-health'])
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'GET' })
  })

  test('NS-06: 幂等 GET 离线后点重试 → 原样重发该 GET', async () => {
    let first = true
    handler = async (input) => {
      const url = String(input)
      if (url === '/api/status_porcelain' && first) {
        first = false
        throw new TypeError('Failed to fetch')
      }
      return jsonResponse({ success: true })
    }
    await expect(window.fetch('/api/status_porcelain')).rejects.toThrow()
    expect(ns.isOnline.value).toBe(false)
    expect(ns.retryIsIdempotent.value).toBe(true)

    fetchMock.mockClear()
    const ok = await ns.retryLast()
    expect(ok).toBe(true)
    expect(ns.isOnline.value).toBe(true)
    expect(fetchMock.mock.calls.map((c) => String(c[0]))).toEqual(['/api/status_porcelain'])
  })

  test('NS-07: checkConnection 健康检查失败时保持离线', async () => {
    handler = async () => { throw new TypeError('Failed to fetch') }
    const ok = await ns.checkConnection()
    expect(ok).toBe(false)
    expect(ns.isOnline.value).toBe(false)
  })
})
