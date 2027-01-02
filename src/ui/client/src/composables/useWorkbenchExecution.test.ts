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
// 任务执行中「排队续聊」的回归测试（2026-10-07）。
//
// 需求：任务在跑的时候输入框照样能用，发出去的内容先排队，等这一轮 job 进终态自动接上，
// 附件也要跟着走。这条链路的坑几乎全在**时序**上，不是肉眼看一眼就能确认的：
//   1. 在跑的时候发 → 必须只入队，不能直接 POST（否则等于插队/并发两轮）
//   2. job 从 running 变终态 → 才把队首发出去；**连着来的终态事件不能把两条一起发**
//   3. 附件**等真正发出去那一刻才上传**（排队时就传的话，用户把这条删了会留孤儿附件）
//   4. 「重新执行 / 清空执行」会把 job 全删掉，那时也会走到终态分支 —— 不该补发
//
// 刻意直接驱动 composable（不挂组件）：这里要守的是队列时序，不是渲染。

import { beforeEach, describe, expect, test, vi } from 'vitest'
import { computed, nextTick, ref, watchEffect } from 'vue'
import type { Job, Task } from '@/types/workbench'
import type { TaskExecutorId } from '@/utils/taskExecutor'
import type { SelectedFile } from 'zen-ai-chat-ui'

vi.mock('element-plus', () => ({
  ElMessage: { success: vi.fn(), error: vi.fn(), warning: vi.fn() },
  ElMessageBox: { confirm: vi.fn(async () => 'confirm') }
}))

import { useWorkbenchExecution } from './useWorkbenchExecution'
import { useWorkbenchTaskEditor } from './useWorkbenchTaskEditor'
import { ElMessage, ElMessageBox } from 'element-plus'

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

function makeJob(patch: Partial<Job> = {}): Job {
  return {
    id: 'j1',
    taskId: 't1',
    subId: 't1__simple',
    title: '任务',
    status: 'running',
    prompt: '看下目录',
    output: '',
    pid: null,
    startedAt: '2026-10-07T08:00:00.000Z',
    endedAt: null,
    exitCode: null,
    error: null,
    ...patch
  }
}

function makeFile(name = 'a.png'): SelectedFile {
  return { id: `f-${name}`, file: new File(['x'], name, { type: 'image/png' }) }
}

/** 让 watch → async flush 这条链跑完（终态事件之后要用） */
async function settle() {
  await nextTick()
  await new Promise(r => setTimeout(r, 0))
  await nextTick()
}

let continueBodies: any[] = []
/** 打开后 /continue 会挂住不返回，用来把「一笔在途请求」这个瞬间钉住 */
let holdContinue = false
let releaseContinue: (() => void) | null = null
/** 本轮跑过的请求（方法 + URL），用来验「删失败那轮 → 再从上一轮续」这个顺序 */
let httpCalls: { url: string; method: string }[] = []
/** DELETE /jobs/:id 的返回，默认成功 */
let deleteJobResult: any = { success: true, removed: 1 }
/** /continue 的返回，默认成功 */
let continueResult: any = { success: true, message: '已加入续接队列' }
/** /run 的返回，默认成功 */
let runResult: any = { success: true, message: '已开始执行任务' }

beforeEach(() => {
  continueBodies = []
  holdContinue = false
  releaseContinue = null
  httpCalls = []
  deleteJobResult = { success: true, removed: 1 }
  continueResult = { success: true, message: '已加入续接队列' }
  runResult = { success: true, message: '已开始执行任务' }
  vi.mocked(ElMessage.error).mockClear()
  vi.mocked(ElMessage.success).mockClear()
  vi.mocked(ElMessage.warning).mockClear()
  vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
    const u = String(url)
    httpCalls.push({ url: u, method: String(init?.method || 'GET').toUpperCase() })
    if (u.includes('/continue')) {
      continueBodies.push(JSON.parse(init.body))
      if (holdContinue) await new Promise<void>(res => { releaseContinue = res })
      return { json: async () => continueResult }
    }
    if (u.includes('/run')) {
      return { json: async () => runResult }
    }
    if (String(init?.method || '').toUpperCase() === 'DELETE' && u.includes('/api/workbench/jobs/')) {
      return { json: async () => deleteJobResult }
    }
    return { json: async () => ({ success: true }) }
  }))
})

