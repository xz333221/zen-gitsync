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
import { ref, computed, onMounted, onUnmounted, watch } from 'vue';
import { ElMessage, ElMessageBox } from 'element-plus';
import { Trash as Delete, Copy as CopyDocument, ArrowDown, ArrowUp, LoaderCircle as Loading, Search } from 'kubai-icons-vue/line'
import { useGitStore } from '@stores/gitStore';
import CommonDialog from '@/components/CommonDialog.vue';
import IconButton from '@/components/IconButton.vue';

// 获取Git Store以访问Socket实例
const gitStore = useGitStore();

// 按钮尺寸：默认 large（原地不动其他调用方）。
// variant='icon'（默认）是独立图标按钮；variant='text' 是文字入口行，
// 供「Git 操作」抽屉顶部使用（2026-12-24 从顶栏收进来）。
withDefaults(defineProps<{
  size?: 'small' | 'medium' | 'large';
  variant?: 'icon' | 'text';
}>(), {
  size: 'large',
  variant: 'icon',
})

// Define the structure of a command history item
interface CommandHistoryItem {
  command: string;
  stdout: string;
  stderr: string;
  error: string | null;
  executionTime: number;
  timestamp: string;
  success: boolean;
  isStdoutTruncated: boolean;
  isStderrTruncated: boolean;
}

const commandHistory = ref<CommandHistoryItem[]>([]);
const isLoading = ref(false);

// 防御:后端旧版本/遗留数据可能把 command 字段塞成数组(例如 execGitCommand(['status']) 未经 join),
// 这里统一归一化为字符串,所有下游访问 item.command.xxx 都先经过它
function normalizeCommand(raw: unknown): string {
  if (Array.isArray(raw)) return raw.join(' ')
  if (raw == null) return ''
  return String(raw)
}
const isClearingHistory = ref(false);
const isCopyingHistory = ref(false);
const hasSocketConnection = ref(false);
const expandedItems = ref<Set<number>>(new Set());
// 添加新变量来跟踪复制命令列表的加载状态
const isCopyingCommands = ref(false);
// 弹窗显示状态
const dialogVisible = ref(false);

// 筛选状态
const filterStatus = ref<'all' | 'success' | 'error'>('all');
const filterCommandType = ref<'all' | 'git' | 'other'>('all');
const searchKeyword = ref('');

// 计算属性：筛选后的命令历史
const filteredCommandHistory = computed(() => {
  let result = commandHistory.value;
  
  // 按状态筛选
  if (filterStatus.value !== 'all') {
    result = result.filter(item => 
      filterStatus.value === 'success' ? item.success : !item.success
    );
  }
  
  // 按命令类型筛选
  if (filterCommandType.value !== 'all') {
    result = result.filter(item => {
      const isGitCommand = normalizeCommand(item.command).startsWith('git ');
      return filterCommandType.value === 'git' ? isGitCommand : !isGitCommand;
    });
  }

  // 按关键词搜索
  if (searchKeyword.value.trim()) {
    const keyword = searchKeyword.value.toLowerCase();
    result = result.filter(item =>
      normalizeCommand(item.command).toLowerCase().includes(keyword) ||
      (item.stdout && item.stdout.toLowerCase().includes(keyword)) ||
      (item.stderr && item.stderr.toLowerCase().includes(keyword)) ||
      (item.error && item.error.toLowerCase().includes(keyword))
    );
  }
  
  return result;
});

// 统计数量
const successCount = computed(() => commandHistory.value.filter(item => item.success).length);
const errorCount = computed(() => commandHistory.value.filter(item => !item.success).length);
const gitCommandCount = computed(() => commandHistory.value.filter(item => normalizeCommand(item.command).startsWith('git ')).length);
const otherCommandCount = computed(() => commandHistory.value.filter(item => !normalizeCommand(item.command).startsWith('git ')).length);

// 打开命令历史弹窗
function openCommandHistory() {
  dialogVisible.value = true;
  // 如果还没有加载过历史记录，则加载
  if (commandHistory.value.length === 0) {
    loadHistory();
  }
}

// 加载命令历史 - 仅用于初始加载或手动刷新
async function loadHistory() {
  try {
    isLoading.value = true;
    
    if (gitStore.socket && gitStore.socket.connected) {
      // 通过WebSocket请求完整历史
      gitStore.socket.emit('request_full_history');
    } else {
      // 作为后备，使用HTTP接口获取
      const response = await fetch('/api/command-history');
      const result = await response.json();
      
      if (result.success) {
        commandHistory.value = result.history;
      } else {
        ElMessage.error(`${$t('@81F0F:加载命令历史失败: ')}${result.error}`);
      }
    }
  } catch (error) {
    ElMessage.error(`${$t('@81F0F:加载命令历史失败: ')}${(error as Error).message}`);
  } finally {
    isLoading.value = false;
  }
}

