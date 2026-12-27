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
// 模型服务商 logo：把模型的 baseURL 换成一张 logo 图。
//
// 这套映射跟 `ai-model-form` 表单里「接口地址」输入框左侧那颗图标是同一份名单
// （那个包的 providers 列表在组件内部、没导出，只能在这里再列一次）。底栏的
// 「默认模型」想跟表单里长一个样，就靠它。
//
// 为什么按 host 匹配而不是整串 URL 相等：表单里是静态下拉、URL 一字不差；
// 底栏拿到的是用户配置里存的地址，可能带/不带结尾斜杠、可能换条路径
// （火山同一个域名下有 /api/plan/v3 与 /api/coding/v3 两套），按域名认更稳。

// Kimi 用组件库内置的头像标（黑底圆角方块 + 白 K）：lobehub 的 -color 标近乎纯白、
// 单色标又缺底色，浅色背景下都不如这颗清楚，且与聊天气泡头像保持同一视觉。
import { AI_AVATARS } from 'zen-ai-chat-ui'

/** 图片 CDN。与 ai-model-form 保持一致，换 CDN 时两处一起改。 */
const LOGO_CDN = 'https://cdn.jsdelivr.net/npm/@lobehub/icons-static-png'

// Agnes 国内站官方标（黑底圆 + 白色手写 a）。深色主题用反色版，否则黑图标会融进背景。
const AGNES_CN_LOGO_LIGHT = 'data:image/png;base64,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'
// Agnes 国际版官方蓝色标：原图在 www.agnes-ai.com/images/logo-icon.png，但该域名
// 在本机经常连不上（实测超时/空白），内联成 data URI 才能稳定显示。
// 取自 ai-model-form 0.3.14 同一份内联图标，换图标时两处一起改。
const AGNES_LOGO = 'data:image/png;base64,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'
const AGNES_CN_LOGO_DARK = 'data:image/png;base64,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'

export type ProviderTheme = 'light' | 'dark'

/**
 * host（全小写）→ @lobehub/icons-static-png 里的图标名。
 *
 * 名字带 `-color` 的是彩色图标（任何背景下都用 dark/ 目录，不随主题变）；
 * 其余是单色图标，按主题挑 dark/ 或 light/ 目录，否则浅色主题下会白底白字。
 */
const HOST_TO_ICON: Record<string, string> = {
  'api.openai.com': 'openai',
  'api.anthropic.com': 'claude-color',
  'api.deepseek.com': 'deepseek-color',
  'generativelanguage.googleapis.com': 'gemini-color',
  'api.x.ai': 'grok',
  'api.llama-api.com': 'meta-color',
  'integrate.api.nvidia.com': 'nvidia-color',
  'api.mistral.ai': 'mistral-color',
  'api.minimaxi.com': 'minimax-color',
  'api.minimax.chat': 'minimax-color',
  // Kimi 的 -color 标几乎是纯白，浅色背景下看不见；用单色标按主题换黑 / 白版本
  'api.moonshot.cn': 'kimi',
  'open.bigmodel.cn': 'zhipu-color',
  'dashscope.aliyuncs.com': 'qwen-color',
  // 阿里云百炼两套订阅套餐各有专属域名，使用百炼官方标（与 ai-model-form 0.3.16 一致）
  'coding.dashscope.aliyuncs.com': 'bailian-color',
  'token-plan.cn-beijing.maas.aliyuncs.com': 'bailian-color',
  'api.cohere.com': 'cohere-color',
  'api.groq.com': 'groq',
  'api.together.xyz': 'together-color',
  'openrouter.ai': 'openrouter',
  'opencode.ai': 'opencode',
  'api.commandcode.ai': 'commandcode',
  'apihub.agnes-ai.com': 'agnes',
  'api.agnes-ai.cn': 'agnes-cn',
  'amr-link.open-design.ai': 'opendesign',
  'qianfan.baidubce.com': 'baidu-color',
  'ark.cn-beijing.volces.com': 'volcengine-color',
}

