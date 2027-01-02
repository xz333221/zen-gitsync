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

// 复审 W5 / W6 回归：
//   - W5 第一条派发在途期间输入第二条正文、加新附件 → 第一条成功后只清已发送的那份；
//   - W6 同时上传两个附件只完成第一个 → 上传中仍为真、进度 1/2，派发等全部完成再发出。
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

vi.mock('@stores/configStore', async () => {
  const { reactive } = await import('vue')
  const state = reactive({
    models: [] as any[],
    modelHubAvailable: false,
    ui: { dispatchExecutorPriority: ['claude'] as string[], lastTaskExecutor: 'claude' as string | null },
    resolvedTaskExecutor: 'claude',
    resolvedTheme: 'light' as 'light' | 'dark',
    setLastTaskExecutor: vi.fn(async () => {}),
  })
  return { useConfigStore: () => state }
})

vi.mock('@/stores/toolsStore', () => ({
  useToolsStore: () => ({
    claudeAvailable: true,
    opencodeAvailable: false,
    codexAvailable: false,
    codebuddyAvailable: false,
    piAvailable: false,
    codeartsAvailable: false,
    qoderAvailable: false,
    mcodeAvailable: false,
    dshAvailable: false,
    lastCheckedAt: Date.now(),
    fetchExecutorModels: vi.fn(async () => {}),
    executorModelText: () => '',
    executorModelDetail: () => '',
  }),
}))

import OrchestratorConsole from './OrchestratorConsole.vue'
import { mountWithSetup } from '@/test-utils/mount'

const flush = () => new Promise(r => setTimeout(r, 0))

interface Deferred { promise: Promise<void>; resolve: () => void }
function deferred(): Deferred {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}

let uploadSeq = 0
let uploadGates: Record<string, Deferred> = {}
let uploadedNames: string[] = []

beforeEach(() => {
  uploadSeq = 0
  uploadGates = {}
  uploadedNames = []
  vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: any) => {
    const rawName = String(init?.headers?.['X-Original-Name'] || 'file.png')
    const name = decodeURIComponent(rawName)
    uploadedNames.push(name)
    const gate = uploadGates[name]
    if (gate) await gate.promise
    const id = `att-${++uploadSeq}`
    return {
      json: async () => ({
        success: true,
        attachment: { id, originalName: name, mimeType: 'image/png', size: 4, ext: 'png' }
      })
    }
  }))
})

function mountConsole() {
  return mountWithSetup(OrchestratorConsole, {
    props: {
      running: [],
      selectedProject: null,
      dispatching: false,
      todayDone: 0,
    },
    global: {
      stubs: {
        AttachmentZone: { name: 'AttachmentZone', props: ['attachments', 'isUploading', 'uploadProgress'], template: '<div class="att-stub" />' },
        MarkdownPreview: true,
        TaskExecutorPicker: { template: '<span class="stub-tep" />' },
        'el-icon': { template: '<i><slot /></i>' },
        'el-dropdown': { template: '<div><slot /><slot name="dropdown" /></div>' },
        'el-dropdown-menu': { template: '<div><slot /></div>' },
        'el-dropdown-item': { template: '<div><slot /></div>' },
      },
    },
  })
}

async function dropFile(wrapper: any, file: File) {
  const dt = { files: [file] }
  await wrapper.find('.oc__compose').trigger('drop', { dataTransfer: dt })
}

async function attachmentZoneProps(wrapper: any) {
  const found = wrapper.findAllComponents({ name: 'AttachmentZone' })
  return found.length ? found[0].props() : null
}