function setup(initialJobs: Job[], extra: Record<string, any> = {}) {
  const jobs = ref<Job[]>(initialJobs)
  const tasks = ref<Task[]>([makeTask()])
  const selectedTask = computed<Task | null>(() => tasks.value[0] ?? null)
  // 上传成功返回写进任务的附件记录（deliverChat 靠返回值收集「本轮带的附件」）
  const uploadAttachment = vi.fn(async (_target: any, file: File) => ({
    id: `att-${file.name}`,
    originalName: file.name,
    mimeType: file.type || 'application/octet-stream',
    size: file.size,
    ext: 'png',
    absolutePath: `C:\\att\\${file.name}`
  }))
  const clearJobsByTask = vi.fn(async () => {
    httpCalls.push({ url: 'clearJobsByTask', method: 'CALL' })
    return 0
  })
  const ensureTaskSaved = vi.fn(async () => true)
  const api = useWorkbenchExecution(jobs, tasks, selectedTask, {
    clearJobsByTask,
    ensureTaskSaved,
    uploadAttachment,
    getExecutor: () => 'claude' as TaskExecutorId,
    ...extra
  })
  return { jobs, tasks, uploadAttachment, clearJobsByTask, ensureTaskSaved, api }
}

describe('排队续聊', () => {
  test('执行中发送 → 只入队，不直接发请求', async () => {
    const { api } = setup([makeJob({ status: 'running' })])

    await api.onContinueSendFromChat(makeTask(), { text: '顺便把 README 也更新了', files: [] })
    await settle()

    expect(continueBodies).toHaveLength(0)
    expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['顺便把 README 也更新了'])
  })

  test('job 进终态 → 队首自动发出去，队列清空', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '第一条', files: [] })

    // 这一条断言是反证时补上的：不写它，把「在跑就排队」那段撤掉之后
    // 本用例照样绿（直接发也能凑出「请求里有第一条 + 队列为空」）
    expect(continueBodies).toHaveLength(0)

    jobs.value[0] = makeJob({ status: 'done' })
    await settle()

    expect(continueBodies.map(b => b.userMessage)).toEqual(['第一条'])
    expect(api.queuedChatsOf('t1')).toHaveLength(0)
  })

  test('队里两条：只发队首，第二条等下一轮终态（不能一次全发出去）', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '第一条', files: [] })
    await api.onContinueSendFromChat(makeTask(), { text: '第二条', files: [] })
    expect(api.queuedChatsOf('t1')).toHaveLength(2)

    jobs.value[0] = makeJob({ status: 'done' })
    await settle()
    expect(continueBodies.map(b => b.userMessage)).toEqual(['第一条'])
    expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['第二条'])

    // 新一轮跑完 → 第二条才出去
    jobs.value.push(makeJob({ id: 'j2', subId: 't1__simple__r1', status: 'running' }))
    await settle()
    jobs.value[1] = makeJob({ id: 'j2', subId: 't1__simple__r1', status: 'done' })
    await settle()
    expect(continueBodies.map(b => b.userMessage)).toEqual(['第一条', '第二条'])
    expect(api.queuedChatsOf('t1')).toHaveLength(0)
  })

  test('附件等真正发出去那一刻才上传（排队时不动它）', async () => {
    const { jobs, uploadAttachment, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '带张图', files: [makeFile('shot.png')] })

    expect(uploadAttachment).not.toHaveBeenCalled()
    expect(api.queuedChatsOf('t1')[0].files.map(f => f.file.name)).toEqual(['shot.png'])

    jobs.value[0] = makeJob({ status: 'done' })
    await settle()

    expect(uploadAttachment).toHaveBeenCalledTimes(1)
    expect(continueBodies[0].userMessage).toBe('带张图')
  })

  test('续聊只带本轮上传的附件，不整包重发任务历史附件（2026-11-25）', async () => {
    // 任务上挂着历史附件：这轮没传新图的话，请求里就不该再出现它
    const { jobs, tasks, api } = setup([makeJob({ status: 'running' })])
    tasks.value[0] = makeTask({
      attachments: [{ id: 'att-old', originalName: 'old.png', mimeType: 'image/png', size: 1, ext: 'png', absolutePath: 'C:\\att\\old.png' }]
    })

    // 这轮没带文件 → attachments 是空数组（历史附件躺在 resume 的会话上下文里）
    await api.onContinueSendFromChat(makeTask(), { text: '没带图', files: [] })
    jobs.value[0] = makeJob({ status: 'done' })
    await settle()
    expect(continueBodies[0].attachments).toEqual([])

    // 这轮带了一张 → 只带这一张，old.png 不回灌（此时任务空闲，直接发）
    await api.onContinueSendFromChat(makeTask(), { text: '带一张', files: [makeFile('new.png')] })
    await settle()
    expect(continueBodies[1].attachments.map((a: any) => a.originalName)).toEqual(['new.png'])
  })

  test('重试把失败那轮自己的附件原样带上，不带任务现在的全量', async () => {
    const roundAtt = { id: 'att-r1', originalName: 'r1.png', mimeType: 'image/png', size: 1, ext: 'png', absolutePath: 'C:\\att\\r1.png' }
    const otherAtt = { id: 'att-other', originalName: 'other.png', mimeType: 'image/png', size: 1, ext: 'png', absolutePath: 'C:\\att\\other.png' }
    // 失败那轮的 prompt 尾块只挂着它自己带的那张图
    const failedPrompt = '改一下这个\n\n---\n本任务包含 1 个附件（请按文件路径读取，不要让用户重新提供）：\n\n## 任务附件\n  1. [image/png] C:\\att\\r1.png\n---'
    const prevJob = makeJob({ id: 'j1', status: 'done', claudeSessionId: 'sess-1' })
    const failedJob = makeJob({ id: 'j2', subId: 't1__simple__r1', status: 'error', prompt: failedPrompt })
    const { tasks, api } = setup([prevJob, failedJob])
    // 任务现在的附件库里除了 r1 还多了一张别的轮次传的图
    tasks.value[0] = makeTask({ attachments: [roundAtt, otherAtt] })

    expect(await api.retryRound(makeTask({ attachments: [roundAtt, otherAtt] }), failedJob, prevJob)).toBe(true)

    expect(continueBodies).toHaveLength(1)
    expect(continueBodies[0].attachments.map((a: any) => a.id)).toEqual(['att-r1'])
  })

  test('「清空执行」把 job 全删掉时不补发、也不弹「没有可续接的会话」', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '排队中', files: [] })

    jobs.value = []
    await settle()

    expect(continueBodies).toHaveLength(0)
    // 这条才是守卫真正买到的东西：没有它，flush 会一路走到 continueChat，
    // 那边发现没有 job 就弹一个错误提示 —— 用户会莫名其妙挨一下，
    // 而队列其实还好好地留着（等下一轮跑完照发）
    expect(ElMessage.error).not.toHaveBeenCalled()
    expect(api.queuedChatsOf('t1')).toHaveLength(1)
  })

  test('空闲时发送 → 直接发，不进队列', async () => {
    const { api } = setup([makeJob({ status: 'done' })])

    await api.onContinueSendFromChat(makeTask(), { text: '直接发', files: [] })
    await settle()

    expect(continueBodies.map(b => b.userMessage)).toEqual(['直接发'])
    expect(api.queuedChatsOf('t1')).toHaveLength(0)
  })

  test('连点「立即发送」/ 终态与手动重试撞车时也只发一条（在途闩锁）', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: 'A', files: [] })
    await api.onContinueSendFromChat(makeTask(), { text: 'B', files: [] })

    // 把第一笔请求挂住，制造「还在途」这个瞬间
    holdContinue = true
    jobs.value[0] = makeJob({ status: 'done' })
    await settle()
    expect(continueBodies.map(b => b.userMessage)).toEqual(['A'])

    // 这一笔还没回来时又来了两次触发（「立即发送」连点两下；
    // watch 那一路是按「在跑→不跑」的转变触发的，第二次终态事件不会重复进这里，
    // 所以真正需要闩锁的是这个手动的入口）
    void api.flushNextQueued('t1')
    void api.flushNextQueued('t1')
    await settle()
    // 没有闩锁的话这里会变成 ['A','A','A'] —— 队首被发好几遍
    expect(continueBodies.map(b => b.userMessage)).toEqual(['A'])

    holdContinue = false
    releaseContinue?.()
    await settle()
    expect(continueBodies.map(b => b.userMessage)).toEqual(['A'])
    expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['B'])
  })

  test('最后一条移除后，模板读到的 length 要真的被推到 0（依赖链不能断）', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: 'A', files: [] })

    // 模板那边就是 `v-if="selectedTaskQueue.length"`，这里照同一读法建依赖：
    // 只断言 queuedChatsOf() 的返回值是**假绿** —— 2026-10-07 真机探针上就是
    // 「最后一条发完/移除后排队条还挂着」，而直接读数组的断言照样通过。
    const queueLen = computed(() => api.queuedChatsOf('t1').length)
    const seen: number[] = []
    watchEffect(() => { seen.push(queueLen.value) })
    expect(queueLen.value).toBe(1)

    jobs.value[0] = makeJob({ status: 'done' })
    await settle()

    expect(queueLen.value).toBe(0)
    expect(seen).toContain(0)
  })

  test('移出队列', async () => {
    const { api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '不要了', files: [] })
    const id = api.queuedChatsOf('t1')[0].id

    api.removeQueuedChat('t1', id)
    await settle()

    expect(api.queuedChatsOf('t1')).toHaveLength(0)
  })

  // 编辑排队续聊：取出时要把正文与附件一起还给宿主（填回输入框），不只是删除
  test('takeQueuedChat 取出排队项并返回附件', async () => {
    const { api } = setup([makeJob({ status: 'running' })])
    const file: SelectedFile = { id: 'f1', file: new File(['x'], 'note.txt', { type: 'text/plain' }) }
    await api.onContinueSendFromChat(makeTask(), { text: '要编辑', files: [file] })
    await api.onContinueSendFromChat(makeTask(), { text: '留下的', files: [] })

    const item = api.takeQueuedChat('t1', api.queuedChatsOf('t1')[0].id)
    expect(item?.text).toBe('要编辑')
    expect(item?.files[0].file.name).toBe('note.txt')
    expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['留下的'])

    expect(api.takeQueuedChat('t1', 'missing')).toBeNull()
  })

  test('发送失败时留在队里，不静默丢掉', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '会失败', files: [] })

    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      const u = String(url)
      if (u.includes('/continue')) return { json: async () => ({ success: false, error: 'boom' }) }
      return { json: async () => ({ success: true }) }
    }))

    jobs.value[0] = makeJob({ status: 'done' })
    await settle()

    expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['会失败'])
  })
})

