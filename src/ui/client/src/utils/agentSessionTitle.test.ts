import { describe, expect, test } from 'vitest'
import { cleanSessionTitle, hasInboundSystemPrefix, stripInboundSystemHeader } from './agentSessionTitle'

const FEISHU_PREFIX = '〔飞书消息 · 用户正在飞书上给你发指令（可能来自手机），你在这台机器上直接执行/回答；'
  + '回复会原样发回飞书聊天，请尽量简洁、适合手机阅读。'
  + '要给用户看图片时，在回复里写 Markdown 图片 ![说明](本机图片绝对路径) 或单独一行本机图片绝对路径，'
  + '系统会自动上传并作为飞书图片消息发出（png/jpg/jpeg/gif/webp/bmp，单张 ≤10MB，最多 5 张）〕'
const PEER_PREFIX = '〔跨机器提问 · 来自另一台机器「七彩虹的agent」(Windows 11 (win32/x64)),不是你本机 · '
  + '你这台是 macOS(/bin/zsh) —— 涉及命令/路径时先按你自己机器的系统来判断,对方提的路径或命令不一定适用于你这台机器〕'

describe('hasInboundSystemPrefix', () => {
  test('认跨机器与飞书两种前缀（含前导空白），普通标题不认', () => {
    expect(hasInboundSystemPrefix(PEER_PREFIX + '\n问')).toBe(true)
    expect(hasInboundSystemPrefix('  ' + FEISHU_PREFIX)).toBe(true)
    expect(hasInboundSystemPrefix('〔跨机器提问 · 来自另一台机器「x」…')).toBe(true)
    expect(hasInboundSystemPrefix('普通会话标题')).toBe(false)
    expect(hasInboundSystemPrefix('')).toBe(false)
    expect(hasInboundSystemPrefix(undefined)).toBe(false)
  })
})

describe('stripInboundSystemHeader', () => {
  test('跨机器完整文本：取闭合 〕 后正文', () => {
    expect(stripInboundSystemHeader(`${PEER_PREFIX}\n继续刚才 game.flowdash.cn 前端发布的检查`))
      .toBe('继续刚才 game.flowdash.cn 前端发布的检查')
  })

  test('飞书完整文本：说明头内部含（）与 ![说明]() 也不影响，第一个 〕 就是闭合符', () => {
    expect(stripInboundSystemHeader(`${FEISHU_PREFIX}\n请回复一句话：收到`)).toBe('请回复一句话：收到')
  })

  test('闭合 〕 后多行正文压成一行空白', () => {
    expect(stripInboundSystemHeader(`${FEISHU_PREFIX}\n第一行\n\n  第二行`)).toBe('第一行 第二行')
  })

  test('无 〕、非系统前缀、〕 后为空 → 返回空串', () => {
    expect(stripInboundSystemHeader('〔飞书消息 · 用户正在飞书上给你发指令（可能来自手机），你在这台机器上直接执行…')).toBe('')
    expect(stripInboundSystemHeader(`${FEISHU_PREFIX}   `)).toBe('')
    expect(stripInboundSystemHeader('普通标题〕后面')).toBe('')
  })
})

describe('cleanSessionTitle', () => {
  test('普通会话标题原样返回（只去首尾空白），不截断不改动', () => {
    expect(cleanSessionTitle('  问候交流  ')).toBe('问候交流')
    const longPlain = '一个比普通四十字长很多的标题'.repeat(5)
    expect(cleanSessionTitle(longPlain)).toBe(longPlain)
  })

  test('完整跨机器标题（含闭合 〕）→ 正文首行，最多 40 字 + …', () => {
    const q = '请帮我检查一下线上服务的健康状态并汇总今天的异常日志给我一份简短报告'
    expect(q.length).toBeGreaterThan(20)
    expect(cleanSessionTitle(`${PEER_PREFIX}\n${q}`)).toBe(q)
    const veryLong = '查'.repeat(50)
    expect(cleanSessionTitle(`${PEER_PREFIX}\n${veryLong}`)).toBe('查'.repeat(40) + '…')
  })

  test('完整飞书标题（含闭合 〕）→ 正文', () => {
    expect(cleanSessionTitle(`${FEISHU_PREFIX}\n帮我看下今天的 git 提交`)).toBe('帮我看下今天的 git 提交')
  })

  test('存量截断标题（没有 〕）+ 后端 cleanTitle（纯正文）→ 用 cleanTitle', () => {
    const truncated = FEISHU_PREFIX.slice(0, 40) + '…'
    expect(truncated).not.toContain('〕')
    expect(cleanSessionTitle(truncated, '帮我看下今天的 git 提交')).toBe('帮我看下今天的 git 提交')
  })

  test('存量截断跨机器标题 + fallbackBody 是首条 user 原文（仍带系统前缀）→ 也能解出正文', () => {
    const truncated = PEER_PREFIX.slice(0, 40) + '…'
    expect(cleanSessionTitle(truncated, `${PEER_PREFIX}\n继续刚才前端发布检查`)).toBe('继续刚才前端发布检查')
  })

  test('剥完为空或 fallback 也不可用 → 回落原标题（绝不返回空串）', () => {
    const truncated = FEISHU_PREFIX.slice(0, 40) + '…'
    expect(cleanSessionTitle(truncated)).toBe(truncated)
    expect(cleanSessionTitle(truncated, '   ')).toBe(truncated)
    expect(cleanSessionTitle(`${FEISHU_PREFIX}   `)).toBe(`${FEISHU_PREFIX}`)
  })

  test('title 为空时返回空串（由调用方兜底 无标题）', () => {
    expect(cleanSessionTitle('', '正文')).toBe('')
    expect(cleanSessionTitle(undefined, '正文')).toBe('')
  })
})