/**
 * host（全小写）→ 供应商显示名。文案与 ai-model-form 表单里「接口地址」下拉的
 * 服务商名同一份（那个包没导出名单，只能在这里再列一次），模型下拉用它标出
 * 每个模型来自哪家供应商。
 *
 * 同一个域名下不同套餐（火山 Agent / Coding Plan）在 providerNameForBaseURL
 * 里按路径细分；这里给的是兜底名。认不出返回空串 —— 不显示供应商，
 * 而不是编一个。
 */
const HOST_TO_PROVIDER: Record<string, string> = {
  'api.openai.com': 'OpenAI',
  'api.anthropic.com': 'Anthropic (Claude)',
  'api.deepseek.com': 'DeepSeek',
  'generativelanguage.googleapis.com': 'Google (Gemini)',
  'api.x.ai': 'xAI (Grok)',
  'api.llama-api.com': 'Meta (Llama)',
  'integrate.api.nvidia.com': '英伟达',
  'api.mistral.ai': 'Mistral AI',
  'api.minimaxi.com': 'MiniMax',
  'api.minimax.chat': 'MiniMax',
  'api.moonshot.cn': 'Moonshot (Kimi)',
  'open.bigmodel.cn': '智谱 (GLM)',
  'dashscope.aliyuncs.com': '阿里 (Qwen)',
  'coding.dashscope.aliyuncs.com': '阿里云百炼 Coding Plan',
  'token-plan.cn-beijing.maas.aliyuncs.com': '阿里云百炼 Token Plan',
  'api.cohere.com': 'Cohere',
  'api.groq.com': 'Groq',
  'api.together.xyz': 'Together AI',
  'openrouter.ai': 'OpenRouter',
  'opencode.ai': 'OpenCode Go (订阅)',
  'api.commandcode.ai': 'Command Code',
  'apihub.agnes-ai.com': 'Agnes AI',
  'api.agnes-ai.cn': 'Agnes AI（国内版）',
  'amr-link.open-design.ai': 'OpenDesign (AMR)',
  'qianfan.baidubce.com': '百度千帆 (Baidu Qianfan)',
  'ark.cn-beijing.volces.com': '火山方舟',
}

/**
 * 图标包里没有的品牌（实测 CDN 404），用内联 SVG。
 *
 * 这些标都是单色路径，fill 必须跟主题走 —— 固定深色会让图标融进深色背景，
 * 跟 `-color` 那批「任何背景都能用」的彩色图标不是一回事。
 */
const INLINE_LOGOS: Record<string, (theme: ProviderTheme) => string> = {
  // Kimi：组件库内置头像标，自带底色，深浅主题都清楚。
  // 头像的 64×64 画布自带 11px 白边（圆角方块只占 42），放进 14px 的模型片后
  // 实际只剩 ~9px，显小 —— 这里裁到方块本身并去掉白底矩形（否则深色工具条上
  // 会多一块白方块）；聊天头像仍用未裁剪的原图。
  kimi: () => AI_AVATARS.kimi
    .replace("viewBox='0 0 64 64'", "viewBox='11 11 42 42'")
    .replace("%3Crect width='64' height='64' fill='%23ffffff'/%3E", ''),
  // Agnes：国际版是蓝色官方标；国内版黑标由主题决定用黑色还是反色
  agnes: () => AGNES_LOGO,
  'agnes-cn': (theme) => (theme === 'light' ? AGNES_CN_LOGO_LIGHT : AGNES_CN_LOGO_DARK),
  // OpenDesign 官方标（取自 open-design.ai/favicon.svg，82×82）
  opendesign: (theme) => {
    const fill = theme === 'light' ? '#26251E' : '#E8E6E1'
    const path = 'M41 0.726562C76.5753 0.726562 82 6.15121 82 41.7266C82 77.3019 76.5753 82.7266 41 82.7266C5.42465 82.7266 0 77.3019 0 41.7266C0 6.15121 5.42465 0.726562 41 0.726562ZM40.8906 16.4258C26.9164 16.4258 15.5879 27.7543 15.5879 41.7285C15.5879 46.7757 15.5879 58.0219 15.5879 63.665C15.588 65.5281 17.091 67.0312 18.9541 67.0312H40.8906C54.8647 67.0311 66.1932 55.7026 66.1934 41.7285C66.1934 27.7544 54.8647 16.4259 40.8906 16.4258ZM40.8906 21.4863C52.0699 21.4864 61.1328 30.5492 61.1328 41.7285C61.1327 52.9078 52.0699 61.9706 40.8906 61.9707C29.7113 61.9707 20.6485 52.9078 20.6484 41.7285C20.6484 30.5491 29.7113 21.4863 40.8906 21.4863ZM32.6445 32.2549C31.9921 32.0027 31.3503 32.6469 31.5996 33.3037L39.3145 53.6045C39.6345 54.4468 40.877 54.2162 40.877 53.3145V41.6836H52.665C53.5605 41.6836 53.7908 40.4368 52.9551 40.1133L32.6445 32.2549Z'
    const svg = '<svg width="82" height="82" viewBox="0 0.726562 82 82" fill="none" xmlns="http://www.w3.org/2000/svg">'
      + `<path d="${path}" fill="${fill}"/></svg>`
    return `data:image/svg+xml,${encodeURIComponent(svg)}`
  },
}