// 对话流错误气泡上的「重试」：只重发失败那一轮，不是把整条任务重跑一遍。
// 整条重跑（runTask）会先 clearJobsByTask —— 用户点「重试」把前面跑完的几轮对话
// 一起清掉，是这次要修掉的那个 bug。
describe('重试失败的那一轮', () => {
  const prevJob = makeJob({
    id: 'j1', status: 'done', claudeSessionId: 'sess-1'
  })
  const failedJob = makeJob({
    id: 'j2',
    subId: 't1__simple__r1',
    status: 'error',
    error: '500 the model provider is temporarily unavailable',
    // 真实 prompt 的形状：[环境块] --- 用户那句话 + 「续接 #1」
    prompt: '[运行环境 · zen-gitsync]\n某个项目\n\n---\n\n开始今天的签到\n\n续接 #1'
  })

  test('续接轮失败 → 先续接成功，再删掉这轮记录', async () => {
    const { jobs, api } = setup([prevJob, failedJob])

    expect(await api.retryRound(makeTask(), failedJob, prevJob)).toBe(true)

    // 顺序有讲究：先把新请求交给服务端，接受后才清理旧失败记录
    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j1/continue',
      'DELETE /api/workbench/jobs/j2'
    ])
    // 重发的是用户那句话本身（环境块 / 续接标记都已经剥掉），不是整段 prompt
    expect(continueBodies).toHaveLength(1)
    expect(continueBodies[0].userMessage).toBe('开始今天的签到')
    // 上一轮还在，失败那轮在续接成功后被清理
    expect(jobs.value.map(j => j.id)).toEqual(['j1'])
  })

  test('上一轮没有会话标识 → 先判再发：记录不删、续接不发', async () => {
    const noSession = makeJob({ id: 'j1', status: 'done', claudeSessionId: null })
    const { jobs, api } = setup([noSession, failedJob])

    expect(await api.retryRound(makeTask(), failedJob, noSession)).toBe(false)

    expect(httpCalls).toHaveLength(0)
    expect(jobs.value.map(j => j.id)).toEqual(['j1', 'j2'])
    expect(ElMessage.error).toHaveBeenCalled()
  })

  test('删除接口成功但续接失败 → 原失败记录仍保留在界面（不发 DELETE）', async () => {
    deleteJobResult = { success: true, removed: 1 }
    continueResult = { success: false, error: 'continue boom' }
    const { jobs, api } = setup([prevJob, failedJob])

    expect(await api.retryRound(makeTask(), failedJob, prevJob)).toBe(false)

    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j1/continue'
    ])
    expect(jobs.value.map(j => j.id)).toEqual(['j1', 'j2'])
    expect(ElMessage.error).toHaveBeenCalled()
  })

  test('续接成功但清理旧记录失败 → 新轮已入队，旧失败记录不假装删掉', async () => {
    continueResult = { success: true, message: '已加入续接队列' }
    deleteJobResult = { success: false, error: 'job 不存在' }
    const { jobs, api } = setup([prevJob, failedJob])

    expect(await api.retryRound(makeTask(), failedJob, prevJob)).toBe(true)

    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j1/continue',
      'DELETE /api/workbench/jobs/j2'
    ])
    expect(jobs.value.map(j => j.id)).toEqual(['j1', 'j2'])
    expect(ElMessage.warning).toHaveBeenCalled()
  })
})

