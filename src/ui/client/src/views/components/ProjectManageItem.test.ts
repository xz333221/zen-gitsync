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
// ProjectManageItem.vue 回归测试：
// - git 同步徽标（↑ / ↓ / ●）与任务完成进度分隔，且各自带准确 title / aria-label
// - 长路径中间省略保留盘符与末级目录名，完整路径在 title
// - 非 Git 目录显示「非 Git 目录」弱化标签
// - 「在 Git 面板打开」走 /api/open-project-gui 并 window.open 返回的 url，失败弹 error
import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest'

const { $tInterp, openProjectGuiWindowMock } = vi.hoisted(() => ({
  $tInterp: (key: string, params?: Record<string, unknown>) => {
    const text = String(key).replace(/^@[A-Z0-9_]+:/, '')
    return params
      ? text.replace(/\{(\w+)\}/g, (_m, k) => String((params as Record<string, unknown>)[k] ?? `{${k}}`))
      : text
  },
  openProjectGuiWindowMock: vi.fn(),
}))

vi.mock('@/lang/static', () => ({ $t: $tInterp }))
vi.mock('@/composables/useDirectoryOpenActions', () => ({
  openProjectGuiWindow: openProjectGuiWindowMock,
}))

import ProjectManageItem from './ProjectManageItem.vue'
import { ElMessage } from 'element-plus'
import { mountWithSetup } from '@/test-utils/mount'
import type { ProjectSummary } from '@/types/workbench'

const flush = () => new Promise((resolve) => setTimeout(resolve, 0))
const flushAll = async () => { for (let i = 0; i < 6; i++) await flush() }

function project(overrides: Partial<ProjectSummary> = {}): ProjectSummary {
  return {
    key: 'p-alpha',
    path: 'Z:\\zen-verify\\alpha-repo',
    name: 'alpha-repo',
    source: 'recent',
    isCurrent: false,
    exists: true,
    iconUrl: null,
    git: {
      isGitRepo: true,
      branch: 'main',
      upstream: 'origin/main',
      hasUpstream: true,
      detached: false,
      ahead: 2,
      behind: 3,
      changed: 5,
      staged: 1,
      unstaged: 3,
      untracked: 1,
    },
    stats: {
      total: 4,
      todo: 1,
      doing: 0,
      done: 3,
      progress: 75,
      runningJobs: 0,
      lastActiveAt: '2026-10-07T02:00:00.000Z',
    },
    ...overrides,
  } as ProjectSummary
}

function mountItem(p: ProjectSummary) {
  return mountWithSetup(ProjectManageItem as any, {
    props: { project: p },
    global: {
      mocks: { $t: $tInterp },
      stubs: {
        'el-popover': { template: '<div><slot name="reference" /></div>' },
        'el-icon': { template: '<i><slot /></i>' },
        ProjectOpenMenuList: true,
        ProjectStartupAiPanel: true,
      },
    },
  })
}

beforeEach(() => {
  openProjectGuiWindowMock.mockReset()
  openProjectGuiWindowMock.mockResolvedValue({ success: true, url: 'http://127.0.0.1:45679' })
  vi.spyOn(window, 'open').mockImplementation(() => null as any)
  vi.spyOn(ElMessage, 'error').mockImplementation(() => ({ close: () => {} }) as any)
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('ProjectManageItem.vue', () => {
  test('同步徽标（↑/↓/●）各带准确 title 与 aria-label，并与任务进度之间有分隔', () => {
    const w = mountItem(project())
    const ahead = w.find('.pm-chip--ahead')
    const behind = w.find('.pm-chip--behind')
    const dirty = w.find('.pm-chip--dirty')

    expect(ahead.attributes('title')).toBe('领先远端 2 个提交')
    expect(ahead.attributes('aria-label')).toBe('领先远端 2 个提交')
    expect(behind.attributes('title')).toBe('落后远端 3 个提交')
    expect(behind.attributes('aria-label')).toBe('落后远端 3 个提交')
    // ● 对应 project.git.changed（未提交文件数），不是别的含义
    expect(dirty.attributes('title')).toBe('未提交 5 个文件')
    expect(dirty.attributes('aria-label')).toBe('未提交 5 个文件')

    // 徽标组与进度分开，不再直接挨着混成一串数字
    expect(w.find('.pm-item__git-chips').exists()).toBe(true)
    expect(w.find('.pm-item__sep').exists()).toBe(true)
    expect(w.find('.pm-item__progress').text()).toContain('3/4 任务完成')
  })

  test('长路径显示保留盘符与末级目录的中间省略形式，完整路径放 title', () => {
    const full = 'C:\\workspace\\github_workspace\\some-very-long-team-directory\\my-project-name'
    const w = mountItem(project({ path: full }))
    const pathEl = w.find('.pm-item__path')
    expect(pathEl.attributes('title')).toBe(full)
    expect(pathEl.text().startsWith('C:\\')).toBe(true)
    expect(pathEl.text()).toContain('…')
    expect(pathEl.text().endsWith('my-project-name')).toBe(true)
  })

  test('非 Git 目录显示弱化「非 Git 目录」，不显示同步徽标', () => {
    const w = mountItem(project({
      path: 'C:\\Users\\000000',
      name: '000000',
      git: { isGitRepo: false, branch: null, ahead: 0, behind: 0, changed: 0 },
    } as any))
    const tag = w.find('.pm-chip--nogit')
    expect(tag.exists()).toBe(true)
    expect(tag.text()).toBe('非 Git 目录')
    expect(tag.attributes('title')).toBeTruthy()
    expect(w.find('.pm-chip--ahead').exists()).toBe(false)
  })

  test('目录不存在（exists=false）时不误标「非 Git 目录」，只显示「目录不存在」', () => {
    const w = mountItem(project({ exists: false, git: null }))
    expect(w.find('.pm-chip--missing').exists()).toBe(true)
    expect(w.find('.pm-chip--nogit').exists()).toBe(false)
    expect(w.find('.pm-item__git-open').exists()).toBe(false)
  })

  test('「在 Git 面板打开」按钮调用 /api/open-project-gui 封装并在新标签页打开返回的 url', async () => {
    const w = mountItem(project())
    const btn = w.find('.pm-item__git-open')
    expect(btn.exists()).toBe(true)
    expect(btn.attributes('title')).toBe('在本机浏览器新标签页打开项目 Git 面板')

    await btn.trigger('click')
    await flushAll()

    expect(openProjectGuiWindowMock).toHaveBeenCalledTimes(1)
    expect(openProjectGuiWindowMock).toHaveBeenCalledWith('Z:\\zen-verify\\alpha-repo')
    expect(window.open).toHaveBeenCalledWith('http://127.0.0.1:45679', '_blank', 'noopener,noreferrer')
    // 点击 .pm-item__git-open 不能触发展开行（.stop 已挡住冒泡到 .pm-item__head）
    expect(w.find('.pm-item__startup').exists()).toBe(false)
  })

  test('启动 Git 面板失败时弹错误提示且不打开新标签页', async () => {
    openProjectGuiWindowMock.mockResolvedValueOnce({ success: false, error: '项目窗口启动超时，请稍后重试' })
    const w = mountItem(project())
    await w.find('.pm-item__git-open').trigger('click')
    await flushAll()

    expect(ElMessage.error).toHaveBeenCalledWith('项目窗口启动超时，请稍后重试')
    expect(window.open).not.toHaveBeenCalled()
  })
})
