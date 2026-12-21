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
// 非 Git 目录的默认视图：App 初始化时只在「project 角色 + 非 Git 仓库 + 用户没手动切过」
// 时把 activeView 从初始 'git' 切到 'editor'。
import { describe, expect, test } from 'vitest'
import { resolveViewAfterDirectoryLoad } from './initialView'

describe('initialView', () => {
  test('project 角色 + 非 Git 仓库 + 仍是初始 git 视图 → 切到 editor', () => {
    expect(resolveViewAfterDirectoryLoad({
      role: 'project',
      isGitRepo: false,
      activeView: 'git',
    })).toBe('editor')
  })

  test('Git 仓库目录保持默认 git 视图', () => {
    expect(resolveViewAfterDirectoryLoad({
      role: 'project',
      isGitRepo: true,
      activeView: 'git',
    })).toBe(null)
  })

  test('hub 角色不乱切（hub 没有文件空间 tab）', () => {
    expect(resolveViewAfterDirectoryLoad({
      role: 'hub',
      isGitRepo: false,
      activeView: 'git',
    })).toBe(null)
  })

  test('full 角色同样不自动切换', () => {
    expect(resolveViewAfterDirectoryLoad({
      role: 'full',
      isGitRepo: false,
      activeView: 'git',
    })).toBe(null)
  })

  test('用户已手动切过视图（activeView 不再是初始 git）时不被后续刷新覆盖', () => {
    for (const activeView of ['editor', 'workbench', 'agent', 'console']) {
      expect(resolveViewAfterDirectoryLoad({
        role: 'project',
        isGitRepo: false,
        activeView,
      })).toBe(null)
    }
  })
})
