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

import { computed, reactive, watch } from 'vue'
import type { Ref, ComputedRef } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { $t } from '@/lang/static'
import type { Task } from '@/types/workbench'

export type MetaSaveState = 'idle' | 'saving' | 'saved' | 'error'

interface TaskMetaState {
  /** 最后一次确认已落盘的标题 / 描述（dirty 的基线） */
  savedTitle: string
  savedDesc: string
  /** 最后一次观察到的编辑器内容（用来给人手改动计版本） */
  observedTitle: string
  observedDesc: string
  /** 每次用户内容变化 +1；每次提交记住当时的版本 */
  editVersion: number
  /** 已确认落盘的最高版本 */
  savedVersion: number
  state: MetaSaveState
  savedAt: number
  error: string
  inFlight: Promise<boolean> | null
}

interface FlushOpts {
  /** 保存过程中出错时不弹全局 toast（执行前保存由执行入口统一提示） */
  silent?: boolean
  /** 保存成功后弹「已保存」 */
  showSuccess?: boolean
  /** 即使内容看起来没有变化也提交一次（worktree 开关这类整 task 字段） */
  force?: boolean
}

export function isTaskBlank(t: Task | null | undefined): boolean {
  if (!t) return false
  if ((t.title || '').trim() || (t.desc || '').trim()) return false
  if ((t.simpleOverride || '').trim()) return false
  if (Array.isArray(t.attachments) && t.attachments.length > 0) return false
  return true
}

/**
 * 只有「本轮新建、从未填写过」的空白草稿才允许自动丢弃。
 * 已有任务（没有 draft 标记）即使被清空也必须保留，删除只能走显式操作。
 */
export function isDiscardableDraft(t: Task | null | undefined): boolean {
  return !!t && t.draft === true && isTaskBlank(t)
}

