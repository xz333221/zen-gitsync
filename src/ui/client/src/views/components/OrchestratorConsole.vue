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
  多项目编排台 · 右栏：主 Agent 控制台。

  这里没有"Token 速率 / 预估成本 / 实时响应"这类指标 —— 本地执行引擎
  （claude CLI + jobStore）根本没有采集 token 与费用，编三个漂亮数字出来
  只会让人在排障时被误导。取而代之的是能真算出来的量：活跃执行数、
  今日完成轮次、项目/任务总数，以及每个项目的真实 Git 状态。

  指令模式下这块原来是一条「活动日志」（谁派发了、谁完成了）——
  那些事实看板本身就能看出来，于是换成了**进度报告**：让主 Agent 隔一会儿
  读一次正在跑的 job（工具调用 + 最近输出），写一段"现在到哪一步了"。
  报告由服务端生成（间隔可设、可手动点），前端只渲染，见 composables/useOrchestrator.ts。
-->
<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { ElMessage } from 'element-plus'
import { $t } from '@/lang/static'
import { Send as Promotion, Expand, PanelLeftClose as Fold, RotateCw as Refresh, ArrowDown, ArrowRight, Check, MapPin as LocationInformation, TriangleAlert as Warning } from 'kubai-icons-vue/line'
import type {
  Attachment,
  ProgressReport,
  ProjectPromptEntry,
  ProjectSummary,
  RunningAgent,
} from '@/types/workbench'
import { clockFromIso, relativeTimeFromIso } from '@/utils/relativeTime'
import {
  REPORT_INTERVAL_OPTIONS_MS,
  REPORT_PERCENT_HINT_KEY,
  REPORT_PERCENT_LABEL_KEY,
  reportErrorKey,
  reportIntervalLabelKey,
  reportIntervalLabelParams,
  reportIsStructured,
  reportPercent,
} from '@/utils/progressReport'
import AttachmentZone from '@/components/AttachmentZone.vue'
import MarkdownPreview from '@/components/MarkdownPreview.vue'
import TaskExecutorPicker from '@/components/TaskExecutorPicker.vue'
import ModelPickerOption from '@/components/ModelPickerOption.vue'
import { buildModelPickerOptions } from '@/utils/modelPickerOptions'
import { useWorkbenchAttachments, type AttachmentTarget } from '@/composables/useWorkbenchAttachments'
import { useTaskExecutorSelection } from '@/composables/useTaskExecutorSelection'
import { useThemeObserver } from '@/composables/useThemeObserver'
import { useConfigStore } from '@/stores/configStore'
import { APP_MARKDOWN_THEME } from '@/utils/markdownTheme'
import type { TaskExecutorId } from '@/utils/taskExecutor'

const props = defineProps<{
  /**
   * 正在执行的执行体（5s 轮询下发的 running 列表）。
   *
   * 传**列表**而不是只传一个数字：面板判"这份报告还算不算当前"要看的是
   * "它讲的那个 job 还在不在跑"（见 reportIsLive），光有个数字判不出来。
   * 「{n} 个执行中」那个数是这份列表长度的投影，面板里直接读 length，
   * 不再单独收第二个来源（两个来源必然对不上）。
   */
  running: RunningAgent[]
  selectedProject: ProjectSummary | null
  dispatching: boolean
  /** 今日已完成的执行轮次，由看板统一算好后传入（两处各算一遍必然对不上） */
  todayDone: number
  /**
   * 折叠态：只剩一条竖排收纳条，点它展开。
   * 由看板传进来，**并且看板已经把"竖排（≤860）时不算折叠"算掉了** ——
   * 这里只认这一个布尔值，不再叠一层媒体查询判断，免得两边规则打架。
   */
  collapsed?: boolean
  /** 全局预设提示词（'' = 没设置） */
  defaultPrompt?: string
  /** 各项目的预设提示词，键为归一化项目路径（与 ProjectSummary.key 同口径） */
  projectPrompts?: Record<string, ProjectPromptEntry>
  /** 进度报告历史，新的在前（服务端只回最近 20 份，前端不再裁） */
  reports?: ProgressReport[]
  /** 自动报告间隔（毫秒，0 = 关闭自动报告）。值以服务端为准 */
  reportIntervalMs?: number
  /** 正在生成一份报告（手动触发期间） */
  generatingReport?: boolean
  /**
   * 指令正文上限（字符），**由父组件从服务端状态透传**。
   *
   * 为什么不在组件里写死：派发校验在服务端（dispatchInstruction.js），
   * 两边各写一份必然漂开，漂开的表现是"界面说还有余量、点下去服务端 400"。
   * 缺省值只在"父组件还没拿到状态"的那一瞬间起作用（DEFAULT 兜底由父组件给）。
   */
  maxInstructionChars?: number
}>()

const emit = defineEmits<{
  /** 点折叠条 / 头部折叠按钮：翻转让看板去决定折叠还是展开 */
  'toggle-collapse': []
  /** 打开「预设提示词」设置弹窗（弹窗由看板持有 —— 它才拿得到项目清单） */
  'open-prompt-settings': []
  /** 点「立即报告」：让主 Agent 现在汇报一次 */
  'generate-report': []
  /** 改自动报告间隔（毫秒，0 = 关闭自动报告）。落盘在服务端，由看板转发 */
  'set-report-interval': [ms: number]
  /**
   * 点报告卡上的定位按钮：让看板把这份报告讲的任务滚到可见处并标记（is-opened）。
   *
   * 为什么不是"再渲染一遍任务卡"：那份字段 2026-10-14 已经从这栏搬去看板卡片
   * （3bd983ea），左右两栏说同一批事是余下的重复；用"跳过去"消重，而不是回退。
   */
  'locate-task': [taskId: string]
  dispatch: [payload: {
    text: string
    autoRun: boolean
    attachments: Attachment[]
    /**
     * 目标项目路径。选中具体项目时显式带上；选中「全部项目」时**留空**，
     * 由服务端 targetResolver 按指令内容判断落点（指令里点名 > 主 Agent 判断
     * > 默认项目）。前端不做任何猜测 —— 猜出来的落点和服务端算出来的对不上时，
     * 吃亏的是用户。
     */
    projectPath: string
    /** false = 本次派发不附加预设提示词 */
    useDefaultPrompt: boolean
    /** 本次派发用的执行器（claude | opencode），覆盖设置里的默认值 */
    executor: TaskExecutorId
    /** 本次派发用的模型（模型中心 m.model）；空串 = 跟随 CLI 自带模型（不注入模型中心网关） */
    model: string
    /**
     * 本次派发是否把图片先转成文字描述。
     *
     * 为什么这是一个"每次派发"的勾选而不是全局设置：它取决于**这次由谁跑** ——
     * codearts 读不了图（图片在请求体里被换成一行 "Cannot read image"），需要服务端
     * 先用自己的多模态模型把截图描述成文本；claude 这类能直接看图，多一层转述只会丢信息。
     * 默认值跟执行器走（见 imageTextOn），允许单次覆盖。
     */
    imageText: boolean
  }]
}>()

// 指令正文草稿。**派发成功后才清**（见 clearDraft）—— 失败时留着让用户改一改再发。
const draft = ref('')
const autoRun = ref(true)
/**
 * 本次派发是否附加预设提示词。
 *
 * 默认勾上，留一个"这一次不带"的口子：全局提示词若没法单次关掉，偶尔发一条
 * 纯指令就得先去设置里把它删掉、发完再粘回来。
 */
const useDefaultPrompt = ref(true)

// ── 执行器（claude | opencode | codex）─────────────────────────────────
// 选择的 UI（未安装置灰 / 选中打勾 / 值不可用时回落）全部收口在 TaskExecutorPicker，
// 它在两处出现：指令模式的派发栏，与对话模式下"g ai 派出去的活由谁跑"。
// 这里只读当前值，派发 / 对话时随 payload 交给服务端。
// 与工作台执行按钮、看板卡片「执行」共用同一份选择（config.json 的 ui.lastTaskExecutor），
// 任何一处切了另外两处立刻跟手 —— 连"换个端口重开还在"也一起做到了（见 composable 头注释）。
const { active: selectedExecutor, hasAnyExecutor } = useTaskExecutorSelection()

// ── 模型（模型中心可用时）───────────────────────────────────────────────
// 只有接了模型中心才出现（modelHubAvailable）：没有网关时各个 CLI 自己管模型，
// 这里选什么都没人接。值用 m.model（与 config.models 同一口径），显示 m.name || m.model。
// 不选（空串）= 不传 model，服务端回落默认模型 —— 与改造前行为完全一致。
const configStore = useConfigStore()
// 图标按亮暗主题挑目录（与 AgentView 的 chatTheme 同一口径：跟应用当前主题）
const chatTheme = computed<'light' | 'dark'>(() =>
  configStore.resolvedTheme === 'dark' ? 'dark' : 'light'
)
// 选项统一走 utils/modelPickerOptions（与派发设置里的执行器模型下拉共用一份）：
// 带模型家族 logo、供应商名与供应商 logo
const modelOptions = computed(() => buildModelPickerOptions(configStore.models, chatTheme.value))
const showModelPicker = computed(() =>
  configStore.modelHubAvailable === true && modelOptions.value.length > 0
)
const selectedModel = ref('')
const selectedModelOption = computed(() =>
  modelOptions.value.find(o => o.value === selectedModel.value) || null
)
const selectedModelLabel = computed(() => {
  if (!selectedModel.value) return $t('@AGENT:跟随 CLI 自带模型')
  return selectedModelOption.value?.label || selectedModel.value
})
// 模型列表刷新后原先选的那条可能已经不在了 → 回到默认，不把一个不存在的值带进 payload
watch(modelOptions, (opts) => {
  if (selectedModel.value && !opts.some(o => o.value === selectedModel.value)) {
    selectedModel.value = ''
  }
})
function chooseModel(value: string) {
  selectedModel.value = typeof value === 'string' ? value : ''
}

// ── 附件 ────────────────────────────────────────────────────────────────
// 派发这一刻任务还不存在，没有 task/sub 可挂 → 先落服务端的暂存区
// （`~/.zen-gitsync/workbench-images/_dispatch/`），派发成功才搬进 `_task-{id}/`。
const draftAttachments = ref<Attachment[]>([])
/** 草稿阶段附件还在服务端暂存区，缩略图/预览必须走暂存端点，不能走任务侧 */
const DRAFT_RAW_BASE = '/api/workbench/orchestrator/attachments'
const attachTarget = computed<AttachmentTarget>(() => ({
  kind: 'draft',
  // getter 实时读最新草稿列表：并发上传多个附件时，后完成的不会因为拿着发起时的旧数组快照把先完成的那张覆盖掉
  get list() { return draftAttachments.value },
  replace: (next) => { draftAttachments.value = next },
}))
const {
  isUploading,
  uploadProgressOf,
  waitForUploadsDone,
  isImageAttachment,
  humanSize,
  onAttachmentPaste,
  onAttachmentDrop,
  removeAttachment,
  pickAttachmentFile,
} = useWorkbenchAttachments()

const attachBusy = computed(() => isUploading('draft'))
const draftUploadProgress = computed(() => uploadProgressOf('draft'))
const attachDragging = ref(false)

// ── 图片 → 文字 ─────────────────────────────────────────────────────────
// 勾上后服务端会先用 config.json 里的默认模型把图片描述成文字、再拼进 prompt。
// 默认值**跟执行器走**：codearts 读不了图（图片被它替换成一行 "Cannot read image"），
// 所以选它时默认勾；别的执行器能直接看图，默认不勾。
// 用户手动改过就以他的选择为准（imageTextChoice 一旦非 null 就不再跟随执行器）——
// 否则换个执行器就把人刚勾的意图悄悄改掉，比不给这个开关还糟。
const imageTextChoice = ref<boolean | null>(null)
const imageTextAuto = computed(() => selectedExecutor.value === 'codearts')
const imageTextOn = computed(() => imageTextChoice.value ?? imageTextAuto.value)
/** 没有图片附件时这个开关没有意义，不占地方（也避开底部栏的宽度预算） */
const hasImageAttachment = computed(() => draftAttachments.value.some(a => isImageAttachment(a)))
function onImageTextChange(e: Event) {
  imageTextChoice.value = (e.target as HTMLInputElement).checked
}

/**
 * 粘贴统一入口。
 *
 * `@paste` 在三个层级上都挂了（textarea / AttachmentZone / .oc__compose），
 * 而 paste 事件**会冒泡** —— 不在第一次处理后就地截断，粘一张图会一路上浮、
 * 被处理两到三次，变成好几份重复附件（去重逻辑挡不住：上传是异步的，
 * 第二次进来看列表还是空的）。所以处理完立刻 stopPropagation，保证"恰好一次"。
 * 不粘贴文件时也只是截断冒泡，不 interfere 文本粘贴的默认行为。
 */
