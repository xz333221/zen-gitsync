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
import { useAgentIdentity } from '@/composables/useAgentIdentity'
import CommonDialog from "@components/CommonDialog.vue";
import { FilePickerModal as FilePicker } from 'local-file-picker/client';
import { ElMessage, ElMessageBox, ElPopover } from "element-plus";
import { Folder, Clock, Warning } from "@element-plus/icons-vue";
import { ref, computed, onMounted, onBeforeUnmount } from "vue";
import { useConfigStore } from "@/stores/configStore";
import { useGitStore } from "@/stores/gitStore";
import { useLocaleStore } from "@/stores/localeStore";
import { useToolsStore, type ToolId } from "@/stores/toolsStore";
import { storeToRefs } from "pinia";
import { useIconFallback } from "@/composables/useIconFallback";
import IconButton from "@components/IconButton.vue";
import RecentDirectoriesList from "@components/RecentDirectoriesList.vue";
import DirListRefreshButton from "@components/DirListRefreshButton.vue";
import SvgIcon from "@components/SvgIcon/index.vue";
import ToolInstallDialog from "@components/ToolInstallDialog.vue";
import claudeCodeIcon from "@/assets/icons/svg/claudecode-color.svg";
import { getFolderNameFromPath } from "@/utils/path";
import { useMcpInstallStore } from "@/stores/mcpInstallStore";
// 打开方式(文件管理器 / 终端 / 各编辑器与 AI 工具 / 新标签页跑 g ui)统一走这个 composable：
// 编排台的项目列表用的是同一份端点映射和工具展示名，避免同一个工具在顶栏叫一个名、
// 在项目列表里叫另一个名。这里只负责把结果翻译成 toast，交互(安装引导、版本 tooltip)仍在本组件。
import {
  DARK_TILE_ICON_IDS,
  OPEN_WITH_TOOLS,
  TOOL_DISPLAY_NAMES,
  desktopAppHint,
  desktopAppLabel,
  ensureToolsChecked,
  launchGuiInNewTab,
  openDesktopApp,
  openPathInFileManager,
  openPathInTerminal,
  openPathInAi,
  openPathWithTool,
  type OpenDirectoryResult,
  type OpenWithToolId,
} from "@/composables/useDirectoryOpenActions";

const props = withDefaults(defineProps<{
  variant?: 'default' | 'header'
}>(), {
  variant: 'default'
})

// 使用 store
const configStore = useConfigStore();
const gitStore = useGitStore();
const toolsStore = useToolsStore();
const { currentLocale } = storeToRefs(useLocaleStore());

// 从 store 中获取当前目录
const currentDirectory = computed(() => configStore.currentDirectory);

// 当前项目的图标（服务端 /api/current_directory 一起给的，与左栏项目行、常用目录卡片
// 是同一枚图）。加载失败按**地址**记一笔（useIconFallback），当场退回文件夹字形 ——
// 与另外两处消费点同一套兜底，不会留破图，也不会每次重渲染都再发一次注定失败的请求。
const currentIconUrl = computed(() => configStore.currentIconUrl);
const { isIconBroken, markIconFailed } = useIconFallback();

// 获取当前文件夹名称（用于显示）
const currentFolderName = computed(() => getFolderNameFromPath(currentDirectory.value));

// 当前是否为深色主题
const isDark = computed(() => {
  const t = configStore.theme
  if (t === 'dark') return true
  if (t === 'light') return false
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false
})

// 右键复制目录路径
async function onCopyDirectory() {
  if (!currentDirectory.value) return;
  try {
    await navigator.clipboard.writeText(currentDirectory.value);
    ElMessage.success($t('@67CE7:已复制目录路径'));
  } catch {
    ElMessage.error($t('@67CE7:复制失败'));
  }
}

/**
 * 复制**文件夹名称**(只有最后一级目录名,不是完整路径)。
 *
 * 目录名右键走的就是这里:写标题、建同名目录、做文件名时最常用的一份;
 * 想拿完整路径(粘进终端 cd)用旁边的「复制路径」按钮 —— 同一个 key、
 * 同一句成功提示与编排台项目列表的「打开方式」菜单保持一致。
 */
async function onCopyFolderName() {
  const name = currentFolderName.value;
  if (!name) return;
  try {
    await navigator.clipboard.writeText(name);
    ElMessage.success($t('@67CE7:已复制文件夹名称'));
  } catch {
    ElMessage.error($t('@67CE7:复制失败'));
  }
}

// 对话框与状态
const isDirectoryDialogVisible = ref(false);
const newDirectoryPath = ref("");
const isChangingDirectory = ref(false);
// 弹窗里的"常用目录"由 RecentDirectoriesList 统一渲染(与最近项目同一套卡片 + 同一份数据),
// 这里只持有实例引用:每次打开弹窗 reload() 一次,避免展示上一次打开时的缓存。
const recentDirsListRef = ref<InstanceType<typeof RecentDirectoriesList> | null>(null);
// 常用目录总数:列表内部滚动,label 上标出总数,避免"看到几个就以为只有几个"
const recentDirsCount = ref(0);

/**
 * 弹窗「常用目录」标题行右端那个「刷新全部」按钮要用的状态。
 *
 * 与首屏「最近项目」面板上那一个是**同一个组件**(DirListRefreshButton)、同一份刷新逻辑
 * —— 那边按钮长在列表组件自带的标题行里,这边标题行是 el-form-item 的 label(在列表组件
 * 外面,插槽落不过去),所以列表组件把这几个值 expose 出来,由这里取用。
 * 组件实例经过 proxyRefs,expose 出去的 computed/ref 读出来就是值且响应式,
 * 于是这里可以直接在模板上绑,不需要再抄一份「刷新中 {done}/{total}」的拼装逻辑。
 *
 * 列表还没挂上时为 null,按钮就不渲染(弹窗 destroy-on-close,列表是打开时才挂的)。
 */
const recentDirsRefresh = computed(() => {
  const list = recentDirsListRef.value;
  if (!list) return null;
  return {
    label: list.refreshLabel,
    title: list.refreshTitle,
    refreshing: list.refreshing,
    disabled: list.refreshDisabled,
    run: list.refreshAll,
  };
});
const isBrowserDialogVisible = ref(false);
const installDialogVisible = ref(false);
const selectedInstallTool = ref<ToolId | null>(null);
const isOpeningAi = ref(false);

// g ai 入口按钮的图标：设过头像就换成头像，没设才是产品自带的蓝色图标
const { avatar: agentAvatar, hasCustomAvatar } = useAgentIdentity();

async function onOpenInAi() {
  if (isOpeningAi.value || warnIfEmptyDirectory()) return
  isOpeningAi.value = true
  try {
    toastOpenResult(
      await openPathInAi(currentDirectory.value),
      '@67CE7:已在新终端中启动 g ai',
      '@67CE7:打开失败: ',
    )
  } finally {
    isOpeningAi.value = false
  }
}

function openToolInstall(tool: ToolId) {
  selectedInstallTool.value = tool
  installDialogVisible.value = true
}

/**
 * 「打开目录」类操作的统一反馈。
 * 成功文案优先用服务端返回的（可能附 permission-mode 之类的细节），没有才用调用方给的兜底；
 * 失败一律「<动作>失败: 原因」—— 原因可能来自服务端，也可能是网络层异常（此时是 fetch 的
 * 报错信息），对用户来说是同一件事：没打开成。
 * params 给兜底文案里的 {app} 之类的占位符用（桌面端启动的提示要带应用名）。
 */
function toastOpenResult(
  result: OpenDirectoryResult,
  successFallbackKey: string,
  failPrefixKey: string,
  params?: Record<string, string>,
) {
  if (result.success) {
    ElMessage.success(result.message || $t(successFallbackKey, params))
  } else {
    ElMessage.error(`${$t(failPrefixKey)}${result.error ?? ''}`)
  }
}

/** 路径为空时给个提示并返回 true（调用方直接 return）—— 顶栏的当前目录理论上不会为空，
 *  但兜底一下比把空路径丢给服务端强 */
function warnIfEmptyDirectory(): boolean {
  if (currentDirectory.value) return false
  ElMessage.warning($t('@67CE7:当前目录路径为空'))
  return true
}

function toolTooltip(tool: ToolId, availableText: string) {
  if (toolsStore.lastCheckedAt === null) {
    return $t('@67CE7:正在检测 {tool}', { tool: TOOL_DISPLAY_NAMES[tool] })
  }
  if (!toolsStore.isToolAvailable(tool)) {
    return $t('@67CE7:{tool} 未安装，点击查看安装方式', { tool: TOOL_DISPLAY_NAMES[tool] })
  }
  // 已安装:tooltip 附上本地版本号(来自 check-tools 的 --version 采集);
  // 采集不到(桌面应用/输出格式不认识)就不加,保持原样。
  const version = toolsStore.versions[tool]
  return version ? `${availableText}\nv${version}` : availableText
}

async function runOrInstall(tool: ToolId, action: () => void | Promise<void>) {
  if (!(await ensureToolsChecked())) {
    ElMessage.warning($t('@67CE7:工具检测失败，请稍后重试'))
    return
  }
  if (!toolsStore.isToolAvailable(tool)) {
    openToolInstall(tool)
    return
  }
  await action()
}

function onClaudePrimaryClick() {
  runOrInstall('claude', () => onOpenInClaudeCode('bypassPermissions'))
}

// 用 Kimi Code 打开当前目录
// mode='auto' → kimi 的「完全批准」档（`--auto`：Never Ask，从不打断）
async function onOpenInKimi(mode?: string) {
  if (warnIfEmptyDirectory()) return
  toastOpenResult(
    await openPathWithTool('kimi', currentDirectory.value, mode),
    '@67CE7:已用 Kimi Code 打开目录',
    '@67CE7:打开失败: ',
  )
}

async function onOpenInZcode() {
  if (warnIfEmptyDirectory()) return
  toastOpenResult(
    await openPathWithTool('zcode', currentDirectory.value),
    '@67CE7:已用 ZCode 打开目录',
    '@67CE7:打开失败: ',
  )
}

async function onOpenInDsh() {
  if (warnIfEmptyDirectory()) return
  toastOpenResult(
    await openPathWithTool('dsh', currentDirectory.value),
    '@67CE7:已启动 DeepSeek Harness',
    '@67CE7:打开失败: ',
  )
}

