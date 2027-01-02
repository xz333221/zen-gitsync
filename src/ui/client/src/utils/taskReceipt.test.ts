import { describe, expect, test } from 'vitest'
import {
  parseTaskReceipt,
  buildReceiptSummaryMarkdown,
  cleanDurationText,
  formatDurationMsText,
  pathBasename,
} from './taskReceipt'

/** 与 dispatchWatch.js 的 buildWakeMessage 同格式的一份回执（done） */
const DONE_TEXT = [
  '【系统通知】你派发的任务「仓库：C:\\repo（分支 main）」（taskId=task-abc-123）已执行结束：执行成功，用时 10分37秒。',
  '执行输出结尾（截取）：\n全部 2478 项通过',
  '请检查上面的结果并向用户简要汇报（结果、关键产出或失败原因）。不要为同一件事重复派发任务。',
].join('\n')

/** error 回执：带错误信息 */
const ERROR_TEXT = [
  '【系统通知】你派发的任务「修 bug」（taskId=task-err-1）已执行结束：执行出错，用时 7秒。',
  '错误信息：429 您的使用量已超出频率限制',
  '执行输出结尾（截取）：\n429 rate limited',
  '请检查上面的结果并向用户简要汇报。',
].join('\n')

const CANCELLED_TEXT = '【系统通知】你派发的任务「跑一下」（taskId=task-c-1）已执行结束：已被用户取消，用时 3秒。\n这条任务是被用户手动取消的 —— 不要自动重跑。'

describe('parseTaskReceipt', () => {
  test('解析成功回执：标题 / taskId / 状态 / 用时 / 输出结尾', () => {
    const r = parseTaskReceipt(DONE_TEXT)
    expect(r).not.toBeNull()
    expect(r!.taskId).toBe('task-abc-123')
    expect(r!.title).toBe('仓库：C:\\repo（分支 main）')
    expect(r!.statusKind).toBe('done')
    expect(r!.durationText).toBe('10 分 37 秒')
    expect(r!.outputTail).toBe('全部 2478 项通过')
    // 给模型的后续指令不进摘要
    expect(r!.outputTail).not.toContain('不要为同一件事重复派发')
    expect(r!.errorText).toBe('')
  })

  test('解析出错回执：错误信息与输出结尾都拿到', () => {
    const r = parseTaskReceipt(ERROR_TEXT)
    expect(r!.statusKind).toBe('error')
    expect(r!.durationText).toBe('7 秒')
    expect(r!.errorText).toBe('429 您的使用量已超出频率限制')
    expect(r!.outputTail).toBe('429 rate limited')
  })

  test('解析取消回执', () => {
    const r = parseTaskReceipt(CANCELLED_TEXT)
    expect(r!.statusKind).toBe('cancelled')
    expect(r!.taskId).toBe('task-c-1')
  })

  test('普通用户消息 / 助手消息不当回执解析', () => {
    expect(parseTaskReceipt('你好，帮我看看这个项目')).toBeNull()
    expect(parseTaskReceipt('【系统通知】别的通知')).toBeNull()
    expect(parseTaskReceipt('')).toBeNull()
  })

  test('未知状态标签仍解析成 other，不炸', () => {
    const r = parseTaskReceipt('【系统通知】你派发的任务「x」（taskId=t9）已执行结束：状态 running。')
    expect(r!.statusKind).toBe('other')
    expect(r!.durationText).toBe('')
  })
})

describe('cleanDurationText / formatDurationMsText', () => {
  test('历史落盘的浮点秒数被取整，不出小数尾巴', () => {
    expect(cleanDurationText('10分37.208999999999946秒')).toBe('10 分 37 秒')
    expect(cleanDurationText('10分37.999秒')).toBe('10 分 37 秒')
    expect(cleanDurationText('3分0.9秒')).toBe('3 分')
    expect(cleanDurationText('45.6秒')).toBe('45 秒')
    expect(cleanDurationText('')).toBe('')
  })

  test('毫秒 → 与后端 formatDurationMs 同口径', () => {
    expect(formatDurationMsText(637_209)).toBe('10 分 37 秒')
    expect(formatDurationMsText(637_208.9999)).toBe('10 分 37 秒')
    expect(formatDurationMsText(45_000)).toBe('45 秒')
    expect(formatDurationMsText(180_000)).toBe('3 分')
    expect(formatDurationMsText(0)).toBe('0 秒')
    expect(formatDurationMsText(-5)).toBe('0 秒')
  })
})

describe('buildReceiptSummaryMarkdown', () => {
  test('摘要含状态标题 / 用时 / 标题，不含长日志', () => {
    const r = parseTaskReceipt(ERROR_TEXT)!
    const md = buildReceiptSummaryMarkdown(r, 'zen-gitsync')
    expect(md).toContain('工作台任务执行出错')
    expect(md).toContain('7 秒')
    expect(md).toContain('zen-gitsync / 修 bug')
    expect(md).not.toContain('429 rate limited')
    expect(md).not.toContain('请检查上面的结果')
  })

  test('没项目名时不加空的项目前缀', () => {
    const r = parseTaskReceipt(DONE_TEXT)!
    const md = buildReceiptSummaryMarkdown(r)
    expect(md).not.toContain(' / ')
    expect(md).toContain('仓库：C:\\repo（分支 main）')
  })
})

describe('pathBasename', () => {
  test('Windows / POSIX 路径都能取末段', () => {
    expect(pathBasename('C:\\workspace\\zen-gitsync')).toBe('zen-gitsync')
    expect(pathBasename('/home/me/proj/')).toBe('proj')
    expect(pathBasename('')).toBe('')
  })
})
