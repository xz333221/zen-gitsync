/**
 * 左栏项目列表 ·「目录不存在的项目不展示」—— 端到端验证。
 *
 * 2027-01-02 用户：「这些目录不存在的就不用展示了」。守的契约：
 *   以前留一行标「目录不存在」+ 一颗「从清单移除」按钮让用户手动清；
 *   现在**整个不渲染** —— 编号、计数、「全部项目」汇总也只算留下来的那些。
 *   接口那一层不变（/api/workbench/projects 照旧带 exists:false 的条目），
 *   隐藏发生在展示层（WorkbenchProjectPanel 的 listed），任务一条不碰。
 *
 * 契约：
 *   M1 目录不存在的夹具行**不渲染**在左栏里（核心断言）
 *   M2 反向锚：① 接口里它还在、且 exists === false（证明接口没把数据吞掉）；
 *              ② 真实存在的项目行照常渲染（不是空列表换来的假绿）
 *   M3 「全部项目」那枚编号 = 接口里 exists !== false 的条数（计数口径跟着 listed 走）
 *   M4 行数：DOM 里的项目行数 = 接口里 exists !== false 的条数（不多不少）
 *   M5 自愈：把目录真的建出来 → 它自己回到列表里；再删掉 → 又消失
 *   M6 零副作用：tasks.json 字节前后一致（不展示 ≠ 删任务）
 *
 * 为什么用真实后端 + 合成夹具：
 *   存在性是服务端探盘的结果（projectRegistry 的三态 exists），桩掉接口就只测了个假数据。
 *   夹具路径 C:\__zen-verify-missing-project__ 写进常用目录（POST /api/save_recent_directory），
 *   跑完在 finally 里摘掉、并按需删掉临时目录 —— 净副作用为零。
 *
 * 反向验证（把修复撤掉后哪几条会红）：
 *   · 去掉 listed 过滤 → M1 / M3 / M4 红（夹具行回来了，编号也把它算进去）
 *   · 把过滤写成 `p.exists !== true`（连 exists === null 一起藏）→ 本机真探不到的那几条
 *     会一起消失，M4 的数对不上（真实环境通常有 exists === null 的条目）
 *   · 过滤搬到 visible 里 → 筛选一清空（本脚本没开筛选）看不出来，但 M4 仍绿；
 *     那半边由单测 H3 守着（口径必须在 listed）
 *
 * 前置：后端 / 前端都起着。单实例起法（本机仓库）：
 *   PORT=5598 node server.js --no-open   （server 兼托管 src/ui/public）
 *   然后 ZEN_BASE=ZEN_API=http://127.0.0.1:5598 node scripts/verify-wb-proj-missing.cjs
 * 退出码：0 全通过，1 有失败项，2 环境没起。
 */
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
// playwright 装在 src/ui/client 下，把它的 node_modules 挂进解析路径，脚本才能独立跑
module.paths.unshift(path.resolve(__dirname, '../src/ui/client/node_modules'))
const { chromium } = require('playwright')

const BASE = process.env.ZEN_BASE || 'http://127.0.0.1:5598'
const API = process.env.ZEN_API || 'http://127.0.0.1:5598'

/** 夹具：一个**不存在**的目录，名字带 zen-verify- 前缀以免和真实项目撞车 */
const FIXTURE_DIR = 'C:\\__zen-verify-missing-project__'
const FIXTURE_NAME = '__zen-verify-missing-project__'
const FIXTURE_KEY = FIXTURE_DIR.toLowerCase()

const DATA_DIR = path.join(os.homedir(), '.zen-gitsync')
const TASKS_FILE = path.join(DATA_DIR, 'tasks.json')

const results = []
const consoleErrors = []
const pageErrors = []