async function onClaudeContextMenu() {
  if (!(await ensureToolsChecked())) {
    ElMessage.warning($t('@67CE7:工具检测失败，请稍后重试'))
    return
  }
  if (toolsStore.claudeAvailable) {
    void toolsStore.fetchLatestVersions() // 右键打开菜单时顺带查最新版(5 分钟缓存)
    void mcpInstall.fetchStatuses() // MCP 登记状态：菜单里「添加 zen-gitsync MCP」的提示要用
    openClaudeMenu()
  } else {
    openToolInstall('claude')
  }
}

// ── 工具按钮分组：固定显示 / 收进「更多」菜单 ────────────────────────
// header 空间有限，7 个工具全铺开太长。哪些固定在顶栏由「设置 → 通用设置 →
// 顶部工具栏」决定（config.ui.headerToolsHidden），未勾选的与未安装的一起
// 收进「更多」菜单：菜单里点了能打开的直接打开，没装的就弹安装引导。

/** 除 claude 外的工具（claude 有右键菜单，单独渲染） */
type SimpleToolId = OpenWithToolId

interface SimpleTool {
  id: SimpleToolId
  name: string
  icon: string
  /** 存 key（不是译好的字符串）：权限档菜单项要按当前语言实时译，不能吃模块加载时那一份 */
  labelKey: string
  /** 按钮 tooltip / aria-label 的 key：默认与 labelKey 相同，直点走完全批准档的另指一个 */
  tooltipKey: string
  action: () => void | Promise<void>
}

/**
 * 「直接点这个工具」走哪一档 —— 顶栏图标左键和「更多工具」菜单项共用这一份。
 * 表里没有的工具 = 默认档（不带 token）。
 *
 * 三个 AI CLI（claude / codex / opencode）直点一律给**完全批准**：顶栏这排按钮是
 * "开这个目录干活"的入口，进去再被一轮批准确认打断是自己给自己添麻烦
 * （2026-09 与用户对齐；claude 本来就这么做，这里把 codex / opencode 补成同一条规则）。
 * 想收着点就去右键菜单 / 编排台项目菜单，那两处仍逐档列全。
 * token 语义见服务端 `fileOpen.js` 的 buildCodexArgs / buildOpencodeArgs。
 */
const TOOL_PRIMARY_MODE: Partial<Record<SimpleToolId, string>> = {
  codex: 'bypass',
  opencode: 'auto',
}

/** 每个工具的打开动作。成功兜底文案各不相同（服务端一般都给了 message，这里只是保底），
 *  所以仍是一个工具一个函数；图标 / 名称 / 菜单文案统一取自 OPEN_WITH_TOOLS ——
 *  和编排台项目列表的「打开方式」菜单共用一份，避免同一工具两处叫法/图标不一致。 */
const TOOL_ACTIONS: Record<SimpleToolId, () => void | Promise<void>> = {
  vscode: onOpenInVscode,
  codex: () => onOpenInCodex(TOOL_PRIMARY_MODE.codex),
  opencode: () => onOpenInOpencode(TOOL_PRIMARY_MODE.opencode),
  codebuddy: onOpenInCodebuddy,
  pi: onOpenInPi,
  codearts: onOpenInCodeArts,
  qoder: onOpenInQoder,
  mcode: onOpenInMcode,
  kimi: onOpenInKimi,
  zcode: onOpenInZcode,
  dsh: onOpenInDsh,
}

/** 直点档 ≠ 默认档的工具，按钮 tooltip / aria-label 必须写明是哪一档，否则界面上
 *  只有"用 Codex 打开"，用户看不出点下去已经是免批准。key 是现成的（编排台项目菜单在用）。 */
const PRIMARY_TOOLTIP_KEYS: Partial<Record<SimpleToolId, string>> = {
  codex: '@67CE7:用 Codex 打开（完全批准）',
  opencode: '@67CE7:用 OpenCode 打开（完全批准）',
}

/**
 * 「用 X 打开」的权限档位 —— 只有真有档位可分的工具才在这张表里。
 *
 * token 交给服务端解释（见 `fileOpen.js` 的 buildOpencodeArgs / buildCodexArgs /
 * buildCodebuddyArgs / buildKimiArgs）：
 *   opencode:  'auto'     → `--auto`
 *   codex:     'sandboxed' → `-a never -s workspace-write`（从不问，但命令仍在沙箱里）
 *              'bypass'    → `--dangerously-bypass-approvals-and-sandbox`（免批准 + 免沙箱）
 *   codebuddy: 'bypassPermissions' → `--permission-mode bypassPermissions`（跳过所有确认；
 *              CLI 的档位名与 claude 逐字相同，所以 token 也照抄）
 *   kimi:      'auto'     → `--auto`（Never Ask：从不打断。⚠️ 与 opencode 的 `--auto`
 *              同名但语义不同 —— 前者是"从不打断"，后者是"自动批准未被显式拒绝的"）
 * 各家的档位 token 刻意**不统一** —— CLI 的语义本来就不一样，硬凑一个公共词只会让服务端
 * 多一层没必要的映射。第一项恒为"默认权限"（不带 token）：顶栏左键已经是完全批准档了
 * （见 `TOOL_PRIMARY_MODE`），这一档只能从右键菜单 / 编排台项目菜单点进来。
 *
 * ⚠️ 左键直点的档位**只对 TOOL_PRIMARY_MODE 里列出的工具**是完全批准（claude / codex /
 *    opencode）；codebuddy / kimi 目前左键仍是默认档，这张表里第一项和左键是同一件事。
 *   要不要把它们也改成"直点即完全批准"，见 TOOL_PRIMARY_MODE 顶部那段的产品口径。
 */
interface ToolPermissionTier {
  /** 缺省 = 该工具的默认档（不带任何 flag）。左键走的是完全批准档，所以这一档只能
   *  从右键菜单 / 编排台项目菜单进来 —— 别再拿"与左键一致"当它的不变量 */
  mode?: string
  hintKey: string
  danger?: boolean
}

const TOOL_PERMISSION_TIERS: Partial<Record<SimpleToolId, ToolPermissionTier[]>> = {
  opencode: [
    { hintKey: '@67CE7:默认权限' },
    { mode: 'auto', hintKey: '@67CE7:完全批准（--auto）', danger: true },
  ],
  codex: [
    { hintKey: '@67CE7:默认权限' },
    { mode: 'sandboxed', hintKey: '@67CE7:自动批准（沙箱内）' },
    { mode: 'bypass', hintKey: '@67CE7:完全批准（免沙箱）', danger: true },
  ],
  codebuddy: [
    { hintKey: '@67CE7:默认权限' },
    { mode: 'bypassPermissions', hintKey: '@67CE7:完全批准（跳过所有确认）', danger: true },
  ],
  kimi: [
    { hintKey: '@67CE7:默认权限' },
    { mode: 'auto', hintKey: '@67CE7:完全批准（--auto）', danger: true },
  ],
}

function permissionTiersOf(id: SimpleToolId): ToolPermissionTier[] {
  return TOOL_PERMISSION_TIERS[id] || []
}

/** 带权限档打开某个工具（下拉里的档位项走这里；左键走的是 action，即默认档） */
const TOOL_MODE_ACTIONS: Partial<Record<SimpleToolId, (mode?: string) => void | Promise<void>>> = {
  opencode: onOpenInOpencode,
  codex: onOpenInCodex,
  codebuddy: onOpenInCodebuddy,
  kimi: onOpenInKimi,
}

function pickToolMode(tool: SimpleTool, mode?: string) {
  closeSimpleMenu()
  const open = TOOL_MODE_ACTIONS[tool.id]
  if (open) void runOrInstall(tool.id, () => open(mode))
}

const simpleTools: SimpleTool[] = OPEN_WITH_TOOLS.map((tool) => ({
  id: tool.id,
  name: tool.name,
  icon: tool.icon,
  labelKey: tool.labelKey,
  tooltipKey: PRIMARY_TOOLTIP_KEYS[tool.id] ?? tool.labelKey,
  action: TOOL_ACTIONS[tool.id],
}))

/**
 * "更多"菜单是否展开。
 * 必须和 claude 菜单一样走 manual trigger：IconButton 的根元素是 el-tooltip（组件，
 * 不是原生 DOM），el-popover 的 trigger="click" 拿不到可靠的 reference 节点，
 * 点了不会弹。所以用 span 包一层自己接管 click，关闭交给 document 监听。
 */
const moreToolsVisible = ref(false)
const moreToolsTriggerRef = ref<HTMLElement | null>(null)

function toggleMoreTools() {
  moreToolsVisible.value = !moreToolsVisible.value
}

/** 检测未完成前全部按 checking 态显示，不做分组，避免首屏按钮跳来跳去 */
const toolsDetected = computed(() => toolsStore.lastCheckedAt !== null)

/** 该工具是否被设置在顶栏固定显示（设置里取消勾选的会进隐藏名单） */
function isToolPinned(id: ToolId): boolean {
  return !configStore.ui.headerToolsHidden.includes(id)
}

/** 常驻显示：配置里勾选，且（检测完成后）本机已安装 */
const visibleTools = computed(() =>
  simpleTools.filter(
    (t) => isToolPinned(t.id) && (!toolsDetected.value || toolsStore.isToolAvailable(t.id))
  )
)

/**
 * 「更多」菜单：没固定在顶栏的 + 固定了但没装的。
 * missing 决定是否显示"未安装"角标（菜单里两者都能点：装了直接打开，没装弹安装引导）。
 */
const moreTools = computed(() => {
  const list: { id: ToolId; name: string; icon?: string; label: string; missing: boolean }[] = []
  if (!toolsDetected.value) return list
  for (const t of simpleTools) {
    const installed = toolsStore.isToolAvailable(t.id)
    if (installed && isToolPinned(t.id)) continue
    // 走 tooltipKey 而不是 label：直点走完全批准档的工具，菜单里也得写明是哪一档
    list.push({ id: t.id, name: t.name, icon: t.icon, label: $t(t.tooltipKey), missing: !installed })
  }
  if (!(toolsStore.claudeAvailable && isToolPinned('claude'))) {
    list.push({
      id: 'claude',
      name: TOOL_DISPLAY_NAMES.claude,
      // 直点 = 完全批准（与顶栏那个 Claude Code 图标左键同一条路），菜单里要写明
      label: $t('@67CE7:用 Claude Code 打开（完全批准）'),
      missing: !toolsStore.claudeAvailable,
    })
  }
  return list
})
const hasMoreTools = computed(() => moreTools.value.length > 0)

