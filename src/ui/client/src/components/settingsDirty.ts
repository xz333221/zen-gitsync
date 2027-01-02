// 设置弹窗里「本次需要点底部保存才生效」的表单草稿是否有未保存修改。
//
// 这里只放纯函数，不依赖 Vue / Pinia —— 脏检查绑定在弹窗的 temp/init 字段上，
// 单独抽出来是为了给「无改动 → false / 改了端口 → true / 保存后基线更新 → false」
// 这条最容易被真实生效控件误报的路径写单测。

export interface SettingsDirtySnapshot {
  theme: string
  colorTheme: string
  locale: string
  startupPortMode: string
  startupPortMin: number
  startupPortMax: number
  worktreeIsolation: boolean
  notifyPageOnTaskDone: boolean
  notifyBrowserOnTaskDone: boolean
  notifySoundOnTaskDone: boolean
  userName: string
  userEmail: string
  autoSetupRemote: boolean
  pullRebase: string
  fetchPrune: boolean
  coreAutoCrlf: string
  initDefaultBranch: string
  editorAutoSave: boolean
  fileTreeAutoRefresh: boolean
}

/**
 * 当前草稿与基线逐项比较；`extraDirty` 预留给不走 temp/init 的草稿（如预设提示词）。
 */
export function hasUnsavedSettingsChanges(
  current: SettingsDirtySnapshot,
  baseline: SettingsDirtySnapshot,
  extraDirty = false
): boolean {
  if (extraDirty) return true
  for (const key of Object.keys(baseline) as Array<keyof SettingsDirtySnapshot>) {
    if (current[key] !== baseline[key]) return true
  }
  return false
}
