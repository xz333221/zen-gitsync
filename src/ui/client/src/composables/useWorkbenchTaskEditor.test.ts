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
// 工作台编辑器保存 / 草稿生命周期回归（W2 / W3）：
//   · 保存响应只确认它提交的版本，旧响应不能把更新的草稿回退，且会继续保存新内容
//   · 失败提示保留到用户重试或撤销更改
//   · 已有任务清空后离开走保存、不发 DELETE；只有新建且从未填写的空白草稿才自动丢弃
//   · 显式删除（菜单/按钮）仍可删除任意任务

import { describe, expect, test, vi } from 'vitest'
import { computed, nextTick, ref } from 'vue'
import type { Task } from '@/types/workbench'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
  ElMessageBox: { confirm: vi.fn(async () => 'confirm') }
}))

import { useWorkbenchTaskEditor } from './useWorkbenchTaskEditor'
import { ElMessage } from 'element-plus'

function makeTask(patch: Partial<Task> = {}): Task {
  return {
    id: 't1',
    title: '任务',
    desc: '描述',
    simpleOverride: '',
    projectPath: 'C:\\proj',
    status: 'todo',
    ...patch
  } as Task
}

function setup(initial: Task[]) {
  const tasks = ref<Task[]>(initial)
  const selectedTask = computed<Task | null>(() => tasks.value[0] ?? null)
  const editor = useWorkbenchTaskEditor({ tasks, selectedTask, autoSaveDelay: 60_000 })
  return { tasks, selectedTask, editor }
}

function okJson(body: any) {
  return { json: async () => body }
}

describe('W2 保存版本 / 不覆盖新草稿', () => {
  test('先发保存 A、暂缓响应 → 改成 A2 → 旧响应不覆盖 A2，并继续保存 A2', async () => {
    vi.mocked(ElMessage.error).mockClear()
    const { tasks, editor } = setup([makeTask({ title: 'T', desc: 'original' })])
    editor.captureSnapshot()

    const pending: Array<{ body: any; resolve: (v: any) => void }> = []
    vi.stubGlobal('fetch', vi.fn((_url: any, init?: any) => {
      const body = JSON.parse(init.body)
      return new Promise(resolve => {
        pending.push({ body, resolve })
      })
    }))

    tasks.value[0].desc = 'A'
    await nextTick()
    const flush = editor.flushMetaSave()

    await vi.waitFor(() => expect(pending).toHaveLength(1))
    expect(pending[0].body.desc).toBe('A')

    // 第一笔响应还没回来时继续编辑成 A2
    tasks.value[0].desc = 'A2'
    await nextTick()

    // A 的旧响应回来：绝不能把界面 / 任务对象回退成 A
    pending[0].resolve(okJson({ success: true, task: { ...makeTask(), title: 'T', desc: 'A' } }))
    await vi.waitFor(() => expect(pending).toHaveLength(2))
    expect(tasks.value[0].desc).toBe('A2')
    expect(pending[1].body.desc).toBe('A2')

    // A2 保存成功后内容与落盘一致
    pending[1].resolve(okJson({ success: true, task: { ...makeTask(), title: 'T', desc: 'A2' } }))
    expect(await flush).toBe(true)
    expect(tasks.value[0].desc).toBe('A2')
    expect(editor.metaDirty.value).toBe(false)
    expect(editor.metaSaveState.value).toBe('saved')
    editor.clearMetaSaveTimers()
  })

  test('保存失败保留失败状态与编辑内容，重试成功才清掉；撤销更改恢复基线', async () => {
    vi.mocked(ElMessage.error).mockClear()
    const { tasks, editor } = setup([makeTask({ title: 'T', desc: 'original' })])
    editor.captureSnapshot()

    let shouldFail = true
    vi.stubGlobal('fetch', vi.fn(async (_url: any, init?: any) => {
      const body = JSON.parse(init.body)
      if (shouldFail) return okJson({ success: false, error: 'network down' })
      return okJson({ success: true, task: body })
    }))

    tasks.value[0].desc = 'FAILED'
    await nextTick()
    expect(await editor.flushMetaSave()).toBe(false)
    expect(editor.metaSaveState.value).toBe('error')
    expect(editor.metaDirty.value).toBe(true)
    expect(tasks.value[0].desc).toBe('FAILED')
    expect(ElMessage.error).toHaveBeenCalled()

    // 失败提示不会自己消失（等一会儿也还在），直到用户重试
    await new Promise(resolve => setTimeout(resolve, 30))
    expect(editor.metaSaveState.value).toBe('error')

    shouldFail = false
    expect(await editor.retryMetaSave()).toBe(true)
    expect(editor.metaSaveState.value).toBe('saved')
    expect(editor.metaDirty.value).toBe(false)
    expect(tasks.value[0].desc).toBe('FAILED')

    // 再失败一次 → 撤销更改清掉错误并恢复已保存内容
    shouldFail = true
    tasks.value[0].desc = 'BROKEN'
    await nextTick()
    expect(await editor.flushMetaSave()).toBe(false)
    expect(editor.metaSaveState.value).toBe('error')
    editor.revertMetaChanges()
    expect(tasks.value[0].desc).toBe('FAILED')
    expect(editor.metaSaveState.value).toBe('idle')
    expect(editor.metaDirty.value).toBe(false)
    editor.clearMetaSaveTimers()
  })
})

