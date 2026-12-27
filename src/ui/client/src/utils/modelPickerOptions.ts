// Copyright 2026 xz333221
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// 模型下拉选项的统一口径：模型中心列表（config.models）→ 带图标/供应商的选项。
// 主 Agent 控制台的派发模型下拉与「派发设置」里的执行器模型下拉共用这一份，
// 免得两处的 logo / 供应商识别规则各写一遍（vendor 映射见 providerLogo.ts）。
import {
  modelLogoUrlForModel,
  providerLogoUrlForBaseURL,
  providerNameForBaseURL,
  type ProviderTheme,
} from './providerLogo'

export interface ModelPickerOption {
  /** 提交值 = config.models 里的 m.model */
  value: string
  /** 展示名 = m.name || m.model */
  label: string
  /** 供应商显示名（认不出为空串） */
  provider: string
  /** 供应商 logo（主图标；认不出为空串，组件退首字母方块） */
  logo: string
  /** 模型家族 logo（右下角小角标） */
  familyLogo: string
}

/**
 * 把 config.models 归一成下拉选项：去空 model、按 value 去重、保持原顺序。
 * 对缺失 baseURL / 缺字段的条目温和兜底（认不出就空串），不抛错。
 */
export function buildModelPickerOptions(
  models: unknown,
  theme: ProviderTheme = 'light'
): ModelPickerOption[] {
  if (!Array.isArray(models)) return []
  const seen = new Set<string>()
  const out: ModelPickerOption[] = []
  for (const raw of models) {
    if (!raw || typeof raw !== 'object') continue
    const m = raw as Record<string, unknown>
    const value = typeof m.model === 'string' ? m.model.trim() : ''
    if (!value || seen.has(value)) continue
    seen.add(value)
    const label = typeof m.name === 'string' && m.name.trim() ? m.name : value
    const baseURL = typeof m.baseURL === 'string' ? m.baseURL : ''
    out.push({
      value,
      label,
      provider: providerNameForBaseURL(baseURL),
      logo: providerLogoUrlForBaseURL(baseURL, theme),
      familyLogo:
        modelLogoUrlForModel(label, baseURL, theme)
        || modelLogoUrlForModel(value, baseURL, theme),
    })
  }
  return out
}
