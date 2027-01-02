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

import { describe, test, expect } from 'vitest'
import { formatMiddleEllipsisPath } from './formatPath'

describe('formatMiddleEllipsisPath', () => {
  test('短路径（含 Z:\\zen-verify\\alpha-repo）原样保留，不触发省略', () => {
    expect(formatMiddleEllipsisPath('Z:\\zen-verify\\alpha-repo')).toBe('Z:\\zen-verify\\alpha-repo')
    expect(formatMiddleEllipsisPath('C:\\Users\\000000')).toBe('C:\\Users\\000000')
  })

  test('空值与非路径输入安全返回', () => {
    expect(formatMiddleEllipsisPath('')).toBe('')
    expect(formatMiddleEllipsisPath(undefined as unknown as string)).toBe('')
  })

  test('长 Windows 路径保留盘符（C:\\）与末级项目名，不再丢盘符', () => {
    const full = 'C:\\workspace\\github_workspace\\zen-gitsync'
    const out = formatMiddleEllipsisPath(full, 32)
    expect(out.startsWith('C:\\')).toBe(true)
    expect(out).toContain('…')
    expect(out.endsWith('zen-gitsync')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(32)
  })

  test('用户反馈的 …rkspace\\github_... 场景：盘符与末级目录同时可见，不同盘可区分', () => {
    const p1 = 'C:\\Users\\someone\\AppData\\Local\\Projects\\very-long-parent\\project-alpha'
    const p2 = 'D:\\other\\deep\\tree\\another-long-parent\\project-beta'
    const a = formatMiddleEllipsisPath(p1, 36)
    const b = formatMiddleEllipsisPath(p2, 36)
    expect(a.startsWith('C:\\')).toBe(true)
    expect(b.startsWith('D:\\')).toBe(true)
    expect(a.endsWith('project-alpha')).toBe(true)
    expect(b.endsWith('project-beta')).toBe(true)
    expect(a).not.toBe(b)
  })

  test('POSIX 绝对路径保留根 / 与末级目录', () => {
    const out = formatMiddleEllipsisPath('/Users/developer/workspaces/company/zen-gitsync', 34)
    expect(out.startsWith('/')).toBe(true)
    expect(out).toContain('…')
    expect(out.endsWith('zen-gitsync')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(34)
  })

  test('正斜杠 Windows 路径保留 C:/ 风格分隔符', () => {
    const out = formatMiddleEllipsisPath('D:/workspace/github_workspace/some-very-long-repo-name', 32)
    expect(out.startsWith('D:/')).toBe(true)
    expect(out.endsWith('some-very-long-repo-name')).toBe(true)
  })

  test('极窄 maxLen 下也不超宽、不返回空串', () => {
    const out = formatMiddleEllipsisPath('C:\\very\\long\\directory\\path\\to\\project', 16)
    expect(out.length).toBeLessThanOrEqual(16)
    expect(out.startsWith('C:\\')).toBe(true)
    expect(out).toContain('…')
  })

  test('UNC 网络路径保留服务器与共享名', () => {
    const bs = String.fromCharCode(92)
    const full = [bs + bs + 'nas-server', 'shared', 'team', 'deep', 'folder', 'repo-name'].join(bs)
    const out = formatMiddleEllipsisPath(full, 40)
    expect(out.startsWith([bs + bs + 'nas-server', 'shared'].join(bs))).toBe(true)
    expect(out).toContain('…')
    expect(out.endsWith('repo-name')).toBe(true)
    expect(out.length).toBeLessThanOrEqual(40)
  })

  test('无分隔符的超长单段字符串退化为首尾截断', () => {
    const out = formatMiddleEllipsisPath('a'.repeat(60), 20)
    expect(out.length).toBeLessThanOrEqual(20)
    expect(out).toContain('…')
  })
})
