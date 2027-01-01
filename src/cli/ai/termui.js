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
// g ai 终端渲染层 — 对标 Codex CLI / Claude Code / OpenCode 的视觉效果:
//
//   - 盒式输入框(Codex composer 风格):╭───╮ + ❯ 提示符 + ╰───╯
//   - 等待 spinner(ora):首个 token 到达前持续转动
//   - 思考过程:琥珀色标题 + 灰色流式预览，可切换完整显示
//   - 工具调用块(Claude Code 风格):⚙ 工具头 + 智能参数摘要,
//     结果用 │ 缩进槽,按退出码/错误前缀着色
//   - 正文:独立回答标题 + 自适应行宽的轻量 markdown 渲染
//     (**bold**、`code`、# 标题、``` 代码块、- 列表)
//
// 设计约束:
//   - 纯 readline CLI(非全屏 TUI),所有渲染都是"追加式"的,不做光标重排
//   - 非 TTY(管道/CI)下自动降级:不画边框、spinner 退化为静态文本
//   - 所有需要单测的函数都支持注入 write 函数,不直接绑死 process.stdout

import chalk from 'chalk'
import ora from 'ora'
import stringWidth from 'string-width'
import { stripVTControlCharacters } from 'node:util'
import { boxenAdaptive } from '../ui.js'
import { normalizePlanSteps, summarizePlan } from './tools.js'

// ──────────────────────────────────────────────
// 常量
// ──────────────────────────────────────────────
export const DISPLAY_RESULT_LIMIT = 600    // 工具结果回显截断长度(完整结果仍进上下文)
export const THINKING_PREVIEW_LINES = 12

// 回显截断的"最小省略量":只超出一两个字符时截断反而碍事(实测:git status
// 输出 614 字符被截,省略 14 字符还把路径从中间切断),不值得就不截
const TRUNCATE_MIN_OMITTED = 200

const MIN_BOX_WIDTH = 24   // 终端窄于这个宽度就不画输入框边框(画了也难看)

// ──────────────────────────────────────────────
// 基础工具
// ──────────────────────────────────────────────

/** 终端宽度;非 TTY / 获取不到时给 fallback */
export function termWidth(fallback = 100) {
  const cols = process.stdout?.columns
  return (typeof cols === 'number' && cols > 0 && Number.isFinite(cols)) ? cols : fallback
}

/** 去掉 ANSI 转义(测试断言用) */
export function stripAnsi(s) {
  return stripVTControlCharacters(String(s))
}

// Normalize before grapheme segmentation: Intl.Segmenter treats CRLF as one
// cluster, so checking only for '\n' would leave unindented physical newlines
// inside a row and incorrectly carry its width into the next output line.
function normalizeTerminalNewlines(text) {
  return String(text).replace(/\r\n?/g, '\n')
}