// 复制所有命令历史
async function copyAllHistory() {
  if (filteredCommandHistory.value.length === 0) {
    ElMessage.warning($t('@81F0F:没有可复制的命令历史'));
    return;
  }
  
  try {
    isCopyingHistory.value = true;
    
    // 格式化筛选后的命令历史为文本
    const historyText = filteredCommandHistory.value.map(item => {
      // 基本格式：命令 + 时间 + 耗时 + 状态
      let text = `# ${formatTimestamp(item.timestamp)}${$t('@81F0F: (耗时: ')}${formatExecutionTime(item.executionTime)}) - ${item.success ? $t('@81F0F:成功') : $t('@81F0F:失败')}\n`;
      text += `${normalizeCommand(item.command)}\n`;

      // 添加输出（如果需要）
      if (item.stdout) {
        text += `\n# 输出:\n${item.stdout}\n`;
      }

      // 添加stderr输出（根据命令类型决定标签）
      if (item.stderr) {
        const stderrLabel = isStderrNormalOutput(item.command) ? $t('@81F0F:输出信息') : $t('@81F0F:错误输出');
        text += `\n# ${stderrLabel}:\n${item.stderr}\n`;
      }
      
      if (item.error) {
        text += `\n# 错误信息:\n${item.error}\n`;
      }
      
      return text;
    }).join('\n---\n\n');
    
    await navigator.clipboard.writeText(historyText);
    ElMessage({
      message: $t('@81F0F:命令历史已复制到剪贴板'),
      type: 'success',
      zIndex: 100000
    });
  } catch (error) {
    ElMessage.error(`${$t('@81F0F:复制失败: ')}${(error as Error).message}`);
  } finally {
    isCopyingHistory.value = false;
  }
}

// 只复制命令列表
async function copyCommandsOnly() {
  if (filteredCommandHistory.value.length === 0) {
    ElMessage.warning($t('@81F0F:没有可复制的命令'));
    return;
  }
  
  try {
    isCopyingCommands.value = true;
    
    // 只提取筛选后的命令部分
    const commandsText = filteredCommandHistory.value
      .map(item => normalizeCommand(item.command))
      .join('\n');
    
    await navigator.clipboard.writeText(commandsText);
    ElMessage({
      message: $t('@81F0F:命令列表已复制到剪贴板'),
      type: 'success',
      zIndex: 100000
    });
  } catch (error) {
    ElMessage.error(`${$t('@81F0F:复制失败: ')}${(error as Error).message}`);
  } finally {
    isCopyingCommands.value = false;
  }
}

// 清空命令历史记录
async function clearCommandHistory() {
  try {
    // 先确认是否要清空
    await ElMessageBox.confirm(
      $t('@81F0F:确定要清空所有命令历史记录吗？此操作不可恢复。'),
      $t('@81F0F:清空命令历史'),
      {
        confirmButtonText: $t('@81F0F:确定'),
        cancelButtonText: $t('@81F0F:取消'),
        type: 'warning'
      }
    );
    
    isClearingHistory.value = true;
    
    // 优先使用WebSocket
    if (gitStore.socket && gitStore.socket.connected) {
      gitStore.socket.emit('clear_command_history');
    } else {
      // 后备方案：使用HTTP API
      const response = await fetch('/api/clear-command-history', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json'
        }
      });
      
      const result = await response.json();
      
      if (result.success) {
        commandHistory.value = [];
        ElMessage.success($t('@81F0F:命令历史已清空'));
      } else {
        ElMessage.error(`${$t('@81F0F:清空命令历史失败: ')}${result.error}`);
      }
    }
  } catch (error: any) {
    // 用户取消操作不显示错误
    if (error !== 'cancel' && error.toString() !== 'Error: cancel') {
      ElMessage.error(`${$t('@81F0F:清空命令历史失败: ')}${error.message}`);
    }
  } finally {
    isClearingHistory.value = false;
  }
}

// Format timestamp to a more readable format
function formatTimestamp(timestamp: string): string {
  const date = new Date(timestamp);
  return date.toLocaleString();
}

// Format execution time
// 和 CLI 的 termui.formatDuration 保持同一套量级:超过 60 分钟换成小时、超过 24 小时换成天,
// 否则长命令会显示成 "39497.00s" 这种没人有概念的数字。
function formatExecutionTime(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return '—';
  if (ms < 1000) {
    return `${Math.round(ms)}ms`;
  }
  const totalSec = ms / 1000;
  if (totalSec < 60) {
    return `${totalSec.toFixed(2)}s`;
  }
  const seconds = Math.round(totalSec);
  const totalMin = Math.floor(seconds / 60);
  if (totalMin < 60) {
    return `${totalMin}m${seconds % 60}s`;
  }
  const totalHour = Math.floor(totalMin / 60);
  if (totalHour < 24) {
    return `${totalHour}h${totalMin % 60}m`;
  }
  return `${Math.floor(totalHour / 24)}d${totalHour % 24}h`;
}

