<!--
  智能体「引擎」选择器 —— 下拉切换谁来跑这一轮对话。

  一个组件收口三处消费方（智能体视图顶部、工作台左栏、文件空间 g ai 面板），
  免得同一套「可用性映射 + 未安装开安装弹窗 + 图标二选一」抄第二遍
  （本仓库为"同一份清单抄两处"吃过亏，见 utils/agentEngine.ts 头注释）。

  引擎在会话建立时锁定：`locked` 为真时按钮置灰、下拉不弹，要换只能新建会话。
  父级负责把「当前会话的引擎 / 下次新建用的引擎」算出 displayEngine 再传进来
  （两种取值的口径见 utils/agentEngine.ts）。
-->
<template>
  <!-- 单根包一层：父级传下来的 class（Tab 行的 margin-left:auto、面板的 flex:none）
       才能可靠落到这里 —— 多根组件会丢掉 fallthrough class。 -->
  <div class="agent-engine">
    <el-dropdown trigger="click" @command="onCommand">
      <button
        type="button"
        class="agent-engine__btn"
        :class="{ 'is-locked': locked }"
        :disabled="locked"
        :title="locked
          ? $t('@AGENT:本会话的引擎已锁定；要换引擎请新建会话')
          : $t('@AGENT:新建会话使用的引擎')"
        :aria-label="$t('@AGENT:智能体引擎')"
      >
        <TaskExecutorIcon
          v-if="isExternalAgentEngine(engine)"
          :executor="engine as TaskExecutorId"
          class="agent-engine__icon"
        />
        <span v-else-if="isPeerEngineId(engine)" class="agent-engine__icon agent-engine__peer-icon">
          <img v-if="currentPeerView?.img" :src="currentPeerView.img" alt="" />
          <template v-else>{{ currentPeerView?.text || '🌐' }}</template>
        </span>
        <span v-else-if="hasCustomAvatar" class="agent-engine__icon agent-engine__gai-avatar">
          <img :src="agentAvatar" alt="" />
        </span>
        <svg-icon v-else :icon-class="BUILTIN_ENGINE_ICON" class="agent-engine__icon" />
        <span class="agent-engine__name">{{ engineName }}</span>
        <el-icon class="agent-engine__caret"><ArrowDown /></el-icon>
      </button>
      <template #dropdown>
        <el-dropdown-menu>
          <el-dropdown-item
            v-for="opt in AGENT_ENGINE_OPTIONS"
            :key="opt.id"
            :command="opt.id"
          >
            <span class="agent-engine__item">
              <TaskExecutorIcon
                v-if="isExternalAgentEngine(opt.id)"
                :executor="opt.id as TaskExecutorId"
                class="agent-engine__item-icon"
              />
              <span v-else-if="hasCustomAvatar" class="agent-engine__item-icon agent-engine__gai-avatar">
                <img :src="agentAvatar" alt="" />
              </span>
              <svg-icon v-else :icon-class="BUILTIN_ENGINE_ICON" class="agent-engine__item-icon" />
              <span class="agent-engine__item-name">{{ opt.name }}</span>
              <el-icon v-if="engine === opt.id" class="agent-engine__item-check"><Check /></el-icon>
              <span v-else-if="!engineAvailability[opt.id]" class="agent-engine__item-missing">{{ $t('@42BB9:未安装') }}</span>
            </span>
          </el-dropdown-item>

          <!-- 跨机器 g ai：连着的另一台机器上的 g ai（/api/peer-settings 的对端清单）。
               选了就把这一轮发给那台对端（engine = peer:<对端 id>）。 -->
          <template v-if="peers.length">
            <el-dropdown-item divided disabled class="agent-engine__group">
              {{ $t('@AGENT:跨机器 g ai') }}
            </el-dropdown-item>
            <el-dropdown-item
              v-for="peer in peers"
              :key="peerEngineIdOf(peer.id)"
              :command="peerEngineIdOf(peer.id)"
            >
              <span class="agent-engine__item">
                <span class="agent-engine__item-icon agent-engine__peer-icon">
                  <img v-if="peerView(peer.avatar)?.img" :src="peerView(peer.avatar)!.img" alt="" />
                  <template v-else>{{ peerView(peer.avatar)?.text || '🌐' }}</template>
                </span>
                <span class="agent-engine__item-name">{{ peer.name }}</span>
                <el-icon v-if="engine === peerEngineIdOf(peer.id)" class="agent-engine__item-check"><Check /></el-icon>
                <span v-else-if="!peer.online" class="agent-engine__item-missing">{{ $t('@AGENT:未连接') }}</span>
              </span>
            </el-dropdown-item>
          </template>
        </el-dropdown-menu>
      </template>
    </el-dropdown>

    <ToolInstallDialog v-model="installDialogVisible" :tool="installTool" />
  </div>
