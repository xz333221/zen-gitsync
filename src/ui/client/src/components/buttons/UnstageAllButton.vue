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
import { computed } from 'vue'
import { useGitStore } from '@stores/gitStore'
import { RotateCcw as RefreshLeft } from 'kubai-icons-vue/line'
import IconButton from '@components/IconButton.vue'

interface Props {
  from?: 'form' | 'drawer' | 'status'
}

const props = withDefaults(defineProps<Props>(), {
  from: 'form'
})

const emit = defineEmits<{
  click: []
}>()

const gitStore = useGitStore()

// 计算已暂存文件数量
const stagedFilesCount = computed(() => {
  return gitStore.fileList.filter(file =>
    ['staged', 'renamed', 'added'].includes(file.type)
  ).length
})

// 计算是否有已暂存的更改
const hasStagedChanges = computed(() => {
  return stagedFilesCount.value > 0
})

// 计算按钮禁用状态
const isDisabled = computed(() => {
  return !hasStagedChanges.value
})

// 计算提示文本
const tooltipText = computed(() => {
  if (!hasStagedChanges.value) {
    return '没有已暂存的更改'
  }
  return '取消暂存所有文件（git reset HEAD）'
})

// 处理点击事件
async function handleClick() {
  emit('click')
  try {
    const result = await gitStore.resetHead()
    if (result) {
      // 触发状态更新事件
      gitStore.fetchStatus()
    }
  } catch (error) {
    console.error('取消暂存失败:', error)
  }
}
</script>

<template>
  <div class="unstage-all-button" v-if="hasStagedChanges">
    <!-- 图标按钮模式 (from === 'status') -->
    <IconButton
      v-if="props.from === 'status'"
      :tooltip="tooltipText"
      size="medium"
      :disabled="isDisabled"
      :loading="gitStore.isResetting"
      hover-color="var(--color-warning)"
      @click="handleClick"
    >
      <el-icon><RefreshLeft /></el-icon>
    </IconButton>
    
    <!-- 文字按钮模式 (from !== 'status') -->
    <el-tooltip v-else :content="tooltipText" placement="top" :show-after="200">
      <el-button
        type="warning"
        @click="handleClick"
        :loading="gitStore.isResetting"
        :disabled="isDisabled"
        :class="`from-${props.from}`"
      >
        取消暂存所有
        <span v-if="stagedFilesCount > 0">({{ stagedFilesCount }})</span>
      </el-button>
    </el-tooltip>
  </div>
</template>

<style scoped lang="scss">
// 文字按钮模式的样式
.unstage-all-button {
  :deep(.el-button.from-drawer) {
    padding: 6px var(--spacing-md);
    font-size: var(--font-size-sm);
    /* 抽屉里全组按钮统一 40px（GitOperationsButton 的 .group-buttons 定的）。
       这里必须显式跟到 40 而不是留 32 —— 本条选择器编译后是
       `.unstage-all-button[data-v] .el-button.from-drawer`（0,4,0），
       比 `.group-buttons[data-v] .el-button`（0,3,0）特异性更高，
       所以抽屉里唯独这颗按钮会比同组其它按钮矮 8px。
       别家（StageButton / CommitButton / PushButton）的 from-drawer 写的是
       `.xxx.from-drawer`（0,3,0），平权时被 .group-buttons 的定义盖住，才没露出来。 */
    height: 40px;
  }

  :deep(.el-button.from-form) {
    padding: 10px var(--spacing-lg);
    height: 40px;
  }
}
</style>
