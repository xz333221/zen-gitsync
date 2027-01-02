import { $t } from '@/lang/static'

/**
 * 工作台派发给智能体主会话的「任务完成回执」（dispatchWatch.js 的 buildWakeMessage）解析与展示摘要。
 *
 * 为什么要单独解析一层：那条消息 role='user'，内容里混着长路径、输出日志结尾和给模型的
 * 后续指令（「请检查上面的结果……不要重复派发……」），直接当普通用户消息显示会占掉大半屏。
 * 模型上下文由服务端落盘的**原始消息**提供（一个字不动）；这里只给前端展示生成
 * 精简摘要 + 结构化按钮数据（复审 C2）。
 */

export interface TaskReceiptInfo {
  taskId: string
  title: string
  statusKind: 'done' | 'error' | 'cancelled' | 'other'
  /** 卡片标题（如「工作台任务已完成」） */
  statusTitle: string
  /** 图标字符（✓ / ✕ / ⊘ / •） */
  icon: string
  /** 已清理的用时文本（如「10 分 37 秒」，无则空串） */
  durationText: string
  /** 一句话状态说明 */
  statusHint: string
  errorText: string
  outputTail: string
  /** 原始全文（展开详情/排查用） */
  rawText: string
}

/** 把「10分37.208999999999946秒」这类带浮点尾巴的用时整理成「10 分 37 秒」（兼容历史已落盘文本） */
export function cleanDurationText(raw: string): string {
  const s = String(raw || '').trim()
  if (!s) return ''
  const withMin = s.match(/(\d+)\s*分\s*([\d.]+)\s*秒/)
  if (withMin) {
    const mins = parseInt(withMin[1], 10)
    const secs = Math.max(0, Math.floor(parseFloat(withMin[2]) || 0))
    return secs ? `${mins} 分 ${secs} 秒` : `${mins} 分`
  }
  const onlySec = s.match(/^([\d.]+)\s*秒$/)
  if (onlySec) return `${Math.max(0, Math.floor(parseFloat(onlySec[1]) || 0))} 秒`
  return s
}

/** 毫秒 → 「10 分 37 秒」（先取整成秒再拆，与后端 formatDurationMs 口径一致） */
export function formatDurationMsText(ms: number): string {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000))
  const mins = Math.floor(total / 60)
  const secs = total % 60
  if (mins <= 0) return `${secs} 秒`
  return secs ? `${mins} 分 ${secs} 秒` : `${mins} 分`
}

/** 路径 basename（Windows 反斜杠与 POSIX 正斜杠都支持） */
export function pathBasename(p: string): string {
  const parts = String(p || '').replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || ''
}

export function parseTaskReceipt(text: string): TaskReceiptInfo | null {
  const raw = String(text || '')
  const head = raw.match(/^【系统通知】你派发的任务「([\s\S]*)」（taskId=([^）]*)）已执行结束：([^，。\n]+)(?:，用时\s*([^。\n]+))?。/)
  if (!head) return null

  const title = (head[1] || '').trim() || $t('@WORKBENCH:未命名任务')
  const taskId = (head[2] || '').trim()
  const label = (head[3] || '').trim()
  const durationText = cleanDurationText(head[4] || '')

  let statusKind: TaskReceiptInfo['statusKind'] = 'other'
  let statusTitle = $t('@AGENT:工作台任务回执')
  let icon = '•'
  let statusHint = $t('@AGENT:收到工作台执行回执。')
  if (label === '执行成功') {
    statusKind = 'done'
    statusTitle = $t('@AGENT:工作台任务已完成')
    icon = '✓'
    statusHint = $t('@AGENT:执行器报告完成，等待主会话核验。')
  } else if (label === '执行出错') {
    statusKind = 'error'
    statusTitle = $t('@AGENT:工作台任务执行出错')
    icon = '✕'
    statusHint = $t('@AGENT:执行器报告出错，可展开查看原因或打开任务处理。')
  } else if (label === '已被用户取消') {
    statusKind = 'cancelled'
    statusTitle = $t('@AGENT:工作台任务已取消')
    icon = '⊘'
    statusHint = $t('@AGENT:这条任务已被取消，不会自动重跑。')
  }

  const errMatch = raw.match(/^错误信息：([\s\S]*?)(?=\n执行输出结尾（截取）：|\n请检查上面的结果|$)/m)
  const outMatch = raw.match(/执行输出结尾（截取）：\n([\s\S]*?)(?=\n请检查上面的结果|$)/)

  return {
    taskId,
    title,
    statusKind,
    statusTitle,
    icon,
    durationText,
    statusHint,
    errorText: (errMatch?.[1] || '').trim(),
    outputTail: (outMatch?.[1] || '').trim(),
    rawText: raw,
  }
}

/** 默认在气泡里显示的精简 Markdown（不含长日志、完整路径与给模型的后续指令） */
export function buildReceiptSummaryMarkdown(info: TaskReceiptInfo, projectLabel?: string): string {
  const duration = info.durationText ? `　·　${info.durationText}` : ''
  const where = projectLabel ? `${projectLabel} / ` : ''
  return `**${info.icon} ${info.statusTitle}**${duration}  \n${where}${info.title}  \n${info.statusHint}`
}