function runMoreTool(tool: { id: ToolId }) {
  moreToolsVisible.value = false
  if (tool.id === 'claude') {
    // 装了就直接以完全批准打开（同顶栏图标的左键），没装才是安装引导
    if (toolsStore.claudeAvailable) void onOpenInClaudeCode('bypassPermissions')
    else openToolInstall('claude')
    return
  }
  const found = simpleTools.find((t) => t.id === tool.id)
  if (found) runOrInstall(found.id, found.action)
}

/** 勾选了 + 已安装（或还没检测完）才把 claude 常驻渲染，其余走「更多」菜单 */
const claudePinned = computed(
  () => isToolPinned('claude') && (!toolsDetected.value || toolsStore.claudeAvailable)
)

// 定义emits
defineEmits<{
  toggleNpmPanel: []
  toggleCustomCmdsPanel: []
}>();

// 打开切换目录对话框
function onOpenDialog() {
  newDirectoryPath.value = currentDirectory.value;
  isDirectoryDialogVisible.value = true;
  // 常用目录每次打开都重新拉一次(用户可能刚在别的标签页切过目录)
  recentDirsListRef.value?.reload();
}

// 在资源管理器中打开当前目录
async function onOpenExplorer() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathInFileManager(currentDirectory.value),
    '@67CE7:已在文件管理器中打开目录',
    '@67CE7:打开目录失败: ',
  );
}

// 用 VSCode 打开当前目录
async function onOpenInVscode() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('vscode', currentDirectory.value),
    '@67CE7:已用 VSCode 打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用 Claude Code 打开当前目录
// permissionMode 可选：透传到 claude CLI（例：'acceptEdits' = 完全批准）
async function onOpenInClaudeCode(permissionMode?: string) {
  // 触发时也顺手关掉右键菜单
  closeClaudeMenu()
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('claude', currentDirectory.value, permissionMode),
    '@67CE7:已用 Claude Code 打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用 Codex 打开当前目录
// 用 Codex 打开当前目录
// mode='sandboxed' → 自动批准但仍有沙箱；mode='bypass' → 完全批准（免批准 + 免沙箱）
async function onOpenInCodex(mode?: string) {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('codex', currentDirectory.value, mode),
    '@67CE7:已用 Codex 打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用 OpenCode 打开当前目录
// mode='auto' → 走 opencode 的「完全批准」档（`--auto`：自动批准未被显式拒绝的权限）
async function onOpenInOpencode(mode?: string) {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('opencode', currentDirectory.value, mode),
    '@67CE7:已用 OpenCode 打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用 CodeBuddy Code 打开当前目录（交互 TUI；服务端固定带 --port 0 避开桌面版占用的 62443）
// mode='bypassPermissions' → 完全批准（`--permission-mode bypassPermissions`：跳过所有确认）
async function onOpenInCodebuddy(mode?: string) {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('codebuddy', currentDirectory.value, mode),
    '@67CE7:已用 CodeBuddy Code 打开目录',
    '@67CE7:打开失败: ',
  );
}

async function onOpenInPi() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('pi', currentDirectory.value),
    '@67CE7:已用 Pi Agent 打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用码道 CLI 打开当前目录（交互 TUI；首次要 AK/SK 或浏览器登录，属于交互环节）
async function onOpenInCodeArts() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('codearts', currentDirectory.value),
    '@67CE7:已用 CodeArts 码道打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用 Qoder 打开当前目录（装了 Qoder IDE 走 IDE，否则进 CLI TUI；首开要登录）
async function onOpenInQoder() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('qoder', currentDirectory.value),
    '@67CE7:已用 Qoder 打开目录',
    '@67CE7:打开失败: ',
  );
}

// 用 MiniMax Code 打开当前目录（mcode 是纯 CLI，没有桌面端，进去是 TUI；首开要 mcode login）
async function onOpenInMcode() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathWithTool('mcode', currentDirectory.value),
    '@67CE7:已用 MiniMax Code 打开目录',
    '@67CE7:打开失败: ',
  );
}

// ── 添加 zen-gitsync MCP（右键菜单里的一键登记） ──────────────────────
// 入口只对 mcpInstall 白名单里的工具显示（targetOf 非空）；右侧提示用菜单打开时
// 拉到的登记状态（已添加 / 一键安装 / 检测中…）。写配置文件的真相在服务端
// src/mcp/install.js（与 CLI 的 `g mcp install` 同一份），这里只调 API。
const mcpInstall = useMcpInstallStore()
const mcpInstalling = ref<ToolId | null>(null)

/** 菜单项右侧的状态提示 key（存 key 不存译好的字符串，理由同 SimpleTool.labelKey） */
function mcpHintKey(tool: ToolId): string {
  const state = mcpInstall.installedState(tool)
  if (state === 'yes') return '@67CE7:已添加'
  if (state === 'no') return '@67CE7:一键安装'
  return '@67CE7:检测中…'
}

/** 点「添加 zen-gitsync MCP」：装成功后刷新状态，提示从「一键安装」翻成「已添加」 */
async function onInstallMcp(tool: ToolId) {
  closeSimpleMenu()
  closeClaudeMenu()
  if (mcpInstalling.value) return
  mcpInstalling.value = tool
  try {
    const r = await mcpInstall.installFor(tool)
    if (r.success) {
      ElMessage.success(r.message || $t('@67CE7:已添加 zen-gitsync MCP'))
      await mcpInstall.fetchStatuses(true)
    } else {
      ElMessage.error(`${$t('@67CE7:添加 MCP 失败: ')}${r.error ?? ''}`)
    }
  } finally {
    mcpInstalling.value = null
  }
}

// 右键菜单（el-popover manual 模式）—— 避开 el-dropdown 在 el-tooltip 嵌套下的 contextmenu 失效问题
const claudeMenuVisible = ref(false)
const claudeTriggerRef = ref<HTMLElement | null>(null)

function openClaudeMenu() {
  // @contextmenu.prevent 已经阻止了浏览器默认菜单
  claudeMenuVisible.value = !claudeMenuVisible.value
}
function pickClaudeMode(mode: 'default' | 'acceptEdits' | 'bypassPermissions') {
  claudeMenuVisible.value = false
  if (mode === 'default') {
    onOpenInClaudeCode()
  } else {
    onOpenInClaudeCode(mode)
  }
}
// 关闭菜单（在选完菜单项、左键点击 trigger、或点击外部时调用）
function closeClaudeMenu() {
  if (claudeMenuVisible.value) claudeMenuVisible.value = false
}

/**
 * 顶栏 opencode / codex 右键菜单里的权限档位由 `TOOL_PERMISSION_TIERS` 驱动，
 * 不在这里按工具写 if —— 各工具档位数本来就不一样（opencode 两档、codex 三档）。
 * 左键已经是完全批准档（`TOOL_PRIMARY_MODE`），所以这一层菜单的用处是"这次想收着点"，
 * 逐档列全（含比左键更严的档）。
 */

// ── 更新已安装的工具 ─────────────────────────────────────────────
// 调 /api/update-tool,由服务端白名单决定实际命令(npm @latest / winget upgrade /
// brew upgrade / snap refresh / kimi 官方脚本重跑),前端只传固定 tool id。
// 更新会打开一个新终端窗口跑命令,所以先弹确认。
const updateRunning = ref(false)

// 更新菜单项的版本提示:本地版本 + registry 最新版本都有才显示。
// 两边相等 → 「已是最新 vX」;不等 → 「当前 vX → 最新 vY」;
// 任一边缺失(桌面应用/采集失败/网络失败)→ 返回空串,菜单显示原文案。
// fire-and-forget:菜单打开时触发查询,数据到了提示自然出现(响应式)。
function updateHint(tool: ToolId): string {
  const cur = toolsStore.versions[tool]
  const latest = toolsStore.latestVersions[tool]
  if (!cur || !latest) return ''
  return cur === latest
    ? $t('@67CE7:已是最新 v{ver}', { ver: cur })
    : $t('@67CE7:当前 v{cur} → 最新 v{latest}', { cur, latest })
}

async function onUpdateTool(tool: ToolId) {
  closeClaudeMenu()
  closeSimpleMenu()
  if (updateRunning.value) return
  try {
    await ElMessageBox.confirm(
      $t('@67CE7:将在新终端中执行 {tool} 的更新命令，命令来自服务端白名单，确认继续？', { tool: TOOL_DISPLAY_NAMES[tool] }),
      $t('@67CE7:更新 {tool}', { tool: TOOL_DISPLAY_NAMES[tool] }),
      {
        confirmButtonText: $t('@67CE7:确认更新'),
        cancelButtonText: $t('@67CE7:取消'),
        type: 'info',
        autofocus: false,
      },
    )
  } catch {
    return
  }

  updateRunning.value = true
  try {
    const response = await fetch('/api/update-tool', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ tool }),
    })
    const result = await response.json()
    if (!response.ok || !result.success) {
      throw new Error(result.error || $t('@67CE7:启动更新失败'))
    }
    ElMessage.success(result.message || $t('@67CE7:更新命令已在新终端中启动'))
  } catch (error) {
    ElMessage.error(`${$t('@67CE7:更新失败: ')}${(error as Error).message}`)
  } finally {
    updateRunning.value = false
  }
}

// ── 桌面端：「打开 / 下载 X 桌面端」────────────────────────────────────
// 顶栏这排工具大多只有 CLI；官方有桌面版的六个（claude / codex / opencode /
// codebuddy / kimi / dsh，见服务端 TOOL_DESKTOP_APPS）在各工具右键菜单尾部挂这一项：
// 桌面应用装了 → 一键启动；没装 → 直接跳官网下载页（不经服务端，少一次往返）。
// 「没装 CLI」时右键走的是安装引导，那时的桌面端入口在 ToolInstallDialog 里。
async function onOpenOrDownloadDesktop(tool: ToolId) {
  closeSimpleMenu()
  closeClaudeMenu()
  const info = toolsStore.desktopAppOf(tool)
  if (!info) return
  if (!info.installed) {
    window.open(info.downloadUrl, '_blank', 'noopener,noreferrer')
    return
  }
  toastOpenResult(
    await openDesktopApp(tool),
    '@67CE7:已打开 {app}',
    '@67CE7:打开失败: ',
    { app: info.name },
  )
}

