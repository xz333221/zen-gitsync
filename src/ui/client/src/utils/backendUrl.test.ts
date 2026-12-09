// backendUrl 工具测试。
//
// 锁住一件事：前端拼"本机直连 URL"（Socket.IO / 实例新窗口 / 重启跳转）时
// 不能把主机名硬编码成 localhost —— Windows 上它可能解析到 ::1，而服务
// 默认只绑 IPv4 127.0.0.1，于是浏览器里就出现"localhost 打不开、127.0.0.1 正常"。
import { describe, expect, test } from 'vitest'
import { backendUrl, localHostForLinks, urlForPort } from './backendUrl'

describe('backendUrl', () => {
  test('localHostForLinks: localhost / 空值换成 127.0.0.1，其余原样保留', () => {
    expect(localHostForLinks('')).toBe('127.0.0.1')
    expect(localHostForLinks('localhost')).toBe('127.0.0.1')
    expect(localHostForLinks('127.0.0.1')).toBe('127.0.0.1')
    // 局域网 IP / 自定义主机名 / IPv6 字面量不该被改写
    expect(localHostForLinks('192.168.1.66')).toBe('192.168.1.66')
    expect(localHostForLinks('my-host.local')).toBe('my-host.local')
    expect(localHostForLinks('[::1]')).toBe('[::1]')
  })

  test('urlForPort: jsdom 默认页面在 localhost，拼出来是 127.0.0.1', () => {
    expect(urlForPort(5545)).toBe('http://127.0.0.1:5545')
    expect(urlForPort(5545, '/workbench?x=1#a')).toBe('http://127.0.0.1:5545/workbench?x=1#a')
  })

  test('backendUrl: 端口沿用当前页，主机名换成 127.0.0.1', () => {
    expect(backendUrl()).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/)
    expect(backendUrl('/api/foo')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/api\/foo$/)
  })
})
