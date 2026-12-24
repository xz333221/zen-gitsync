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
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import { ArrowDown, ArrowUp, Fullscreen as FullScreen, LoaderCircle as Loading, Notebook as Memo, RotateCw as Refresh, TriangleAlert as Warning } from 'kubai-icons-vue/line'
import MarkdownPreview from '@/components/MarkdownPreview.vue'
import { $t } from '@/lang/static'
import { useConfigStore } from '@stores/configStore'
import { useThemeObserver } from '@/composables/useThemeObserver'
import { APP_MARKDOWN_THEME } from '@/utils/markdownTheme'
import CommonDialog from '@/components/CommonDialog.vue'

type SummaryScope = 'file' | 'overall'
type SummaryStatus = 'idle' | 'loading' | 'done' | 'error' | 'empty' | 'no-model'

interface SummaryState {
  status: SummaryStatus
  text: string
  error: string
}

interface Props {
  source: 'worktree' | 'commit'
  scope: SummaryScope
  commitHash?: string
  file?: string
  fileName?: string
  /** 当前文件 diff 的修订标记，只用于使工作区文件总结缓存失效。 */
  fileRevision?: string
  /** 整体变更集合的修订标记，只用于使工作区整体总结缓存失效。 */
  revision?: string
  auto?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  commitHash: '',
  file: '',
  fileName: '',
  fileRevision: '',
  revision: '',
  auto: true
})

const emit = defineEmits<{ (e: 'resized'): void }>()

const configStore = useConfigStore()
const hasModel = computed(() => Array.isArray(configStore.models) && configStore.models.length > 0)
const locale = computed(() => (configStore.locale || '').startsWith('en') ? 'en' : 'zh')
/**
 * 这块说明是嵌在差异面板里的 UI，不是文档预览 —— 它的 markdown 配色跟**应用亮暗**走，
 * 不跟用户在设置里给文档选的 markdown 主题走（那套默认白底，深色面板里会嵌一块白）。
 */
const { theme: appTheme } = useThemeObserver()
const summaryMarkdownTheme = computed(() => APP_MARKDOWN_THEME[appTheme.value])
const modelKey = computed(() => {
  const models = Array.isArray(configStore.models) ? configStore.models : []
  const model = models.find(item => item.isDefault) || models[0]
  return model ? `${model.id}|${model.baseURL}|${model.model}` : ''
})
const state = ref<SummaryState>({ status: 'idle', text: '', error: '' })
const collapsed = ref(false)
const dialogVisible = ref(false)
const bodyRef = ref<HTMLElement | null>(null)
// 拖拽顶部手柄调出来的正文高度（px）；null = 沿用 CSS 默认的 max-height
const bodyHeight = ref<number | null>(null)
const bodyStyle = computed(() => bodyHeight.value == null
  ? undefined
  : { height: `${bodyHeight.value}px`, maxHeight: 'none' })

// 说明区贴着左栏底部：往上拉顶部边缘 → 面板长高、上方文件列表相应让出高度
const MIN_RESIZED_BODY_HEIGHT = 48
const MIN_FILES_LIST_HEIGHT = 96
let resizeStartY = 0
let resizeStartHeight = 0
let resizeMaxHeight = Infinity
let resizing = false

function startResize(e: PointerEvent) {
  if (e.pointerType === 'mouse' && e.button !== 0) return
  if (collapsed.value || !bodyRef.value) return
  const host = e.currentTarget as HTMLElement
  const filesPanel = host.closest('.files-panel') as HTMLElement | null
  const filesList = filesPanel?.querySelector('.files-list') as HTMLElement | null
  resizeStartY = e.clientY
  resizeStartHeight = bodyRef.value.getBoundingClientRect().height
  // 最多能拉多高：给上方文件列表留至少 MIN_FILES_LIST_HEIGHT 的可视高度
  const filesListHeight = filesList ? filesList.getBoundingClientRect().height : 0
  resizeMaxHeight = resizeStartHeight + Math.max(0, filesListHeight - MIN_FILES_LIST_HEIGHT)
  resizing = true
  window.addEventListener('pointermove', onResizeMove)
  window.addEventListener('pointerup', stopResize)
  window.addEventListener('pointercancel', stopResize)
  e.preventDefault()
}