// W1：执行前必须把编辑器当前内容保存成功；保存失败绝不发 run。
describe('执行前保存（W1）', () => {
  test('脏编辑 → 先保存成功（提交的是当前内容）再发 run', async () => {
    const tasks = ref<Task[]>([makeTask({ title: '旧标题', desc: 'original' })])
    const selectedTask = computed<Task | null>(() => tasks.value[0] ?? null)
    const editor = useWorkbenchTaskEditor({ tasks, selectedTask })
    const jobs = ref<Job[]>([])

    tasks.value[0].desc = 'EDITED'
    const bodies: any[] = []
    const calls: string[] = []
    vi.stubGlobal('fetch', vi.fn(async (url: any, init?: any) => {
      const u = String(url)
      if (u === '/api/workbench/tasks') {
        calls.push('save')
        bodies.push(JSON.parse(init.body))
        return { json: async () => ({ success: true, task: JSON.parse(init.body) }) }
      }
      if (u.endsWith('/run')) {
        calls.push('run')
        return { json: async () => ({ success: true }) }
      }
      calls.push('other')
      return { json: async () => ({ success: true }) }
    }))
    const clearJobsByTask = vi.fn(async () => 0)
    const api = useWorkbenchExecution(jobs, tasks, selectedTask, {
      clearJobsByTask,
      ensureTaskSaved: editor.ensureTaskSaved,
      uploadAttachment: vi.fn(async () => undefined),
      getExecutor: () => 'claude' as TaskExecutorId
    })

    const ok = await api.runTask(tasks.value[0])
    expect(ok).toBe(true)
    expect(calls).toEqual(['save', 'run'])
    expect(bodies[0].desc).toBe('EDITED')
    expect(clearJobsByTask).toHaveBeenCalledTimes(1)
    editor.clearMetaSaveTimers()
  })

  test('保存失败 → 不发起 run，保留编辑内容与历史记录', async () => {
    const tasks = ref<Task[]>([makeTask({ title: '旧标题', desc: 'original' })])
    const selectedTask = computed<Task | null>(() => tasks.value[0] ?? null)
    const editor = useWorkbenchTaskEditor({ tasks, selectedTask })
    const history = makeJob({ id: 'old-job', status: 'done' })
    const jobs = ref<Job[]>([history])
    let runCalls = 0
    vi.stubGlobal('fetch', vi.fn(async (url: any) => {
      if (String(url) === '/api/workbench/tasks') {
        return { json: async () => ({ success: false, error: 'disk full' }) }
      }
      if (String(url).endsWith('/run')) runCalls++
      return { json: async () => ({ success: true }) }
    }))
    const clearJobsByTask = vi.fn(async () => 0)
    const api = useWorkbenchExecution(jobs, tasks, selectedTask, {
      clearJobsByTask,
      ensureTaskSaved: editor.ensureTaskSaved,
      uploadAttachment: vi.fn(async () => undefined),
      getExecutor: () => 'claude' as TaskExecutorId
    })

    tasks.value[0].desc = 'EDITED'
    const ok = await api.runTask(tasks.value[0])
    expect(ok).toBe(false)
    expect(runCalls).toBe(0)
    expect(clearJobsByTask).not.toHaveBeenCalled()
    expect(tasks.value[0].desc).toBe('EDITED')
    expect(jobs.value.map(j => j.id)).toEqual(['old-job'])
    expect(ElMessage.error).toHaveBeenCalled()
    editor.clearMetaSaveTimers()
  })
})

