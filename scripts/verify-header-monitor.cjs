/**
 * 顶栏 CPU / MEM 常驻指示器 —— 2026-12-31 降噪重写后的契约（对应 App.vue 的 `.header-monitor`）。
 *
 * 历史：2026-10-05 那版是「两行数字 + 两条进度条」（旧契约 H1~H3：进度条任何占用下都在、
 * 填充宽度 = 轨道 × 读数、低于阈值走绿档）。2026-12-31 用户实测后明确要求把常驻读数
 * 降噪：常态只留 16–20px 的低存在感小圆点，负载高（≥80%）才变色并展开百分比，完整
 * 详情留给 hover tooltip，点击跳系统监控视图。旧 H1~H3 的进度条契约随之作废 ——
 * 「任何时候都要有进度条」不再成立，**别再照旧版把条加回来**。
 *
 * 新契约：
 *   M1  顶栏常驻 `.header-monitor__button`（真 button，可聚焦，可点击），里面两颗
 *       `.header-monitor__item`（CPU / MEM），各自带一颗 `.header-monitor__dot`（8px 圆点）。
 *   M2  常态（CPU 8% / MEM 61%）：圆点是中性灰（--text-meta，opacity 0.55），
 *       `.header-monitor__value` 不显示（display:none 不占位），整块没有 `.is-high-load`。
 *   M3  ≥80%（CPU 85%）走 warn 档：圆点 --role-active-bar、展开的百分比走 --color-warning-dark；
 *       ≥90%（MEM 95%）走 danger 档：圆点 --role-error-bar、百分比走 --color-danger-dark。
 *       （圆点是实心色块走 --role-*-bar，文字走 --color-*-dark 主题翻转档。）
 *   M4  aria-label 常态也带 CPU / 内存读数（读屏用户不用 hover 就能听到水位）。
 *   M5  hover 的 tooltip 保留完整详情：CPU 型号 / 核数 / 内存 / 空闲 四行。
 *   M6  点击按钮 → 切到系统监控视图（activeView = 'monitor'，`.monitor-view` 出现）。
 *
 * ⚠️ 本脚本没有 `--reverse`：每一条都是"新元素在不在 / 颜色对不对"，旧版源码改源才
 *   能反向；元素不在时 waitForSelector 直接超时失败，天然会红，不需要稻草人。
 */
const path = require('node:path')
const os = require('node:os')
const fs = require('node:fs')
module.paths.unshift(path.resolve(__dirname, '../src/ui/client/node_modules'))
const { chromium } = require('playwright')

const BASE = process.env.ZEN_BASE || 'http://127.0.0.1:5544'
const SHOT_DIR = process.env.ZEN_SHOT_DIR || path.join(os.tmpdir(), 'zen-header-monitor')

const results = []
const check = (name, ok, extra = '') => {
  results.push({ name, ok })
  console.log(`${ok ? '  PASS' : '  FAIL'}  ${name}${extra ? '  :: ' + extra : ''}`)
}

/** 本机没有 playwright 自带 chromium 时退回系统 Edge / Chrome（与其它 verify 脚本一致） */
async function launchBrowser() {
  const attempts = [
    ['chromium', {}],
    ['msedge', { channel: 'msedge' }],
    ['chrome', { channel: 'chrome' }],
  ]
  const errors = []
  for (const [name, opts] of attempts) {
    try {
      const b = await chromium.launch({ headless: true, args: ['--no-sandbox'], ...opts })
      console.log('[verify] 浏览器:', name)
      return b
    } catch (e) {
      errors.push(`${name}: ${String(e.message || e).split('\n')[0]}`)
    }
  }
  throw new Error('没有可用的浏览器:\n  ' + errors.join('\n  '))
}

// 主题会改变中性文字和角色色实际色值，按当前主题的语义令牌逐项比对。
const readHeader = (page) =>
  page.evaluate(() => {
    const sample = document.createElement('span')
    document.body.appendChild(sample)
    const resolveColor = (token) => {
      sample.style.color = 'var(' + token + ')'
      return getComputedStyle(sample).color
    }
    sample.style.color = 'var(--text-meta)'
    const colors = {
      meta: getComputedStyle(sample).color,
      normal: resolveColor('--text-primary'),
      amber: resolveColor('--role-active-bar'),
      red: resolveColor('--role-error-bar'),
      warningInk: resolveColor('--color-warning-dark'),
      dangerInk: resolveColor('--color-danger-dark'),
    }
    sample.remove()
    const btn = document.querySelector('.header-monitor__button')
    const items = [...document.querySelectorAll('.header-monitor__item')]
    return {
      hasButton: !!btn,
      buttonClass: btn ? btn.className : '',
      ariaLabel: btn ? btn.getAttribute('aria-label') || '' : '',
      colors,
      items: items.map((it) => {
        const dot = it.querySelector('.header-monitor__dot')
        const value = it.querySelector('.header-monitor__value')
        const dotCs = dot ? getComputedStyle(dot) : null
        const valueCs = value ? getComputedStyle(value) : null
        return {
          label: (it.querySelector('.header-monitor__label')?.textContent || '').trim(),
          className: it.className,
          hasDot: !!dot,
          dotW: dot ? dot.getBoundingClientRect().width : 0,
          dotH: dot ? dot.getBoundingClientRect().height : 0,
          dotBg: dotCs ? dotCs.backgroundColor : null,
          dotOpacity: dotCs ? parseFloat(dotCs.opacity) : null,
          valueText: (value?.textContent || '').trim(),
          percent: parseFloat(value?.textContent ?? ''),
          valueDisplay: valueCs ? valueCs.display : null,
          valueColor: valueCs ? valueCs.color : null,
        }
      }),
    }
  })

