/**
 * 智能体对话里的「文件改动」清单（组件库 FileChangeList / utils/fileChange）。
 *
 * 契约（2026-11-07 起，改动清单从气泡内挪到会话末尾 + 右侧抽屉）：
 *   A 一段会话里改过文件 → 消息列表**末尾**出现「文件改动」清单（列出文件与 +/− 行数），
 *     且它确实是 `.acu-message-list-inner` 的最后一个子节点
 *   B 点一行 → 右侧抽屉打开，展示 unified diff（有 + 行、有 − 行），
 *     代码带 shiki 双主题着色（span 上有 --shiki-light）
 *   C 反向对照：只读文件（read_file）的那一轮不该多出新文件 ——
 *     清单仍是 1 个文件、不出现第二个文件行
 *   D（--reverse）把 A/C 的期望互换，应当整组报红 —— 证明断言真的在读内容
 *
 * 前置：vite dev server（5544）已启动，且组件库新 dist 已装进宿主的
 *       node_modules/zen-ai-chat-ui（改完库要重启 vite 的预打包）。
 * 用法：node scripts/verify-agent-file-changes.cjs [--reverse]
 * 退出码：0 全通过，1 有失败项。
 */
const path = require('node:path')
module.paths.unshift(path.resolve(__dirname, '../src/ui/client/node_modules'))
const { chromium } = require('playwright')

const BASE = process.env.ZEN_BASE || 'http://127.0.0.1:5544'
const REVERSE = process.argv.includes('--reverse')
const SHOT = path.resolve(__dirname, '../tmp/verify-agent-file-changes.png')
const FAKE_SESSION_ID = 'ag-verify-filechange-1'

const results = []
const pageErrors = []

