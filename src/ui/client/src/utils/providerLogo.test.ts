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
import { describe, test, expect } from 'vitest'

import {
  modelIconName,
  modelLogoUrlForModel,
  providerIconName,
  providerLogoUrl,
  providerLogoUrlForBaseURL,
  providerNameForBaseURL,
} from './providerLogo'

describe('providerIconName', () => {
  test('按域名认服务商，与 ai-model-form 表单里的名单一致', () => {
    expect(providerIconName('https://api.commandcode.ai/provider/v1')).toBe('commandcode')
    expect(providerIconName('https://ark.cn-beijing.volces.com/api/coding/v3')).toBe('volcengine-color')
    expect(providerIconName('https://api.deepseek.com/v1')).toBe('deepseek-color')
    expect(providerIconName('https://api.minimaxi.com/v1')).toBe('minimax-color')
    expect(providerIconName('http://localhost:11434/v1')).toBe('ollama')
    // OpenDesign 的数据面在 amr-link 子域，主域名 open-design.ai 是 SPA（不该被认成服务商）
    expect(providerIconName('https://amr-link.open-design.ai/v1')).toBe('opendesign')
    // 百度千帆 Token Plan：同域下专属路径，按域名认出来即可
    expect(providerIconName('https://qianfan.baidubce.com/v2/tokenplan/personal')).toBe('baidu-color')
    // 阿里云百炼：按量 dashscope 仍是 Qwen 标；两套订阅套餐用百炼官方标
    expect(providerIconName('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('qwen-color')
    expect(providerIconName('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('bailian-color')
    expect(providerIconName('https://coding.dashscope.aliyuncs.com/v1')).toBe('bailian-color')
    // 百炼 Token Plan 团队版：{WorkspaceId}.cn-beijing.maas.aliyuncs.com
    expect(providerIconName('https://ws123.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('bailian-color')
    // Agnes 两套：国际版 apihub 子域 / 国内版 .cn 域名
    expect(providerIconName('https://apihub.agnes-ai.com/v1')).toBe('agnes')
    expect(providerIconName('https://api.agnes-ai.cn/v1')).toBe('agnes-cn')
    // Kimi 的彩色标在白底上几乎不可见 → 用单色标，按主题取黑 / 白版
    expect(providerIconName('https://api.moonshot.cn/v1')).toBe('kimi')
  })

  test('同一域名下的不同路径都认（火山两套套餐）', () => {
    expect(providerIconName('https://ark.cn-beijing.volces.com/api/plan/v3')).toBe('volcengine-color')
    expect(providerIconName('https://ark.cn-beijing.volces.com/api/v3')).toBe('volcengine-color')
  })

  test('尾斜杠 / 大小写不影响；认不出的返回空串', () => {
    expect(providerIconName('https://API.DeepSeek.com/v1/')).toBe('deepseek-color')
    expect(providerIconName('https://example.com/v1')).toBe('')
    expect(providerIconName('not a url')).toBe('')
    expect(providerIconName('')).toBe('')
    expect(providerIconName(undefined)).toBe('')
  })
})

describe('providerLogoUrl', () => {
  test('彩色图标固定用 dark/ 目录，不随主题变', () => {
    const dark = providerLogoUrl('volcengine-color', 'dark')
    const light = providerLogoUrl('volcengine-color', 'light')
    expect(dark).toBe(light)
    expect(dark).toContain('/dark/volcengine-color.png')
  })

  test('单色图标按主题切换目录', () => {
    expect(providerLogoUrl('openai', 'light')).toContain('/light/openai.png')
    expect(providerLogoUrl('openai', 'dark')).toContain('/dark/openai.png')
    // Kimi 用组件库内置头像标（data URI），深浅主题同一张，且自带底色；
    // viewBox 裁到方块本身（去掉头像画布的白边），否则模型片里只有 ~9px
    expect(providerLogoUrl('kimi', 'light')).toBe(providerLogoUrl('kimi', 'dark'))
    expect(providerLogoUrl('kimi', 'light').startsWith('data:image/svg+xml')).toBe(true)
    expect(providerLogoUrl('kimi', 'light')).toContain("viewBox='11 11 42 42'")
    // 白底矩形已去掉，圆角外应透明（深色工具条上不会多一块白方块）
    expect(providerLogoUrl('kimi', 'light')).not.toContain('fill=%23ffffff')
  })

  test('图标名为空返回空串', () => {
    expect(providerLogoUrl('', 'dark')).toBe('')
    expect(providerLogoUrl(undefined, 'dark')).toBe('')
  })

  test('图标包里没有的品牌走内联 SVG，且 fill 跟主题翻转', () => {
    // OpenDesign：CDN 上 dark|light/opendesign.png 都是 404，只能内联
    const dark = providerLogoUrl('opendesign', 'dark')
    const light = providerLogoUrl('opendesign', 'light')
    expect(dark.startsWith('data:image/svg+xml,')).toBe(true)
    expect(light.startsWith('data:image/svg+xml,')).toBe(true)
    // 深色主题用浅色字形、浅色主题用深色字形，否则图标会融进背景
    expect(decodeURIComponent(dark)).toContain('#E8E6E1')
    expect(decodeURIComponent(light)).toContain('#26251E')
  })

  test('Agnes：国际版用内联蓝色标（官网图在本机不可达），国内版按主题出黑色 / 反色', () => {
    const darkAgnes = providerLogoUrl('agnes', 'dark')
    const lightAgnes = providerLogoUrl('agnes', 'light')
    expect(darkAgnes.startsWith('data:image/png;base64,')).toBe(true)
    expect(lightAgnes).toBe(darkAgnes)

    // 国内版黑标：浅色主题原图、深色主题反色版，两张都是内联 PNG 且内容不同
    const dark = providerLogoUrl('agnes-cn', 'dark')
    const light = providerLogoUrl('agnes-cn', 'light')
    expect(dark.startsWith('data:image/png;base64,')).toBe(true)
    expect(light.startsWith('data:image/png;base64,')).toBe(true)
    expect(dark).not.toBe(light)
  })
})

describe('providerLogoUrlForBaseURL', () => {
  test('一步到位：baseURL + 主题 → 图片地址', () => {
    expect(providerLogoUrlForBaseURL('https://api.commandcode.ai/provider/v1', 'dark')).toContain(
      '/dark/commandcode.png'
    )
    expect(providerLogoUrlForBaseURL('https://example.com/v1', 'dark')).toBe('')
  })
})

describe('modelIconName / modelLogoUrlForModel', () => {
  test('按模型名认模型家族，支持前后缀与中文套餐说明', () => {
    expect(modelIconName('deepseek-v4.1-flash-1214(百炼 Token Plan)')).toBe('deepseek-color')
    expect(modelIconName('Pro/deepseek-v3')).toBe('deepseek-color')
    expect(modelIconName('Qwen4-Max')).toBe('qwen-color')
    expect(modelIconName('WorkBuddy · Hy4.1 flash')).toBe('hunyuan-color')
    expect(modelIconName('MiniMax-M4')).toBe('minimax-color')
    expect(modelIconName('glm-4.6')).toBe('chatglm-color')
    expect(modelIconName('kimi-k2')).toBe('kimi-color')
    expect(modelIconName('doubao-seed-1.6')).toBe('doubao-color')
    expect(modelIconName('claude-sonnet-4')).toBe('claude-color')
    expect(modelIconName('gpt-5')).toBe('openai')
    expect(modelIconName('o3-mini')).toBe('openai')
    expect(modelIconName('gemini-2.5-pro')).toBe('gemini-color')
    expect(modelIconName('grok-4')).toBe('grok')
  })

  test('Agnes 共用模型名时按接口地址区分国际版 / 国内版', () => {
    expect(modelIconName('Agnes-1', 'https://apihub.agnes-ai.com/v1')).toBe('agnes')
    expect(modelIconName('Agnes-1', 'https://api.agnes-ai.cn/v1')).toBe('agnes-cn')
    expect(modelIconName('Agnes-1')).toBe('agnes')
  })

  test('认不出的模型名返回空串，不硬凑字母图标', () => {
    expect(modelIconName('my-private-model')).toBe('')
    expect(modelIconName('')).toBe('')
    expect(modelIconName(undefined)).toBe('')
    expect(modelLogoUrlForModel('my-private-model', 'https://example.com/v1', 'light')).toBe('')
  })

  test('模型家族图标地址跟供应商图标共用同一套主题规则', () => {
    expect(modelLogoUrlForModel('deepseek-v4.1', 'https://api.deepseek.com/v1', 'light')).toContain(
      '/dark/deepseek-color.png'
    )
    expect(modelLogoUrlForModel('gpt-5', 'https://api.openai.com/v1', 'light')).toContain('/light/openai.png')
    expect(modelLogoUrlForModel('gpt-5', 'https://api.openai.com/v1', 'dark')).toContain('/dark/openai.png')
  })
})

describe('providerIconName 的本机端点', () => {
  test('WorkBuddy 本地桥用官方 workbuddy-color 标，不误套成 Ollama', () => {
    expect(providerIconName('http://127.0.0.1:39320/v1')).toBe('workbuddy-color')
    expect(providerIconName('http://localhost:39320/v1')).toBe('workbuddy-color')
    expect(providerLogoUrlForBaseURL('http://127.0.0.1:39320/v1', 'light')).toContain(
      '/dark/workbuddy-color.png'
    )
    expect(providerIconName('http://localhost:11434/v1')).toBe('ollama')
    expect(providerIconName('http://127.0.0.1:8080/v1')).toBe('')
  })
})

describe('providerNameForBaseURL', () => {
  test('按域名认供应商名（文案与 ai-model-form 表单一致）', () => {
    expect(providerNameForBaseURL('https://api.deepseek.com/v1')).toBe('DeepSeek')
    expect(providerNameForBaseURL('https://api.minimaxi.com/v1')).toBe('MiniMax')
    expect(providerNameForBaseURL('https://api.moonshot.cn/v1')).toBe('Moonshot (Kimi)')
    expect(providerNameForBaseURL('https://open.bigmodel.cn/api/paas/v4')).toBe('智谱 (GLM)')
    expect(providerNameForBaseURL('https://dashscope.aliyuncs.com/compatible-mode/v1')).toBe('阿里 (Qwen)')
    expect(providerNameForBaseURL('https://apihub.agnes-ai.com/v1')).toBe('Agnes AI')
    expect(providerNameForBaseURL('https://api.agnes-ai.cn/v1')).toBe('Agnes AI（国内版）')
    expect(providerNameForBaseURL('https://amr-link.open-design.ai/v1')).toBe('OpenDesign (AMR)')
    expect(providerNameForBaseURL('https://qianfan.baidubce.com/v2/tokenplan/personal')).toBe('百度千帆 (Baidu Qianfan)')
    expect(providerNameForBaseURL('https://api.commandcode.ai/provider/v1')).toBe('Command Code')
  })

  test('同域不同套餐按路径细分：火山 Agent / Coding、阿里 Token / Coding', () => {
    expect(providerNameForBaseURL('https://ark.cn-beijing.volces.com/api/coding/v3')).toBe('火山方舟 Coding Plan')
    expect(providerNameForBaseURL('https://ark.cn-beijing.volces.com/api/plan/v3')).toBe('火山方舟 Agent Plan')
    expect(providerNameForBaseURL('https://ark.cn-beijing.volces.com/other')).toBe('火山方舟')
    expect(providerNameForBaseURL('https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1')).toBe('阿里云百炼 Token Plan')
    expect(providerNameForBaseURL('https://coding.dashscope.aliyuncs.com/v1')).toBe('阿里云百炼 Coding Plan')
  })

  test('本机端点按端口认：Ollama / WorkBuddy；认不出 / 非法 URL 返回空串', () => {
    expect(providerNameForBaseURL('http://localhost:11434/v1')).toBe('Ollama (本地)')
    expect(providerNameForBaseURL('http://127.0.0.1:39320/v1')).toBe('WorkBuddy')
    expect(providerNameForBaseURL('http://127.0.0.1:8080/v1')).toBe('')
    expect(providerNameForBaseURL('https://example.com/v1')).toBe('')
    expect(providerNameForBaseURL('not a url')).toBe('')
    expect(providerNameForBaseURL('')).toBe('')
    expect(providerNameForBaseURL(undefined)).toBe('')
  })
})