// Toggle expansion of a command result
function toggleExpand(index: number) {
  if (expandedItems.value.has(index)) {
    expandedItems.value.delete(index);
  } else {
    expandedItems.value.add(index);
  }
}

// Check if a command is expanded
function isExpanded(index: number): boolean {
  return expandedItems.value.has(index);
}

// Copy command to clipboard
async function copyCommand(command: string) {
  try {
    await navigator.clipboard.writeText(command);
    ElMessage({
      message: $t('@81F0F:命令已复制到剪贴板'),
      type: 'success',
      zIndex: 100000
    });
  } catch (error) {
    ElMessage.error(`${$t('@81F0F:复制失败: ')}${(error as Error).message}`);
  }
}

// 判断是否是Git push相关命令
function isGitPushCommand(command: string): boolean {
  return command.includes('git push') || command.includes('git-push');
}

// 判断stderr是否应该被视为正常输出
function isStderrNormalOutput(command: string | unknown): boolean {
  // 防御:后端旧数据/遗留条目可能传入非字符串(数组等)
  const cmd = normalizeCommand(command)
  // Git push命令的stderr通常包含正常的推送信息
  if (isGitPushCommand(cmd)) {
    return true;
  }

  // 可以在这里添加其他命令的特殊处理
  return false;
}

// Copy output to clipboard
async function copyOutput(item: CommandHistoryItem) {
  try {
    let outputText = '';
    if (item.stdout) outputText += `标准输出:\n${item.stdout}\n\n`;

    if (item.stderr) {
      // 根据命令类型决定标签
      const stderrLabel = isStderrNormalOutput(item.command) ? $t('@81F0F:输出信息') : $t('@81F0F:错误输出');
      outputText += `${stderrLabel}:\n${item.stderr}\n\n`;
    }

    if (item.error) outputText += `错误信息:\n${item.error}`;

    await navigator.clipboard.writeText(outputText.trim());
    ElMessage({
      message: $t('@81F0F:输出已复制到剪贴板'),
      type: 'success',
      zIndex: 100000
    });
  } catch (error) {
    ElMessage.error(`${$t('@81F0F:复制失败: ')}${(error as Error).message}`);
  }
}

// 初始化WebSocket监听
function initSocketListeners() {
  if (!gitStore.socket) {
    console.error($t('@81F0F:Socket实例不可用'));
    return;
  }
  
  // 监听初始命令历史
  gitStore.socket.on('initial_command_history', (data: { history: CommandHistoryItem[] }) => {
    commandHistory.value = data.history;
    hasSocketConnection.value = true;
  });
  
  // 监听命令历史更新
  gitStore.socket.on('command_history_update', (data: { 
    newCommand: CommandHistoryItem,
    fullHistory: CommandHistoryItem[]
  }) => {
    // 将新命令添加到历史记录的开头
    commandHistory.value.unshift(data.newCommand);
    
    // 确保不超过100条记录
    if (commandHistory.value.length > 100) {
      commandHistory.value.pop();
    }
    
    hasSocketConnection.value = true;
  });
  
  // 监听完整历史响应
  gitStore.socket.on('full_command_history', (data: { history: CommandHistoryItem[] }) => {
    commandHistory.value = data.history;
    isLoading.value = false;
    hasSocketConnection.value = true;
  });
  
  // 监听历史清空事件
  gitStore.socket.on('command_history_cleared', (data: { success: boolean }) => {
    if (data.success) {
      commandHistory.value = [];
      ElMessage.success($t('@81F0F:命令历史已清空'));
    }
    isClearingHistory.value = false;
  });
  
  // 监听Socket连接/断开事件
  gitStore.socket.on('connect', () => {
    hasSocketConnection.value = true;
    ElMessage.success($t('@81F0F:已连接到实时命令历史'));
  });
  
  gitStore.socket.on('disconnect', () => {
    hasSocketConnection.value = false;
    ElMessage.warning($t('@81F0F:实时命令历史连接已断开'));
  });
}

// 清除WebSocket监听器
// 事件清单只写一份：解绑必须和绑定用同一份，否则漏一个就是内存泄漏
// （原先 cleanup 漏了 'disconnect'，这里顺手补齐）。
const SOCKET_EVENTS = [
  'initial_command_history',
  'command_history_update',
  'full_command_history',
  'command_history_cleared',
  'disconnect',
] as const;