// W7：整任务重跑也必须先让服务端接受 run，再清理旧记录
describe('整任务重跑的先接受后清理（W7）', () => {
  test('run 失败 → 不清理旧记录；run 成功 → 接受后才清旧记录', async () => {
    const { jobs, api, clearJobsByTask } = setup([makeJob({ id: 'old', status: 'done' })])
    runResult = { success: false, error: '该任务已有正在执行的 job' }
    expect(await api.runTask(makeTask())).toBe(false)
    expect(clearJobsByTask).not.toHaveBeenCalled()
    expect(jobs.value.map(j => j.id)).toEqual(['old'])

    runResult = { success: true, message: '已开始执行任务' }
    httpCalls = []
    expect(await api.runTask(makeTask())).toBe(true)
    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/tasks/t1/run',
      'CALL clearJobsByTask'
    ])
    expect(clearJobsByTask).toHaveBeenCalledTimes(1)
  })
})

// 「续聊的上一轮」不能靠数组下标取（2026-11-08 实测事故）。
//
// 运行期新 job 是 push 到尾部，末尾 = 最新，`slice(-1)` 侥幸成立；但**重启后**整表
// 从 GET /jobs 灌入，服务端快照按 endedAt/startedAt **降序**输出（jobStore.js），
// 末尾翻成最老那条。那次就是续到了首轮已取消的记录上，拿它的 session id 去 resume，
// codebuddy 回 `No conversation found` —— 而同一任务更晚、更成功的那一轮就在表头。
describe('续聊取最新一轮（不依赖数组顺序）', () => {
  test('重启后 job 表按时间降序（最新在前）→ 仍然续到最新那一轮', async () => {
    const cancelled = makeJob({
      id: 'j-old',
      status: 'cancelled',
      startedAt: '2026-11-07T14:03:18.685Z',
      claudeSessionId: 'sess-old'
    })
    const done = makeJob({
      id: 'j-new',
      status: 'done',
      startedAt: '2026-11-07T14:04:27.082Z',
      claudeSessionId: 'sess-new'
    })
    // 降序：最新在前、最老在尾 —— 正是服务端快照 + 重启后的真实顺序
    const { api } = setup([done, cancelled])

    expect(await api.continueChat(makeTask(), '接着说')).toBe(true)

    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j-new/continue'
    ])
  })

  test('顺序被跨实例合并打乱时，也按时间取最大而不是取尾巴', async () => {
    const mid = makeJob({ id: 'j-mid', status: 'error', startedAt: '2026-11-07T14:10:00.000Z' })
    const newest = makeJob({ id: 'j-new', status: 'done', startedAt: '2026-11-07T14:20:00.000Z' })
    const oldest = makeJob({ id: 'j-old', status: 'cancelled', startedAt: '2026-11-07T14:00:00.000Z' })
    const { api } = setup([mid, newest, oldest])

    expect(await api.continueChat(makeTask(), '接着说')).toBe(true)

    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j-new/continue'
    ])
  })

  test('没有 startedAt 的记录按 0 算，不顶掉有时间的轮次', async () => {
    const done = makeJob({ id: 'j-done', status: 'done', startedAt: '2026-11-07T14:04:27.082Z' })
    const noTime = makeJob({ id: 'j-notime', status: 'running', startedAt: null as unknown as string })
    const { api } = setup([noTime, done])

    expect(await api.continueChat(makeTask(), '接着说')).toBe(true)

    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j-done/continue'
    ])
  })

  // 2026-11-25：spawn 失败那轮现在也有 startedAt 了（服务端 stampJobFailure），
  // 于是它会成为"时间上最新"的那条 —— 但它**没有 claudeSessionId**，拿它当 parent
  // 续接，服务端只会回 400「无法续接:会话标识未捕获」。所以挑 parent 时要先看能不能续。
  test('最新一轮是 spawn 失败（有时间戳、没有会话标识）→ 续到上一轮真正跑过的', async () => {
    const good = makeJob({
      id: 'j-good',
      status: 'done',
      startedAt: '2026-11-25T13:39:45.706Z',
      claudeSessionId: 'sess-good'
    })
    const spawnFailed = makeJob({
      id: 'mww70aaa-cccccc',
      status: 'error',
      startedAt: '2026-11-25T13:50:00.000Z',
      endedAt: '2026-11-25T13:50:00.000Z',
      error: 'spawn claude.exe ENOENT'
    })
    const { api } = setup([spawnFailed, good])

    expect(await api.continueChat(makeTask(), '接着说')).toBe(true)

    expect(httpCalls.map(c => `${c.method} ${c.url.replace(/^.*\/api/, '/api')}`)).toEqual([
      'POST /api/workbench/jobs/j-good/continue'
    ])
    expect(continueBodies[0]?.userMessage).toBe('接着说')
  })
})

