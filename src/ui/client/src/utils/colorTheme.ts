export const COLOR_THEMES = [
  { id: 'sky', labelKey: '@42BB9:晴空蓝' },
  { id: 'jade', labelKey: '@42BB9:翡翠绿' },
  { id: 'lavender', labelKey: '@42BB9:薰衣草紫' },
  { id: 'amber', labelKey: '@42BB9:琥珀橙' },
  { id: 'rose', labelKey: '@42BB9:樱花粉' },
  { id: 'mono', labelKey: '@42BB9:极简黑白' },
] as const

export type ColorTheme = typeof COLOR_THEMES[number]['id']
export const DEFAULT_COLOR_THEME: ColorTheme = 'sky'

export function normalizeColorTheme(value: unknown): ColorTheme {
  return COLOR_THEMES.find(option => option.id === value)?.id ?? DEFAULT_COLOR_THEME
}
