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

import { describe, expect, test } from 'vitest'
import { mapProjectsToFileSpaces, fileSpaceDisplayFor } from './agentFileSpaces'

describe('mapProjectsToFileSpaces', () => {
  test('映射工作台项目为 FileSpaceOption：带路径、名称与图标；过滤不存在与重复项', () => {
    const out = mapProjectsToFileSpaces([
      { path: 'D:\\ws\\zen-gitsync', name: 'zen-gitsync', iconUrl: '/api/workbench/project-icon?path=x', exists: true },
      { path: 'D:\\ws\\gone', name: 'gone', exists: false },
      { path: 'D:\\ws\\zen-gitsync', name: '重复', exists: true },
      { path: 'D:\\ws\\no-name', name: '', iconUrl: null, exists: null },
    ])
    expect(out).toEqual([
      {
        value: 'D:\\ws\\zen-gitsync',
        label: 'zen-gitsync',
        title: 'D:\\ws\\zen-gitsync',
        icon: '/api/workbench/project-icon?path=x',
      },
      {
        value: 'D:\\ws\\no-name',
        label: 'no-name',
        title: 'D:\\ws\\no-name',
      },
    ])
  })

  test('非数组 / 脏条目给空或跳过，不抛异常', () => {
    expect(mapProjectsToFileSpaces(null)).toEqual([])
    expect(mapProjectsToFileSpaces([null, 'x', { path: '' }])).toEqual([])
  })
})

describe('fileSpaceDisplayFor', () => {
  const spaces = [
    { value: 'D:\\ws\\zen-gitsync', label: 'zen-gitsync', title: 'D:\\ws\\zen-gitsync', icon: '/icon.png' },
  ]

  test('空值 = 未设定，返回 undefined（列表不渲染徽标）', () => {
    expect(fileSpaceDisplayFor('', spaces)).toBeUndefined()
    expect(fileSpaceDisplayFor(undefined, spaces)).toBeUndefined()
  })

  test('命中项目清单：用项目名 / 路径 / 图标', () => {
    expect(fileSpaceDisplayFor('D:\\ws\\zen-gitsync', spaces)).toEqual({
      label: 'zen-gitsync',
      title: 'D:\\ws\\zen-gitsync',
      icon: '/icon.png',
    })
  })

  test('没命中清单（项目已移除）：退回路径末段名，仍可展示', () => {
    expect(fileSpaceDisplayFor('D:\\ws\\old-project\\', spaces)).toEqual({
      label: 'old-project',
      title: 'D:\\ws\\old-project\\',
    })
  })
})
