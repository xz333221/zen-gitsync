/**
 * 顶栏 CPU / MEM 告警指示器 —— 2027-01-02「常态不渲染」契约(对应 App.vue 的 `.header-monitor`)。
 *
 * 历史:
 *   2026-10-05  两行数字 + 两条进度条(旧契约 H1~H3,已作废)
 *   2026-12-31  降噪成两颗 8px 小圆点(常态也在)
 *   2027-01-02  用户反馈「置灰的话,就可以不用展示了」—— 常态(CPU、内存都 <80%)
 *               整块 v-if 不渲染、不占位;只有真的高了(≥80%)才把高负载的那一颗
 *               连同百分比读数显示出来。**别再照旧版把灰点常驻加回来**。
 *
 * 契约:
 *   M0  常态(CPU 8% / MEM 61%):顶栏不存在 `.header-monitor` / `.header-monitor__button`
 *       —— 是「不渲染」而不是 display:none(不能留隐藏占位)。
 *   M1  单个高负载(CPU 85% / MEM 61%):只显示 CPU 一项(is-warn),MEM 不出现
 *       (它没到阈值,不该跟着出来)。
 *   M2  两个都高(CPU 85% / MEM 95%):CPU is-warn(圆点 --role-active-bar,
 *       读数 --color-warning-dark);MEM is-danger(圆点 --role-error-bar,
 *       读数 --color-danger-dark)。百分比读数直接显示(不折叠、不占位隐藏)。
 *   M3  显示时 aria-label 带 CPU / 内存读数。
 *   M4  hover 的 tooltip 保留完整详情:CPU 型号 / 核数 / 内存 / 空闲 四行。
 *   M5  点击按钮 → 切到系统监控视图(activeView = 'monitor',`.monitor-view` 出现)。
 *
 * 本脚本没有 `--reverse`:每条都是「该在的在、该没的没」,旧源码跑必然红。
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

/** 本机没有 playwright 自带 chromium 时退回系统 Edge / Chrome(与其它 verify 脚本一致) */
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

