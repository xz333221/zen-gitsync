// WorkbenchProjectPanel.vue · 左栏项目列表「从清单移除」这一组契约。
//
// 覆盖的是**这一行的操作区**随 exists 三态怎么变 —— 它曾经整块 v-if 掉，
// 于是"目录不存在"那一行一颗按钮都没有：用户看得见这行是死的，却没有任何办法清掉它。
//   R1 exists === false -> 只给「从清单移除」，一个打开动作都不给（点了只会报"无法打开目录"）
//   R2 exists !== false -> 照旧「打开文件夹」+「打开方式」，**不出现**移除按钮
//   R3 点移除 -> 弹确认框；确认后才 emit('remove')，载荷就是那一行的 project
//   R4 点取消 -> 什么都不 emit（没有退路的动作不能一按就生效）
//   R5 .stop 仍然生效：按钮上的点击不许冒泡成"选中这一行"
//   R6 确认文案里必须出现任务条数（用户按下这颗按钮时最怕顺手清了历史）
import { describe, test, expect, vi, beforeEach } from 'vitest'
import { ElMessageBox } from 'element-plus'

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

describe('WorkbenchProjectPanel · 从清单移除', () => {
  beforeEach(() => {
    vi.mocked(ElMessageBox.confirm).mockReset()
    vi.mocked(ElMessageBox.confirm).mockResolvedValue('confirm' as any)
  })

  test('R1 目录不存在：只给移除按钮，没有任何打开动作', () => {
    const w = mountPanel([
      proj({ name: 'gone', path: 'C:\\ws\\gone', key: 'c:\\ws\\gone', exists: false, git: git({ branch: 'main' }) }),
    ])
    const row = rowOf(w, 'gone')!
    const btns = row.querySelectorAll('.proj-item__action')
    expect(btns).toHaveLength(1)
    expect(btns[0].classList.contains('proj-item__action--danger')).toBe(true)
    // 打开方式菜单（el-popover 的 reference 按钮）也不该在
    expect(row.querySelector('.el-tooltip__trigger')).toBeNull()
    // 「目录不存在」那一行仍然是唯一的事实陈述，不能被操作区挤掉
    expect(row.querySelector('.proj-chip--missing')).toBeTruthy()
  })

  test('R2 目录还在：照旧是打开文件夹 + 打开方式，没有移除按钮', () => {
    const w = mountPanel([proj({ name: 'alive' })])
    const row = rowOf(w, 'alive')!
    expect(row.querySelector('.proj-item__action--danger')).toBeNull()
    // 「打开方式」的按钮是 el-popover 的 reference，Element Plus 会把原 button 上的
    // aria-* 换成它自己那份（实测 aria-haspopup 不会被透传），所以按数量与
    // el-tooltip__trigger 这个 class 认它，不去赌属性透传。
    expect(row.querySelectorAll('.proj-item__action')).toHaveLength(2)
    expect(row.querySelector('.el-tooltip__trigger')).toBeTruthy()
  })

  test('R3 点移除：弹确认框，确认后 emit remove 且载荷就是这一行', async () => {
    const target = proj({ name: 'gone', path: 'C:\\ws\\gone', key: 'c:\\ws\\gone', exists: false })
    const w = mountPanel([target])
    const btn = rowOf(w, 'gone')!.querySelector('.proj-item__action--danger') as HTMLElement
    btn.click()
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1))
    await w.vm.$nextTick()
    const emitted = w.emitted('remove') || []
    expect(emitted).toHaveLength(1)
    expect(emitted[0][0]).toMatchObject({ path: 'C:\\ws\\gone', name: 'gone' })
  })

  test('R4 取消：什么都不 emit', async () => {
    vi.mocked(ElMessageBox.confirm).mockRejectedValue('cancel' as any)
    const w = mountPanel([proj({ name: 'gone', exists: false })])
    ;(rowOf(w, 'gone')!.querySelector('.proj-item__action--danger') as HTMLElement).click()
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1))
    await w.vm.$nextTick()
    expect(w.emitted('remove')).toBeFalsy()
  })

  test('R5 按钮上的点击不冒泡成"选中这一行"', async () => {
    const w = mountPanel([proj({ name: 'gone', exists: false })])
    ;(rowOf(w, 'gone')!.querySelector('.proj-item__action--danger') as HTMLElement).click()
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1))
    expect(w.emitted('select')).toBeFalsy()
  })

  test('R6 确认文案把"任务不会被删"和条数说出来', async () => {
    const w = mountPanel([
      proj({ name: 'gone', exists: false, stats: stats({ total: 9, done: 8, todo: 1, progress: 89 }) }),
    ])
    ;(rowOf(w, 'gone')!.querySelector('.proj-item__action--danger') as HTMLElement).click()
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1))
    const msg = String(vi.mocked(ElMessageBox.confirm).mock.calls[0][0])
    expect(msg).toContain('@WORKBENCH:移除项目')
    expect(msg).toContain('{name}')
    expect(msg).toContain('{n}')
  })

  test('R7 一个任务都没有时不谎报影响面（不出现 {n} 那句）', async () => {
    const w = mountPanel([proj({ name: 'gone', exists: false, stats: stats() })])
    ;(rowOf(w, 'gone')!.querySelector('.proj-item__action--danger') as HTMLElement).click()
    await vi.waitFor(() => expect(ElMessageBox.confirm).toHaveBeenCalledTimes(1))
    const msg = String(vi.mocked(ElMessageBox.confirm).mock.calls[0][0])
    expect(msg).not.toContain('{n}')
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
