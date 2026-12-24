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
import { ref, computed } from 'vue'
import { useGitStore } from '@stores/gitStore'
import { RotateCw as RefreshRight, Download, Cable as Connection, Pencil as Edit, Info as InfoFilled } from 'kubai-icons-vue/line'
import IconButton from '@components/IconButton.vue'
import StageButton from '@/components/buttons/StageButton.vue'
import UnstageAllButton from '@/components/buttons/UnstageAllButton.vue'
import CommitButton from '@/components/buttons/CommitButton.vue'
import PushButton from '@/components/buttons/PushButton.vue'
import QuickPushButton from '@/components/buttons/QuickPushButton.vue'
import MergeBranchButton from '@/components/buttons/MergeBranchButton.vue'
import StashChangesButton from '@/components/buttons/StashChangesButton.vue'
import StashListButton from '@/components/buttons/StashListButton.vue'
import CreateTagButton from '@/components/buttons/CreateTagButton.vue'
import TagListButton from '@/components/buttons/TagListButton.vue'
import ResetToRemoteButton from '@/components/buttons/ResetToRemoteButton.vue'
import CommandHistory from '@/views/components/CommandHistory.vue'
import CommonDialog from '@components/CommonDialog.vue'

// 定义props
interface Props {
  variant?: 'icon' | 'text'  // icon: 圆形图标按钮, text: 带文字的普通按钮
  hasUserCommitMessage?: boolean
  finalCommitMessage?: string
  skipHooks?: boolean
  // 图标按钮尺寸。默认 large（原地不动其他调用方）。2026-10-06 从提交区 header
  // 搬到顶栏，顶栏邻居是 32px 的图标按钮，由调用方传 small/medium 对齐。
  size?: 'small' | 'medium' | 'large'
}

const props = withDefaults(defineProps<Props>(), {
  variant: 'icon',
  hasUserCommitMessage: false,
  finalCommitMessage: '',
  skipHooks: false,
  size: 'large'
})

const emit = defineEmits<{
  afterCommit: [success: boolean]
  afterPush: [success: boolean]
  beforePush: []
  clearFields: []
}>()

const gitStore = useGitStore()

// Git操作抽屉状态
const gitOperationsDrawerVisible = ref(false)

// Pull 错误弹窗状态
const pullErrorDialogVisible = ref(false)
const pullErrorInfo = ref({ needsMerge: false, error: '', fullError: '', pullOutput: '' })

// 打开Git操作抽屉
function openGitOperationsDrawer() {
  gitOperationsDrawerVisible.value = true
}

// 计算已暂存文件数量
const stagedFilesCount = computed(() => {
  return gitStore.fileList.filter(file => file.type === 'added').length
})

// 计算是否需要拉取
const needsPull = computed(() => {
  return gitStore.branchBehind > 0
})

// 计算是否有未暂存的更改
const hasUnstagedChanges = computed(() => {
  return gitStore.fileList.some(file =>
    ['modified', 'deleted', 'untracked', 'intent-to-add'].includes(file.type)
  )
})

// 处理Git拉取
async function handleGitPull() {
  try {
    const result = await gitStore.gitPull()
    if (result.success) {
      await gitStore.fetchStatus()
      await gitStore.fetchLog(false)
    } else {
      pullErrorInfo.value = {
        needsMerge: result.needsMerge,
        error: result.error,
        fullError: result.fullError,
        pullOutput: result.pullOutput
      }
      pullErrorDialogVisible.value = true
    }
  } catch (error) {
    console.error('拉取失败:', error)
  }
}

// 处理Git获取所有远程分支
async function handleGitFetchAll() {
  try {
    await gitStore.gitFetchAll()
    await gitStore.fetchStatus()
    await gitStore.fetchLog(false)
  } catch (error) {
    console.error('获取远程分支失败:', error)
  }
}

