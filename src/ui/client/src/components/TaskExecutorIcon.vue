<script setup lang="ts">
// 任务执行器的品牌图标：claude / opencode / codex / codebuddy / pi / codearts / qoder / mcode / dsh 各一张官方标。
// 统一收口成组件的原因：执行按钮下拉、派发控制台、设置弹窗三处都要用，
// 图标路径和尺寸口径只写一遍，以后加执行器也只改 utils/executorIcons.ts。
//
// 尺寸用 1em 跟随父级 font-size：塞进 11px 的按钮和 14px 的菜单项
// 都能自动对齐文字，不用每处再写死 px。
//
// codex 标是纯黑单色（OpenAI 结），深色主题下要反相成白色 —— 打 .icon-invert-dark，
// 规则与理由见 styles/dark-theme.scss。codebuddy 是官方彩色标（青绿渐变底），
// 深浅色都不反相。pi 是官方三色标（珊瑚/蓝/黄，pi.dev/logo-auto.svg，334 字节），
// 同样深浅都不反相。
import { computed } from 'vue'
import { executorIconSrc } from '@/utils/executorIcons'
import type { TaskExecutorId } from '@/utils/taskExecutor'

const props = defineProps<{ executor: TaskExecutorId }>()

const src = computed(() => executorIconSrc(props.executor))
</script>

<template>
  <img
    :src="src"
    alt=""
    class="task-executor-icon"
    :class="{ 'icon-invert-dark': executor === 'codex' }"
    draggable="false"
  />
</template>

<style scoped>
.task-executor-icon {
  width: 1em;
  height: 1em;
  object-fit: contain;
  display: inline-block;
  vertical-align: -0.125em;
}
</style>
