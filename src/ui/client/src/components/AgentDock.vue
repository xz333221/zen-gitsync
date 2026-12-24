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

<!--
  g ai 悬浮 dock：右下角卡通形象 + 点击展开的对话面板。

  由来：AI 对话入口原本散落五处（活动栏「智能体」tab、编辑器 / 思维导图面板、
  工作台右栏、Git 视图追问区）。2026-10 整合成这一个入口：mascot 常驻右下角，
  面板里挂的就是原「智能体」tab 的 AgentView（五个内部 tab 全保留）。
  思维导图页曾有一份自己的对话面板（AI 导图草稿提取），2026-10-30 用户确认「已经有这个
  统一的右下角 dock」后整块摘掉 —— 现在导图页只有 dock 这一个 AI 入口。工作台控制台
  （任务派发）仍是功能集成面，刻意不并进来。

  几条口径：
  - 会话不丢：AgentView 首次打开才挂载（v-if=everOpened），之后关面板只是整个
    面板 v-show 隐藏，AgentView 常驻不卸载 —— 后台跑着的流继续跑、mascot 徽标
    继续计数，重开原样恢复（与旧 agent pane 的 v-show 常驻同语义）。
    开着面板切底层视图也不影响它（fixed 覆盖层）。
  - 外部发问：Git 视图「AI 项目状态解读」的追问 chips 经 agentDockBus 打开面板
    并把问题发给 AgentView.askQuestion（见 utils/agentDockBus.ts）。
  - 编辑器上下文：App.vue 判定 activeView==='editor' 时传入当前激活文件，
    发送时随消息注入（openFilePath，请求级、不落会话历史）。
  - 尺寸：随视口自适应 —— 宽 clamp(860px, 48vw, 1240px)，高 clamp(600px, 80vh, 1080px)
    （4K 屏上不再是固定 560 的小块）。**默认就是两栏**（会话列表 | 对话）：
    面板恒 ≥860 宽，扣掉 280 的会话列仍有 ≥580 给聊天区，比旧版 560 单页还宽；
    只有视口窄到 max-width 把面板压到 680 以下（≈712px 视口）才自动退化成单页。
    头部「最大化」铺满主工作区（让出顶栏、左侧活动栏与底部状态栏）。最大化态是 ref，开关面板不重置。
  - 关闭四条路：Esc / 再点 mascot / 头部 ✕ / 点击面板外部（活动栏与 EP 弹层豁免 ——
    点视图按钮切视图时对话必须还在右下角）。
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch, defineAsyncComponent } from 'vue'
import { $t } from '@/lang/static'
import { ElTooltip } from 'element-plus'
import { useAgentActivityStore } from '@stores/agentActivity'
import { useAgentIdentity } from '@/composables/useAgentIdentity'
import { refreshAiContext, ALL_AI_CONTEXT_SECTIONS } from '@/composables/useAiContextSync'
import { agentDockBus } from '@/utils/agentDockBus'
import ViewLoading from '@/components/ViewLoading.vue'

// 与旧 App.vue agent pane 同一套懒加载参数（骨架占位 + 200ms 延迟，秒加载不闪）
const AgentView = defineAsyncComponent({
  loader: () => import('@views/AgentView.vue'),
  loadingComponent: ViewLoading,
  delay: 200,
})

const props = defineProps<{
  /** 编辑器当前激活文件；仅 App.vue 判定 activeView==='editor' 时非空 */
  contextFile?: { path: string; name: string } | null
  /** 视图级补充上下文（思维导图视图的「你在导图视图 + 当前文件是哪个」）。
   *  随每轮请求的 docNote 注入 —— 导图多在项目根之外，openFilePath 会被服务端丢掉。
   *  编辑器视图不传：那边 openFilePath 就够了。 */
  contextNote?: string
  /**
   * 当前所在板块（App 的 activeView）。透传给 AgentView 挑一组贴题的欢迎页预设：
   * 在「系统运行状态」页问"哪些端口被占了"，比"查看项目结构"合理得多。
   * 切 Tab 时会跟着变（AgentView 常驻，靠 props 响应，不需要重开面板）。
   */
  view?: string
}>()

const agentStatus = useAgentActivityStore()
const opened = ref(false)
const maximized = ref(false)
/** 是否曾经打开过：首次打开才挂载 AgentView，之后关面板只是 v-show 隐藏 ——
 *  与旧 agent pane 同语义（常驻不失活），后台跑着的流继续跑、状态不丢 */