function cleanupSocketListeners(target = gitStore.socket) {
  if (!target) return;
  SOCKET_EVENTS.forEach((evt) => target.off(evt));
}

// socket 可能**晚于本组件挂载**才建好：这个按钮 2026-10-06 从"懒加载的提交区 header"
// 搬到了顶栏，挂载时机提前到 App 启动那一刻，而 gitStore.socket 要等 App 初始化
// 之后才建。原来只在 onMounted 里试一次 —— 拿不到 socket 就只打一条
// 「Socket实例不可用」然后 return，四个监听器一个都没注册上（弹窗里永远是空的），
// 而且那句 initSocketListeners() 还排在 initSocketConnection() **前面**，顺序本来就是反的。
// 改成 watch(socket)：到位就绑；换过对象（重连）先解旧的再绑新的。
const stopSocketWatch = watch(
  () => gitStore.socket,
  (sock, prev) => {
    if (prev && prev !== sock) cleanupSocketListeners(prev);
    if (sock) initSocketListeners();
  },
  { immediate: true }
);

// Load history on component mount
onMounted(() => {
  // 确保Socket已初始化（绑定交给上面的 watch —— 它会在 socket 就绪那一刻执行）
  if (!gitStore.socket) {
    console.log($t('@81F0F:尝试初始化Socket连接'));
    gitStore.initSocketConnection();
  }

  // 不再自动加载历史记录，改为在弹窗打开时加载
});

// 清理工作
onUnmounted(() => {
  stopSocketWatch();
  cleanupSocketListeners();
});
</script>

