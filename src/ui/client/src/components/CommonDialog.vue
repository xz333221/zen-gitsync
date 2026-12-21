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
import { $t } from '@/lang/static'
import { computed, nextTick, useId } from 'vue'
import { ElDialog } from 'element-plus'

// 定义弹窗尺寸枚举
type DialogSize = 'small' | 'medium' | 'large' | 'extra-large' | 'fullscreen'
type DialogType = 'default' | 'flex' | 'full-height'

interface Props {
  // 基础属性
  modelValue: boolean
  title: string
  size?: DialogSize
  type?: DialogType
  
  // 高级属性
  width?: string
  height?: string
  top?: string
  
  // 功能属性
  closeOnClickModal?: boolean
  closeOnPressEscape?: boolean
  destroyOnClose?: boolean
  draggable?: boolean
  
  // 样式相关
  customClass?: string
  /** 遮罩层自定义类名（透传给 el-dialog 的 modal-class，例如 npm-sync-overlay） */
  modalClass?: string
  appendToBody?: boolean
  lockScroll?: boolean
  zIndex?: number
  /** 是否显示右上角关闭按钮（透传 el-dialog 的 show-close） */
  showClose?: boolean
  // 高度控制：'fixed' 使用固定高度 calc(100% - offset)；'max' 使用最大高度
  heightMode?: 'fixed' | 'max'
  // 计算高度时的偏移量（例如头尾合计占用高度），默认 '160px'
  heightOffset?: string
  
  // 按钮配置
  showFooter?: boolean
  confirmText?: string
  cancelText?: string
  showCancel?: boolean
  confirmLoading?: boolean
}

const props = withDefaults(defineProps<Props>(), {
  size: 'medium',
  type: 'default',
  top: '50px',
  closeOnClickModal: false,
  closeOnPressEscape: true,
  destroyOnClose: false,
  draggable: false,
  appendToBody: true,
  lockScroll: true,
  showClose: true,
  heightMode: 'max',
  heightOffset: '100px',
  showFooter: false,
  confirmText: $t('@803A9:确定'),
  cancelText: $t('@803A9:取消'),
  showCancel: true,
  confirmLoading: false
})

// 定义事件
interface Emits {
  (e: 'update:modelValue', value: boolean): void
  (e: 'confirm'): void
  (e: 'cancel'): void
  (e: 'close'): void
  (e: 'opened'): void
  (e: 'closed'): void
}

const emit = defineEmits<Emits>()

// 计算弹窗尺寸
const dialogWidth = computed(() => {
  if (props.width) return props.width

  switch (props.size) {
    case 'small':
      return '30%'
    case 'medium':
      return '50%'
    case 'large':
      return '80%'
    case 'extra-large':
      return '90%'
    case 'fullscreen':
      return '100vw'
    default:
      return '50%'
  }
})

// a11y: 用 useId 给标题生成稳定 id,让 el-dialog 的 aria-labelledby 引用
const titleId = useId()
// 记录触发对话框打开的元素,关闭后归还焦点(WCAG 2.4.3 focus order)
let previouslyFocused: HTMLElement | null = null

function handleOpened() {
  emit('opened')
  // 焦点陷阱:打开后聚焦对话框内第一个可聚焦元素(关闭按钮或第一个表单控件)
  nextTick(() => {
    const dialogEl = document.querySelector('.el-dialog__wrapper:not([style*="display: none"]) .el-dialog')
    if (!dialogEl) return
    const focusable = dialogEl.querySelector<HTMLElement>(
      'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])'
    )
    ;(focusable || dialogEl as HTMLElement).focus?.()
  })
}

function handleClosed() {
  emit('closed')
  // 关闭后归还焦点
  if (previouslyFocused && typeof previouslyFocused.focus === 'function') {
    nextTick(() => previouslyFocused?.focus())
    previouslyFocused = null
  }
}

// 拦截 modelValue 由 false→true 的瞬间,记录触发元素
function handleUpdateModelValue(next: boolean) {
  if (next && !props.modelValue) {
    previouslyFocused = document.activeElement as HTMLElement | null
  }
  emit('update:modelValue', next)
}

const dialogTop = computed(() => {
  if (props.size === 'fullscreen') return '0'
  return props.top
})

// 计算弹窗高度
// 移除 --dialog-height 相关计算，改为使用全局样式控制高度

