import { ElMessage, ElMessageBox } from 'element-plus'
import { $t } from '@/lang/static'
import { computed, reactive, watch } from 'vue'
import type { Ref, ComputedRef } from 'vue'
import type { Task, Job, Attachment } from '@/types/workbench'
import type { TaskExecutorId } from '@/utils/taskExecutor'
import { userFacingPrompt } from '@/utils/jobUserPrompt'
import { jobMessageAttachmentRecords } from '@/utils/jobPromptAttachments'
import type { SelectedFile } from 'zen-ai-chat-ui'

/** 排队中的一条续聊（任务还在跑，等这一轮结束再发） */
export interface QueuedChat {
  id: string
  text: string
  /** 带着的附件。**队列里存 File 本体、等真正发出去那一刻才上传** ——
   *  排队时先传的话，用户把这条从队列里删掉就会在任务附件里留一份孤儿 */
  files: SelectedFile[]
}

/** job 的起始时刻（毫秒）。缺失/非法按 0 —— 刚起跑那条还没有 startedAt。
 *  endedAt 兜底是为 2026-11-25 之前落盘的老记录（spawn 失败那条两个时间都没有）。 */
function jobStartMs(j: Job): number {
  const ms = Date.parse(j.startedAt || j.endedAt || '')
  return Number.isNaN(ms) ? 0 : ms
}

/**
 * 工作台的执行动作。
 *
 * 每个任务都是一次会话：执行 = 把任务标题/描述（+ 附件 + 提示词覆盖）交给本地 CLI 跑一轮。
 * 因此这里只有一条执行路径，`runTask` 是唯一入口（首次执行、重跑、卡片上的「执行」都走它）。
 *
 * 另外管一条**排队续聊**：任务在跑的时候用户也能继续发，发出去的先排队，
 * 等这一轮 job 进入终态再自动接上（见文件末尾的 watch）。
 */