function onPaste(e: ClipboardEvent) {
  e.stopPropagation()
  onAttachmentPaste(e, attachTarget.value)
}
function onDrop(e: DragEvent) {
  attachDragging.value = false
  onAttachmentDrop(e, attachTarget.value)
}
function onPickAttachment() { pickAttachmentFile(attachTarget.value) }
function onRemoveAttachment(att: Attachment) { removeAttachment(attachTarget.value, att) }

/**
 * 清空草稿附件。**由父组件在派发成功后调用** —— 不在这里跟着 draft 一起清：
 * 派发失败（项目目录不存在等）时暂存文件还在，清掉只会让用户重贴一遍。
 */
function clearAttachments() { draftAttachments.value = [] }

/**
 * 清空指令正文草稿。**由父组件在派发成功后调用**，与 clearAttachments 同一口径。
 *
 * 为什么不在 send() 里顺手清：失败时（超长 / 目录不存在 / 落点判不出）正文必须留着
 * 让用户改一改再发。清空是"成功"的一部分，不是"点了按钮"的一部分。
 */
function clearDraft() { draft.value = '' }

/**
 * 派发成功后清理「本次已发送的那一份」（复审 W5）：
 * 请求在途期间用户在输入框里新打的第二条正文、新添加的附件必须原样留下 ——
 * 不能 `draft.value = ''` / `draftAttachments.value = []` 把整框一锅端。
 * 正文规则：完全一致 → 清空；以已发送文本开头（在末尾续写的）→ 只剥掉已发送前缀；
 * 其它（用户中途改写了已发送部分）→ 保守保留全文，宁多留不少丢。
 */
function settleDispatchSuccess(sentText: string, sentAtts: Attachment[]) {
  const sentIds = new Set((sentAtts || []).map(a => a.id))
  if (sentIds.size > 0) {
    draftAttachments.value = draftAttachments.value.filter(a => !sentIds.has(a.id))
  }
  const sent = (sentText || '').trim()
  if (!sent) return
  if (draft.value.trim() === sent) draft.value = ''
  else if (draft.value.startsWith(sent)) draft.value = draft.value.slice(sent.length).replace(/^\s+/, '')
}

defineExpose({ clearAttachments, clearDraft, settleDispatchSuccess })

// ── 预设提示词：这里只负责"显示会带上什么"与"这次带不带" ──────────────
// 提示词正文一律由服务端在派发时解析后写进任务（resolveDispatchPrompt），
// 前端不自己拼一份 —— 两边各拼一次，迟早会有一边先改了规则。
const projectKey = computed(() => props.selectedProject?.key || '')
const globalPromptText = computed(() => (props.defaultPrompt || '').trim())
const projectPromptText = computed(() => {
  const k = projectKey.value
  return k ? ((props.projectPrompts?.[k]?.prompt) || '').trim() : ''
})
/** 有没有任何一个项目设过提示词（选中「全部项目」时落点未定，只能这么判断） */
const anyProjectPrompt = computed(() =>
  Object.values(props.projectPrompts || {}).some(e => (e?.prompt || '').trim().length > 0)
)
/** 有提示词可附加 —— 决定"附加预设提示词"这个开关值不值得出现 */
const anyPromptConfigured = computed(() => !!globalPromptText.value || anyProjectPrompt.value)

/**
 * 当前会带上的提示词来自哪一级。
 *
 * 「全部项目」时落点还没定（由服务端判断），所以只说**落点项目**而不说某个项目名：
 * 显示的必须是"能保证的事"，而不是替服务端猜一个项目出来。
 */
const promptStateLabel = computed(() => {
  const hasGlobal = !!globalPromptText.value
  const scope = projectKey.value
    ? (projectPromptText.value ? 'project' : 'none')
    : (anyProjectPrompt.value ? 'target' : 'none')
  if (hasGlobal && scope === 'project') return $t('@WORKBENCH:全局 + 本项目')
  if (hasGlobal && scope === 'target') return $t('@WORKBENCH:全局 + 落点项目')
  if (hasGlobal) return $t('@WORKBENCH:全局')
  if (scope === 'project') return $t('@WORKBENCH:本项目')
  if (scope === 'target') return $t('@WORKBENCH:落点项目')
  return $t('@WORKBENCH:未设置')
})

// ── 字数：上限以服务端为准，本地只做提前提醒 ──────────────────────────
//
// 为什么不在这里直接拦：上限归服务端定（派发校验在 dispatchInstruction.js），
// 前端再写一份数字必然漂开，漂开的表现是"界面显示还有余量、点下去服务端 400"。
// 所以这里只用它做**视觉提醒 + 禁用按钮**，真正的闸门始终在服务端。
const draftChars = computed(() => draft.value.trim().length)
// 兜底上限：父组件还没把服务端状态传下来时（首帧）用它，别让计数器显示成 0。
// 与 useOrchestrator 的 DEFAULT_MAX_INSTRUCTION_CHARS 同值 —— 服务端一下发就被覆盖。
const charLimit = computed(() => props.maxInstructionChars || 100000)
// 超过上限：按钮禁用 + 计数器转红。差一点点（≥90%）也转黄，给个"快满了"的信号。
const overLimit = computed(() => draftChars.value > charLimit.value)
const nearLimit = computed(
  () => !overLimit.value && draftChars.value >= charLimit.value * 0.9
)

// 落点由服务端判断，前端不为"能不能派发"前置任何目标检查 ——
// 判断不出目标时服务端会退到默认项目，真没有可用项目才回 400 并给出说明。
//
// 但「一个执行器都没装」是硬前置：派出去也只能 spawn ENOENT，按钮直接禁用，
// 上方那行提示说清原因（与工作台「执行任务」旁的 .wb-no-claude-hint 同一口径）。
const canSend = computed(
  () => hasAnyExecutor.value && draft.value.trim().length > 0
    && !props.dispatching && !attachBusy.value && !overLimit.value
)
async function send() {
  if (!hasAnyExecutor.value || draft.value.trim().length === 0) return
  // 快捷键/回车触发时若附件还在上传：等全部上传完成再发，保证不漏刚加的第二张图（复审 W6）。
  // 按钮本身在上传中也是禁用态（canSend 含 !attachBusy），这里兜住键盘路径。
  if (attachBusy.value) {
    ElMessage.info($t('@WORKBENCH:附件还在上传中，全部完成后自动派发'))
    await waitForUploadsDone('draft')
  }
  if (!canSend.value) return
  emit('dispatch', {
    text: draft.value.trim(),
    autoRun: autoRun.value,
    attachments: draftAttachments.value,
    // 选中具体项目 = 显式指定；「全部项目」留空，让服务端按指令内容判断落点
    projectPath: props.selectedProject ? props.selectedProject.path : '',
    useDefaultPrompt: useDefaultPrompt.value,
    executor: selectedExecutor.value,
    model: selectedModel.value,
    imageText: imageTextOn.value,
  })
  // ⚠️ 这里**不清空** draft。
  //
  // 2026-09-29 修：原来 emit 之后立刻 draft.value = ''，于是服务端 400
  // （超长 / 目录不存在 / 落点判不出）时正文已经被抹掉了 —— 用户粘了一大段，
  // 点一下全没了，还得重新粘一遍，而超长恰恰是最容易失败的那一类。
  //
  // 现在改成"派发成功才清"，与草稿附件同一套口径（clearAttachments 也是由父组件
  // 在拿到结果后调用）。代价是失败时草稿留在框里，这正是想要的：改一改还能再发。
}

/**
 * Enter 直接派发，Shift+Enter 换行。
 *
 * 指令正文基本都是中文，全靠输入法敲 —— IME 组合期间的回车是"选词确认"，
 * 不拦掉的话每选一次词就误发一条指令出去（和「储藏更改」弹窗同一套判断）。
 * Ctrl/Cmd+Enter 是老习惯，一起认，不专门拦。
 */
function onInputKeydown(e: KeyboardEvent) {
  if ((e as any).isComposing || (e as any).keyCode === 229) return
  if (e.key !== 'Enter' || e.shiftKey) return
  e.preventDefault()
  send()
}

// ── 输入框高度：手拖过就记住 ────────────────────────────────────────────
// 这块是"主要用来添加任务"的入口，一条指令常常十几行；默认那几行写起来得
// 一边写一边往上滚。textarea 自带的 resize: vertical 能拖，但高度**只活在
// 当前这个 DOM 节点上** —— 刷新页面就回到 rows 给的行数，第二天又得拖一遍。
// 所以把用户拖出来的高度落进 localStorage（和看板的分隔条布局同一个套路）。
//
// 为什么用 ResizeObserver 而不是监听 mouseup：原生拖拽的 mouseup 落在哪儿由
// 浏览器决定，`@mouseup` 未必收到；而高度变了一定会被观察到。
//
// 写盘的两个条件（满足其一即可），各自挡一类脏数据：
//   · inputDragging  —— mousedown 落在右下角那个 grip 上，说明用户正在拖高度，
//     这时量到的一定是他的选择；包括"拖到上限被 max-height 夹住"的情况 ——
//     那也是一次真实的拖拽，该记住。
//   · 没被 max-height 夹住 —— 兜底：万一浏览器没把 mousedown 派给 textarea，
//     只要高度不是被夹出来的，就还是有效值。
// 反过来，**既没在拖、又被夹住**时绝不写盘：那是窗口变矮时 CSS 强加的高度，
// 记下去就把用户真正想要的高度永久覆盖成小的了（窗口小一次，偏好就没了）。
// 夹住的判据是 offsetHeight == max-height（全局 `* { box-sizing: border-box }`，
// 两者同口径，可直接比）。
//
// ⚠️ key 从 v1 升到 v2（2026-10-20）：上面这条"没在拖也写盘"的兜底，会把
// **CSS 强加的高度**也记进 v1 —— 2026-10-05 那条"空报告态 min-height 168"
// 触发过一次 resize，168 就被写进了 v1 并长期以内联高度压着新默认
// （用户实测：删了 168 规则框还是那么大）。这次把默认从 4 行调回 3 行，
// 不换 key 的话旧值会继续赢，调小了看不见。v1 的存量一律作废。
const INPUT_H_KEY = 'wb.ocInputHeight.v2'
/** 与 CSS 里的 min-height 同值：低于它的量值一律当成"没拖过"（3 行 ≈ 78，留 76 当下限） */
const OC_INPUT_MIN_H = 76

function readInputH(): number | null {
  try {
    const raw = localStorage.getItem(INPUT_H_KEY)
    if (!raw) return null
    const n = Number(raw)
    return Number.isFinite(n) && n >= OC_INPUT_MIN_H ? Math.round(n) : null
  } catch {
    // 隐私模式：不记住高度而已，不影响输入
    return null
  }
}

const inputRef = ref<HTMLTextAreaElement | null>(null)
const inputH = ref<number | null>(readInputH())
/** 没拖过时不写内联高度，让它整个交给 CSS（rows + min/max-height） */
const inputStyle = computed<Record<string, string>>(() => {
  const s: Record<string, string> = {}
  if (inputH.value) s.height = `${inputH.value}px`
  return s
})

let inputRO: ResizeObserver | null = null
let inputDragging = false
let inputROFirst = true

/**
 * 只有落在右下角 grip 上的 mousedown 才算"开始拖高度"。
 * 不判断坐标的话，随便点一下输入框（放下光标）也会把标志位置起来 ——
 * 之后任何一次因窗口变化触发的高度改动都会被当成用户的选择写盘。
 * grip 的实际命中区在浏览器里是十几个像素，这里留 20px 足够宽。
 */
const INPUT_GRIP_PX = 20
function onInputMouseDown(e: MouseEvent) {
  const el = inputRef.value
  if (!el) return
  const r = el.getBoundingClientRect()
  inputDragging = r.right - e.clientX <= INPUT_GRIP_PX && r.bottom - e.clientY <= INPUT_GRIP_PX
}
/** 解绑挂在 window 上：拖到元素外面松手也要能收尾（否则标志位会一直留着） */
function onWindowMouseUp() { inputDragging = false }

function commitInputH(el: HTMLTextAreaElement) {
  const next = Math.round(el.offsetHeight)
  if (next < OC_INPUT_MIN_H || next === inputH.value) return
  inputH.value = next
  try { localStorage.setItem(INPUT_H_KEY, String(next)) } catch { /* quota 不该阻塞输入 */ }
}