const everOpened = ref(false)
const mascotRef = ref<HTMLButtonElement | null>(null)
const panelRef = ref<HTMLElement | null>(null)
const agentViewRef = ref<InstanceType<typeof AgentView> | null>(null)

// ── 徽标与文案（口径从 ActivityBar 原样搬来）────────────────────
const runningText = computed(() => `${agentStatus.runningCount} ${$t('@ACTBAR:个对话正在生成')}`)
const runningBadge = computed(() => (agentStatus.runningCount > 99 ? '99+' : String(agentStatus.runningCount)))
// 提示里用昵称而不是"智能体"：这个圆点是**那一个**智能体（用户给它起了名字），
// 而不是一个叫"智能体"的功能入口。
const { name: agentName, avatar: agentAvatar, hasCustomAvatar } = useAgentIdentity()

const mascotLabel = computed(() =>
  agentStatus.hasRunning ? `${agentName.value} · ${runningText.value}` : agentName.value,
)

/**
 * 最大化铺满窗口时把 mascot 一起收掉。
 * 2026-12-08 用户反馈「全屏之后这个数字还是会显示」：面板 is-maximized 是
 * fixed inset:0，本该盖住整个 dock，但徽标自带 z-index:1（面板只是 auto），
 * 于是 mascot 本体被盖住、徽标却从面板里透出来，右下角挂着一个孤零零的数字。
 * 面板层级已在样式里抬到 mascot 之上；这里再把不可见的 mascot 从视觉/焦点序列里摘掉
 * （面板头部本来就有还原与关闭）。
 * 条件必须带 opened：最大化状态下关掉面板时 mascot 要立刻回来，否则入口没了。
 */
const mascotHidden = computed(() => opened.value && maximized.value)

function open() {
  if (opened.value) return
  opened.value = true
  everOpened.value = true
  agentDockBus.open = true
  // 原「切到智能体视图 = 全刷 AI 上下文」的语义落在这里
  //（useAiContextSync 的 agent 条目已删，dock 接管）
  refreshAiContext(ALL_AI_CONTEXT_SECTIONS)
  nextTick(() => panelRef.value?.focus())
}

function close() {
  if (!opened.value) return
  opened.value = false
  agentDockBus.open = false
  nextTick(() => mascotRef.value?.focus())
}

function toggle() {
  opened.value ? close() : open()
}

// ── bus：外部「打开 dock 并提问」（Git 视图追问 chips）──────────
// open 只认 true（bus 从不请求关闭）；pending 消费后立刻清，先清后调防重入。
watch(() => agentDockBus.open, (want) => {
  if (want) open()
})

// vm 未就绪（首次打开正在下 chunk）时等 agentViewRef 变化再进
watch([() => agentDockBus.pending, agentViewRef], async ([pending, vm]) => {
  if (!pending || !vm) return
  agentDockBus.pending = null
  try {
    await vm.askQuestion(pending.text, pending)
  } catch {
    console.error('[agent-dock] askQuestion failed')
  }
})

// ── Esc 关闭（焦点归还 mascot）─────────────────────────────────
// 面板里可能开着 EP 弹窗（引擎安装对话框等）：那之际 Esc 归弹窗，不关面板。
// 判据必须是「可见的模态」：这个应用的对话框壳（.el-overlay.el-modal-dialog）
// 会被 KeepAlive 的视图一直留在 DOM 里（display:none），数存在性会恒真。
// el-image-viewer（附件缩略图 / 看板封面点开的大图）**不带** .el-overlay ——
// 它的壳是 .el-image-viewer__wrapper，漏掉它时看图按 Esc 会连面板一起收掉
// （两边的 keydown 互不知情：看图器在 window 上收、这里在 document 上收）。
// .acu-image-preview 是 zen-ai-chat-ui 自绘的灯箱（消息里点图放大）。组件库那边
// 已经把 Esc 拦在 window 捕获阶段了，这里仍要认它：兜住还装着旧版组件库的部署，
// 也防组件库哪天又退回 window 冒泡。
const OVERLAY_SELECTOR = '.el-overlay, .el-image-viewer__wrapper, .acu-image-preview'
function isModalOpen(): boolean {
  return [...document.querySelectorAll(OVERLAY_SELECTOR)].some((el) => {
    const r = el.getBoundingClientRect()
    return r.width > 0 && r.height > 0
  })
}
function onKeydown(e: KeyboardEvent) {
  if (e.key === 'Escape' && opened.value && !isModalOpen()) close()
}
onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))