</template>

<script setup lang="ts">
import { computed, ref } from 'vue'
import { $t } from '@/lang/static'
import { ElIcon, ElDropdown, ElDropdownMenu, ElDropdownItem } from 'element-plus'
import { ArrowDown, Check } from 'kubai-icons-vue/line'
import { useTaskExecutorSelection } from '@/composables/useTaskExecutorSelection'
import type { ToolId } from '@/stores/toolsStore'
import {
  AGENT_ENGINE_OPTIONS,
  BUILTIN_ENGINE_ICON,
  agentEngineName,
  isExternalAgentEngine,
  isPeerEngineId,
  peerEngineIdOf,
  peerIdOfEngine,
  type AgentEngineId,
} from '@/utils/agentEngine'
import { usePeers } from '@/composables/usePeers'
import { useAgentIdentity } from '@/composables/useAgentIdentity'
import { resolveAvatar } from '@/utils/peerAvatar'
import type { TaskExecutorId } from '@/utils/taskExecutor'
import SvgIcon from '@/components/SvgIcon/index.vue'
import TaskExecutorIcon from '@/components/TaskExecutorIcon.vue'
import ToolInstallDialog from '@/components/ToolInstallDialog.vue'

const props = defineProps<{
  /** 当前展示的引擎（已有会话取它自己的，没有会话取"下次新建会用哪个"） */
  engine: AgentEngineId
  /** 会话已落盘、引擎锁死：按钮置灰，要换请新建会话 */
  locked?: boolean
}>()

const emit = defineEmits<{ (e: 'select', id: AgentEngineId): void }>()

const { availability: executorAvailability } = useTaskExecutorSelection()

// 跨机器 g ai：对端清单来自 /api/peer-settings（与「跨机器」设置同一份，模块级缓存）
const peers = usePeers()
// 本机 g ai 身份：设了自定义头像就替代内置的终端图标（与欢迎页 / 气泡 / 顶栏按钮同一份）
const { avatar: agentAvatar, hasCustomAvatar } = useAgentIdentity()

/** 直接把 peers.json 的 avatar 值（builtin:xxx / data:image / emoji）折成模板能画的形状 */
function peerView(value?: string): { img: string; text: string } | null {
  const resolved = resolveAvatar(value)
  if (resolved.kind === 'image') return { img: resolved.src, text: '' }
  if (resolved.kind === 'text') return { img: '', text: resolved.text }
  return null
}

/** 当前引擎是跨机器时，按钮图标用那台对端自己的头像（查不到就通用 🌐） */
const currentPeerView = computed(() => {
  const peerId = peerIdOfEngine(props.engine)
  if (!peerId) return null
  const peer = peers.find(p => p.id === peerId)
  return peerView(peer?.avatar)
})

const engineName = computed(() => {
  if (isPeerEngineId(props.engine)) {
    const peer = peers.find(p => p.id === peerIdOfEngine(props.engine))
    return peer?.name || $t('@AGENT:跨机器 g ai')
  }
  return agentEngineName(props.engine)
})