describe('W5 派发成功只清本次已发送的内容', () => {
  it('在途期间续打第二条正文 + 新加附件：第一条成功后输入框剩新正文与新附件', async () => {
    const w = mountConsole()
    await nextTick()

    await dropFile(w, new File(['a'], 'first.png', { type: 'image/png' }))
    await flush()
    await flush()

    const ta = w.find('textarea.oc__input')
    await ta.setValue('first task')
    await ta.trigger('keydown', { key: 'Enter' })
    await flush()

    // 派发已发出（emit 给父组件），父组件模拟慢响应暂不返回
    expect(w.emitted('dispatch')).toHaveLength(1)
    const sentPayload = w.emitted('dispatch')![0][0] as any
    expect(sentPayload.text).toBe('first task')
    expect(sentPayload.attachments.map((a: any) => a.originalName)).toEqual(['first.png'])

    // 请求还没回来时，用户在输入框里接着写第二条、加第二张图
    await ta.setValue('first task\nnext task')
    await dropFile(w, new File(['b'], 'second.png', { type: 'image/png' }))
    await flush()
    await flush()

    // 第一条成功返回 → 调组件暴露的成功清理
    ;(w.vm as any).settleDispatchSuccess(sentPayload.text, sentPayload.attachments)
    await nextTick()

    expect((w.find('textarea.oc__input').element as HTMLTextAreaElement).value).toBe('next task')
    const props = await attachmentZoneProps(w)
    expect(props?.attachments.map((a: any) => a.originalName)).toEqual(['second.png'])
  })

  it('在途期间用户把正文整段换成新内容（不以原文开头）→ 原文不清空它，原样保留新输入', async () => {
    const w = mountConsole()
    const ta = w.find('textarea.oc__input')
    await ta.setValue('first task')
    await ta.trigger('keydown', { key: 'Enter' })
    const sent = w.emitted('dispatch')![0][0] as any

    // 报告 W5 复现：发送后输入框里输入 next task
    await ta.setValue('next task')
    ;(w.vm as any).settleDispatchSuccess(sent.text, sent.attachments)
    await nextTick()

    expect((w.find('textarea.oc__input').element as HTMLTextAreaElement).value).toBe('next task')
  })

  it('失败时（父组件不调成功清理）原文与原附件原样留在框里', async () => {
    const w = mountConsole()
    await dropFile(w, new File(['a'], 'keep.png', { type: 'image/png' }))
    await flush()
    await flush()
    const ta = w.find('textarea.oc__input')
    await ta.setValue('会失败的指令')
    await ta.trigger('keydown', { key: 'Enter' })
    // 模拟失败：什么都不调
    await flush()
    expect((ta.element as HTMLTextAreaElement).value).toBe('会失败的指令')
    const props = await attachmentZoneProps(w)
    expect(props?.attachments.map((a: any) => a.originalName)).toEqual(['keep.png'])
  })
})

describe('W6 上传进度计数与派发等待', () => {
  it('两个附件只完成第一个：上传中仍为真、进度 1/2；快捷键派发等全部完成后两张图一起带走', async () => {
    const gateB = deferred()
    uploadGates['b.png'] = gateB

    const w = mountConsole()
    await dropFile(w, new File(['aa'], 'a.png', { type: 'image/png' }))
    await dropFile(w, new File(['bb'], 'b.png', { type: 'image/png' }))
    // 等 a.png 完成（b.png 被 gate 挂住）
    for (let i = 0; i < 10 && uploadedNames.length < 2; i++) await flush()
    await flush()
    await nextTick()

    // 第一个完成后「上传中」绝不能变 false，且进度是 1/2
    const propsMid = await attachmentZoneProps(w)
    expect(uploadedNames).toEqual(['a.png', 'b.png'])
    expect(propsMid?.isUploading).toBe(true)
    expect(propsMid?.uploadProgress).toEqual({ done: 1, total: 2 })

    // 第二个还没传完时按 Enter 派发：不发出半截附件，等全部传完自动发
    const ta = w.find('textarea.oc__input')
    await ta.setValue('带两张图')
    await ta.trigger('keydown', { key: 'Enter' })
    await flush()
    expect(w.emitted('dispatch')).toBeUndefined()

    gateB.resolve()
    for (let i = 0; i < 6; i++) await flush()
    expect(w.emitted('dispatch')).toHaveLength(1)
    const sent = w.emitted('dispatch')![0][0] as any
    expect(sent.attachments.map((a: any) => a.originalName)).toEqual(['a.png', 'b.png'])
  })
})