/** Wrap terminal cells, preserving colour and CJK/emoji widths. */
export function wrapTerminalText(text, width = 100) {
  const rows = []
  let row = '', cells = 0, lastBreak = -1, breakCells = 0
  const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  for (const part of normalizeTerminalNewlines(text).split(/(\x1b\[[0-9;]*m)/g)) {
    if (/^\x1b\[/.test(part)) { row += part; continue }
    for (const { segment } of segmenter.segment(part.replace(/\t/g, '  '))) {
      if (segment === '\n') { rows.push(row); row = ''; cells = 0; lastBreak = -1; continue }
      const size = stringWidth(segment)
      if (cells && cells + size > Math.max(1, width)) {
        if (lastBreak > 0 && breakCells >= width / 3) {
          rows.push(row.slice(0, lastBreak)); row = row.slice(lastBreak); cells -= breakCells
        } else { rows.push(row); row = ''; cells = 0 }
        lastBreak = -1
      }
      row += segment
      cells += size
      if (/^[ \t]$/.test(segment)) { lastBreak = row.length; breakCells = cells }
    }
  }
  rows.push(row)
  return rows
}

/**
 * 回显截断(纯函数,便于单测):
 *   - 只超出一点点(< TRUNCATE_MIN_OMITTED)时原样返回
 *   - 截断保留 头+尾,且切口对齐到整行边界 —— 避免把路径/单词从中间切断
 *   - 命令输出最关键的信息(报错、最终结果)通常在末尾,所以头尾都要
 */
export function truncateDisplay(text, limit = DISPLAY_RESULT_LIMIT) {
  text = String(text || '')
  if (text.length <= limit + TRUNCATE_MIN_OMITTED) return text
  const half = Math.floor(limit / 2)
  const headRaw = text.slice(0, half)
  const tailRaw = text.slice(text.length - half)
  // 头部对齐到最后一个完整行;尾部对齐到第一个完整行
  const lastNl = headRaw.lastIndexOf('\n')
  const head = lastNl > 0 ? headRaw.slice(0, lastNl) : headRaw
  const firstNl = tailRaw.indexOf('\n')
  const tail = firstNl >= 0 ? tailRaw.slice(firstNl + 1) : tailRaw
  const omitted = text.length - head.length - tail.length
  return `${head}\n  ⋮ [回显省略 ${omitted} 字符,完整结果已提供给模型]\n${tail}`
}

// ──────────────────────────────────────────────
// 横幅 / 帮助
// ──────────────────────────────────────────────

/** 启动横幅:模型 + 目录 + 快捷键提示,盒式自适应宽度 */
export function printBanner({ title, modelLabel, baseURL, cwd, modelText, cwdText, tip }) {
  const lines = [
    chalk.greenBright.bold(`✦ ${title}`),
    `${chalk.gray(modelText.padEnd(4))}  ${chalk.cyan(modelLabel)}${baseURL ? '  ' + chalk.gray(baseURL) : ''}`,
    `${chalk.gray(cwdText.padEnd(4))}  ${chalk.cyan(cwd)}`,
    chalk.gray(tip),
  ].join('\n')
  // 大屏终端也保持紧凑,避免横幅铺满整行形成厚重的绿色大框。
  const width = Math.min(76, Math.max(MIN_BOX_WIDTH, termWidth() - 4))
  process.stdout.write(
    boxenAdaptive(lines, {
      width,
      padding: { top: 0, bottom: 0, left: 1, right: 1 },
      margin: { top: 1, bottom: 0, left: 0, right: 0 },
      borderColor: 'gray',
      borderStyle: 'round',
    }) + '\n'
  )
}

// ──────────────────────────────────────────────
// 斜杠命令即时提示(输入 / 时在提示符下方浮现,随输入过滤)
// ──────────────────────────────────────────────
//
// 命令元数据集中放这里,printSlashHelp(agent.js)与即时提示共用同一份来源,
// 新增命令时只改这一处。desc 分中英,由调用方按 locale 取用。

export const SLASH_COMMANDS = [
  { cmd: '/help',     descZh: '显示帮助',            descEn: 'Show help' },
  { cmd: '/model',    descZh: '列出 / 切换模型',      descEn: 'List / switch models' },
  { cmd: '/addmodel', descZh: '添加模型配置(向导)',  descEn: 'Add a model (wizard)' },
  { cmd: '/cd',       descZh: '切换工作目录',         descEn: 'Change working directory' },
  { cmd: '/image',    descZh: '附加 / 查看图片',      descEn: 'Attach / list images' },
  { cmd: '/think',    descZh: '切换思考显示：完整 / 隐藏', descEn: 'Toggle full / hidden thinking' },
  { cmd: '/think full', descZh: '完整显示后续思考（默认）', descEn: 'Show future thinking in full (default)' },
  { cmd: '/think compact', descZh: '预览前 12 行思考', descEn: 'Preview the first 12 thinking lines' },
  { cmd: '/think off', descZh: '隐藏思考（不影响模型推理）', descEn: 'Hide thinking (model still reasons)' },
  { cmd: '/tools',    descZh: '切换工具结果：精简 / 完整', descEn: 'Toggle compact / full tool output' },
  { cmd: '/skills',   descZh: '查看已装 Skill 与 MCP', descEn: 'List installed skills / MCP' },
  { cmd: '/stats',    descZh: '查看耗时与 Token 用量', descEn: 'Show timing and token usage' },
  { cmd: '/new',      descZh: '开启新对话',            descEn: 'Start a new chat' },
  { cmd: '/resume',   descZh: '恢复之前的对话',         descEn: 'Resume a previous chat' },
  { cmd: '/clear',    descZh: '清空对话历史',         descEn: 'Clear conversation' },
  { cmd: '/exit',     descZh: '退出',                descEn: 'Quit' },
  { cmd: '/quit',     descZh: '退出',                descEn: 'Quit' },
]

/**
 * 按当前输入过滤斜杠命令(纯函数,便于单测)。
 *   - 输入以 / 开头时提示,支持 /think f 等已知子命令的参数补全
 *   - 前缀匹配,大小写不敏感
 *   - 精确等于某命令且无后续参数时仍然展示该命令(便于确认拼写)
 * @returns {{cmd:string, desc:string}[]}
 */
export function filterSlashCommands(input, locale) {
  const zh = !String(locale || '').startsWith('en')
  const line = String(input || '')
  if (!line.startsWith('/')) return []
  const q = line.toLowerCase().replace(/\s+/g, ' ')
  return SLASH_COMMANDS
    .filter((c) => c.cmd.startsWith(q))
    .map((c) => ({ cmd: c.cmd, desc: zh ? c.descZh : c.descEn }))
}

/**
 * 生成即时提示面板的 ANSI 字符串(不含定位,由调用方负责保存/恢复光标)。
 * 无边框列表 + 选中箭头,避免整行反白或竖向框线产生突兀色块。
 * 首尾显式 reset,防止输入提示符的粗体/亮白状态泄漏到第一条命令。
 *   - 越界 selectedIndex(<0 / >=matches.length) 自动回退为 -1(即不高亮)
 *   - 空数组返回空串
 */
export function renderSlashHintBody(matches, selectedIndex = -1, locale = 'zh-CN') {
  if (!Array.isArray(matches) || matches.length === 0) return ''
  const sel = (Number.isInteger(selectedIndex) && selectedIndex >= 0 && selectedIndex < matches.length)
    ? selectedIndex
    : -1
  const zh = !String(locale || '').startsWith('en')
  const lines = []
  const commandWidth = Math.max(12, ...matches.map(m => String(m.cmd).length))
  for (let i = 0; i < matches.length; i++) {
    const m = matches[i]
    const command = String(m.cmd).padEnd(commandWidth)
    if (i === sel) {
      lines.push(`${chalk.cyanBright('›')} ${chalk.cyan(command)} ${chalk.white(m.desc)}`)
    } else {
      lines.push(`  ${chalk.cyan(command)} ${chalk.gray(m.desc)}`)
    }
  }
  const hint = zh
    ? '↑↓ 选择 · Enter 补全 · Esc 关闭'
    : '↑↓ select · Enter complete · Esc close'
  lines.push(chalk.gray(hint))
  return '\x1b[0m' + lines.join('\n') + '\x1b[0m'
}

/**
 * 解析 readline keypress 事件,识别"斜杠命令提示"专用快捷键。
 * 返回动作字符串(消费方据此改 selectedIndex 或补全输入);
 * 不识别的键返回 null(由 readline 正常处理)。
 *
 *   - ↑ / Shift+Tab → 'prev'
 *   - ↓             → 'next'
 *   - Tab           → 'complete'(补全选中命令到输入行)
 *   - Enter         → 'complete'(补全选中命令到输入行,与 Tab 一致)
 *   - Esc           → 'cancel'
 *
 * 注意:readline 默认会把方向键当历史浏览。消费方需要在我们这个 handler
 * 里"事后回滚":把 rl.line 恢复成 hint 显示时的基线,再 _refreshLine()。
 * (详见 agent.js 的 keypress 监听与说明)
 */
export function parseKeyForSlashHint(key) {
  if (!key) return null
  const name = key.name
  if (name === 'tab') return key.shift ? 'prev' : 'complete'
  if (name === 'up') return 'prev'
  if (name === 'down') return 'next'
  if (name === 'return' || name === 'enter') return 'complete'
  if (name === 'escape') return 'cancel'
  return null
}

// ──────────────────────────────────────────────────
// 交互式可选列表(供 modelSetup 等一次性向导使用:上下键切换 + Enter 提交)
// ──────────────────────────────────────────────────
//
// 与 renderSlashHintBody 的差异:
//   - 必须支持 Enter 提交(parseKeyForSlashHint 把它当 'complete',但斜杠提示由 REPL 接管;
//     可选列表场景下 wizard 自己消费 Enter,不能丢给 readline)
//   - 多支持直接按数字 1..9/0 跳到指定项(给经常用键盘的用户省一趟 ↑↓)
//   - Ctrl+C 在可选列表场景下与 Esc 等价(都视作取消)
//
// 渲染/解析都做成纯函数,wizard 内部(modelSetup.selectFromList)负责:
//   - 调用 renderSelectableListBody 把列表写到屏幕
//   - 在 rl.input 上挂 keypress 监听,把 readline 默认行为(历史浏览)回滚掉
//   - 每次 selectedIndex 变化时,重绘列表(用 ANSI 把光标上移、清行、再写)

/**
 * 渲染可选项列表 body(纯函数,便于单测)。
 *
 *   - 标准项:`  [k]. label`(未选中)
 *   - 选中项:`▶ [k]. label`(整行反白,含前缀空格,跟下方其它行起点对齐)
 *   - 额外项:编号 0,dim 灰;选中时整行反白(与普通选中项视觉一致)
 *
 * @param {Array<{label: string, value: any}>} items
 * @param {number} [selectedIndex=0] - 选中项下标;范围 [0, items.length+extra)
 *   越界回退为 0(默认选第一项,避免空数组报错)
 * @param {string|null} [extraOptionLabel=null] - 额外项(如"自定义" / "手动输入")
 * @returns {string} body 字符串(不含末尾换行 — 由调用方控制)
 */
export function renderSelectableListBody(items, selectedIndex = 0, extraOptionLabel = null) {
  const safeItems = Array.isArray(items) ? items : []
  const extraActive = !!extraOptionLabel
  const totalLen = safeItems.length + (extraActive ? 1 : 0)
  // selectedIndex 越界时静默回退为 0(首次调用时通常如此)
  if (!Number.isInteger(selectedIndex) || selectedIndex < 0 || selectedIndex >= totalLen) {
    selectedIndex = 0
  }
  const rows = []
  for (let i = 0; i < safeItems.length; i++) {
    const num = String(i + 1).padStart(2)
    const label = safeItems[i].label
    if (i === selectedIndex) {
      // 整行反白(含 '  ' 缩进) — 起点与未选中行严格对齐,不留左侧白边
      rows.push(chalk.inverse(`  ${num}. ${label}`))
    } else {
      rows.push(`  ${chalk.cyan(num)}. ${label}`)
    }
  }
  if (extraActive) {
    const extraIdx = safeItems.length
    if (extraIdx === selectedIndex) {
      // extra 选中时也整行反白,这样高亮跨度统一(虽然 label 是 dim,但反白让它可读)
      rows.push(chalk.inverse(`  ${chalk.dim('0')}. ${extraOptionLabel}`))
    } else {
      rows.push(`  ${chalk.dim('0')}. ${chalk.dim(extraOptionLabel)}`)
    }
  }
  return rows.join('\n')
}

/**
 * 解析 readline keypress 事件,识别"可选列表"专用键。
 * 返回动作字符串(消费方据此改 selectedIndex 或提交);
 * 不识别的键返回 null(让 readline 正常处理 — 但消费方应恢复 line buffer
 * 防止方向键的历史浏览把当前输入覆盖)。
 *
 *   - ↑ / Shift+Tab  → 'prev'
 *   - ↓              → 'next'
 *   - Enter          → 'confirm'
 *   - Esc / Ctrl+C   → 'cancel'
 *   - 数字 0..9      → 'jump:N'(1-based;0 = extra option,需消费方映射)
 *
 * 与 parseKeyForSlashHint 的差别:
 *   - 这里 Enter 直接是 'confirm'——wizard 不会让 readline 默认提交(否则进 line 事件
 *     走 REPL 的命令分发,体验错乱);Esc / Ctrl+C 都是 'cancel';不支持 Tab 补全
 *     (列表项不是命令片段,不需要补全语义)
 */
export function parseKeyForSelectableList(key) {
  if (!key) return null
  const name = key.name
  if (name === 'up') return 'prev'
  if (name === 'tab') return key.shift ? 'prev' : 'next'
  if (name === 'down') return 'next'
  if (name === 'return' || name === 'enter') return 'confirm'
  if (name === 'escape') return 'cancel'
  if (key.ctrl && name === 'c') return 'cancel'
  // 数字键 0..9:readline keypress 事件的 key.name 会是该字符
  if (typeof name === 'string' && /^[0-9]$/.test(name)) return `jump:${name}`
  return null
}

/** 盒式帮助面板 */
export function printHelpPanel(title, lines) {
  const body = [chalk.bold(title), ...lines].join('\n')
  process.stdout.write(
    boxenAdaptive(body, {
      padding: { top: 0, bottom: 0, left: 1, right: 1 },
      margin: { top: 1, bottom: 0, left: 0, right: 0 },
      borderColor: 'gray',
      borderStyle: 'round',
    }) + '\n'
  )
}

// ──────────────────────────────────────────────
// 盒式输入框(Codex composer 风格)
// ──────────────────────────────────────────────
//
//   ╭────────────────────────────────────────╮   ← drawInputTop()
//   ❯ 用户输入…                              ← readline prompt(光标停在这行)
//   ╰────────────────────────────────────────╯   ← 与上行同时画好,输入时就看到完整框
//
// readline 只能管一行提示符,边框由我们补画:
// 画完下边框后由调用方把光标移回输入行(readline 的刷新只动当前行,互不影响);
// 用户回车后光标正好落在下边框行,write('\n') 越过它即可,框完整留在回显里。
// 非 TTY 或终端过窄时静默降级为裸提示符。

function borderLine(left, right) {
  const w = Math.max(MIN_BOX_WIDTH, termWidth() - 2)
  return chalk.dim(left + '─'.repeat(w) + right)
}

export function drawInputTop(write = (s) => process.stdout.write(s)) {
  if (!process.stdout.isTTY) return
  write(borderLine('╭', '╮') + '\n')
}

/** 下边框字符串(不带换行)—— 由调用方在 prompt 之后补画并自行恢复光标 */
export function inputBottomBorder() {
  return borderLine('╰', '╯')
}

export function drawInputBottom(write = (s) => process.stdout.write(s)) {
  if (!process.stdout.isTTY) return
  write(borderLine('╰', '╯') + '\n')
}

// ──────────────────────────────────────────────
// 等待 spinner(ora 包装)
// ──────────────────────────────────────────────
//
// 首个 token 到达前转动;到达后 stop() 清行,接着流式输出。
// 非 TTY 时 ora 自动退化为只打印一次文本。

export function startSpinner(text, { spinnerFactory = ora } = {}) {
  const started = performance.now()
  const spinner = spinnerFactory({
    // 琥珀色加粗,与思考内容同色系,dim 太浅看不清
    text: chalk.hex('#e8a33d').bold(text),
    spinner: 'dots',
    color: 'yellow',
    // ora 默认 discardStdin: true,内部用 stdin-discarder 在 spinner 运行时
    // 丢弃 stdin 输入。但 stdin-discarder 的 stop() 在 Windows 上有 bug:
    // start() 跳过 Windows,但 stop() 没有 Windows 检查,无条件执行
    // process.stdin.pause() + setRawMode(false),导致 readline 的 stdin
    // 停止 flowing → 事件循环失去引用 → 进程退出。
    // 关闭这个选项即可避免问题。
    discardStdin: false,
  })
  spinner.start()
  const timer = spinner.isSpinning ? setInterval(() => {
    spinner.text = chalk.hex('#e8a33d')(text) + chalk.gray(` · ${formatDuration(performance.now() - started)}`)
  }, 100) : null
  timer?.unref()
  let stopped = false
  return {
    stop() {
      // ora.stop() moves the cursor even after it has stopped. Repeated calls
      // during streaming would overwrite the text already on the current row.
      if (stopped) return
      stopped = true
      clearInterval(timer)
      spinner.stop()
    },
  }
}

// ──────────────────────────────────────────────
// 流式回复 writer:思考(橙黄斜体) + 正文(➤ 子弹头 + 轻量 markdown)
// ──────────────────────────────────────────────

/** 行内 markdown:`code` 优先提取防干扰,再处理 **bold**
 * @param {string} resetFg - 行内 code 后需重置的前景色 ANSI 码(如 whiteBright 用 '\x1b[97m'),
 *   避免 chalk.cyan 的 \x1b[39m 把外层 base 色清掉导致后续文字掉色
 */
function renderInline(line, resetFg = '') {
  const spans = []
  // 先抠出 inline code,避免其中的 * 被 bold 规则误吃
  line = line.replace(/`([^`\n]+)`/g, (m, c) => {
    spans.push(c)
    return `\u0000${spans.length - 1}\u0000`
  })
  line = line.replace(/\*\*([^*\n]+)\*\*/g, (m, c) => chalk.bold(c))
  line = line.replace(/\u0000(\d+)\u0000/g, (m, i) => chalk.cyan(spans[Number(i)]) + resetFg)
  return line
}

/**
 * 创建一个流式回复 writer。
 *
 * @param {object} [opts]
 * @param {boolean} [opts.showThinking=true] - false 时丢弃思考段(不影响历史)
 * @param {string}  [opts.thinkingHeader]   - 思考段头文案(如 "✻ 思考")
 * @param {(s:string)=>void} [opts.write]   - 输出函数,默认写 stdout(测试可注入)
 */
export function createAssistantWriter({
  showThinking = true,
  thinkingHeader = '思考',
  answerHeader = '回答',
  thinkingLimit = Infinity,
  thinkingHint = '… 思考预览已收起，/think full 显示完整过程',
  width = Math.min(100, termWidth() - 4),
  write = (s) => process.stdout.write(s),
} = {}) {
  let mode = null          // null | 'thinking' | 'content'
  let lineBuf = ''         // 正文行缓冲(逐行渲染,保证 ** 等标记完整)
  let inFence = false      // ``` 代码块状态
  let contentLines = 0     // 已输出正文行数(首行带 ➤ 子弹头)
  let lastBlank = false    // 上一行是空白行(连续空行合并,避免模型输出头部/分隔空行刷屏)
  let thinkAtLineStart = true  // 思考流当前是否在行首(用于逐行缩进 + 计算与正文的分隔)
  let thinkingCells = 0, thinkingRows = 0, thinkingClipped = false
  let answerShown = false
  // 回答正文统一缩进；标题作为独立的视觉锚点。
  const BULLET_FIRST = '  '
  const BULLET_REST = '  '
  // whiteBright ANSI 码:行内 code 的 \x1b[39m 会清掉外层色,用此恢复正文亮白色
  const WB = chalk.level ? '\x1b[97m' : ''
  // 思考内容整体右移,与正文文字左缘对齐,视觉上成为独立子块
  const THINK_INDENT = chalk.gray('  │ ')
  // 思考正文降低视觉权重，仅标题用琥珀色。
  const thinkStyle = (s) => chalk.hex('#aab2c0')(s)
  // 使用单色符号，避免 emoji 在不同终端中的宽度差异。
  const THINK_ICON = chalk.hex('#e8a33d')('◇')
  const clipThinking = () => {
    if (!thinkAtLineStart) write('\n')
    write(wrapTerminalText(thinkingHint, Math.max(8, width - 2)).map(row => THINK_INDENT + chalk.gray(row)).join('\n') + '\n')
    thinkingClipped = true
    thinkAtLineStart = true
  }

  const showAnswerHeader = () => {
    if (answerShown) return
    answerShown = true
    write(chalk.greenBright.bold(`◆ ${answerHeader}`) + '\n\n')
  }
  const writeContentRows = (prefix, body, withNewline) => {
    showAnswerHeader()
    const rows = wrapTerminalText(body, Math.max(8, width))
    write(rows.map(row => prefix + row).join('\n') + (withNewline ? '\n' : ''))
  }

  const emitContentLine = (raw, withNewline = true) => {
    // 围栏标记行:切换状态,用一个淡淡的拐角代替裸 ```
    // 这里刻意不画边框线:命令行是给用户复制去终端里跑的,任何行内前缀都会被
    // 一起复制进剪贴板 —— 早期版本给每行加 `│ ` 槽线,复制出来就是带竖线的残废命令。
    if (/^\s*```/.test(raw)) {
      inFence = !inFence
      const bullet = contentLines === 0 ? BULLET_FIRST : BULLET_REST
      contentLines++
      lastBlank = false
      const language = raw.trim().slice(3).trim()
      writeContentRows(bullet, chalk.gray(inFence ? '┌ ' + (language || 'code') : '└'), withNewline)
      return
    }
    // 围栏内:原文顶格输出 —— 不加前缀、不按终端宽度折行。
    // 折行在这里是**硬折行**(真的写 \n 字节),一条长命令会被拦腰截成几行,
    // 复制粘回 shell 就成了几条互不相干的命令。宁可让终端自己软折:
    // 软折只是显示层的,终端复制时给出的仍是模型写的那一行。
    if (inFence) {
      contentLines++
      lastBlank = false
      showAnswerHeader()
      write(chalk.hex('#cbd5e1')(normalizeTerminalNewlines(raw)) + (withNewline ? '\n' : ''))
      return
    }
    // 空白行:首个正文行之前不输出;连续空行合并为一行
    if (raw.trim() === '') {
      if (contentLines === 0 || lastBlank) return
      lastBlank = true
      write('\n')
      return
    }
    lastBlank = false
    const bullet = contentLines === 0 ? BULLET_FIRST : BULLET_REST
    contentLines++
    const h = raw.match(/^(#{1,6})\s+(.*)$/)
    // 正文用 whiteBright(亮白)比默认白更醒目;resetFg=WB 让行内 code 后恢复亮白
    const body = h
      ? chalk.bold.whiteBright(renderInline(h[2], WB))
      : chalk.whiteBright(renderInline(raw, WB))
    writeContentRows(bullet, body, withNewline)
  }

  const flushLineBuf = (withNewline = true) => {
    if (!lineBuf) return
    emitContentLine(lineBuf, withNewline)
    lineBuf = ''
  }

  return {
    /** 思考段:橙黄斜体 + 整体右缩进(不做 markdown),段头只打印一次 */
    writeThinking(text) {
      if (!showThinking || !text || thinkingClipped) return
      if (mode !== 'thinking') {
        flushLineBuf()
        mode = 'thinking'
        // 图标 🧠 靠最左(0 缩进),与 ⚙ 工具头、➤ 正文对齐同一左缘
        // 段头前空一行与上文(spinner / 上一轮输出)分隔,视觉更清晰
        write('\n' + THINK_ICON + ' ' + chalk.hex('#e8a33d').bold(thinkingHeader) + '\n')
        thinkAtLineStart = true
      }
      // 保留跨分片的行宽和缩进；预览合并空白行,让行数用于实际内容。
      // 完整模式仍保留模型返回的空行。
      for (const char of text) {
        if (Number.isFinite(thinkingLimit) && char === '\n' && thinkAtLineStart) continue
        if (thinkingRows >= thinkingLimit) {
          clipThinking()
          break
        }
        if (char === '\n' || thinkingCells + stringWidth(char) > Math.max(8, width - 2)) {
          write('\n'); thinkingRows++; thinkingCells = 0; thinkAtLineStart = true
          if (char === '\n') continue
          if (thinkingRows >= thinkingLimit) {
            clipThinking(); break
          }
        }
        if (thinkAtLineStart) write(THINK_INDENT)
        write(thinkStyle(char))
        thinkingCells += stringWidth(char)
        thinkAtLineStart = false
      }
    },

    /** 正文段:➤ 子弹头 + 逐行 markdown 渲染 */
    writeContent(text) {
      if (!text) return
      if (mode !== 'content') {
        // 思考→正文:补足换行 + 空一行,让思考块与正文之间有呼吸间隔(不再紧挨)
        if (mode === 'thinking') write((thinkAtLineStart ? '' : '\n') + '\n')
        // 无思考段直接出正文:null→content 时在 🤖 上方加一空行,与 spinner 分隔
        else if (mode === null) write('\n')
        mode = 'content'
      }
      lineBuf += text
      let idx
      while ((idx = lineBuf.indexOf('\n')) >= 0) {
        emitContentLine(lineBuf.slice(0, idx))
        lineBuf = lineBuf.slice(idx + 1)
      }
    },

    /** 流结束:冲刷行缓冲,补结尾换行(任何段都没输出过则不产生空行) */
    finish() {
      if (mode === null) return
      flushLineBuf(false)
      write('\n')
    },
  }
}

// ──────────────────────────────────────────────────────
// 耗时格式化
// ──────────────────────────────────────────────────────

/**
 * 格式化耗时(毫秒 → 人类可读)。
 *   < 1s   → "123ms"
 *   < 60s  → "1.2s"
 *   < 60m  → "2m30s"
 *   < 24h  → "10h58m"
 *   ≥ 24h  → "2d3h"
 *
 * 分钟以上不再往下带秒:一条挂了半小时的命令显示 "31m12s" 尚可,显示
 * "658m17s" 就没人有概念了(那是 10 小时 58 分)。所以一过 60 分钟就换
 * 成小时,一过 24 小时就换成天,只保留两个量级。
 * @param {number} ms
 * @returns {string}
 */
export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const s = ms / 1000
  if (s < 60) {
    // 59.97s 这种四舍五入后就是 60 的,不留成 "60.0s",往下走进位成 1m0s
    const oneDecimal = Math.round(s * 10) / 10
    if (oneDecimal < 60) return `${oneDecimal.toFixed(1)}s`
  }
  // 先取整到秒再拆分量级,避免 m/s 拼接时出现 "59m60s"
  const totalSec = Math.round(s)
  const totalMin = Math.floor(totalSec / 60)
  if (totalMin < 60) return `${totalMin}m${totalSec % 60}s`
  const totalHour = Math.floor(totalMin / 60)
  if (totalHour < 24) return `${totalHour}h${totalMin % 60}m`
  return `${Math.floor(totalHour / 24)}d${totalHour % 24}h`
}

export function renderTurnSummary(stats, { locale = 'zh-CN', session, width = Math.min(100, termWidth() - 4) } = {}) {
  const zh = !String(locale).startsWith('en')
  const number = n => n == null ? '—' : Math.round(n).toLocaleString('en-US')
  const usageLine = (usage, reported, requests) => {
    if (!usage) return zh ? 'Token：服务端未返回用量' : 'Tokens: not reported by provider'
    const parts = [
      `Token ${number(usage.totalTokens)}`,
      `${zh ? '输入' : 'in'} ${number(usage.inputTokens)}`,
      `${zh ? '输出' : 'out'} ${number(usage.outputTokens)}`,
    ]
    if (usage.cachedTokens != null) parts.push(`${zh ? '输入含缓存' : 'cached input'} ${number(usage.cachedTokens)}`)
    if (usage.reasoningTokens != null) parts.push(`${zh ? '输出含推理' : 'reasoning output'} ${number(usage.reasoningTokens)}`)
    if (reported < requests) parts.push(zh ? `部分用量（${reported}/${requests} 次请求）` : `partial usage (${reported}/${requests} requests)`)
    return parts.join(' · ')
  }
  const status = zh
    ? ({ completed: '完成', cancelled: '已停止', failed: '失败', limit: '达到调用上限' }[stats.status] || '进行中')
    : ({ completed: 'Done', cancelled: 'Stopped', failed: 'Failed', limit: 'Tool limit reached' }[stats.status] || 'Running')
  const time = stats.completedAt ? new Date(stats.completedAt).toLocaleTimeString(zh ? 'zh-CN' : 'en-GB', { hour12: false }) : ''
  const timing = [status + (time ? ` ${time}` : ''), `${zh ? '总耗时' : 'total'} ${formatDuration(stats.totalMs)}`]
  if (stats.firstTokenMs != null) timing.push(`${zh ? '首响应' : 'first token'} ${formatDuration(stats.firstTokenMs)}`)
  if (stats.firstAnswerMs != null) timing.push(`${zh ? '正文等待' : 'first answer'} ${formatDuration(stats.firstAnswerMs)}`)
  // 「重试 N」只在真的重试过时才出现：正常的一轮多一个恒为 0 的字段纯属噪音，
  // 而真重试过的那一轮，用户需要一个解释（请求数为什么比平时多）。
  const requestLine = `${zh ? '模型' : 'model'} ${formatDuration(stats.llmMs)} · ${zh ? '工具' : 'tools'} ${formatDuration(stats.toolsMs)} (${stats.toolCalls}) · ${zh ? '请求' : 'requests'} ${stats.requests}`
    + (stats.retries > 0 ? ` · ${zh ? '重试' : 'retries'} ${stats.retries}` : '')
  const lines = [
    timing.join(' · '),
    requestLine,
    usageLine(stats.usage, stats.usageRequests, stats.requests),
  ]
  if (session) lines.push(`${zh ? '会话累计' : 'Session'} (${session.turns}) · ${usageLine(session.usage, session.usageRequests, session.requests)}`)
  const rows = lines.flatMap(line => wrapTerminalText(line, Math.max(12, width)))
  return '\n' + chalk.gray('  ' + '─'.repeat(Math.max(12, Math.min(56, width)))) + '\n'
    + rows.map(row => '  ' + chalk.hex('#aab2c0')(row)).join('\n') + '\n'
}

export function printTurnSummary(stats, options, write = s => process.stdout.write(s)) {
  write(renderTurnSummary(stats, options))
}

// ──────────────────────────────────────────────
// 粘贴内容回显
// ──────────────────────────────────────────────
//
// 开了多行粘贴之后,输入行里只剩一个占位符(`[粘贴 #1 · 4 行]`),原文在内存里。
// 提交时要把"实际发出去的内容"亮一遍 —— 否则回看终端记录只有一行占位符,
// 等于把用户粘的东西藏起来了。
//
// 用与工具结果同款的 `  │ ` 槽线(缩进一致、看着整齐),但槽线走青色 ——
// 这条是用户自己的消息,不该和工具输出一个色系。超长时掐中间:头几行 + "还有 N 行" + 末行,
// 因为粘贴内容的尾部(配置项的最后一个键、日志的最后一行)通常最需要确认。

export function renderPasteEcho(text, {
  locale = 'zh-CN',
  width = Math.min(100, termWidth() - 6),
  maxRows = 16,
} = {}) {
  const zh = !String(locale || '').startsWith('en')
  const rows = wrapTerminalText(normalizeTerminalNewlines(text), Math.max(8, width))
  let body = rows
  if (rows.length > maxRows) {
    const omitted = rows.length - maxRows + 1
    body = [
      ...rows.slice(0, maxRows - 2),
      zh ? `… 还有 ${omitted} 行` : `… ${omitted} more lines`,
      rows[rows.length - 1],
    ]
  }
  return body
    .map(row => chalk.cyan('  │ ') + chalk.hex('#cbd5e1')(row))
    .join('\n') + '\n'
}

// ──────────────────────────────────────────────
// 工具调用块(Claude Code 风格)
// ──────────────────────────────────────────────

/** 按工具类型生成一行参数摘要(纯函数,便于单测) */
export function summarizeToolArgs(name, args, { chars = '字符' } = {}) {
  const clamp = (s, n = 120) => {
    s = String(s ?? '').replace(/\s+/g, ' ').trim()
    return s.length > n ? s.slice(0, n) + '…' : s
  }
  switch (name) {
    case 'run_command':
      // 后台命令必须一眼看出来:否则卡片显示的命令和普通命令一样,用户不知道它还在跑
      return (args?.run_in_background ? '[后台] $ ' : '$ ') + clamp(args?.command)
    case 'background_task': {
      const action = String(args?.action || 'read')
      if (action === 'list') return '列出后台任务'
      const id = String(args?.id || '')
      if (action === 'kill') return clamp(`停止 ${id}`)
      const wait = Number(args?.wait_seconds) || 0
      return clamp(`${id || '?'}${wait ? ` · 等 ${wait}s` : ''}`)
    }
    case 'read_file': {
      const range = (args?.offset || args?.limit)
        ? ` L${args?.offset || 1}-${(args?.offset || 1) + (args?.limit || 2000) - 1}`
        : ''
      return clamp(`${args?.path || ''}${range}`)
    }
    case 'read_image':
      return clamp(args?.path || '')
    case 'write_file':
      return clamp(`${args?.path || ''} (${String(args?.content ?? '').length} ${chars})`)
    case 'edit_file':
      return clamp(args?.path || '')
    case 'list_files':
      return clamp(`${args?.path || '.'} depth=${args?.depth || 2}`)
    case 'search_text':
      return clamp(`/${args?.pattern || ''}/ ${args?.path || '.'}`)
    case 'find_files':
      return clamp(`${args?.query || ''}${args?.kind && args.kind !== 'all' ? ` ${args.kind}` : ''}${args?.ext ? ` .${args.ext}` : ''}`)
    case 'update_plan': {
      const steps = normalizePlanSteps(args?.steps ?? args?.todos ?? args?.plan)
      const why = clamp(args?.explanation)
      return clamp([summarizePlan(steps), why].filter(Boolean).join(' — '), 100)
    }
    default:
      return clamp(JSON.stringify(args ?? {}))
  }
}

/** 工具头:▶  name  参数摘要(青色三角表示"工具执行";name 加粗白色,摘要灰色,避免整块青色) */
export function printToolHeader(name, summary, write = (s) => process.stdout.write(s), { locale = 'zh-CN' } = {}) {
  // ▶ 保留青色作为工具执行的标识色;name 用白色加粗与下方结果区分;
  // summary 用浅灰(#a0aec0)— dim 在黑底下太暗看不清,浅灰可读且仍比 name 低调
  const labels = { run_command: '执行命令', background_task: '后台任务', read_file: '读取文件', write_file: '写入文件', edit_file: '修改文件', list_files: '浏览目录', search_text: '搜索内容', find_files: '查找文件', update_plan: '更新计划' }
  const rows = wrapTerminalText(summary || '', Math.max(16, Math.min(100, termWidth() - 6)))
  const label = String(locale).startsWith('en') ? name : labels[name] || name
  write('\n' + chalk.cyan('▸ ') + chalk.bold.white(label) + (label !== name ? chalk.gray(`  ${name}`) : '') + '\n')
  if (summary) write(rows.map(row => '  ' + chalk.hex('#aab2c0')(row)).join('\n') + '\n')
}

/**
 * 工具结果块:
 *   │  每行统一用 │ 槽线对齐(不做首行 └─ 拐角,看着更干净)
 * 退出码非 0 → 琥珀色;"错误/已拒绝"开头 → 琥珀色;其余用柔和灰蓝(避免与工具头同色)。
 *
 * run_command 的结果里首行是 `$ <command>` 回显——这条信息已经出现在上方的
 * `▶ run_command $ <summary>` 工具头里,这里再印一次就是重复。所以这里把首
 * 行 `$ ...` 剥掉,同时复用它来识别退出码(退出码仍驱动错误着色)。
 *
 * @param {string} result - 工具输出文本
 * @param {(s: string) => void} [write] - 输出函数,默认写 stdout
 * @param {number} [durationMs] - 执行耗时(毫秒),有值时在结果末尾追加 ⏱ 计时行
 */
export function printToolResult(result, write = (s) => process.stdout.write(s), durationMs, { full = false, locale = 'zh-CN', width = Math.min(100, termWidth() - 6) } = {}) {
  const text = normalizeTerminalNewlines(stripAnsi(result))
  // 先把 "$ <command>\n" 这一行回显从展示里剥掉(退出码仍在第二行里识别)
  const visible = text.replace(/^\$[^\n]*\n/, '').replace(/^\(exit \d+\)\n?/, '')
  const exitMatch = text.match(/^\$[^\n]*\n\(exit (\d+)\)/)
  const exitCode = exitMatch ? Number(exitMatch[1]) : null
  const isCancelled = /命令已由用户停止|Cancelled by user/.test(text)
  const isError = exitCode !== null && exitCode !== 0
    || /^(错误|已拒绝|Error)/.test(text.trim())
  // 正文用柔和灰蓝(#94a3b8)— 不再用青色,避免与工具头同色连成一片;
  // 错误用琥珀色(#f0a020)比黄色更醒目
  const colorize = isError ? chalk.hex('#f0a020') : chalk.hex('#94a3b8')
  const zh = !String(locale).startsWith('en')
  let lines = wrapTerminalText(visible.trimEnd(), Math.max(8, width))
  const maxRows = isError ? 10 : 6
  if (!full && lines.length > maxRows) {
    const omitted = lines.length - maxRows + 1
    const hint = width < 35 ? `… +${omitted}` : zh ? `… 回显省略 ${omitted} 行 · /tools full` : `… +${omitted} lines · /tools full`
    lines = [...lines.slice(0, 3), hint, ...lines.slice(-(maxRows - 4))]
  }
  const rendered = lines.map((l) => chalk.gray('  │ ') + colorize(l)).join('\n')
  // 有耗时时在结果末尾追加 ⏱ 计时行(与结果块同缩进)
  const timingLine = (durationMs != null && Number.isFinite(durationMs))
    ? '\n' + chalk.gray('  └ ') + colorize(isCancelled ? (zh ? '已停止' : 'Stopped') : isError ? (zh ? '失败' : 'Failed') : (zh ? '完成' : 'Done'))
      + chalk.gray(` · ${formatDuration(durationMs)}${exitCode !== null ? ` · exit ${exitCode}` : ''}`)
    : ''
  write(rendered + timingLine + '\n')
}

// ──────────────────────────────────────────────
// 计划清单(update_plan)
// ──────────────────────────────────────────────
//
// 计划在终端里不能只回一句「已更新 3 步」:那等于什么也没说,用户看不到"现在到哪了"。
// 所以这里把步骤画成清单,并且**每次调用都重画全量**——计划是当前快照,不是增量日志。
//
// 槽线沿用 printToolResult 的 `  │ `,让计划块和其他工具结果在同一列里对齐。

/** 计划步骤的符号与配色(纯函数,便于单测) */
function planStepGlyph(step) {
  if (step.status === 'completed') return { mark: '✓', markColor: chalk.hex('#10b981'), text: chalk.hex('#74747e') }
  if (step.status === 'in_progress') return { mark: '▶', markColor: chalk.hex('#3b82f6'), text: chalk.white }
  return { mark: '○', markColor: chalk.hex('#55555f'), text: chalk.hex('#a5a5b0') }
}

/**
 * 渲染计划清单(纯函数,便于单测)。
 * @returns {string} 以 \n 结尾的整块文本
 */
export function renderPlan(args, { locale = 'zh-CN', width = Math.min(100, termWidth() - 6) } = {}) {
  const steps = normalizePlanSteps(args?.steps ?? args?.todos ?? args?.plan)
  if (!steps.length) return ''
  const zh = !String(locale).startsWith('en')
  const rows = []
  rows.push(chalk.bold.white(zh ? '计划' : 'Plan') + chalk.hex('#74747e')(`  ${summarizePlan(steps)}`))

  const why = String(args?.explanation ?? '').replace(/\s+/g, ' ').trim()
  if (why) {
    for (const row of wrapTerminalText(why, Math.max(16, width - 4))) {
      rows.push(chalk.hex('#74747e')('    ' + row))
    }
  }

  for (const step of steps) {
    const { mark, markColor, text } = planStepGlyph(step)
    // 首行带符号，其余行留 2 格缩进：窄终端下换行也不会跑回最左边
    const lines = wrapTerminalText(step.content, Math.max(12, width - 4))
    lines.forEach((row, i) => {
      const prefix = i === 0 ? markColor(mark) + ' ' : '  '
      rows.push(chalk.gray('  │ ') + prefix + text(row))
    })
  }
  return rows.map(row => row).join('\n') + '\n'
}

/** 打印计划清单 */
export function printPlan(args, write = (s) => process.stdout.write(s), { locale = 'zh-CN', width } = {}) {
  const block = renderPlan(args, { locale, width })
  if (block) write('\n' + block)
}

/**
 * 工具执行完之后的收尾渲染钩子(turn.js 每执行一个工具都会调一次,可选)。
 * 现在只有 update_plan 有话说;以后加工具继续在这里挂,别去改 turn.js。
 */
export function afterTool(name, args, output, { locale = 'zh-CN', write } = {}) {
  if (name !== 'update_plan') return
  // 已经失败就不用画计划了(画一份没生效的计划比不画更误导)
  if (/^错误|^Error/.test(String(output || '').trim())) return
  printPlan(args, write, { locale })
}

// ──────────────────────────────────────────────
// 杂项状态行
// ──────────────────────────────────────────────
export const printOk = (s, write = (x) => process.stdout.write(x)) => write(chalk.green(s) + '\n')
export const printWarn = (s, write = (x) => process.stdout.write(x)) => write(chalk.yellow(s) + '\n')
export const printError = (s, write = (x) => process.stdout.write(x)) => write(chalk.red(s) + '\n')
export const printDim = (s, write = (x) => process.stdout.write(x)) => write(chalk.dim(s) + '\n')

export default {
  DISPLAY_RESULT_LIMIT,
  termWidth,
  stripAnsi,
  truncateDisplay,
  formatDuration,
  printBanner,
  printHelpPanel,
  SLASH_COMMANDS,
  filterSlashCommands,
  renderSlashHintBody,
  parseKeyForSlashHint,
  renderSelectableListBody,
  parseKeyForSelectableList,
  drawInputTop,
  drawInputBottom,
  inputBottomBorder,
  startSpinner,
  createAssistantWriter,
  summarizeToolArgs,
  printToolHeader,
  printToolResult,
  renderPlan,
  printPlan,
  afterTool,
  printTurnSummary,
  renderTurnSummary,
  renderPasteEcho,
  wrapTerminalText,
  printOk,
  printWarn,
  printError,
  printDim,
}