// ── 点击面板外部关闭 ─────────────────────────────────────────
// mousedown 先快照「事件开始前面板是否已开」：chips 点击会在同一事件里把面板打开
//（bus → watch → open），若不看快照，随后的 document click 会立刻把它关掉。
let wasOpenAtPress = false
// 按下时是否落在面板里。**拖拽选择文本**时 mouseup 常跑到面板外，浏览器派发的
// click 目标因此是两端的公共祖先（body / 底下的视图），按 target 判「外部」会把
// 面板关掉 —— 用户选一段跨出边界的对话文字，面板就消失、选区直接落到蒙在下面的
// Monaco 上（2026-11-05 截图：选中的是编辑器第 7~38 行）。真实「点外面」必然是
// 在外部按下的，所以用按下点判定。
let pressedInDock = false
// 在面板里按下就开始「只准选面板里的字」：Chrome 的选区是文档级的，鼠标拖出面板
// 边界（左边就是底下的编辑器）时，整片 Monaco / 视图文本会被卷进选区 —— 用户看到的
// 就是「想选对话，结果选中了编辑器」。按下点在面板内时给根节点挂一个类，把面板外
// 临时设为不可选；松手就摘掉，正常点选编辑器不受影响。
function lockSelection() {
  document.documentElement.classList.add('agent-dock-selecting')
}
function unlockSelection() {
  document.documentElement.classList.remove('agent-dock-selecting')
}
function onPressCapture(e: MouseEvent) {
  wasOpenAtPress = opened.value
  const t = e.target as HTMLElement | null
  pressedInDock = !!(t && t.closest && t.closest('.agent-dock'))
  if (pressedInDock) lockSelection()
  else unlockSelection()
}
function onDocClick(e: MouseEvent) {
  if (!wasOpenAtPress || !opened.value) return
  // 这一下是追问 chips 的「打开 dock 并发问」：pending 还没被 watch 消费掉，
  // 关掉就等于把用户刚点的回答藏起来 —— 不关
  if (agentDockBus.pending) return
  if (pressedInDock) return
  const t = e.target as HTMLElement | null
  if (!t) return
  // 目标可能在本次点击里被 Vue 重渲染摘掉（最大化/还原按钮换图标就是：
  // v-if/v-else 的两个 svg 在 click 处理函数里被替换）—— 断开节点问不出
  // 「在不在 dock 里」，保守起见不关（真·外部点击的目标不会被自家渲染摘掉）
  if (!t.isConnected) return
  // Teleport 到 body 的 EP 弹层（引擎下拉 / 对话框 / toast）不算「外部」；
  // 活动栏（切视图）与顶栏也不算 —— 用户要求「切换视图时对话框仍在右下角」，
  // 左侧那排视图按钮和顶栏是常驻 shell 的一部分；最大化后它们露在面板外，
  // 点它们（切视图 / 切目录）不该把对话面板收走。
  if (t.closest('.agent-dock, .activity-bar, .main-header, .el-popper, .el-overlay, .el-dialog, .el-message, .el-notification, .el-message-box')) return
  close()
}
function onDocMouseUp() {
  unlockSelection()
}
onMounted(() => {
  document.addEventListener('mousedown', onPressCapture, true)
  document.addEventListener('click', onDocClick)
  document.addEventListener('mouseup', onDocMouseUp)
  window.addEventListener('blur', onDocMouseUp)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onPressCapture, true)
  document.removeEventListener('click', onDocClick)
  document.removeEventListener('mouseup', onDocMouseUp)
  window.removeEventListener('blur', onDocMouseUp)
  unlockSelection()
})
</script>