describe('W4 停止 / 取消 / 失败后队列只暂停不自动发', () => {
  test('上一轮 done 正常完成：自动接棒且不置暂停', async () => {
    const { jobs, api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '第一条', files: [] })

    jobs.value[0] = makeJob({ status: 'done', endedAt: '2026-10-07T08:05:00.000Z' })
    await settle()

    expect(continueBodies.map(b => b.userMessage)).toEqual(['第一条'])
    expect(api.isQueuePaused('t1')).toBe(false)
  })

  test.each(['cancelled', 'error'] as const)(
    '上一轮 %s：不自动发，队列保留并标暂停；手动发新问题跑完也不带出；点「立即发送」才继续',
    async (status) => {
      const { jobs, api } = setup([makeJob({ status: 'running' })])
      await api.onContinueSendFromChat(makeTask(), { text: '排队一', files: [] })
      await api.onContinueSendFromChat(makeTask(), { text: '排队二', files: [] })

      jobs.value[0] = makeJob({ status, endedAt: '2026-10-07T08:05:00.000Z' })
      await settle()

      // 取消 / 失败：一条都不自动发，两条原样留在队列，进入暂停态
      expect(continueBodies).toHaveLength(0)
      expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['排队一', '排队二'])
      expect(api.isQueuePaused('t1')).toBe(true)

      // 用户没点继续，手动发一条新续聊：它直接发出去；跑完后不得带出暂停的旧队列
      await api.onContinueSendFromChat(makeTask(), { text: '新问题', files: [] })
      expect(continueBodies.map(b => b.userMessage)).toEqual(['新问题'])
      jobs.value.push(makeJob({
        id: 'j-manual', subId: 't1__simple__r2', status: 'running',
        startedAt: '2026-10-07T08:06:00.000Z'
      }))
      await settle()
      jobs.value[1] = makeJob({
        id: 'j-manual', subId: 't1__simple__r2', status: 'done',
        startedAt: '2026-10-07T08:06:00.000Z', endedAt: '2026-10-07T08:07:00.000Z'
      })
      await settle()

      expect(continueBodies.map(b => b.userMessage)).toEqual(['新问题'])
      expect(api.queuedChatsOf('t1').map(q => q.text)).toEqual(['排队一', '排队二'])
      expect(api.isQueuePaused('t1')).toBe(true)

      // 用户显式点「立即发送」→ 解除暂停发队首；它这轮跑完再自动接下一条
      await api.flushNextQueued('t1')
      await settle()
      expect(continueBodies.map(b => b.userMessage)).toEqual(['新问题', '排队一'])
      jobs.value.push(makeJob({
        id: 'j-resume', subId: 't1__simple__r3', status: 'running',
        startedAt: '2026-10-07T08:08:00.000Z'
      }))
      await settle()
      jobs.value[2] = makeJob({
        id: 'j-resume', subId: 't1__simple__r3', status: 'done',
        startedAt: '2026-10-07T08:08:00.000Z', endedAt: '2026-10-07T08:09:00.000Z'
      })
      await settle()
      expect(continueBodies.map(b => b.userMessage)).toEqual(['新问题', '排队一', '排队二'])
    }
  )

  test('点停止：确认框说明正在停哪一轮与排队去向；取消请求发出前队列已暂停', async () => {
    const confirmSpy = vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as any)
    const { jobs, api } = setup([makeJob({ id: 'j-run', title: '正在跑的那轮', status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '旧指令一', files: [] })
    await api.onContinueSendFromChat(makeTask(), { text: '旧指令二', files: [] })

    // 在 cancel 请求被发出的瞬间记录暂停标记：证明它在请求之前就生效
    const fetchMock = vi.mocked(fetch)
    const baseImpl = fetchMock.getMockImplementation()!
    let pausedWhenCancelCalled: boolean | null = null
    fetchMock.mockImplementationOnce(async (url: any, init?: any) => {
      if (String(url).includes('/cancel')) pausedWhenCancelCalled = api.isQueuePaused('t1')
      return baseImpl(url, init)
    })

    await api.cancelJob(jobs.value[0])
    await settle()

    // 全局 $t 桩是恒等函数（不插值），这里断言带上了 title/n 插值槽与排队暂停说明
    const confirmKey = String(confirmSpy.mock.calls[0]?.[0])
    expect(confirmKey).toContain('正在跑的这一轮（{title}）')
    expect(confirmKey).toContain('{n} 条消息会留在队列里暂停')
    expect(pausedWhenCancelCalled).toBe(true)
    expect(httpCalls.some(c => c.url.includes('/cancel'))).toBe(true)

    // 随后服务端回取消终态，队列不自动发
    jobs.value[0] = makeJob({ id: 'j-run', status: 'cancelled', endedAt: '2026-10-07T08:05:00.000Z' })
    await settle()
    expect(continueBodies).toHaveLength(0)
    expect(api.queuedChatsOf('t1')).toHaveLength(2)
  })

  test('取消请求失败（任务没被停成）→ 恢复原先未暂停状态；队列移除清空后暂停标记复位', async () => {
    const { api } = setup([makeJob({ status: 'running' })])
    await api.onContinueSendFromChat(makeTask(), { text: '排队一', files: [] })
    expect(api.isQueuePaused('t1')).toBe(false)

    vi.mocked(fetch).mockImplementationOnce(async () => ({
      json: async () => ({ success: false, error: 'busy' })
    }) as any)
    await api.cancelJob(makeJob({ status: 'running' }))
    expect(api.isQueuePaused('t1')).toBe(false)

    // 取消 / 失败后进入暂停 → 把队里最后一条移除 → 暂停复位
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as any)
    await api.cancelJob(makeJob({ status: 'running' }))
    expect(api.isQueuePaused('t1')).toBe(true)
    const qid = api.queuedChatsOf('t1')[0].id
    api.removeQueuedChat('t1', qid)
    expect(api.queuedChatsOf('t1')).toHaveLength(0)
    expect(api.isQueuePaused('t1')).toBe(false)
  })
})