// 主题会改变中性文字和角色色实际色值,按当前主题的语义令牌逐项比对。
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
      amber: resolveColor('--role-active-bar'),
      red: resolveColor('--role-error-bar'),
      warningInk: resolveColor('--color-warning-dark'),
      dangerInk: resolveColor('--color-danger-dark'),
    }
    sample.remove()
    const btn = document.querySelector('.header-monitor__button')
    const items = [...document.querySelectorAll('.header-monitor__item')]
    return {
      hasMonitor: !!document.querySelector('.header-monitor'),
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

/** 等 header 的监控轮询落地(拿到过一次 /api/monitor/system 响应 + 给 Vue 一点渲染时间) */
async function waitMonitorSettled(page) {
  await page.waitForSelector('.main-header:has(.appearance-trigger:enabled)', { timeout: 60000 })
  await page.waitForResponse((r) => r.url().includes('/api/monitor/system'), { timeout: 30000 }).catch(() => {})
  await page.waitForTimeout(1000)
}

;(async () => {
  fs.mkdirSync(SHOT_DIR, { recursive: true })
  const browser = await launchBrowser()

  // ── 场景 1:真实读数(可能是任意一档)── 显示与否必须跟「页面自己拿到的那份读数」一致
  // CPU 是瞬时采样,不能事后另 fetch 一次来比(那是另一个时刻的值)。所以这里把页面
  // 轮询拿到的 /api/monitor/system 响应记下来,拿最后一条当期望值去对渲染结果。
  const page = await browser.newPage({ viewport: { width: 1440, height: 300 } })
  const samples = []
  await page.route('**/api/monitor/system', async (route) => {
    try {
      const res = await route.fetch()
      const json = await res.json().catch(() => ({}))
      const d = json?.data
      if (d) samples.push({ cpu: d.cpu.usage, mem: d.memory.usagePercent })
      await route.fulfill({ response: res, json })
    } catch {
      await route.continue().catch(() => {})
    }
  })
  await page.goto(BASE, { waitUntil: 'domcontentloaded' })
  await waitMonitorSettled(page)
  let real = null
  let realSys = null
  for (let i = 0; i < 5; i++) {
    await page.waitForTimeout(500)
    const before = samples.length
    real = await readHeader(page)
    realSys = samples[samples.length - 1] || null
    await page.waitForTimeout(100)
    if (samples.length === before && realSys) break // 读的过程中没来新样本 = 渲染与样本对齐
  }
  console.log('── 场景 1:真实读数 ──', realSys ? `CPU ${realSys.cpu}% / MEM ${realSys.mem}%` : '接口没值')
  if (realSys && real) {
    const cpuHigh = realSys.cpu >= 80
    const memHigh = realSys.mem >= 80
    const expectHigh = cpuHigh || memHigh
    check('real · 常态不渲染、高负载才出现(与页面拿到的读数一致)',
      real.hasButton === expectHigh, `cpu=${realSys.cpu.toFixed(1)} mem=${realSys.mem.toFixed(1)} hasButton=${real.hasButton}`)
    if (expectHigh) {
      check('real · 高负载项在、未高负载项不出现',
        real.items.length === (cpuHigh ? 1 : 0) + (memHigh ? 1 : 0),
        real.items.map((d) => d.label).join('/'))
    } else {
      check('real · 常态下连 .header-monitor 容器都不在(不占位)', !real.hasMonitor)
    }
  } else {
    check('real · 页面拿到过 /api/monitor/system 读数', false)
  }
  check('real · 不再有旧版进度条元素(.header-monitor__bar/.header-monitor__fill)',
    (await page.locator('.header-monitor__bar, .header-monitor__fill').count()) === 0)
  await page.screenshot({ path: path.join(SHOT_DIR, 'real.png'), clip: { x: 900, y: 0, width: 540, height: 60 } })

  // ── 场景 2:常态(CPU 8% / MEM 61%)── 整块不渲染、不占位
  const page2 = await browser.newPage({ viewport: { width: 1440, height: 300 } })
  await stubMonitor(page2, { cpu: 8, mem: 61 })
  await page2.goto(BASE, { waitUntil: 'domcontentloaded' })
  await waitMonitorSettled(page2)
  const low = await readHeader(page2)
  console.log('── 场景 2:常态 stub(8% / 61%)──')
  check('low · 顶栏没有 .header-monitor 容器', !low.hasMonitor)
  check('low · 顶栏没有 .header-monitor__button', !low.hasButton)
  check('low · 没有任何 .header-monitor__item 残留', low.items.length === 0, `count=${low.items.length}`)
  await page2.screenshot({ path: path.join(SHOT_DIR, 'low.png'), clip: { x: 900, y: 0, width: 540, height: 60 } })

  // ── 场景 3:只高一个(CPU 85% / MEM 61%)── 只显示 CPU 一颗,MEM 不跟着出来
  const page3a = await browser.newPage({ viewport: { width: 1440, height: 300 } })
  await stubMonitor(page3a, { cpu: 85, mem: 61 })
  await page3a.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page3a.waitForSelector('.main-header:has(.appearance-trigger:enabled) .header-monitor__button', { timeout: 60000 })
  await page3a.waitForTimeout(1200)
  const onlyCpu = await readHeader(page3a)
  console.log('── 场景 3:单高 stub(85% / 61%)──')
  check('onlycpu · 只显示一颗', onlyCpu.items.length === 1, `count=${onlyCpu.items.length} ${onlyCpu.items.map((d) => d.label).join('/')}`)
  check('onlycpu · 显示的是 CPU 且走 warn 档', onlyCpu.items[0]?.label === 'CPU' && String(onlyCpu.items[0]?.className).includes('is-warn'),
    onlyCpu.items[0]?.label + ' / ' + onlyCpu.items[0]?.className)
  check('onlycpu · CPU 读数展开且为 85%', onlyCpu.items[0]?.valueDisplay !== 'none' && onlyCpu.items[0]?.percent === 85,
    `display=${onlyCpu.items[0]?.valueDisplay} text=${onlyCpu.items[0]?.valueText}`)
  check('onlycpu · 页面上没有 MEM 项', (await page3a.locator('.header-monitor__item--mem').count()) === 0)
  await page3a.screenshot({ path: path.join(SHOT_DIR, 'onlycpu.png'), clip: { x: 900, y: 0, width: 540, height: 60 } })
  await page3a.close()

  // ── 场景 4:两个都越阈值(CPU 85% 走 warn / MEM 95% 走 danger)── 颜色 + 读数 + tooltip + 点击跳转
  const page3 = await browser.newPage({ viewport: { width: 1440, height: 600 } })
  await stubMonitor(page3, { cpu: 85, mem: 95 })
  await page3.goto(BASE, { waitUntil: 'domcontentloaded' })
  await page3.waitForSelector('.main-header:has(.appearance-trigger:enabled) .header-monitor__button', { timeout: 60000 })
  await page3.waitForTimeout(1200)
  const high = await readHeader(page3)
  console.log('── 场景 4:双越阈值 stub(85% / 95%)──')
  check('high · 两颗读数都在', high.items.length === 2, `count=${high.items.length}`)
  check('high · 整块进入高负载态', String(high.buttonClass).includes('is-high-load'), high.buttonClass)

  const [cpu, mem] = high.items
  check('high · CPU 走 warn 档类', String(cpu?.className).includes('is-warn'), cpu?.className)
  check('high · CPU 圆点走 --role-active-bar', cpu?.dotBg === high.colors.amber, `${cpu?.dotBg} vs ${high.colors.amber}`)
  check('high · CPU 圆点不透明', cpu?.dotOpacity === 1, String(cpu?.dotOpacity))
  check('high · CPU 有 8px 圆点', cpu?.hasDot && Math.round(cpu?.dotW) === 8 && Math.round(cpu?.dotH) === 8, `${cpu?.dotW}x${cpu?.dotH}`)
  check('high · CPU 读数显示且为 85%', cpu?.valueDisplay !== 'none' && cpu?.percent === 85,
    `display=${cpu?.valueDisplay} text=${cpu?.valueText}`)
  check('high · CPU 读数文字走 --color-warning-dark', cpu?.valueColor === high.colors.warningInk,
    `${cpu?.valueColor} vs ${high.colors.warningInk}`)

  check('high · MEM 95% 走 danger 档类', String(mem?.className).includes('is-danger'), mem?.className)
  check('high · MEM 圆点走 --role-error-bar', mem?.dotBg === high.colors.red, `${mem?.dotBg} vs ${high.colors.red}`)
  check('high · MEM 读数显示且为 95%', mem?.valueDisplay !== 'none' && mem?.percent === 95,
    `display=${mem?.valueDisplay} text=${mem?.valueText}`)
  check('high · MEM 读数文字走 --color-danger-dark', mem?.valueColor === high.colors.dangerInk,
    `${mem?.valueColor} vs ${high.colors.dangerInk}`)

  // M3:显示时 aria-label 带读数
  check('high · aria-label 带 CPU 85% 与内存 95%',
    high.ariaLabel.includes('CPU 85%') && high.ariaLabel.includes('内存占用 95%'), high.ariaLabel)

  // M4:hover 的 tooltip 保留完整详情(CPU 型号 / 核数 / 内存 / 空闲)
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

  // M5:点击按钮 → 切到系统监控视图(桩掉 ports,避免依赖真实 netstat/后端)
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
  console.log(`\n用例 ${results.length},通过 ${results.length - bad},失败 ${bad}`)
  console.log(`截图: ${SHOT_DIR}`)
  process.exit(bad === 0 ? 0 : 1)
})().catch((e) => {
  console.error(e)
  process.exit(1)
})