<template>
  <div class="agent-dock">
    <!-- mascot：常驻圆形按钮（无 border，遵守「不要圆角+单层 border 卡片」的偏好） -->
    <ElTooltip placement="left" :content="mascotLabel" :show-after="300">
      <button
        ref="mascotRef"
        v-show="!mascotHidden"
        type="button"
        class="agent-dock__mascot"
        :class="{ 'is-open': opened, 'has-photo': hasCustomAvatar, 'is-running': agentStatus.hasRunning }"
        :aria-label="mascotLabel"
        :aria-pressed="opened ? 'true' : 'false'"
        @click="toggle"
      >
        <!-- 有轮次在跑时绕头像转一圈 loading 环：面板关着 / 切走视图时也能一眼看出还在生成 -->
        <span v-if="agentStatus.hasRunning" class="agent-dock__spinner" aria-hidden="true" />
        <img
          class="agent-dock__avatar"
          :class="{ 'is-photo': hasCustomAvatar }"
          :src="agentAvatar"
          :alt="agentName"
          width="30"
          height="30"
        />
        <!-- 正在生成的对话数：切走视图 / 关上面板后仍在跑的轮次，这是唯一可见的信号 -->
        <span
          v-if="agentStatus.hasRunning"
          class="agent-dock__badge"
          :title="runningText"
          aria-hidden="true"
        >{{ runningBadge }}</span>
      </button>
    </ElTooltip>

    <!-- 不用 <Transition> 包裹：v-show 检测到 transition 上下文会把显示控制交给它，
         而单测里 VTU 把 Transition 换成空实现的 TRANSITION-STUB，display 行为会整个反了
         （show 不显示、hide 不隐藏）。入场动画改用 CSS keyframe —— display 由 v-show 直接管，
         元素每次从 display:none 露出时动画自动重放，生产与测试同一副行为。 -->
    <section
      v-show="opened"
      ref="panelRef"
      class="agent-dock__panel"
      :class="{ 'is-maximized': maximized }"
      role="dialog"
      :aria-label="$t('@ACTBAR:智能体')"
      aria-modal="false"
      tabindex="-1"
    >
      <header class="agent-dock__head">
        <img class="agent-dock__head-avatar" :src="agentAvatar" :alt="agentName" width="20" height="20" />
        <span class="agent-dock__title">{{ agentName }}</span>
        <span v-if="agentStatus.hasRunning" class="agent-dock__running">{{ runningText }}</span>
        <span class="agent-dock__spacer" />
          <button
            type="button"
            class="agent-dock__icon-btn agent-dock__btn--max"
            :title="maximized ? $t('@ACTBAR:还原对话') : $t('@ACTBAR:最大化对话')"
            :aria-label="maximized ? $t('@ACTBAR:还原对话') : $t('@ACTBAR:最大化对话')"
            @click="maximized = !maximized"
          >
          <!-- 最大化：四角外扩 -->
          <svg v-if="!maximized" viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="15 3 21 3 21 9" />
            <polyline points="9 21 3 21 3 15" />
            <line x1="21" y1="3" x2="14" y2="10" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
          <!-- 还原：四角内收 -->
          <svg v-else viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
            <polyline points="4 14 10 14 10 20" />
            <polyline points="20 10 14 10 14 4" />
            <line x1="14" y1="10" x2="21" y2="3" />
            <line x1="3" y1="21" x2="10" y2="14" />
          </svg>
        </button>
          <button
            type="button"
            class="agent-dock__icon-btn agent-dock__btn--close"
            :title="$t('@ACTBAR:关闭对话')"
            :aria-label="$t('@ACTBAR:关闭对话')"
            @click="close"
          >
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" aria-hidden="true">
            <line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" />
          </svg>
        </button>
      </header>
      <div class="agent-dock__body">
        <!-- v-if 管首次懒挂载；之后关面板只是整个 section v-show 隐藏，
             AgentView 常驻不卸载 —— 流继续跑、会话/输入/滚动全保留 -->
        <AgentView
          v-if="everOpened"
          ref="agentViewRef"
          :context-file-path="props.contextFile?.path"
          :context-file-name="props.contextFile?.name"
          :context-note="props.contextNote"
          :view="props.view"
        />
      </div>
    </section>
  </div>
</template>

<style scoped lang="scss">
/* 面板内开始拖选时（见 onPressCapture 的 lockSelection），把面板外的内容临时锁成
   不可选 —— 否则鼠标越过浮层边界，底下编辑器/视图的整片文本会被一起卷进选区。 */
:global(html.agent-dock-selecting #app) {
  user-select: none;
}
:global(html.agent-dock-selecting .agent-dock) {
  user-select: text;
}

.agent-dock {
  position: fixed;
  right: var(--spacing-lg);
  /* footer 高 32px + 12px 间隙 */
  bottom: 44px;
  z-index: var(--z-agent-dock);
}