function check(name, ok, extra = '') {
  results.push({ name, ok, extra })
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? '  :: ' + extra : ''}`)
}
const sleep = (ms) => new Promise(r => setTimeout(r, ms))
const norm = (s) => String(s == null ? '' : s).replace(/\s+/g, ' ').trim()

const sse = (events) => ({
  status: 200,
  headers: { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' },
  body: events.map(e => `data: ${JSON.stringify(e)}\n\n`).join(''),
})

/** 一轮：edit_file 精确替换（2 行 → 4 行，1 增 1 删）+ 一句收尾正文 */
const ROUND_EDIT = sse([
  { type: 'meta', sessionId: FAKE_SESSION_ID, isNew: true, title: '验证文件改动' },
  { type: 'attempt', attempt: 1 },
  {
    type: 'tool_call_start',
    toolCallId: 'fc-t1',
    name: 'edit_file',
    argsPreview: 'src/demo.ts',
    arguments: JSON.stringify({
      path: 'src/demo.ts',
      old_string: 'export const a = 1\nconst b = 2',
      new_string: 'export const a = 3\nconst b = 4\nconst c = 5'
    })
  },
  { type: 'tool_result', toolCallId: 'fc-t1', name: 'edit_file', result: '已替换 src/demo.ts（唯一匹配）' },
  { type: 'content', delta: '已经把 demo.ts 的常量改掉了。' },
  { type: 'done', content: '已经把 demo.ts 的常量改掉了。' },
  { type: 'turn_done', turnIndex: 0, durationMs: 1234 }
])

/** 反向对照：只读文件的一轮，任何「文件改动」清单都不该出现 */
const ROUND_READ = sse([
  { type: 'meta', sessionId: FAKE_SESSION_ID, isNew: false, title: '验证文件改动' },
  { type: 'attempt', attempt: 1 },
  {
    type: 'tool_call_start',
    toolCallId: 'fc-t2',
    name: 'read_file',
    argsPreview: 'src/demo.ts',
    arguments: JSON.stringify({ path: 'src/demo.ts' })
  },
  { type: 'tool_result', toolCallId: 'fc-t2', name: 'read_file', result: '1|export const a = 3' },
  { type: 'content', delta: '读完了。' },
  { type: 'done', content: '读完了。' },
  { type: 'turn_done', turnIndex: 1, durationMs: 900 }
])

/** 会话末尾的文件改动清单（整段会话汇总，不再是「最后一条气泡里的」那块） */
function sessionFileChanges(page) {
  return page.evaluate(() => {
    const block = document.querySelector('.acu-session-filechanges')
    if (!block) return null
    const rowEls = [...block.querySelectorAll('.acu-filechanges-row')]
    return {
      title: (block.querySelector('.acu-filechanges-title')?.textContent || '').trim(),
      count: rowEls.length,
      rows: rowEls.map(el => ({
        text: (el.textContent || '').replace(/\s+/g, ' ').trim(),
        hasPopup: el.getAttribute('aria-haspopup')
      })),
      isLastChild: block.parentElement?.lastElementChild === block
    }
  })
}

/** 右侧抽屉（点击某一行后出现） */
function drawerState(page) {
  return page.evaluate(() => {
    const drawer = document.querySelector('.acu-drawer')
    if (!drawer) return null
    const rows = [...drawer.querySelectorAll('.acu-diff-row')]
    return {
      path: (drawer.querySelector('.acu-drawer-path')?.textContent || '').trim(),
      text: (drawer.textContent || '').replace(/\s+/g, ' ').trim(),
      adds: rows.filter(r => r.classList.contains('is-add')).length,
      dels: rows.filter(r => r.classList.contains('is-del')).length,
      lineNos: drawer.querySelectorAll('.acu-diff-no').length,
      coloredSpans: drawer.querySelectorAll('.acu-diff-code span[style*="--shiki-light"]').length
    }
  })
}

async function waitFor(fn, timeout = 15000, step = 200) {
  const t0 = Date.now()
  for (;;) {
    if (await fn()) return true
    if (Date.now() - t0 > timeout) return false
    await sleep(step)
  }
}

async function sendMessage(page, text) {
  const input = page.locator('.agent-tabs .acu-input-textarea, .agent-chat-host .acu-input-textarea').first()
  await input.waitFor({ timeout: 15000 })
  await input.fill(text)
  await input.press('Enter')
}

async function main() {
  const browser = await chromium.launch({ args: ['--no-sandbox'] })
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 950 } })
  const page = await ctx.newPage()
  page.on('pageerror', (e) => pageErrors.push(String(e)))

  // 主 Agent 引擎现在是 config.json 的 agentEngine（不是 localStorage）；强制成内置 g ai。
  await page.route('**/api/config/getConfig*', async (route) => {
    const resp = await route.fetch()
    const data = await resp.json()
    await route.fulfill({ response: resp, json: { ...data, agentEngine: 'gai' } })
  })

  let round = 0
  await page.route('**/api/agent/chat', async (route) => {
    const payload = round === 0 ? ROUND_EDIT : ROUND_READ
    round += 1
    await route.fulfill(payload)
  })

  // 流式结束后 AgentView 会 loadSessions()，会话不在列表里就 newSession() 清屏（见 lessons）
  await page.route('**/api/agent/sessions*', async (route) => {
    const cwd = new URL(route.request().url()).searchParams.get('cwd') || ''
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        sessions: [{
          sessionId: FAKE_SESSION_ID,
          title: '验证文件改动',
          source: 'web',
          cwd,
          model: '',
          engine: 'gai',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }]
      })
    })
  })

  try {
    await page.goto(BASE, { waitUntil: 'domcontentloaded' })
    await page.waitForSelector('.activity-bar', { timeout: 30000 }).catch(async () => {
      await page.reload({ waitUntil: 'domcontentloaded' })
      await page.waitForSelector('.activity-bar', { timeout: 30000 })
    })
    await page.locator('.loading-container').waitFor({ state: 'detached', timeout: 30000 }).catch(() => {})

    await page.click('.agent-dock__mascot')
    await page.waitForSelector('.agent-tabs', { timeout: 15000 })
    await sleep(1000)
    // 有历史会话时欢迎页不出现，输入框照样在；直接发
    await sendMessage(page, '改一下 demo.ts')

    const appeared = await waitFor(async () => (await sessionFileChanges(page)) !== null)
    const block = await sessionFileChanges(page)

    // ── A 清单出现在会话末尾且内容对得上 ───────────────────────
    check(REVERSE ? 'A0（反证）改文件后不该出现清单' : 'A1 改文件后出现「文件改动」清单',
      REVERSE ? !appeared : appeared, `block=${JSON.stringify(block)}`)
    if (block) {
      const titleOk = block.title.includes('文件改动') && block.count === 1 && block.isLastChild
      check(REVERSE ? 'A0（反证）清单不该是会话最后一个节点' : 'A2 标题对、1 个文件、挂在消息列表末尾',
        REVERSE ? !titleOk : titleOk,
        `title=${block.title} rows=${block.count} last=${block.isLastChild}`)
      const row = block.rows[0]?.text || ''
      const rowOk = row.includes('demo.ts') && row.includes('+3') && row.includes('−2')
      check(REVERSE ? 'A0（反证）行里不该有文件名与增删行数' : 'A3 行里是文件名 + 增删行数（+3 −2）',
        REVERSE ? !rowOk : rowOk,
        `row=${row}`)
      check(REVERSE ? 'A0（反证）行不该声明打开对话抽屉' : 'A4 行声明 aria-haspopup="dialog"（点开是抽屉）',
        REVERSE ? block.rows[0]?.hasPopup !== 'dialog' : block.rows[0]?.hasPopup === 'dialog',
        `hasPopup=${block.rows[0]?.hasPopup}`)
    }

    // ── B 点一行 → 右侧抽屉里看 diff ───────────────────────────
    if (block) {
      await page.locator('.acu-session-filechanges .acu-filechanges-row').first().click()
      const opened = await waitFor(async () => (await drawerState(page)) !== null)
      // 高亮是异步的（shiki 单例 + 按需 loadLanguage）：等第一帧着色出来再断言
      if (!REVERSE) await waitFor(async () => ((await drawerState(page))?.coloredSpans || 0) > 0, 8000)
      const out = await drawerState(page)
      check(REVERSE ? 'B0（反证）点击后不该出现抽屉' : 'B1 点一行弹出右侧抽屉',
        REVERSE ? !opened : opened, `drawer=${JSON.stringify(out && { path: out.path, adds: out.adds, dels: out.dels })}`)
      if (out) {
        check(REVERSE ? 'B0（反证）抽屉里不该有 + / − 行' : 'B2 抽屉里有 unified diff（含 + 行与 − 行）',
          REVERSE ? !(out.adds > 0 && out.dels > 0) : (out.adds > 0 && out.dels > 0),
          `adds=${out.adds} dels=${out.dels}`)
        check(REVERSE ? 'B0（反证）diff 里不该有内容' : 'B3 diff 里有新写入的那行内容',
          REVERSE ? !out.text.includes('const c = 5') : out.text.includes('const c = 5'),
          `text=${norm(out.text).slice(0, 120)}`)
        check(REVERSE ? 'B0（反证）diff 不该有着色与行号' : 'B4 diff 带行号与 shiki 语法高亮',
          REVERSE ? !(out.coloredSpans > 0 && out.lineNos > 0) : (out.coloredSpans > 0 && out.lineNos > 0),
          `colored=${out.coloredSpans} lineNos=${out.lineNos}`)
      }
    }

    // 抽屉是滑入 + 淡入的，截图/断言都等它落定，否则会把「半透明动画帧」当成实现问题
    await sleep(400)
    await page.screenshot({ path: SHOT }).catch(() => {})

    // 关掉抽屉，再做只读对照（否则遮罩盖住整个页面）。
    // 用右上角的关闭按钮而不是 Esc：宿主的全局热键也会监听 Esc，
    // 这里要验的是「抽屉能关」，不是宿主的键盘绑定。
    await page.locator('.acu-drawer-close').click().catch(() => {})
    await page.waitForSelector('.acu-drawer', { state: 'detached', timeout: 5000 }).catch(() => {})
    const inputBack = await page
      .locator('.agent-tabs .acu-input-textarea, .agent-chat-host .acu-input-textarea')
      .first()
      .isVisible()
      .catch(() => false)
    check('B5 关掉抽屉后输入框还在（没有被遮罩/滚动锁困住）', inputBack, `inputBack=${inputBack}`)

    // ── B6 Esc 只关抽屉，不该把宿主的对话面板一起关掉 ───────────
    // （宿主的 dock 也监听 Esc；抽屉必须在自己这一层截住）
    await page.locator('.acu-session-filechanges .acu-filechanges-row').first().click()
    await page.waitForSelector('.acu-drawer', { timeout: 5000 }).catch(() => {})
    await page.keyboard.press('Escape')
    await page.waitForSelector('.acu-drawer', { state: 'detached', timeout: 5000 }).catch(() => {})
    const escState = await page.evaluate(() => ({
      drawer: !!document.querySelector('.acu-drawer'),
      panelVisible: (() => {
        const el = document.querySelector('.agent-dock__panel')
        if (!el) return false
        const r = el.getBoundingClientRect()
        return getComputedStyle(el).display !== 'none' && r.width > 0 && r.height > 0
      })()
    }))
    check('B6 Esc 关掉抽屉但宿主面板还在', !escState.drawer && escState.panelVisible,
      `drawer=${escState.drawer} panel=${escState.panelVisible}`)

    // ── C 反向对照：只读文件的一轮不多出文件 ───────────────────
    await sendMessage(page, '再看一眼 demo.ts')
    const readRoundDone = await waitFor(async () => {
      const text = await page.evaluate(() => {
        const rows = [...document.querySelectorAll('.acu-bubble-row.is-assistant')]
        const last = rows[rows.length - 1]
        return last ? (last.textContent || '') : ''
      })
      return text.includes('读完了')
    })
    const afterRead = await sessionFileChanges(page)
    const readKept = !!afterRead && afterRead.count === 1 && String(afterRead.rows[0]?.text || '').includes('demo.ts')
    check(REVERSE ? 'C0（反证）只读的一轮也该多出文件' : 'C1 只读文件的一轮不多出文件（仍是那 1 个）',
      REVERSE ? !readKept : readKept,
      `readRoundDone=${readRoundDone} block=${JSON.stringify(afterRead)}`)

    // 存量 pageerror：库的 MessageRail 在无布局上下文的元素上量 rect（与本功能无关，见 lessons）
    const fresh = pageErrors.filter(e => !e.includes('getBoundingClientRect is not a function'))
    check('D1 没有新引入的 pageerror', fresh.length === 0, fresh.slice(0, 2).join(' | '))
  } finally {
    await browser.close()
  }

  const failed = results.filter(r => !r.ok)
  console.log(`\n${failed.length === 0 ? '全部通过' : `${failed.length} 项失败`}（共 ${results.length} 项）`)
  console.log('截图:', SHOT)
  process.exit(failed.length === 0 ? 0 : 1)
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