// 暂存并提交
async function addAndCommit() {
  if (!props.hasUserCommitMessage) {
    return
  }

  try {
    await gitStore.addAndCommit(props.finalCommitMessage, props.skipHooks)
    gitStore.fetchStatus()
    gitStore.fetchLog()
    emit('afterCommit', true)
    emit('clearFields')
  } catch (error) {
    console.error('暂存并提交失败:', error)
  }
}

// 处理快速推送前的事件
function handleQuickPushBefore() {
  emit('beforePush')
}

// 处理快速推送后的事件
function handleQuickPushAfter(success: boolean) {
  emit('afterPush', success)
}

// 处理清空字段事件
function handleClearFields() {
  emit('clearFields')
}

// 暴露方法给父组件
defineExpose({
  openGitOperationsDrawer
})
</script>

<template>
  <div class="git-operations-button">
    <!-- Git操作按钮 -->
    <IconButton
      v-if="props.variant === 'icon'"
      :tooltip="$t('@F13B4:Git 操作')"
      :size="props.size"
      custom-class="btn-rotate-on-hover"
      @click="openGitOperationsDrawer"
    >
      <el-icon>
        <!-- layout-grid.svg（Tabler icons，MIT）：四宫格 = 操作菜单入口（原 EP Menu，同构换稿） -->
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M4 5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1l0-4" />
          <path d="M14 5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1l0-4" />
          <path d="M4 15a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1l0-4" />
          <path d="M14 15a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1l0-4" />
        </svg>
      </el-icon>
    </IconButton>
    <el-button
      v-else
      type="primary"
      class="action-button"
      @click="openGitOperationsDrawer"
    >
      {{ $t('@F13B4:Git 操作') }}
    </el-button>

    <!-- Git操作抽屉 -->
    <el-drawer
      v-model="gitOperationsDrawerVisible"
      :title="$t('@76872:Git 操作')"
      direction="rtl"
      size="362px"
      :with-header="true"
      :show-close="true"
      :destroy-on-close="false"
      :append-to-body="true"
      class="git-operations-drawer"
    >
      <div class="actions-section">
        <!-- 低频工具入口：原先在顶栏 header 的「Git 命令历史」时钟按钮（2026-12-24）
             收进抽屉最前面 —— 和 Git 操作同一语境，不占顶部图标位，也不用滚到底才看到 -->
        <div class="drawer-tools">
          <CommandHistory variant="text" />
        </div>

        <div class="action-groups">
          <!-- 基础操作 -->
          <div class="action-group">
            <div class="group-title">{{ $t('@76872:基础操作') }}</div>
              <div class="group-buttons">
                <StageButton
                  @click="() => {}"
                  from="drawer"
                />

                <UnstageAllButton
                  @click="() => {}"
                  from="drawer"
                />

                <CommitButton
                  :has-user-commit-message="hasUserCommitMessage"
                  :final-commit-message="finalCommitMessage"
                  :skip-hooks="skipHooks"
                  @before-commit="() => {}"
                  @after-commit="(success) => emit('afterCommit', success)"
                  @click="() => {}"
                  from="drawer"
                />

                <PushButton
                  @before-push="() => {}"
                  @after-push="(success) => emit('afterPush', success)"
                  @click="() => {}"
                  from="drawer"
                />
                
                <el-tooltip :content="gitStore.hasConflictedFiles ? $t('@76872:存在冲突文件，请先解决冲突') : (needsPull ? `${$t('@76872:拉取')}${gitStore.branchBehind}${$t('@76872:个远程提交')}` : 'git pull')" placement="top">
                  <el-button 
                    type="primary"
                    :icon="Download"
                    @click="handleGitPull"
                    :loading="gitStore.isGitPulling"
                    :disabled="!gitStore.hasUpstream || gitStore.hasConflictedFiles"
                    class="action-button"
                    :style="gitStore.hasUpstream && !gitStore.hasConflictedFiles ? {color: 'white', backgroundColor: 'var(--color-primary)', borderColor: 'var(--color-primary)'} : {}"
                  >
                    {{ $t('@76872:拉取') }}
                    <span v-if="needsPull">({{gitStore.branchBehind}})</span>
                  </el-button>
                </el-tooltip>
                
                <el-tooltip content="git fetch --all" placement="top">
                  <el-button 
                    type="info"
                    :icon="Connection"
                    @click="handleGitFetchAll"
                    :loading="gitStore.isGitFetching"
                    class="action-button"
                    style="color: white; background-color: var(--color-primary); border-color: var(--color-primary);"
                  >
                    {{ $t('@76872:获取所有远程分支') }}
                  </el-button>
                </el-tooltip>
              </div>
            </div>

            <!-- 组合操作 -->
            <div class="action-group">
              <div class="group-title">{{ $t('@76872:组合操作') }}</div>
              <div class="group-buttons">
                <el-tooltip :content="gitStore.hasConflictedFiles ? $t('@76872:存在冲突文件，请先解决冲突') : 'git add + git commit'" placement="top">
                  <el-button 
                    type="primary"
                    :icon="Edit"
                    @click="addAndCommit"
                    :loading="gitStore.isAddingFiles || gitStore.isCommiting"
                    :disabled="!hasUnstagedChanges || !hasUserCommitMessage || gitStore.hasConflictedFiles"
                    class="action-button"
                  >
                    {{ $t('@76872:暂存并提交') }}
                  </el-button>
                </el-tooltip>

                <QuickPushButton 
                  from="drawer"
                  :has-user-commit-message="hasUserCommitMessage"
                  :final-commit-message="finalCommitMessage"
                  :skip-hooks="skipHooks"
                  @before-push="handleQuickPushBefore"
                  @after-push="handleQuickPushAfter"
                  @clear-fields="handleClearFields"
                />
              </div>
            </div>

          <!-- 重置操作 -->
          <div class="action-group">
            <div class="group-title">{{ $t('@76872:重置操作') }}</div>
              <div class="group-buttons">
                <el-tooltip :content="stagedFilesCount > 0 ? `${$t('@76872:撤销')}${stagedFilesCount}${$t('@76872:个已暂存文件')}` : 'git reset HEAD'" placement="top">
                  <el-button 
                    type="warning"
                    :icon="RefreshRight"
                    @click="gitStore.resetHead"
                    :loading="gitStore.isResetting"
                    :disabled="stagedFilesCount === 0 || gitStore.hasConflictedFiles"
                    class="action-button reset-button"
                  >
                    {{ $t('@76872:重置暂存区') }}
                    <span v-if="stagedFilesCount > 0">({{stagedFilesCount}})</span>
                  </el-button>
                </el-tooltip>

                <ResetToRemoteButton variant="text" />
              </div>
            </div>
          
          <!-- 分支操作 -->
          <div class="action-group">
            <div class="group-title">{{ $t('@76872:分支操作') }}</div>
            <div class="group-buttons">
              <MergeBranchButton variant="text" />
            </div>
          </div>

          <!-- 储藏操作 -->
          <div class="action-group">
            <div class="group-title">{{ $t('@76872:储藏操作') }}</div>
            <div class="group-buttons">
              <StashChangesButton variant="text" />
              <StashListButton variant="text" />
            </div>
          </div>

          <!-- 标签操作 -->
          <div class="action-group">
            <div class="group-title">{{ $t('@TAG01:标签操作') }}</div>
            <div class="group-buttons">
              <CreateTagButton variant="text" />
              <TagListButton variant="text" />
            </div>
          </div>
        </div>
      </div>
    </el-drawer>

    <!-- Pull 失败错误详情弹窗 -->
    <CommonDialog
      v-model="pullErrorDialogVisible"
      :title="pullErrorInfo.needsMerge ? $t('@76872:需要合并更改') : $t('@76872:拉取失败')"
      size="medium"
      :show-footer="true"
      :show-cancel="false"
      :confirm-text="$t('@76872:我知道了')"
      :append-to-body="true"
      @confirm="pullErrorDialogVisible = false"
    >
      <div class="pull-error-content">
        <div class="pull-error-type" :class="pullErrorInfo.needsMerge ? 'is-warning' : 'is-error'">
          <el-icon class="pull-error-icon"><InfoFilled /></el-icon>
          <span v-if="pullErrorInfo.needsMerge">{{ $t('@76872:本地存在未提交的更改，与远程内容冲突，请先处理本地更改后再拉取。') }}</span>
          <span v-else>{{ $t('@76872:执行 git pull 时发生错误，请查看详细信息。') }}</span>
        </div>
        <div class="pull-error-detail">
          <div class="pull-error-label">{{ $t('@76872:错误详情') }}：</div>
          <pre class="pull-error-pre">{{ pullErrorInfo.fullError || pullErrorInfo.error }}</pre>
        </div>
      </div>
    </CommonDialog>
  </div>
