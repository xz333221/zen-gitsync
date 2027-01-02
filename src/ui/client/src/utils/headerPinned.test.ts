import { describe, it, expect } from 'vitest'
import {
  HEADER_INSTANCE_KEY,
  HEADER_APPEARANCE_KEY,
  canToggleHeaderItem,
  isHeaderItemPinned,
  shouldRenderFooterProjectContent,
  toggleHeaderItemPinned,
} from './headerPinned'

describe('headerPinned', () => {
  it('默认全部固定显示（未在隐藏名单里）', () => {
    expect(isHeaderItemPinned([], HEADER_INSTANCE_KEY)).toBe(true)
    expect(isHeaderItemPinned(undefined, 'claude')).toBe(true)
    expect(isHeaderItemPinned(['__instance'], HEADER_INSTANCE_KEY)).toBe(false)
  })

  it('toggle 返回新数组并切换成员状态，不改原数组', () => {
    const original = ['claude']
    const hidden = toggleHeaderItemPinned(original, HEADER_INSTANCE_KEY)
    expect(hidden).not.toBe(original)
    expect(hidden.sort()).toEqual(['__instance', 'claude'])
    expect(original).toEqual(['claude'])

    const shown = toggleHeaderItemPinned(hidden, HEADER_INSTANCE_KEY)
    expect(shown).toEqual(['claude'])
  })

  it('用户设置不可被隐藏', () => {
    expect(canToggleHeaderItem('__user-settings')).toBe(false)
    expect(isHeaderItemPinned(['__user-settings'], '__user-settings')).toBe(true)
    expect(toggleHeaderItemPinned([], '__user-settings')).toEqual([])
  })

  it('特殊键只放行 __instance / __appearance', () => {
    expect(canToggleHeaderItem('__instance')).toBe(true)
    expect(canToggleHeaderItem('__appearance')).toBe(true)
    expect(canToggleHeaderItem('__unknown')).toBe(false)
    expect(canToggleHeaderItem('vscode')).toBe(true)
  })

  it('底栏只在角色确认且非 hub 时渲染项目内容', () => {
    expect(shouldRenderFooterProjectContent('project', false)).toBe(false)
    expect(shouldRenderFooterProjectContent('project', true)).toBe(true)
    expect(shouldRenderFooterProjectContent('full', true)).toBe(true)
    expect(shouldRenderFooterProjectContent('hub', false)).toBe(false)
    expect(shouldRenderFooterProjectContent('hub', true)).toBe(false)
  })
})