// ── simpleTools 的右键菜单 ───────────────────────────────────────
// 目前只含"更新"一项。与 claude 菜单同款 manual 模式(el-dropdown 在 el-tooltip
// 嵌套下 contextmenu 失效,见 claude 菜单处的注释)。已安装才有更新可言,
// 未安装仍走安装引导(openToolInstall)。
const simpleMenuTool = ref<SimpleTool | null>(null)
const simpleMenuVisible = ref(false)

async function onSimpleToolContextMenu(tool: SimpleTool) {
  if (!(await ensureToolsChecked())) {
    ElMessage.warning($t('@67CE7:工具检测失败，请稍后重试'))
    return
  }
  if (!toolsStore.isToolAvailable(tool.id)) {
    openToolInstall(tool.id)
    return
  }
  simpleMenuTool.value = tool
  void toolsStore.fetchLatestVersions() // 右键打开菜单时顺带查最新版(5 分钟缓存)
  void mcpInstall.fetchStatuses() // MCP 登记状态：菜单里「添加 zen-gitsync MCP」的提示要用
  simpleMenuVisible.value = !simpleMenuVisible.value
}

function closeSimpleMenu() {
  if (simpleMenuVisible.value) simpleMenuVisible.value = false
}

// manual trigger 下"点外面关闭"要自己挂 document 监听：
// - target 在 trigger 内 → 不关（避免和右键 toggle / 左键 click 冲突）
// - target 在 popover 内容内（teleport 到 body）→ 不关
// - 否则 → 关闭
// claude 菜单和"更多工具"菜单共用这一个监听，各自判断。
function onDocumentMouseDown(e: MouseEvent) {
  const target = e.target as Node | null
  if (!target) return

  if (claudeMenuVisible.value) {
    if (claudeTriggerRef.value && claudeTriggerRef.value.contains(target)) return
    const popoverEl = document.querySelector('.claude-menu-popover')
    if (popoverEl && popoverEl.contains(target)) return
    claudeMenuVisible.value = false
  }

  if (moreToolsVisible.value) {
    if (moreToolsTriggerRef.value && moreToolsTriggerRef.value.contains(target)) return
    const popoverEl = document.querySelector('.tools-more-popover')
    if (popoverEl && popoverEl.contains(target)) return
    moreToolsVisible.value = false
  }

  if (simpleMenuVisible.value) {
    // trigger 是被右键的那个工具按钮外层 span;popover 内容 teleport 到 body
    const popoverEl = document.querySelector('.simple-tool-menu-popover')
    if (popoverEl && popoverEl.contains(target)) return
    // 右键另一个工具时由 onSimpleToolContextMenu 自己 toggle,这里不抢
    simpleMenuVisible.value = false
  }
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentMouseDown, true)
  // 监听全局事件:非 Git 仓库空态里的"打开其他目录"按钮通过这个事件弹出对话框,
  // 复用此处唯一的对话框实例,避免在 GitStatus.vue 再造一份。
  window.addEventListener('zen-gitsync:open-directory-dialog', onOpenDialog as EventListener)
})
onBeforeUnmount(() => {
  document.removeEventListener('mousedown', onDocumentMouseDown, true)
  window.removeEventListener('zen-gitsync:open-directory-dialog', onOpenDialog as EventListener)
})

// 在终端中打开当前目录
async function onOpenTerminal() {
  if (warnIfEmptyDirectory()) return;
  toastOpenResult(
    await openPathInTerminal(currentDirectory.value),
    '@67CE7:已在终端中打开目录',
    '@67CE7:打开终端失败: ',
  );
}

// npm脚本检查已移至NpmScriptsPanel中，点击按钮时按需加载

// 常用目录的拉取 / 移除 / 复制 / 点击语义全部由 @components/RecentDirectoriesList.vue 承担
// (与"最近项目"共用同一组件、同一份 /api/recent_directories 数据、同一套卡片样式)

// 保存最近使用的目录
async function saveRecentDirectory(directory: string) {
  try {
    await fetch("/api/save_recent_directory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: directory }),
    });
  } catch (error) {
    console.error("保存最近目录失败:", error);
  }
}

// 切换目录
async function changeDirectory() {
  if (!newDirectoryPath.value) {
    ElMessage.warning($t('@67CE7:目录路径不能为空'));
    return;
  }
  try {
    isChangingDirectory.value = true;
    const response = await fetch("/api/change_directory", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ path: newDirectoryPath.value }),
    });
    const result = await response.json();
    if (result.success) {
      ElMessage.success($t('@67CE7:已切换工作目录'));
      isDirectoryDialogVisible.value = false;
      await saveRecentDirectory(result.directory);

      // 立即清空文件列表和提交历史，避免显示旧目录的数据
      gitStore.log = [];
      gitStore.fileList = [];
      gitStore.status = {
        staged: [],
        unstaged: [],
        untracked: []
      };
      gitStore.currentPage = 1;
      gitStore.totalCommits = 0;
      

      // 直接更新 store 状态
      // 与目录一起写图标地址：切到新项目后顶栏那枚图标要**当场**跟着换，
      // 否则会停在上一个项目的图标上（服务端 change_directory 已把它算好）。
      configStore.setCurrentDirectory(result.directory, result.iconUrl || '');
      gitStore.isGitRepo = result.isGitRepo;

      // 切换目录后强制重新加载配置
      await configStore.loadConfig(true);

      // 重新加载配置后 layout 已按当前项目挑选(layoutsByProject[cwd]),
      // 需要派发 ui-layout-reset 让 App.vue 把新的 ui.layout 写回 DOM(grid-template)。
      // App.vue 只在初始 mount 时调过一次 loadLayoutRatios,切项目不会自动重应用。
      window.dispatchEvent(new Event('ui-layout-reset'));
      
      if (result.isGitRepo) {
        // 并行加载基本信息
        // 切目录时强制刷分支状态(force=true),hasUpstream / upstreamBranch
        // / branchAhead / branchBehind 否则会保留上一个项目的脏值
        // (上次 getBranchStatus 调用缓存在 5s 内不会重拉,见 branchStatus.js)
        await Promise.all([
          gitStore.getCurrentBranch(),
          gitStore.getAllBranches(),
          gitStore.getUserInfo(),
          gitStore.getRemoteUrl(),
          gitStore.fetchRemotes(),
          gitStore.getBranchStatus(true)
        ]);
        
        // 并行加载提交历史和文件状态，避免串行导致的延迟
        Promise.all([
          gitStore.refreshLog(),
          gitStore.fetchStatus()
        ]);
      } else {
        // 切到非 Git 仓库目录不再弹 toast:左侧 GitStatus 面板会立刻切成
        // "当前目录不是 Git 仓库 + 初始化按钮"空态,顶栏再提示一次是重复噪音。
        gitStore.$reset();
        // $reset() 会连 userName / userEmail 一起清空(见 gitStore.ts:113-114),
        // 但 Git 用户信息是用户级/全局属性,不随目录变化。
        // 这里立刻重拉,否则切到非 Git 仓库目录后右上角会误报"未配置"。
        gitStore.getUserInfo();
      }
    } else {
      ElMessage.error(result.error || $t('@67CE7:切换目录失败'));
    }
  } catch (error) {
    ElMessage.error(`${$t('@67CE7:切换目录失败: ')}${(error as Error).message}`);
  } finally {
    isChangingDirectory.value = false;
  }
}

// 新开 cmd 标签并在目标路径执行 g ui
async function openNewTabGui() {
  if (!newDirectoryPath.value) {
    ElMessage.warning($t('@67CE7:目录路径不能为空'));
    return;
  }
  const result = await launchGuiInNewTab(newDirectoryPath.value);
  if (!result.success) {
    ElMessage.error(result.error || $t('@67CE7:打开失败'));
  }
}

// 常用目录卡片点击: 由 RecentDirectoriesList(mode="pick") 上抛 —— 把路径填进输入框。
// "Ctrl/Cmd+点击 = 新标签页打开"的判定在组件内部处理,这里只负责回填。
function onRecentDirSelect(dirPath: string) {
  newDirectoryPath.value = dirPath;
}

// 浏览目录
async function browseDirectory() {
  isBrowserDialogVisible.value = true;
}

// 目录浏览器选定回调
function onBrowserSelect(path: string) {
  newDirectoryPath.value = path;
}
</script>

