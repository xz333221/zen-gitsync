// 会话列表展示标题清洗：剥掉跨机器 / 飞书入站时拼在问题前面的系统说明头。
//
// 后端两个入站模板（均已核实源码，闭合符都是全角 `〕`）：
//   · 跨机器提问（src/peer/core.js 的 buildPeerQuestionPrefix + questionForAgent）：
//       〔跨机器提问 · 来自另一台机器「<名字>」(<系统>),不是你本机 · …〕\n<用户正文>
//   · 飞书消息（src/peer/feishuRuntime.js 的 FEISHU_HUMAN_PREFIX）：
//       〔飞书消息 · 用户正在飞书上给你发指令…（png/jpg…，单张 ≤10MB，最多 5 张）〕\n<用户正文>
//
// 为什么落盘的 s.title 常常连 `〕` 都没有：
//   服务端 autoTitle 取第一条 user 消息「第一行」再截 40 字，而模板前缀本身没有换行，
//   于是一整段前缀（飞书约 68 字、跨机器 100+ 字）被截成 40 字 + `…`，用户正文根本不在 title 里。
//   因此清洗分两步兜底：
//     1) title 里能切到闭合 `〕` 且其后有正文 → 直接用 `〕` 后正文；
//     2) 存量截断标题切不到 `〕` → 用调用方给的 fallbackBody（后端列表从首条 user 消息
//        解出的 cleanTitle，或原始正文）提取；仍取不到才回落原标题（绝不编标题）。
// 注意：这里只改**展示**用的 title，原始 s.title 原样保留并拼进 searchText，
// 所以搜「飞书」「跨机器」或机器名仍能搜到，按标题前缀判断来源的口径也不受影响。

const SYSTEM_TITLE_PREFIXES = ['〔跨机器提问', '〔飞书消息'] as const

/** 文本是否以跨机器 / 飞书的系统说明头开头（允许前导空白） */
export function hasInboundSystemPrefix(text?: string | null): boolean {
  const s = String(text || '').trimStart()
  return SYSTEM_TITLE_PREFIXES.some(prefix => s.startsWith(prefix))
}

/**
 * 从系统说明头文本中取闭合 `〕` 后的正文（trim，压成一行空白）。
 * 前缀内部只含「」/（）/ ()，不含 `〕`，所以第一个 `〕` 就是说明头结束位置。
 * 不是系统前缀、没有闭合 `〕`、或 `〕` 后没有正文 → 返回 ''（表示不确信，调用方走兜底）。
 */
export function stripInboundSystemHeader(text?: string | null): string {
  const raw = String(text || '').trimStart()
  if (!hasInboundSystemPrefix(raw)) return ''
  const end = raw.indexOf('〕')
  if (end < 0) return ''
  return raw.slice(end + 1).replace(/\s+/g, ' ').trim()
}

/**
 * 计算会话列表展示标题。
 * @param title        会话原始 title（列表接口的 s.title）
 * @param fallbackBody 可选补充正文：后端列表附带的首条用户消息 cleanTitle，或直接是首条 user 正文
 */
export function cleanSessionTitle(title?: string | null, fallbackBody?: string | null): string {
  const rawTitle = String(title || '').trim()
  // 普通会话（非入站模板标题）：只去首尾空白，不动用户自己的标题
  if (!hasInboundSystemPrefix(title)) return rawTitle

  // ① 标题自身带闭合 `〕`：优先取 `〕` 后正文（首行压平，与列表单行标题一致）
  const fromTitle = stripInboundSystemHeader(title)
  if (fromTitle) return firstLineOf(fromTitle)

  // ② 存量标题被截在 `〕` 之前：从补充正文里尽力提取
  const fb = String(fallbackBody || '').trim()
  if (fb) {
    const body = hasInboundSystemPrefix(fb) ? stripInboundSystemHeader(fb) : fb.replace(/\s+/g, ' ').trim()
    if (body) return firstLineOf(body)
  }

  // ③ 都不确信 / 剥完为空：回落原标题
  return rawTitle
}

/** 正文压成单行并截到 40 字（与服务端标题长度口径一致，避免一条长问题撑爆侧栏） */
function firstLineOf(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 40 ? `${flat.slice(0, 40)}…` : flat
}