/** baseURL → 图标名；认不出返回空串（调用方据此不渲染图）。 */
export function providerIconName(baseURL: string | undefined | null): string {
  const raw = typeof baseURL === 'string' ? baseURL.trim() : ''
  if (!raw) return ''
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  const host = url.hostname.toLowerCase()
  // 本机端点按端口区分：39320 是 WorkBuddy 本地桥（lobehub 有官方 workbuddy-color 标），
  // 11434 才是 Ollama；其它本机端口不套图标（与 ai-model-form 0.3.14 同一份口径）。
  if (host === 'localhost' || host === '127.0.0.1') {
    if (url.port === '39320') return 'workbuddy-color'
    if (url.port === '11434') return 'ollama'
    return ''
  }
  if (HOST_TO_ICON[host]) return HOST_TO_ICON[host]
  // 百炼 Token Plan 团队版 host 是 {WorkspaceId}.cn-beijing.maas.aliyuncs.com
  if (host.endsWith('.maas.aliyuncs.com')) return 'bailian-color'
  return ''
}

/**
 * baseURL → 供应商显示名（给模型下拉用）。
 * 按 host 认；同域不同套餐（火山 Agent / Coding Plan）按路径细分，
 * 本机端点（Ollama / WorkBuddy）按端口细分。认不出返回空串。
 */
export function providerNameForBaseURL(baseURL: string | undefined | null): string {
  const raw = typeof baseURL === 'string' ? baseURL.trim() : ''
  if (!raw) return ''
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    return ''
  }
  const host = url.hostname.toLowerCase()
  const path = url.pathname.toLowerCase()
  // 火山方舟：同一个域名下两套订阅套餐数据面路径不同（填错会 404）
  if (host === 'ark.cn-beijing.volces.com') {
    if (path.startsWith('/api/coding')) return '火山方舟 Coding Plan'
    if (path.startsWith('/api/plan')) return '火山方舟 Agent Plan'
    return HOST_TO_PROVIDER[host]
  }
  // 本机端点：按端口认
  if (host === 'localhost' || host === '127.0.0.1') {
    if (url.port === '39320') return 'WorkBuddy'
    if (url.port === '11434') return 'Ollama (本地)'
    return ''
  }
  return HOST_TO_PROVIDER[host] ?? ''
}

/** 图标名 + 主题 → 完整图片地址；图标名为空返回空串。 */
export function providerLogoUrl(icon: string | undefined | null, theme: ProviderTheme = 'light'): string {
  if (!icon) return ''
  const inline = INLINE_LOGOS[icon]
  if (inline) return inline(theme)
  // 彩色图标只用 dark/ 目录；单色图标按主题切换
  const folder = icon.endsWith('-color') ? 'dark' : theme
  return `${LOGO_CDN}/${folder}/${icon}.png`
}

/** 一步到位：baseURL + 主题 → 图片地址（认不出返回空串）。 */
export function providerLogoUrlForBaseURL(baseURL: string | undefined | null, theme: ProviderTheme = 'light'): string {
  return providerLogoUrl(providerIconName(baseURL), theme)
}