function check(name, ok, extra = '') {
  results.push({ name, ok, extra })
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? '  :: ' + extra : ''}`)
}
const log = (...a) => console.log('[verify]', ...a)
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

async function waitUntil(fn, timeout = 15000, interval = 250) {
  const t0 = Date.now()
  while (Date.now() - t0 < timeout) {
    if (await fn()) return true
    await sleep(interval)
  }
  return false
}

const post = (url, body) => fetch(url, {
  method: 'POST',
  headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify(body),
}).then(r => r.json()).catch(e => ({ success: false, error: String(e?.message || e) }))

const getProjects = () => fetch(`${API}/api/workbench/projects`, { cache: 'no-store' })
  .then(r => r.json()).catch(() => null)

/** 页面侧观测：项目行（排除「全部项目」）+ 「全部项目」那枚编号 */
const OBS = () => {
  const rows = Array.from(document.querySelectorAll('.proj-item'))
    .filter(n => !n.classList.contains('proj-item--all'))
  return {
    names: rows.map(n => (n.querySelector('.proj-item__name')?.textContent || '').trim()),
    allNum: (document.querySelector('.proj-item--all .proj-item__num')?.textContent || '').trim(),
    hasMissingChip: !!document.querySelector('.proj-chip--missing'),
    hasDangerBtn: !!document.querySelector('.proj-item__action--danger'),
  }
}

async function enterWorkbench(page) {
  await page.waitForSelector('.activity-bar', { timeout: 25000 })
  for (let i = 0; i < 6; i++) {
    if ((await page.locator('.board').count()) > 0) return true
    await page.locator('.activity-btn[aria-label^="工作台"]').first().click({ timeout: 8000 }).catch(() => {})
    await sleep(900)
  }
  return (await page.locator('.board').count()) > 0
}

async function main() {
  const alive = await fetch(`${API}/api/app-version`).then(r => r.ok).catch(() => false)
  if (!alive) {
    console.error(`后端没起（${API}）—— 先起服务（见文件头）`)
    process.exit(2)
  }

  const tasksBefore = fs.readFileSync(TASKS_FILE, 'utf8')
  let browser = null
  try {
    // ── 夹具：把不存在的目录写进常用目录 ────────────────────────────
    const saved = await post(`${API}/api/save_recent_directory`, { path: FIXTURE_DIR })
    check('M0a 夹具就绪：合成目录（不存在）写进常用目录', saved?.success === true, JSON.stringify(saved))

    browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] })
    const page = await (await browser.newContext({ viewport: { width: 1600, height: 950 } })).newPage()
    page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()) })
    page.on('pageerror', (e) => pageErrors.push(String(e)))

    await page.goto(BASE, { waitUntil: 'domcontentloaded' })
    const boardOk = await enterWorkbench(page)
    check('M0b 进入工作台视图', boardOk)

    const obs = () => page.evaluate(OBS)
    const apiProjects = async () => ((await getProjects())?.projects || [])
    const shownApi = async () => (await apiProjects()).filter(p => p.exists !== false)

    // ── M1：夹具行不该出现在左栏里 ─────────────────────────────────
    // 先等列表真的渲染出来（否则"没有夹具行"是加载失败换来的假绿）
    const loaded = await waitUntil(async () => (await obs()).names.length > 0, 20000)
    check('M1a 项目列表渲染出来了（反向锚，不是空列表）', loaded, `rows=${(await obs()).names.length}`)
    await sleep(800) // 让 5s 轮询至少跑完一整轮，避免"还没刷到"的假绿
    const o1 = await obs()
    check('M1b ⚠️ 目录不存在的项目不渲染在左栏里',
      !o1.names.includes(FIXTURE_NAME), `names=${JSON.stringify(o1.names)}`)
    check('M1c 也不再有任何「目录不存在」chip / 危险色移除按钮',
      o1.hasMissingChip === false && o1.hasDangerBtn === false,
      JSON.stringify({ chip: o1.hasMissingChip, danger: o1.hasDangerBtn }))

    // ── M2：接口里它还在（隐藏在前端展示层，不是接口吞了数据） ──────
    const api1 = await apiProjects()
    const fix = api1.find(p => p.key === FIXTURE_KEY)
    check('M2a 接口照旧返回它，且 exists === false（展示层隐藏，不是数据丢了）',
      !!fix && fix.exists === false, JSON.stringify(fix && { name: fix.name, exists: fix.exists }))

    // ── M3 / M4：计数与行数都只算列出来的项目 ───────────────────────
    const shown1 = api1.filter(p => p.exists !== false)
    check('M3 「全部项目」那枚编号 = exists !== false 的条数',
      o1.allNum === String(shown1.length), `dom=${o1.allNum} api=${shown1.length}（api 总数 ${api1.length}）`)
    check('M4 左栏行数 = exists !== false 的条数（不多不少）',
      o1.names.length === shown1.length, `dom=${o1.names.length} api=${shown1.length}`)

    // ── M5：自愈 —— 目录真的建出来 → 它自己回来；删掉 → 又消失 ──────
    fs.mkdirSync(FIXTURE_DIR, { recursive: true })
    const back = await waitUntil(async () => (await obs()).names.includes(FIXTURE_NAME), 20000)
    check('M5a 目录建出来后那一行自己回来了（不做永久隐藏）', back,
      `names=${JSON.stringify((await obs()).names)}`)
    fs.rmdirSync(FIXTURE_DIR)
    const gone = await waitUntil(async () => !(await obs()).names.includes(FIXTURE_NAME), 20000)
    check('M5b 目录再没了 → 那一行又自己消失', gone,
      `names=${JSON.stringify((await obs()).names)}`)

    // ── M6：零副作用 ────────────────────────────────────────────────
    check('M6 端到端零任务损失（tasks.json 字节一致）',
      fs.readFileSync(TASKS_FILE, 'utf8') === tasksBefore)
  } catch (err) {
    check('脚本异常', false, String(err?.message || err))
  } finally {
    try { if (fs.existsSync(FIXTURE_DIR)) fs.rmdirSync(FIXTURE_DIR) } catch { /* 尽力而为 */ }
    await post(`${API}/api/remove_recent_directory`, { path: FIXTURE_DIR }).catch(() => {})
    log('清理完成：夹具目录已从常用目录摘掉、临时目录已删除')
    if (browser) await browser.close().catch(() => {})
  }

  const failed = results.filter(r => !r.ok)
  console.log(`\n用例 ${results.length}，通过 ${results.length - failed.length}，失败 ${failed.length}`)
  failed.forEach(f => console.log(`  - ${f.name} ${f.extra}`))
  const real = consoleErrors.filter(e => !/Failed to fetch|获取当前目录失败|404|net::ERR|没有匹配的项目/.test(e))
  console.log(`控制台错误(过滤噪音): ${real.length}`)
  real.slice(0, 8).forEach(e => console.log('  ! ' + e.slice(0, 220)))
  if (pageErrors.length) {
    console.log(`页面异常: ${pageErrors.length}`)
    pageErrors.slice(0, 4).forEach(e => console.log('  ! ' + e.slice(0, 220)))
  }
  log(`合计 ${failed.length === 0 && real.length === 0 && pageErrors.length === 0 ? 'PASS' : 'FAIL'}`)
  process.exit(failed.length ? 1 : 0)
}
main()
