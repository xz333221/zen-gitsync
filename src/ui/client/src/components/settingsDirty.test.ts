import { describe, expect, test } from 'vitest'
import { hasUnsavedSettingsChanges, type SettingsDirtySnapshot } from './settingsDirty'

function base(): SettingsDirtySnapshot {
  return {
    theme: 'light',
    colorTheme: 'default',
    locale: 'zh-CN',
    startupPortMode: 'sequential',
    startupPortMin: 4000,
    startupPortMax: 6000,
    worktreeIsolation: true,
    notifyPageOnTaskDone: true,
    notifyBrowserOnTaskDone: false,
    notifySoundOnTaskDone: true,
    userName: 'tester',
    userEmail: 'tester@example.com',
    autoSetupRemote: false,
    pullRebase: 'false',
    fetchPrune: false,
    coreAutoCrlf: 'true',
    initDefaultBranch: 'main',
    editorAutoSave: false,
    fileTreeAutoRefresh: true,
  }
}

describe('hasUnsavedSettingsChanges', () => {
  test('没有任何改动 → false', () => {
    expect(hasUnsavedSettingsChanges(base(), base())).toBe(false)
  })

  test('修改启动端口 → true', () => {
    const current = { ...base(), startupPortMin: 4100 }
    expect(hasUnsavedSettingsChanges(current, base())).toBe(true)
  })

  test('保存成功后基线更新为新值 → 归 false', () => {
    const current = { ...base(), startupPortMin: 4100 }
    const baseline = { ...base(), startupPortMin: 4100 }
    expect(hasUnsavedSettingsChanges(current, baseline)).toBe(false)
  })

  test('预设提示词等额外草稿脏 → true', () => {
    expect(hasUnsavedSettingsChanges(base(), base(), true)).toBe(true)
  })
})
