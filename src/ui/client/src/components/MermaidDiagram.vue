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
 * - 放大查看：点图表或右上角放大按钮打开全屏查看器（滚轮缩放 / 拖动平移 /
 *   双击或按钮复位 / Esc 或点空白关闭），复用同一份已渲染 SVG，不再调一次 mermaid
 */
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { renderMermaidSvg, type MermaidTheme } from '@/utils/mermaidRender'

const props = defineProps<{ code: string }>()

const hostRef = ref<HTMLElement | null>(null)
const viewportRef = ref<HTMLElement | null>(null)
const stageRef = ref<HTMLElement | null>(null)
const svg = ref('')
const errorMsg = ref('')
const loading = ref(true)
const theme = ref<MermaidTheme>('light')

/* ===== 全屏看图器状态 ===== */
const viewerOpen = ref(false)
const scale = ref(1)
const offsetX = ref(0)
const offsetY = ref(0)
const dragging = ref(false)

const MIN_SCALE = 0.1
const MAX_SCALE = 6
const ZOOM_FACTOR = 1.3

const zoomPercent = computed(() => Math.round(scale.value * 100))
const stageStyle = computed(() => ({
  transform: `translate(-50%, -50%) translate(${offsetX.value}px, ${offsetY.value}px) scale(${scale.value})`,
}))

let renderToken = 0
let observer: MutationObserver | null = null
let disposed = false

let dragStart = { x: 0, y: 0, offsetX: 0, offsetY: 0 }
let dragMoved = false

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
  if (viewerOpen.value) closeViewer()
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

/* ===== 放大查看 ===== */
function clampScale(value: number): number {
  return Math.min(MAX_SCALE, Math.max(MIN_SCALE, value))
}

function onCanvasClick(event: MouseEvent): void {
  const selection = typeof window.getSelection === 'function' ? window.getSelection() : null
  if (selection && !selection.isCollapsed) return
  const target = event.target as Element | null
  if (target?.closest?.('a')) return
  openViewer()
}

/** 把查看器里的 SVG 按 viewBox 设成固定像素尺寸，便于按比例缩放 / 居中 */
function prepareStage(): void {
  const stageEl = stageRef.value
  const svgEl = stageEl?.querySelector('svg') as SVGSVGElement | null
  if (!stageEl || !svgEl) return

  let width = 0
  let height = 0
  const viewBox = svgEl.getAttribute('viewBox')
  if (viewBox) {
    const parts = viewBox.trim().split(/[\s,]+/).map(Number)
    if (parts.length === 4 && parts[2] > 0 && parts[3] > 0) {
      width = parts[2]
      height = parts[3]
    }
  }
  if (!width || !height) {
    const rect = svgEl.getBoundingClientRect()
    width = rect.width || parseFloat(svgEl.getAttribute('width') || '') || 640
    height = rect.height || parseFloat(svgEl.getAttribute('height') || '') || 400
  }

  stageEl.style.width = `${Math.ceil(width)}px`
  stageEl.style.height = `${Math.ceil(height)}px`
  svgEl.style.width = '100%'
  svgEl.style.height = '100%'
  svgEl.style.maxWidth = 'none'
  svgEl.style.display = 'block'
}

function fitView(): void {
  const viewport = viewportRef.value
  const stageEl = stageRef.value
  offsetX.value = 0
  offsetY.value = 0
  if (!viewport || !stageEl) {
    scale.value = 1
    return
  }
  const stageWidth = parseFloat(stageEl.style.width) || stageEl.getBoundingClientRect().width
  const stageHeight = parseFloat(stageEl.style.height) || stageEl.getBoundingClientRect().height
  if (!stageWidth || !stageHeight) {
    scale.value = 1
    return
  }
  const viewWidth = viewport.clientWidth || window.innerWidth || stageWidth
  const viewHeight = viewport.clientHeight || window.innerHeight || stageHeight
  // 上下给工具栏和提示留位置
  const fit = Math.min(1, (viewWidth - 48) / stageWidth, (viewHeight - 96) / stageHeight)
  scale.value = clampScale(fit)
}

function zoomAround(factor: number, clientX: number, clientY: number): void {
  const viewport = viewportRef.value
  if (!viewport) {
    scale.value = clampScale(scale.value * factor)
    return
  }
  const next = clampScale(scale.value * factor)
  if (next === scale.value) return
  const rect = viewport.getBoundingClientRect()
  // 以指针位置为锚点缩放：指针下的图上那一点保持不动
  const rx = clientX - (rect.left + rect.width / 2)
  const ry = clientY - (rect.top + rect.height / 2)
  const ratio = next / scale.value
  offsetX.value = rx - ratio * (rx - offsetX.value)
  offsetY.value = ry - ratio * (ry - offsetY.value)
  scale.value = next
}

function zoomBy(factor: number): void {
  const viewport = viewportRef.value
  if (!viewport) {
    scale.value = clampScale(scale.value * factor)
    return
  }
  const rect = viewport.getBoundingClientRect()
  zoomAround(factor, rect.left + rect.width / 2, rect.top + rect.height / 2)
}