onMounted(() => {
  const el = inputRef.value
  if (!el) return
  window.addEventListener('mouseup', onWindowMouseUp)
  if (typeof ResizeObserver === 'undefined') return
  inputRO = new ResizeObserver(() => {
    // 首次回调是 observe() 那一刻的初始观测 —— 量到的就是刚渲染出来的高度
    // （可能来自 localStorage，也可能是 CSS 默认），不是用户这一下改的，跳过。
    if (inputROFirst) { inputROFirst = false; return }
    const maxH = parseFloat(getComputedStyle(el).maxHeight)
    const clamped = Number.isFinite(maxH) && el.offsetHeight >= maxH - 1
    if (!inputDragging && clamped) return
    commitInputH(el)
  })
  inputRO.observe(el)
})
onBeforeUnmount(() => {
  window.removeEventListener('mouseup', onWindowMouseUp)
  inputRO?.disconnect()
  inputRO = null
})

// ── 进度报告 ────────────────────────────────────────────────────────────
// 报告正文是服务端模型写的，这里只渲染；能被前端改写的只有两类东西：
//   1. 事实快照（任务标题 / 项目 / 时长 / 工具调用 / 最后一行输出）；
//   2. 失败原因码（errorCode）→ 一句人话（见 utils/progressReport.ts）。
// 服务端**不给**面向界面的句子，否则英文界面会漏出中文。

/** 当前展示的是哪一份。null = 跟着最新走（新报告落地后自动换上来） */
const selectedReportId = ref<string | null>(null)

/** 在跑的执行体个数。2026-10-16 起只服务于空态那句话（"这批任务还没有进度报告"
 *  vs "当前没有正在执行的任务"）—— 面板上那行「{n} 个执行中」已删，
 * 执行数看板列头与左栏「全部项目」行各有一份。 */
const runningCount = computed(() => (props.running || []).length)

/**
 * 正在跑的 job / 任务两套 id。
 *
 * 两边同源：报告事实（progressReport.buildRunningFacts）与在跑列表
 * （index.js 的 buildRunningAgents）读的是同一份合并后的执行记录，所以 id 能直接比。
 */
const runningIds = computed(() => {
  const list = props.running || []
  return {
    job: new Set(list.map(j => j.jobId).filter(Boolean)),
    task: new Set(list.map(j => j.taskId).filter(Boolean)),
  }
})

/**
 * 这份报告讲的活**现在还在不在跑**。
 *
 * 报告是"生成那一刻"的事实快照：任务跑完之后它描述的一切都已经过期，
 * 而卡片头上那句「{n} 个任务进行中」会变成一句谎话
 * （用户 2026-10-03 反馈："我任务完成的时候还显示之前的进度报告"）。
 *
 * 判据用 jobId：同一个任务重跑一轮会换一个 job，只比 taskId 会把上一轮的报告
 * 认成当前的。老记录没有 jobId，退回比 taskId；两个都没有就当它过期。
 */
function reportIsLive(r: ProgressReport | null | undefined): boolean {
  if (!r) return false
  const ids = runningIds.value
  return (r.tasks || []).some(t =>
    (t.jobId && ids.job.has(t.jobId)) || (!t.jobId && !!t.taskId && ids.task.has(t.taskId))
  )
}

/**
 * 跟着最新走时该挂哪一份：**最新那份还"活着"的**报告。
 *
 * 只按"最新的"取会踩同一个坑：任务 A 跑完、任务 B 刚起，而最新那份讲的是 A，
 * 于是主位立刻又挂回上一轮的报告 —— 换个由头重复用户抱怨的那件事。
 * 从新的那批往回找，找不到就空着（面板会说实话，见 idleHint）。
 */
const liveReport = computed<ProgressReport | null>(() => {
  const list = props.reports || []
  return list.find(reportIsLive) || null
})

/**
 * 定位按钮的目标：这份报告讲的、**还在跑**的第一个任务。
 *
 * 优先还活着的（判据与 reportIsLive 同一套）：过期报告点开的定位没有意义 ——
 * 那张卡早不在「进行中」列里，跳过去只会落空。一个都没在跑时才退回第一条带
 * taskId 的（用户从历史点开一份时至少能跳去它现在的列）。
 * 老记录没有 taskId → null，按钮不画（好过跳去一个不存在的地方）。
 */
const locateTaskId = computed<string | null>(() => {
  const r = currentReport.value
  if (!r) return null
  const tasks = r.tasks || []
  const ids = runningIds.value
  const live = tasks.find(t =>
    (t.jobId && ids.job.has(t.jobId)) || (!t.jobId && !!t.taskId && ids.task.has(t.taskId))
  )
  const hit = live || tasks.find(t => !!t.taskId)
  return hit?.taskId || null
})

/**
 * 正在展示的那份报告。
 *
 * 优先级：用户从历史里点的那份 → 最新那份还活着的。
 * 点过的那份即便被历史淘汰（上限 20 份）找不到了，也只是退回"跟随活着的"，
 * 而不是凭空显示一份过期的（那正是这次要修掉的行为）。
 */
const currentReport = computed<ProgressReport | null>(() => {
  const list = props.reports || []
  if (!list.length) return null
  if (selectedReportId.value) {
    const picked = list.find(r => r.id === selectedReportId.value)
    if (picked) return picked
  }
  return liveReport.value
})

/** 主位上这份已经过期（只有用户主动点开历史时才会出现这种情况） */
const currentReportStale = computed(() => !!currentReport.value && !reportIsLive(currentReport.value))

/**
 * 主位空着时说的那句话 —— 两种"现在没有当前报告"的原因完全不是一回事：
 *   · 一份报告都没有 → 说"暂无"；
 *   · 有历史但最新的那份讲的任务都跑完了 → 说"当前没有正在执行的任务"
 *     （此刻确实还有新任务在跑，只是还没有覆盖到它们的那份 → 第三句）。
 * 一律写"暂无"会让人以为面板坏了，或者白等一份永远不会来的报告。
 */
const idleHint = computed(() => {
  if (!(props.reports || []).length) return $t('@WORKBENCH:暂无进度报告')
  return runningCount.value > 0
    ? $t('@WORKBENCH:这批任务还没有进度报告')
    : $t('@WORKBENCH:当前没有正在执行的任务')
})
/** 上面那句话的悬停说明：交代"上一份去哪了"，免得被当成加载失败 */
const idleHintTitle = computed(() =>
  (props.reports || []).length ? $t('@WORKBENCH:最新那份报告讲的任务已经跑完了，要回看可以从历史报告里点开') : ''
)

function pickReport(r: ProgressReport) { selectedReportId.value = r.id }

/**
 * 报告正文的折叠态（2026-10-16 起**默认展开**，用户：「进度报告默认展开」）。
 *
 * 历史：最初默认露 6 行、超长才出现「展开全文」—— 那条限制是为 300px 窄栏设的，
 * 但用户实际每次都要多点一下才能看全，而模型那种"任务1…任务2…"连着几段的汇报
 * 恰恰是报告的核心内容。现在默认整段摊开，想收的人点「收起」。
 *
 * 截没截断**不猜**：量真实高度（scrollHeight > clientHeight）。宽度是工作台给的
 * --wb-right-w，同一段文字在宽窄两栏下截断点不一样，所以用 ResizeObserver 跟着重算。
 * ⚠️ 展开态下不量（measureText 直接返回）：解开上限后高度本就等于内容高度。
 *
 * ⚠️ 高度上限是**常驻**的（收起时才解开），不是"判定为超长才加"：反过来写就成了
 * "没截断 → 量出没截断 → 不截断"的死循环，按钮永远不出现（本仓库第一次实现就栽在这儿）。
 */
const textEl = ref<HTMLElement | null>(null)
const textExpanded = ref(true)
const textClamped = ref(false)

/**
 * 正文渲染分两条路（见 utils/progressReport.ts 的 reportIsStructured）：
 * 结构化 Markdown 走 MarkdownPreview，纯文本 / 盘上的历史报告仍按 pre-wrap 原样显示。
 * 配色跟**应用亮暗**走（与 AiDiffSummary 同一口径）—— 全局 markdown 主题默认白底，
 * 深色面板里嵌一块白会非常突兀。
 */
const { theme: appTheme } = useThemeObserver()
const reportMarkdownTheme = computed(() => APP_MARKDOWN_THEME[appTheme.value])
const reportIsMarkdown = computed(() => reportIsStructured(currentReport.value?.text))

function measureText() {
  const el = textEl.value
  // 展开时不再量：解开上限后高度本就等于内容高度，一量就会把「收起」这个按钮自己收掉
  if (!el || textExpanded.value) return
  textClamped.value = el.scrollHeight - el.clientHeight > 2
}

function toggleText() {
  textExpanded.value = !textExpanded.value
  // 收回去之后上限重新生效，得重量一次才知道该不该继续显示渐隐
  if (!textExpanded.value) nextTick(measureText)
}

let textRO: ResizeObserver | null = null
// 元素本身带 v-if（没正文时不渲染），所以得在元素换人时重新 observe，
// 不是在 onMounted 里 observe 一次就完事
watch(textEl, (el) => {
  textRO?.disconnect()
  textRO = null
  if (!el) return
  textRO = new ResizeObserver(() => measureText())
  textRO.observe(el)
})
onBeforeUnmount(() => { textRO?.disconnect(); textRO = null })

// 换一份报告也保持展开：默认展开是用户要的形态，不该因为轮询换了份报告就缩回去
watch(() => currentReport.value?.id, () => {
  textExpanded.value = true
  textClamped.value = false
  nextTick(measureText)
})

/**
 * 历史行里那一列文案：能画的就是 `62%`，没有进度的给空串 —— **空串不是"没有这一列"**，
 * 模板里那一格照样占位（min-width），否则没有进度的那几条摘要会整体左移，
 * 一整列时间/百分比扫下来忽左忽右。
 *
 * 归一放在这里而不是模板里：面板读的是盘上的历史报告，老版本服务端写的记录同样会流进来
 * （见 utils/progressReport.ts 的 reportPercent）。
 */
function historyPct(r: ProgressReport): string {
  const v = reportPercent(r.percent)
  return v === null ? '' : v + '%'
}

/**
 * 当前这份报告的整体进度。null = 主 Agent 没给 → 顶部那条进度条整行不渲染。
 * 绝不回落到 0：一条 0% 的实心条是在替模型说它没说过的话。
 *
 * 每个任务各自的百分比不在这里 —— 2026-10-14 起它跟着「任务事实」那一区一起
 * 搬到了看板卡片上（见 utils/progressReport 的 taskPercentIndex）。
 */
const currentPercent = computed(() => reportPercent(currentReport.value?.percent))