<template>
  <!-- 命令历史按钮（独立图标形态） -->
  <IconButton
    v-if="variant === 'icon'"
    :tooltip="$t('@81F0F:查看Git命令历史')"
    :size="size"
    @click="openCommandHistory"
  >
    <el-icon>
      <!-- history.svg（Tabler icons，MIT）：时钟 + 回拨箭头 = 「历史」（原 EP Clock，语义升级） -->
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 8l0 4l2 2" />
        <path d="M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5" />
      </svg>
    </el-icon>
  </IconButton>
  <!-- 文字入口形态：Git 操作抽屉顶部 -->
  <el-button
    v-else
    text
    class="command-history-entry"
    @click="openCommandHistory"
  >
    <el-icon class="command-history-entry__icon">
      <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
        <path d="M12 8l0 4l2 2" />
        <path d="M3.05 11a9 9 0 1 1 .5 4m-.5 5v-5h5" />
      </svg>
    </el-icon>
    <span>{{ $t('@81F0F:Git 命令历史') }}</span>
  </el-button>

  <!-- 命令历史弹窗（使用 CommonDialog） -->
  <CommonDialog
    v-model="dialogVisible"
    :title="$t('@81F0F:Git 命令历史')"
    destroy-on-close
    custom-class="command-history-dialog"
    :append-to-body="true"
  >
      <div class="dialog-toolbar">
        <el-tag
          :type="hasSocketConnection ? 'success' : 'danger'"
          size="small"
          effect="dark"
          class="socket-status"
        >
          {{ hasSocketConnection ? $t('@81F0F:实时更新') : $t('@81F0F:未连接') }}
        </el-tag>
        
        <!-- 筛选控件 -->
        <div class="filter-controls">
          <!-- 状态筛选 -->
          <el-select v-model="filterStatus" size="small" class="filter-select">
            <el-option label="全部状态" value="all" />
            <el-option :label="`成功 (${successCount})`" value="success" />
            <el-option :label="`失败 (${errorCount})`" value="error" />
          </el-select>
          
          <!-- 命令类型筛选 -->
          <el-select v-model="filterCommandType" size="small" class="filter-select">
            <el-option label="全部命令" value="all" />
            <el-option :label="`Git 命令 (${gitCommandCount})`" value="git" />
            <el-option :label="`其他命令 (${otherCommandCount})`" value="other" />
          </el-select>
          
          <!-- 搜索框 -->
          <el-input
            v-model="searchKeyword"
            size="small"
            placeholder="搜索命令或输出..."
            clearable
            class="search-input"
          >
            <template #prefix>
              <el-icon><Search /></el-icon>
            </template>
          </el-input>
        </div>
        
        <div class="toolbar-actions">
          <el-tooltip :content="$t('@81F0F:只复制命令列表（不含输出）')" placement="bottom" effect="dark" :show-after="200">
            <button 
              class="modern-btn copy-commands-button enhanced-btn" 
              @click="copyCommandsOnly"
              :disabled="filteredCommandHistory.length === 0 || isCopyingCommands"
            >
              <el-icon class="btn-icon" v-if="!isCopyingCommands">
                <CopyDocument />
              </el-icon>
              <el-icon class="btn-icon is-loading" v-else>
                <Loading />
              </el-icon>
              <span class="btn-text">{{ $t('@81F0F:命令') }}</span>
            </button>
          </el-tooltip>
          <el-tooltip :content="$t('@81F0F:复制完整命令历史（含输出）')" placement="bottom" effect="dark" :show-after="200">
            <button 
              class="modern-btn copy-all-button enhanced-btn" 
              @click="copyAllHistory"
              :disabled="filteredCommandHistory.length === 0 || isCopyingHistory"
            >
              <el-icon class="btn-icon" v-if="!isCopyingHistory">
                <CopyDocument />
              </el-icon>
              <el-icon class="btn-icon is-loading" v-else>
                <Loading />
              </el-icon>
              <span class="btn-text">{{ $t('@81F0F:全部') }}</span>
            </button>
          </el-tooltip>
          <el-tooltip :content="$t('@81F0F:清空命令历史')" placement="bottom" effect="dark" :show-after="200">
            <button 
              class="modern-btn clear-button enhanced-btn danger-btn" 
              @click="clearCommandHistory"
              :disabled="commandHistory.length === 0 || isClearingHistory"
            >
              <el-icon class="btn-icon" v-if="!isClearingHistory">
                <Delete />
              </el-icon>
              <el-icon class="btn-icon is-loading" v-else>
                <Loading />
              </el-icon>
              <span class="btn-text">{{ $t('@81F0F:清空') }}</span>
            </button>
          </el-tooltip>
        </div>
      </div>
      <div class="history-scroll">
      <div v-if="isLoading && commandHistory.length === 0" class="loading-state">
        <el-icon class="loading-icon is-loading">
          <Loading />
        </el-icon>
        <div class="loading-text">{{ $t('@81F0F:加载命令历史...') }}</div>
      </div>

      <el-empty v-else-if="commandHistory.length === 0" :description="$t('@81F0F:暂无命令历史')" />
      
      <el-empty v-else-if="filteredCommandHistory.length === 0" :description="$t('@81F0F:没有匹配的命令')" />

      <div v-else class="history-list">
        <div v-for="(item, index) in filteredCommandHistory" :key="index" class="history-item" :class="{ 'is-error': !item.success }">
          <div class="item-header" @click="toggleExpand(index)">
            <div class="command-info">
              <div class="command-text">
                <el-tag size="small" :type="item.success ? 'success' : 'danger'" effect="dark" class="status-tag">
                  {{ item.success ? $t('@81F0F:成功') : $t('@81F0F:失败') }}
                </el-tag>
                <code>{{ normalizeCommand(item.command) }}</code>
              </div>
              <div class="command-meta">
                <span class="timestamp">{{ formatTimestamp(item.timestamp) }}</span>
                <span class="duration">{{ $t('@81F0F:耗时: ') }}{{ formatExecutionTime(item.executionTime) }}</span>
              </div>
            </div>
            <div class="item-actions">
              <IconButton
                :tooltip="$t('@81F0F:复制命令')"
                custom-class="item-copy-button"
                @click.stop="copyCommand(normalizeCommand(item.command))"
              >
                <el-icon><CopyDocument /></el-icon>
              </IconButton>
              <div class="expand-button" :class="{ 'is-expanded': isExpanded(index) }">
                <el-icon class="btn-icon">
                  <ArrowUp v-if="isExpanded(index)" />
                  <ArrowDown v-else />
                </el-icon>
              </div>
            </div>
          </div>

          <div v-if="isExpanded(index)" class="item-details">
            <div v-if="item.stdout" class="output-section">
              <div class="output-header">
                <h4>{{ $t('@81F0F:标准输出') }}</h4>
                <el-tooltip :content="$t('@81F0F:复制输出')" placement="bottom" effect="dark" :show-after="200">
                  <button 
                    class="modern-btn output-copy-button enhanced-btn" 
                    @click="copyOutput(item)"
                  >
                    <el-icon class="btn-icon">
                      <CopyDocument />
                    </el-icon>
                  </button>
                </el-tooltip>
              </div>
              <pre class="output-content">{{ item.stdout }}</pre>
              <div v-if="item.isStdoutTruncated" class="truncation-notice">
                <el-alert type="info" :closable="false" show-icon>
                  {{ $t('@81F0F:输出内容过长已被截断，请直接执行命令查看完整输出') }}
                </el-alert>
              </div>
            </div>

            <div v-if="item.stderr" :class="['output-section', isStderrNormalOutput(item.command) ? '' : 'error']">
              <div class="output-header">
                <h4>{{ isStderrNormalOutput(item.command) ? $t('@81F0F:输出信息') : $t('@81F0F:错误输出') }}</h4>
              </div>
              <pre class="output-content">{{ item.stderr }}</pre>
              <div v-if="item.isStderrTruncated" class="truncation-notice">
                <el-alert type="info" :closable="false" show-icon>
                  {{ isStderrNormalOutput(item.command) ? $t('@81F0F:输出信息') : $t('@81F0F:错误输出') }}{{ $t('@81F0F:内容过长已被截断，请直接执行命令查看完整输出') }}
                </el-alert>
              </div>
            </div>

            <div v-if="item.error" class="output-section error">
              <div class="output-header">
                <h4>{{ $t('@81F0F:错误信息') }}</h4>
              </div>
              <pre class="output-content">{{ item.error }}</pre>
            </div>
          </div>
        </div>
      </div>
      </div>
  </CommonDialog>