export function useWorkbenchExecution(
  jobs: Ref<Job[]>,
  tasks: Ref<Task[]>,
  selectedTask: ComputedRef<Task | null>,
  options: {
    clearJobsByTask: (taskId: string) => Promise<number>
    persistTask: (showSuccess: boolean) => Promise<boolean>
    uploadAttachment: (target: any, file: File) => Promise<Attachment | undefined>
    /** 本次执行用哪个本地 CLI（claude | opencode | codex）。工作台执行按钮旁的临时选择 */
    getExecutor: () => TaskExecutorId
  }
) {
  // 所有执行请求统一带上 executor；不传时后端回落到配置里的全局默认。
  function executorBody(): Record<string, string> {
    return { executor: options.getExecutor() }
  }

  /** 编辑器里改了没落盘时，执行前先存一次 —— 否则跑的还是旧内容 */
  async function persistIfDirty(t: Task): Promise<boolean> {
    if (!selectedTask.value || selectedTask.value.id !== t.id) return true
    const onDisk = tasks.value.find(x => x.id === t.id)
    const dirty = !onDisk
      || onDisk.title !== selectedTask.value.title
      || onDisk.desc !== selectedTask.value.desc
    if (!dirty) return true
    return await options.persistTask(false)
  }

  async function runTask(t: Task) {
    if (!(await persistIfDirty(t))) return
    // 重跑 = 新的一轮：先清掉这个任务旧的执行记录，否则对话区会把上一轮和这一轮混在一起
    await options.clearJobsByTask(t.id)
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(executorBody())
    })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res.success) {
      ElMessage.success(res.message || $t('@WORKBENCH:已加入执行队列'))
    } else {
      ElMessage.error(res.error || $t('@WORKBENCH:执行失败'))
    }
  }

  /**
   * 这个任务**时间上最新**的一轮。
   *
   * ⚠️ 不能写成 `jobs.value.filter(...).slice(-1)[0]` —— 那只在"新 job 追加到数组尾部"
   * 的前提下成立。运行期确实如此（job:update 走 `jobs.value.push`，见 useWorkbenchData），
   * 但**重启后**整表从 `GET /jobs` 灌入，而服务端快照是按时间**降序**的
   * （jobStore.js 的 `sortKey(b).localeCompare(sortKey(a))`），末尾就翻成了最老那条。
   * 2026-11-08 实测事故：重启后点续聊，续到了首轮那条 cancelled 记录上，拿它的
   * session id 去 resume → `No conversation found`（那一轮还是移动项目之前跑的）。
   *
   * 所以按 startedAt 取最大，与数组顺序解耦。时间缺失（刚起跑的 pending）按 0 算，
   * 只在没有别的候选时才会被选中。
   *
   * **优先挑"续得上"的那一轮**（2026-11-25）：spawn 直接失败的那条也会带 startedAt
   * 了（服务端 stampJobFailure），它必然是时间最新、却**没有 claudeSessionId** ——
   * 拿它当 parent 续接，服务端只会回 400「会话标识未捕获」。全都续不上时才退回按
   * 时间取最新，好让"没有可续接的会话"这类提示仍然出得来。
   */
  function newestJobOf(taskId: string): Job | null {
    let newest: Job | null = null
    let resumable: Job | null = null
    for (const j of jobs.value) {
      if (j.taskId !== taskId) continue
      if (!newest || jobStartMs(j) >= jobStartMs(newest)) newest = j
      if (!j.claudeSessionId) continue
      if (!resumable || jobStartMs(j) >= jobStartMs(resumable)) resumable = j
    }
    return resumable ?? newest
  }

  /**
   * 续接一轮对话。返回是否真的发出去了（排队那边靠它决定要不要出队）
   *
   * `parent` 不给时用这个任务最新的一轮 —— 正常续聊就是这个口径。
   * 重试（retryRound）要显式指定：它删掉失败那轮之后，上一轮可能不是数组末尾那条。
   *
   * `roundAtts` = **本轮**携带的附件记录（deliverChat 传本轮刚上传的那几条，
   * retryRound 传失败那轮自己的）。历史附件已在该轮 resume 的会话上下文里，
   * 不再整包重发 —— 整包重发会让 prompt 尾块（气泡附件条的数据源）每一轮
   * 都挂着任务的全部历史图片（2026-11-25 用户反馈改的）。
   */
  async function continueChat(t: Task, message: string, parent?: Job, roundAtts?: Attachment[]): Promise<boolean> {
    const latest = parent ?? newestJobOf(t.id)
    if (!latest) {
      ElMessage.error($t('@WORKBENCH:没有可续接的会话'))
      return false
    }
    const res = await fetch(`/api/workbench/jobs/${latest.id}/continue`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        userMessage: message,
        attachments: Array.isArray(roundAtts) ? roundAtts : []
      })
    }).then(r => r.json()).catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res.success) {
      ElMessage.success(res.message || $t('@WORKBENCH:已加入续接队列'))
      return true
    }
    ElMessage.error(res.error || $t('@WORKBENCH:续接失败'))
    return false
  }

  /**
   * 重试失败的那一轮（任务对话流错误气泡上的「重试」）。
   *
   * 与 `runTask` 的「整条任务重跑」不是一回事：那一轮失败不该让前面已经跑完的轮次
   * 一起消失（`runTask` 第一件事就是 clearJobsByTask）。这里的做法是
   * **把失败这轮的记录删掉，再用同一句用户消息从上一轮续接一次** —— 服务端按
   * mergedJobs 里的最大轮次号 +1 重新发号，所以删完接着续，编号还是原来那个 `__rN`。
   *
   * 用户那句话从 `job.prompt` 里取（`userFacingPrompt` 剥掉环境块/记忆块/附件清单/
   * 「续接 #N」），与气泡上显示的是同一份文本 —— 别另存字段，老 job 没有它。
   */
  async function retryRound(t: Task, failed: Job, prev: Job): Promise<boolean> {
    // 先判再删：反过来会白删掉这条失败记录，用户连失败原因都看不到
    if (!prev.claudeSessionId) {
      ElMessage.error($t('@WORKBENCH:上一轮没有会话标识,无法重试这一轮,请重新发送'))
      return false
    }
    const message = userFacingPrompt(failed.prompt)
    if (!message) {
      ElMessage.error($t('@WORKBENCH:这一轮没有可重发的消息'))
      return false
    }
    const res = await fetch(`/api/workbench/jobs/${encodeURIComponent(failed.id)}`, { method: 'DELETE' })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (!res?.success) {
      ElMessage.error(res?.error || $t('@WORKBENCH:重试失败,请稍后再试'))
      return false
    }
    jobs.value = jobs.value.filter(j => j.id !== failed.id)
    // 重发失败那轮时把它**当时**带的附件原样带上（从它的 prompt 尾块还原），
    // 不带任务现在的全量 —— 否则重试气泡会比原来多挂别的轮次的图
    const roundAtts = jobMessageAttachmentRecords(failed.prompt, t.attachments)
    return await continueChat(t, message, prev, roundAtts)
  }

  // ── 排队续聊 ──────────────────────────────────────────────────────────
  // 任务在跑的时候用户也要能继续打字：先排队，等这一轮 job 进入终态再自动接上。
  // 队列按 taskId 分开存（同一个页面里可能来回切任务）。
  const chatQueue = reactive<Record<string, QueuedChat[]>>({})
  // 非响应式，只用来防「同一条队列同时有两笔在途的续接请求」——
  // 终态事件可能连着来（job:update 一次、后面的 job:output-delta 收尾再一次），
  // 没有这道闩锁会把队列里两条一起发出去。
  const flushInFlight = new Set<string>()
  let queueSeq = 0

  /** 这个任务此刻有没有 job 在跑（pending 也算：排队中同样是"在跑"） */
  function isTaskRunning(taskId: string): boolean {
    return jobs.value.some(
      j => j.taskId === taskId && (j.status === 'running' || j.status === 'pending')
    )
  }

  function queuedChatsOf(taskId: string): QueuedChat[] {
    return chatQueue[taskId] ?? []
  }

  function enqueueChat(t: Task, text: string, files: SelectedFile[] = []) {
    const list = chatQueue[t.id] ?? (chatQueue[t.id] = [])
    list.push({ id: `q-${Date.now()}-${++queueSeq}`, text, files })
  }

  function removeQueuedChat(taskId: string, queuedId: string) {
    const list = chatQueue[taskId]
    if (!list) return
    const i = list.findIndex(x => x.id === queuedId)
    if (i < 0) return
    list.splice(i, 1)
    if (!list.length) delete chatQueue[taskId]
  }

  /**
   * 取出并移除一条排队续聊（条带上的「编辑」）。
   * 与 removeQueuedChat 的区别只有返回值：编辑要把正文 / 附件原样填回输入框。
   */
  function takeQueuedChat(taskId: string, queuedId: string): QueuedChat | null {
    const list = chatQueue[taskId]
    if (!list) return null
    const i = list.findIndex(x => x.id === queuedId)
    if (i < 0) return null
    const [item] = list.splice(i, 1)
    if (!list.length) delete chatQueue[taskId]
    return item
  }

  /** 附件上传 + 续接，串成一步；排队出队和直接发送都走它。
   *  只把**本轮上传成功**的附件交给 /continue —— 气泡上"本轮携带的图片"
   *  就是这几条（历史附件已在该轮 resume 的会话上下文里，不再整包重发）。 */
  async function deliverChat(t: Task, item: { text: string; files: SelectedFile[] }): Promise<boolean> {
    const roundAtts: Attachment[] = []
    for (const sf of item.files) {
      const rec = await options.uploadAttachment({ kind: 'task', task: t }, sf.file)
      if (rec) roundAtts.push(rec)
    }
    return await continueChat(t, item.text, undefined, roundAtts)
  }

  /**
   * 把队首发出去。只在「队列有货 + 这个任务当前没在跑」时动手 ——
   * 「立即发送」按钮和终态自动接棒都调它，所以两条路径共用同一份判定。
   */
  async function flushNextQueued(taskId: string) {
    if (flushInFlight.has(taskId)) return
    const list = chatQueue[taskId]
    if (!list || list.length === 0) return
    if (isTaskRunning(taskId)) return
    const t = tasks.value.find(x => x.id === taskId)
    if (!t) {
      // 任务已被删掉：队列留着也没意义，直接丢掉，避免点了没反应
      delete chatQueue[taskId]
      return
    }
    const next = list[0]
    flushInFlight.add(taskId)
    try {
      // 失败了就把这条留在队里（continueChat 已经弹过错误提示），
      // 用户可以点「立即发送」重试，或者「移除」
      if (await deliverChat(t, next)) removeQueuedChat(taskId, next.id)
    } finally {
      flushInFlight.delete(taskId)
    }
  }

  /**
   * 有 job 在跑的任务集合。刻意只读 `j.status`（不碰 thinking/output），
   * 所以流式的每个 token 都不会把这个 computed 打成热路径。
   */
  const runningTaskIds = computed(() => {
    const ids = new Set<string>()
    for (const j of jobs.value) {
      if (j.status === 'running' || j.status === 'pending') ids.add(j.taskId)
    }
    return ids
  })

  // 任务从「在跑」变成「不跑了」→ 队列自动接棒
  watch(runningTaskIds, (now, prev) => {
    if (!prev) return
    for (const taskId of prev) {
      if (now.has(taskId)) continue
      if (!chatQueue[taskId]?.length) continue
      // 「重新执行 / 清空执行」会把 job 全删掉，那时也会走到这儿 —— 不该补发，
      // 交给新跑起来的那一轮的终态去触发（否则刚清完就冒出一条旧续聊）
      if (!jobs.value.some(j => j.taskId === taskId)) continue
      void flushNextQueued(taskId)
    }
  })

  async function onContinueSendFromChat(t: Task, payload: { text: string; files: SelectedFile[] }) {
    const msg = payload.text.trim()
    if (!msg) return
    // 正在跑 → 排队，等这一轮结束自动接上；空闲 → 照旧直接发
    if (isTaskRunning(t.id)) {
      enqueueChat(t, msg, payload.files)
      return
    }
    await deliverChat(t, { text: msg, files: payload.files })
  }

  /**
   * 执行日志里点「重新执行」：找回这条 job 所属的任务再跑一轮。
   * job.subId 形如 `{taskId}__simple[__rN]`，但更稳的是直接用 taskId —— 任务被删过就报错。
   */
  async function onReExecuteJob(j: Job) {
    const t = tasks.value.find(x => x.id === j.taskId)
      || tasks.value.find(x => x.id === String(j.subId || '').replace(/__simple(?:__r\d+)?$/, ''))
    if (!t) {
      ElMessage.error($t('@WORKBENCH:找不到对应任务,无法重新执行'))
      return
    }
    await runTask(t)
  }

  async function cancelJob(j: Job) {
    try {
      await ElMessageBox.confirm(
        $t('@WORKBENCH:确认停止执行？已输出的内容会保留。'),
        $t('@WORKBENCH:停止执行'),
        {
          confirmButtonText: $t('@WORKBENCH:停止'),
          cancelButtonText: $t('@WORKBENCH:取消'),
          type: 'warning'
        }
      )
    } catch {
      return
    }
    const res = await fetch(`/api/workbench/jobs/${j.id}/cancel`, { method: 'POST' })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res.success) {
      ElMessage.success($t('@WORKBENCH:已发送停止信号'))
    } else {
      ElMessage.error(res.error || $t('@WORKBENCH:停止失败'))
    }
  }

  async function clearExecutionForSelectedTask() {
    if (!selectedTask.value) return
    const t = selectedTask.value
    const localJobs = jobs.value.filter(j => j.taskId === t.id)
    const runCount = localJobs.filter(j => j.status === 'running' || j.status === 'pending').length
    const confirmMsg = localJobs.length === 0
      ? $t('@WORKBENCH:当前任务还没有执行内容,确认仍要清空?')
      : $t('@WORKBENCH:将清空 {m} 条执行记录,任务描述/附件保留。', { m: localJobs.length })
    try {
      await ElMessageBox.confirm(
        confirmMsg,
        $t('@WORKBENCH:清空执行内容'),
        {
          confirmButtonText: $t('@WORKBENCH:清空'),
          cancelButtonText: $t('@WORKBENCH:取消'),
          type: 'warning'
        }
      )
    } catch {
      return
    }
    if (runCount > 0) {
      ElMessage.warning($t('@WORKBENCH:任务正在执行,请先停止'))
      return
    }
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/clear-execution`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' }
    })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res?.success) {
      jobs.value = jobs.value.filter(j => j.taskId !== t.id)
      ElMessage.success(res.message || $t('@WORKBENCH:已清空执行内容'))
    } else {
      ElMessage.error(res?.error || $t('@WORKBENCH:清空失败'))
    }
  }

  // ── worktree 隔离收尾 + checkpoint 回滚 ─────────────────────────────
  //
  // 合并是**人的决定**:agent 在 worktree 里改的东西该不该进主干,不该默认为"该"。
  // 所以先 checkOnly 拿预检结果(重叠/冲突清单),把事实摆进确认框,用户点头才真合并。
  async function mergeWorktreeForTask(t: Task): Promise<void> {
    const checkRes = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/worktree/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ checkOnly: true })
    }).then(r => r.json()).catch(err => ({ success: false, error: err?.message || String(err) }))
    if (!checkRes?.success) {
      ElMessage.error(checkRes?.error || $t('@WORKBENCH:预检失败'))
      return
    }
    const c = checkRes.check as {
      ok: boolean; reason?: string; overlap: string[]; conflictFiles: string[]
      mergeFiles: string[]; dirtyFiles: string[]
    }
    if (!c.ok) {
      ElMessage.error(c.reason || $t('@WORKBENCH:预检不通过,已取消合并'))
      return
    }
    const dirtyNote = c.dirtyFiles.length > 0
      ? '\n' + $t('@WORKBENCH:你的工作区有 {n} 处未提交改动,与本次合并无交集,不会受影响。', { n: c.dirtyFiles.length })
      : ''
    try {
      await ElMessageBox.confirm(
        $t('@WORKBENCH:将把 worktree 里 {n} 个文件的改动合并回主干。', { n: c.mergeFiles.length }) + dirtyNote,
        $t('@WORKBENCH:合并回主干'),
        { confirmButtonText: $t('@WORKBENCH:合并'), cancelButtonText: $t('@WORKBENCH:取消'), type: 'warning' }
      )
    } catch {
      return
    }
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/worktree/merge`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }).then(r => r.json()).catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res?.success) {
      ElMessage.success(res.message || $t('@WORKBENCH:已合并'))
    } else {
      ElMessage.error(res?.error || $t('@WORKBENCH:合并失败'))
    }
  }

  async function discardWorktreeForTask(t: Task): Promise<void> {
    try {
      await ElMessageBox.confirm(
        $t('@WORKBENCH:将删除该任务的 worktree,里面未合并的改动会一并消失。'),
        $t('@WORKBENCH:丢弃 worktree'),
        {
          confirmButtonText: $t('@WORKBENCH:丢弃'),
          cancelButtonText: $t('@WORKBENCH:取消'),
          type: 'warning',
          confirmButtonClass: 'el-button--danger'
        }
      )
    } catch {
      return
    }
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}/worktree`, { method: 'DELETE' })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res?.success) {
      ElMessage.success(res.message || $t('@WORKBENCH:已丢弃'))
    } else {
      ElMessage.error(res?.error || $t('@WORKBENCH:丢弃失败'))
    }
  }

  /**
   * 把任务**最新一轮**的改动回滚到它起跑前的快照。
   * 快照之后改了什么先摆进确认框——归因做不到精确,「agent 改的」和
   * 「用户在快照之后手改的」都会被还原,所以必须人看过清单再动手。
   */
  async function rollbackLatestRound(t: Task): Promise<void> {
    const latest = newestJobOf(t.id)
    if (!latest?.checkpoint) {
      ElMessage.error($t('@WORKBENCH:这一轮没有检查点'))
      return
    }
    if (latest.status === 'running' || latest.status === 'pending') {
      ElMessage.warning($t('@WORKBENCH:任务正在执行,请先停止再回滚'))
      return
    }
    const info = await fetch(`/api/workbench/jobs/${encodeURIComponent(latest.id)}/checkpoint`)
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (!info?.success || !info.available) {
      ElMessage.error(info?.reason || info?.error || $t('@WORKBENCH:检查点已失效'))
      return
    }
    const changes = (info.changes as Array<{ path: string; status: string }>) || []
    const counts = {
      m: changes.filter(c => c.status === 'M').length,
      a: changes.filter(c => c.status === 'A').length,
      d: changes.filter(c => c.status === 'D').length
    }
    const summary = $t('@WORKBENCH:将还原 {m} 个被修改的文件、删除 {a} 个新增文件、恢复 {d} 个被删文件。', counts)
    const listNote = changes.length > 0 && changes.length <= 20
      ? '\n' + changes.map(c => `${c.status}  ${c.path}`).join('\n')
      : ''
    try {
      await ElMessageBox.confirm(
        summary + listNote + (listNote ? '' : $t('@WORKBENCH:（改动清单过长,已省略明细）')),
        $t('@WORKBENCH:回滚到本轮开始前'),
        {
          confirmButtonText: $t('@WORKBENCH:回滚'),
          cancelButtonText: $t('@WORKBENCH:取消'),
          type: 'warning',
          customClass: 'wb-rollback-confirm'
        }
      )
    } catch {
      return
    }
    const res = await fetch(`/api/workbench/jobs/${encodeURIComponent(latest.id)}/rollback`, { method: 'POST' })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res?.success) {
      ElMessage.success(res.message || $t('@WORKBENCH:已回滚'))
    } else {
      ElMessage.error(res?.error || $t('@WORKBENCH:回滚失败'))
    }
  }

  return {
    runTask, continueChat, onContinueSendFromChat,
    onReExecuteJob, retryRound, cancelJob,
    clearExecutionForSelectedTask,
    // 排队续聊
    isTaskRunning, queuedChatsOf, removeQueuedChat, takeQueuedChat, flushNextQueued,
    // worktree 隔离收尾 + checkpoint 回滚
    mergeWorktreeForTask, discardWorktreeForTask, rollbackLatestRound
  }
}