/** 历史列表里那一行摘要：有正文就取开头，没有就说清为什么没有 */
function reportBrief(r: ProgressReport): string {
  // 历史行是**单行预览**：结构化报告的 `- ` / `**` 是排版标记，不是内容，
  // 原样印出来会是一行怪符号（正文那侧已经交给 MarkdownPreview 渲染了）。
  // 这里把标记剥掉只留字；纯文本 / 老报告没有这些标记，下面的替换全是空操作。
  const text = String(r.text || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, '')
    .replace(/\*\*([^*\n]+)\*\*/g, '$1')
    .replace(/__([^_\n]+)__/g, '$1')
    .replace(/^\s*#{1,6}\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim()
  if (text) return text.length > 42 ? text.slice(0, 42) + '…' : text
  if (r.errorCode) return $t(reportErrorKey(r.errorCode))
  // 服务端已经不再产生"当时没有任务在跑"的空报告了（runProgressReport 不生成、
  // readReports 过滤掉），这一句是渲染层的兜底：面板不认字段来源，脏数据也得有字，
  // 不能白成一行（与 orchestratorStore.normalizeReport 的口径一致）
  return $t('@WORKBENCH:当时没有任务在执行')
}

/**
 * 没有正文时卡片上那句说明。
 * 实话各不相同，不能都写成"暂无"：模型挂了 / 正文为空 /（老数据）当时没任务在跑。
 */
function reportNotice(r: ProgressReport): string {
  if (r.errorCode) return $t(reportErrorKey(r.errorCode))
  if (!r.tasks.length) return $t('@WORKBENCH:生成这份报告时没有任务在执行')
  return $t('@WORKBENCH:模型没有返回内容')
}

function onIntervalChange(e: Event) {
  const el = e.target as HTMLSelectElement
  const ms = Number(el.value)
  if (!REPORT_INTERVAL_OPTIONS_MS.includes(ms)) return
  emit('set-report-interval', ms)
}

const gitSummary = computed(() => {
  const p = props.selectedProject
  if (!p) return []
  const out: { label: string; value: string; tone: string }[] = []
  if (p.exists === false) {
    out.push({ label: $t('@WORKBENCH:工作区'), value: $t('@WORKBENCH:目录不存在'), tone: 'danger' })
    return out
  }
  const g = p.git
  if (!g || g.isGitRepo === null) {
    out.push({ label: $t('@WORKBENCH:Git 状态'), value: $t('@WORKBENCH:未知'), tone: '' })
    return out
  }
  if (!g.isGitRepo) {
    out.push({ label: $t('@WORKBENCH:Git 状态'), value: $t('@WORKBENCH:不是 Git 仓库'), tone: '' })
    return out
  }
  out.push({
    label: $t('@WORKBENCH:分支'),
    value: g.detached ? $t('@WORKBENCH:游离 HEAD') : (g.branch || $t('@WORKBENCH:未知')),
    tone: '',
  })
  out.push({
    label: $t('@WORKBENCH:工作区'),
    value: g.changed > 0 ? $t('@WORKBENCH:未提交 {n} 项', { n: g.changed }) : $t('@WORKBENCH:干净'),
    tone: g.changed > 0 ? 'warn' : '',
  })
  if (g.hasUpstream && (g.ahead > 0 || g.behind > 0)) {
    out.push({
      label: $t('@WORKBENCH:与上游'),
      value: $t('@WORKBENCH:领先 {ahead} / 落后 {behind}', { ahead: g.ahead, behind: g.behind }),
      tone: g.behind > 0 ? 'warn' : '',
    })
  }
  return out
})

// ── 下面那两个区块（历史报告 / 项目概览）默认收起 ────────────────────────────
/**
 * 这块面板的主角是**进度报告**，而列高是有限的：报告卡拿到的永远是"剩下的那点"。
 * 小屏笔记本（1366×768）实测列高只有 ~620px，而它下面这三块是固定高度 ——
 * 历史报告 132 + 项目概览 114 + 派发栏 213 —— 留给报告卡的只剩二三十像素，
 * 报告得缩在自己的小窗口里滚，看起来就是"报告的正文被截了一半"
 * （2026-10-02 用户反馈："项目概览和历史报告可以收起，不然小屏上基本看不到进度报告"）。
 *
 * 所以两个区块默认折成一行。折起来不是"藏起来"：标题行本身带着最该一眼看到的信息
 * （历史的份数 / 概览的分支 + 工作区），要全量内容再点开。
 * 选择记在 localStorage —— 控制台是常驻栏，每次刷新都跳回默认值会很烦
 * （与 INPUT_H_KEY 同一套做法，隐私模式下不记偏好但不影响用）。
 */
const SECT_KEY = {
  history: 'wb.ocHistoryOpen.v1',
  git: 'wb.ocGitOpen.v1',
} as const

function readSectOpen(key: string): boolean {
  try { return localStorage.getItem(key) === '1' } catch { return false }
}

const historyOpen = ref(readSectOpen(SECT_KEY.history))
const gitOpen = ref(readSectOpen(SECT_KEY.git))

function toggleSect(which: 'history' | 'git') {
  const target = which === 'history' ? historyOpen : gitOpen
  target.value = !target.value
  try { localStorage.setItem(SECT_KEY[which], target.value ? '1' : '0') } catch { /* 同上 */ }
}

/**
 * 空态里那枚「回看历史报告」（2026-10-14 评审轮加上来的）。
 *
 * 空态的悬停一直写着"要回看可以从历史报告里点开"，但历史区默认折着、
 * 还在面板更下方 —— 那句话实际上是一条"你自己去找"的指令。
 * 这里直接把历史区展开：已经展开着就什么都不做（按钮的职责是"别让回看
 * 变成找按钮"，不是再当一次折叠开关）。
 */
function reviewHistory() {
  if (!historyOpen.value) toggleSect('history')
}

/**
 * 概览收起时标题行上剩下的那点内容：头两项（分支 / 工作区）。
 * 这两项是"这个仓库现在什么状态"的全部答案，其余（与上游 / 今日完成 / 最后活跃）
 * 都得点开看。非 Git 仓库、目录不存在、没选中项目时 gitSummary 会短于两项，
 * 有几项显示几项 —— 不要为了凑数去编一句"未知"。
 */
const gitBrief = computed(() => gitSummary.value.slice(0, 2).map(r => r.value).join(' · '))
</script>

<template>
  <aside
    class="oc"
    :class="{
      'is-collapsed': collapsed,
      'is-report-empty': !collapsed && !currentReport,
    }"
  >
    <!-- 折叠后的收纳条：只剩一枚展开按钮 + 竖排标题，宽度收到 32px。
         折叠不是"把宽度压成 0"—— 那样就再没有能点回来的地方了。 -->
    <button
      v-if="collapsed"
      type="button"
      class="oc__rail"
      :title="$t('@WORKBENCH:展开主 Agent 控制台')"
      :aria-label="$t('@WORKBENCH:展开主 Agent 控制台')"
      :aria-expanded="false"
      @click="emit('toggle-collapse')"
    >
      <el-icon class="oc__rail-icon"><Fold /></el-icon>
      <span class="oc__rail-text">{{ $t('@WORKBENCH:主 Agent 控制台') }}</span>
    </button>

    <!-- 折叠时这几块整体隐藏而不是销毁（v-show 而不是 v-if）：
         草稿指令和已贴的附件都还留着，展开回来能接着发 -->
    <header v-show="!collapsed" class="oc__head">
      <h3 class="oc__title">{{ $t('@WORKBENCH:主 Agent 控制台') }}</h3>
      <button
        type="button"
        class="oc__collapse"
        :title="$t('@WORKBENCH:收起主 Agent 控制台')"
        :aria-label="$t('@WORKBENCH:收起主 Agent 控制台')"
        :aria-expanded="true"
        @click="emit('toggle-collapse')"
      >
        <el-icon><Expand /></el-icon>
      </button>
    </header>

    <!-- 进度报告：主 Agent 隔一会儿读一遍正在跑的 job，写一段"现在到哪一步了"。
         报告由服务端生成（自动那份由服务端定时器产生），这里只渲染 + 两个入口：
         改间隔、立即报告。 -->
    <div
      v-show="!collapsed"
      class="oc__report"
      :class="{ 'is-empty': !currentReport }"
    >
      <div class="oc__report-head">
        <p class="oc__panel-title">{{ $t('@WORKBENCH:进度报告') }}</p>
        <!-- 间隔设置。做成下拉而不是输入框：这个值直接决定每多久烧一次模型额度，
             自由填一个 5（分钟写成了秒）会让额度很快见底，而用户不会立刻意识到 -->
        <select
          class="oc__interval"
          :value="String(reportIntervalMs ?? 0)"
          :title="$t('@WORKBENCH:自动报告的间隔（关掉后仍可随时点「立即报告」）')"
          :aria-label="$t('@WORKBENCH:自动报告间隔')"
          @change="onIntervalChange"
        >
          <option v-for="ms in REPORT_INTERVAL_OPTIONS_MS" :key="ms" :value="String(ms)">
            {{ $t(reportIntervalLabelKey(ms), reportIntervalLabelParams(ms)) }}
          </option>
        </select>
        <button
          type="button"
          class="oc__report-run"
          :disabled="generatingReport"
          :title="$t('@WORKBENCH:让主 Agent 现在汇报一次正在执行的任务进度')"
          @click="emit('generate-report')"
        >
          <el-icon class="oc__report-run-icon" :class="{ 'is-spin': generatingReport }"><Refresh /></el-icon>
          <span>{{ generatingReport ? $t('@WORKBENCH:生成中…') : $t('@WORKBENCH:立即报告') }}</span>
        </button>
      </div>

      <ul class="oc__report-list">
        <li v-if="currentReport" class="rp">
          <div class="rp__head">
            <span class="rp__trigger" :class="{ 'is-auto': currentReport.trigger === 'auto' }">
              {{ currentReport.trigger === 'auto' ? $t('@WORKBENCH:自动') : $t('@WORKBENCH:手动') }}
            </span>
            <!-- 用户从历史里点开一份已经过期的报告时标一下：下面那句「N 个任务进行中」
                 是生成那一刻的事实，现在早就跑完了，不标会看着像还在跑 -->
            <span
              v-if="currentReportStale"
              class="rp__stale"
              :title="$t('@WORKBENCH:这份报告讲的任务已经跑完了，内容只反映生成那一刻的情况')"
            >{{ $t('@WORKBENCH:已结束') }}</span>
            <span class="rp__count">
              {{ $t('@WORKBENCH:{n} 个任务进行中', { n: currentReport.tasks.length }) }}
            </span>
            <span class="rp__time">{{ clockFromIso(currentReport.at) }}</span>
            <!-- 定位：这份报告讲的任务就在看板上，但右栏看不见它在哪一列。
                 一键滚过去 + 标记，不用去三列里找（2026-10-14 评审：左右两栏
                 说同一批事，用"跳过去"消重，而不是把任务卡搬回来） -->
            <button
              v-if="locateTaskId"
              type="button"
              class="rp__locate"
              :title="$t('@WORKBENCH:在面板中定位这份报告讲的任务')"
              :aria-label="$t('@WORKBENCH:在面板中定位这份报告讲的任务')"
              @click="emit('locate-task', locateTaskId)"
            >
              <el-icon><LocationInformation /></el-icon>
            </button>
          </div>

          <!-- 进度条：主 Agent 自己给的百分比（不是我们拿时长算的 —— 跑多久跟还剩多少活
               没有固定关系）。它没给就不画这一行，见 currentPercent。
               形状与左栏项目列表的进度条同一套（4px / pill / --gradient-progress），
               两处的"进度"看起来得是一个东西 -->
          <div
            v-if="currentPercent !== null"
            class="rp__progress"
            :title="$t(REPORT_PERCENT_HINT_KEY)"
          >
            <span
              class="rp__bar"
              role="progressbar"
              :aria-valuenow="currentPercent"
              aria-valuemin="0"
              aria-valuemax="100"
              :aria-label="$t(REPORT_PERCENT_LABEL_KEY)"
            >
              <i class="rp__bar-fill" :style="{ width: currentPercent + '%' }" />
            </span>
            <!-- 「AI 估计」四个字不能省：这个数字是模型看着思考与工具调用估的，
                 光甩一个 62% 会被当成实测值 -->
            <span class="rp__percent">
              <span class="rp__percent-tag">{{ $t(REPORT_PERCENT_LABEL_KEY) }}</span>{{ currentPercent }}%
            </span>
          </div>

          <!-- 正文：主 Agent 写的**判断**。默认只露 6 行 —— 右栏只有 ~300px 宽，
               模型那种"任务1…任务2…任务3…"连着几段的汇报不截一下会独占整张卡。
               折起来时底下压一层渐隐（不是硬切），配一个「展开全文」，
               不用拖滚动条去找结尾。 -->
          <div v-if="currentReport.text" class="rp__body">
            <!-- 结构化报告（每任务一条 `- **任务名**：…`）走 Markdown 渲染；
                 纯文本 / 盘上的历史报告仍按 pre-wrap 原样显示（见 reportIsStructured）。
                 两条路共用 .rp__text 的高度上限 / 渐隐 / 展开口径，ref 也共用 textEl，
                 所以 measureText / ResizeObserver 不用各写一套。 -->
            <div
              v-if="reportIsMarkdown"
              ref="textEl"
              class="rp__text rp__text--md"
              :class="{ 'is-clamped': textClamped && !textExpanded, 'is-expanded': textExpanded }"
            >
              <MarkdownPreview
                :content="currentReport.text"
                :allow-html="false"
                :theme="reportMarkdownTheme"
              />
            </div>
            <p
              v-else
              ref="textEl"
              class="rp__text"
              :class="{ 'is-clamped': textClamped && !textExpanded, 'is-expanded': textExpanded }"
            >{{ currentReport.text }}</p>
            <button
              v-if="textClamped || textExpanded"
              type="button"
              class="rp__more"
              @click="toggleText"
            >
              {{ textExpanded ? $t('@WORKBENCH:收起') : $t('@WORKBENCH:展开全文') }}
            </button>
          </div>
          <!-- 没有正文时给的是**实话**：没任务 / 没配模型 / 模型没返回内容，
               三种情况的处理办法完全不同，一律写"暂无"会让人白等 -->
          <p v-else class="rp__notice" :title="currentReport.errorDetail">{{ reportNotice(currentReport) }}</p>

          <!--
            这里原来还有一区「任务事实」（每个在跑的任务一张卡：标题 + 自己的进度条 +
            工具 / 思考 / 回复三行证据）。2026-10-14 整块下掉 —— 那些字段中间看板
            「进行中」的卡片本来就逐字有（服务端同一份 jobActivity 实现），两处并排
            显示的是同一件事说两遍（用户截图反馈："左右都有，有点重叠"）。
            唯一卡片上没有的是**每个任务自己的百分比**，它跟着这次搬迁挪到了卡片上
            （WorkbenchKanban 的 .kb-card__live-progress）。所以这一栏现在只留
            主 Agent 的**判断**（正文 + 整体进度），依据去卡片上看。
          -->
        </li>
        <li v-else class="oc-empty" :title="idleHintTitle">
          <span class="oc-empty__text">{{ idleHint }}</span>
          <!-- 2026-10-14 评审轮：空态别做死胡同。悬停一直写着"要回看可以从历史报告里
               点开"，但历史区默认折着、还在面板更下方 —— 有历史就直接给一键展开 -->
          <button
            v-if="(reports || []).length > 1"
            type="button"
            class="oc-empty__action"
            @click="reviewHistory"
          >
            {{ $t('@WORKBENCH:回看历史报告') }}
          </button>
        </li>
      </ul>

      <!-- 历史：一行一份，点一条就把它换到上面看。只在有两份以上时出现 ——
           只有一份时这个列表纯粹是噪音。
           默认折起来：它是"回看"，不该跟正在看的那份抢高度（见 script 里 SECT_KEY 的注释） -->
      <div
        v-if="(reports || []).length > 1"
        class="oc__history"
        :class="{ 'is-collapsed': !historyOpen }"
      >
        <button
          type="button"
          class="oc__sect"
          :aria-expanded="historyOpen"
          :title="historyOpen ? $t('@WORKBENCH:收起') : $t('@WORKBENCH:展开')"
          @click="toggleSect('history')"
        >
          <el-icon class="oc__sect-caret"><component :is="historyOpen ? ArrowDown : ArrowRight" /></el-icon>
          <span class="oc__sect-title">{{ $t('@WORKBENCH:历史报告') }}</span>
          <!-- 折起来时这一行就是全部内容：份数是它唯一值得一眼看到的信息 -->
          <span class="oc__sect-meta">
            <span class="oc__sect-brief">{{ $t('@WORKBENCH:共 {n} 份', { n: (reports || []).length }) }}</span>
          </span>
        </button>
        <ul v-show="historyOpen" class="oc__history-list">
          <li v-for="r in reports" :key="r.id">
            <button
              type="button"
              class="oc__history-item"
              :class="{ 'is-active': r.id === currentReport?.id }"
              @click="pickReport(r)"
            >
              <span class="oc__history-time">{{ clockFromIso(r.at) }}</span>
              <!-- 历史里也带上进度：一眼看出"这条是 20 分钟前那会儿 40%，现在 70%"。
                   没有进度的那几条这一格是空的但**占着位**（见 historyPct） -->
              <span class="oc__history-pct">{{ historyPct(r) }}</span>
              <span class="oc__history-sum">{{ reportBrief(r) }}</span>
            </button>
          </li>
        </ul>
      </div>
    </div>

    <div
      v-show="!collapsed"
      class="oc__git"
      :class="{ 'is-collapsed': !gitOpen }"
    >
      <button
        type="button"
        class="oc__sect"
        :aria-expanded="gitOpen"
        :title="gitOpen ? $t('@WORKBENCH:收起') : $t('@WORKBENCH:展开')"
        @click="toggleSect('git')"
      >
        <el-icon class="oc__sect-caret"><component :is="gitOpen ? ArrowDown : ArrowRight" /></el-icon>
        <span class="oc__sect-title">{{ $t('@WORKBENCH:项目概览') }}</span>
        <span class="oc__sect-meta">
          <!-- 无选中项目即「全部项目」：显式标出来，否则底下只剩「今日完成」一行，看着像数据没加载出来 -->
          <span class="oc__git-name">{{ selectedProject ? selectedProject.name : $t('@WORKBENCH:全部项目') }}</span>
          <!-- 折起来时再补上"这个仓库现在什么状态"：分支 + 工作区。
               不补的话，收起等于把这块唯一要扫的信息也一起收了 -->
          <span v-if="!gitOpen && gitBrief" class="oc__sect-brief">{{ gitBrief }}</span>
        </span>
      </button>
      <dl v-show="gitOpen" class="oc__git-list">
        <template v-for="row in gitSummary" :key="row.label">
          <dt class="oc__git-label">{{ row.label }}</dt>
          <dd class="oc__git-value" :class="{ 'is-warn': row.tone === 'warn', 'is-danger': row.tone === 'danger' }">
            {{ row.value }}
          </dd>
        </template>
        <dt class="oc__git-label">{{ $t('@WORKBENCH:今日完成') }}</dt>
        <dd class="oc__git-value">{{ todayDone }}</dd>
        <dt class="oc__git-label">{{ $t('@WORKBENCH:最后活跃') }}</dt>
        <dd class="oc__git-value">
          {{ selectedProject ? relativeTimeFromIso(selectedProject.stats.lastActiveAt) || '—' : '—' }}
        </dd>
      </dl>
    </div>

    <div
      v-show="!collapsed"
      class="oc__compose"
      @paste="onPaste"
      @drop.prevent="onDrop"
      @dragover.prevent="attachDragging = true"
      @dragleave="attachDragging = false"
    >
      <!-- 粘贴事件必须同时挂在 textarea 上：在输入框里按 Ctrl+V 时事件只到 textarea，
           不会冒泡经过下面的附件区 -->
      <textarea
        ref="inputRef"
        class="oc__input"
        :class="{ 'is-over': overLimit }"
        v-model="draft"
        :style="inputStyle"
        rows="3"
        :placeholder="$t('@WORKBENCH:给主 Agent 下一条指令，例如：把登录模块的错误处理重构一遍')"
        @keydown="onInputKeydown"
        @paste="onPaste"
        @mousedown="onInputMouseDown"
      />
      <AttachmentZone
        v-if="draftAttachments.length > 0 || attachBusy"
        :attachments="draftAttachments"
        :is-image="isImageAttachment"
        :human-size="humanSize"
        :is-uploading="attachBusy"
        :upload-progress="draftUploadProgress"
        :is-paste-hover="attachDragging"
        :on-pick="onPickAttachment"
        :on-remove="onRemoveAttachment"
        :raw-base="DRAFT_RAW_BASE"
        @paste="onPaste"
        @drop="onDrop"
        @dragover.prevent="attachDragging = true"
        @dragenter.prevent="attachDragging = true"
        @dragleave="attachDragging = false"
      />
      <!--
        字数：单独占输入框下方一行，不挤底部那一排按钮。
        空草稿时不渲染（"0 / 100000" 是噪音），接近上限转黄、超了转红 ——
        目的是让"粘太长发不出去"在**点之前**看得见，而不是点完等服务端 400 才知道
        （而超长恰恰是最容易失败的那一类，必须能改一改再发）。
      -->
      <p v-if="draftChars > 0" class="oc__count" :class="{ 'is-warn': nearLimit, 'is-over': overLimit }">
        <span v-if="overLimit">{{ $t('@WORKBENCH:超出上限 {max} 字，请精简后再派发（超出的部分不会被发出）', { max: charLimit }) }}</span>
        <span v-else>{{ draftChars }} / {{ charLimit }}</span>
      </p>
      <!-- 所有执行器都没装：按钮灰着的同时必须说清为什么，否则用户只会以为是网络 / 权限问题 -->
      <p v-if="!hasAnyExecutor" class="oc__no-executor" role="status">
        <el-icon class="oc__no-executor-icon"><Warning /></el-icon>
        <span>{{ $t('@WORKBENCH:未检测到本地可用的 CLI 执行器，无法派发任务') }}</span>
      </p>
      <div class="oc__compose-foot">
        <div class="oc__tools">
          <button
            type="button"
            class="oc__attach"
            :disabled="attachBusy"
            :title="$t('@WORKBENCH:添加附件（也可直接粘贴或拖入文件）')"
            :aria-label="$t('@WORKBENCH:添加附件')"
            @click="onPickAttachment"
          >
            <!-- paperclip.svg（Tabler icons，MIT） -->
            <el-icon>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M15 7l-6.5 6.5a1.5 1.5 0 0 0 3 3l6.5-6.5a3 3 0 0 0-6-6l-6.5 6.5a4.5 4.5 0 0 0 9 9l6.5-6.5" />
              </svg>
            </el-icon>
          </button>
          <!-- 预设提示词设置入口：图标按钮保持轻量，hover 才出淡底；
               有没有设过看右侧"附加预设提示词"那个勾选（它是真实生效状态，这个只是入口） -->
          <button
            type="button"
            class="oc__attach"
            :class="{ 'is-on': anyPromptConfigured }"
            :title="$t('@WORKBENCH:设置派发时自动附加的预设提示词（全局 / 各项目）')"
            :aria-label="$t('@WORKBENCH:预设提示词设置')"
            @click="emit('open-prompt-settings')"
          >
            <!-- settings.svg（Tabler icons，MIT） -->
            <el-icon>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37c1 .608 2.296.07 2.572-1.065" />
                <path d="M9 12a3 3 0 1 0 6 0a3 3 0 0 0-6 0" />
              </svg>
            </el-icon>
          </button>
        </div>
        <div class="oc__options">
          <label class="oc__autorn" :title="$t('@WORKBENCH:取消勾选则只建任务草稿，不自动执行')">
            <input type="checkbox" v-model="autoRun" />
            <span>{{ $t('@WORKBENCH:立即执行') }}</span>
          </label>
          <!-- 一条都没设过时不出现：一个永远勾着、点了也没区别的开关只会占地方 -->
          <label
            v-if="anyPromptConfigured"
            class="oc__autorn"
            :title="$t('@WORKBENCH:取消勾选则本次派发的任务不带预设提示词（设置本身不受影响）')"
          >
            <input type="checkbox" v-model="useDefaultPrompt" />
            <!-- 2026-10-14 评审轮改名：旧文案「预设提示词（全局）」没说清这个勾选
                 干什么（用户原话：语义不清）。它勾的是"这次派发带上预设提示词" -->
            <span>{{ $t('@WORKBENCH:附带预设提示词（{state}）', { state: promptStateLabel }) }}</span>
          </label>
          <!-- 图片 → 文字：只有挂了图片才出现（没图时这个勾选没有意义）。
               放在「立即执行 / 预设提示词」之后、「任务执行器」之前 ——
               顺序别动：verify-workbench-dispatch-attach 用 `.oc__autorn input` 的
               第一个当「立即执行」，插到它前面会让那条探针勾错框。
               默认勾选态跟执行器走，见 imageTextOn 注释 -->
          <label
            v-if="hasImageAttachment"
            class="oc__autorn"
            :title="$t('@WORKBENCH:先用 AI 把图片描述成文字再派发（codearts 读不了图时必开）')"
          >
            <input type="checkbox" :checked="imageTextOn" @change="onImageTextChange" />
            <span>{{ $t('@WORKBENCH:图片转文字') }}</span>
          </label>
        </div>
        <div class="oc__dispatch">
          <!-- 执行器标签：picker 本体只显示品牌名（「Claude Code」），
               不标明身份会被当成模型选择（2026-10-14 评审） -->
          <span class="oc__foot-label">{{ $t('@WORKBENCH:任务执行器') }}</span>
          <!-- 执行器：与工作台执行按钮、看板「执行」共用同一份选择。
               下拉本体收口在 TaskExecutorPicker（对话模式底下那个也是它），
               它自己读 composable 的共享状态，这里不用再传 v-model -->
          <TaskExecutorPicker
            :title="$t('@WORKBENCH:本次派发使用的执行器（与执行按钮的临时切换共用）')"
          />
          <!-- 模型：只有模型中心网关可用时才出现（没有网关各 CLI 自己管模型）。
               样式与旁边的执行器 pill 同一套刻度；第一项「跟随 CLI 自带模型」= 空值 = 不注入模型中心网关 -->
          <template v-if="showModelPicker">
            <span class="oc__foot-label">{{ $t('@WORKBENCH:模型') }}</span>
            <el-dropdown trigger="click" class="oc__model" @command="chooseModel">
              <button
                type="button"
                class="oc__model-btn"
                :title="$t('@WORKBENCH:本次派发使用的模型（不选则跟随 CLI 自带模型）')"
                :aria-label="$t('@WORKBENCH:模型')"
              >
                <ModelPickerOption
                  v-if="selectedModelOption"
                  :label="selectedModelOption.label"
                  :logo="selectedModelOption.logo"
                  :family-logo="selectedModelOption.familyLogo"
                  selected
                  label-class="oc__model-name"
                />
                <span v-else class="oc__model-name">{{ selectedModelLabel }}</span>
                <el-icon class="oc__model-caret"><ArrowDown /></el-icon>
              </button>
              <template #dropdown>
                <el-dropdown-menu>
                  <el-dropdown-item command="">
                    <span class="oc__model-item">
                      <span class="oc__model-item-name">{{ $t('@AGENT:跟随 CLI 自带模型') }}</span>
                      <el-icon v-if="!selectedModel" class="oc__model-check"><Check /></el-icon>
                    </span>
                  </el-dropdown-item>
                  <el-dropdown-item v-for="opt in modelOptions" :key="opt.value" :command="opt.value">
                    <span class="oc__model-item">
                      <ModelPickerOption
                        :label="opt.label"
                        :logo="opt.logo"
                        :family-logo="opt.familyLogo"
                        :provider="opt.provider"
                        label-class="oc__model-item-name"
                      />
                      <el-icon v-if="selectedModel === opt.value" class="oc__model-check"><Check /></el-icon>
                    </span>
                  </el-dropdown-item>
                </el-dropdown-menu>
              </template>
            </el-dropdown>
          </template>
          <button type="button" class="oc__send" :disabled="!canSend" @click="send">
            <el-icon class="oc__send-icon"><Promotion /></el-icon>
            <span>{{ dispatching ? $t('@WORKBENCH:派发中…') : $t('@WORKBENCH:派发') }}</span>
          </button>
        </div>
      </div>
      <p class="oc__hint">
        <template v-if="selectedProject">
          {{ $t('@WORKBENCH:指令会在「{name}」下新建一个任务；Enter 派发，Shift+Enter 换行', { name: selectedProject.name }) }}
        </template>
        <template v-else>
          {{ $t('@WORKBENCH:指令落到哪个项目由主 Agent 判断；Enter 派发，Shift+Enter 换行') }}
        </template>
      </p>
    </div>
  </aside>
