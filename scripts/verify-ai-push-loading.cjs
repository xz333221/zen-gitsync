#!/usr/bin/env node
/**
 * 「AI 提交并推送 / 一键推送」全链路不许盖全屏遮罩，loading 只能落在按钮上。
 *
 * 历史：
 *   2026-10-10 用户：「这个不要搞成全屏的，就在按钮上 loading 就行」—— 撤掉了
 *     AI 生成提交信息阶段的全屏 GlobalLoading，改由 AiQuickPushButton 自己转圈 +
 *     文案说明；当时暂存/提交阶段仍保留全屏遮罩。
 *   2026-12-24 用户：「暂存和提交操作的时候不想要全屏的 loading ... 左边有按钮，
 *     loading 放按钮上也可以吧？」—— 暂存/提交阶段的全屏遮罩也撤掉，反馈全部交给
 *     左侧「暂存 / 提交 / 推送」按钮自己的 :loading
 *     （StageButton ← gitStore.isAddingFiles，CommitButton ← gitStore.isCommiting）。
 *     推送阶段照旧由 PushProgressModal 接管，与全屏遮罩无关。
 *
 * 固化原因：纯视觉契约，tsc / build / 单测（useGlobalLoading 是 mock 的）都看不出
 * 屏幕上有没有那层遮罩，只有真的进浏览器点一下才能证明。
 *
 * 三段断言（每段都在对应阶段窗口内取样两次，防止"只闪了一下"）：
 *   A1 生成提交信息阶段没有 `.global-loading-overlay`
 *   A2 按钮自己在 loading 且主标题改成「AI 正在生成提交信息…」
 *   B1 暂存阶段没有全屏遮罩
 *   B2 左侧「暂存」按钮在转圈（.left-actions .stage-button.is-loading），AI 按钮也仍在转圈
 *   C1 提交阶段没有全屏遮罩
 *   C2 左侧「提交」按钮在转圈（.left-actions .commit-button.is-loading + aria-busy），
 *      AI 按钮也仍在转圈
 *
 * 安全性：所有接口都用 page.route 劫持，不会真的请求 AI / 改工作区。
 *
 * 用法：
 *   node scripts/verify-ai-push-loading.cjs
 *   node scripts/verify-ai-push-loading.cjs --reverse   # 反证：把暂存/提交阶段的全屏遮罩加回来应变红
 *
 * 依赖：src/ui/client/node_modules/playwright + 5544 上的 dev server。
 * 没有就 NOTE 跳过，不算失败。
 */

const path = require('path')
const fs = require('fs')

const ROOT = path.resolve(__dirname, '..')
const VITE = process.env.ZEN_BASE || 'http://127.0.0.1:5544'
const PW = path.join(ROOT, 'src/ui/client/node_modules/playwright')
const REVERSE = process.argv.includes('--reverse')
const TARGET = path.join(ROOT, 'src/ui/client/src/views/components/CommitForm.vue')

// ── 反证：在提交表单根节点里塞回一层「暂存/提交时全屏遮罩」。
// 只动源码这一段，别的都不碰。──
const REV_FROM = `<div class="card app-card" :class="{ 'is-pushing': gitStore.isPushing }">`
const REV_TO = `<div class="card app-card" :class="{ 'is-pushing': gitStore.isPushing }">
    <!-- reverse: 暂存/提交阶段全屏遮罩（仅供反证，探针跑完会还原） -->
    <div v-if="gitStore.isAddingFiles || gitStore.isCommiting" class="global-loading-overlay"></div>`

let failed = 0
function ok(n, d) { console.log(`  PASS  ${n}${d ? '  ' + d : ''}`) }
function bad(n, d) { failed++; console.log(`  FAIL  ${n}${d ? '  ' + d : ''}`) }
function note(s) { console.log(`  NOTE  ${s}`) }
const sleep = (ms) => new Promise(r => setTimeout(r, ms))

const jsonRoute = (body) => (route) => route.fulfill({
  status: 200,
  contentType: 'application/json',
  body: JSON.stringify(body),
})

const COMMON_ROUTES = [
  ['**/api/branch-status*', jsonRoute({ ahead: 0, behind: 0, hasUpstream: true, upstreamBranch: 'origin/main' })],
  ['**/api/status_porcelain*', jsonRoute({ status: ' M probe-fake.ts\n', isMergeInProgress: false })],
]
const GEN_OK_ROUTE = ['**/api/config/generate-commit-message', jsonRoute({ success: true, type: 'fix', scope: 'probe', description: 'probe commit' })]

