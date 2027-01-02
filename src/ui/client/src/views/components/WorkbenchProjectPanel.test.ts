// WorkbenchProjectPanel.vue · 左栏项目列表「目录不存在的条目一律不展示」这一组契约。
//
// 2027-01-02 用户：「这些目录不存在的就不用展示了」—— 以前是留一行标「目录不存在」
// 加一颗「从清单移除」按钮让用户手动清，现在整个滤掉（见组件里的 listed）。
//   H1 exists === false -> 那一行根本不渲染（`listed` 过滤）
//   H2 exists === null（没探到）-> 照常显示：那是"不知道"，不是"不存在"
//   H3 「全部项目」那枚编号、以及汇总进度只算列出来的项目（口径在 listed，不在 visible）
//   H4 一条存在的都没有时走「尚无项目」空态（不是「没有匹配的项目」）
//   H5 目录回来了（exists 由 false 变 true，下一轮轮询带回来）-> 那一行自己出现
import { describe, test, expect } from 'vitest'

import WorkbenchProjectPanel from './WorkbenchProjectPanel.vue'
import { mountWithSetup } from '@/test-utils/mount'
import type { ProjectSummary } from '@/types/workbench'

const stats = (over: any = {}) => ({
  total: 0, todo: 0, doing: 0, done: 0, progress: 0, runningJobs: 0, lastActiveAt: null, ...over,
})

const git = (over: any = {}) => ({
  isGitRepo: true, branch: 'main', upstream: null, hasUpstream: false, detached: false,
  ahead: 0, behind: 0, changed: 0, staged: 0, unstaged: 0, untracked: 0, ...over,
})

const proj = (over: Partial<ProjectSummary> = {}): ProjectSummary => ({
  path: 'C:\\ws\\demo',
  key: 'c:\\ws\\demo',
  name: 'demo',
  source: 'recent',
  isCurrent: false,
  exists: true,
  git: git(),
  stats: stats(),
  iconUrl: null,
  ...over,
})

function mountPanel(projects: ProjectSummary[]) {
  return mountWithSetup(WorkbenchProjectPanel, {
    props: { projects, selectedKey: '', loading: false },
    global: { stubs: { SvgIcon: true, ToolInstallDialog: true } },
  })
}

/** 按项目名找到那一行的 DOM（.proj-item 里排除「全部项目」那一行） */
function rowOf(wrapper: any, name: string): HTMLElement | null {
  const rows = Array.from(wrapper.element.querySelectorAll('.proj-item')) as HTMLElement[]
  return rows.find(
    n => !n.classList.contains('proj-item--all')
      && n.querySelector('.proj-item__name')?.textContent?.trim() === name,
  ) ?? null
}

