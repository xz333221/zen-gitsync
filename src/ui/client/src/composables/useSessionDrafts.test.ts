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
import { describe, expect, test } from 'vitest'
import { nextTick, ref } from 'vue'
import type { SelectedFile } from 'zen-ai-chat-ui'
import { NEW_SESSION_DRAFT_KEY, useSessionDrafts } from './useSessionDrafts'

/** 一个假的输入框：只有 getDraft / setDraft 两个口子，草稿存在内部变量里 */
function fakeInput(initial = '') {
  let text = initial
  let files: SelectedFile[] = []
  const handle = {
    getDraft: () => ({ text, files: [...files] }),
    setDraft: (t: string, f: SelectedFile[] = []) => {
      text = String(t || '')
      files = [...f]
    }
  }
  return {
    handle,
    type: (t: string) => { text = t },
    peek: () => text
  }
}

describe('useSessionDrafts', () => {
  test('切会话不串草稿：A 的字不会跟着跑到 B，切回 A 还能接着打', () => {
    const input = fakeInput()
    const sessionId = ref<string | null>('A')
    const inputRef = ref<typeof input.handle | null>(input.handle)
    useSessionDrafts({ sessionId, inputRef })

    input.type('A 的草稿')
    sessionId.value = 'B'
    expect(input.peek()).toBe('')
    sessionId.value = 'A'
    expect(input.peek()).toBe('A 的草稿')
  })

  test('新建会话（null）单独占一个草稿位，与已有会话互不影响', () => {
    const input = fakeInput()
    const sessionId = ref<string | null>(null)
    const inputRef = ref<typeof input.handle | null>(input.handle)
    useSessionDrafts({ sessionId, inputRef })

    input.type('新建会话里打的字')
    sessionId.value = 'A'
    expect(input.peek()).toBe('')
    sessionId.value = null
    expect(input.peek()).toBe('新建会话里打的字')
    expect(NEW_SESSION_DRAFT_KEY).toBe('__new__')
  })

  test('发送后 clearCurrent：缓存里的旧草稿一并丢掉，不会再被填回来', () => {
    const input = fakeInput()
    const sessionId = ref<string | null>('A')
    const inputRef = ref<typeof input.handle | null>(input.handle)
    const drafts = useSessionDrafts({ sessionId, inputRef })

    input.type('要发出去的内容')
    sessionId.value = 'B'
    sessionId.value = 'A'
    expect(input.peek()).toBe('要发出去的内容')

    // 发送：输入框自己清空（这里模拟成 type('')），宿主调 clearCurrent
    input.type('')
    drafts.clearCurrent()

    sessionId.value = 'B'
    sessionId.value = 'A'
    expect(input.peek()).toBe('')
  })

  test('删会话 drop：它的草稿不再回来', () => {
    const input = fakeInput()
    const sessionId = ref<string | null>('A')
    const inputRef = ref<typeof input.handle | null>(input.handle)
    const drafts = useSessionDrafts({ sessionId, inputRef })

    input.type('A 的草稿')
    sessionId.value = 'B'
    drafts.drop('A')
    sessionId.value = 'A'
    expect(input.peek()).toBe('')
  })

  test('输入框重挂（加载会话期间 v-if 卸载）后把当前会话草稿填回去', async () => {
    const first = fakeInput()
    const sessionId = ref<string | null>('A')
    const inputRef = ref<{ getDraft?: any; setDraft?: any } | null>(first.handle)
    useSessionDrafts({ sessionId, inputRef })

    first.type('A 的草稿')
    // 切到 B：输入框被卸载（ref 置空），B 加载完挂上一个全新的空输入框
    sessionId.value = 'B'
    inputRef.value = null
    const second = fakeInput()
    inputRef.value = second.handle
    await nextTick()
    await nextTick()
    expect(second.peek()).toBe('')

    // 再切回 A：又是卸载 + 重挂
    sessionId.value = 'A'
    inputRef.value = null
    const third = fakeInput()
    inputRef.value = third.handle
    await nextTick()
    await nextTick()
    expect(third.peek()).toBe('A 的草稿')
  })
})