</template>

<style scoped>
.oc {
  display: flex;
  flex-direction: column;
  /* 宽度由工作台给（--wb-right-w）：窄屏要收窄、手机宽度要铺满，
     写死 300px 的话父级只能靠 :deep 进来压，规则散在两处。
     默认值 300px 是给它单独用（不在工作台里）时的兜底。 */
  width: var(--wb-right-w, 300px);
  flex-shrink: 0;
  min-height: 0;
  border-left: 1px solid var(--border-color-light);
  background: var(--bg-panel);
  /* 折叠/展开的收放动画。拖动分隔条时由工作台在 .board__cols 上挂 is-resizing
     把过渡关掉 —— 否则宽度会慢半拍地追鼠标，拖起来像拽橡皮筋。
     （.board__cols 是祖先元素的选择器，scoped 只给末段的 .oc 加作用域属性，
       所以这条能正常命中，不需要 :deep()） */
  transition: width var(--transition-base) var(--ease-custom);
}
.board__cols.is-resizing .oc { transition: none; }

/* 折叠态：只剩收纳条。宽度 = 收纳条宽度，别用 0 ——
   压成 0 就再没有能点回来的地方了。 */
.oc.is-collapsed { width: 32px; }

/* 收纳条：展开按钮 + 呼吸灯 + 竖排标题，整条都能点 */
.oc__rail {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
  flex: 1 1 auto;
  min-height: 0;
  width: 100%;
  padding: 10px 0;
  border: none;
  background: transparent;
  color: var(--text-meta);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom), background var(--transition-fast) var(--ease-custom);
}
.oc__rail:hover {
  color: var(--color-primary);
  background: color-mix(in srgb, var(--color-primary) 8%, transparent);
}
.oc__rail:focus-visible { outline: var(--focus-outline); outline-offset: -2px; }
.oc__rail-icon { font-size: var(--font-size-base); flex-shrink: 0; }
/* writing-mode 竖排：标题横着放不进 32px */
.oc__rail-text {
  writing-mode: vertical-rl;
  letter-spacing: 1px;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  user-select: none;
}
.oc__head {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}
/* 2026-10-05：面板标题原来和它下面的每一条注脚一样是 12px/500/次要色 ——
   整栏扫下来没有一处比别处更重，读起来是一堆平级的灰字。标题是这一栏唯一
   的"我是谁"，给它 13px/600/正文色，把层级从最上面立起来（正文刻度天花板
   仍是 14px，见 docs/ui-audit 的 P2-17，这里不越界）。
   2026-12-25 字号阶梯：右栏标题 13 → 14，高于看板卡片标题（14）与面板标题（13）。 */