/* ── mascot：圆形头像按钮 ───────────────────────────────── */
.agent-dock__mascot {
  position: relative;
  width: 48px;
  height: 48px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: var(--radius-full);
  /* AI 角色淡底（--role-ai-surface 暗色已覆盖）+ 悬浮阴影，不用描边 */
  background: var(--role-ai-surface);
  box-shadow: var(--shadow-md);
  cursor: pointer;
  transition: transform var(--transition-base) var(--ease-custom), box-shadow var(--transition-base) var(--ease-custom);

  &:hover {
    transform: scale(1.06);
    box-shadow: var(--shadow-hover);
  }

  &:active {
    transform: scale(0.98);
  }

  &.is-open {
    box-shadow: var(--shadow-hover);
  }

  /* 自定义头像本身就是一张带底色的整圆图：按钮再铺一层 --role-ai-surface 就会变成
     「大圆套小圆」（30px 头像外面的那圈淡紫 + 图片自带的底色），用户反馈「显得又小又像套了一圈」。
     有头像时把底板让出来，让图铺满 48px，只留一层圆。 */
  &.has-photo {
    background: transparent;
  }
}

/* 运行中 loading 环：绕 mascot 外圈转的弧线。
   放在按钮外圈（inset:-4px）而不是头像上，避免盖住熊猫脸；遮罩只留 2px 环带。
   pointer-events:none —— 环不能吃掉点击（点它仍应落在按钮上）。 */
.agent-dock__spinner {
  position: absolute;
  inset: -4px;
  border-radius: var(--radius-full);
  border: 2px solid color-mix(in srgb, var(--role-ai-ink, var(--color-info)) 16%, transparent);
  border-top-color: var(--role-ai-ink, var(--color-info));
  border-right-color: color-mix(in srgb, var(--role-ai-ink, var(--color-info)) 55%, transparent);
  pointer-events: none;
  animation: agent-dock-spin 0.9s linear infinite;
}

@keyframes agent-dock-spin {
  to {
    transform: rotate(360deg);
  }
}

/* 运行态外发光呼吸：与旋转环一起提示"正在生成"，但不改头像本身的位移/尺寸 */
.agent-dock__mascot.is-running {
  animation: agent-dock-glow 1.8s ease-in-out infinite;
}

@keyframes agent-dock-glow {
  0%, 100% {
    box-shadow: 0 0 0 0 color-mix(in srgb, var(--role-ai-ink, var(--color-info)) 30%, transparent), var(--shadow-md);
  }
  50% {
    box-shadow: 0 0 0 6px transparent, var(--shadow-md);
  }
}

@media (prefers-reduced-motion: reduce) {
  .agent-dock__spinner,
  .agent-dock__mascot.is-running {
    animation: none;
  }
}

.agent-dock__avatar {
  display: block;
  pointer-events: none;

  &.is-photo {
    width: 100%;
    height: 100%;
    border-radius: var(--radius-full);
    object-fit: cover;
  }
}

/* 徽标：几何与配色从 ActivityBar 的 .agent-running-badge 原样搬来
   （紫，避开 Git 蓝 / 终端青 / 工作台绿 / 编辑器橙四色） */
