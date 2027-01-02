import { beforeEach, describe, expect, test } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useWorkspaceFocusStore } from './workspaceFocus'

describe('workspaceFocus 项目上下文模式（复审 C1）', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('默认跟随看板：看板选谁就带谁，没选就不带', () => {
    const s = useWorkspaceFocusStore()
    expect(s.getMode('s1')).toBe('follow')
    expect(s.effectiveFor('s1')).toBeUndefined()

    s.set({ path: 'C:\\repo-b', name: 'repo-b' })
    expect(s.effectiveFor('s1')).toEqual({ path: 'C:\\repo-b', name: 'repo-b' })
  })

  test('不指定：会话里关掉后不再带任何项目', () => {
    const s = useWorkspaceFocusStore()
    s.set({ path: 'C:\\repo-b', name: 'repo-b' })
    s.setMode('s1', 'none')
    expect(s.getMode('s1')).toBe('none')
    expect(s.effectiveFor('s1')).toBeUndefined()
    expect(s.forRequest).toEqual({ path: 'C:\\repo-b', name: 'repo-b' })
  })

  test('固定：看板切到别的项目也不跟着变', () => {
    const s = useWorkspaceFocusStore()
    s.set({ path: 'C:\\repo-a', name: 'repo-a' })
    s.setMode('s1', 'pinned', { path: 'C:\\repo-a', name: 'repo-a' })
    s.set({ path: 'C:\\repo-b', name: 'repo-b' })
    expect(s.effectiveFor('s1')).toEqual({ path: 'C:\\repo-a', name: 'repo-a' })
  })

  test('模式按会话隔离：s1 关掉不影响 s2', () => {
    const s = useWorkspaceFocusStore()
    s.set({ path: 'C:\\repo-b', name: 'repo-b' })
    s.setMode('s1', 'none')
    expect(s.effectiveFor('s1')).toBeUndefined()
    expect(s.effectiveFor('s2')).toEqual({ path: 'C:\\repo-b', name: 'repo-b' })
  })

  test('pinned 时清空选择会退回跟随看板', () => {
    const s = useWorkspaceFocusStore()
    s.set({ path: 'C:\\repo-a', name: 'repo-a' })
    s.setMode('s1', 'pinned', { path: 'C:\\repo-a', name: 'repo-a' })
    s.clear()
    expect(s.effectiveFor('s1')).toEqual({ path: 'C:\\repo-a', name: 'repo-a' })
    s.set({ path: 'C:\\repo-c', name: 'repo-c' })
    expect(s.effectiveFor('s1')).toEqual({ path: 'C:\\repo-a', name: 'repo-a' })
  })

  test('pinned 不传项目时不会写进固定项，回退到跟随看板', () => {
    const s = useWorkspaceFocusStore()
    s.set({ path: 'C:\\repo-a', name: 'repo-a' })
    s.setMode('s1', 'pinned', null)
    s.set({ path: 'C:\\repo-b', name: 'repo-b' })
    expect(s.getMode('s1')).toBe('pinned')
    expect(s.effectiveFor('s1')).toEqual({ path: 'C:\\repo-b', name: 'repo-b' })
  })
})