.oc__title {
  margin: 0;
  font-size: var(--font-size-base);
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--text-primary);
  flex: 1;
  min-width: 0;
}
/* 折叠按钮：22px 无底色图标按钮 */
.oc__collapse {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  background: transparent;
  color: var(--text-meta);
  border-radius: var(--radius-base);
  font-size: var(--font-size-mid);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：22px 折叠按钮 → 命中区扩到 --hit-target-min（28px），视觉不变 */
.oc__collapse::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.oc__collapse:hover { color: var(--color-primary); background: var(--bg-subtle); }
.oc__collapse:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

/* 状态读数条（「{n} 个执行中」那一行）2026-10-16 整条删除 ——
   执行数在看板「进行中」列头与左栏「全部项目」行各有一份，用户要求右栏不再重复。
   （它原来的样式与两段演化史留此存证：底色从 --gradient-accent-soft 退回 --bg-subtle；
   「调度状态 / 调度中」两枚 2026-10-14 随调度开关删除；最后一项也没活过 10-16。） */

/* 对话模式：整块对话面吃满"活动流 + 项目概览 + 派发栏"让出来的那块高度 */
/* 进度报告：整块吃掉"项目概览 + 派发栏"让出来的高度，内部两段各自滚 ——
   上面是正在看的那一份（可长可短），下面是历史（固定一截，够点就行） */
.oc__report {
  display: flex;
  flex-direction: column;
  flex: 1 1 auto;
  min-height: 0;
  padding: 8px 0 0;
}

/* ── 空闲态：空态居中 ──
   实测（2026-10-05 截图量测 1718×1300）：没有进度报告时这一块是 458×700 的全白，
   占整屏约 14%，而空态那行字**顶对齐贴在列表第一行** —— 读起来像加载失败，
   不像"现在没有在跑的活"。所以空态在剩下的空间里居中，并换成与看板列同一套的
   虚线框（见 .oc-empty）。
   （同轮原本还把输入框下限抬到 6 行（76 → 168）去"填"那块白；2026-10-20
   用户反馈「没有附件的情况下，显得有点大，有没有附件，保持大小一致吧」→ 删除。
   留证的教训：拿输入框填空态，空态一过就变成一个赶不走的巨框，而且
   ResizeObserver 会把这一下 resize 写进 localStorage（INPUT_H_KEY 的注释）——
   只删 CSS 不换 key，用户浏览器里的旧高度照样压着新默认。
   ⚠️ 另一个极端也别走：试过让报告区收缩、把 700px 全给输入框
   （flex:1 + max-height:none），实测输入框会长到 **798px** —— 比那块空白
   更像"没做完"。高度留在报告区，那里面现在是一块说得清话的空态。） */
.oc__report.is-empty .oc__report-list {
  display: flex;
  align-items: center;
  justify-content: center;
}
/* 区块标题：与面板标题同一族的次级档（12px/600）。它下面是整块报告，
   原来跟着注脚一起挤在 11px，报告和它右边的两个控件谁先被读到全靠位置。 */
.oc__panel-title {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 12px 6px;
  /* 2026-12-25 字号阶梯：面板标题 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-secondary);
  flex-shrink: 0;
}
/* 标题在报告头部里要让位给右边两个控件：占满剩余宽度把「间隔 + 立即报告」顶到行尾 */
.oc__report-head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 12px 6px;
  flex-shrink: 0;
}
.oc__report-head .oc__panel-title { margin: 0; flex: 1; min-width: 0; }

/* 间隔下拉与「立即报告」共用一套小号表单控件：静息有轻描边和圆角，
   hover / focus 再加强，避免头部两个控件像裸文字一样缺少可点反馈。 */
.oc__interval {
  position: relative;
  flex-shrink: 0;
  height: 24px;
  max-width: 116px;
  padding: 0 6px;
  font-size: var(--font-size-sm);
  font-family: inherit;
  color: var(--text-secondary);
  background: var(--input-bg);
  border: 1px solid var(--input-border);
  border-radius: var(--radius-md);
  cursor: pointer;
  outline: none;
  transition: color var(--transition-fast) var(--ease-custom),
              border-color var(--transition-fast) var(--ease-custom),
              box-shadow var(--transition-fast) var(--ease-custom);
}
.oc__interval:hover { color: var(--text-primary); border-color: var(--input-border-hover); }
.oc__interval:focus-visible { border-color: var(--input-border-focus); box-shadow: var(--focus-ring-soft); }

.oc__report-run {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--input-border);
  border-radius: var(--radius-md);
  background: var(--input-bg);
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-family: inherit;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              border-color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom),
              box-shadow var(--transition-fast) var(--ease-custom);
}
.oc__report-run:hover:not(:disabled) {
  color: var(--color-primary);
  border-color: color-mix(in srgb, var(--color-primary) 36%, var(--input-border));
  background: var(--tint-primary-08);
}
.oc__report-run:disabled { opacity: var(--disabled-opacity); cursor: default; }
.oc__report-run:focus-visible { border-color: var(--input-border-focus); box-shadow: var(--focus-ring-soft); }
/* 2026-12-31 a11y：两个 24px 高的表单控件（下拉 / 立即报告）命中区纵向扩到 28px */
.oc__interval::after,
.oc__report-run::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.oc__report-run-icon { font-size: var(--font-size-xs); }
/* 生成中：转起来。它可能等上十几秒（一次模型往返），没动静会让人以为按钮没生效 */
.oc__report-run-icon.is-spin { animation: oc-spin 1s linear infinite; }
@keyframes oc-spin {
  to { transform: rotate(360deg); }
}

.oc__report-list {
  list-style: none;
  margin: 0;
  /* 左右 12px：与栏内其他区的 padding（头部 / 状态条 / 概览 / 派发栏）同一条线，
     原来是 10px —— 报告卡的左右边和它上面「进度报告」那行标题差 2px，
     窄栏里一眼能看出没对齐。 */
  padding: 0 12px 12px;
  overflow-y: auto;
  flex: 1 1 auto;
  min-height: 0;
}

/* ── 报告正文块 ───────────────────────────────────────── */
/* 2026-10-25 用户又点了一次："我不喜欢这种单边框加圆角的设计"（圈的是整个
   右栏「进度报告」区，卡面正是四边 1px 描边 + radius-lg + shadow-sm 的老写法）。
   照 2026-10-17 看板卡的口径改**平铺**：描边 / 常驻圆角 / 静息阴影一件不留 ——
   留任何一件它还是一张"浮在栏底上的卡片"。边界改由块自己的 --surface-elevated
   承担（和看板卡同一套语言：底白、直角、靠分隔活着）。
   信息没丢：原先顶部 2px 的 active 色带是"这一份在跑"的身份，
   而这一块本来就只有「正在看的那一份」（模板 v-if="currentReport"），
   身份由头部那枚「自动 / 手动」+「N 个任务进行中」说清，不需要再染一道边。
   内边距跟着收（10/11 → 8/10）：描边和圆角去掉后，原来按"独立卡片"配的留白
   会显成一大块空白。 */
.rp {
  padding: 8px 10px 10px;
  background: var(--surface-elevated);
}
.rp__head {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-bottom: 6px;
  font-size: var(--font-size-xs);
}
.rp__trigger { color: var(--color-primary); font-weight: 500; }
/* 自动那份是"系统自己说的"，手动那份才是"你刚才要的" —— 颜色分得开，
   回看历史时一眼能认出哪几份是自己点出来的 */
.rp__trigger.is-auto { color: var(--text-meta); font-weight: 400; }
/* 「已结束」：只有用户主动点开一份过期报告时才出现，所以用中性色而不是告警色——
   那不是异常，是历史。位置紧跟触发方式，让"自动/手动 + 已结束"连成一枚状态读数 */
.rp__stale {
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--bg-active);
  color: var(--text-meta);
}
/* 任务数给一枚淡底小标：它是这张卡"覆盖了几个任务"的一眼答案，
   不做底色的话会和右边的时间戳混成同一行的普通文字 */
