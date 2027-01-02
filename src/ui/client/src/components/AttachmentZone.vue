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
import { computed, ref, onBeforeUnmount } from 'vue'
import { ElImageViewer, ElMessage } from 'element-plus'
// 手动 import ElImageViewer 时 unplugin-vue-components 不会自动加载它的 CSS,
// 没这行 viewer 的 wrapper position 会是 static、mask 透明、遮罩不显示。
// 其他 EP 组件都是模板用法(resolver 自动 import CSS),只需 image-viewer 单独引。
// 注意:引 css.mjs 而不是 index.mjs——index.mjs 会触发 ../../base/style 的全量 reset,
// 在深色主题下会让 body / 部分容器背景变成 base.css 的兜底浅色(实测右侧 log-list 区域
// 会被冲淡)。css.mjs 只带 image-viewer 自身 + theme-chalk/el-image-viewer.css,够用且无副作用。
import 'element-plus/es/components/image-viewer/style/css.mjs'
import { $t } from '@/lang/static'

interface AttachmentItem {
  id: string
  originalName: string
  mimeType: string
  size: number
  ext: string
  absolutePath?: string
}

const props = defineProps<{
  attachments: AttachmentItem[]
  isImage: (att: AttachmentItem) => boolean
  humanSize: (n: number) => string
  isUploading: boolean
  /** 上传进度（done/total，例如 1/2）：传了它时上传按钮显示「上传中 1/2」（复审 W6） */
  uploadProgress?: { done: number; total: number } | null
  isPasteHover: boolean
  onPick: () => void
  onRemove: (att: AttachmentItem) => void
  /**
   * 原始文件的 URL 前缀，默认 §17 的任务/子任务端点。
   *
   * 主 Agent 控制台的**草稿附件**必须覆盖它：那一刻任务还不存在，文件躺在服务端
   * 暂存区 `_dispatch/` 里，任务侧端点靠 tasks.json 反查根本找不到 → 缩略图与预览
   * 全 404。派发成功后附件已搬进任务目录，同一张图又该走默认端点了。
   */
  rawBase?: string
}>()

/** 附件原始文件地址；只差一个前缀，集中在这里拼，避免三处各写一遍 */
function rawOf(att: AttachmentItem): string {
  return `${props.rawBase || '/api/workbench/attachments'}/${att.id}/raw`
}

const emit = defineEmits<{
  (e: 'paste', evt: ClipboardEvent): void
  (e: 'drop', evt: DragEvent): void
  (e: 'dragover', evt: DragEvent): void
  (e: 'dragenter', evt: DragEvent): void
  (e: 'dragleave', evt: DragEvent): void
}>()

// 图片预览：抽出所有图片附件，supports 左右切换
const imageList = computed(() =>
  props.attachments.filter(a => props.isImage(a))
)
const previewUrls = computed(() =>
  imageList.value.map(a => rawOf(a))
)
const previewIndex = ref(0)
const previewVisible = ref(false)

function previewAttachment(att: AttachmentItem) {
  if (props.isImage(att)) {
    const idx = imageList.value.findIndex(x => x.id === att.id)
    previewIndex.value = idx >= 0 ? idx : 0
    previewVisible.value = true
  } else {
    // 非图片：交给浏览器原生处理（PDF/纯文本/JSON 等会直接展示，其他会下载）
    window.open(rawOf(att), '_blank', 'noopener')
  }
}
function closePreview() {
  previewVisible.value = false
}

// ── 右键菜单：复制图片 ─────────────────────────────────────
interface ContextMenuState {
  visible: boolean
  x: number
  y: number
  att: AttachmentItem | null
}
const contextMenu = ref<ContextMenuState>({ visible: false, x: 0, y: 0, att: null })
const copyBusy = ref(false)

function openContextMenu(att: AttachmentItem, evt: MouseEvent) {
  // 只对图片附件提供此能力
  if (!props.isImage(att)) return
  evt.preventDefault()
  // 防止菜单溢出到屏幕右下外
  const maxX = window.innerWidth - 180
  const maxY = window.innerHeight - 120
  contextMenu.value = {
    visible: true,
    x: Math.min(evt.clientX, maxX),
    y: Math.min(evt.clientY, maxY),
    att
  }
}

function closeContextMenu() {
  if (contextMenu.value.visible) {
    contextMenu.value.visible = false
  }
}

async function copyImageToClipboard() {
  const att = contextMenu.value.att
  if (!att || copyBusy.value) return
  closeContextMenu()

  if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
    ElMessage({
      type: 'warning',
      message: $t('@WORKBENCH:当前浏览器不支持复制图片')
    })
    return
  }

  copyBusy.value = true
  try {
    const res = await fetch(rawOf(att), {
      credentials: 'same-origin'
    })
    if (!res.ok) throw new Error(`HTTP ${res.status}`)
    const blob = await res.blob()
    // 浏览器只接受 png/jpeg 等常见格式；非常规 mime 时回退为 png
    const type = ['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(blob.type)
      ? blob.type
      : 'image/png'
    const item = new ClipboardItem({ [type]: blob })
    await navigator.clipboard.write([item])
    ElMessage({
      type: 'success',
      message: $t('@WORKBENCH:图片已复制到剪贴板'),
      duration: 1800
    })
  } catch (err: any) {
    ElMessage({
      type: 'error',
      message: $t('@WORKBENCH:复制失败 {error}', { error: err?.message || '' })
    })
  } finally {
    copyBusy.value = false
  }
}