async function openApp(browser, extraRoutes = []) {
  const page = await browser.newPage({ viewport: { width: 1600, height: 1000 } })
  const errs = []
  page.on('pageerror', e => errs.push(e.message))
  for (const [pattern, handler] of [...COMMON_ROUTES, ...extraRoutes]) {
    await page.route(pattern, handler)
  }
  await page.goto(VITE, { waitUntil: 'domcontentloaded' })
  await page.waitForFunction(
    () => (document.querySelector('#app')?.querySelectorAll('*').length || 0) > 100,
    null, { timeout: 30000 }
  )
  // 提交表单是懒挂载的（要等 userInfo 等接口落地才渲染）
  await page.waitForSelector('.one-ai-push-button', { timeout: 15000 }).catch(() => {})
  // 等按钮变成可点（数据源注入后：有变更 + 有上游 + 无冲突）
  await page.waitForFunction(() => {
    const b = document.querySelector('.one-ai-push-button')
    return !!b && !b.classList.contains('is-disabled') && b.disabled !== true
  }, null, { timeout: 15000 }).catch(() => {})
  await sleep(400)
  return { page, errs }
}

function readButtonState(page) {
  return page.evaluate(() => {
    const q = (s) => document.querySelector(s)
    const ai = q('.one-ai-push-button')
    const stage = q('.left-actions .stage-button')
    const commit = q('.left-actions .commit-button')
    const qa = q('.qa-trigger')
    return {
      overlay: !!q('.global-loading-overlay'),
      overlayText: q('.global-loading-text, .loading-text')?.textContent?.trim() ?? '',
      aiLoading: !!ai && ai.classList.contains('is-loading'),
      aiTitle: ai?.querySelector('.one-ai-push-title')?.textContent?.trim() ?? '',
      stageLoading: !!stage && stage.classList.contains('is-loading'),
      commitLoading: !!commit && commit.classList.contains('is-loading'),
      commitBusy: !!commit && (commit.classList.contains('is-committing') || commit.getAttribute('aria-busy') === 'true'),
      qaBusy: !!qa && qa.classList.contains('is-busy'),
    }
  })
}

/** A 段：生成提交信息阶段（请求挂住不返回，后续链路不会启动） */
async function measureGeneration(browser) {
  const { page, errs } = await openApp(browser, [
    ['**/api/config/generate-commit-message', () => { /* 永不 resolve */ }],
  ])
  try {
    const btn = page.locator('.one-ai-push-button')
    if (await btn.count() === 0) return { found: false, errs }
    if (await page.locator('.one-ai-push-button.is-disabled').count() > 0) {
      return { found: true, disabled: true, errs }
    }
    const idle = await readButtonState(page)

    await btn.click()
    // 鼠标挪开：不然 200ms 后 tooltip 会挂上来挡住按钮
    await page.mouse.move(20, 20)
    await sleep(1500)   // 生成窗口内（AI 请求被挂住，这个窗口不会自己结束）

    const during = await readButtonState(page)
    await sleep(1200)
    const later = await readButtonState(page)

    // 截图存证
    const shotsDir = path.resolve(__dirname, '../docs/shots')
    fs.mkdirSync(shotsDir, { recursive: true })
    const shot = path.join(shotsDir, REVERSE ? 'ai-push-loading-reverse.png' : 'ai-push-loading.png')
    await page.screenshot({ path: shot })
    await page.locator('.one-ai-push-button')
      .screenshot({ path: path.join(shotsDir, REVERSE ? 'ai-push-loading-button-reverse.png' : 'ai-push-loading-button.png') })

    return { found: true, disabled: false, idle, during, later, errs, shot }
  } finally {
    await page.close()
  }
}

/** B 段：暂存阶段（/api/add 挂住不返回 → isAddingFiles=true 持续窗口） */
async function measureAdd(browser) {
  const { page, errs } = await openApp(browser, [
    GEN_OK_ROUTE,
    ['**/api/add', () => { /* 永不 resolve */ }],
    ['**/api/add-filtered', () => { /* 永不 resolve */ }],
  ])
  try {
    const btn = page.locator('.one-ai-push-button')
    if (await btn.count() === 0) return { found: false, errs }
    if (await page.locator('.one-ai-push-button.is-disabled').count() > 0) {
      return { found: true, disabled: true, errs }
    }

    await btn.click()
    await page.mouse.move(20, 20)
    await page.waitForFunction(
      () => !!document.querySelector('.left-actions .stage-button.is-loading'),
      null, { timeout: 8000 }
    ).catch(() => {})
    await sleep(300)
    const during = await readButtonState(page)
    await sleep(1200)
    const later = await readButtonState(page)
    return { found: true, disabled: false, during, later, errs }
  } finally {
    await page.close()
  }
}

