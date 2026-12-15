/*
 * Copyright 2026 xz333221
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
/**
 * Markdown 预览里的 mermaid 图表渲染。
 *
 * 为什么单独放这里：
 * - mermaid（连同它按图型拆出来的 layout 引擎）体积很大，只有真出现 ```mermaid
 *   围栏时才 `import('mermaid')`，不拖慢没有图表的文档首屏；
 * - `mermaid.initialize()` 是模块级全局配置（主题 / 主题变量 / 安全级别），多张图
 *   并发渲染会互相覆盖主题，所以所有 render 走一条串行队列；
 * - 图表源码来自用户文件 / 模型输出，属于不可信内容：`securityLevel: 'strict'`
 *   让 mermaid 自己走 DOMPurify 清洗，解析失败也不往 body 留"错误示意图"。
 */

export type MermaidTheme = 'light' | 'dark'

interface MermaidApi {
  initialize: (config: Record<string, unknown>) => void
  render: (id: string, text: string) => Promise<{ svg: string }>
}

/**
 * 配色（theme: 'base' + 下面这组 themeVariables 自己画）。
 * 浅色对齐 flowdash-md-preview 的 github 主题（白底 / #1f2328 字 / #0969da 主色）；
 * 深色对齐 github-dark（#0d1117 底 / #e6edf3 字 / #58a6ff 主色）。
 * 只给颜色，不动字号——字号走 config.fontSize，保证和正文 14~15px 接近。
 */
const LIGHT_PALETTE: Record<string, string> = {
  primaryColor: '#ddf4ff',
  primaryBorderColor: '#0969da',
  primaryTextColor: '#1f2328',
  secondaryColor: '#f6f8fa',
  secondaryBorderColor: '#d0d7de',
  secondaryTextColor: '#1f2328',
  tertiaryColor: '#f6f8fa',
  tertiaryBorderColor: '#d0d7de',
  tertiaryTextColor: '#1f2328',
  mainBkg: '#ddf4ff',
  nodeBorder: '#0969da',
  nodeTextColor: '#1f2328',
  textColor: '#1f2328',
  titleColor: '#1f2328',
  lineColor: '#57606a',
  clusterBkg: '#f6f8fa',
  clusterBorder: '#d0d7de',
  edgeLabelBackground: '#ffffff',
  noteBkgColor: '#fff8c5',
  noteBorderColor: '#d4a72c',
  noteTextColor: '#1f2328',
  errorBkgColor: '#ffebe9',
  errorTextColor: '#cf222e',
  actorBkg: '#ddf4ff',
  actorBorder: '#0969da',
  actorTextColor: '#1f2328',
  actorLineColor: '#57606a',
  signalColor: '#57606a',
  signalTextColor: '#1f2328',
  labelBoxBkgColor: '#f6f8fa',
  labelBoxBorderColor: '#d0d7de',
  labelTextColor: '#1f2328',
  loopTextColor: '#1f2328',
  activationBkgColor: '#ddf4ff',
  activationBorderColor: '#0969da',
  sequenceNumberColor: '#ffffff',
}

const DARK_PALETTE: Record<string, string> = {
  primaryColor: '#13233a',
  primaryBorderColor: '#58a6ff',
  primaryTextColor: '#e6edf3',
  secondaryColor: '#161b22',
  secondaryBorderColor: '#30363d',
  secondaryTextColor: '#e6edf3',
  tertiaryColor: '#161b22',
  tertiaryBorderColor: '#30363d',
  tertiaryTextColor: '#e6edf3',
  mainBkg: '#13233a',
  nodeBorder: '#58a6ff',
  nodeTextColor: '#e6edf3',
  textColor: '#e6edf3',
  titleColor: '#e6edf3',
  lineColor: '#8b949e',
  clusterBkg: '#161b22',
  clusterBorder: '#30363d',
  edgeLabelBackground: '#0d1117',
  noteBkgColor: '#2d2a1f',
  noteBorderColor: '#9e6a03',
  noteTextColor: '#e6edf3',
  errorBkgColor: '#3b1d1d',
  errorTextColor: '#ff7b72',
  actorBkg: '#13233a',
  actorBorder: '#58a6ff',
  actorTextColor: '#e6edf3',
  actorLineColor: '#8b949e',
  signalColor: '#8b949e',
  signalTextColor: '#e6edf3',
  labelBoxBkgColor: '#161b22',
  labelBoxBorderColor: '#30363d',
  labelTextColor: '#e6edf3',
  loopTextColor: '#e6edf3',
  activationBkgColor: '#13233a',
  activationBorderColor: '#58a6ff',
  sequenceNumberColor: '#0d1117',
}

let loader: Promise<MermaidApi> | null = null

/** mermaid 只加载一次；加载失败时清掉缓存的失败 Promise，下次还有机会重试 */
function loadMermaid(): Promise<MermaidApi> {
  if (!loader) {
    loader = import('mermaid')
      .then((mod) => (mod as { default?: MermaidApi }).default ?? (mod as unknown as MermaidApi))
      .catch((err) => {
        loader = null
        throw err
      })
  }
  return loader
}

/** 串行队列尾：每张图排队 initialize + render，防止主题/配置互相覆盖 */
let queue: Promise<unknown> = Promise.resolve()
let seq = 0

/**
 * 把一段 mermaid 源码渲染成 SVG 字符串。
 *
 * @param code       mermaid 源码（围栏里的原文）
 * @param theme      浅色 / 深色
 * @param fontFamily 取正文当前字体，让图里中文标签跟页面一致
 */
export function renderMermaidSvg(
  code: string,
  theme: MermaidTheme,
  fontFamily?: string
): Promise<string> {
  const job = queue.then(async () => {
    const mermaid = await loadMermaid()
    const palette = theme === 'dark' ? DARK_PALETTE : LIGHT_PALETTE
    mermaid.initialize({
      startOnLoad: false,
      // 不可信源码 → SVG 内部走 DOMPurify 清洗；解析失败也不要在 body 里留错误示意图
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: 'base',
      themeVariables: {
        ...palette,
        fontSize: '14px',
        ...(fontFamily ? { fontFamily } : {}),
      },
      ...(fontFamily ? { fontFamily } : {}),
      // 时序图 / 甘特图直接读 config.fontSize，不读 themeVariables，单独对齐一下
      fontSize: '14px',
      gantt: { fontSize: 14, sectionFontSize: 14 },
    })
    const id = `gd-mmd-${++seq}`
    try {
      const { svg } = await mermaid.render(id, code)
      return svg
    } catch (err) {
      // 解析失败时 mermaid 可能已在 body 里插了临时节点，清掉
      if (typeof document !== 'undefined') {
        document.getElementById(`d${id}`)?.remove()
        document.getElementById(id)?.remove()
      }
      throw err
    }
  })
  queue = job.catch(() => {})
  return job
}
