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
// 文件空间打开文件时的默认全屏预览判定：Markdown / HTML 自动全屏，SVG 保持原行为。
import { describe, expect, test } from 'vitest'
import { isAutoFullscreenPreviewFile } from './fileKind'

describe('fileKind 自动全屏预览判定', () => {
  test('md / html / htm 打开后默认全屏预览（大小写不敏感、支持完整路径）', () => {
    expect(isAutoFullscreenPreviewFile('README.md')).toBe(true)
    expect(isAutoFullscreenPreviewFile('docs/A.B.MD')).toBe(true)
    expect(isAutoFullscreenPreviewFile('index.html')).toBe(true)
    expect(isAutoFullscreenPreviewFile('C:\\site\\page.HTM')).toBe(true)
  })

  test('svg 保持原样，不自动进入全屏预览', () => {
    expect(isAutoFullscreenPreviewFile('logo.svg')).toBe(false)
    expect(isAutoFullscreenPreviewFile('assets/icon.SVG')).toBe(false)
  })

  test('普通代码/文本文件不自动预览', () => {
    expect(isAutoFullscreenPreviewFile('index.js')).toBe(false)
    expect(isAutoFullscreenPreviewFile('notes.txt')).toBe(false)
    expect(isAutoFullscreenPreviewFile('')).toBe(false)
  })
})