describe('W3 自动丢弃只认新建空白草稿', () => {
  test('已有任务清空标题/描述后离开（closeEditor）→ 保存，不发 DELETE', async () => {
    const { tasks, editor } = setup([makeTask({ id: 't1', title: '原标题', desc: '原描述' })])
    editor.captureSnapshot()
    const calls: Array<{ url: string; method: string; body?: any }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      const method = String(init?.method || 'GET').toUpperCase()
      const body = init?.body ? JSON.parse(init.body) : undefined
      calls.push({ url: String(url), method, body })
      if (method === 'POST') return okJson({ success: true, task: body })
      return okJson({ success: true })
    }))

    tasks.value[0].title = ''
    tasks.value[0].desc = ''
    await nextTick()
    const res = await editor.prepareLeaveSelected()

    expect(res.discarded).toBe(false)
    expect(calls.map(c => `${c.method} ${c.url}`)).toEqual(['POST /api/workbench/tasks'])
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    expect(calls[0].body.title).toBe('')
    expect(calls[0].body.desc).toBe('')
    expect(tasks.value.some(t => t.id === 't1')).toBe(true)
    editor.clearMetaSaveTimers()
  })

  test('新建空白草稿离开 → 自动丢弃（带 draftOnly 条件删除）', async () => {
    const { tasks, editor } = setup([makeTask({ id: 'd1', title: '', desc: '', draft: true })])
    editor.captureSnapshot()
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      calls.push({ url: String(url), method: String(init?.method || 'GET').toUpperCase() })
      return okJson({ success: true })
    }))

    const res = await editor.prepareLeaveSelected()

    expect(res.discarded).toBe(true)
    expect(calls).toEqual([{ url: '/api/workbench/tasks/d1?draftOnly=1', method: 'DELETE' }])
    expect(tasks.value).toHaveLength(0)
  })

  test('首次加载清理只删 draft 标记的空白草稿，已有空白任务保留', async () => {
    const { tasks, editor } = setup([
      makeTask({ id: 'existing-blank', title: '', desc: '' }),
      makeTask({ id: 'fresh-blank', title: '', desc: '', draft: true })
    ])
    const deleted: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      if (String(init?.method || '').toUpperCase() === 'DELETE') deleted.push(String(url))
      return okJson({ success: true })
    }))

    await editor.pruneBlankTasks()

    expect(deleted).toEqual(['/api/workbench/tasks/fresh-blank?draftOnly=1'])
    expect(tasks.value.map(t => t.id)).toEqual(['existing-blank'])
  })

  test('新建草稿一旦填写过（草稿标记被清掉），再清空也不自动删', async () => {
    const { tasks, editor } = setup([makeTask({ id: 'd2', title: '', desc: '', draft: true })])
    editor.captureSnapshot()
    tasks.value[0].title = '写了一半'
    await nextTick()
    expect(tasks.value[0].draft).toBeUndefined()
    tasks.value[0].title = ''
    await nextTick()
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      calls.push({ url: String(url), method: String(init?.method || 'GET').toUpperCase() })
      if (String(init?.method || '').toUpperCase() === 'POST') {
        return okJson({ success: true, task: JSON.parse(init.body) })
      }
      return okJson({ success: true })
    }))

    const res = await editor.prepareLeaveSelected()
    expect(res.discarded).toBe(false)
    expect(calls.some(c => c.method === 'DELETE')).toBe(false)
    expect(tasks.value.some(t => t.id === 'd2')).toBe(true)
    editor.clearMetaSaveTimers()
  })

  test('显式删除（菜单/按钮）对已有任务仍可删，走普通 DELETE', async () => {
    const { tasks, editor } = setup([makeTask({ id: 'e1', title: '', desc: '' })])
    const calls: Array<{ url: string; method: string }> = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      calls.push({ url: String(url), method: String(init?.method || 'GET').toUpperCase() })
      return okJson({ success: true })
    }))

    expect(await editor.deleteTaskExplicit(tasks.value[0])).toBe(true)
    expect(calls).toEqual([{ url: '/api/workbench/tasks/e1', method: 'DELETE' }])
  })
})