</template>

<style scoped lang="scss">
.git-operations-button {
  display: inline-block;
}

.action-groups {
  display: flex;
  flex-direction: column;
  gap: 16px;  // 从 --spacing-lg (16px) 保持不变,组之间空气感
}

/* 抽屉顶部低频工具（Git 命令历史入口）：贴在最前，打开抽屉即见，不必滚到底 */
.drawer-tools {
  margin-bottom: 12px;
  padding-bottom: 10px;
  border-bottom: 1px solid var(--border-color-light, var(--border-color));
}

.action-group {
  background: var(--bg-container);
  border-radius: var(--radius-lg);
  padding: 16px;  // 从 --spacing-md (12px) 提到 16px,组内更舒展
  border: 1px solid var(--border-component);
}

.group-title {
  font-size: var(--font-size-base);  // 从 --font-size-sm (12px) 提到 14px,标题更突出
  font-weight: 600;
  color: var(--text-primary);
  margin-bottom: 10px;  // 略增,标题和按钮间距更舒展
  padding-bottom: 6px;
}

.group-buttons {
  display: flex;
  flex-direction: column;
  gap: 10px;  // 从 --spacing-base (8px) 略增到 10px,按钮之间更分明

  // EP 默认 `.el-button + .el-button { margin-left: 12px }`。
  // 这条兄弟选择器是给**横排**设计的，在本组这种纵向 flex 列里，
  // 表现为「凡是不被 div 包裹的按钮（提交 / 获取所有远程分支 / 重置到远程）
  // 都比同组其它按钮右移 12px」—— gap 管纵向、它管横向，两者互不知情。
  // GitActionButtons.vue 里早就为提交区清过一次，这里必须再清一次。
  :deep(.el-button + .el-button) {
    margin-left: 0;
  }

  // 只确保按钮全宽，其他样式由按钮组件自己的from-drawer样式控制
  :deep(.el-button) {
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    height: 40px;  // 统一按钮高度,大拇指友好
  }
}