/**
 * 未安装的项在下拉里置灰并标「未安装」——与工作台 OrchestratorConsole 同一口径
 * （同一个 toolsStore）。**从 useTaskExecutorSelection 派生而不是本地再抄一张表**：
 * 2026-10-12 接入 codebuddy 时这里漏改过一份（本地表停在三家，装了也显示"未安装"），
 * 本组件头注释里"免得同一套可用性映射抄第二遍"说的就是它。加执行器只改
 * taskExecutor.ts + toolsStore 两处，这里自动跟上。
 */
const engineAvailability = computed<Record<string, boolean>>(() => ({
  gai: true,
  ...executorAvailability.value,
}))

// 未安装的引擎点了不是静默失败，而是直接开安装弹窗（与工作台同一条路径）。
// 内置的 g ai 没有对应安装器，所以 installTool 永远是 null。
const installDialogVisible = ref(false)
const installTool = ref<ToolId | null>(null)

function onCommand(id: AgentEngineId) {
  // 已落盘的会话不允许中途换引擎（服务端也会拦 ENGINE_LOCKED）
  if (props.locked) return
  // 跨机器 g ai 不在"未安装"口径里：对端离线也允许选（发出去时服务端会报连不上）
  if (isPeerEngineId(id)) {
    emit('select', id)
    return
  }
  if (!engineAvailability.value[id]) {
    // g ai 是内置的、没有安装器；能走到「未安装」的必然是外部各家
    if (!isExternalAgentEngine(id)) return
    installTool.value = id
    installDialogVisible.value = true
    return
  }
  emit('select', id)
}
</script>

<style scoped lang="scss">
/* 刻意扁平 —— 只有图标 + 引擎名 + caret，没有底色没有边框装饰；未安装的项在菜单里标出来。
   五个引擎都带自己的图标（内置 g ai 用 sprite 的 g-ai，与顶栏同一个）。 */
.agent-engine {
  vertical-align: middle;
}

.agent-engine__btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 4px 8px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-family: inherit;
  line-height: 1.5;
  cursor: pointer;
  transition: border-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.agent-engine__btn:hover:not(:disabled) {
  border-color: var(--color-primary);
  color: var(--text-primary);
}

.agent-engine__btn:disabled {
  cursor: not-allowed;
  color: var(--text-meta);
}

/* 两种图标机制（<img> 品牌彩色 SVG / sprite 的 <svg-icon>）在同一个 1em 盒子里对齐：
   尺寸统一由这里的 font-size 定，flex 里一律不许被压缩（否则窄一点的按钮会把图标挤扁）。 */
.agent-engine__icon,
.agent-engine__item-icon {
  font-size: 14px;
  flex: none;
}

/* 跨机器对端的头像/emoji 图标：和品牌 SVG 占同一个 1em 盒子 */
.agent-engine__peer-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.15em;
  height: 1.15em;
  overflow: hidden;
  font-size: 13px;
  line-height: 1;

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: 3px;
  }
}

/* 本机 g ai 的自定义头像：与跨机器对端头像同一个 1em 盒子，圆形裁切 */
.agent-engine__gai-avatar {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 1.15em;
  height: 1.15em;
  overflow: hidden;
  font-size: 13px;
  line-height: 1;

  img {
    display: block;
    width: 100%;
    height: 100%;
    object-fit: cover;
    border-radius: 50%;
  }
}

.agent-engine__group {
  opacity: 0.6;
  font-size: var(--font-size-sm);
  cursor: default;
}

.agent-engine__caret {
  font-size: 12px;
  color: var(--text-meta);
}

.agent-engine__item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 148px;
}

.agent-engine__item-name {
  flex: 1;
}

.agent-engine__item-check {
  font-size: 13px;
  color: var(--color-primary);
}

.agent-engine__item-missing {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}
</style>