.rp__count {
  padding: 0 5px;
  border-radius: var(--radius-pill);
  background: var(--tint-primary-08);
  color: var(--color-primary);
  font-variant-numeric: tabular-nums;
}
.rp__time {
  margin-left: auto;
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
/* 定位按钮（2026-10-14）：18px 无底图标按钮，跟报告头一行的小字号配套。
   位置在时间戳右边 —— 那头是"这份报告是什么"，这枚是"带我去看它讲的活" */
.rp__locate {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-xs);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：20px 图标按钮 → 命中区扩到 28px */
.rp__locate::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.rp__locate:hover { color: var(--color-primary); background: var(--bg-subtle); }
.rp__locate:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
/* 进度条：4px 圆角胶囊（几何原与左栏项目列表那条一致 —— 左栏那条 2026-10-13
   已随"数字有用，彩条占地方"移除，这里的两条是全应用仅剩的进度条）。
   轨道用 --bg-active（深浅两套都有定义）—— 卡片本身
   已经是 --bg-subtle，轨道再用更浅的色就看不见了 */
.rp__progress {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 0 0 6px;
}
.rp__bar {
  flex: 1;
  min-width: 0;
  height: 4px;
  border-radius: var(--radius-pill);
  background: var(--bg-active);
  overflow: hidden;
}
/* 2026-10-04：原本是 --gradient-progress（蓝渐变）。这条进度表示
   「正在跑的活儿到哪一步」，跟看板「进行中」是同一件事，于是走同一个角色。
   同日第四轮：从 ink 换成 bar（ink 是文字的暗档，4px 实心块吃它整屏发沉）。 */
.rp__bar-fill {
  display: block;
  height: 100%;
  border-radius: var(--radius-pill);
  background: var(--role-active-bar);
  transition: width var(--transition-base) var(--ease-custom);
}
.rp__percent {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
/* 「AI 估计」四个字压暗一档：要读的是数字，但那四个字不能被省掉 */
.rp__percent-tag {
  margin-right: 4px;
  color: var(--text-meta);
}

/* 引文竖线挂在**外层**而不是 .rp__text 上：折叠用的是 mask 渐隐（见下面那条），
   mask 会把元素连同它自己的 border-left 一起淡掉，竖线底端会跟着缺一块 */
.rp__body {
  /* 2026-10-04：原本是 border-left: 2px solid var(--tint-primary-30)。
     这根竖线只承担缩进（上面那段注释记的是"竖线要挂外层、否则会被
     mask 渐隐吃掉"），去掉之后不存在这个问题了，缩进交给 padding。 */
  padding-left: 10px;
}
.rp__text {
  margin: 0;
  /* 2026-10-05：12px → 13px。这一栏里除了它全是 11px 的注脚，正文再压到 12px
     就跟注脚只差一档，一段模型写的判断读起来和"工具 35 次"是同一种东西。
     行高保持 1.6（下面 max-height 的 6 行口径按 em 走，跟着字号一起长）。 */
  font-size: var(--font-size-mid);
  line-height: 1.6;
  color: var(--text-primary);
  word-break: break-word;
  white-space: pre-wrap;
  /* 高度上限**常驻**（点开时才解开），不是"判定为超长才加"：反过来写就成了
     "没截断 → 量出没截断 → 不截断"的死循环，「展开全文」那个按钮永远不出现
     （本仓库第一次实现就栽在这儿，见 script 里 measureText 的注释） */
  max-height: calc(6 * 1.6em);
  overflow: hidden;
}
.rp__text.is-expanded { max-height: none; }
/* 结构化报告：MarkdownPreview 把正文渲染成 HTML，容器不能再 pre-wrap（否则 HTML
   源码里的换行/缩进会变成可见空白）。配色与排版交给实例级主题（跟应用亮暗走，
   见 reportMarkdownTheme），这里只把预览自带的内边距与底色抹平 —— 它嵌在报告卡里，
   不该自带一块文档式的白底/留白（与 AiDiffSummary 同一处理）。字号压到与纯文本正文
   同一档（--font-size-mid），行高 1.6 与上面 6 行上限的 em 口径保持一致。 */
.rp__text--md { white-space: normal; }
.rp__text--md :deep(.md-preview) {
  padding: 0;
  background: transparent;
  font-size: var(--font-size-mid);
  line-height: 1.6;
  color: var(--text-primary);
}
/* 列表是报告正文的主体：收掉主题给 ul 的默认外边距、缩进收一档，每条之间留一点呼吸
   （任务多时不至于糊成一团）。加粗的任务名跟正文同色，只靠字重区分，不另引入装饰色。 */
.rp__text--md :deep(.md-preview ul) {
  margin: 0;
  padding-left: 1.2em;
}
.rp__text--md :deep(.md-preview li) { margin: 0 0 6px; }
.rp__text--md :deep(.md-preview li:last-child) { margin-bottom: 0; }
.rp__text--md :deep(.md-preview p) { margin: 0 0 6px; }
.rp__text--md :deep(.md-preview p:last-child) { margin-bottom: 0; }
.rp__text--md :deep(.md-preview strong) {
  color: var(--text-primary);
  font-weight: 600;
}
/* 渐隐用 mask 而不是"渐变到卡片底色"的伪元素：卡片底色是半透明的 --bg-subtle
   压在栏底 --bg-panel 上，合成出来的实际颜色浅色/深色两套主题各不相同，
   按变量渐变过去会露一道异色的边。mask 是把字自己淡到透明，与底色无关。 */
.rp__text.is-clamped {
  -webkit-mask-image: linear-gradient(#000 calc(100% - 1.8em), transparent);
  mask-image: linear-gradient(#000 calc(100% - 1.8em), transparent);
}
/* 「展开全文」原来是一串裸的蓝字，紧跟在被渐隐的正文最后一行下面 ——
   看起来像正文里的一句话，而不是一个动作。给一枚 primary 淡底胶囊：
   它落在正文与下面的事实区之间，位置本来就是要被看见的。 */
.rp__more {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 2px;
  margin: 6px 0 0;
  padding: 2px 9px;
  border: none;
  border-radius: var(--radius-pill);
  background: var(--tint-primary-08);
  color: var(--color-primary);
  font-size: var(--font-size-xs);
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
.rp__more:hover {
  color: var(--color-primary-dark);
  background: color-mix(in srgb, var(--color-primary) 14%, transparent);
}
/* 2026-12-31 a11y：19px 高胶囊 → 命中区纵向扩到 28px */
.rp__more::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.rp__more:focus-visible { outline: var(--focus-outline); outline-offset: 2px; }
.rp__notice {
  margin: 0;
  font-size: var(--font-size-xs);
  line-height: 1.55;
  color: var(--text-meta);
}
/*
  2026-10-14：这里原来还有一区「任务事实」（.rp__facts / .rpt*）—— 每个在跑的任务
  一张卡：标题、项目、时长、工具次数、静默、自己的进度条，外加工具 / 思考 / 回复三行证据。
  整块下掉了，因为它与中间看板「进行中」卡片是**同一批字段**（服务端同一份
  jobActivity 实现），两处并排显示就是同一件事说两遍（用户截图反馈："左右都有，有点重叠"）。
  卡片那边反而更全（多 PID、执行器图标、静默的告警色），唯一它没有的「每个任务自己的
  百分比」跟着这次搬迁挪到了卡片上（WorkbenchKanban 的 .kb-card__live-progress）。
  所以这一栏现在只留主 Agent 的**判断**：正文 + 整体进度。
*/
/* ── 可收起的区块标题行（历史报告 / 项目概览共用）──────────
   标题自己就是开关：窄栏里再塞一枚"收起"按钮就是再挤一处，
   而这两块的内容（回看用的历史、Git 状态）都不是每眼都要读的。
   折起来后这一行仍然带关键信息（各自的 .oc__sect-brief），
   所以收起是"压缩"而不是"藏起来"。 */
.oc__sect {
  position: relative;
  display: flex;
  align-items: center;
  gap: 5px;
  width: 100%;
  margin: 0 0 4px;
  padding: 4px 6px;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-sm);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
/* 2026-12-31 a11y：整行标题是开关，实测 25px 高 → 命中区纵向扩到 28px（宽度已满行） */
.oc__sect::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.oc__sect:hover { color: var(--text-secondary); background: var(--bg-subtle); }
.oc__sect:focus-visible { outline: var(--focus-outline); outline-offset: -2px; }
/* 箭头跟着开合转（ArrowRight ⇄ ArrowDown），与左栏任务分组同一套 */
.oc__sect-caret { flex-shrink: 0; font-size: var(--font-size-sm); }
/* 标题比它右边那截 meta 亮一档：这一行是"章节名 + 当前值"，两者同色的话
   "历史报告 共 20 份"会读成一句话而不是"标题 + 读数" */
.oc__sect-title { flex-shrink: 0; font-weight: 500; color: var(--text-secondary); }
/* 行尾那一段。**整行只有这一个 flex 项吃 margin-left: auto** ——
   两个 auto 会把剩余空间对半分，项目名就飘到行中间去了 */
.oc__sect-meta {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  min-width: 0;
}
/* 名称这类可长的内容让它自己省略号，短的那截（份数 / 分支状态）不参与压缩 */
.oc__sect-meta .oc__git-name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oc__sect-brief {
  flex-shrink: 0;
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}

/* ── 历史报告 ─────────────────────────────────────────── */
.oc__history {
  flex-shrink: 0;
  max-height: 132px;
  overflow-y: auto;
  padding: 6px 12px 8px;
  border-top: 1px solid var(--border-color);
}
.oc__history-list { list-style: none; margin: 0; padding: 0; }
.oc__history-item {
  display: flex;
  align-items: center;
  gap: 6px;
  width: 100%;
  padding: 3px 6px;
  border: none;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-sm);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: background var(--transition-fast) var(--ease-custom),
              color var(--transition-fast) var(--ease-custom);
}
.oc__history-item:hover { background: var(--bg-subtle); color: var(--text-secondary); }
.oc__history-item.is-active {
  background: color-mix(in srgb, var(--color-primary) 10%, transparent);
  color: var(--text-primary);
}
.oc__history-item:focus-visible { outline: var(--focus-outline); outline-offset: -2px; }
.oc__history-time { flex-shrink: 0; font-variant-numeric: tabular-nums; }
/* 进度列给个固定最小宽度：整列数字对得齐才扫得动。**没有进度的那几条这一格是空的、
   但照样占位**（见 historyPct）—— 否则摘要会忽左忽右，一列扫下来很费眼 */
.oc__history-pct {
  flex-shrink: 0;
  min-width: 30px;
  text-align: right;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}
.oc__history-sum { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }

/* 空态（2026-10-30 Hallmark 清理）：三处"这里没有东西"统一成**裸文字 + 留白**。
   虚线框留给真正的动作（看板待处理列的「新建任务」、拖放区）—— 空态是状态不是入口，
   套上虚线框会让整块看着可点。`.oc-empty` 的文案与 title 被
   verify-wb-progress-report.cjs 逐字断言，所以这里只动外观、一个字都没改。 */
.oc-empty {
  max-width: 260px;
  margin: 0 auto;
  padding: 22px 10px;
  text-align: center;
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-meta);
  list-style: none;
}
/* 空态里的「回看历史报告」（2026-10-14）：小号文字按钮，
   不另做底色 —— 空态本身已经没有壳，再套一枚胶囊会多一层容器 */
.oc-empty__action {
  display: block;
  margin: 8px auto 0;
  padding: 2px 8px;
  border: none;
  background: transparent;
  color: var(--color-primary);
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom);
}
.oc-empty__action:hover { color: var(--color-primary-dark); text-decoration: underline; }
.oc-empty__action:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }

.oc__git {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--border-color);
  flex-shrink: 0;
}
.oc__git-name {
  color: var(--text-secondary);
  font-weight: 500;
}
.oc__git-list {
  display: grid;
  grid-template-columns: auto 1fr;
  gap: 4px 10px;
  margin: 0;
  font-size: var(--font-size-sm);
}
.oc__git-label { color: var(--text-meta); }
.oc__git-value {
  margin: 0;
  text-align: right;
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.oc__git-value.is-warn { color: var(--color-warning-dark); }
.oc__git-value.is-danger { color: var(--color-danger-light); }

/* 折起来时只剩一行标题：把上下留白和列表的滚动框一起收掉，
   否则"收起"名义上收了、高度还是赖着不走（这正是这次要修的东西） */
.oc__git.is-collapsed,
.oc__history.is-collapsed { padding-top: 4px; padding-bottom: 4px; }
.oc__history.is-collapsed { max-height: none; overflow: visible; }
.oc__git.is-collapsed .oc__sect,
.oc__history.is-collapsed .oc__sect { margin-bottom: 0; }

.oc__compose {
  padding: 8px 12px 10px;
  border-top: 1px solid var(--border-color);
  flex-shrink: 0;
}
.oc__input {
  width: 100%;
  /* 右下手拖调高。上限用 min(px, vh) 而不是写死 px：
     这块栏高度是满屏的，固定 380 在小窗口上会把上面的活动流压成一条，
     甚至把输入区自己顶出容器。45vh 保证"上下都能看见"，380px 是宽屏下的实际手拖上限。
     （拖动后的高度由组件记进 localStorage，见 script 里的 INPUT_H_KEY） */
  resize: vertical;
  /* 3 行起步：空报告、有附件、有报告都保持同一基准高度。 */
  min-height: 76px;
  max-height: min(380px, 45vh);
  /* 与全局表单共用同一套圆角、底色和描边；这是右栏唯一的手写输入区，
     不应该再沿用终端命令行的方角语言。 */
  padding: 10px 11px;
  /* 2026-12-25 字号阶梯：与全局输入框同档（14），原 13 是输入区里的孤例 */
  font-size: var(--font-size-base);
  line-height: 1.5;
  font-family: inherit;
  color: var(--text-primary);
  background: var(--input-bg);
  border: 1px solid var(--input-border);
  border-radius: var(--input-radius);
  box-shadow: var(--shadow-sm);
  outline: none;
  transition: border-color var(--transition-fast) var(--ease-custom),
              box-shadow var(--transition-fast) var(--ease-custom);
}
.oc__input:hover:not(:focus) { border-color: var(--input-border-hover); }
.oc__input:focus {
  border-color: var(--input-border-focus);
  box-shadow: var(--input-shadow-focus);
}
.oc__input::placeholder { color: var(--text-meta); }
/* 超上限：边框转红，和下面那行字一起说"这条现在发不出去"。
   聚焦时保留更明显的红色焦点环，不能被普通主色焦点盖掉。 */
.oc__input.is-over {
  border-color: var(--color-danger);
  box-shadow: 0 0 0 1px color-mix(in srgb, var(--color-danger) 55%, transparent);
}
.oc__input.is-over:focus {
  box-shadow: 0 0 0 3px color-mix(in srgb, var(--color-danger) 18%, transparent);
}
/* 字数行：右对齐贴在输入框下沿，tabular-nums 让数字跳动时不左右晃 */
.oc__count {
  margin: 5px 2px 0;
  text-align: right;
  font-size: var(--font-size-xs);
  font-variant-numeric: tabular-nums;
  color: var(--text-meta);
}
.oc__count.is-warn { color: var(--color-warning-dark); }
.oc__count.is-over { color: var(--color-danger-dark); }
/* 「一个执行器都没装」提示条：与 WorkbenchView 的 .wb-no-claude-hint 同一套警示配色，
   但这里是在窄栏里单占一行，所以用 flex + 圆角块而不是 inline-flex 胶囊 */
.oc__no-executor {
  display: flex;
  align-items: center;
  gap: 6px;
  margin: 6px 0 0;
  padding: 6px 9px;
  border: 1px solid color-mix(in srgb, var(--color-warning, var(--color-warning-light)) 32%, transparent);
  background: color-mix(in srgb, var(--color-warning, var(--color-warning-light)) 8%, transparent);
  color: color-mix(in srgb, var(--color-warning, var(--color-warning-light)) 75%, var(--text-primary));
  border-radius: var(--radius-md);
  font-size: var(--font-size-sm);
  line-height: 1.4;
}
.oc__no-executor-icon { font-size: var(--font-size-sm); flex: none; }
.oc__compose-foot {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 10px;
}
/* 第一行：左侧附件 / 设置，右侧执行器 + 派发。
   派发按钮单独给 mascot 让位，不再把整行右侧 56px 都废掉。 */
.oc__tools {
  display: flex;
  align-items: center;
  gap: 2px;
  order: 1;
}
.oc__dispatch {
  display: flex;
  align-items: center;
  gap: 6px;
  margin-left: auto;
  padding-right: 48px;
  order: 2;
}
/* 第二行：每次派发的开关。整行独占，窄栏下自然换行，不挤第一行的主操作。 */
.oc__options {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 4px 10px;
  flex-basis: 100%;
  order: 3;
}
/* 派发栏里的字段小标签（2026-10-14：「任务执行器」）。
   执行器 picker 本体只显示品牌名，旁边不标明身份会被当成模型选择 */
.oc__foot-label {
  flex-shrink: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
}
/* 图标按钮：28px 点击面 + 圆角 hover 底，和旁边的复选框、执行器同一档。 */
.oc__attach {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 28px;
  height: 28px;
  flex-shrink: 0;
  padding: 0;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-meta);
  font-size: var(--font-size-base);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom);
}
.oc__attach:hover:not(:disabled) { color: var(--color-primary); background: var(--bg-subtle); }
/* 已设过预设提示词：入口点亮，一次远程状态在图标上就能看出来 */
.oc__attach.is-on { color: var(--color-primary); background: var(--tint-primary-08); }
.oc__attach:disabled { opacity: var(--disabled-opacity); cursor: default; }
.oc__attach:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.oc__autorn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-height: 24px;
  padding: 2px 6px;
  border-radius: var(--radius-md);
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  cursor: pointer;
  user-select: none;
  transition: background var(--transition-fast) var(--ease-custom),
              color var(--transition-fast) var(--ease-custom);
}
.oc__autorn:hover { background: var(--bg-subtle); color: var(--text-primary); }
/* 自定义复选框：去掉浏览器默认外观，用项目主色和清晰的勾形表达选中态。 */
.oc__autorn input {
  appearance: none;
  -webkit-appearance: none;
  display: inline-grid;
  place-content: center;
  width: 15px;
  height: 15px;
  margin: 0;
  border: 1px solid var(--input-border);
  border-radius: 4px;
  background: var(--input-bg);
  cursor: pointer;
  transition: border-color var(--transition-fast) var(--ease-custom),
              background var(--transition-fast) var(--ease-custom),
              box-shadow var(--transition-fast) var(--ease-custom);
}
.oc__autorn input::before {
  content: '';
  width: 7px;
  height: 4px;
  margin-top: -2px;
  border-left: 1.5px solid #fff;
  border-bottom: 1.5px solid #fff;
  transform: rotate(-45deg) scale(0);
  transition: transform var(--transition-fast) var(--ease-custom);
}
.oc__autorn input:hover { border-color: var(--input-border-hover); }
.oc__autorn input:checked {
  border-color: var(--color-primary);
  background: var(--color-primary);
}
.oc__autorn input:checked::before { transform: rotate(-45deg) scale(1); }
.oc__autorn input:focus-visible {
  outline: none;
  border-color: var(--input-border-focus);
  box-shadow: var(--focus-ring);
}
/* 执行器下拉保留共享组件的交互，只在控制台里把触发按钮对齐到本栏控件刻度。 */
.oc__dispatch :deep(.tep__btn) {
  height: 26px;
  padding: 0 9px;
  border-color: var(--input-border);
  border-radius: var(--radius-md);
  background: var(--input-bg);
  box-shadow: var(--shadow-sm);
}
.oc__dispatch :deep(.tep__btn:hover),
.oc__dispatch :deep(.tep__btn:focus-visible) {
  color: var(--color-primary);
  border-color: var(--input-border-hover);
}
.oc__dispatch :deep(.tep__btn:focus-visible) { box-shadow: var(--focus-ring-soft); }
/* 模型下拉：与旁边执行器 pill 同一套刻度（26px 高 / 同边框同底色），不另起卡片容器 */
.oc__model { vertical-align: middle; }
.oc__model-btn {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  max-width: 120px;
  padding: 0 9px;
  border: 1px solid var(--input-border);
  border-radius: var(--radius-md);
  background: var(--input-bg);
  box-shadow: var(--shadow-sm);
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
  font-family: inherit;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
              border-color var(--transition-fast) var(--ease-custom);
}
.oc__model-btn:hover,
.oc__model-btn:focus-visible {
  color: var(--color-primary);
  border-color: var(--input-border-hover);
}
.oc__model-btn:focus-visible { outline: none; box-shadow: var(--focus-ring-soft); }
/* 2026-12-31 a11y：26px 高下拉 → 命中区纵向扩到 28px */
.oc__model-btn::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.oc__model-name {
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
}
.oc__model-caret { font-size: var(--font-size-xs); opacity: 0.7; flex-shrink: 0; }
.oc__model-item {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  min-width: 132px;
}
.oc__model-item-name { flex: 1; }
.oc__model-check { color: var(--color-primary); font-size: var(--font-size-sm); }
/* 派发是这一栏的主动作：28px 高，和附件 / 执行器控件同一视觉档，
   但用主色渐变与阴影把「提交」和「配置」区分开。 */