/* Pull 错误弹窗样式 */
.pull-error-content {
  display: flex;
  flex-direction: column;
  gap: 16px;
}

.pull-error-type {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 12px 14px;
  border-radius: var(--radius-lg);
  font-size: var(--font-size-mid);
  line-height: 1.6;

  &.is-warning {
    background: rgba(250, 173, 20, 0.1);
    border: 1px solid rgba(250, 173, 20, 0.4);
    color: var(--color-warning-dark);
  }

  &.is-error {
    background: rgba(245, 108, 108, 0.08);
    border: 1px solid rgba(245, 108, 108, 0.35);
    color: var(--action-coral);
  }
}

.pull-error-icon {
  margin-top: 2px;
  font-size: var(--font-size-md);
  flex-shrink: 0;
}

.pull-error-detail {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.pull-error-label {
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-primary);
}

.pull-error-pre {
  margin: 0;
  padding: 12px 14px;
  background: rgba(0, 0, 0, 0.06);
  border: 1px solid rgba(0, 0, 0, 0.1);
  border-radius: var(--radius-lg);
  font-family: 'Consolas', 'Monaco', 'Courier New', monospace;
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-primary);
  white-space: pre-wrap;
  word-break: break-all;
  max-height: 300px;
  overflow-y: auto;
}

</style>