</template>

<style lang="scss" scoped>
/* 命令历史按钮样式 */
.command-history-button {
  width: 36px;
  height: 36px;
  padding: 0;
}

/* 文字入口（Git 操作抽屉顶部）：整行可点，左对齐 */
.command-history-entry {
  width: 100%;
  height: 36px;
  margin-left: 0;
  padding: 0 12px;
  display: flex;
  align-items: center;
  justify-content: flex-start;
  gap: 8px;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);

  &:hover {
    color: var(--color-primary);
    background: var(--tint-primary-10);
  }
}

.command-history-entry__icon {
  font-size: var(--font-size-md);
}

.history-scroll {
  flex-grow: 1;
  overflow-y: auto;
}
/* 弹窗内按钮样式调整 */
.dialog-content .modern-btn {
  background: rgba(0, 0, 0, 0.05);
  color: rgba(0, 0, 0, 0.8);
  border: 1px solid rgba(0, 0, 0, 0.1);
}

.dialog-content .modern-btn:hover {
  background: rgba(0, 0, 0, 0.08);
  color: rgba(0, 0, 0, 1);
  border-color: rgba(0, 0, 0, 0.15);
}

/* 增强按钮样式 */
.enhanced-btn {
  min-width: 60px;
  height: 36px;
  padding: var(--spacing-base);
  gap: 6px;
  border-radius: var(--radius-md);
  font-size: var(--font-size-sm);
  font-weight: 500;
  transition: var(--transition-ui-slow);
  position: relative;
  overflow: hidden;
}

.enhanced-btn .btn-text {
  font-size: var(--font-size-sm);
  font-weight: 500;
  white-space: nowrap;
  z-index: 1;
  position: relative;
}

.enhanced-btn .btn-icon {
  font-size: var(--font-size-lg);
  z-index: 1;
  position: relative;
}

/* 危险按钮样式 */
.danger-btn {
  background: rgba(245, 108, 108, 0.1);
  color: var(--color-danger-dark);
  border-color: rgba(245, 108, 108, 0.2);
}

.danger-btn::before {
  background: linear-gradient(135deg, rgba(245, 108, 108, 0.15) 0%, rgba(255, 77, 79, 0.15) 100%);
}

.danger-btn:hover {
  background: rgba(245, 108, 108, 0.15);
  color: var(--color-danger-dark);
  border-color: rgba(245, 108, 108, 0.3);
  box-shadow: var(--shadow-md);
}

/* 工具栏按钮特殊尺寸 */
.copy-commands-button,
.copy-all-button,
.clear-button {
  min-width: 70px;
  height: 36px;
  font-weight: 600;
}

/* 按钮组整体样式 */
.dialog-toolbar .enhanced-btn {
  background: rgba(255, 255, 255, 0.9);
  border: 1px solid rgba(0, 0, 0, 0.08);
  color: rgba(0, 0, 0, 0.85);
  box-shadow: var(--shadow-sm);
}

.dialog-toolbar .enhanced-btn:hover {
  background: rgba(255, 255, 255, 1);
  border-color: rgba(0, 0, 0, 0.12);
  color: rgba(0, 0, 0, 1);
  box-shadow: var(--shadow-lg);
}

/* 深色主题下：工具栏主按钮（命令 / 全部）配色 */
[data-theme="dark"] .dialog-toolbar .enhanced-btn {
  background: var(--bg-container);
  color: var(--text-primary);
  border-color: var(--border-component);
  box-shadow: var(--shadow-md);
}

[data-theme="dark"] .dialog-toolbar .enhanced-btn:hover {
  background: var(--bg-container-hover);
  color: var(--color-white);
  border-color: var(--border-component-light);
  box-shadow: var(--shadow-lg);
}

.dialog-toolbar .danger-btn {
  background: rgba(245, 108, 108, 0.08);
  color: var(--color-danger-dark);
  border-color: rgba(245, 108, 108, 0.15);
}