function onWheel(event: WheelEvent): void {
  zoomAround(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX, event.clientY)
}

function onPointerDown(event: PointerEvent): void {
  if (event.button !== 0) return
  dragging.value = true
  dragMoved = false
  dragStart = {
    x: event.clientX,
    y: event.clientY,
    offsetX: offsetX.value,
    offsetY: offsetY.value,
  }
  window.addEventListener('pointermove', onPointerMove)
  window.addEventListener('pointerup', endDrag)
  window.addEventListener('pointercancel', endDrag)
}

function onPointerMove(event: PointerEvent): void {
  if (!dragging.value) return
  const dx = event.clientX - dragStart.x
  const dy = event.clientY - dragStart.y
  if (Math.abs(dx) > 3 || Math.abs(dy) > 3) dragMoved = true
  offsetX.value = dragStart.offsetX + dx
  offsetY.value = dragStart.offsetY + dy
}

function endDrag(): void {
  dragging.value = false
  window.removeEventListener('pointermove', onPointerMove)
  window.removeEventListener('pointerup', endDrag)
  window.removeEventListener('pointercancel', endDrag)
}

function onViewportClick(event: MouseEvent): void {
  if (dragMoved) {
    dragMoved = false
    return
  }
  // 点空白背景关闭；点图表本身不关
  if (event.target === viewportRef.value) closeViewer()
}

function onViewerKeydown(event: KeyboardEvent): void {
  if (event.key !== 'Escape') return
  event.preventDefault()
  event.stopPropagation()
  closeViewer()
}

function onViewerResize(): void {
  fitView()
}

function openViewer(): void {
  if (!svg.value || viewerOpen.value) return
  viewerOpen.value = true
  scale.value = 1
  offsetX.value = 0
  offsetY.value = 0
  window.addEventListener('keydown', onViewerKeydown, true)
  window.addEventListener('resize', onViewerResize)
  void nextTick(() => {
    prepareStage()
    fitView()
  })
}

