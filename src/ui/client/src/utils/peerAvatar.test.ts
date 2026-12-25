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
// 跨机器对话里，对端头像是 peers.json 那套「图片 / emoji」两路值，但对话组件只吃图片 URL。
// peerAvatarImageUrl 负责把这套值折成能直接塞进 <img src> / CSS background 的 URL。
import { describe, expect, test } from 'vitest'
import { PEER_AVATARS, emojiAvatarDataUrl, peerAvatarImageUrl } from './peerAvatar'

const SVG_PREFIX = 'data:image/svg+xml;charset=utf-8,'

function decodeSvg(url: string): string {
  expect(url.startsWith(SVG_PREFIX)).toBe(true)
  return decodeURIComponent(url.slice(SVG_PREFIX.length))
}

describe('peerAvatarImageUrl', () => {
  test('图片类值（data URL / http / 内置头像）原样透传', () => {
    const data = 'data:image/png;base64,iVBORw0KGgo='
    expect(peerAvatarImageUrl(data)).toBe(data)
    expect(peerAvatarImageUrl('https://example.com/a.png')).toBe('https://example.com/a.png')
    const builtin = PEER_AVATARS[0]
    if (builtin) expect(peerAvatarImageUrl(`builtin:${builtin.name}`)).toBe(builtin.url)
  })

  test('emoji → 圆形 SVG data URL（emoji 本身被保留，URL 里没有裸引号）', () => {
    const url = peerAvatarImageUrl('🐭')
    const svg = decodeSvg(url)
    expect(svg).toContain('🐭')
    expect(svg).toContain('rx="32"')
    // 裸引号/尖括号会把 url("…") 截断 —— 必须整体编码
    expect(url).not.toMatch(/["'<>]/)
  })

  test('空值 / 认不出的内置头像 → 通用 🌐 兜底（绝不回落到本机头像）', () => {
    for (const value of ['', null, undefined, 'builtin:no-such-avatar.webp']) {
      const svg = decodeSvg(peerAvatarImageUrl(value as any))
      expect(svg).toContain('🌐')
    }
  })

  test('emojiAvatarDataUrl 对 XML 特殊字符做转义', () => {
    const svg = decodeSvg(emojiAvatarDataUrl('<&'))
    expect(svg).toContain('&lt;&amp;')
    expect(svg).not.toContain('<&')
  })
})