describe('WorkbenchProjectPanel · 目录不存在的项目不展示', () => {
  test('H1 exists === false 的行根本不渲染（别的一律照常）', () => {
    const w = mountPanel([
      proj({ name: 'gone', path: 'C:\\ws\\gone', key: 'c:\\ws\\gone', exists: false, git: git({ branch: 'main' }) }),
      proj({ name: 'alive', path: 'C:\\ws\\alive', key: 'c:\\ws\\alive' }),
    ])
    expect(rowOf(w, 'gone')).toBeNull()
    expect(rowOf(w, 'alive')).toBeTruthy()
    // 不存在的条目也不该再把「目录不存在」那枚 chip / 危险色按钮带回来
    expect(w.element.querySelector('.proj-chip--missing')).toBeNull()
    expect(w.element.querySelector('.proj-item__action--danger')).toBeNull()
  })

  test('H2 exists === null（没探到）照常显示：不知道 ≠ 不存在', () => {
    const w = mountPanel([proj({ name: 'unknown', exists: null })])
    expect(rowOf(w, 'unknown')).toBeTruthy()
  })

  test('H3 计数与汇总只算列出来的项目', () => {
    // 存在的那一条一个任务都没有、也没有在跑的；不存在的这条数据全都在 ——
    // 汇总若把后者算进去，下面两条「不该出现」立刻露馅。
    const w = mountPanel([
      proj({ name: 'alive', stats: stats() }),
      proj({
        name: 'gone',
        path: 'C:\\ws\\gone',
        key: 'c:\\ws\\gone',
        exists: false,
        stats: stats({ total: 9, todo: 2, doing: 3, done: 4, runningJobs: 5 }),
      }),
    ])
    const all = w.find('.proj-item--all')
    expect(all.find('.proj-item__num').text()).toBe('1')
    expect(all.find('.proj-item__running-text').exists()).toBe(false)
    expect(all.find('.proj-item__progress-text').exists()).toBe(false)
  })

  test('H4 一条存在的都没有 -> 「尚无项目」空态，不是「没有匹配的项目」', () => {
    const w = mountPanel([proj({ name: 'gone', exists: false })])
    expect(w.find('.proj-empty__title').text()).toContain('@WORKBENCH:尚无项目')
    expect(w.find('.proj-empty__clear').exists()).toBe(false)
    // 项目一条都没有时，筛选 / 搜索 / 形态切换整块不占位（口径同样是 listed）
    expect(w.find('.proj__filter-btn').exists()).toBe(false)
    expect(w.find('.proj__search').exists()).toBe(false)
    expect(w.find('.proj__mode-row').exists()).toBe(false)
  })

  test('H5 目录回来了（exists 由 false 变 true）-> 那一行自己出现', async () => {
    const gone = proj({ name: 'back', path: 'C:\\ws\\back', key: 'c:\\ws\\back', exists: false })
    const w = mountPanel([gone])
    expect(rowOf(w, 'back')).toBeNull()
    await w.setProps({ projects: [{ ...gone, exists: true }] })
    await w.vm.$nextTick()
    expect(rowOf(w, 'back')).toBeTruthy()
  })

  test('H6 目录还在的行：打开文件夹 + 打开方式两颗按钮，没有任何危险色动作', () => {
    const w = mountPanel([proj({ name: 'alive' })])
    const row = rowOf(w, 'alive')!
    expect(row.querySelector('.proj-item__action--danger')).toBeNull()
    // 「打开方式」的按钮是 el-popover 的 reference，Element Plus 会把原 button 上的
    // aria-* 换成它自己那份（实测 aria-haspopup 不会被透传），所以按数量与
    // el-tooltip__trigger 这个 class 认它，不去赌属性透传。
    expect(row.querySelectorAll('.proj-item__action')).toHaveLength(2)
    expect(row.querySelector('.el-tooltip__trigger')).toBeTruthy()
  })
})
// ── 项目图标（favicon） ────────────────────────────────────────────────
//   I1 服务端给了图标地址 -> 行上渲染 <img>，不再画文件夹图标
//   I2 没给（null）-> 退回文件夹图标
//   I3 图加载失败 -> 当场退回文件夹图标（不留破图）
//   I4 失败记的是**地址**：换了图标（新地址）要能重试，不能因为上次失败就一直不显示
describe('WorkbenchProjectPanel · 项目图标', () => {
  const rowIcon = (w: any, name: string) => {
    const row = rowOf(w, name)!
    return {
      img: row.querySelector('.proj-item__icon--img') as HTMLImageElement | null,
      folder: row.querySelector('.el-icon.proj-item__icon:not(.proj-item__icon--img)'),
    }
  }

  test('I1 有图标地址：渲染 img，src 就是服务端给的那个地址', () => {
    const w = mountPanel([
      proj({ name: 'withicon', iconUrl: '/api/workbench/project-icon?path=x&v=123' }),
    ])
    const { img, folder } = rowIcon(w, 'withicon')
    expect(img).toBeTruthy()
    expect(img!.getAttribute('src')).toBe('/api/workbench/project-icon?path=x&v=123')
    expect(folder).toBeNull()
  })

  test('I2 没有图标：退回文件夹图标，不渲染 img', () => {
    const w = mountPanel([proj({ name: 'noicon', iconUrl: null })])
    const { img, folder } = rowIcon(w, 'noicon')
    expect(img).toBeNull()
    expect(folder).toBeTruthy()
  })

  test('I3 加载失败：当场退回文件夹图标', async () => {
    const w = mountPanel([proj({ name: 'broken', iconUrl: '/api/workbench/project-icon?path=b&v=1' })])
    expect(rowIcon(w, 'broken').img).toBeTruthy()
    rowIcon(w, 'broken').img!.dispatchEvent(new Event('error'))
    await w.vm.$nextTick()
    expect(rowIcon(w, 'broken').img).toBeNull()
    expect(rowIcon(w, 'broken').folder).toBeTruthy()
  })

  test('I4 失败按地址记：项目换了图标（新地址）会重试', async () => {
    const w = mountPanel([proj({ name: 'retry', iconUrl: '/api/workbench/project-icon?path=r&v=1' })])
    rowIcon(w, 'retry').img!.dispatchEvent(new Event('error'))
    await w.vm.$nextTick()
    expect(rowIcon(w, 'retry').img).toBeNull()

    // 服务端换了图标 -> 地址里的 v 变了（真实链路里是下一轮轮询带回来的）
    await w.setProps({ projects: [proj({ name: 'retry', iconUrl: '/api/workbench/project-icon?path=r&v=2' })] })
    await w.vm.$nextTick()
    expect(rowIcon(w, 'retry').img).toBeTruthy()
  })
})

