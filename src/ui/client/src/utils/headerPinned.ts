// 顶栏右键「固定显示」与底栏角色门控的纯逻辑。
// 抽出来的目的：
//   1. '__instance' / '__appearance' 这类特殊键只走白名单，「用户设置」永远不可隐藏；
//   2. 每次写回 configStore.ui.headerToolsHidden 都是新数组引用，才能触发 store 里的落盘 watch；
//   3. 底栏角色未就绪时不挂载 BranchSelector / RemoteRepoCard（避免 hub 先按默认 project 渲染再撤掉）。

export const HEADER_INSTANCE_KEY = '__instance'
export const HEADER_APPEARANCE_KEY = '__appearance'

const TOGGLEABLE_SPECIAL_KEYS = new Set<string>([HEADER_INSTANCE_KEY, HEADER_APPEARANCE_KEY])

export function isHeaderItemPinned(hiddenList: readonly string[] | undefined, key: string): boolean {
  if (!Array.isArray(hiddenList)) return true
  if (key === '__user-settings') return true
  return !hiddenList.includes(key)
}

/** 切换固定显示；不可切换的键（如用户设置）原样返回新数组但不改变内容 */
export function toggleHeaderItemPinned(
  hiddenList: readonly string[] | undefined,
  key: string,
): string[] {
  const current = new Set(Array.isArray(hiddenList) ? hiddenList : [])
  if (key !== '__user-settings') {
    if (current.has(key)) current.delete(key)
    else current.add(key)
  }
  return [...current]
}

export function canToggleHeaderItem(key: string): boolean {
  return key === '__user-settings' ? false : key.startsWith('__') ? TOGGLEABLE_SPECIAL_KEYS.has(key) : true
}

/** 底栏左侧是否应渲染项目级内容：角色已确认且非 hub（full 走 project 同款仓库栏） */
export function shouldRenderFooterProjectContent(role: string, roleResolved: boolean): boolean {
  return roleResolved && role !== 'hub'
}