function closeViewer(): void {
  if (!viewerOpen.value) return
  viewerOpen.value = false
  endDrag()
  dragMoved = false
  window.removeEventListener('keydown', onViewerKeydown, true)
  window.removeEventListener('resize', onViewerResize)
  scale.value = 1
  offsetX.value = 0
  offsetY.value = 0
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
  closeViewer()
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
    <div v-if="svg" class="mermaid-diagram__frame">
      <div class="mermaid-diagram__scroll">
        <div
          class="mermaid-diagram__canvas"
          title="点击放大查看"
          v-html="svg"
          @click="onCanvasClick"
        />
      </div>
      <button
        type="button"
        class="mermaid-diagram__zoom"
        aria-label="放大查看图表"
        title="放大查看图表"
        @click.stop="openViewer"
      >
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M16 4l4 0l0 4" />
          <path d="M14 10l6 -6" />
          <path d="M8 20l-4 0l0 -4" />
          <path d="M10 14l-6 6" />
          <path d="M16 20l4 0l0 -4" />
          <path d="M14 14l6 6" />
          <path d="M8 4l-4 0l0 4" />
          <path d="M10 10l-6 -6" />
        </svg>
      </button>
    </div>
    <template v-else-if="loading">
      <div class="mermaid-diagram__state">图表渲染中…</div>
    </template>
    <template v-else>
      <div class="mermaid-diagram__state mermaid-diagram__state--error" :title="errorMsg">
        图表渲染失败，已回退为源码
      </div>
      <pre class="mermaid-diagram__source"><code>{{ code }}</code></pre>
    </template>

    <Teleport to="body">
      <div
        v-if="viewerOpen"
        class="mermaid-viewer"
        role="dialog"
        aria-modal="true"
        aria-label="图表预览"
        :data-theme="theme"
        @click.self="closeViewer"
      >
        <button
          type="button"
          class="mermaid-viewer__close"
          aria-label="关闭图表预览"
          title="关闭图表预览（Esc）"
          @click="closeViewer"
        >
          <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" />
            <line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
        <div
          ref="viewportRef"
          class="mermaid-viewer__viewport"
          :class="{ 'is-dragging': dragging }"
          @wheel.prevent="onWheel"
          @pointerdown="onPointerDown"
          @click="onViewportClick"
          @dblclick="fitView"
        >
          <div
            ref="stageRef"
            class="mermaid-viewer__stage"
            :style="stageStyle"
            v-html="svg"
          />
        </div>
        <div class="mermaid-viewer__bar">
          <button
            type="button"
            class="mermaid-viewer__btn"
            aria-label="缩小"
            title="缩小"
            @click="zoomBy(1 / ZOOM_FACTOR)"
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
          <button
            type="button"
            class="mermaid-viewer__fit"
            aria-label="适应窗口"
            title="适应窗口（双击图表复位）"
            @click="fitView"
          >
            {{ zoomPercent }}%
          </button>
          <button
            type="button"
            class="mermaid-viewer__btn"
            aria-label="放大"
            title="放大"
            @click="zoomBy(ZOOM_FACTOR)"
          >
            <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true">
              <line x1="12" y1="5" x2="12" y2="19" />
              <line x1="5" y1="12" x2="19" y2="12" />
            </svg>
          </button>
        </div>
        <p class="mermaid-viewer__hint">滚轮缩放 · 拖动平移 · 双击复位 · Esc 关闭</p>
      </div>
    </Teleport>
  </div>
</template>

<style scoped>
.mermaid-diagram {
  margin: 0 0 1em;
  max-width: 100%;
}

.mermaid-diagram__frame {
  position: relative;
}

.mermaid-diagram__scroll {
  max-width: 100%;
  overflow-x: auto;
}

.mermaid-diagram__canvas {
  display: flex;
  justify-content: center;
  cursor: zoom-in;
}

.mermaid-diagram__canvas :deep(svg) {
  max-width: 100%;
  height: auto;
}

.mermaid-diagram__zoom {
  position: absolute;
  top: 6px;
  right: 6px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  padding: 0;
  border: none;
  border-radius: 6px;
  background: transparent;
  color: var(--text-meta, #6e7781);
  cursor: pointer;
  opacity: 0.55;
  transition: opacity var(--transition-fast, 0.15s ease), background-color var(--transition-fast, 0.15s ease), color var(--transition-fast, 0.15s ease);
}

.mermaid-diagram__frame:hover .mermaid-diagram__zoom,
.mermaid-diagram__zoom:focus-visible {
  opacity: 1;
  color: var(--text-primary, #303133);
  background: var(--bg-container-hover, #f8fafc);
}

.mermaid-diagram__zoom:focus-visible {
  outline: 2px solid var(--color-primary, #3b82f6);
  outline-offset: 2px;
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

/* ===== 全屏图表查看器 ===== */
.mermaid-viewer {
  position: fixed;
  inset: 0;
  z-index: 3000;
  background: rgba(10, 15, 28, 0.72);
  user-select: none;
}

.mermaid-viewer__viewport {
  position: absolute;
  inset: 0;
  overflow: hidden;
  cursor: grab;
  touch-action: none;
}

.mermaid-viewer__viewport.is-dragging {
  cursor: grabbing;
}

.mermaid-viewer__stage {
  position: absolute;
  left: 50%;
  top: 50%;
  transform-origin: center center;
  border-radius: 10px;
  overflow: hidden;
  box-shadow: 0 18px 48px rgba(0, 0, 0, 0.34);
  will-change: transform;
}

.mermaid-viewer[data-theme="light"] .mermaid-viewer__stage {
  background: #ffffff;
}

.mermaid-viewer[data-theme="dark"] .mermaid-viewer__stage {
  background: #0d1117;
}

.mermaid-viewer__stage :deep(svg) {
  display: block;
  max-width: none;
}

.mermaid-viewer__close {
  position: absolute;
  top: 16px;
  right: 16px;
  z-index: 2;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 36px;
  height: 36px;
  padding: 0;
  border: none;
  border-radius: 10px;
  background: rgba(30, 41, 59, 0.92);
  color: #e5e7eb;
  cursor: pointer;
  transition: background-color var(--transition-fast, 0.15s ease), color var(--transition-fast, 0.15s ease);
}

.mermaid-viewer__close:hover {
  background: rgba(51, 65, 85, 0.96);
  color: #ffffff;
}

.mermaid-viewer__bar {
  position: absolute;
  left: 50%;
  bottom: 44px;
  z-index: 2;
  display: flex;
  align-items: center;
  gap: 4px;
  padding: 4px;
  border-radius: 12px;
  background: rgba(30, 41, 59, 0.92);
  color: #e5e7eb;
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
  transform: translateX(-50%);
}

.mermaid-viewer__btn,
.mermaid-viewer__fit {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  height: 32px;
  border: none;
  border-radius: 8px;
  background: transparent;
  color: inherit;
  font: inherit;
  cursor: pointer;
  transition: background-color var(--transition-fast, 0.15s ease), color var(--transition-fast, 0.15s ease);
}

.mermaid-viewer__btn {
  width: 32px;
  padding: 0;
}

.mermaid-viewer__fit {
  min-width: 58px;
  padding: 0 8px;
  font-size: 12px;
  font-variant-numeric: tabular-nums;
}

.mermaid-viewer__btn:hover,
.mermaid-viewer__fit:hover {
  background: rgba(255, 255, 255, 0.12);
  color: #ffffff;
}

.mermaid-viewer__close:focus-visible,
.mermaid-viewer__btn:focus-visible,
.mermaid-viewer__fit:focus-visible {
  outline: 2px solid #60a5fa;
  outline-offset: 2px;
}

.mermaid-viewer__hint {
  position: absolute;
  left: 50%;
  bottom: 14px;
  z-index: 2;
  margin: 0;
  color: rgba(226, 232, 240, 0.72);
  font-size: 12px;
  line-height: 1.4;
  white-space: nowrap;
  pointer-events: none;
  transform: translateX(-50%);
}
</style>
