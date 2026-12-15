<!--
  ~ Copyright 2026 xz333221
  ~
  ~ Licensed under the Apache License, Version 2.0 (the "License");
  ~ you may not use this file except in compliance with the License.
  ~ You may obtain a copy of the License at
  ~
  ~     http://www.apache.org/licenses/LICENSE-2.0
  ~
  ~ Unless required by applicable law or agreed to in writing, software
  ~ distributed under the License is distributed on an "AS IS" BASIS,
  ~ WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
  ~ See the License for the specific language governing permissions and
  ~ limitations under the License.
  -->
<script setup lang="ts">
/**
 * Markdown 里的 mermaid 图表块（```mermaid / ```mmd 围栏）。
 *
 * - 渲染交给 utils/mermaidRender（懒加载 mermaid + 串行队列 + 主题色板）
 * - 深浅色跟着**预览面板的实际底色**走：预览可以走实例级主题（比如深色应用里嵌一块
 *   浅色 github 文档），只看 html[data-theme] 会画错配色，所以读 .md-preview 的
 *   computed background 算亮度；读不到再退回 html[data-theme]
 * - 切换主题 / 正文变化都要重画（mermaid 的颜色是烘进 SVG 里的，不跟 CSS 变量走）
 * - 解析失败不打断整篇预览：退回显示源码 + 一行提示
 */
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { renderMermaidSvg, type MermaidTheme } from '@/utils/mermaidRender'

const props = defineProps<{ code: string }>()

const hostRef = ref<HTMLElement | null>(null)
const svg = ref('')
const errorMsg = ref('')
const loading = ref(true)
const theme = ref<MermaidTheme>('light')

let renderToken = 0
let observer: MutationObserver | null = null
let disposed = false

function parseRgb(value: string): [number, number, number] | null {
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,\s/]+([\d.]+))?\s*\)$/i.exec(value.trim())
  if (!m) return null
  // 全透明的背景说明颜色是继承来的，不能拿来判深浅
  if (m[4] !== undefined && Number(m[4]) === 0) return null
  return [Number(m[1]), Number(m[2]), Number(m[3])]
}

function detectTheme(): MermaidTheme {
  const root = hostRef.value?.closest('.md-preview') as HTMLElement | null
  if (root && typeof getComputedStyle === 'function') {
    const rgb = parseRgb(getComputedStyle(root).backgroundColor)
    if (rgb) {
      const [r, g, b] = rgb.map((c) => {
        const v = c / 255
        return v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4
      })
      const luminance = 0.2126 * r + 0.7152 * g + 0.0722 * b
      return luminance < 0.4 ? 'dark' : 'light'
    }
  }
  return document.documentElement.getAttribute('data-theme') === 'dark' ? 'dark' : 'light'
}

function previewFontFamily(): string | undefined {
  const root = hostRef.value?.closest('.md-preview') as HTMLElement | null
  if (!root || typeof getComputedStyle !== 'function') return undefined
  return getComputedStyle(root).fontFamily || undefined
}

async function renderDiagram(): Promise<void> {
  const current = ++renderToken
  const code = (props.code || '').trim()
  if (!code) {
    svg.value = ''
    errorMsg.value = ''
    loading.value = false
    return
  }
  loading.value = true
  errorMsg.value = ''
  try {
    const out = await renderMermaidSvg(code, theme.value, previewFontFamily())
    if (disposed || current !== renderToken) return
    svg.value = out
  } catch (err) {
    if (disposed || current !== renderToken) return
    svg.value = ''
    errorMsg.value = err instanceof Error ? err.message : String(err)
  } finally {
    if (!disposed && current === renderToken) loading.value = false
  }
}

function syncTheme(force = false): void {
  const next = detectTheme()
  if (!force && next === theme.value) return
  theme.value = next
  void renderDiagram()
}

onMounted(() => {
  disposed = false
  theme.value = detectTheme()
  void renderDiagram()

  // 应用深浅色切了（html[data-theme]）或预览实例主题切了（.md-preview 的类名）都要重画
  if (typeof MutationObserver !== 'undefined') {
    observer = new MutationObserver(() => syncTheme())
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    const previewRoot = hostRef.value?.closest('.md-preview')
    if (previewRoot) observer.observe(previewRoot, { attributes: true, attributeFilter: ['class', 'style'] })
  }
})

onBeforeUnmount(() => {
  disposed = true
  renderToken++
  observer?.disconnect()
  observer = null
})

watch(
  () => props.code,
  () => { void renderDiagram() }
)
</script>

<template>
  <div ref="hostRef" class="mermaid-diagram">
    <div
      v-if="svg"
      class="mermaid-diagram__canvas"
      v-html="svg"
    />
    <template v-else-if="loading">
      <div class="mermaid-diagram__state">图表渲染中…</div>
    </template>
    <template v-else>
      <div class="mermaid-diagram__state mermaid-diagram__state--error" :title="errorMsg">
        图表渲染失败，已回退为源码
      </div>
      <pre class="mermaid-diagram__source"><code>{{ code }}</code></pre>
    </template>
  </div>
</template>

<style scoped>
.mermaid-diagram {
  margin: 0 0 1em;
  max-width: 100%;
  overflow-x: auto;
}

.mermaid-diagram__canvas {
  display: flex;
  justify-content: center;
}

.mermaid-diagram__canvas :deep(svg) {
  max-width: 100%;
  height: auto;
}

.mermaid-diagram__state {
  padding: 6px 0;
  font-size: 0.85em;
  color: var(--text-meta, #6e7781);
}

.mermaid-diagram__state--error {
  color: var(--color-danger, #cf222e);
}

.mermaid-diagram__source {
  margin: 0;
}
</style>
