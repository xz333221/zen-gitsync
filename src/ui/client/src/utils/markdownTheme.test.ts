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
// 全局 Markdown 主题注入回归：
// - applyMarkdownTheme 复用同一个 <style>、标记主题名、写入主题 CSS
// - flowdash-md-preview 0.1.1 起，gradient 标题主题（phycat-*）里的 h1~h6 行内 code
//   必须有确定可见的颜色（以前继承父级 transparent，标题里的代码看不见）
import { afterEach, describe, expect, test } from 'vitest'
import { resolveTheme } from 'flowdash-md-preview'
import {
  applyMarkdownTheme,
  MARKDOWN_THEME_STYLE_ID,
  MARKDOWN_THEME_ATTR,
  ensureScopedMarkdownTheme,
  SCOPED_MARKDOWN_CLASS_PREFIX,
} from './markdownTheme'

const GRADIENT_THEME = 'phycat-forest'

afterEach(() => {
  document.getElementById(MARKDOWN_THEME_STYLE_ID)?.remove()
  document.querySelectorAll(`style[id^="flowdash-md-preview-scoped-"]`).forEach(el => el.remove())
})

describe('markdownTheme', () => {
  test('applyMarkdownTheme 注入主题 CSS，重复调用复用同一个 style 节点', () => {
    applyMarkdownTheme(GRADIENT_THEME)
    const style = document.getElementById(MARKDOWN_THEME_STYLE_ID) as HTMLStyleElement | null
    expect(style).not.toBeNull()
    expect(style!.getAttribute(MARKDOWN_THEME_ATTR)).toBe(GRADIENT_THEME)
    expect(style!.textContent).toBe(resolveTheme(GRADIENT_THEME))

    applyMarkdownTheme('github')
    const styleAgain = document.getElementById(MARKDOWN_THEME_STYLE_ID) as HTMLStyleElement
    expect(styleAgain).toBe(style)
    expect(styleAgain.getAttribute(MARKDOWN_THEME_ATTR)).toBe('github')
    expect(styleAgain.textContent).toBe(resolveTheme('github'))
  })

  test('gradient 主题的 h1~h6 行内 code 有确定可见颜色（不是 transparent / inherit）', () => {
    applyMarkdownTheme(GRADIENT_THEME)
    const css = document.getElementById(MARKDOWN_THEME_STYLE_ID)!.textContent || ''

    // 前提：这套主题确实是 gradient 标题（父级 heading 仍是 background-clip:text + transparent）
    expect(css).toMatch(/background-clip:\s*text/)
    expect(css).toMatch(/color:\s*transparent/)

    for (let level = 1; level <= 6; level++) {
      const idx = css.indexOf(`.md-preview h${level} code`)
      expect(idx, `缺少 .md-preview h${level} code 覆盖规则`).toBeGreaterThan(-1)
      const rule = css.slice(idx, css.indexOf('}', idx) + 1)
      const color = /(?:^|[;{]\s*)color:\s*([^;]+);/.exec(rule)?.[1]?.trim()
      const fill = /-webkit-text-fill-color:\s*([^;]+);/.exec(rule)?.[1]?.trim()
      expect(color).toBeTruthy()
      expect(color).not.toBe('inherit')
      expect(color).not.toBe('transparent')
      expect(fill).toBe(color)
    }
  })

  test('实例级 scoped 主题注入同样带上 h1~h6 code 可见颜色，且选择器已抬升', () => {
    const className = ensureScopedMarkdownTheme(GRADIENT_THEME)
    expect(className).toBe(`${SCOPED_MARKDOWN_CLASS_PREFIX}${GRADIENT_THEME}`)
    const style = document.getElementById(`flowdash-md-preview-scoped-${GRADIENT_THEME}`)
    expect(style).not.toBeNull()
    const css = style!.textContent || ''
    expect(css).toContain(`.md-preview.${className} h1 code`)
    expect(css).toContain(`.md-preview.${className} h6 code`)
    const idx = css.indexOf(`.md-preview.${className} h1 code`)
    const rule = css.slice(idx, css.indexOf('}', idx) + 1)
    const color = /(?:^|[;{]\s*)color:\s*([^;]+);/.exec(rule)?.[1]?.trim()
    expect(color).toBeTruthy()
    expect(color).not.toBe('transparent')
  })
})