export function useWorkbenchTaskEditor(opts: {
  tasks: Ref<Task[]>
  selectedTask: ComputedRef<Task | null>
  selectedTaskId?: Ref<string | null>
  autoSaveDelay?: number
}) {
  const { tasks, selectedTask } = opts
  const autoSaveDelay = opts.autoSaveDelay ?? 1500
  const states = reactive<Record<string, TaskMetaState>>({})
  const chains = new Map<string, Promise<boolean>>()
  let metaSaveTimer: ReturnType<typeof setTimeout> | null = null
  const savedResetTimers = new Map<string, ReturnType<typeof setTimeout>>()

  function ensureState(t: Task): TaskMetaState {
    if (!states[t.id]) {
      const title = t.title || ''
      const desc = t.desc || ''
      states[t.id] = {
        savedTitle: title,
        savedDesc: desc,
        observedTitle: title,
        observedDesc: desc,
        editVersion: 0,
        savedVersion: 0,
        state: 'idle',
        savedAt: 0,
        error: '',
        inFlight: null
      }
    }
    return states[t.id]
  }

  function isDirtyTask(t: Task, st: TaskMetaState): boolean {
    return (t.title || '') !== st.savedTitle || (t.desc || '') !== st.savedDesc
  }

  function noteEdit(t: Task, st: TaskMetaState): boolean {
    const title = t.title || ''
    const desc = t.desc || ''
    if (title === st.observedTitle && desc === st.observedDesc) return false
    st.observedTitle = title
    st.observedDesc = desc
    st.editVersion += 1
    return true
  }

  function clearMetaSaveTimers() {
    if (metaSaveTimer !== null) {
      clearTimeout(metaSaveTimer)
      metaSaveTimer = null
    }
  }

  function scheduleAutoSave() {
    clearMetaSaveTimers()
    metaSaveTimer = setTimeout(() => {
      metaSaveTimer = null
      void flushMetaSave()
    }, autoSaveDelay)
  }

  function scheduleSavedReset(taskId: string, savedAt: number) {
    const old = savedResetTimers.get(taskId)
    if (old) clearTimeout(old)
    const timer = setTimeout(() => {
      savedResetTimers.delete(taskId)
      const st = states[taskId]
      if (st && st.state === 'saved' && st.savedAt === savedAt && !st.inFlight) {
        st.state = 'idle'
      }
    }, 4000)
    savedResetTimers.set(taskId, timer)
  }

  const metaSaveState = computed<MetaSaveState>(() => {
    const t = selectedTask.value
    if (!t) return 'idle'
    return states[t.id]?.state ?? 'idle'
  })

  const metaSavedAt = computed(() => {
    const t = selectedTask.value
    return t ? (states[t.id]?.savedAt ?? 0) : 0
  })

  const metaError = computed(() => {
    const t = selectedTask.value
    return t ? (states[t.id]?.error ?? '') : ''
  })

  const metaDirty = computed(() => {
    const t = selectedTask.value
    if (!t) return false
    const st = states[t.id]
    if (!st) return false
    return isDirtyTask(t, st)
  })

  /**
   * 把当前 selectedTask 的 title/desc 记为已落盘基线。
   * 只在切换/加载完成等「服务器内容已知」的时刻调用；不会覆盖正在进行的保存。
   */
  function captureSnapshot() {
    const t = selectedTask.value
    if (!t) return
    const st = ensureState(t)
    if (st.inFlight) return
    const title = t.title || ''
    const desc = t.desc || ''
    st.savedTitle = title
    st.savedDesc = desc
    st.observedTitle = title
    st.observedDesc = desc
    st.savedVersion = st.editVersion
    st.state = 'idle'
    st.error = ''
  }

  function patchTaskFromServer(cur: Task, serverTask: any, reqTitle: string, reqDesc: string, newerDraft: boolean) {
    if (!serverTask || typeof serverTask !== 'object') return
    const { title: _st, desc: _sd, ...rest } = serverTask
    Object.assign(cur, rest)
    if (!newerDraft) {
      cur.title = typeof serverTask.title === 'string' ? serverTask.title : reqTitle
      cur.desc = typeof serverTask.desc === 'string' ? serverTask.desc : reqDesc
    } else {
      cur.title = cur.title || ''
      cur.desc = cur.desc || ''
    }
  }

  async function runFlushLoop(taskId: string, flushOpts: FlushOpts): Promise<boolean> {
    let force = flushOpts.force === true
    for (;;) {
      const t = tasks.value.find(x => x.id === taskId)
      if (!t) return false
      const st = ensureState(t)
      noteEdit(t, st)

      if (!isDirtyTask(t, st) && !force) return true

      const payload = { ...t, title: t.title || '', desc: t.desc || '' }
      const reqVersion = st.editVersion
      const reqTitle = payload.title
      const reqDesc = payload.desc
      force = false
      st.state = 'saving'
      st.error = ''

      const request = (async () => {
        let res: any
        try {
          res = await fetch('/api/workbench/tasks', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          }).then(r => r.json())
        } catch (err: any) {
          res = { success: false, error: err?.message || String(err) }
        }
        if (!res?.success) {
          st.state = 'error'
          st.error = res?.error || ''
          if (!flushOpts.silent) {
            ElMessage.error(res?.error || $t('@WORKBENCH:保存失败'))
          }
          return false
        }
        // 只确认这次提交的版本；更早的响应不得把更新的草稿/基线往后拨
        if (reqVersion < st.savedVersion) return true

        const serverTitle = typeof res.task?.title === 'string' ? res.task.title : reqTitle
        const serverDesc = typeof res.task?.desc === 'string' ? res.task.desc : reqDesc
        st.savedTitle = serverTitle
        st.savedDesc = serverDesc
        st.savedVersion = reqVersion
        st.savedAt = Date.now()
        st.error = ''

        const cur = tasks.value.find(x => x.id === taskId)
        if (cur) {
          const newerDraft = st.editVersion > reqVersion
            || (cur.title || '') !== reqTitle
            || (cur.desc || '') !== reqDesc
          patchTaskFromServer(cur, res.task, reqTitle, reqDesc, newerDraft)
          const after = tasks.value.find(x => x.id === taskId) || cur
          if (!isDirtyTask(after, st)) {
            st.observedTitle = after.title || ''
            st.observedDesc = after.desc || ''
          }
        }

        const latest = tasks.value.find(x => x.id === taskId)
        const latestState = latest ? ensureState(latest) : st
        if (latest && isDirtyTask(latest, latestState)) {
          latestState.state = 'saving'
        } else {
          latestState.state = 'saved'
          latestState.savedAt = Date.now()
          scheduleSavedReset(taskId, latestState.savedAt)
        }
        return true
      })()

      st.inFlight = request
      const ok = await request
      st.inFlight = null
      if (!ok) return false
    }
  }

  function flushTask(taskId: string, flushOpts: FlushOpts = {}): Promise<boolean> {
    const prev = chains.get(taskId) || Promise.resolve(true)
    const next = prev.catch(() => false).then(() => runFlushLoop(taskId, flushOpts))
    chains.set(taskId, next)
    next.finally(() => {
      if (chains.get(taskId) === next) chains.delete(taskId)
    }).catch(() => {})
    return next
  }

  async function flushMetaSave(flushOpts: FlushOpts = {}): Promise<boolean> {
    clearMetaSaveTimers()
    const t = selectedTask.value
    if (!t) return false
    const ok = await flushTask(t.id, flushOpts)
    if (ok && flushOpts.showSuccess) ElMessage.success($t('@WORKBENCH:已保存'))
    return ok
  }

  /** 执行前确认编辑器当前内容已落盘（不等防抖、串行等掉在途请求、再确认最新草稿） */
  async function ensureTaskSaved(t: Task): Promise<boolean> {
    return await flushTask(t.id, { silent: true })
  }

  async function retryMetaSave(): Promise<boolean> {
    return await flushMetaSave({ showSuccess: true })
  }

  function revertMetaChanges() {
    const t = selectedTask.value
    if (!t) return
    const st = ensureState(t)
    clearMetaSaveTimers()
    t.title = st.savedTitle
    t.desc = st.savedDesc
    st.observedTitle = st.savedTitle
    st.observedDesc = st.savedDesc
    st.editVersion = st.savedVersion
    st.state = 'idle'
    st.error = ''
  }

  async function discardBlankTask(t: Task): Promise<boolean> {
    // 只允许丢弃「新建且空白」的草稿；服务端按 draftOnly 再校验一遍
    try {
      const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}?draftOnly=1`, { method: 'DELETE' })
        .then(r => r.json())
        .catch(() => ({ success: true }))
      if (res && res.success === false) return false
    } catch {
      /* 丢弃失败不阻塞；下次加载兜底清理 */
    }
    const i = tasks.value.findIndex(x => x.id === t.id)
    if (i !== -1) tasks.value.splice(i, 1)
    return true
  }

  async function pruneBlankTasks(): Promise<void> {
    const currentId = selectedTask.value?.id
    const doomed = tasks.value.filter(t => t.id !== currentId && isDiscardableDraft(t))
    for (const t of doomed) await discardBlankTask(t)
  }

  /**
   * 离开/关闭当前任务前收尾（closeEditor / 切任务 / 新建前都走它）：
   * 空白草稿丢弃；其余任务若 dirty 则先落盘，已有任务清空也走保存而不是删除。
   */
  async function prepareLeaveSelected(): Promise<{ discarded: boolean }> {
    clearMetaSaveTimers()
    const t = selectedTask.value
    if (!t) return { discarded: false }
    if (isDiscardableDraft(t)) {
      const ok = await discardBlankTask(t)
      return { discarded: ok }
    }
    const st = ensureState(t)
    noteEdit(t, st)
    if (isDirtyTask(t, st)) {
      await flushTask(t.id, { silent: false })
    }
    return { discarded: false }
  }

  /** 显式删除（侧栏按钮 / 菜单）：弹确认，确认后发普通 DELETE，可删任意任务 */
  async function deleteTaskExplicit(t: Task): Promise<boolean> {
    try {
      await ElMessageBox.confirm(
        $t('@WORKBENCH:删除任务「{title}」？', { title: t.title || $t('@WORKBENCH:未命名任务') }),
        $t('@WORKBENCH:确认'),
        { type: 'warning' }
      )
    } catch {
      return false
    }
    const res = await fetch(`/api/workbench/tasks/${encodeURIComponent(t.id)}`, { method: 'DELETE' })
      .then(r => r.json())
      .catch(err => ({ success: false, error: err?.message || String(err) }))
    if (res && res.success === false) {
      ElMessage.error(res.error || $t('@WORKBENCH:删除失败'))
      return false
    }
    return true
  }

  // 选中任务变化：兜底把旧任务的未保存改动落盘；新任务初次见到时建立基线
  const watchedUserId = opts.selectedTaskId
  if (watchedUserId) {
    watch(watchedUserId, async (newId, oldId) => {
      if (oldId && oldId !== newId) {
        clearMetaSaveTimers()
        const oldTask = tasks.value.find(x => x.id === oldId)
        if (oldTask) {
          const st = ensureState(oldTask)
          noteEdit(oldTask, st)
          if (isDirtyTask(oldTask, st)) await flushTask(oldId, { silent: false })
        }
      }
      if (!newId) return
      const cur = tasks.value.find(x => x.id === newId)
      if (cur) ensureState(cur)
    })
  }

  // 初始化选中项基线（首次同步建立，后续改动才被算作编辑）
  watch(
    () => selectedTask.value?.id,
    (id) => {
      const t = selectedTask.value
      if (t && id) ensureState(t)
    },
    { immediate: true }
  )

  // 监听当前任务可编辑内容：计编辑版本、清草稿标记、安排防抖保存
  watch(
    () => {
      const t = selectedTask.value
      if (!t) return null
      return {
        id: t.id,
        title: t.title || '',
        desc: t.desc || '',
        nonBlank: !isTaskBlank(t)
      }
    },
    (cur, prev) => {
      if (!cur) return
      const t = selectedTask.value
      if (!t) return
      const st = ensureState(t)
      if (!prev || prev.id !== cur.id) return
      const changed = cur.title !== prev.title || cur.desc !== prev.desc
      if (changed) noteEdit(t, st)
      if (cur.nonBlank && t.draft === true) {
        delete t.draft
      }
      if (changed && isDirtyTask(t, st)) {
        if (st.state === 'saved' || st.state === 'idle') st.state = 'idle'
        scheduleAutoSave()
      }
    },
    { deep: false }
  )

  return {
    metaSaveState,
    metaSavedAt,
    metaError,
    metaDirty,
    captureSnapshot,
    flushMetaSave,
    ensureTaskSaved,
    retryMetaSave,
    revertMetaChanges,
    clearMetaSaveTimers,
    isTaskBlank,
    isDiscardableDraft,
    discardBlankTask,
    pruneBlankTasks,
    prepareLeaveSelected,
    deleteTaskExplicit
  }
}