function onResizeMove(e: PointerEvent) {
  if (!resizing) return
  const delta = resizeStartY - e.clientY
  const next = Math.min(resizeMaxHeight, Math.max(MIN_RESIZED_BODY_HEIGHT, resizeStartHeight + delta))
  const rounded = Math.round(next)
  if (bodyHeight.value === rounded) return
  bodyHeight.value = rounded
  emit('resized')
}

function stopResize() {
  if (!resizing) return
  resizing = false
  window.removeEventListener('pointermove', onResizeMove)
  window.removeEventListener('pointerup', stopResize)
  window.removeEventListener('pointercancel', stopResize)
}
const cache = new Map<string, string>()
let controller: AbortController | null = null
let debounceTimer: ReturnType<typeof setTimeout> | null = null

function fingerprint(value: string): string {
  let hash = 2166136261
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return `${value.length}:${(hash >>> 0).toString(36)}`
}

function cacheKey(): string {
  const base = `${props.source}|${props.commitHash || ''}|${props.scope}|${locale.value}|${modelKey.value}`
  if (props.scope === 'overall') {
    const revision = props.source === 'worktree' ? fingerprint(props.revision) : ''
    return `${base}|${revision}`
  }
  const revision = props.source === 'worktree' ? fingerprint(props.fileRevision) : ''
  return `${base}|${props.file || ''}|${revision}`
}

function restoreState() {
  const cached = cache.get(cacheKey())
  state.value = cached
    ? { status: 'done', text: cached, error: '' }
    : { status: 'idle', text: '', error: '' }
}

function abort() {
  controller?.abort()
  controller = null
}