<template>
<div id="directory-selector" class="directory-selector" :class="[`directory-selector--${props.variant}`, { 'directory-selector--not-git': gitStore.isGitRepo === false }]">
    <button
      type="button"
      class="directory-display"
      :title="$t('@67CE7:切换工作目录') + '\n' + currentDirectory"
      :aria-label="$t('@67CE7:切换工作目录: {path}', { path: currentDirectory })"
      @click="onOpenDialog"
      @contextmenu.prevent="onCopyFolderName"
    >
      <!-- 当前项目图标：有 favicon 就画它（与左栏项目行 / 常用目录卡片同一枚图），
           没有 / 加载失败退回文件夹字形。整块在按钮内 —— 点图标＝点目录名，
           走同一个「切换工作目录」弹窗。 -->
      <span class="directory-display__icon" aria-hidden="true">
        <img
          v-if="currentIconUrl && !isIconBroken(currentIconUrl)"
          class="directory-display__icon-img"
          :src="currentIconUrl"
          alt=""
          @error="markIconFailed(currentIconUrl)"
        />
        <el-icon v-else class="directory-display__icon-glyph"><Folder /></el-icon>
      </span>
      <span class="directory-display__name">{{ currentFolderName }}</span>
    </button>
    <!-- 旧版"非 Git 仓库"红色徽章已移除:左侧 GitStatus 面板已经完整展示
         "当前目录不是 Git 仓库 + 初始化按钮 + 打开其他目录",顶栏重复出现
         反而挤占目录名空间、显得啰嗦。打开目录后让左侧面板统一兜底即可。 -->
    <div class="directory-actions flex">
      <!-- 原「切换工作目录」文件夹图标已移除：点目录名走的就是同一个对话框，
           顶栏不必再占一个位（2026-09 与用户对齐）。 -->
      <IconButton
        :tooltip="$t('@67CE7:在资源管理器中打开')"
        :aria-label="$t('@67CE7:在资源管理器中打开')"
        size="large"
        @click="onOpenExplorer"
      >
        <!-- folder-open.svg（Tabler icons，MIT） -->
        <el-icon aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M5 19l2.757-7.351a1 1 0 0 1 .936-.649h12.307a1 1 0 0 1 .986 1.164l-.996 5.211a2 2 0 0 1-1.964 1.625h-14.026a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v2" />
          </svg>
        </el-icon>
      </IconButton>
      <IconButton
        :tooltip="$t('@67CE7:在终端中打开')"
        :aria-label="$t('@67CE7:在终端中打开')"
        size="large"
        @click="onOpenTerminal"
      >
        <!-- terminal-2.svg（Tabler icons，MIT）：与控制台 tab 同款命令行图标 -->
        <svg
          class="terminal-icon"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          stroke-width="2"
          stroke-linecap="round"
          stroke-linejoin="round"
          aria-hidden="true"
        >
          <path d="M8 9l3 3l-3 3" />
          <path d="M13 15l3 0" />
          <path d="M3 6a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2v12a2 2 0 0 1-2 2h-14a2 2 0 0 1-2-2l0-12" />
        </svg>
      </IconButton>
      <!-- 复制目录路径：完整路径粘进终端就能 cd。（右键目录名复制的是文件夹名称，
           写标题 / 建同名目录时更常用，两者场景不同，所以这里是独立按钮。） -->
      <IconButton
        :tooltip="$t('@67CE7:复制目录路径')"
        :aria-label="$t('@67CE7:复制目录路径')"
        :disabled="!currentDirectory"
        size="large"
        @click="onCopyDirectory"
      >
        <!-- copy.svg（Tabler icons，MIT） -->
        <el-icon aria-hidden="true">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M7 9.667a2.667 2.667 0 0 1 2.667-2.667h8.666a2.667 2.667 0 0 1 2.667 2.667v8.666a2.667 2.667 0 0 1-2.667 2.667h-8.666a2.667 2.667 0 0 1-2.667-2.667l0-8.666" />
            <path d="M4.012 16.737a2.005 2.005 0 0 1-1.012-1.737v-10c0-1.1.9-2 2-2h10c.75 0 1.158.385 1.5 1" />
          </svg>
        </el-icon>
      </IconButton>
      <IconButton
        :icon-class="hasCustomAvatar ? '' : 'g-ai'"
        :tooltip="$t('@67CE7:用 g ai 打开当前目录')"
        :aria-label="$t('@67CE7:用 g ai 打开当前目录')"
        :disabled="isOpeningAi || !currentDirectory"
        :aria-busy="isOpeningAi"
        custom-class="g-ai-launch-button"
        size="large"
        @click="onOpenInAi"
      >
        <img v-if="hasCustomAvatar" class="g-ai-launch-avatar" :src="agentAvatar" :alt="$t('@ACTBAR:智能体')" />
      </IconButton>
      <!--
        编辑器 / AI 工具：已安装的常驻显示，未安装的收进右侧"更多"菜单。
        检测未完成时全部按 checking 态显示，避免首屏按钮位置跳来跳去。
        右键 = 工具操作菜单（当前只有"更新"）；与 claude 菜单同款 manual 模式。
      -->
      <template v-for="tool in visibleTools" :key="tool.id">
        <el-popover
          :visible="simpleMenuVisible && simpleMenuTool?.id === tool.id"
          :trigger="('manual' as any)"
          placement="bottom-end"
          :width="190"
          :show-arrow="false"
          popper-class="simple-tool-menu-popover"
        >
          <template #reference>
            <!-- span 包一层接管 contextmenu：IconButton 根是 el-tooltip，事件挂不住 -->
            <span
              class="simple-tool-trigger"
              @contextmenu.prevent.stop="onSimpleToolContextMenu(tool)"
            >
              <IconButton
                :tooltip="toolTooltip(tool.id, $t(tool.tooltipKey))"
                :aria-label="toolTooltip(tool.id, $t(tool.tooltipKey))"
                :custom-class="toolsStore.lastCheckedAt === null ? 'tool-button--checking' : (toolsStore.isToolAvailable(tool.id) ? '' : 'tool-button--missing')"
                size="large"
                @click="runOrInstall(tool.id, tool.action)"
              >
                <svg-icon :icon-class="tool.icon" :class="{ 'icon-invert-dark': tool.id === 'codex', 'icon-outline-dark': DARK_TILE_ICON_IDS.has(tool.id) }" />
              </IconButton>
            </span>
          </template>
          <ul class="claude-menu" role="menu" :aria-label="tool.name">
            <!-- 有权限档的工具（opencode / codex）把档位项排在「更新」之前，中间隔一条
                 分隔线：它们是"用什么权限打开"，跟下面"升级这个工具"不是一类事。
                 档位来自 TOOL_PERMISSION_TIERS，别在这里按工具写 if。 -->
            <template v-if="permissionTiersOf(tool.id).length">
              <li
                v-for="tier in permissionTiersOf(tool.id)"
                :key="tier.hintKey"
                class="claude-menu__item"
                :class="{ 'claude-menu__item--danger': tier.danger }"
                role="menuitem"
                tabindex="-1"
                @click="pickToolMode(tool, tier.mode)"
                @keydown.enter.prevent="pickToolMode(tool, tier.mode)"
                @keydown.space.prevent="pickToolMode(tool, tier.mode)"
              >
                <span class="claude-menu__label">{{ $t(tool.labelKey) }}</span>
                <span class="claude-menu__hint">{{ $t(tier.hintKey) }}</span>
              </li>
              <li class="claude-menu__sep" role="separator" />
            </template>
            <!-- 添加 zen-gitsync MCP：只对白名单里的工具显示（mcpTargetOf 非空）。
                 排在档位之后、「更新」之前 —— 它和更新同属"往这个工具里加东西"，
                 与"用什么权限打开"不是一类事。 -->
            <li
              v-if="mcpInstall.targetOf(tool.id)"
              class="claude-menu__item"
              role="menuitem"
              tabindex="-1"
              :aria-disabled="mcpInstalling === tool.id"
              @click="onInstallMcp(tool.id)"
              @keydown.enter.prevent="onInstallMcp(tool.id)"
              @keydown.space.prevent="onInstallMcp(tool.id)"
            >
              <span class="claude-menu__label">{{ $t('@67CE7:添加 zen-gitsync MCP') }}</span>
              <span class="claude-menu__hint">{{ mcpInstalling === tool.id ? $t('@67CE7:正在添加…') : $t(mcpHintKey(tool.id)) }}</span>
            </li>
            <li
              class="claude-menu__item"
              role="menuitem"
              tabindex="-1"
              @click="onUpdateTool(tool.id)"
              @keydown.enter.prevent="onUpdateTool(tool.id)"
              @keydown.space.prevent="onUpdateTool(tool.id)"
            >
              <span class="claude-menu__label">{{ $t('@67CE7:更新 {tool}', { tool: tool.name }) }}</span>
              <span class="claude-menu__hint">{{ updateHint(tool.id) || $t('@67CE7:升级到最新版本') }}</span>
            </li>
            <!-- 桌面端：只对官方有桌面版的工具显示（desktopAppOf 非空）。
                 装了启动桌面应用，没装跳官网下载页。收在「更新」之后 ——
                 它既不改变"用什么权限打开"、也不是"往工具里加东西"，
                 别打乱上面权限档 / MCP / 更新的分组节奏。 -->
            <li
              v-if="toolsStore.desktopAppOf(tool.id)"
              class="claude-menu__item"
              role="menuitem"
              tabindex="-1"
              @click="onOpenOrDownloadDesktop(tool.id)"
              @keydown.enter.prevent="onOpenOrDownloadDesktop(tool.id)"
              @keydown.space.prevent="onOpenOrDownloadDesktop(tool.id)"
            >
              <span class="claude-menu__label">{{ desktopAppLabel(toolsStore.desktopAppOf(tool.id)) }}</span>
              <span class="claude-menu__hint">{{ desktopAppHint(toolsStore.desktopAppOf(tool.id)) }}</span>
            </li>
          </ul>
        </el-popover>
      </template>
      <!--
        用 Claude Code 打开：左键 = 默认；右键 = 弹出菜单（默认 / 完全批准）。
        用 el-popover + manual trigger 自己接管右键事件，绕开 el-dropdown contextmenu
        在 IconButton(el-tooltip) 嵌套下的失效问题。
      -->
      <el-popover
        v-if="claudePinned"
        :visible="claudeMenuVisible"
        :trigger="('manual' as any)"
        placement="bottom-end"
        :width="220"
        :show-arrow="false"
        popper-class="claude-menu-popover"
      >
        <template #reference>
          <span
            ref="claudeTriggerRef"
            class="claude-code-trigger"
            @contextmenu.prevent.stop="onClaudeContextMenu"
          >
            <IconButton
              :tooltip="toolTooltip('claude', $t('@67CE7:用 Claude Code 打开（完全批准）'))"
              :aria-label="toolTooltip('claude', $t('@67CE7:用 Claude Code 打开（完全批准）'))"
              :custom-class="toolsStore.lastCheckedAt === null ? 'tool-button--checking' : (toolsStore.claudeAvailable ? '' : 'tool-button--missing')"
              size="large"
              @click="onClaudePrimaryClick"
            >
              <img
                :src="claudeCodeIcon"
                :alt="$t('@67CE7:Claude Code')"
                class="claude-code-btn__icon"
              />
            </IconButton>
          </span>
        </template>
        <ul class="claude-menu" role="menu" :aria-label="$t('@67CE7:Claude Code 启动模式')">
          <li
            class="claude-menu__item"
            role="menuitem"
            tabindex="-1"
            @click="pickClaudeMode('default')"
            @keydown.enter.prevent="pickClaudeMode('default')"
            @keydown.space.prevent="pickClaudeMode('default')"
          >
            <span class="claude-menu__label">{{ $t('@67CE7:用 Claude Code 打开') }}</span>
            <span class="claude-menu__hint">{{ $t('@67CE7:默认权限') }}</span>
          </li>
          <li
            class="claude-menu__item claude-menu__item--accent"
            role="menuitem"
            tabindex="-1"
            @click="pickClaudeMode('acceptEdits')"
            @keydown.enter.prevent="pickClaudeMode('acceptEdits')"
            @keydown.space.prevent="pickClaudeMode('acceptEdits')"
          >
            <span class="claude-menu__label">{{ $t('@67CE7:用 Claude Code 打开') }}</span>
            <span class="claude-menu__hint">批准文件编辑</span>
          </li>
          <li
            class="claude-menu__item claude-menu__item--danger"
            role="menuitem"
            @click="pickClaudeMode('bypassPermissions')"
          >
            <span class="claude-menu__label">
              用 Claude Code 打开
              <el-icon class="claude-menu__warn"><Warning /></el-icon>
            </span>
            <span class="claude-menu__hint">真·完全批准（含 Shell）</span>
          </li>
          <li class="claude-menu__sep" role="separator" />
          <!-- claude 按钮的 MCP 目标是与 CLI 直连的 ~/.claude.json（不是 Claude Desktop
               那份配置），所以这颗按钮同样给「添加 zen-gitsync MCP」入口。 -->
          <li
            v-if="mcpInstall.targetOf('claude')"
            class="claude-menu__item"
            role="menuitem"
            tabindex="-1"
            :aria-disabled="mcpInstalling === 'claude'"
            @click="onInstallMcp('claude')"
            @keydown.enter.prevent="onInstallMcp('claude')"
            @keydown.space.prevent="onInstallMcp('claude')"
          >
            <span class="claude-menu__label">{{ $t('@67CE7:添加 zen-gitsync MCP') }}</span>
            <span class="claude-menu__hint">{{ mcpInstalling === 'claude' ? $t('@67CE7:正在添加…') : $t(mcpHintKey('claude')) }}</span>
          </li>
          <li
            class="claude-menu__item"
            role="menuitem"
            tabindex="-1"
            :aria-disabled="updateRunning"
            @click="onUpdateTool('claude')"
            @keydown.enter.prevent="onUpdateTool('claude')"
            @keydown.space.prevent="onUpdateTool('claude')"
          >
            <span class="claude-menu__label">{{ $t('@67CE7:更新 {tool}', { tool: TOOL_DISPLAY_NAMES.claude }) }}</span>
            <span class="claude-menu__hint">{{ updateHint('claude') || $t('@67CE7:升级到最新版本') }}</span>
          </li>
          <!-- 桌面端：Claude 桌面端（Code 标签页即桌面版 Claude Code）。装了启动，
               没装跳官网下载页。与 simple 工具菜单那项同款位置（更新之后）。 -->
          <li
            v-if="toolsStore.desktopAppOf('claude')"
            class="claude-menu__item"
            role="menuitem"
            tabindex="-1"
            @click="onOpenOrDownloadDesktop('claude')"
            @keydown.enter.prevent="onOpenOrDownloadDesktop('claude')"
            @keydown.space.prevent="onOpenOrDownloadDesktop('claude')"
          >
            <span class="claude-menu__label">{{ desktopAppLabel(toolsStore.desktopAppOf('claude')) }}</span>
            <span class="claude-menu__hint">{{ desktopAppHint(toolsStore.desktopAppOf('claude')) }}</span>
          </li>
        </ul>
      </el-popover>
      <!--
        没固定在顶栏的工具 + 未安装的工具都收起在这里：点击展开菜单列出，
        点某一项走 runOrInstall（已装就直接打开，没装就弹安装引导）。
      -->
      <el-popover
        v-if="hasMoreTools"
        :visible="moreToolsVisible"
        :trigger="('manual' as any)"
        placement="bottom-end"
        :width="240"
        :show-arrow="false"
        popper-class="tools-more-popover"
      >
        <template #reference>
          <!-- span 包一层接管 click：IconButton 根是 el-tooltip，不能直接当 popover reference -->
          <span
            ref="moreToolsTriggerRef"
            class="tools-more-trigger"
            @click.prevent.stop="toggleMoreTools"
          >
            <IconButton
              :tooltip="moreToolsVisible ? $t('@67CE7:收起更多工具') : $t('@67CE7:展开更多工具')"
              :aria-label="moreToolsVisible ? $t('@67CE7:收起更多工具') : $t('@67CE7:展开更多工具')"
              :active="moreToolsVisible"
              :pressed="moreToolsVisible"
              custom-class="tool-button--more"
              size="large"
            >
              <span class="tools-more__btn">
                <el-icon aria-hidden="true" class="tools-more__arrow">
                  <!-- chevron-up / chevron-down（Tabler icons，MIT） -->
                  <svg v-if="moreToolsVisible" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                    <path d="M6 15l6-6l6 6" />
                  </svg>
                  <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                    <path d="M6 9l6 6l6-6" />
                  </svg>
                </el-icon>
              </span>
            </IconButton>
          </span>
        </template>
        <div class="tools-more">
          <div class="tools-more__title">{{ $t('@67CE7:更多工具') }}</div>
          <ul class="tools-more__list" role="menu" :aria-label="$t('@67CE7:更多工具')">
            <li
              v-for="tool in moreTools"
              :key="tool.id"
              class="tools-more__item"
              :class="{ 'is-missing': tool.missing }"
              role="menuitem"
              tabindex="-1"
              @click="runMoreTool(tool)"
              @keydown.enter.prevent="runMoreTool(tool)"
              @keydown.space.prevent="runMoreTool(tool)"
            >
              <span class="tools-more__icon">
                <img
                  v-if="tool.id === 'claude'"
                  :src="claudeCodeIcon"
                  :alt="tool.name"
                  class="tools-more__claude-icon"
                />
                <svg-icon v-else :icon-class="tool.icon ?? ''" :class="{ 'icon-invert-dark': tool.id === 'codex', 'icon-outline-dark': DARK_TILE_ICON_IDS.has(tool.id) }" />
              </span>
              <span class="tools-more__label">{{ tool.name }}</span>
              <span v-if="tool.missing" class="tools-more__hint">{{ $t('@67CE7:未安装') }}</span>
            </li>
          </ul>
        </div>
      </el-popover>
    </div>
  </div>

  <ToolInstallDialog
    v-model="installDialogVisible"
    :tool="selectedInstallTool"
  />

  <!-- 切换目录对话框:全屏。路径输入 + 常用目录卡片占满整宽,AI 状态解读 + 追问区
       挂在卡片列表下方(与首屏「最近项目」面板同一套版式)。曾经做过"卡片在左 / AI 栏
       在右"的 grid,但 AI 那段话只有几行、右栏底下整片空着,用户反馈"结构不太好";
       列表本身横向就是要宽的,索性整宽给卡片。
       type="flex" 让 body 撑满剩余高度;高度链一路 min-height:0 到列表/对话区内部滚动,
       路径输入框与底部按钮始终钉在原地。 -->
  <CommonDialog
    v-model="isDirectoryDialogVisible"
    :title="$t('@67CE7:切换工作目录')"
    size="fullscreen"
    type="flex"
    :destroy-on-close="true"
    :append-to-body="true"
    custom-class="directory-dialog"
  >
    <div class="directory-content">
      <el-form label-position="top">
        <el-form-item>
          <template #label>
            <div class="form-label">
              <el-icon class="label-icon"><Folder /></el-icon>
              <span>{{ $t('@67CE7:目录路径') }}</span>
            </div>
          </template>
          <div class="directory-input-group">
            <el-input
              v-model="newDirectoryPath"
              :placeholder="$t('@67CE7:请输入目录路径')"
              :aria-label="$t('@67CE7:目录路径')"
              class="modern-input"
              size="large"
            />
            <button type="button" class="browse-btn" @click="browseDirectory">
              <el-icon><Folder /></el-icon>
              <span>{{ $t('@67CE7:浏览') }}</span>
            </button>
          </div>
        </el-form-item>
        <!-- 常用目录:与"最近项目"同一个组件、同一份数据、同一套卡片样式。
             mode="pick"   → 普通点击把路径回填到上面的输入框,Ctrl/Cmd+点击在新标签页打开
             variant="bare" → 不渲染面板外壳(标题由本表单项 label 提供;搜索框仍由列表自带,
                              就是卡片区上方那一条 —— 三十来个目录都长一个样,没筛选只能肉眼看)
             min-card-width→ 整宽后卡片网格的默认 380px 下限会排成三列、每列 ~410px 的窄卡
                             (路径照样截断)。这里把下限提到 min(470px, 46%),窗口再宽也
                             保持两列宽卡;窗口变窄时 46% 那一档接手,仍排两列而不是掉成一列。
             .form-item--dirs 让这一项吃掉弹窗剩余高度,由列表内部滚动 -->
        <el-form-item class="form-item--dirs">
          <template #label>
            <div class="form-label form-label--dirs">
              <el-icon class="label-icon"><Clock /></el-icon>
              <span>{{ $t('@67CE7:常用目录') }}</span>
              <span class="label-count">{{ $t('@67CE7:共 {count} 个', { count: recentDirsCount }) }}</span>
              <!-- 「刷新全部」:与首屏「最近项目」面板上那一个同款(同一个按钮组件、
                   同一份刷新逻辑、同一段文案)。徽标里的「领先/落后」读的是上次 git fetch
                   的本地快照,只看列表会以为都已同步;这是个要联网的显式动作,所以摆明说。
                   状态由列表组件 expose 出来(recentDirsRefresh),不在这儿重算一遍。 -->
              <DirListRefreshButton
                v-if="recentDirsRefresh"
                class="form-label__refresh"
                :label="recentDirsRefresh.label"
                :title="recentDirsRefresh.title"
                :aria-label="$t('@13D1C:刷新全部')"
                :refreshing="recentDirsRefresh.refreshing"
                :disabled="recentDirsRefresh.disabled"
                @click="recentDirsRefresh.run()"
              />
            </div>
          </template>
          <RecentDirectoriesList
            ref="recentDirsListRef"
            class="recent-dirs-list"
            mode="pick"
            variant="bare"
            removable="always"
            min-card-width="min(470px, 46%)"
            :remove-label="$t('@67CE7:从常用目录中移除')"
            :empty-text="$t('@67CE7:暂无常用目录')"
            :aria-label="$t('@67CE7:常用目录')"
            :search-placeholder="$t('@67CE7:搜索常用目录...')"
            @select="onRecentDirSelect"
            @loaded="(n: number) => (recentDirsCount = n)"
          />
        </el-form-item>
      </el-form>
    </div>
    <template #footer>
      <div class="dialog-footer">
        <div class="footer-actions">
          <button
            type="button"
            class="dialog-cancel-btn"
            @click="isDirectoryDialogVisible = false"
          >
            {{ $t('@67CE7:取消') }}
          </button>
          <button
            type="button"
            class="dialog-confirm-btn"
            @click="changeDirectory()"
            :disabled="isChangingDirectory"
          >
            <el-icon v-if="!isChangingDirectory"><Folder /></el-icon>
            <el-icon class="is-loading" v-else>
              <svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg">
                <path
                  fill="currentColor"
                  d="M512 64a32 32 0 0 1 32 32v192a32 32 0 0 1-64 0V96a32 32 0 0 1 32-32zm0 640a32 32 0 0 1 32 32v192a32 32 0 1 1-64 0V736a32 32 0 0 1 32-32zm448-192a32 32 0 0 1-32 32H736a32 32 0 1 1 0-64h192a32 32 0 0 1 32 32zm-640 0a32 32 0 0 1-32 32H96a32 32 0 0 1 0-64h192a32 32 0 0 1 32 32z"
                />
              </svg>
            </el-icon>
            <span>{{ $t('@67CE7:切换') }}</span>
          </button>
          <button
            type="button"
            class="dialog-newtab-btn"
            @click="openNewTabGui()"
          >
            <span>{{ $t('@67CE7:使用新标签打开') }}</span>
          </button>
        </div>
      </div>
    </template>
  </CommonDialog>

  <!-- 目录浏览器弹窗 -->
  <!-- default-global-search / global-search-change：把弹窗里「全局」开关的选择写进
       ui.pickerGlobalSearch，下次打开（任意入口的弹窗）都按上次的选择开局，
       落盘由 configStore 里同名字段的 watch 负责 -->
  <FilePicker
    :visible="isBrowserDialogVisible"
    mode="directory"
    :theme="isDark ? 'dark' : 'light'"
    :locale="currentLocale"
    :default-global-search="configStore.ui.pickerGlobalSearch"
    @global-search-change="(active: boolean) => { configStore.ui.pickerGlobalSearch = active }"
    @close="isBrowserDialogVisible = false"
    @confirm="(paths: string[]) => { onBrowserSelect(paths[0]); isBrowserDialogVisible = false }"
  />