// 计算CSS类
const dialogClass = computed(() => {
  const classes = []
  
  if (props.customClass) {
    classes.push(props.customClass)
  }
  
  if (props.type === 'flex') {
    classes.push('common-dialog--flex')
  }
  
  if (props.type === 'full-height') {
    classes.push('common-dialog--full-height')
  }

  if (props.size === 'fullscreen') {
    classes.push('common-dialog--fullscreen')
  }
  
  return classes.join(' ')
})

// 计算高度/最大高度的内联样式，覆盖全局默认 max-height
const dialogStyle = computed(() => {
  if (props.size === 'fullscreen') {
    return { height: '100vh', maxHeight: '100vh' }
  }
  const calc = `calc(100% - ${props.heightOffset})`
  if (props.heightMode === 'fixed') {
    return { height: calc }
  }
  // 默认模式：最大高度
  return { maxHeight: calc }
})

// 事件处理
function handleClose() {
  emit('update:modelValue', false)
  emit('close')
}

function handleConfirm() {
  emit('confirm')
}

function handleCancel() {
  emit('cancel')
  handleClose()
}
</script>

<template>
  <el-dialog
    :model-value="modelValue"
    :title="title"
    :width="dialogWidth"
    :top="dialogTop"
    :style="dialogStyle"
    :z-index="zIndex"
    :fullscreen="size === 'fullscreen'"
    :close-on-click-modal="closeOnClickModal"
    :close-on-press-escape="closeOnPressEscape"
    :destroy-on-close="destroyOnClose"
    :draggable="draggable"
    :class="dialogClass"
    :show-close="showClose"
    :modal-class="modalClass"
    data-dialog-shell="common"
    :append-to-body="appendToBody"
    :lock-scroll="lockScroll"
    :aria-modal="true"
    :aria-labelledby="titleId"
    role="dialog"
    @close="handleClose"
    @update:model-value="handleUpdateModelValue"
    @opened="handleOpened"
    @closed="handleClosed"
  >
    <!-- 重写 header 把 title span 绑定到 titleId,供 aria-labelledby 引用 -->
    <template #header="{ titleClass }">
      <span :id="titleId" :class="['el-dialog__title', titleClass]" role="heading" aria-level="2">
        {{ title }}
      </span>
    </template>

    <!-- 主要内容区域 -->
    <slot />

    <!-- 底部按钮区域 -->
    <template #footer v-if="showFooter || $slots.footer">
      <slot name="footer">
        <div class="common-dialog__footer">
          <el-button v-if="showCancel" type="button" @click="handleCancel">
            {{ cancelText }}
          </el-button>
          <el-button
            type="primary"
            :loading="confirmLoading"
            @click="handleConfirm"
          >
            {{ confirmText }}
          </el-button>
        </div>
      </slot>
    </template>
  </el-dialog>
</template>


<style scoped lang="scss">
// 通用底部按钮样式
.common-dialog__footer {
  display: flex;
  align-items: center;
  justify-content: flex-end;
  gap: var(--spacing-md);
  width: 100%;

  .el-button {
    min-width: 88px;
    border-radius: var(--btn-radius);
  }

  /* flex gap 已是 12px；清掉 EP 默认相邻按钮 margin-left:12px，避免叠成 24px */
  :deep(.el-button + .el-button) {
    margin-left: 0;
  }
}

// flex布局弹窗
:deep(.common-dialog--flex) {
  .el-dialog {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: auto !important;
    max-height: 90vh;
  }
  .el-dialog__header,
  .el-dialog__footer {
    flex: 0 0 auto;
  }

  .el-dialog__body {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    padding: var(--spacing-md);
    box-sizing: border-box;
    overflow-x: hidden;
    overflow-y: auto;
    /* 滚到底时不要把滚动链传给背后的页面 */
    overscroll-behavior: contain;
  }
}

:deep(.common-dialog--fullscreen) {
  .el-dialog {
    margin: 0;
    border-radius: 0;
    width: 100vw;
    height: 100vh !important;
    max-height: 100vh !important;
  }

  &.common-dialog--flex {
    .el-dialog {
      max-height: 100vh !important;
      width: 100vw;
      height: 100vh !important;
    }
  }
}

// 全高度弹窗
:deep(.common-dialog--full-height) {
  .el-dialog {
    display: flex;
    flex-direction: column;
    min-height: 0;
    height: auto;
  }
  .el-dialog__header,
  .el-dialog__footer {
    flex: 0 0 auto;
  }

  .el-dialog__body {
    display: flex;
    flex-direction: column;
    flex: 1;
    min-height: 0;
    overflow-x: hidden;
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 8px var(--spacing-md) var(--spacing-md);
    box-sizing: border-box;
  }
}
</style>