/** C 段：提交阶段（/api/add 立刻成功，/api/commit 挂住 → isCommiting=true 持续窗口） */
async function measureCommit(browser) {
  const { page, errs } = await openApp(browser, [
    GEN_OK_ROUTE,
    ['**/api/add', jsonRoute({ success: true })],
    ['**/api/add-filtered', jsonRoute({ success: true })],
    ['**/api/commit', () => { /* 永不 resolve */ }],
  ])
  try {
    const btn = page.locator('.one-ai-push-button')
    if (await btn.count() === 0) return { found: false, errs }
    if (await page.locator('.one-ai-push-button.is-disabled').count() > 0) {
      return { found: true, disabled: true, errs }
    }

    await btn.click()
    await page.mouse.move(20, 20)
    await page.waitForFunction(
      () => !!document.querySelector('.left-actions .commit-button.is-loading'),
      null, { timeout: 8000 }
    ).catch(() => {})
    await sleep(300)
    const during = await readButtonState(page)
    await sleep(1200)
    const later = await readButtonState(page)
    return { found: true, disabled: false, during, later, errs }
  } finally {
    await page.close()
  }
}

function runChecks(gen, add, commit) {
  // ── A 生成阶段（原有断言）──
  if (gen.errs && gen.errs.length) { bad('A0 页面无 JS 异常（生成阶段）', gen.errs.join(' | ')); }
  else ok('A0 页面无 JS 异常（生成阶段）')
  if (!gen.found) {
    bad('A 找得到「AI 提交并推送」按钮', '整个按钮没渲染 —— 先确认是视图/时序问题，不是功能坏了')
  } else if (gen.disabled) {
    note('按钮当前是禁用态（劫持数据源也没救回来）—— 跳过生成阶段运行时断言，请人工确认为何点不动')
  } else {
    if (gen.during.overlay || gen.later.overlay) {
      bad('A1 生成阶段没有全屏遮罩', `实测 overlay=${gen.during.overlay}/${gen.later.overlay}`
        + (gen.during.overlayText ? `，遮罩文案「${gen.during.overlayText}」` : ''))
    } else {
      ok('A1 生成阶段没有全屏遮罩')
    }
    if (!gen.during.aiLoading || !gen.later.aiLoading) {
      bad('A2 按钮自己在转圈', `is-loading=${gen.during.aiLoading}/${gen.later.aiLoading} —— 全屏撤了又不转圈就等于没有反馈`)
    } else if (gen.during.aiTitle === gen.idle.aiTitle) {
      bad('A2 按钮文案说清在干什么', `生成期间标题还是「${gen.during.aiTitle}」，和空闲时一模一样`)
    } else {
      ok('A2 按钮自己在转圈且文案已变', `${gen.idle.aiTitle} → ${gen.during.aiTitle}`)
    }
  }

  // ── B 暂存阶段（2026-12-24 新增）──
  if (add.errs && add.errs.length) { bad('B0 页面无 JS 异常（暂存阶段）', add.errs.join(' | ')); }
  else ok('B0 页面无 JS 异常（暂存阶段）')
  if (!add.found || add.disabled) {
    bad('B 暂存阶段能进入（按钮可点且 /api/add 被挂住）', add.disabled ? '按钮是禁用态' : '按钮没渲染')
  } else {
    if (add.during.overlay || add.later.overlay) {
      bad('B1 暂存阶段没有全屏遮罩', `实测 overlay=${add.during.overlay}/${add.later.overlay}`
        + (add.during.overlayText ? `，遮罩文案「${add.during.overlayText}」` : ''))
    } else {
      ok('B1 暂存阶段没有全屏遮罩')
    }
    if (!add.during.stageLoading || !add.later.stageLoading) {
      bad('B2 左侧「暂存」按钮在转圈', `stageLoading=${add.during.stageLoading}/${add.later.stageLoading}`)
    } else if (!add.during.aiLoading || !add.later.aiLoading) {
      bad('B2 左侧「暂存」按钮在转圈', `stageLoading=true 但 AI 按钮没保持 loading（${add.during.aiLoading}/${add.later.aiLoading}）`)
    } else {
      ok('B2 左侧「暂存」按钮在转圈，AI 按钮保持 loading')
    }
  }

  // ── C 提交阶段（2026-12-24 新增）──
  if (commit.errs && commit.errs.length) { bad('C0 页面无 JS 异常（提交阶段）', commit.errs.join(' | ')); }
  else ok('C0 页面无 JS 异常（提交阶段）')
  if (!commit.found || commit.disabled) {
    bad('C 提交阶段能进入（按钮可点且 /api/commit 被挂住）', commit.disabled ? '按钮是禁用态' : '按钮没渲染')
  } else {
    if (commit.during.overlay || commit.later.overlay) {
      bad('C1 提交阶段没有全屏遮罩', `实测 overlay=${commit.during.overlay}/${commit.later.overlay}`
        + (commit.during.overlayText ? `，遮罩文案「${commit.during.overlayText}」` : ''))
    } else {
      ok('C1 提交阶段没有全屏遮罩')
    }
    if (!commit.during.commitLoading || !commit.later.commitLoading || !commit.during.commitBusy) {
      bad('C2 左侧「提交」按钮在转圈', `commitLoading=${commit.during.commitLoading}/${commit.later.commitLoading} aria-busy=${commit.during.commitBusy}`)
    } else if (!commit.during.aiLoading || !commit.later.aiLoading) {
      bad('C2 左侧「提交」按钮在转圈', `commitLoading=true 但 AI 按钮没保持 loading（${commit.during.aiLoading}/${commit.later.aiLoading}）`)
    } else {
      ok('C2 左侧「提交」按钮在转圈，AI 按钮保持 loading')
    }
  }
}