async function generate(force = false) {
  if (!hasModel.value) return
  if (props.scope === 'file' && !props.file) return
  if (props.source === 'commit' && !props.commitHash) return

  const key = cacheKey()
  if (!force && cache.has(key)) {
    state.value = { status: 'done', text: cache.get(key) || '', error: '' }
    return
  }

  abort()
  const requestController = new AbortController()
  controller = requestController
  state.value = { status: 'loading', text: '', error: '' }

  let content = ''
  const consumeLine = (line: string) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const raw = trimmed.slice(5).trim()
    if (!raw) return

    let event: { type?: string; content?: string; error?: string; code?: string }
    try {
      event = JSON.parse(raw)
    } catch {
      return
    }

    if (event.type === 'delta') {
      content += event.content || ''
      state.value = { status: 'loading', text: content, error: '' }
    } else if (event.type === 'done') {
      state.value = { status: 'done', text: content, error: '' }
    } else if (event.type === 'error') {
      const status = event.code === 'NO_MODEL'
        ? 'no-model'
        : event.code === 'EMPTY_DIFF' ? 'empty' : 'error'
      state.value = { status, text: '', error: event.error || $t('@DIFFAI:生成失败') }
    }
  }

  try {
    const body: Record<string, unknown> = { scope: props.scope, source: props.source, locale: locale.value }
    if (props.scope === 'file') body.file = props.file
    if (props.source === 'commit') body.hash = props.commitHash
    if (force) body.bypassCache = true

    const response = await fetch('/api/ai/diff-summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
      body: JSON.stringify(body),
      signal: requestController.signal
    })
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status}`)
    }

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() || ''
      lines.forEach(consumeLine)
    }
    buffer += decoder.decode()
    if (buffer) consumeLine(buffer)

    if (state.value.status === 'loading') {
      state.value = { status: content ? 'done' : 'empty', text: content, error: '' }
    }
    if (state.value.status === 'done' && content) cache.set(key, content)
  } catch (error: any) {
    if (error?.name !== 'AbortError' && controller === requestController) {
      state.value = { status: 'error', text: '', error: error?.message || $t('@DIFFAI:生成失败') }
    }
  } finally {
    if (controller === requestController) controller = null
  }
}

function refresh() {
  cache.delete(cacheKey())
  void generate(true)
}

function triggerAuto() {
  if (!props.auto || !hasModel.value) return
  if (props.scope === 'file' && !props.file) return
  void generate()
}

function scheduleAuto() {
  if (debounceTimer) clearTimeout(debounceTimer)
  debounceTimer = setTimeout(triggerAuto, 350)
}

watch(
  () => [
    props.file,
    props.fileRevision,
    props.revision,
    props.commitHash,
    props.source,
    props.scope,
    hasModel.value,
    locale.value,
    modelKey.value,
    props.auto
  ],
  () => {
    abort()
    restoreState()
    if (!hasModel.value) return
    scheduleAuto()
  },
  { immediate: true }
)

onBeforeUnmount(() => {
  abort()
  stopResize()
  if (debounceTimer) clearTimeout(debounceTimer)
})

const title = computed(() => props.scope === 'file'
  ? $t('@DIFFAI:AI 文件说明')
  : $t('@DIFFAI:AI 整体说明'))
const context = computed(() => {
  if (props.scope === 'file') return props.fileName || props.file
  return props.source === 'commit' ? $t('@DIFFAI:本次提交') : $t('@DIFFAI:未提交变更')
})
</script>

<template>
  <section v-if="hasModel" class="ai-diff-summary" :class="`is-${scope}`">
    <!-- 顶部拖拽手柄：往上拉调高本说明区（下方是展开/收起按钮与内容区） -->
    <div
      v-if="!collapsed"
      class="summary-resize-handle"
      role="separator"
      aria-orientation="horizontal"
      :aria-label="$t('@DIFFAI:拖拽调整高度')"
      @pointerdown="startResize"
    ></div>
    <header class="summary-head">
      <div class="summary-heading">
        <el-icon class="ai-badge"><Memo /></el-icon>
        <span class="summary-label">{{ title }}</span>
      </div>

      <span class="summary-context" :title="context">{{ context }}</span>
      <div class="summary-actions">
        <el-icon v-if="state.status === 'loading'" class="spin"><Loading /></el-icon>
        <el-button
          text
          size="small"
          :icon="FullScreen"
          :disabled="!state.text"
          :title="$t('@DIFFAI:弹窗查看')"
          @click="dialogVisible = true"
        />
        <el-button
          text
          size="small"
          :icon="Refresh"
          :disabled="state.status === 'loading'"
          :title="$t('@DIFFAI:重新生成')"
          @click="refresh"
        />
        <el-button
          text
          size="small"
          :icon="collapsed ? ArrowUp : ArrowDown"
          :title="collapsed ? $t('@DIFFAI:展开说明') : $t('@DIFFAI:收起说明')"
          @click="collapsed = !collapsed"
        />
      </div>
    </header>

    <div v-show="!collapsed" ref="bodyRef" class="summary-body" :style="bodyStyle">
      <MarkdownPreview v-if="state.text" :content="state.text" :allow-html="false" :theme="summaryMarkdownTheme" />
      <div v-else-if="state.status === 'loading'" class="summary-placeholder is-loading">
        {{ $t('@DIFFAI:正在生成差异说明...') }}
      </div>
      <div v-else-if="state.status === 'empty'" class="summary-placeholder">
        {{ scope === 'file' ? $t('@DIFFAI:该文件没有可总结的变更') : $t('@DIFFAI:没有可总结的变更') }}
      </div>
      <div v-else-if="state.status === 'no-model'" class="summary-placeholder">
        {{ state.error }}
      </div>
      <div v-else-if="state.status === 'error'" class="summary-error">
        <el-icon><Warning /></el-icon>
        <span class="err-msg">{{ state.error }}</span>
        <el-button text size="small" :icon="Refresh" @click="refresh">
          {{ $t('@DIFFAI:重试') }}
        </el-button>
      </div>
    </div>

    <!-- 弹窗：完整显示 AI 说明 -->
    <CommonDialog
      v-model="dialogVisible"
      :title="title"
      width="680px"
      type="flex"
      :close-on-click-modal="true"
      destroy-on-close
      custom-class="ai-summary-dialog"
    >
      <div class="dialog-context" v-if="context">{{ context }}</div>
      <div class="dialog-body">
        <MarkdownPreview v-if="state.text" :content="state.text" :allow-html="false" :theme="summaryMarkdownTheme" />
        <div v-else-if="state.status === 'loading'" class="summary-placeholder is-loading">
          {{ $t('@DIFFAI:正在生成差异说明...') }}
        </div>
        <div v-else class="summary-placeholder">
          {{ $t('@DIFFAI:暂无说明内容') }}
        </div>
      </div>
    </CommonDialog>
  </section>
</template>

<style scoped lang="scss">
.ai-diff-summary {
  position: relative;
  flex: 0 0 auto;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-container);
  overflow: hidden;
}

/* 顶部拖拽条：只占标题栏最上面 5px，不挡标题栏按钮（按钮居中，顶部留白 > 6px） */
.summary-resize-handle {
  position: absolute;
  left: 0;
  right: 0;
  top: 0;
  height: 5px;
  z-index: 2;
  cursor: var(--cursor-row-resize);
  touch-action: none;

  &::after {
    content: '';
    position: absolute;
    left: 50%;
    top: 50%;
    width: 32px;
    height: 2px;
    border-radius: 1px;
    background: var(--text-tertiary, var(--text-meta));
    opacity: 0.35;
    transform: translate(-50%, -50%);
    transition: opacity var(--transition-fast), background var(--transition-fast);
  }

  &:hover::after {
    opacity: 0.85;
    background: var(--color-primary);
  }
}

.ai-diff-summary.is-overall {
  /* 2026-10-04：这里原本是 border-left: 3px/4px 的**侧边色条**，属
   PRODUCT.md 反参考里禁掉的形态（禁在卡片/列表项/callout 上用 >1px 的
   border-left 当彩色强调）。已换成「同色系淡底 + 1px 同色系描边」，
   语义（这里是成功/失败/冲突）不变，权重不再靠一根竖条。 */
  border: 1px solid color-mix(in srgb, var(--color-primary) 22%, transparent);
  background: color-mix(in srgb, var(--color-primary) 3%, var(--bg-container));
}

.summary-head {
  min-height: 36px;
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  padding: 4px var(--spacing-md);
  background: color-mix(in srgb, var(--bg-panel) 88%, transparent);
}

.summary-heading,
.summary-actions {
  display: flex;
  align-items: center;
  flex: 0 0 auto;
}

.summary-heading { gap: 6px; }
.summary-actions { margin-left: auto; gap: 2px; }
.ai-badge {
  width: 20px;
  height: 20px;
  border-radius: var(--radius-base);
  background: color-mix(in srgb, var(--color-primary) 9%, transparent);
  color: color-mix(in srgb, var(--color-primary) 82%, var(--text-primary));
  font-size: var(--font-size-mid);
}
.summary-label {
  color: var(--text-primary);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-semibold);
}

.summary-context {
  min-width: 0;
  overflow: hidden;
  color: var(--text-meta);
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 120px;
}

.summary-body {
  max-height: 180px;
  min-height: 40px;
  overflow: auto;
  padding: 8px var(--spacing-md) 10px;
  color: var(--text-primary);
  font-size: var(--font-size-sm);
}

/* 主题会给 .md-preview 铺自己的底色（github 白 / github-dark #0d1117）。
   这里把它让掉：说明区是嵌在面板里的一段文字，底色该由面板（--bg-container 等）决定，
   否则深色下会看到"面板一块深色 + 里面再一块更深"的夹心。padding 同理，由外层给。 */
.summary-body :deep(.md-preview) { padding: 0; background: transparent; }
.summary-body :deep(.md-preview p:last-child),
.summary-body :deep(.md-preview ul:last-child),
.summary-body :deep(.md-preview ol:last-child) { margin-bottom: 0; }

.summary-placeholder { color: var(--text-meta); line-height: 24px; }
.summary-placeholder.is-loading { color: var(--text-secondary); }
.summary-error {
  display: flex;
  align-items: center;
  gap: var(--spacing-xs);
  color: var(--color-danger, var(--color-danger));
}
.err-msg { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.spin { animation: ai-spin 1s linear infinite; color: var(--color-primary); }

@keyframes ai-spin {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

/* 弹窗样式 */
.ai-summary-dialog :deep(.el-dialog__body) {
  padding: 0;
}

.dialog-context {
  padding: 8px var(--spacing-lg) 0;
  color: var(--text-meta);
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  word-break: break-all;
}

.dialog-body {
  max-height: 60vh;
  overflow: auto;
  padding: var(--spacing-md) var(--spacing-lg) var(--spacing-lg);
  font-size: var(--font-size-base);
  line-height: var(--line-height-normal);
}

.dialog-body :deep(.md-preview) { padding: 0; background: transparent; }

@media (max-width: 720px) {
  .summary-context { display: none; }
  .summary-head { gap: var(--spacing-xs); padding-inline: var(--spacing-sm); }
  .summary-body { max-height: 140px; padding-inline: var(--spacing-sm); }
}
</style>