// ===== 模型家族图标 =====
// 模型名里的家族前缀 → @lobehub/icons-static-png 图标名（或内联 Agnes）。
// 按词边界大小写不敏感匹配，允许名称带厂商前缀/后缀，例如
// “Pro/deepseek-v3”“deepseek-v4.1-flash-1214(百炼 Token Plan)”。
// 顺序有讲究：更长 / 更具体的规则排在前面。
const TOKEN_START = '(?:^|[^a-z0-9])'
const MODEL_ICON_RULES: Array<[RegExp, string]> = [
  [new RegExp(`${TOKEN_START}deepseek`, 'i'), 'deepseek-color'],
  [new RegExp(`${TOKEN_START}(?:qwen|qwq)`, 'i'), 'qwen-color'],
  [new RegExp(`${TOKEN_START}(?:tencent-hy|hunyuan|hy)`, 'i'), 'hunyuan-color'],
  [new RegExp(`${TOKEN_START}(?:minimax|abab)`, 'i'), 'minimax-color'],
  [new RegExp(`${TOKEN_START}(?:chatglm|glm)`, 'i'), 'chatglm-color'],
  [new RegExp(`${TOKEN_START}(?:moonshot|kimi)`, 'i'), 'kimi-color'],
  [new RegExp(`${TOKEN_START}(?:seedream|seedance|doubao|seed)`, 'i'), 'doubao-color'],
  [new RegExp(`${TOKEN_START}(?:ernie|wenxin)`, 'i'), 'wenxin-color'],
  [new RegExp(`${TOKEN_START}yi(?=$|[^a-z0-9])`, 'i'), 'yi-color'],
  [new RegExp(`${TOKEN_START}mimo`, 'i'), 'xiaomimimo'],
  [new RegExp(`${TOKEN_START}(?:llama|meta-)`, 'i'), 'meta-color'],
  [new RegExp(`${TOKEN_START}mistral`, 'i'), 'mistral-color'],
  [new RegExp(`${TOKEN_START}gemini`, 'i'), 'gemini-color'],
  [new RegExp(`${TOKEN_START}claude`, 'i'), 'claude-color'],
  [new RegExp(`${TOKEN_START}(?:gpt|chatgpt|codex)`, 'i'), 'openai'],
  [new RegExp(`${TOKEN_START}o[134](?=$|[^a-z0-9])`, 'i'), 'openai'],
  [new RegExp(`${TOKEN_START}grok`, 'i'), 'grok'],
  [new RegExp(`${TOKEN_START}(?:stepfun|step(?=$|[^a-z0-9]))`, 'i'), 'stepfun-color'],
  [new RegExp(`${TOKEN_START}spark`, 'i'), 'spark-color'],
  [new RegExp(`${TOKEN_START}internlm`, 'i'), 'internlm-color'],
  [new RegExp(`${TOKEN_START}baichuan`, 'i'), 'baichuan-color'],
]

/** 模型名 + 接口地址 → 模型家族图标名；认不出返回空串。 */
export function modelIconName(
  modelName: string | undefined | null,
  baseURL?: string | undefined | null
): string {
  if (typeof modelName !== 'string' || !modelName.trim()) return ''
  const name = modelName.trim().toLowerCase()
  if (/agnes/.test(name)) {
    // Agnes 国际版 / 国内版共用同一模型名，需按 endpoint 区分
    const icon = providerIconName(baseURL)
    if (icon === 'agnes-cn' || icon === 'agnes') return icon
    return /agnes-ai\.cn/i.test(String(baseURL || '')) ? 'agnes-cn' : 'agnes'
  }
  for (const [pattern, icon] of MODEL_ICON_RULES) {
    if (pattern.test(name)) return icon
  }
  return ''
}

/** 一步到位：模型名 + baseURL + 主题 → 模型家族图标地址（认不出返回空串）。 */
export function modelLogoUrlForModel(
  modelName: string | undefined | null,
  baseURL: string | undefined | null,
  theme: ProviderTheme = 'light'
): string {
  return providerLogoUrl(modelIconName(modelName, baseURL), theme)
}