async function measureAll() {
  const { chromium } = require(PW)
  const browser = await chromium.launch({ args: ['--no-proxy-server'] })
  try {
    const gen = await measureGeneration(browser)
    const add = await measureAdd(browser)
    const commit = await measureCommit(browser)
    return { gen, add, commit }
  } finally {
    await browser.close()
  }
}

;(async () => {
  console.log('── AI 提交并推送：全链路 loading 落在按钮上，不盖全屏 ──\n')

  if (REVERSE) {
    const original = fs.readFileSync(TARGET, 'utf8')
    let caught = false
    try {
      if (!original.includes(REV_FROM)) {
        note('源里没找到待改的串（结构变了？），反证未执行')
        process.exit(1)
      }
      fs.writeFileSync(TARGET, original.replace(REV_FROM, REV_TO))
      console.log('  关掉  把暂存/提交阶段的全屏遮罩加回来')
      await sleep(4000)   // 等 HMR
      const { add, commit } = await measureAll()
      const addCaught = !!(add.found && !add.disabled && add.during && add.during.overlay)
      const commitCaught = !!(commit.found && !commit.disabled && commit.during && commit.during.overlay)
      caught = addCaught && commitCaught
      console.log(caught
        ? `\n反证成立：加回全屏遮罩后 B1 / C1 变红（overlay add=${addCaught} commit=${commitCaught}）`
        : `\n反证失败：B1/C1 未同时抓到遮罩（addCaught=${addCaught} commitCaught=${commitCaught}，found add=${add.found} commit=${commit.found} disabled add=${add.disabled} commit=${commit.disabled}）`)
      process.exitCode = caught ? 0 : 1
    } finally {
      fs.writeFileSync(TARGET, original)
      console.log('已还原')
      if (!caught) process.exitCode = 1
    }
    return
  }

  let chromium
  try { ({ chromium } = require(PW)) } catch {
    note('未装 playwright，跳过运行时断言')
    return
  }
  try {
    const r = await fetch(VITE, { signal: AbortSignal.timeout(3000) })
    if (!r.ok) throw new Error('HTTP ' + r.status)
  } catch {
    note(`${VITE} 上没有 dev server，跳过（起前端：cd src/ui/client && npm run dev）`)
    return
  }

  const { gen, add, commit } = await measureAll()
  runChecks(gen, add, commit)
  if (failed) {
    console.log(`\n${failed} 条失败`)
    process.exit(1)
  }
  console.log('\n全部通过')
  console.log('截图存证：docs/shots/ai-push-loading.png')
})()
