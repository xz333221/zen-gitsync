import { beforeEach, describe, expect, test } from 'vitest'
import { createPinia, setActivePinia } from 'pinia'
import { useWorkbenchStatusStore } from './workbenchStatus'

// 「任务回执卡 → 打开任务」的中转站（复审 C2）：
// AgentView 派发 window 事件 → App.vue 写 requestOpenTask → WorkbenchView 取走并打开。
// 这里的契约是 nonce 与「取走即清」，别让它退化成只写不清、同一条任务只能跳一次。
describe('workbenchStatus.pendingOpenTask', () => {
  beforeEach(() => {
    setActivePinia(createPinia())
  })

  test('requestOpenTask 写入请求并递增 nonce（同一条任务连点两次也要再触发）', () => {
    const s = useWorkbenchStatusStore()
    expect(s.pendingOpenTask).toBeNull()

    s.requestOpenTask('t1', 'C:\\repo-a')
    const first = s.pendingOpenTask!
    expect(first.taskId).toBe('t1')
    expect(first.projectPath).toBe('C:\\repo-a')

    s.requestOpenTask('t1', 'C:\\repo-a')
    expect(s.pendingOpenTask!.nonce).toBeGreaterThan(first.nonce)
  })

  test('空 taskId 不写请求（防误触）', () => {
    const s = useWorkbenchStatusStore()
    s.requestOpenTask('   ')
    expect(s.pendingOpenTask).toBeNull()
  })

  test('取走即清：按当前 nonce 清掉后不再重复弹窗', () => {
    const s = useWorkbenchStatusStore()
    s.requestOpenTask('t2')
    const nonce = s.pendingOpenTask!.nonce
    s.clearPendingOpenTask(nonce)
    expect(s.pendingOpenTask).toBeNull()
    // 已经清过了，再清一次也不报错
    s.clearPendingOpenTask(nonce)
    expect(s.pendingOpenTask).toBeNull()
  })

  test('过期的 nonce 清不掉新请求（连点两次时后一条不会被前一条的收尾抹掉）', () => {
    const s = useWorkbenchStatusStore()
    s.requestOpenTask('t3')
    const stale = s.pendingOpenTask!.nonce
    s.requestOpenTask('t4')
    s.clearPendingOpenTask(stale)
    expect(s.pendingOpenTask?.taskId).toBe('t4')
  })
})