</template>

<style scoped>
/* 终端图标：与外层大号图标按钮的字形同档，避免混排时小一圈 */
.terminal-icon {
  width: var(--icon-glyph-size-lg);
  height: var(--icon-glyph-size-lg);
}

.directory-selector {
  width: 100%;
  display: flex;
  flex-direction: row;
  justify-content: space-between;
  align-items: center;
  border-radius: var(--radius-md);
  padding: 0px;
  gap: 10px;
  /* border: 1px solid var(--border-component);
  box-shadow: var(--shadow-sm); */
  flex-shrink: 0;
  transition: var(--transition-ui-base);
}

/* default 变体的 hover 底。加 :not() 是防呆：这条和下面的 --header 变体同特异性，
   写在前面，一旦 --header 那边漏写 background 就会被它接管（2026-10-05 出过一次）。 */
.directory-selector:not(.directory-selector--header):hover {
  background: var(--border-component);
}

/* 2026-10-05 二次反馈：静止态「不留阴影、不留底色」，hover 才浮起。
   它是全屏唯一带投影的浮起物，可服务的却是"把当前目录交给别的 app 打开"这类低频动作
   —— 静止时压一档阴影 + 一块实心底，视觉权重比它承载的动作大得多。
   2026-10-06 三次反馈（用户：「header 中间这块默认不用显示 border 了」）：
   **静止态连那圈 1px 细边也不留**（原话是"去掉底色后它是唯一的边界，再删就散架了"，
   实测它在 #fcfdfe 的顶栏底上渲染成 #f4f5f6 的一圈实线，在放大截图里很显眼）——
   边界改由 hover 承担：悬停时长出边框 + 阴影，静止时完全裸露在顶栏底色上。
   写法必须是 `1px solid transparent` 而**不是 `border: none`**：
     · hover 那条只改 `border-color` 就能让边"长出来"，不必再改 border-width；
     · 保留 1px 占位 → 悬停前后零布局跳动（写 none 会少 1px，整条胶囊宽度跟着变）。 */