const stubMonitor = (page, { cpu, mem }) =>
  page.route('**/api/monitor/system', (route) =>
    route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify({
        success: true,
        data: {
          cpu: { model: 'stub-cpu-model', cores: 8, usage: cpu, loadAvg: [0, 0, 0] },
          memory: { total: 16e9, used: (mem / 100) * 16e9, free: (1 - mem / 100) * 16e9, usagePercent: mem },
          disks: null,
          system: { platform: 'win32', arch: 'x64', hostname: 'stub', uptime: 3600, nodeVersion: 'v0' },
          timestamp: Date.now(),
        },
      }),
    }),
  )

;(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  const browser = await launchBrowser()

  // ── 场景 1：真实读数（可能是任意一档）──
  const page = await browser.newPage({ viewport: { width: 1440, height: 300 } })
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page.waitForSelector('.main-header:has(.appearance-trigger:enabled) .header-monitor__button', { timeout: 60000 })
  await page.waitForTimeout(1200)
  const real = await readHeader(page)
  console.log('── 场景 1：真实读数 ──')
  check('real · 顶栏有 .header-monitor__button', real.hasButton)
  check('real · CPU / MEM 两颗读数都在', real.items.length === 2, `count=${real.items.length}`)
  check('real · 读数是 CPU / MEM', real.items[0]?.label === 'CPU' && real.items[1]?.label === 'MEM',
    real.items.map((d) => d.label).join('/'))
  check('real · aria-label 带 CPU 与内存读数',
    /CPU\s*\d+%/.test(real.ariaLabel) && /内存占用\s*\d+%/.test(real.ariaLabel), real.ariaLabel)
  for (const d of real.items) {
    check(`real · ${d.label} 有 8px 圆点`, d.hasDot && Math.round(d.dotW) === 8 && Math.round(d.dotH) === 8,
      `${d.dotW}x${d.dotH}`)
    check(`real · ${d.label} 不渲染旧版进度条`, !(d.dotW === 0))
  }
  check('real · 不再有旧版进度条元素（.header-monitor__bar/.header-monitor__fill）',
    (await page.locator('.header-monitor__bar, .header-monitor__fill').count()) === 0)
  await page.screenshot({ path: path.join(SHOT_DIR, 'real.png'), clip: { x: 900, y: 0, width: 540, height: 60 } })

  // ── 场景 2：常态（CPU 8% / MEM 61%）── 低存在感：灰点 + 读数隐藏 + 无高负载态
  const page2 = await browser.newPage({ viewport: { width: 1440, height: 300 } })
  await stubMonitor(page2, { cpu: 8, mem: 61 })
  await page2.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page2.waitForSelector('.main-header:has(.appearance-trigger:enabled) .header-monitor__button', { timeout: 60000 })
  await page2.waitForTimeout(1200)
  const low = await readHeader(page2)
  console.log('── 场景 2：常态 stub（8% / 61%）──')
  check('low · 两颗读数都在', low.items.length === 2, `count=${low.items.length}`)
  check('low · aria-label 带 CPU 8% 与内存 61%',
    low.ariaLabel.includes('CPU 8%') && low.ariaLabel.includes('内存占用 61%'), low.ariaLabel)
  check('low · 整块不是高负载态', !String(low.buttonClass).includes('is-high-load'), low.buttonClass)
  for (const d of low.items) {
    check(`low · ${d.label} 圆点是中性灰（--text-meta）`, d.dotBg === low.colors.meta, `${d.dotBg} vs ${low.colors.meta}`)
    check(`low · ${d.label} 圆点压暗（opacity 0.55）`, Math.abs((d.dotOpacity ?? 0) - 0.55) < 0.02, String(d.dotOpacity))
    check(`low · ${d.label} 百分比读数隐藏（不占位）`, d.valueDisplay === 'none', String(d.valueDisplay))
    check(`low · ${d.label} 不挂 warn/danger 类`,
      !String(d.className).includes('is-warn') && !String(d.className).includes('is-danger'), d.className)
  }
  await page2.screenshot({ path: path.join(SHOT_DIR, 'low.png'), clip: { x: 900, y: 0, width: 540, height: 60 } })

  // ── 场景 3：越阈值（CPU 85% 走 warn / MEM 95% 走 danger）── 变色 + 展开读数 + hover 详情 + 点击跳转
  const page3 = await browser.newPage({ viewport: { width: 1440, height: 600 } })
  await stubMonitor(page3, { cpu: 85, mem: 95 })
  await page3.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page3.waitForSelector('.main-header:has(.appearance-trigger:enabled) .header-monitor__button', { timeout: 60000 })
  await page3.waitForTimeout(1200)
  const high = await readHeader(page3)
  console.log('── 场景 3：越阈值 stub（85% / 95%）──')
  check('high · 两颗读数都在', high.items.length === 2, `count=${high.items.length}`)
  check('high · 整块进入高负载态', String(high.buttonClass).includes('is-high-load'), high.buttonClass)

  const [cpu, mem] = high.items
  check('high · CPU 82~89% 走 warn 档类', String(cpu?.className).includes('is-warn'), cpu?.className)
  check('high · CPU 圆点走 --role-active-bar', cpu?.dotBg === high.colors.amber, `${cpu?.dotBg} vs ${high.colors.amber}`)
  check('high · CPU 圆点恢复不透明', cpu?.dotOpacity === 1, String(cpu?.dotOpacity))
  check('high · CPU 读数展开且为 85%', cpu?.valueDisplay !== 'none' && cpu?.percent === 85,
    `display=${cpu?.valueDisplay} text=${cpu?.valueText}`)
  check('high · CPU 读数文字走 --color-warning-dark', cpu?.valueColor === high.colors.warningInk,
    `${cpu?.valueColor} vs ${high.colors.warningInk}`)

  check('high · MEM 95% 走 danger 档类', String(mem?.className).includes('is-danger'), mem?.className)
  check('high · MEM 圆点走 --role-error-bar', mem?.dotBg === high.colors.red, `${mem?.dotBg} vs ${high.colors.red}`)
  check('high · MEM 读数展开且为 95%', mem?.valueDisplay !== 'none' && mem?.percent === 95,
    `display=${mem?.valueDisplay} text=${mem?.valueText}`)
  check('high · MEM 读数文字走 --color-danger-dark', mem?.valueColor === high.colors.dangerInk,
    `${mem?.valueColor} vs ${high.colors.dangerInk}`)

  // M4：高负载态 aria-label 同样带读数
  check('high · aria-label 带 CPU 85% 与内存 95%',
    high.ariaLabel.includes('CPU 85%') && high.ariaLabel.includes('内存占用 95%'), high.ariaLabel)

  // M5：hover 的 tooltip 保留完整详情（CPU 型号 / 核数 / 内存 / 空闲）
  await page3.hover('.header-monitor__button')
  let tipText = ''
  try {
    await page3.waitForSelector('.header-monitor__tooltip', { timeout: 4000 })
    tipText = (await page3.locator('.header-monitor__tooltip').innerText()).replace(/\s+/g, ' ').trim()
  } catch { /* 下面断言报红 */ }
  check('high · hover tooltip 出现', !!tipText)
  check('high · tooltip 带 CPU 型号与核数', tipText.includes('stub-cpu-model') && tipText.includes('8'), tipText)
  check('high · tooltip 带内存与空闲详情', tipText.includes('内存') && tipText.includes('空闲'), tipText)
  await page3.screenshot({ path: path.join(SHOT_DIR, 'high.png'), clip: { x: 900, y: 0, width: 540, height: 60 } })

  // M6：点击按钮 → 切到系统监控视图（桩掉 ports，避免依赖真实 netstat/后端）
  await page3.route('**/api/monitor/ports**', (route) =>
    route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify({ success: true, data: [] }) }),
  )
  await page3.click('.header-monitor__button')
  let jumped = false
  try {
    await page3.waitForSelector('.monitor-view, .monitor-pane', { timeout: 5000 })
    jumped = true
  } catch { /* 报红 */ }
  check('high · 点击顶栏监控指示器跳到系统监控视图', jumped)

  await browser.close()
  const bad = results.filter((r) => !r.ok).length
  console.log(`\n用例 ${results.length}，通过 ${results.length - bad}，失败 ${bad}`)
  console.log(`截图: ${SHOT_DIR}`)
  process.exit(bad === 0 ? 0 : 1)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