.dialog-toolbar .danger-btn:hover {
  background: rgba(245, 108, 108, 0.12);
  color: var(--color-danger-dark);
  border-color: rgba(245, 108, 108, 0.25);
  box-shadow: var(--shadow-md);
}

/* 深色主题下：危险按钮配色与可读性 */
[data-theme="dark"] .dialog-toolbar .danger-btn {
  background: var(--action-coral);
  color: #ffffff;
  border-color: #e74c3c;
}

[data-theme="dark"] .dialog-toolbar .danger-btn:hover {
  background: #e74c3c;
  color: #ffffff;
  border-color: #ff6b6b;
  box-shadow: var(--shadow-lg);
}

/* 小按钮尺寸 */
.item-copy-button,
.output-copy-button {
  width: 32px;
  height: 32px;
  padding: 0 !important;
}

.item-copy-button .btn-icon,
.output-copy-button .btn-icon {
  font-size: var(--font-size-md);
}

.item-copy-button .btn-text,
.output-copy-button .btn-text {
  display: none;
}

/* 小按钮的悬浮效果调整 */
.item-copy-button:hover,
.output-copy-button:hover {
  transform: scale(1.02);
  box-shadow: var(--shadow-md);
}

.item-copy-button:active,
.output-copy-button:active {
  transform: scale(0.98);
  box-shadow: var(--shadow-md);
}

.item-copy-button:focus-visible,
.output-copy-button:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
}

/* 展开指示器样式（非交互式） */
.expand-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  color: var(--text-secondary);
  transition: transform var(--transition-slow) ease;
}

.expand-button .btn-icon {
  font-size: var(--font-size-md);
  transition: transform var(--transition-slow) ease;
}

.enhanced-btn:active {
  transform: scale(0.98);
  box-shadow: var(--shadow-md);
}

.enhanced-btn:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
}

/* 按钮加载状态 */
.enhanced-btn:disabled {
  opacity: var(--disabled-opacity);
  cursor: not-allowed;
  transform: none;
}

.enhanced-btn:disabled:hover {
  transform: none;
  box-shadow: none;
}

/* 展开按钮动画 */
.expand-button.is-expanded .btn-icon {
  transform: rotate(180deg);
}

/* 弹窗样式 */
.command-history-dialog {
  border-radius: var(--radius-lg);
  z-index: var(--z-menu-float) !important;
}

:deep(.command-history-dialog .el-overlay) {
  z-index: var(--z-dialog-float-backdrop) !important;
}

:deep(.command-history-dialog .el-dialog) {
  z-index: var(--z-menu-float) !important;
}


.dialog-toolbar {
  padding: var(--spacing-lg) var(--spacing-xl);
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: var(--spacing-md);
  background: linear-gradient(135deg, var(--color-gray-soft) 0%, var(--border-component) 100%);
  border-radius: 8px 8px 0 0;
  flex-wrap: wrap;
}

.filter-controls {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  flex: 1;
  min-width: 300px;
}

.filter-select {
  width: 120px;
}

.search-input {
  width: 200px;
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
}

/* 深色主题下的工具栏 */
[data-theme="dark"] .dialog-toolbar {
  background: linear-gradient(135deg, rgba(255, 255, 255, 0.05) 0%, rgba(255, 255, 255, 0.02) 100%);
  border-bottom-color: rgba(255, 255, 255, 0.1);
}

/* 深色主题下的筛选控件 */
[data-theme="dark"] .filter-controls .el-input__wrapper,
[data-theme="dark"] .filter-controls .el-select .el-input__wrapper {
  background-color: rgba(0, 0, 0, 0.3);
  border-color: rgba(255, 255, 255, 0.1);
}

[data-theme="dark"] .filter-controls .el-input__inner {
  color: rgba(255, 255, 255, 0.9);
}

[data-theme="dark"] .filter-controls .el-input__inner::placeholder {
  color: rgba(255, 255, 255, 0.5);
}

.socket-status { 
  font-size: var(--font-size-sm);
  margin-right: auto;
  font-weight: 500;
}

.loading-state {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  height: 100%;
  min-height: 100px;
}

.loading-icon {
  font-size: 36px;
  color: var(--color-primary);
  margin-bottom: 10px;
}

.loading-text {
  
  color: var(--text-secondary);
}

.history-list {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
  overflow-y: auto;
  flex: 1;
}

.history-item {
  border: 1px solid var(--border-card);
  border-radius: var(--radius-base);
  transition: var(--transition-ui-base);
  overflow: hidden;
}

/* 深色主题下的历史项 */
[data-theme="dark"] .history-item {
  border-color: rgba(255, 255, 255, 0.1);
  background-color: rgba(255, 255, 255, 0.03);
}