.agent-dock__badge {
  position: absolute;
  top: -2px;
  right: -4px;
  min-width: 16px;
  height: 16px;
  padding: 0 4px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: color-mix(in srgb, var(--color-info-light) 55%, #000);
  border-radius: var(--radius-lg);
  box-shadow: 0 0 0 2px var(--bg-container);
  pointer-events: none;
  animation: agent-dock-badge-in var(--transition-base) var(--ease-spring);
  z-index: 1;
}

@keyframes agent-dock-badge-in {
  from {
    transform: scale(0.4);
    opacity: 0;
  }
  to {
    transform: scale(1);
    opacity: 1;
  }
}

/* ── 面板 ───────────────────────────────────────────────── */
.agent-dock__panel {
  position: absolute;
  right: 0;
  /* 贴在 mascot 正上方，不随 mascot 尺寸漂移 */
  bottom: calc(100% + 12px);
  display: flex;
  flex-direction: column;
  min-height: 0;
  /* 尺寸随屏幕自适应（用户在 4K 屏上反馈 560px 只剩一小块）：
     宽 = clamp(860, 48vw, 1240)，高 = clamp(600, 80vh, 1080)。
     - 1440 → 860（两栏后聊天区 ≈580，仍比旧版 560 单页宽）
     - 1920 → 922（聊天区 ≈640）
     - 2560 → 1229；3840 → 1240
     - 小屏继续被 max-width / max-height 压住，不会顶穿
     默认两栏：AgentView 的折行阈值是 680，扣掉 280 的会话列后聊天区仍 ≥580，
     所以不再需要「只有最大化才展开列表」那套 forceNarrow。 */
  width: clamp(860px, 48vw, 1240px);
  max-width: calc(100vw - 32px);
  height: clamp(600px, 80vh, 1080px);
  max-height: calc(100vh - 140px);
  background: var(--bg-container);
  border-radius: var(--radius-lg);
  /* 浮层阴影：三层叠加（近处 crisp + 中距 + 远处 ambient），
     暗色由 --shadow-float 覆盖成更厚的黑 + 极淡高光边，不靠 border 分界 */
  box-shadow: var(--shadow-float);
  overflow: hidden;
  /* 必须压在 mascot 之上。徽标（.agent-dock__badge）带 z-index:1，而面板原先留在
     auto 层 —— 同一 stacking context 里 z-index>0 的定位元素绘制在 auto 之后，
     最大化（fixed inset:0）时徽标就穿透面板挂到右下角了（2026-12-08 反馈）。 */
  z-index: 1;

  /* 最大化：铺满主工作区，让出顶栏（64px）、左侧活动栏（--activity-bar-width）与底部状态栏（32px）。
     2026-12-16 用户反馈「全屏之后盖住了左侧 tab 切换和上方 header」——
     原先 fixed inset:0 连 shell 一起盖掉，现在只占 .main-container 里活动栏右侧的内容区：
     顶栏 / 活动栏 / footer 保持可见可点（点它们也不会关面板，见 onDocClick 的豁免）。
     顶栏高度跟着 common.scss 的断点走：≤1280 → 60px，≤768 → 56px（见下方 media query）。
     宽度远大于 680，AgentView 自动进宽屏两栏（会话列表 + 对话并排） */
  &.is-maximized {
    position: fixed;
    top: 64px;
    left: var(--activity-bar-width, 56px);
    right: 0;
    bottom: 32px;
    width: auto;
    height: auto;
    max-width: none;
    max-height: none;
    border-radius: 0;
    box-shadow: none;
  }

  &:focus {
    outline: none;
  }
}

.agent-dock__head {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  height: 40px;
  padding: 0 var(--spacing-sm) 0 var(--spacing-md);
  border-bottom: 1px solid var(--border-color-light);
}

.agent-dock__head-avatar {
  display: block;
}

.agent-dock__title {
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-primary);
  white-space: nowrap;
}

.agent-dock__running {
  font-size: var(--font-size-xs);
  color: var(--role-ai-ink);
  white-space: nowrap;
}

.agent-dock__spacer {
  flex: 1;
}

/* 头部图标按钮：平铺 + hover 底色（不用圆角+单 border 的卡片感） */
.agent-dock__icon-btn {
  width: 28px;
  height: 28px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 0;
  border: none;
  border-radius: var(--radius-lg);
  background: transparent;
  color: var(--text-secondary);
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom), color var(--transition-fast) var(--ease-custom);

  &:hover {
    background: var(--bg-hover);
    color: var(--text-primary);
  }
}

.agent-dock__body {
  flex: 1;
  min-height: 0;
  display: flex;
  /* AgentView 根节点 height:100% 撑满 body；flex:1 + min-width:0 保证宽度也吃满
     （KeepAlive / 异步组件都不引入额外 DOM 层，> * 就是 .agent-view / .view-loading） */
}

.agent-dock__body > * {
  flex: 1;
  min-width: 0;
}

/* ── 入场动画 ───────────────────────────────────────────── */
/* 不用 <Transition>（见模板里的注释）：CSS keyframe 挂在面板上，元素每次从
   display:none 露出时自动重放，v-show 直接管 display，生产与测试同一副行为。 */
.agent-dock__panel {
  animation: agent-dock-pop var(--transition-base) var(--ease-custom);
}

@keyframes agent-dock-pop {
  from {
    opacity: 0;
    transform: translateY(8px) scale(0.98);
  }
  to {
    opacity: 1;
    transform: translateY(0) scale(1);
  }
}

/* 顶栏在窄视口会变矮（与 common.scss 里 .main-header 的断点一致），最大化面板跟着让位 */
@media (max-width: 1280px) {
  .agent-dock__panel.is-maximized {
    top: 60px;
  }
}

@media (max-width: 768px) {
  .agent-dock__panel.is-maximized {
    top: 56px;
  }
}

@media (prefers-reduced-motion: reduce) {
  .agent-dock__mascot,
  .agent-dock__badge,
  .agent-dock__icon-btn {
    transition: none;
    animation: none;
  }
  .agent-dock__panel {
    animation: none;
  }
}
</style>