// 全局 click/滚轮/缩放 关闭菜单
if (typeof window !== 'undefined') {
  window.addEventListener('click', closeContextMenu)
  window.addEventListener('scroll', closeContextMenu, true)
  window.addEventListener('blur', closeContextMenu)
}
onBeforeUnmount(() => {
  if (typeof window === 'undefined') return
  window.removeEventListener('click', closeContextMenu)
  window.removeEventListener('scroll', closeContextMenu, true)
  window.removeEventListener('blur', closeContextMenu)
})
</script>

<template>
  <div
    class="wb-attachments"
    :class="{ 'is-paste-hover': isPasteHover }"
    @paste="emit('paste', $event)"
    @drop.prevent="emit('drop', $event)"
    @dragover.prevent="emit('dragover', $event)"
    @dragenter.prevent="emit('dragenter', $event)"
    @dragleave="emit('dragleave', $event)"
  >
    <div class="wb-attachments__head">
      <span class="wb-attachments__label">
        {{ $t('@WORKBENCH:附件') }}
        <!-- 只报个数：数量不设上限，写成 "N / 9" 会让人以为还剩几个能加 -->
        <span class="wb-attachments__count">{{ attachments.length }}</span>
      </span>
      <button
        class="wb-attachments__add"
        :disabled="isUploading"
        @click="onPick"
      >
        {{
          isUploading
            ? (uploadProgress && uploadProgress.total > 0
                ? $t('@WORKBENCH:上传中 {done}/{total}', { done: uploadProgress.done, total: uploadProgress.total })
                : $t('@WORKBENCH:上传中…'))
            : $t('@WORKBENCH:添加附件')
        }}
      </button>
    </div>
    <div v-if="isPasteHover" class="wb-attachments__paste-hint">
      {{ $t('@WORKBENCH:粘贴图片以快速添加') }}
    </div>
    <ul v-if="attachments.length > 0" class="wb-attachments__list">
      <li v-for="att in attachments" :key="att.id" class="wb-attachment">
        <button
          type="button"
          class="wb-attachment__preview"
          :title="$t('@WORKBENCH:点击预览')"
          @click="previewAttachment(att)"
          @contextmenu="openContextMenu(att, $event)"
        >
          <div class="wb-attachment__icon" :class="{ 'wb-attachment__icon--img': isImage(att) }">
            <img
              v-if="isImage(att)"
              :src="rawOf(att)"
              :alt="att.originalName"
              loading="lazy"
            />
            <span v-else>{{ att.ext.toUpperCase() }}</span>
          </div>
          <div class="wb-attachment__meta">
            <div class="wb-attachment__name" :title="`${att.originalName} (${humanSize(att.size)})`">{{ att.originalName }}</div>
          </div>
        </button>
        <button class="wb-attachment__del" @click.stop="onRemove(att)" :title="$t('@WORKBENCH:删除')">×</button>
      </li>
    </ul>
  </div>
  <!--
    el-image-viewer 自己通过内部 <Teleport to="body" :disabled="!teleported"> 把遮罩渲染到 body。
    不要在外面再包一层 <teleport to="body"> —— 嵌套 Teleport 在 element-plus 2.11.x 下会让组件
    的 v-if 容器内残留占位、且内部 Teleport 因找不到正确锚点而不挂载，导致点击图片无反应。
    显式传 :teleported="true" 是为了保证内部 Teleport 启用（默认是 undefined 关闭）。
  -->
  <el-image-viewer
    v-if="previewVisible && previewUrls.length > 0"
    :url-list="previewUrls"
    :initial-index="previewIndex"
    :hide-on-click-modal="true"
    :teleported="true"
    @close="closePreview"
  />

  <!-- 右键菜单：仅图片附件可用 -->
  <teleport to="body">
    <ul
      v-if="contextMenu.visible && contextMenu.att && isImage(contextMenu.att)"
      class="wb-ctx-menu"
      :style="{ top: contextMenu.y + 'px', left: contextMenu.x + 'px' }"
      @contextmenu.prevent
    >
      <li
        class="wb-ctx-menu__item"
        :class="{ 'is-disabled': copyBusy }"
        @click="copyImageToClipboard"
      >
        <span class="wb-ctx-menu__icon" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">
            <rect x="9" y="9" width="11" height="11" rx="2"></rect>
            <path d="M5 15V5a2 2 0 0 1 2-2h10"></path>
          </svg>
        </span>
        <span>{{ $t('@WORKBENCH:复制图片') }}</span>
      </li>
    </ul>
  </teleport>
</template>

<style scoped lang="scss">
.wb-ctx-menu {
  position: fixed;
  z-index: var(--z-menu-float);
  min-width: 140px;
  margin: 0;
  padding: 4px;
  list-style: none;
  background: var(--bg-container);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: var(--shadow-md);
  user-select: none;
  font-size: var(--font-size-mid);

  &__item {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 10px;
    border-radius: var(--radius-base);
    cursor: pointer;
    color: var(--text-primary);

    &:hover {
      background: var(--tint-primary-12);
      color: var(--color-primary);
    }

    &.is-disabled {
      cursor: progress;
      opacity: var(--disabled-opacity);
    }
  }

  &__icon {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    width: 16px;
    height: 16px;
  }
}
</style>

<!--
  wb-attachments / wb-attachment / wb-attachments__add 等样式已抽到
  src/ui/client/src/styles/workbench.scss（全局）。这里不再重复定义。
  若需要在本组件内补充局部微调，可写 <style scoped> 并用 :deep() 穿透。
-->