[data-theme="dark"] .history-item:hover {
  background-color: rgba(255, 255, 255, 0.08);
  border-color: rgba(255, 255, 255, 0.2);
}

.history-item:hover {
  box-shadow: 0 2px 12px 0 rgba(0, 0, 0, 0.1);
}

.history-item.is-error {
  /* 2026-10-04：原本是 border-left: 3px 的侧边色条，属 PRODUCT.md 反参考
   里禁掉的形态。改成同色系淡底 + 整圈 1px 同色系描边，语义不变。 */
  border-color: color-mix(in srgb, var(--color-danger) 34%, transparent);
  background: color-mix(in srgb, var(--color-danger) 6%, var(--bg-container));
}

.item-header {
  padding: 10px var(--spacing-md);
  display: flex;
  justify-content: space-between;
  align-items: center;
  cursor: pointer;
  transition: background-color var(--transition-base);
}

.item-header:hover {
  background-color: var(--bg-icon-hover);
}

/* 深色主题通过CSS变量自动处理，无需手动覆盖 */

.command-info {
  flex: 1;
  min-width: 0;
  overflow: hidden;
}

.command-text {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  margin-bottom: var(--spacing-sm);
}

.command-text code {
  font-family: 'Consolas', 'Courier New', monospace;
  font-size: var(--font-size-sm);
  
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
}

/* 深色主题下的命令文本 */
[data-theme="dark"] .command-text code {
  color: rgba(255, 255, 255, 0.9);
}

.command-meta {
  display: flex;
  align-items: center;
  gap: var(--spacing-lg);
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}

/* 深色主题下的命令元数据 */
[data-theme="dark"] .command-meta {
  color: rgba(255, 255, 255, 0.6);
}

.timestamp {
  white-space: nowrap;
}

.duration {
  white-space: nowrap;
}

.item-actions {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: var(--spacing-base);
}

.item-details {
  padding: 10px var(--spacing-md);
  border-top: 1px solid var(--border-card);
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
}

/* 深色主题下的详情区域 */
[data-theme="dark"] .item-details {
  border-top-color: rgba(255, 255, 255, 0.1);
  background-color: rgba(255, 255, 255, 0.02);
}

.output-section {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.output-section.error {
  /* 2026-10-04：原本是 border-left: 3px 的侧边色条，属 PRODUCT.md 反参考
   里禁掉的形态。改成同色系淡底 + 整圈 1px 同色系描边，语义不变。 */
  border-color: color-mix(in srgb, var(--color-danger) 34%, transparent);
  background: color-mix(in srgb, var(--color-danger) 5%, transparent);
  padding-left: var(--spacing-base);
}

/* 为正常的stderr输出（如git push）添加不同的样式 */
/* 2026-10-04：原本给**所有非错误**输出段都加了一根 3px 成功色竖条 ——
     一屏里七八段输出就意味着七八根绿条，成功态反而比错误态更抢眼。
     现在只有错误段着色，正常段保持中性描边。 */
.output-section:not(.error) {
  border-color: color-mix(in srgb, var(--color-success) 18%, transparent);
  padding-left: var(--spacing-base);
}

.output-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
}

.output-header h4 {
  margin: 0;
  
  font-weight: 500;
  color: var(--text-secondary);
}

/* 深色主题下的输出头部 */
[data-theme="dark"] .output-header h4 {
  color: rgba(255, 255, 255, 0.8);
}

.output-content {
  padding: 10px;
  border-radius: var(--radius-base);
  font-family: 'Consolas', 'Courier New', monospace;
  font-size: var(--font-size-sm);
  white-space: pre-wrap;
  word-break: break-all;
  margin: 0;
  max-height: 300px;
  overflow-y: auto;
  border: 1px solid var(--border-card);
}

/* 深色主题下的输出内容 */
[data-theme="dark"] .output-content {
  background-color: rgba(0, 0, 0, 0.3);
  border-color: rgba(255, 255, 255, 0.1);
  color: rgba(255, 255, 255, 0.9);
}

.status-tag {
  flex-shrink: 0;
}

.truncation-notice {
  margin-top: 6px;
}

/* Custom scrollbar for output-content */
.output-content::-webkit-scrollbar {
  width: 6px;
  height: 6px;
}

.output-content::-webkit-scrollbar-thumb {
  background-color: var(--text-placeholder);
  border-radius: var(--radius-base);
}

.output-content::-webkit-scrollbar-track {
  background-color: var(--bg-panel);
}
</style>

<!-- 全局样式确保弹窗在最上层 -->
<style>
.command-history-dialog {
  z-index: var(--z-dialog-page) !important;
}

.el-overlay {
  z-index: var(--z-dialog-backdrop) !important;
}

</style>
