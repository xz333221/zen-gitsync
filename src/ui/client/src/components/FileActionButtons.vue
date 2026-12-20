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
import { computed } from 'vue'
import { Lock, LockOpen as Unlock, RotateCw as RefreshRight, X as Close, Settings } from 'kubai-icons-vue/line'

interface Props {
  filePath: string
  fileType: string
  isLocked?: boolean
  isLocking?: boolean
  showLockButton?: boolean // 是否显示锁定按钮，默认true
}

const props = withDefaults(defineProps<Props>(), {
  isLocked: false,
  isLocking: false,
  showLockButton: true
})

const emit = defineEmits<{
  toggleLock: [filePath: string]
  stage: [filePath: string]
  unstage: [filePath: string]
  revert: [filePath: string]
  manageLockedFiles: []
}>()

// 根据文件类型获取操作按钮配置
const actionButtons = computed(() => {
  switch (props.fileType) {
    case 'added':
      return [
        {
          type: 'unstage',
          tooltip: $t('@0883F:取消暂存'),
          buttonType: 'warning',
          icon: '-',
          handler: () => emit('unstage', props.filePath)
        }
      ]
    case 'modified':
    case 'deleted':
      return [
        {
          type: 'stage',
          tooltip: $t('@0883F:添加到暂存区'),
          buttonType: 'success',
          icon: '+',
          handler: () => emit('stage', props.filePath)
        },
        {
          type: 'revert',
          tooltip: $t('@0883F:撤回修改'),
          buttonType: 'danger',
          icon: RefreshRight,
          handler: () => emit('revert', props.filePath)
        }
      ]
    case 'untracked':
      return [
        {
          type: 'stage',
          tooltip: $t('@0883F:添加到暂存区'),
          buttonType: 'success',
          icon: '+',
          handler: () => emit('stage', props.filePath)
        },
        {
          type: 'delete',
          tooltip: $t('@0883F:删除文件'),
          buttonType: 'danger',
          icon: Close,
          handler: () => emit('revert', props.filePath)
        }
      ]
    default:
      return []
  }
})

// 处理锁定切换
function handleToggleLock(event: Event) {
  event.stopPropagation()
  emit('toggleLock', props.filePath)
}

// 处理操作按钮点击
function handleActionClick(handler: () => void, event: Event) {
  event.stopPropagation()
  handler()
}

// 处理管理锁定文件
function handleManageLockedFiles(event: Event) {
  event.stopPropagation()
  emit('manageLockedFiles')
}
</script>

<template>
  <div class="file-action-buttons">
    <!-- 锁定/解锁按钮 -->
    <el-tooltip 
      v-if="showLockButton"
      :content="isLocking ? $t('@0883F:处理中...') : (isLocked ? $t('@0883F:解锁文件') : $t('@0883F:锁定文件'))" 
      placement="top" 
      :disabled="isLocking"
      :show-after="200"
    >
      <el-button
        :type="isLocked ? 'danger' : 'info'"
        size="small"
        text
        :loading="isLocking"
        :disabled="isLocking"
        @click="handleToggleLock"
        class="file-action-btn"
      >
        <el-icon v-if="!isLocking" size="16">
          <component :is="isLocked ? Lock : Unlock" />
        </el-icon>
      </el-button>
    </el-tooltip>
    
    <!-- 管理锁定文件按钮（只在文件被锁定时显示） -->
    <el-tooltip 
      v-if="isLocked"
      :content="$t('@13D1C:管理锁定文件')" 
      placement="top" 
      :show-after="200"
    >
      <el-button
        type="warning"
        size="small"
        text
        @click="handleManageLockedFiles"
        class="file-action-btn"
      >
        <el-icon size="16"><Settings /></el-icon>
      </el-button>
    </el-tooltip>
    
    <!-- 动态操作按钮（锁定文件也显示:锁定语义=不随提交走,不影响暂存/撤回等文件操作） -->
    <template v-for="action in actionButtons" :key="action.type">
      <el-tooltip :content="action.tooltip" placement="top"  :show-after="200">
        <el-button
          :type="action.buttonType"
          size="small"
          text
          @click="(e: Event) => handleActionClick(action.handler, e)"
          class="file-action-btn"
        >
          <el-icon v-if="typeof action.icon !== 'string'" size="16">
            <component :is="action.icon" />
          </el-icon>
          <span v-else style="font-size: var(--font-size-md); font-weight: bold;">{{ action.icon }}</span>
        </el-button>
      </el-tooltip>
    </template>
  </div>
</template>

<style scoped lang="scss">
.file-action-buttons {
  display: flex;
  align-items: center;
  justify-content: center;
  margin-left: auto;
}

.file-action-btn {
  padding: var(--spacing-sm);
  min-width: 24px;
  height: 24px;
}
</style>
