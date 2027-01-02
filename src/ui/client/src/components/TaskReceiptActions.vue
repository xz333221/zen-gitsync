<!-- 任务回执摘要下方的可操作按钮条 + 可展开详情（复审 C2：默认收起日志/路径/任务 ID） -->
<script setup lang="ts">
import { ref } from 'vue'
import { ElMessage } from 'element-plus'
import { $t } from '@/lang/static'
import { copyTextToClipboard } from '@/utils/clipboard'
import type { TaskReceiptInfo } from '@/utils/taskReceipt'

const props = defineProps<{ receipt: TaskReceiptInfo }>()
const emit = defineEmits<{ 'open-task': [taskId: string] }>()

const open = ref(false)

async function copyTaskId() {
  if (!props.receipt.taskId) return
  const ok = await copyTextToClipboard(props.receipt.taskId)
  if (ok) ElMessage.success($t('@AGENT:已复制任务 ID'))
  else ElMessage.error($t('@AGENT:复制失败'))
}
</script>

<template>
  <div class="wb-receipt-actions" :class="`is-${receipt.statusKind}`" data-testid="task-receipt-actions">
    <div class="wb-receipt-actions__btns">
      <button
        v-if="receipt.taskId"
        type="button"
        class="wb-receipt-btn wb-receipt-btn--primary"
        @click="emit('open-task', receipt.taskId)"
      >{{ $t('@AGENT:打开任务') }}</button>
      <button
        type="button"
        class="wb-receipt-btn"
        :aria-expanded="open"
        @click="open = !open"
      >{{ open ? $t('@AGENT:收起详情') : $t('@AGENT:查看输出') }}</button>
      <button
        v-if="receipt.taskId"
        type="button"
        class="wb-receipt-btn"
        @click="copyTaskId"
      >{{ $t('@AGENT:复制任务 ID') }}</button>
    </div>

    <div v-if="open" class="wb-receipt-detail">
      <div v-if="receipt.errorText" class="wb-receipt-detail__block">
        <div class="wb-receipt-detail__label">{{ $t('@AGENT:错误信息') }}</div>
        <pre class="wb-receipt-detail__pre is-error">{{ receipt.errorText }}</pre>
      </div>
      <div v-if="receipt.outputTail" class="wb-receipt-detail__block">
        <div class="wb-receipt-detail__label">{{ $t('@AGENT:执行输出结尾（截取）') }}</div>
        <pre class="wb-receipt-detail__pre">{{ receipt.outputTail }}</pre>
      </div>
      <p v-if="!receipt.errorText && !receipt.outputTail" class="wb-receipt-detail__empty">
        {{ $t('@AGENT:没有更多输出内容') }}
      </p>
      <div v-if="receipt.taskId" class="wb-receipt-detail__id">{{ $t('@AGENT:任务 ID：{id}', { id: receipt.taskId }) }}</div>
    </div>
  </div>
</template>

<style scoped>
/* 整块底色 + 统一小圆角，无描边、无单边色条（遵循用户 UI 偏好） */
.wb-receipt-actions {
  margin: 4px 0 8px;
  max-width: 560px;
  font-size: 12px;
}
.wb-receipt-actions__btns {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}
.wb-receipt-btn {
  appearance: none;
  border: none;
  cursor: pointer;
  padding: 4px 10px;
  border-radius: var(--radius-sm, 4px);
  font-size: 12px;
  line-height: 1.4;
  color: var(--text-secondary, #606266);
  background: var(--color-fill-secondary, rgba(0, 0, 0, 0.05));
  transition: background 0.15s ease, color 0.15s ease;
}
.wb-receipt-btn:hover {
  background: var(--color-fill, rgba(0, 0, 0, 0.09));
  color: var(--text-primary, #303133);
}
.wb-receipt-btn--primary {
  color: var(--color-primary, #2563eb);
  background: var(--color-primary-light-9, rgba(37, 99, 235, 0.1));
}
.wb-receipt-btn--primary:hover {
  background: var(--color-primary-light-8, rgba(37, 99, 235, 0.16));
  color: var(--color-primary, #2563eb);
}
.wb-receipt-detail {
  margin-top: 6px;
  padding: 10px 12px;
  border-radius: var(--radius-sm, 4px);
  background: var(--color-fill-secondary, rgba(0, 0, 0, 0.05));
  color: var(--text-secondary, #606266);
}
.wb-receipt-detail__label {
  font-weight: 600;
  margin-bottom: 4px;
}
.wb-receipt-detail__pre {
  margin: 0 0 8px;
  max-height: 240px;
  overflow: auto;
  white-space: pre-wrap;
  word-break: break-word;
  font-family: var(--font-mono, Consolas, monospace);
  font-size: 12px;
}
.wb-receipt-detail__pre.is-error {
  color: var(--color-danger, #dc2626);
}
.wb-receipt-detail__empty {
  margin: 0 0 6px;
}
.wb-receipt-detail__id {
  font-size: 11px;
  opacity: 0.85;
  user-select: all;
}
</style>