// ── 列表形态切换（简洁 / 详情） ───────────────────────────────────────
//   M1 默认简洁：不挂 is-detail；点「详情」切到详情并写入 localStorage
//   M2 读取已保存的详情偏好；再点「简洁」切回并写回 compact
describe('WorkbenchProjectPanel · 列表形态切换', () => {
  const MODE_KEY = 'wb.projListMode.v1'

  test('M1 默认简洁；点「详情」切到详情并持久化', async () => {
    localStorage.removeItem(MODE_KEY)
    const w = mountPanel([proj({ name: 'alpha' })])
    expect(w.find('.proj').classes()).not.toContain('is-detail')
    const btns = w.findAll('.proj__mode-btn')
    expect(btns).toHaveLength(2)
    expect(btns[0].attributes('aria-pressed')).toBe('true')
    await btns[1].trigger('click')
    expect(w.find('.proj').classes()).toContain('is-detail')
    expect(btns[1].attributes('aria-pressed')).toBe('true')
    expect(localStorage.getItem(MODE_KEY)).toBe('detail')
  })

  test('M2 读取已保存的详情偏好，可切回简洁', async () => {
    localStorage.setItem(MODE_KEY, 'detail')
    const w = mountPanel([proj({ name: 'beta' })])
    expect(w.find('.proj').classes()).toContain('is-detail')
    await w.findAll('.proj__mode-btn')[0].trigger('click')
    expect(w.find('.proj').classes()).not.toContain('is-detail')
    expect(localStorage.getItem(MODE_KEY)).toBe('compact')
    localStorage.removeItem(MODE_KEY)
  })

  test('M3 进度行与筛选按钮的悬停说明写清口径', () => {
    const w = mountPanel([
      proj({ name: 'gamma', stats: stats({ total: 9, todo: 2, doing: 1, done: 6, progress: 67 }) }),
    ])
    const row3 = rowOf(w, 'gamma')!.querySelector('.proj-item__row3') as HTMLElement
    expect(row3.getAttribute('title')).toBe('@WORKBENCH:共 {total} 个任务（待处理 {todo} / 进行中 {doing} / 已完成 {done}）')
    const filter = w.find('.proj__filter-btn')
    expect(filter.attributes('title')).toContain('筛选项目列表')
    const allRow = w.find('.proj-item--all .proj-item__row3')
    expect(allRow.attributes('title')).toContain('只统计项目列表里这些项目名下的任务')
  })
})