.oc__send {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 4px;
  flex-shrink: 0;
  min-width: 64px;
  height: 28px;
  padding: 0 12px;
  border: none;
  border-radius: var(--radius-md);
  background: var(--gradient-accent);
  box-shadow: var(--btn-shadow);
  color: #fff;
  font-size: var(--font-size-sm);
  font-weight: 500;
  font-family: inherit;
  cursor: pointer;
  transition: box-shadow var(--transition-fast) var(--ease-custom),
              opacity var(--transition-fast) var(--ease-custom),
              transform var(--transition-fast) var(--ease-custom);
}
.oc__send:hover:not(:disabled) {
  background: var(--gradient-accent-hover);
  box-shadow: var(--btn-shadow-hover);
  transform: translateY(-1px);
}
.oc__send:active:not(:disabled) { transform: translateY(0); }
.oc__send:disabled { opacity: var(--disabled-opacity); cursor: default; }
.oc__send:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
.oc__send-icon { font-size: var(--font-size-sm); }
.oc__hint {
  margin: 6px 0 0;
  font-size: var(--font-size-sm);
  line-height: 1.5;
  color: var(--text-meta);
}

/* ── 窄屏 ──────────────────────────────────────────── */
/* 右栏收到 280px 时把「执行器 + 派发」拆成两行：第一行附件与派发，
   第二行执行器身份，第三行每次派发的开关。窄栏下不硬挤，也不会让派发按钮换行后
   孤零零地贴在右边。 */
@media (max-width: 1180px) and (min-width: 861px) {
  .oc__dispatch { display: contents; }
  .oc__send { order: 2; margin-left: auto; margin-right: 48px; }
  .oc__foot-label,
  .oc__model,
  .oc__dispatch :deep(.tep) { order: 3; }
  .oc__options { order: 4; }
}

/* 手机宽度下工作台改成上下排列（见 WorkbenchBoard 的 .board__cols），
   这条栏从"右侧一条"变成"占满宽度的一整块"：
   · 左边框换成上边框（分隔线要跟着方向走）
   · --wb-right-w 此时是 100%，所以宽度铺满，不用在这儿改
   · 给一个最小高度，否则内部那条 flex 高度链（feed 滚动 / 输入区钉底）没有参照，
     输入区会被压扁到只剩一行 */
@media (max-width: 860px) {
  .oc {
    border-left: none;
    border-top: 1px solid var(--border-color);
    min-height: 72vh;
    /* 排到看板**前面**（竖排时看板是 `order: 0`）。
       为什么：竖排以后看板三列是摞起来的，本项目实测 390px 宽下一整块 ≈1.25 万 px
       （120 张卡），控制台排在它后面 = 想看报告得先划过整个看板，"基本看不到"就是
       这么来的。手机上一次下滑够用：先读报告、要翻看板再往下。 */
    order: -1;
  }
  /* 竖排时右栏是一整块铺满，没有"收边"这个方向可收 —— 折叠按钮收起来，
     免得点了没反应（看板那边也把 collapsed 强制成 false，两边一致） */
  .oc__collapse { display: none; }

  /* 报告在小屏是主角，不再当"一截可以滚的小窗口"：
     · 正文解除 6 行上限。宽屏那道限制是为了不让汇报把下面的事实区顶出 300px 的栏，
       小屏没有这个顾虑（页面本来就靠滚），截了反而要再点一次「展开全文」。
       判定是量出来的（measureText 比 scrollHeight/clientHeight），
       这里解开上限后 JS 自然量成"没截断"，那个按钮也就不会出现 —— 不用另外藏它。
     · 列表盒不再自己滚：解开上限后卡片本来就撑得开，留着 auto 只会在
       "页面滚一层、报告里再滚一层"时让人滑错层。 */
  .rp__text { max-height: none; }
  .oc__report-list { overflow: visible; }
}
</style>