.directory-selector--header {
  padding: 4px 10px;
  border-radius: var(--radius-xl);
  border: 1px solid transparent;
  background: transparent;
  box-shadow: none;
}

/* 目录名：不占额外空白，只在整条胶囊放不下时才被压缩省略。
   原来 min-width:0 + flex:1 会两头顶：有余量时右侧留一大片空白（换成固定
   min-width 也一样），空间不够时又被压成 "zen-gits…" —— 所以用 flex-grow:0
   让它按文字宽度走，靠 flex-shrink 在胶囊上限（App.vue .header-center 的
   max-width，已含本组件图标位的宽度）内自动省略。 */
.directory-selector--header .directory-display {
  flex: 0 1 auto;
  min-width: 72px;
}

/* hover：长边界 + 加阴影，**不加底色**。
   2026-10-06 起静止态不再留边（见上一条），所以这条是**唯一**让胶囊显形的地方：
   `border-color` 从 transparent 换成 --border-color，配合阴影"浮起"。
   上一轮这里是 --bg-hover（#f1f2f2），按反馈一并去掉 —— 底色在静止态已撤，
   hover 再补一块会变成"两个状态两套语言"。
   注意别把这条删掉：一旦漏写，它会落到前面那条
   `.directory-selector:not(.directory-selector--header):hover` 上的 --border-component，
   整条胶囊会突然变一块灰（2026-10-05 已经出过一次，所以这里显式写 background: transparent）。
   暗色下 dark-theme.scss 的 `[data-theme="dark"] .directory-selector:hover` 特异性更高且会铺
   rgba(255,255,255,.1) 的底，已在那条上加 :not() 把 --header 排除掉。 */
.directory-selector--header:hover {
  background: transparent;
  border-color: var(--border-color);
  box-shadow: var(--shadow-md);
}

.directory-selector--header .directory-display {
  font-size: var(--font-size-md);
}

.directory-selector--header .directory-actions {
  flex-shrink: 0;
  display: flex;
  align-items: center;
  gap: 4px;
  padding-left: 8px;
}

/* 小屏（≤1200px）：header 里的工具行整排收起。
   这排图标固定宽 ~628px（flex-shrink:0）。≤1440 顶栏改成左聚合网格后（见 App.vue
   「小屏适配」），1280 的笔记本上「logo + 目录胶囊 + 工具行 + 右区 + CPU/MEM」还能
   一行放下（实测工具行右缘到右区仍有 ~160px），所以收起阈值定在 1200。
   别按 1300 收：那会在 1280 上留下顶栏中间一大块空白，编辑器/终端入口也一起消失
   （用户 2026-10-17 反馈「上边什么都没了，空这么多」）。 */
@media (max-width: 1200px) {
  .directory-selector--header .directory-actions {
    display: none;
  }
}

/* 暗色不再单写一套：底色走 --surface-elevated、阴影走 --shadow-sm/md，
   两者都在 dark-theme.scss 里有覆盖（旧写法是两段硬编码 rgba，跟着主题走不了）。 */

.directory-display {
  flex: 1;
  min-width: 0;
  /* 图标 + 目录名一排：图标位固定、名字吃掉剩余宽度并在放不下时省略。
     省略号挂在 .directory-display__name 上（flex item 上的 text-overflow
     管不到按钮里的文本节点，加了图标后按钮不再只有一个文本节点）。 */
  display: flex;
  align-items: center;
  gap: 7px;
  padding-left: var(--spacing-base);
  font-family: 'Plus Jakarta Sans', sans-serif;
  font-size: var(--font-size-2xl);
  font-weight: 600;
  letter-spacing: var(--letter-spacing-tight, -0.4px);
  color: var(--color-text);
  cursor: pointer;
  border-radius: var(--radius-md);
  padding: 2px 8px;
  transition: background var(--transition-fast), color var(--transition-fast);
  /* 按钮重置:继承 div 视觉,但移除浏览器默认样式 */
  border: none;
  background: transparent;
  text-align: left;
  appearance: none;
}

/* 当前项目图标槽。有 favicon 时画 <img>，否则里面是文件夹字形 ——
   两种形态共用同一个槽尺寸，目录名左边缘因此完全对齐（与左栏项目行同一条约定）。 */
.directory-display__icon {
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 20px;
  height: 20px;
}
/* 图标本身铺满那个槽。contain 而非 cover：各家 favicon 长宽比不一，裁掉一边更难看；
   极淡的底兜住"深色字形 + 透明背景"的图标（深色主题下会整个糊掉）。 */
.directory-display__icon-img {
  width: 100%;
  height: 100%;
  object-fit: contain;
  border-radius: var(--radius-base);
  background: var(--bg-subtle);
  -webkit-user-drag: none;
}
/* 文件夹兜底字形比槽小一档：没有图标这件事本身该更轻，别撑满 20px。 */
.directory-display__icon-glyph {
  font-size: var(--font-size-md);
  color: var(--text-meta);
}
.directory-display__name {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.directory-display:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
}

.directory-display:hover {
  background: var(--tint-primary-10);
  color: var(--color-primary, var(--color-primary));
}

[data-theme="dark"] .directory-display:hover {
  background: rgba(96, 165, 250, 0.12);
  color: var(--color-primary-light);
}

/* 旧版 "当前目录不是Git仓库" 状态徽章样式已随 UI 调整移除(左侧 GitStatus 面板兜底) */

.claude-code-btn__icon {
  width: 22px;
  height: 22px;
  display: block;
  object-fit: contain;
  flex-shrink: 0;
  -webkit-user-drag: none;
}

/* 右键菜单触发器：包裹 IconButton，统一处理 contextmenu */
.claude-code-trigger {
  display: inline-flex;
  align-items: center;
}