describe('W6 续聊附件上传失败：不直接发出「文字 + 空附件」', () => {
  test('第一次上传失败 → 弹选择前不发 /continue；点「重试上传」成功后带附件发出', async () => {
    vi.mocked(ElMessageBox.confirm).mockClear()
    const { api, uploadAttachment } = setup([makeJob({ status: 'done' })])
    uploadAttachment.mockResolvedValueOnce(undefined as any)
    vi.mocked(ElMessageBox.confirm).mockResolvedValueOnce('confirm' as any)

    await api.onContinueSendFromChat(makeTask(), { text: '看图', files: [makeFile('shot.png')] })
    await settle()

    expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1)
    expect(uploadAttachment).toHaveBeenCalledTimes(2) // 第一次失败 + 重试一次
    expect(continueBodies).toHaveLength(1)
    expect(continueBodies[0].userMessage).toBe('看图')
    expect(continueBodies[0].attachments.map((a: any) => a.originalName)).toEqual(['shot.png'])
  })

  test('用户选「仅发送文字」→ 发文字与空附件；选 Esc/关闭 → 不发续聊并恢复原草稿', async () => {
    // A. 仅发送文字（confirm reject 'cancel'）
    const s1 = setup([makeJob({ status: 'done' })])
    s1.uploadAttachment.mockResolvedValueOnce(undefined as any)
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('cancel' as any)
    await s1.api.onContinueSendFromChat(makeTask(), { text: '看图', files: [makeFile('shot.png')] })
    await settle()
    expect(continueBodies).toHaveLength(1)
    expect(continueBodies[0].userMessage).toBe('看图')
    expect(continueBodies[0].attachments).toEqual([])

    // B. Esc / 关闭（confirm reject 'close'）→ 不发出，并恢复草稿
    const restoreContinueDraft = vi.fn()
    const s2 = setup([makeJob({ status: 'done' })], { restoreContinueDraft })
    s2.uploadAttachment.mockResolvedValueOnce(undefined as any)
    vi.mocked(ElMessageBox.confirm).mockRejectedValueOnce('close' as any)
    continueBodies = []
    await s2.api.onContinueSendFromChat(makeTask(), { text: '看图', files: [makeFile('shot.png')] })
    await settle()
    expect(continueBodies).toHaveLength(0)
    expect(restoreContinueDraft).toHaveBeenCalledTimes(1)
    expect(restoreContinueDraft.mock.calls[0][0]).toBe('看图')
    expect(restoreContinueDraft.mock.calls[0][1].map((f: SelectedFile) => f.file.name)).toEqual(['shot.png'])
  })
})