/* 右键弹出的菜单（el-popover 内容） */
.claude-menu {
  margin: 0;
  padding: 4px 0;
  list-style: none;
  font-size: var(--font-size-sm, 13px);
  color: var(--text-primary);
}

/* 「打开模式」与「更新」之间的分隔线 */
.claude-menu__sep {
  height: 1px;
  margin: 4px 8px;
  background: var(--border-color-light, var(--border-color));
}

.claude-menu__item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  padding: 8px 12px;
  cursor: pointer;
  user-select: none;
  transition: background-color var(--transition-fast) ease;
}

.claude-menu__item:hover {
  background-color: var(--tint-primary-12);
}

.claude-menu__item:active {
  background-color: var(--tint-primary-18);
}

.claude-menu__label {
  font-weight: 500;
  color: var(--text-primary);
}

.claude-menu__hint {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  letter-spacing: 0.2px;
}

.claude-menu__item--accent .claude-menu__hint {
  color: var(--color-primary, var(--color-primary));
  font-weight: 600;
}

.claude-menu__item--danger .claude-menu__label {
  color: var(--text-primary);
  display: flex;
  align-items: center;
  gap: 6px;
}

.claude-menu__warn {
  color: var(--color-warning-dark);
  font-size: var(--font-size-mid);
  vertical-align: middle;
}

.claude-menu__item--danger .claude-menu__hint {
  color: var(--color-warning-dark);
  font-weight: 600;
}

/* ── "更多"菜单：收起未安装的工具 ──────────────────────────────────── */

/* 触发器容器：包住 IconButton，自己接管 click（见上面 template 的注释） */
.tools-more-trigger {
  display: inline-flex;
  align-items: center;
}

/* 箭头图标比其它工具图标小一档：Element Plus 的 ArrowDown 是实心粗箭头，
   按 large 的 22px 渲染会明显压过旁边的 svg-icon，缩到 18px 视觉才齐平 */
:deep(.tool-button--more) .tools-more__arrow {
  font-size: var(--font-size-md);
  transition: transform var(--transition-base) ease, color var(--transition-base) ease;
}

/* 菜单展开时箭头轻微上挑，给出"已展开"的额外反馈 */
:deep(.tool-button--more.is-active) .tools-more__arrow {
  transform: translateY(-1px);
}

.tools-more {
  padding: 2px 0;
}

.tools-more__title {
  padding: 4px 12px 6px;
  font-size: var(--font-size-xs);
  font-weight: 600;
  letter-spacing: 0.3px;
  color: var(--text-meta);
  text-transform: uppercase;
}

.tools-more__list {
  margin: 0;
  padding: 0;
  list-style: none;
  font-size: var(--font-size-sm, 13px);
  color: var(--text-primary);
}

.tools-more__item {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 0 4px;
  padding: 7px 10px;
  border-radius: var(--btn-radius-sm, 6px);
  cursor: pointer;
  user-select: none;
  transition: background-color var(--transition-fast) ease, color var(--transition-fast) ease;
}

.tools-more__item:hover,
.tools-more__item:focus-visible {
  background-color: var(--tint-primary-12);
  outline: none;
}

.tools-more__item:focus-visible {
  box-shadow: 0 0 0 2px var(--tint-primary-30);
}

.tools-more__item:active {
  background-color: var(--tint-primary-18);
}

.tools-more__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  transition: opacity var(--transition-fast) ease, filter var(--transition-fast) ease;
}

/* 只有「未安装」的工具降饱和度（和常驻按钮的 missing 态一致，暗示"点了去安装"）；
   被设置收进菜单、但本机其实装了的工具保持原色 —— 它和顶栏里的图标长得一样，
   灰掉会让人以为没装。 */
.tools-more__item.is-missing .tools-more__icon {
  opacity: 0.55;
  filter: grayscale(0.65);
}

.tools-more__item:hover .tools-more__icon,
.tools-more__item:focus-visible .tools-more__icon {
  opacity: 1;
  filter: grayscale(0);
}

.tools-more__icon :deep(svg) {
  width: 18px;
  height: 18px;
}

.tools-more__claude-icon {
  width: 18px;
  height: 18px;
  object-fit: contain;
  -webkit-user-drag: none;
}

.tools-more__label {
  flex: 1;
  font-weight: 500;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.tools-more__hint {
  flex-shrink: 0;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  transition: color var(--transition-fast) ease;
}

/* hover 时右侧提示变主色，从"状态描述"变成"可执行的动作" */
.tools-more__item:hover .tools-more__hint,
.tools-more__item:focus-visible .tools-more__hint {
  color: var(--color-primary, var(--color-primary));
}

/* 对话框样式（复用 App.vue 中样式） */
.directory-content {
  padding: var(--spacing-base) 0;
}

.form-label {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  
  font-weight: 500;
  color: var(--color-text-title);
}

.label-icon {
  font-size: var(--font-size-md);
  color: var(--color-gray-500);
}

.directory-input-group {
  width: 100%;
  display: flex;
  gap: var(--spacing-base);
  align-items: stretch;
}

.directory-input-group .modern-input {
  flex: 1;
}

.browse-btn {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 var(--spacing-lg);
  border: 1px solid var(--color-primary);
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--color-primary);
  font-size: var(--font-size-sm);
  font-weight: 500;
  cursor: pointer;
  transition: var(--transition-ui-base);
  white-space: nowrap;
  min-height: 40px;
}

.browse-btn:hover {
  background: var(--tint-primary-08);
}

.browse-btn:active {
  background: var(--tint-primary-16);
}

/* 常用目录列表(RecentDirectoriesList)在弹窗里贴着 form-item 左侧排布,
   卡片样式由组件自己负责,这里只负责"高度链":
   el-dialog__body(flex) → .directory-content → el-form → .form-item--dirs → 列表,
   逐层 flex:1 + min-height:0,让列表吃掉弹窗剩余高度,只有列表内部滚动
   (路径输入框和底部按钮始终可见,不会被长列表顶出视口) */
.recent-dirs-list {
  width: 100%;
}
.directory-content {
  display: flex;
  flex-direction: column;
  min-height: 0;
  flex: 1;
}
.directory-content :deep(.el-form) {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
}
/* 路径那一项的默认下边距(18px)在矮窗口下太浪费,收紧一点把高度让给列表 */
.directory-content :deep(.el-form-item:first-child) {
  margin-bottom: var(--spacing-sm);
}
/* label 在上、内容在下,内容再撑满剩余空间 */
.directory-content :deep(.form-item--dirs) {
  display: flex;
  flex-direction: column;
  flex: 1;
  min-height: 0;
  margin-bottom: 0;
}
/* Element Plus 的 .el-form-item__label 是 `flex: 0 0 auto` + inline-flex,
   在 label-position="top" 下这一列也只按内容宽度收缩 —— 于是 label 行
   里的 margin-left:auto 没有任何剩余空间可推,「刷新全部」会紧贴在"共 N 个"后面。
   要给它一个明确宽度,见下面 .form-label--dirs 那组规则里的说明。 */
.directory-content :deep(.form-item--dirs .el-form-item__content) {
  flex: 1;
  min-height: 0;
  min-width: 0;
  /* 关键:Element Plus 的 content 默认是横向 flex(row + wrap + align-items:center),
     子项高度会按内容撑开而不是被约束。必须改成纵向才吃得住剩余高度,
     否则列表会顶破弹窗 body 造成二级滚动条 */
  flex-direction: column;
  flex-wrap: nowrap;
  align-items: stretch;
}
/* label 右侧的总数提示(列表会滚动,标出总数避免"看到几个就以为只有几个") */
.form-label .label-count {
  margin-left: var(--spacing-base);
  font-size: var(--font-size-xs);
  font-weight: var(--font-weight-normal);
  color: var(--text-meta);
}
/* 常用目录这一行是"标题 + 总数 + 「刷新全部」":与最近项目面板的标题行同一版式
   (标题靠左、动作靠右)。label 行本身在 Element Plus 下只按内容宽度收缩,
   得先给它一个明确宽度,行内的 margin-left:auto 才有剩余空间可推 ——
   AI 解读栏回到卡片下方之后,这一行就是整宽了,按钮跟着卡片网格的右边界走。
   .label-count 用 margin-left 而不是靠 gap 顶开,所以这里也不能改成
   justify-content: flex-end —— 那会把"图标 + 常用目录"整组一起推到右边。 */
.directory-content :deep(.form-item--dirs .el-form-item__label) {
  width: 100%;
}
.form-label--dirs .form-label__refresh {
  margin-left: auto;
}

/* dialog-footer、footer-actions、dialog-cancel-btn、dialog-confirm-btn 基础样式已移至 @/styles/common.scss */

/* 未安装的工具仍保持可点击，仅降低饱和度并用小圆点提示“需要安装”。 */
:deep(.tool-button--missing) {
  position: relative;
  opacity: 0.52;
  filter: grayscale(0.65);
}

:deep(.tool-button--missing::after) {
  content: '';
  position: absolute;
  right: 5px;
  bottom: 5px;
  width: 5px;
  height: 5px;
  border: 1px solid var(--bg-container);
  border-radius: 50%;
  background: var(--el-color-warning);
}

:deep(.tool-button--missing:hover) {
  opacity: 0.85;
  filter: grayscale(0.2);
}

:deep(.tool-button--checking) {
  opacity: 0.68;
  animation: tool-checking-pulse 1.2s ease-in-out infinite alternate;
}

@keyframes tool-checking-pulse {
  from { opacity: 0.45; }
  to { opacity: 0.82; }
}

/* 加载动画 */
.is-loading {
  animation: rotating 2s linear infinite;
}

@keyframes rotating {
  from {
    transform: rotate(0deg);
  }
  to {
    transform: rotate(360deg);
  }
}

/* 自定义头像时，顶栏那个 g ai 按钮显示圆形小头像（没设头像时仍走 icon-class="g-ai" 的 svg）。
   尺寸跟邻居工具图标（--icon-glyph-size-lg = 24px）同一个光学档位：
   18px 放在 44px 的按钮里显得又小又空，用户反馈「像是里边又套了一圈」。 */
.g-ai-launch-avatar {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  object-fit: cover;
  display: block;
}
</style>
