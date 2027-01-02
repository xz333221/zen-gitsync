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
import { ref, onMounted, onBeforeUnmount, computed, watch, nextTick, defineAsyncComponent } from 'vue'
import { getFolderNameFromPath } from '@/utils/path'
// GitStatus 是首屏左侧主面板(默认 git 视图立即渲染),改静态 import:
// - 动态 import(defineAsyncComponent)会等到 App.vue 渲染到 <GitStatus> 时才发起 chunk 请求
// - GitStatus 依赖深(FileDiffViewer/FileTreeView/NpmScriptsPanel/多个 buttons),首次 transform 瀑布式,实测 23s+
// - 静态 import 让 vite 在 transform App.vue 时一次性解析整条依赖链,避免瀑布
import GitStatus from '@views/components/GitStatus.vue'
// 其余首屏组件保持异步:它们在非默认视图或次要位置,首次访问时才加载可接受
const CommitForm = defineAsyncComponent(() => import('@views/components/CommitForm.vue'))
const LogList = defineAsyncComponent(() => import('@views/components/LogList.vue'))
const RemoteRepoCard = defineAsyncComponent(() => import('@components/RemoteRepoCard.vue'))
const RemoteManagerDialog = defineAsyncComponent(() => import('@components/RemoteManagerDialog.vue'))
const AppVersionBadge = defineAsyncComponent(() => import('@components/AppVersionBadge.vue'))
const BranchSelector = defineAsyncComponent(() => import('@components/BranchSelector.vue'))
import DirectorySelector from '@components/DirectorySelector.vue'
import UserSettingsDialog from '@/components/GitGlobalSettingsDialog.vue'
import type { SettingsTab } from '@/components/GitGlobalSettingsDialog.vue'
import ActivityBar from '@/components/ActivityBar.vue'
import AppearanceMenu from '@/components/AppearanceMenu.vue'
import InstanceSwitcher from '@/components/InstanceSwitcher.vue'
import AppErrorBanner from '@/components/AppErrorBanner.vue'
import ServerClosedOverlay from '@/components/ServerClosedOverlay.vue'
import RecentDirectoriesList from '@/components/RecentDirectoriesList.vue'
// GitHub / Gitee 仓库列表面板(「远程仓库」视图的两个子 Tab,2026-11-25 从 Git 视图
// 顶部 Tab 行拆出 —— 账号级内容不属于任何项目,活动栏里给了独立公共入口)。
// 静态导入:只有切到对应子 Tab 才挂载,不占首屏请求;但它本身不大,不值得为它多开一个异步 chunk。
import RemoteReposList from '@/components/RemoteReposList.vue'
import ViewLoading from '@/components/ViewLoading.vue'
// 右下角 g ai 悬浮 dock：静态导入（常驻，与活动栏无关）；里面的 AgentView 自己懒加载
import AgentDock from '@/components/AgentDock.vue'
// 控制台视图:默认加载(静态导入),首屏即打包进 chunk,切过去无需等待。
import ConsoleView from '@views/ConsoleView.vue'
// 视图懒加载:首屏只下载 git 视图,其它视图切过去才请求 chunk。
// loadingComponent:chunk 下载期间显示的内联占位(轻量 spinner,非全屏遮罩)。
// delay:var(--transition-base) 后才显示 loading,避免本地秒加载时 loading 一闪而过造成抖动。
// KeepAlive 缓存命中(已加载过的视图再切回)时 defineAsyncComponent 同步 resolve,
// loadingComponent 不会显示 → 首次切有 loading,之后秒切。
const asyncOpts = {
  loadingComponent: ViewLoading,
  delay: 200,
  // timeout: 60_000  // 超时走 errorComponent,暂不配
}
// 编辑器 / 源码地图等视图延迟加载（首屏不下载）
const EditorView = defineAsyncComponent({ loader: () => import('@/views/EditorView.vue'), ...asyncOpts })
const SourceMapView = defineAsyncComponent({ loader: () => import('@views/SourceMapView.vue'), ...asyncOpts })
const WorkbenchView = defineAsyncComponent({ loader: () => import('@views/WorkbenchView.vue'), ...asyncOpts })
// g ai 板块（hub / full 的独立 tab；project 形态仍走右下角悬浮 dock）
const AgentView = defineAsyncComponent({ loader: () => import('@views/AgentView.vue'), ...asyncOpts })
const ProjectManagerView = defineAsyncComponent({ loader: () => import('@views/ProjectManagerView.vue'), ...asyncOpts })
const MonitorView = defineAsyncComponent({ loader: () => import('@views/MonitorView.vue'), ...asyncOpts })
const MindmapView = defineAsyncComponent({ loader: () => import('@views/MindmapView.vue'), ...asyncOpts })
import { ElConfigProvider, ElButton, ElTooltip, ElIcon } from 'element-plus'
import { TriangleAlert as WarningFilled } from 'kubai-icons-vue/line'
import logo from '@assets/logo.svg'
import { useGitStore } from '@stores/gitStore'
import { useConfigStore } from '@stores/configStore'
import { useEditorTabsStore } from '@stores/editorTabs'
import { useMindmapStore } from '@stores/mindmapStore'
import { useLocaleStore } from '@stores/localeStore'
import { useInstancesStore } from '@stores/instancesStore'
import { useToolsStore } from '@stores/toolsStore'
import { useMonitorStore } from '@stores/monitorStore'
import { useWorkbenchStatusStore } from '@stores/workbenchStatus'
import { useChatModelOverrideStore } from '@stores/chatModelOverride'
import { useNetworkStatus } from '@/composables/useNetworkStatus'
import { ALL_AI_CONTEXT_SECTIONS, refreshAiContext, refreshAiContextForView } from '@/composables/useAiContextSync'
import { useThemeObserver } from '@/composables/useThemeObserver'
import { useTaskNotifier } from '@/composables/useTaskNotifier'
import { useWorkbenchBadgeWatch } from '@/composables/useWorkbenchBadgeWatch'
import { notificationPermission, requestNotificationPermission } from '@/utils/taskNotify'
import { useServerLifecycle } from '@/composables/useServerLifecycle'
import { useAppRole } from '@/composables/useAppRole'
import { TOOL_DISPLAY_NAMES } from '@/composables/useDirectoryOpenActions'
import type { ToolId } from '@/stores/toolsStore'
import {
  HEADER_APPEARANCE_KEY,
  HEADER_INSTANCE_KEY,
  canToggleHeaderItem,
  isHeaderItemPinned,
  shouldRenderFooterProjectContent,
  toggleHeaderItemPinned,
} from '@/utils/headerPinned'
import { modelLogoUrlForModel, providerLogoUrlForBaseURL } from '@/utils/providerLogo'
import { buildMindmapAiNote } from '@/utils/mindmapAiNote'
import { resolveViewAfterDirectoryLoad } from '@/utils/initialView'

const configInfo = ref('')
// 添加组件实例类型
const gitStatusRef = ref<InstanceType<typeof GitStatus> | null>(null)

// 使用Git Store
const gitStore = useGitStore()
// 使用Config Store
const configStore = useConfigStore()
// 编辑器 tab 状态：右下角 g ai dock 在编辑器视图激活时，靠它附带当前文件上下文
const editorTabsStore = useEditorTabsStore()
// 思维导图视图：dock 也要能带上「当前打开的导图」作为上下文
const mindmapStore = useMindmapStore()
// 使用Locale Store
const localeStore = useLocaleStore()
// 使用实例注册 Store
const instancesStore = useInstancesStore()
const toolsStore = useToolsStore()
// 系统监控 Store：header 右侧常驻展示 CPU/内存
const monitorStore = useMonitorStore()
// header 系统监控轮询定时器（独立于 MonitorView，避免互相覆盖 timer）
const MONITOR_INTERVAL = 5000
let monitorTimer: number | null = null

function startHeaderMonitor() {
  stopHeaderMonitor()
  monitorStore.fetchSystem().catch(() => {})
  monitorTimer = window.setInterval(() => {
    monitorStore.fetchSystem().catch(() => {})
  }, MONITOR_INTERVAL)
}

function stopHeaderMonitor() {
  if (monitorTimer !== null) {
    window.clearInterval(monitorTimer)
    monitorTimer = null
  }
}

// 首屏门控完成后延迟启动后台探测的定时器（toolsStore 检测 / header CPU 监控）
let backgroundStartTimer: number | null = null

// 任务执行结束提示：独立订阅一条 workbench SSE（不依赖是否打开工作台视图），
// 只把「跑着 → 结束」的跃迁翻译成系统通知 / 应用内提示。
// 开关在 设置 → 通用设置 → 任务完成提示（默认开），每次事件实时读取。
const taskNotifier = useTaskNotifier()
// 左栏工作台角标的全局常驻数源（与是否打开过工作台视图解耦）
const workbenchBadgeWatch = useWorkbenchBadgeWatch()
// 工作台未读完成角标：由 useTaskNotifier 在任务跑完时累加，进制工作台即清零（见下方 watch）
const wbStatus = useWorkbenchStatusStore()

// 宿主服务端生命周期：检出服务端退出后尝试关标签页，关不掉则亮全屏遮罩。
// 判定/关页逻辑在 composable 内，这里只负责「已确认退出」后的收尾——
// 停掉全部轮询与 socket 重连，避免僵尸页面对已死端口无限重试。
// 注意：模板里访问对象嵌套 ref 不会自动解包，所以这里解构到顶层绑定。
const serverLifecycle = useServerLifecycle()
const { isServerGone: serverGone, serverGoneName } = serverLifecycle
watch(serverGone, (gone) => {
  if (!gone) return
  instancesStore.stop()
  toolsStore.stopPolling()
  stopHeaderMonitor()
  taskNotifier.stop()
  workbenchBadgeWatch.stop()
})

// ── 浏览器通知权限：首次用户手势时申请一次（2026-12-09 默认值改为开） ──
//
// 历史：2026-10-05 之前是"总开关默认开 + 页面内首次点击就申请"，用户反馈"每次开 GUI
// 都被弹授权框"，于是改成默认关、只在设置里拨开时申请（见设置页的
// onBrowserNotifyToggleChange）。2026-12-09 用户要求浏览器通知改回默认开启，于是两条
// 约束要同时成立：
//   · 不能在页面加载时申请 —— 那正是被投诉的形态；
//   · 不能只剩"设置里拨开"这一个入口 —— 默认开却没人拨，开关一直没权限，后台静默失效。
// 折中：等启动流程把配置读完（磁盘上的 false 会在这时覆盖初始值），挂**一次性**监听，
// 用户第一次 pointerdown / keydown 时申请，申请完立刻摘掉；权限已不是 default
// （授权过、或被拒过）就一个监听都不挂 —— 拒绝过的浏览器本来也不会再弹。
//
// 为什么必须落在手势里同步调用：浏览器只在用户手势里响应 requestPermission，
// 在定时器 / SSE 回调里调只会拿回 'default'，然后永久卡住（见 utils/taskNotify）。
function armNotifyPermissionPrompt() {
  if (typeof window === 'undefined') return
  // 到这一步才读开关：配置是异步加载的，太早读拿到的是初始值而不是磁盘上的值
  if (!configStore.notifyBrowserOnTaskDone) return
  if (notificationPermission() !== 'default') return

  let armed = true
  function onGesture() {
    if (!armed) return
    armed = false
    window.removeEventListener('pointerdown', onGesture, true)
    window.removeEventListener('keydown', onGesture, true)
    // 再判一次：这把开关可能在第一次点击之前就被关掉了（设置页首屏就能打开）
    if (!configStore.notifyBrowserOnTaskDone) return
    // ⚠️ 这里不能 await 任何东西，否则 requestPermission 掉出用户手势、直接拿回 default
    requestNotificationPermission().catch(() => {})
  }
  window.addEventListener('pointerdown', onGesture, true)
  window.addEventListener('keydown', onGesture, true)
}

// 添加初始化完成状态
const initCompleted = ref(false)
// 从 configStore 代理当前目录
const currentDirectory = computed(() => configStore.currentDirectory)

// 默认模型（设置里标了「默认」的那条）
const defaultModel = computed(() => configStore.models.find((m: any) => m.isDefault) ?? null)

// g ai 对话里模型被自动切换过（主模型失败 → 备用模型接手）时，底栏要跟着改成
// 「当前模型 xxx」—— 否则界面看着还是默认那个模型，用户根本不知道换了（2026-12-30 用户报）。
// 覆盖值由 AgentView 写（见 stores/chatModelOverride.ts），切会话 / 新建 / 手动改选后清掉。
const chatModelOverride = useChatModelOverrideStore()
/** 底栏实际显示的那条模型（有自动切换覆盖时优先） */
const footerModel = computed(() => {
  const o = chatModelOverride.override
  if (o) return { name: o.label, model: o.model, baseURL: o.baseURL || '' }
  return defaultModel.value
})
const defaultModelName = computed(() => {
  const m = footerModel.value
  if (!m) return ''
  return m.name || m.model
})

/**
 * 2026-12-31：底栏模型名显示用的**短名**。
 *
 * 背景：底栏中列只有 ~200px 宽，之前直接拿全名走 CSS ellipsis 截断，像
 * `deepseek-v4.1-flash-1214(百炼 Token Plan)` 会被切成 `deepseek-v4.1-flash-1214(百炼 Toke…`
 * —— 带半截括号的残名比单纯的长更难读。而且 g ai 输入框右下本来就有一个模型胶囊
 * （zen-ai-chat-ui 内置，宿主只能选「可下拉 / 只读牌」不能移除），底栏这处是**第二份**，
 * 更没必要把渠道名括号也摊出来。
 *
 * 处理：截断前先把尾部括号后缀（"(" / "（" 开始的部分，含中文全角括号）整段去掉，
 * 只留模型短名；全名放 title（hover 可见）与既有 aria-label（已是全名）。
 * 去完为空（整串就是括号）时退回原名，避免空标签。
 */
const defaultModelShortName = computed(() => {
  const full = defaultModelName.value
  if (!full) return ''
  const stripped = full.replace(/s*[（(].*$/, '').trim()
  return stripped || full
})

// 更新浏览器标签标题
function updateDocumentTitle() {
  const folderName = getFolderNameFromPath(currentDirectory.value)
  document.title = `${folderName} - Zen GitSync`
}

// 监听目录变化，更新标签标题
watch(currentDirectory, () => {
  updateDocumentTitle()
}, { immediate: true })

// 更新配置信息显示
function updateConfigInfo() {
  if (configStore.config) {
    configInfo.value = `${$t('@F13B4:默认提交信息: ')}${configStore.config.defaultCommitMessage}`
  }
}

// 加载当前目录信息
async function loadCurrentDirectory() {
  try {
    const responseDir = await fetch('/api/current_directory')
    const dirData = await responseDir.json()
    // iconUrl 与目录一起写进 store：顶栏目录选择器那枚「当前项目图标」读的就是它
    // （服务端已把地址归一好，没有图标时是 null → store 里落成空串 → 退回文件夹字形）
    configStore.setCurrentDirectory(dirData.directory || $t('@F13B4:未知目录'), dirData.iconUrl || '')
    return dirData
  } catch (error) {
    console.error('获取当前目录失败:', error)
    return { directory: $t('@F13B4:未知目录'), isGitRepo: false }
  }
}

onMounted(async () => {
  console.log($t('@F13B4:---------- 页面初始化开始 ----------'))

  // useThemeObserver 已在 setup() 同步建好观察者(初值从 DOM 读),无需在此再初始化

  // OPT-5: 启动全局网络监听(patch fetch + 监听 online/offline)
  useNetworkStatus().start()

  // 启动实例注册表轮询 + Socket.IO 监听
  instancesStore.start()

  // 注：本地工具检测(toolsStore.startPolling) 与 header CPU/内存监控(startHeaderMonitor)
  // 刻意延后到首屏门控完成之后（见 finally 的 backgroundStartTimer）：
  //   /api/check-tools 要探测 8+ 个 CLI 的 --version；header monitor 首调要拉起 PowerShell。
  //   和门控请求同时发出会抢事件循环/CPU（实测门控 0.9s → 3-6s）。
  //   检测完成前工具按钮仍显示（走安装引导），CPU/内存区等数据回来再出现（v-if overview）。

  // 启动任务结束提示的 SSE 订阅（同样全局常驻：任务跑完时用户多半不在工作台视图）
  taskNotifier.start()
  // 启动左栏工作台角标的全局常驻轮询（不依赖工作台视图是否打开过）
  workbenchBadgeWatch.start()

  try {
    // 目录信息与配置并行拉取：loadConfig 内部会等目录先落地再套用「按项目布局」（waitFor），
    // 所以把目录 Promise 传进去，两边的网络请求同时发出。
    const directoryPromise = loadCurrentDirectory()
    const configPromise = configStore.isLoaded
      ? Promise.resolve()
      : configStore.loadConfig(false, { waitFor: directoryPromise })

    const dirData = await directoryPromise

    // 确保配置已加载
    await configPromise

    // 更新配置信息显示
    updateConfigInfo()

    // 设置Git仓库状态
    gitStore.isGitRepo = dirData.isGitRepo === true
    gitStore.lastCheckedTime = Date.now()

    // 非 Git 仓库目录默认落到「文件空间」视图（仅 project 角色、且用户还没手动切过视图）
    const nextView = resolveViewAfterDirectoryLoad({
      role: appRole.value,
      isGitRepo: gitStore.isGitRepo,
      activeView: activeView.value,
    })
    if (nextView) activeView.value = nextView

    // Git 用户信息(user.name / user.email)是用户级/全局属性,与当前目录
    // 是否为 Git 仓库无关 —— 后端走 `git config user.name`(不带 --global),
    // 在非仓库目录也会按 local > global > system 层级 fallback 到全局值。
    // 之前它被锁在下面的 if (isGitRepo) 里,导致打开非 Git 仓库目录时
    // userName 永远停留在初始空串,右上角误报"未配置"。
    // 不 await:getUserInfo 自带 try/catch,让它与下面的仓库信息并行跑。
    gitStore.getUserInfo()

    // 只有是Git仓库的情况下才加载Git相关信息
    if (gitStore.isGitRepo) {
      // 并行获取所有Git信息，确保每个API只调用一次
      await Promise.all([
        gitStore.getCurrentBranch(true), // 强制获取当前分支（页面首次加载）
        gitStore.getAllBranches(),       // 获取所有分支
        gitStore.getRemoteUrl(),         // 获取远程仓库地址
        gitStore.fetchRemotes(),         // 获取全部远程仓库列表(多远程管理)
        gitStore.getBranchStatus(true)   // 强制获取分支状态（页面首次加载）
      ])

      // 启动时静默 git fetch --all,如有新提交则刷新右侧 log
      // 不阻塞初始化,失败也只是 warn,不影响主流程
      //
      // 延后 3s 触发:GitStatus 首屏会立刻调 git status --porcelain,
      // 如果 bootFetch 同步发起,git fetch --all 会占用仓库锁,导致 git status 阻塞 4s+。
      // 延后让首屏状态先加载完,fetch-all 再跑就不影响感知。
      setTimeout(() => {
        gitStore.bootFetch().catch(err => {
          console.warn('[App] 启动静默 fetch 异常(已忽略):', err)
        })
      }, 3000)
    }
    // 非 Git 仓库不再弹 ElMessage 提示:左侧 GitStatus 面板已经完整展示
    // "当前目录不是 Git 仓库 / 初始化并提交 / 打开其他目录",顶栏再飘一条
    // 同义 toast 只是重复噪音(顶栏旧的"非 Git 仓库"徽章此前已同理移除)。
  } catch (error) {
    console.error('初始化失败:', error)
  } finally {
    // 标记初始化完成
    initCompleted.value = true
    // 配置已经落地（磁盘上的 false 会覆盖默认值），这才轮到申请通知权限
    armNotifyPermissionPrompt()
    console.log($t('@F13B4:---------- 页面初始化完成 ----------'))

    // 首屏后台探测错峰启动：等主界面挂载、Git 视图首批数据请求发出后再开始，
    // 别和门控阶段抢资源（实测 /api/check-tools 并发能把门控从 0.9s 拖到 3s+）。
    backgroundStartTimer = window.setTimeout(() => {
      backgroundStartTimer = null
      toolsStore.startPolling()
      startHeaderMonitor()
    }, 1500)

    // g ai 上下文快照:首屏起来后全量刷一次。
    // 服务端自己在 listening 后 2s 也预热过一遍（server/index.js），这里是补第二次，
    // 覆盖"服务端一直没重启、只是刷新了页面"这种情况——那时服务端那份可能已经放了很久。
    // 延后 1s 错开首屏这一堆并发请求（GitStatus / 工具检测 / 实例轮询）。
    // 两次重复触发不会重复取数:同一板块的并发生成在服务端共享同一个 Promise。
    setTimeout(() => {
      refreshAiContext(ALL_AI_CONTEXT_SECTIONS)
    }, 1000)

    // 无论是否是Git仓库，都应该加载布局比例
    // 使用短延时确保DOM已完全渲染
    setTimeout(() => {
      loadLayoutRatios();
    }, 100);
  }
})

onBeforeUnmount(() => {
  // 清掉服务端生命周期检测的定时器/监听，保证 HMR 不残留
  serverLifecycle.resetAll()

  // 停止实例注册表轮询 + 断开 Socket.IO
  instancesStore.stop()

  if (backgroundStartTimer !== null) {
    window.clearTimeout(backgroundStartTimer)
    backgroundStartTimer = null
  }

  // 停止本地工具检测轮询
  toolsStore.stopPolling()

  // 停止 header CPU/内存监控轮询
  stopHeaderMonitor()

  // 断开任务结束提示的 SSE 订阅（停掉后不再自动重连）
  taskNotifier.stop()
  workbenchBadgeWatch.stop()

  // 主题 observer 由 useThemeObserver 自动清理

  // OPT-5: 卸载时还原 fetch 补丁,避免 HMR 时累积多次 patch
  useNetworkStatus().stop()
})

// 监听设置菜单的"重置布局"事件：把新比例立刻应用到 DOM
// 事件由 GitGlobalSettingsDialog.vue 的 onResetUiLayout 派发
function handleUiLayoutReset() {
  // configStore.ui.layout 已经被 resetUiLayout 改回默认值
  // 直接重读即可（loadLayoutRatios 内部已读 configStore.ui.layout）
  loadLayoutRatios()
}
window.addEventListener('ui-layout-reset', handleUiLayoutReset)
onBeforeUnmount(() => {
  window.removeEventListener('ui-layout-reset', handleUiLayoutReset)
})

// 监听 isGitRepo 变化:切换目录时 grid-template-rows 需要重算
// (非 Git 仓库时清空 inline style 让 CSS class 接管,回到 Git 仓库时按持久化比例重设)
watch(() => gitStore.isGitRepo, () => {
  // 等下一个 tick 让 v-show 切换完成,DOM 区域稳定后再读 inline style
  nextTick(() => loadLayoutRatios())
})

// 处理分支变更事件
function handleBranchChanged() {
  // 刷新Git状态
  if (gitStatusRef.value) {
    gitStatusRef.value.refreshStatus()
  }
}

// 活动视图切换
const activeView = ref<'git' | 'console' | 'editor' | 'source-map' | 'workbench' | 'remotes' | 'projects' | 'monitor' | 'mindmap' | 'agent'>('git')

// 运行角色：hub（跨机器常驻节点）只挂公共板块。
// 服务端在 hub 下不注册 exec / terminal / process 三条执行面路由，所以这里必须
// 把 3 个项目级 tab 收起来 + 把默认视图挪到 g ai（agent）—— 否则一开机就停在 git 视图，
// 而那个视图的数据全靠不存在的接口。hub 的默认板块不再是工作台。
// remotes（远程仓库）不在重定向名单里：账号级内容，hub 下本来就要用。
const { role: appRole } = useAppRole()
// useAppRole 首帧默认 'project'，接口回来后才切成 'hub'，且不导出「已就绪」标记。
// 若底栏直接跟 appRole 走，hub 会先挂载 BranchSelector / RemoteRepoCard 再卸载（触发一串 git 请求，
// 窗口拉高时还出现过图标/文字溢出）。这里自己确认一次角色，确认前不挂载项目底栏内容，
// 同时 .footer-left 保持固定高度，不会塌成 height: 0。超时/接口失败回落 project 不永久留白。
const footerRoleResolved = ref(false)
const footerResolvedRole = ref<string | null>(null)
const footerEffectiveRole = computed(() => footerResolvedRole.value ?? appRole.value)
const showFooterProjectContent = computed(() =>
  shouldRenderFooterProjectContent(footerEffectiveRole.value, footerRoleResolved.value),
)

async function resolveFooterRole() {
  const controller = new AbortController()
  const timeout = window.setTimeout(() => controller.abort(), 2000)
  try {
    const resp = await fetch('/api/app-role', { signal: controller.signal })
    const data = resp.ok ? await resp.json().catch(() => null) : null
    footerResolvedRole.value =
      data?.role === 'hub' || data?.role === 'full' ? data.role : 'project'
  } catch {
    footerResolvedRole.value = 'project'
  } finally {
    window.clearTimeout(timeout)
    footerRoleResolved.value = true
  }
}
void resolveFooterRole()

// ── 顶栏右侧区右键：固定显示自定义菜单 ─────────────────────────────
// 状态存在 config.ui.headerToolsHidden：
//   '__instance' / '__appearance' 是特殊键（DirectorySelector 只按 ToolId 查表，不会受影响）；
//   其余是真实 ToolId。每次写新数组引用，触发 configStore 已有的落盘 watch。
// 「用户设置」不提供隐藏项，底部固定提示保留原因。
const headerMenuVisible = ref(false)
const headerMenuX = ref(0)
const headerMenuY = ref(0)
const headerMenuRef = ref<HTMLElement | null>(null)

const headerToolPinItems = (Object.keys(TOOL_DISPLAY_NAMES) as ToolId[]).map((id) => ({
  id: id as string,
  name: TOOL_DISPLAY_NAMES[id],
}))

function isHeaderPinChecked(key: string): boolean {
  return isHeaderItemPinned(configStore.ui.headerToolsHidden, key)
}

function toggleHeaderPin(key: string) {
  if (!canToggleHeaderItem(key)) return
  configStore.ui.headerToolsHidden = toggleHeaderItemPinned(configStore.ui.headerToolsHidden, key)
}

function onHeaderPinKeydown(event: KeyboardEvent, key: string) {
  if (event.key === 'Enter' || event.key === ' ') {
    event.preventDefault()
    toggleHeaderPin(key)
  }
}

function closeHeaderContextMenu() {
  headerMenuVisible.value = false
}

function onHeaderMenuDocMouseDown(event: MouseEvent) {
  const el = headerMenuRef.value
  if (el && event.target instanceof Node && el.contains(event.target)) return
  closeHeaderContextMenu()
}

function onHeaderMenuDocContextMenu(event: MouseEvent) {
  const el = headerMenuRef.value
  if (el && event.target instanceof Node && el.contains(event.target)) {
    event.preventDefault()
    return
  }
  closeHeaderContextMenu()
}

function onHeaderMenuDocKeydown(event: KeyboardEvent) {
  if (event.key === 'Escape') closeHeaderContextMenu()
}

function onHeaderMenuWindowScroll(event: Event) {
  const el = headerMenuRef.value
  if (el && event.target instanceof Node && el.contains(event.target)) return
  closeHeaderContextMenu()
}

function bindHeaderMenuListeners(bind: boolean) {
  const fn = bind ? 'addEventListener' : 'removeEventListener'
  // 处理器参数是具体事件类型（MouseEvent / KeyboardEvent），DOM 的 addEventListener 签名
  // 只认 EventListener —— 断言一下，省得 TS2345（运行时行为不变）
  document[fn]('mousedown', onHeaderMenuDocMouseDown as EventListener, true)
  document[fn]('contextmenu', onHeaderMenuDocContextMenu as EventListener, true)
  document[fn]('keydown', onHeaderMenuDocKeydown as EventListener, true)
  document[fn]('scroll', onHeaderMenuWindowScroll, true)
  window[fn]('resize', closeHeaderContextMenu)
  window[fn]('blur', closeHeaderContextMenu)
}

watch(headerMenuVisible, (visible) => bindHeaderMenuListeners(visible))
onBeforeUnmount(() => bindHeaderMenuListeners(false))

async function openHeaderContextMenu(event: MouseEvent) {
  headerMenuX.value = event.clientX
  headerMenuY.value = event.clientY
  headerMenuVisible.value = true
  await nextTick()
  const el = headerMenuRef.value
  if (!el) return
  const margin = 8
  const w = el.offsetWidth || 248
  const h = el.offsetHeight || 420
  headerMenuX.value = Math.max(margin, Math.min(event.clientX, window.innerWidth - w - margin))
  headerMenuY.value = Math.max(margin, Math.min(event.clientY, window.innerHeight - h - margin))
}

watch(appRole, (r) => {
  if (r !== 'hub') return
  if (['git', 'console', 'editor', 'source-map'].includes(activeView.value)) {
    activeView.value = 'agent'
  }
}, { immediate: true })

// 右下角 g ai dock 的「当前文件」上下文：只在编辑器视图激活时带上
// （EditorView 把激活文件同步进 editorTabsStore，见那边的 watch）
const dockContextFile = computed(() => {
  if (activeView.value === 'editor' && editorTabsStore.activeFilePath) {
    return { path: editorTabsStore.activeFilePath, name: editorTabsStore.activeFileName }
  }
  // 思维导图视图：同样把「当前打开的导图」作为上下文带出去（用户 2026-10-25
  // 反馈「点击思维导图文件后没有默认引用」）。导图文件常在项目根之外，
  // 所以文本说明（dockContextNote）才是可靠通道，路径连同说明一起注入。
  if (activeView.value === 'mindmap' && mindmapStore.current?.path) {
    const p = mindmapStore.current.path
    return { path: p, name: p.split(/[\\/]/).pop() || p }
  }
  return null
})

/** dock 的补充上下文说明：只有思维导图视图需要（编辑器那条靠 openFilePath 就够）。 */
const dockContextNote = computed(() => {
  if (activeView.value !== 'mindmap') return undefined
  return buildMindmapAiNote(mindmapStore.current?.path, localeStore.currentLocale)
})

// 「远程仓库」视图内的两个子 Tab:
//   github → GitHub 账号下的仓库列表(需要 gh)
//   gitee  → Gitee 账号下的仓库列表(需要 @gitee/gitee-cli)
// 默认停在 GitHub。只有切到对应子 Tab 才会挂载 RemoteReposList(v-if),
// 也就不会在启动时白跑一次 gh / gitee 的检测与联网请求。
type RemotesTab = 'github' | 'gitee'
const remotesTab = ref<RemotesTab>('github')
const REMOTES_TABS: Array<{ id: RemotesTab; labelKey: string }> = [
  { id: 'github', labelKey: '@F13B4:GitHub 仓库' },
  { id: 'gitee', labelKey: '@F13B4:Gitee 仓库' },
]

// 待编辑器打开的文件路径(由文件差异页"在编辑器中打开"按钮触发)。
// 设到这而不是直接 emit:EditorView 是 async 组件,activeView 切到 editor 后才挂载,
// 事件可能比挂载先到。把路径存到这里,EditorView 通过 prop 接收并在变化时 openFile。
const pendingEditorFilePath = ref<string | null>(null)

// 切换到 Git 视图时静默刷新状态（与窗口焦点/标签页可见时一致）
watch(activeView, (view) => {
  if (view === 'git') {
    // 同一个入口（内部含 isGitRepo 守卫 + 状态变化比对），别在这里另写一份
    void gitStore.refreshStatusOnFocus()
  }
  // 切到工作台就算「看过了」：清掉左栏工作台图标上的未读完成角标（2026-12-31）
  if (view === 'workbench') wbStatus.clearDoneUnseen()
})

// 人已经盯着工作台时跑完的任务不该再点亮未读角标：计数一变就当场清掉
watch(() => wbStatus.doneUnseenCount, () => {
  if (activeView.value === 'workbench') wbStatus.clearDoneUnseen()
})

// 面板切换 → 让服务端把 g ai 上下文里对应的板块刷一遍。
//
// 放在 App.vue 而不是各子 View 里：七个面板的"我在看哪一块"只有这里看得全，
// 而且 App.vue 是常驻的，子 View 是 v-if 懒挂载/KeepAlive——挂在子 View 的
// onActivated 上会漏掉"首次挂载"和"从 Git 视图切回智能体"这两条路径。
//
// 不 await、不 loading、失败无感：它只影响模型看到的东西，与界面无关（见 composable 头注释）。
// git 视图没有子 Tab 了(仓库列表已拆到 remotes 视图),固定刷 git 板块;
// remotes 视图的两个子 Tab 对应的板块完全不同,按子 Tab 查表。
watch([activeView, remotesTab], ([view, tab]) => {
  refreshAiContextForView(view, tab)
})

// 监听文件差异页"在编辑器中打开"事件 → 切到编辑器视图 + 把路径给 EditorView
// 用 setTimeout 清空 prop,让 EditorView 的 watcher 触发一次后状态可重置
// (用户再次点击同一个文件也能重新打开,而不是被 prop 同值短路)。
const pendingEditorTimer: { value: number | null } = { value: null }
function handleOpenFileInEditor(e: Event) {
  const detail = (e as CustomEvent<{ filePath: string }>).detail
  console.log('[debug-open-in-editor] App.vue handleOpenFileInEditor fired, detail=', detail)
  if (!detail?.filePath) return
  pendingEditorFilePath.value = detail.filePath
  activeView.value = 'editor'
  console.log('[debug-open-in-editor] App.vue set pendingEditorFilePath=', detail.filePath, 'activeView=editor')
  if (pendingEditorTimer.value !== null) {
    clearTimeout(pendingEditorTimer.value)
  }
  pendingEditorTimer.value = window.setTimeout(() => {
    pendingEditorFilePath.value = null
    pendingEditorTimer.value = null
  }, 500)
}
window.addEventListener('zen-gitsync:open-file-in-editor', handleOpenFileInEditor)
onBeforeUnmount(() => {
  window.removeEventListener('zen-gitsync:open-file-in-editor', handleOpenFileInEditor)
})

// 用户设置对话框
const userSettingsDialogVisible = ref(false)
/** 打开 dialog 时要跳转的目标 tab（外部入口控制） */
const userSettingsInitialTab = ref<SettingsTab | undefined>(undefined)

function openUserSettingsDialog(tab?: SettingsTab) {
  userSettingsInitialTab.value = tab ?? 'general'
  userSettingsDialogVisible.value = true
}

// 底栏服务商标志按实际生效的明暗主题选择。
const { theme: resolvedTheme } = useThemeObserver()

// 底栏「默认模型」前面的服务商 logo：按模型的 baseURL 认服务商，跟
// 「设置 → AI 模型配置」里接口地址输入框左侧那颗是同一套图标（见 @/utils/providerLogo）
const defaultModelLogo = computed(() =>
  providerLogoUrlForBaseURL(footerModel.value?.baseURL, resolvedTheme.value)
)
// 右下角模型家族小标：先按显示名认，认不出再按真实模型名认
const defaultModelFamilyLogo = computed(() => {
  const m = footerModel.value
  if (!m) return ''
  return modelLogoUrlForModel(m.name, m.baseURL, resolvedTheme.value)
    || modelLogoUrlForModel(m.model, m.baseURL, resolvedTheme.value)
})

// CDN 上认不出的服务商 / 模型家族（图 404）就把对应图标藏掉，别留个破图图标
function hideBrokenLogo(e: Event) {
  const el = e.target as HTMLElement | null
  if (!el) return
  const badge = el.closest('.footer-model-hint__badge') as HTMLElement | null
  if (badge) badge.style.display = 'none'
  else el.style.display = 'none'
}

// ── header 系统监控指示器辅助函数 ───────────────────────────────────────
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  // 数字部分走 Intl，保证小数位与千分位跟随运行环境语言（不手写格式化）
  const formatted = new Intl.NumberFormat(undefined, {
    maximumFractionDigits: i === 0 ? 0 : 1,
  }).format(v)
  return `${formatted} ${units[i]}`
}

/**
 * 顶栏 CPU/MEM 告警指示器（见模板 .header-monitor）。
 *
 * 演进：2026-12-31 从「两行数字 + 两条进度条」收成两颗 8px 小圆点；
 * 2027-01-02 用户反馈「置灰的话就可以不用展示了」—— 常态（两颗都是中性灰）
 * 连点带字整块不渲染、不占位，顶栏右侧只剩实例切换器 / 外观 / 用户卡；
 * 只有 CPU 或内存真的高了（≥80%）才把**那一颗**（warn 琥珀 / danger 红）
 * 连同百分比读数显示出来，hover 给完整详情，点击跳到系统监控视图。
 * 负载回落（<80%）后自动消失。
 *
 * 阈值口径：≥90% 红（--role-error-bar / --color-danger-dark），
 * ≥80% 琥珀（--role-active-bar / --color-warning-dark），其余不显示。
 * 颜色仍走 --role-*-bar（实心点，不继承文字对比度预算）与 --color-*-dark
 * （主题翻转档，浅色=深档、暗色=亮档），与 docs/ui-audit/README.md 第四轮一致。
 */
const MONITOR_HIGH_THRESHOLD = 80
const MONITOR_DANGER_THRESHOLD = 90

type MonitorLevel = 'warn' | 'danger'

function monitorLevel(percent: number): MonitorLevel | null {
  if (percent >= MONITOR_DANGER_THRESHOLD) return 'danger'
  if (percent >= MONITOR_HIGH_THRESHOLD) return 'warn'
  return null
}

/** 圆点填充色：正常态返回空对象，交给 CSS 的中性灰 */
function monitorDotStyle(percent: number): Record<string, string> {
  const level = monitorLevel(percent)
  if (level === 'danger') return { background: 'var(--role-error-bar)' }
  if (level === 'warn') return { background: 'var(--role-active-bar)' }
  return {}
}

/** 高负载时展开的那截百分比数字的颜色（颜色走主题翻转档 --color-*-dark） */
function monitorValueStyle(percent: number): Record<string, string> {
  const level = monitorLevel(percent)
  if (level === 'danger') return { color: 'var(--color-danger-dark)' }
  if (level === 'warn') return { color: 'var(--color-warning-dark)' }
  return {}
}

const monitorCpuPercent = computed(() => monitorStore.overview?.cpu.usage ?? 0)
const monitorMemPercent = computed(() => monitorStore.overview?.memory.usagePercent ?? 0)
const monitorCpuLevel = computed(() => monitorLevel(monitorCpuPercent.value))
const monitorMemLevel = computed(() => monitorLevel(monitorMemPercent.value))
const monitorHighLoad = computed(() => !!monitorCpuLevel.value || !!monitorMemLevel.value)
/** 告警按钮的无障碍名字：出现时带 CPU / 内存读数（读屏用户不用 hover 就能听到水位） */
const headerMonitorAriaLabel = computed(() => {
  const o = monitorStore.overview
  if (!o) return $t('@MONITOR:系统监控')
  return `${$t('@MONITOR:系统监控')}: CPU ${o.cpu.usage.toFixed(0)}% · ${$t('@MONITOR:内存占用')} ${o.memory.usagePercent.toFixed(0)}%`
})

// 添加分隔条相关逻辑
// Git 视图现为 2 列布局:左 GitStatus | v-resizer | 右(上 commit-form / 下 log-list)
// 右侧上下之间原本还有一条可拖拽的 h-resizer;已移除 —— 上方按内容自适应
// (展开「正文及页脚」时自然变高),下方提交历史吃掉剩余高度,不再有分隔线。
// 原 v-resizer-2(中间列 | log-list)随 3 列布局一起移除。
let isVResizing = false;       // 竖分隔条（GitStatus | 右侧列）
let initialX = 0;
let initialGridTemplateColumns = '';
// RAF 节流:把最近一次 mousemove 的 event 缓存下来,RAF 回调里读取
let lastMouseEvent: MouseEvent | null = null;
// 竖分隔条的 RAF id,stopVResize 时取消未触发的回调
let vResizeRafId: number | null = null

// 保存布局比例到 configStore（持久化到 ~/.zen-gitsync/config.json 的 ui.layout 字段）
// 2 列布局:只存 leftRatio(GitStatus 占比)。
// topRatio/midRatio/rightRatio 是旧布局的遗留字段,这里用 spread 保留旧值,
// 不再更新——避免给已存配置的用户制造类型迁移负担(字段在 UiLayout 中保留,无害)。
function saveLayoutRatios() {
  const gridLayout = document.querySelector('.grid-layout') as HTMLElement;
  if (!gridLayout) return;
  // 非 Git 仓库:右侧只有一块面板,没有左右分栏比例可存
  if (!gitStore.isGitRepo) return;

  const columns = getComputedStyle(gridLayout).gridTemplateColumns.split(' ');

  if (columns.length >= 3) {
    // 解析两列区域比例(列 0 = 左, 列 2 = 右; 列 1 是 4px 分隔条)
    const leftColWidth = parseFloat(columns[0]);
    const rightColWidth = parseFloat(columns[2]);
    const totalWidth = leftColWidth + rightColWidth;

    const leftRatio = leftColWidth / totalWidth;

    configStore.ui.layout = { ...configStore.ui.layout, leftRatio };

    console.log(`${$t('@F13B4:布局比例已保存 - 左侧: ')}${(leftRatio * 100).toFixed(0)}%`);
  }
}

// 加载布局比例（从 configStore.ui.layout 读取）
// 2 列布局:只应用 leftRatio(左 GitStatus)。
// 右侧上下高度不在这里管:上 commit-form 是 auto 行(内容多高就多高),
// 下 log-list 是 1fr(吃掉剩余) —— 见 .grid-layout 的 grid-template-rows。
// 旧 3 列配置里的 midRatio/rightRatio/topRatio 不再使用,忽略即可。
function loadLayoutRatios() {
  const gridLayout = document.querySelector('.grid-layout') as HTMLElement;
  if (!gridLayout) return;

  // 非 Git 仓库:右侧只保留 RecentDirectoriesList 一块,不套左右分栏比例
  // (`.grid-layout--no-bottom` 用 !important 把列比例钉死)
  if (gitStore.isGitRepo) {
    const layout = configStore.ui.layout;
    const savedLeftRatio = Number.isFinite(layout?.leftRatio) ? layout.leftRatio : null;

    // 应用两列区域比例(左 | 4px | 右),默认 左 25% : 右 75%
    gridLayout.style.gridTemplateColumns = savedLeftRatio != null
      ? `${savedLeftRatio}fr 4px ${1 - savedLeftRatio}fr`
      : "0.25fr 4px 0.75fr";
  }

  // 刷新给竖分隔条 aria-valuenow 用的百分比
  refreshGridLeftPercent();
}

/** 读取当前 grid 的两列宽度比(供 v-resizer 的 aria-valuenow 显示) */
function readLeftPercent(): number {
  const gridLayout = document.querySelector('.grid-layout') as HTMLElement | null;
  if (!gridLayout) return 25;
  const cols = getComputedStyle(gridLayout).gridTemplateColumns.split(' ')
  const leftW = parseFloat(cols[0] ?? '0')
  const rightW = parseFloat(cols[2] ?? '0')
  const totalW = leftW + rightW || 1
  return Math.round((leftW / totalW) * 100)
}

const gridLeftPercent = ref(25)

function refreshGridLeftPercent() {
  gridLeftPercent.value = readLeftPercent()
}

/** 键盘方向键调整:复用拖拽逻辑,只是不进入 isVResizing 状态 */
// 2 列布局:只调 左 | 右 的比例,不再有中间列分配。
function nudgeV(deltaPercent: number) {
  const gridLayout = document.querySelector('.grid-layout') as HTMLElement | null
  if (!gridLayout) return
  const cols = getComputedStyle(gridLayout).gridTemplateColumns.split(' ')
  if (cols.length < 3) return
  const leftW = parseFloat(cols[0])
  const rightW = parseFloat(cols[2])
  const total = leftW + rightW || 1
  let newLeft = (leftW / total) * 100 + deltaPercent
  newLeft = Math.min(40, Math.max(8, newLeft))
  gridLayout.style.gridTemplateColumns = `${newLeft}fr 4px ${100 - newLeft}fr`
  refreshGridLeftPercent()
  saveLayoutRatios()
}

// 第一条竖分隔条拖拽（调整 GitStatus 与 右侧列 的比例）
// RAF 节流:把 mousemove 60 fps 合并到显示器刷新率(~16ms),避免 60×3=180 次/秒 style mutation
function scheduleVResize(event: MouseEvent) {
  lastMouseEvent = event
  if (vResizeRafId !== null) return
  vResizeRafId = requestAnimationFrame(() => {
    vResizeRafId = null
    handleVResize()
  })
}

function startVResize(event: MouseEvent) {
  isVResizing = true;
  initialX = event.clientX;

  const gridLayout = document.querySelector('.grid-layout') as HTMLElement;
  initialGridTemplateColumns = getComputedStyle(gridLayout).gridTemplateColumns;

  document.getElementById('v-resizer')?.classList.add('active');
  document.addEventListener('mousemove', scheduleVResize);
  document.addEventListener('mouseup', stopVResize);
  event.preventDefault();
}

function handleVResize() {
  if (!isVResizing) return;
  // 用最近一次 mousemove 的 clientX,避免 RAF 期间坐标漂移
  const event = lastMouseEvent
  if (!event) return;

  const gridLayout = document.querySelector('.grid-layout') as HTMLElement;
  const delta = event.clientX - initialX;
  const columns = initialGridTemplateColumns.split(' ');

  // 2 列布局:列 0 = 左, 列 2 = 右(列 1 是 4px 分隔条)
  if (columns.length >= 3) {
    const leftColWidth = parseFloat(columns[0]);
    const rightColWidth = parseFloat(columns[2]);
    const totalWidth = leftColWidth + rightColWidth;

    const newLeftRatio = (leftColWidth + delta / gridLayout.clientWidth * totalWidth) / totalWidth;

    const minLeftRatio = 0.08;
    const maxLeftRatio = 0.4;

    if (newLeftRatio < minLeftRatio) {
      gridLayout.style.gridTemplateColumns = `${minLeftRatio}fr 4px ${1 - minLeftRatio}fr`;
    } else if (newLeftRatio > maxLeftRatio) {
      gridLayout.style.gridTemplateColumns = `${maxLeftRatio}fr 4px ${1 - maxLeftRatio}fr`;
    } else {
      gridLayout.style.gridTemplateColumns = `${newLeftRatio}fr 4px ${1 - newLeftRatio}fr`;
    }
  }
}

function stopVResize() {
  isVResizing = false;

  document.getElementById('v-resizer')?.classList.remove('active');

  if (vResizeRafId !== null) { cancelAnimationFrame(vResizeRafId); vResizeRafId = null }
  document.removeEventListener('mousemove', scheduleVResize);
  document.removeEventListener('mouseup', stopVResize);

  saveLayoutRatios();
}

// 目录切换逻辑已移到 DirectorySelector 组件内部
</script>

<template>
  <el-config-provider :locale="localeStore.elementPlusLocale">
  <!-- OPT-5: 全局网络错误横幅(header 下方置顶,不影响主区布局) -->
  <!-- 跳过导航:键盘用户第一次 Tab 就能直达主内容(WCAG 2.4.1) -->
  <a class="skip-link" href="#main-content">{{ $t('@F13B4:跳到主内容') }}</a>
  <AppErrorBanner />
  <!-- 宿主服务端已退出：关闭标签页失败时的全屏兜底遮罩 -->
  <ServerClosedOverlay :visible="serverGone" :name="serverGoneName" />
  <header class="main-header app-header">
    <div class="header-left">
      <a href="https://zen-gitsync.flowdash.cn/" target="_blank" rel="noopener" class="header-brand-link" aria-label="Zen GitSync 官网">
        <img :src="logo" alt="Zen GitSync Logo" class="logo" width="32" height="32" />
        <h1>Zen <span>GitSync</span></h1>
      </a>
    </div>
    <!-- hub（5599）没有"当前项目"这个概念：目录胶囊 + 「用工具打开这个目录」那一排按钮
         描述的都是 hub 进程自己的 cwd（通常就是用户主目录），点开只会把用户引到一个
         没有意义的工作目录。占位 div 保留 —— 顶栏是三列 grid，抽掉中间那格会让右侧
         状态区整个跑到中间来；这里只把内容摘掉。 -->
    <div class="header-center">
      <DirectorySelector v-if="appRole !== 'hub'" variant="header" />
    </div>
    <div class="header-info" @contextmenu.prevent="openHeaderContextMenu">
      <!-- 实例切换器：显示所有运行中的 GUI 项目 -->
      <InstanceSwitcher v-if="!configStore.ui.headerToolsHidden.includes('__instance')" />
      <!-- 注：命令历史 / Git 操作两个低频入口已收回 Git 视图（2026-12-24 用户反馈
           "基本不怎么用，不用放 header"）：Git 操作挂回 GitStatus 头部右侧，命令历史
           收进 Git 操作抽屉顶部。它们仍不在自动收起的提交表单里，工作区干净时也有入口。 -->
      <AppearanceMenu v-if="!configStore.ui.headerToolsHidden.includes('__appearance')" />
      <!-- 系统监控告警指示器：常态（CPU / 内存都 <80%）整块不渲染、不占位
           （2027-01-02 用户反馈：置灰的就不用展示了）；只有负载真的高了才把
           高负载的那一颗（≥80% 琥珀 / ≥90% 红）连百分比读数显示出来，
           hover 的 tooltip 给完整详情（CPU 型号/核数/内存/空闲），点击跳系统监控视图。 -->
      <div v-if="monitorStore.overview && monitorHighLoad" class="header-monitor">
        <el-tooltip placement="bottom" effect="dark" :show-after="200">
          <template #content>
            <div class="header-monitor__tooltip">
              <div>CPU: {{ monitorStore.overview.cpu.model }}</div>
              <div>{{ monitorStore.overview.cpu.cores }} {{ $t('@MONITOR:核心') }} · {{ monitorStore.overview.cpu.usage.toFixed(1) }}%</div>
              <div>内存: {{ formatBytes(monitorStore.overview.memory.used) }} / {{ formatBytes(monitorStore.overview.memory.total) }}</div>
              <div>空闲: {{ formatBytes(monitorStore.overview.memory.free) }}</div>
            </div>
          </template>
          <button
            type="button"
            class="header-monitor__button is-high-load"
            :aria-label="headerMonitorAriaLabel"
            @click="activeView = 'monitor'"
          >
            <span
              v-if="monitorCpuLevel"
              class="header-monitor__item header-monitor__item--cpu"
              :class="`is-${monitorCpuLevel}`"
            >
              <span class="header-monitor__dot" :style="monitorDotStyle(monitorCpuPercent)" aria-hidden="true"></span>
              <span class="header-monitor__label">CPU</span>
              <span class="header-monitor__value" :style="monitorValueStyle(monitorCpuPercent)">{{ monitorCpuPercent.toFixed(0) }}%</span>
            </span>
            <span
              v-if="monitorMemLevel"
              class="header-monitor__item header-monitor__item--mem"
              :class="`is-${monitorMemLevel}`"
            >
              <span class="header-monitor__dot" :style="monitorDotStyle(monitorMemPercent)" aria-hidden="true"></span>
              <span class="header-monitor__label">MEM</span>
              <span class="header-monitor__value" :style="monitorValueStyle(monitorMemPercent)">{{ monitorMemPercent.toFixed(0) }}%</span>
            </span>
          </button>
        </el-tooltip>
      </div>
      <!-- 用户信息 -->
      <div id="user-info" class="user-info-card">
        <template v-if="gitStore.userName">
          <el-tooltip :content="gitStore.userEmail || gitStore.userName" placement="bottom" effect="dark" :show-after="200">
            <span class="user-name">{{ gitStore.userName }}</span>
          </el-tooltip>
        </template>
        <template v-else>
          <span class="user-label">{{ $t('@F13B4:用户: ') }}</span>
          <span class="user-warning">{{ $t('@F13B4:未配置') }}</span>
        </template>
        <el-tooltip :content="$t('@F13B4:用户设置')" placement="bottom" effect="dark" :show-after="200">
          <button class="modern-btn btn-icon-28" :aria-label="$t('@F13B4:用户设置')" @click="openUserSettingsDialog()">
            <el-icon class="btn-icon" aria-hidden="true">
              <!-- settings.svg（Tabler icons，MIT） -->
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37c1 .608 2.296.07 2.572-1.065" />
                <path d="M9 12a3 3 0 1 0 6 0a3 3 0 0 0-6 0" />
              </svg>
            </el-icon>
          </button>
        </el-tooltip>
      </div>
    </div>
  </header>

  <div v-if="configStore.hasConfigLoadError" class="config-broken-banner" role="alert" aria-live="polite">
    <div class="banner-left">
      <el-icon class="banner-icon" aria-hidden="true"><WarningFilled /></el-icon>
      <div class="banner-text">
        <span class="banner-title">{{ $t('@CFGERR:系统配置文件有问题') }}</span>
        <el-tooltip
          v-if="configStore.configLoadError"
          :content="configStore.configLoadError"
          placement="bottom"
          effect="dark"
          :show-after="200"
        >
          <span class="banner-detail">{{ $t('@CFGERR:查看原因') }}</span>
        </el-tooltip>
        <span v-if="configStore.configFilePath" class="banner-path">{{ configStore.configFilePath }}</span>
      </div>
    </div>
    <div class="banner-actions">
      <el-button size="small" type="warning" @click="configStore.openSystemConfigFile()">
        {{ $t('@CFGERR:打开系统配置文件') }}
      </el-button>
    </div>
  </div>

  <main id="main-content" tabindex="-1" class="main-container" :style="{ top: configStore.hasConfigLoadError ? '104px' : '64px' }">
    <div v-if="!initCompleted" class="loading-container">
      <div class="loading-card" role="status" aria-live="polite">
        <!-- 三层错位旋转环 spinner -->
        <div class="loading-spinner" aria-hidden="true">
          <svg class="loading-spinner__svg" viewBox="0 0 120 120">
            <defs>
              <linearGradient id="loading-gradient" x1="0%" y1="0%" x2="100%" y2="100%">
                <stop offset="0%" stop-color="var(--color-primary)" />
                <stop offset="100%" stop-color="var(--action-sky)" />
              </linearGradient>
            </defs>
            <!-- 外环 -->
            <circle
              class="loading-spinner__ring loading-spinner__ring--outer"
              cx="60" cy="60" r="52"
              fill="none"
              stroke="url(#loading-gradient)"
              stroke-width="3"
              stroke-linecap="round"
              stroke-dasharray="80 250"
            />
            <!-- 中环（反向旋转 + 不同颜色） -->
            <circle
              class="loading-spinner__ring loading-spinner__ring--middle"
              cx="60" cy="60" r="38"
              fill="none"
              stroke="var(--color-primary-light)"
              stroke-width="2.5"
              stroke-linecap="round"
              stroke-dasharray="60 200"
              opacity="0.7"
            />
            <!-- 内环（慢速旋转 + 低透明度） -->
            <circle
              class="loading-spinner__ring loading-spinner__ring--inner"
              cx="60" cy="60" r="24"
              fill="none"
              stroke="var(--color-primary)"
              stroke-width="2"
              stroke-linecap="round"
              stroke-dasharray="40 150"
              opacity="0.45"
            />
          </svg>
        </div>

        <!-- 加载文字 + 跳动点 -->
        <div class="loading-text">
          <span class="loading-text__label">{{ $t('@F13B4:加载中') }}</span>
          <span class="loading-dots" aria-hidden="true">
            <span class="loading-dots__dot" />
            <span class="loading-dots__dot" />
            <span class="loading-dots__dot" />
          </span>
        </div>
      </div>
    </div>

    <div v-else class="app-body">
      <!-- VS Code 风格活动栏 -->
      <ActivityBar v-model:activeView="activeView" :role="appRole" />

      <!-- Git 视图:2 列布局 — 左 GitStatus | 右(上 commit-form / 下 log-list)
           右侧上下之间没有分隔条:上按内容自适应,下占满剩余(见 .grid-layout)。
           非 Git 仓库时:右上 RecentDirectoriesList 占满右侧整列,收起 log-list-panel,
           由 .grid-layout--no-bottom 控制 grid-template-rows 去掉下方行
           2026-11-25:原顶部的「当前项目 / GitHub 仓库 / Gitee 仓库」Tab 行已拆掉 ——
           两个仓库列表挪进了活动栏的「远程仓库」公共入口,这里只剩当前项目一种内容,
           不再需要 Tab 外壳(状态刷新、滚动位置都直接住在 .grid-layout 上)。 -->
      <div v-show="activeView === 'git'" class="view-pane git-pane">
      <div id="git-panel-current" class="grid-layout" :class="{ 'grid-layout--no-bottom': !gitStore.isGitRepo }">
      <!-- 左侧Git状态 -->
      <div class="git-status-panel">
        <GitStatus ref="gitStatusRef" :initial-directory="currentDirectory" />
      </div>

      <!-- 垂直分隔条（GitStatus | 右侧列） -->
      <div
        class="vertical-resizer"
        id="v-resizer"
        role="separator"
        tabindex="0"
        aria-orientation="vertical"
        :aria-label="$t('@F13B4:调整左侧与右侧面板宽度（左右方向键）')"
        :aria-valuenow="gridLeftPercent"
        aria-valuemin="8"
        aria-valuemax="40"
        @mousedown="startVResize"
        @keydown.left.prevent="nudgeV(-2)"
        @keydown.right.prevent="nudgeV(2)"
      ></div>

      <!-- 右侧上方提交表单 -->
      <div class="commit-form-panel" :class="{ 'is-idle': gitStore.commitAreaIdle }" v-if="gitStore.isGitRepo">
        <!-- 用户配置还没问回来（getUserInfo 未落地）：这块**什么都不渲染**，先占一个 0 高的空盒。
             不能直接落到下面那条"未配置"分支：那张引导卡自带 32px 上下内边距，而 padding 不参与
             `> * { min-height: 0 }` 的收缩 —— 收起态也会撑出 64px，把下面的提交历史顶下去
             （verify-commit-area-no-bounce 的 B0 在"配置响应慢"的夹具下量到的就是这个 64px 跳变）。 -->
        <div v-if="!gitStore.userInfoLoadedOnce" class="commit-form-placeholder"></div>
        <!-- 当用户未配置时显示配置提示 -->
        <div v-else-if="!gitStore.userName || !gitStore.userEmail" class="state-block state-block--warning user-unconfigured-card">
          <div class="state-block__icon user-unconfigured-icon">
            <svg viewBox="0 0 24 24" width="40" height="40" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round">
              <circle cx="12" cy="8" r="4"/>
              <path d="M4 20c0-4 3.6-7 8-7s8 3 8 7"/>
              <path d="M17 13.5l1.5 1.5 3-3" stroke="var(--color-warning)" stroke-width="2"/>
            </svg>
          </div>
          <h2 class="state-block__title user-unconfigured-title">Git {{ $t('@F13B4:用户未配置') }}</h2>
          <p class="state-block__hint user-unconfigured-desc">{{ $t('@F13B4:请先配置Git用户信息才能进行提交操作。') }}</p>
          <div class="user-unconfigured-actions">
            <button class="user-unconfigured-primary-btn" @click="() => openUserSettingsDialog()">
              <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
                <path d="M11 4H4a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7"/>
                <path d="M18.5 2.5a2.121 2.121 0 0 1 3 3L12 15l-4 1 1-4 9.5-9.5z"/>
              </svg>
              {{ $t('@F13B4:立即配置') }}
            </button>
          </div>
          <div class="user-unconfigured-divider">
            <span>{{ $t('@F13B4:或者使用命令行配置：') }}</span>
          </div>
          <div class="user-unconfigured-code">
            <span class="code-prompt">$</span> git config {{ $t('@F13B4:--global user.name "您的用户名"') }}<br>
            <span class="code-prompt">$</span> git config {{ $t('@F13B4:--global user.email "您的邮箱"') }}
          </div>
        </div>
        <!-- 用户已配置显示提交表单 -->
        <template v-else>
          <CommitForm />
        </template>
      </div>
      <div class="commit-form-panel commit-form-panel--empty" v-else>
        <!-- 非 Git 仓库时,右侧空态直接用"最近项目"列表代替原"Git 仓库初始化"卡片
             (左侧 GitStatus 已经有"初始化 Git 仓库"按钮 + "尚未配置远程仓库"提示,这里不重复)
             默认即 panel(自带标题/搜索) + open(点击在新标签页打开)形态。
             AI 状态解读 + g ai 追问区放在卡片列表**下方**(整块宽度),不做右侧竖栏 ——
             竖栏只有顶部几行字,下面几百像素全空,用户反馈"右边现在空,下边空了这么多"。
             refresh-on-mount:这是 g ui 首屏常驻的那块面板 —— 每次打开界面(页面加载)
             自动跑一遍「刷新全部」,免得「领先/落后」一直停在"上次 fetch 时的快照"上。
             整页只跑一次,切目录重建面板不会重复联网(守卫在组件模块作用域里)。 -->
        <RecentDirectoriesList refresh-on-mount />
      </div>

      <!-- 提交表单与提交历史之间不再有可拖拽的水平分隔条:
           上方(commit-form)按内容自适应高度,下方(log-list)吃掉剩余高度。 -->

      <!-- 右侧下方提交历史(仅 Git 仓库显示,非 Git 仓库时 RecentDirectoriesList 占满右侧整列) -->
      <div v-show="gitStore.isGitRepo" class="log-list-panel">
        <LogList />
      </div>

      </div><!-- /grid-layout（当前项目） -->

      </div><!-- /view-pane git -->

      <!-- 远程仓库视图(公共板块,2026-11-25 从 Git 视图顶部 Tab 行拆出):
           GitHub / Gitee 账号下的仓库列表,数据与"当前项目"无关,活动栏独立入口。
           子 Tab 用 v-show 高亮 + v-if 挂载:切过来才发请求、才去检测 gh / gitee ——
           否则每次启动都会白跑一次 CLI 探测。 -->
      <div v-show="activeView === 'remotes'" class="view-pane remotes-pane">
        <div class="git-tabs" role="tablist" :aria-label="$t('@F13B4:远程仓库切换')">
          <button
            v-for="tab in REMOTES_TABS"
            :key="tab.id"
            :id="'remotes-tab-' + tab.id"
            type="button"
            role="tab"
            class="git-tab"
            :class="{ 'is-active': remotesTab === tab.id }"
            :aria-selected="remotesTab === tab.id"
            :aria-controls="'remotes-panel-' + tab.id"
            @click="remotesTab = tab.id"
          ><svg
              v-if="tab.id === 'github'"
              class="git-tab__icon"
              viewBox="0 0 16 16"
              width="14"
              height="14"
              aria-hidden="true"
            ><path fill="currentColor" d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z"/></svg><svg
              v-else-if="tab.id === 'gitee'"
              class="git-tab__icon"
              viewBox="0 0 1024 1024"
              width="14"
              height="14"
              aria-hidden="true"
            ><path fill="currentColor" d="M512 1024C229.2 1024 0 794.8 0 512S229.2 0 512 0s512 229.2 512 512-229.2 512-512 512z m259.2-569.6H480c-12.8 0-25.6 12.8-25.6 25.6v64c0 12.8 12.8 25.6 25.6 25.6h176c12.8 0 25.6 12.8 25.6 25.6v12.8c0 41.6-35.2 76.8-76.8 76.8h-240c-12.8 0-25.6-12.8-25.6-25.6V416c0-41.6 35.2-76.8 76.8-76.8h355.2c12.8 0 25.6-12.8 25.6-25.6v-64c0-12.8-12.8-25.6-25.6-25.6H416c-105.6 0-192 86.4-192 192v355.2c0 12.8 12.8 25.6 25.6 25.6h374.4c92.8 0 172.8-76.8 172.8-172.8v-144c0-12.8-12.8-25.6-25.6-25.6z"/></svg>{{ $t(tab.labelKey) }}</button>
        </div>

        <div class="remotes-pane__body">
        <!-- GitHub 仓库列表。v-if 而非 v-show:切过来才发请求、才去检测 gh ——
             否则每次启动都会白跑一次 CLI 探测。 -->
        <RemoteReposList
          v-if="remotesTab === 'github'"
          id="remotes-panel-github"
          role="tabpanel"
          aria-labelledby="remotes-tab-github"
          provider="github"
        />

        <!-- Gitee 仓库列表(检测 gitee / @gitee/gitee-cli) -->
        <RemoteReposList
          v-if="remotesTab === 'gitee'"
          id="remotes-panel-gitee"
          role="tabpanel"
          aria-labelledby="remotes-tab-gitee"
          provider="gitee"
        />
        </div><!-- /remotes-pane__body -->

      </div><!-- /view-pane remotes -->

      <!-- 控制台视图（默认加载：随首屏静态挂载，切过去零等待；KeepAlive 缓存实例保状态） -->
      <!-- 控制台面板：hub 不挂这个组件 —— 它启动即轮询 /api/terminal-sessions
           （服务端在 hub 下没这条路由），活动栏又已经把它藏了，留着只会在后台空转 + 打 404 -->
      <div v-show="activeView === 'console'" class="view-pane console-pane">
        <KeepAlive>
          <ConsoleView v-if="appRole !== 'hub'" />
        </KeepAlive>
      </div>

      <!-- 编辑器视图（懒加载：v-if 控制组件加载，KeepAlive 缓存实例保状态；
           wrapper div 仍用 v-show 管 flex 布局占位，display:none 不抢 flex 空间） -->
      <div v-show="activeView === 'editor'" class="view-pane editor-pane">
        <KeepAlive>
          <EditorView v-if="activeView === 'editor'" :pending-file-path="pendingEditorFilePath" />
        </KeepAlive>
      </div>

      <!-- 源码地图视图（懒加载 + KeepAlive 缓存） -->
      <div v-show="activeView === 'source-map'" class="view-pane source-map-pane">
        <KeepAlive>
          <SourceMapView v-if="activeView === 'source-map'" />
        </KeepAlive>
      </div>

      <!-- g ai 智能体视图（hub / full 的独立板块，懒加载 + KeepAlive 缓存：会话/草稿/流式切走不丢） -->
      <div v-show="activeView === 'agent'" class="view-pane agent-pane">
        <KeepAlive>
          <AgentView v-if="activeView === 'agent'" :view="activeView" />
        </KeepAlive>
      </div>

      <!-- 工作台视图（懒加载 + KeepAlive 缓存：任务进度/执行状态切走不丢） -->
      <div v-show="activeView === 'workbench'" class="view-pane workbench-pane">
        <KeepAlive>
          <WorkbenchView v-if="activeView === 'workbench'" />
        </KeepAlive>
      </div>

      <!-- 项目管理视图（懒加载 + KeepAlive 缓存：项目清单/展开态切走不丢）
           与「工作台」刻意分开：那边管任务，这边管项目本身（添加/删除/启动方式/打开方式） -->
      <div v-show="activeView === 'projects'" class="view-pane projects-pane">
        <KeepAlive>
          <ProjectManagerView v-if="activeView === 'projects'" />
        </KeepAlive>
      </div>

      <!-- 系统监控视图（懒加载 + KeepAlive 缓存） -->
      <div v-show="activeView === 'monitor'" class="view-pane monitor-pane">
        <KeepAlive>
          <MonitorView v-if="activeView === 'monitor'" />
        </KeepAlive>
      </div>

      <!-- 思维导图视图（懒加载 + KeepAlive 缓存） -->
      <div v-show="activeView === 'mindmap'" class="view-pane mindmap-pane">
        <KeepAlive>
          <MindmapView v-if="activeView === 'mindmap'" />
        </KeepAlive>
      </div>

      <!-- 智能体视图已整合为右下角悬浮 dock（AgentDock）：任何视图下都可唤起，
           会话在服务端按项目共享，切视图 / 关面板都不打断进行中的流 -->

    </div><!-- /app-body -->
  </main>

  <!-- 右下角 g ai 悬浮 dock：fixed 覆盖层，不随 activeView 销毁。
       编辑器视图激活时经 :context-file 带上当前文件（发送时请求级注入）。
       hub / full 形态下 g ai 已是活动栏里的独立 tab（见上面的 agent-pane），
       不再挂 dock —— 否则同一份会话会在页面上出现两套互不同步的 AgentView。 -->
  <AgentDock v-if="initCompleted && appRole === 'project'" :context-file="dockContextFile" :context-note="dockContextNote" :view="activeView" />

  <footer class="main-footer app-footer">
    <div class="footer-left">
      <!-- hub 没有仓库概念：分支选择器与远程地址卡读的都是 hub 进程 cwd 的仓库，
           在跨项目常驻节点上永远停在「未配置远程仓库」。左列保留（底栏同样是三列
           grid，中列的「默认模型」要靠左右两列夹在正中间），hub 下不渲染内容。 -->
      <template v-if="showFooterProjectContent">
        <BranchSelector @branch-changed="handleBranchChanged" />
        <RemoteRepoCard />
      </template>
    </div>
    <!-- 默认模型：三区栅格的中列，永远居中且不会和两侧文字重叠
         （改前是绝对定位 left:50% + translateX(-50%)，远程地址较长时
         会和它叠在一起，实测窄窗口下「zen-gitsync」与「默认模型」糊成一团） -->
    <button
      v-if="defaultModelName"
      type="button"
      class="footer-model-hint"
      :aria-label="`${chatModelOverride.override ? $t('@F13B4:当前模型') : $t('@F13B4:默认模型')}: ${defaultModelName}`"
      @click="() => openUserSettingsDialog('ai-models')"
    >
      <span v-if="defaultModelLogo" class="footer-model-hint__icon">
        <img
          :key="defaultModelLogo"
          class="footer-model-hint__logo"
          :src="defaultModelLogo"
          alt=""
          width="16"
          height="16"
          @error="hideBrokenLogo"
        />
        <span v-if="defaultModelFamilyLogo" class="footer-model-hint__badge" aria-hidden="true">
          <img
            :key="defaultModelFamilyLogo"
            class="footer-model-hint__badge-logo"
            :src="defaultModelFamilyLogo"
            alt=""
            width="9"
            height="9"
            @error="hideBrokenLogo"
          />
        </span>
      </span>
      <span class="footer-model-hint__label">
        {{ chatModelOverride.override ? $t('@F13B4:当前模型') : $t('@F13B4:默认模型') }}
      </span>
      <span class="footer-model-hint__name" :title="defaultModelName">{{ defaultModelShortName }}</span>
      <span v-if="chatModelOverride.override" class="footer-model-hint__auto">
        {{ $t('@F13B4:自动切换') }}
      </span>
    </button>
    <div class="footer-right">
      <AppVersionBadge :auto-check="initCompleted" />
    </div>
  </footer>

  <!-- 用户设置对话框 -->
  <UserSettingsDialog v-model="userSettingsDialogVisible" :initial-tab="userSettingsInitialTab" />

  <!-- 远程仓库管理对话框（可见性由 store 统一持有，多个入口共用） -->
  <RemoteManagerDialog />

  <!-- 顶栏右侧区右键菜单：单层平面列表，点外部 / Esc / 滚动 / 缩放关闭 -->
  <Teleport to="body">
    <div
      v-if="headerMenuVisible"
      ref="headerMenuRef"
      class="header-ctx-menu"
      role="menu"
      :aria-label="$t('@OPENGUI:顶栏显示自定义')"
      :style="{ left: headerMenuX + 'px', top: headerMenuY + 'px' }"
      @contextmenu.prevent
    >
      <button
        type="button"
        class="header-ctx-menu__item"
        role="menuitemcheckbox"
        :aria-checked="isHeaderPinChecked(HEADER_INSTANCE_KEY)"
        @click="toggleHeaderPin(HEADER_INSTANCE_KEY)"
        @keydown="onHeaderPinKeydown($event, HEADER_INSTANCE_KEY)"
      >
        <span class="header-ctx-menu__check" aria-hidden="true">{{ isHeaderPinChecked(HEADER_INSTANCE_KEY) ? '✓' : '' }}</span>
        <span>{{ $t('@OPENGUI:固定显示：实例按钮') }}</span>
      </button>
      <button
        type="button"
        class="header-ctx-menu__item"
        role="menuitemcheckbox"
        :aria-checked="isHeaderPinChecked(HEADER_APPEARANCE_KEY)"
        @click="toggleHeaderPin(HEADER_APPEARANCE_KEY)"
        @keydown="onHeaderPinKeydown($event, HEADER_APPEARANCE_KEY)"
      >
        <span class="header-ctx-menu__check" aria-hidden="true">{{ isHeaderPinChecked(HEADER_APPEARANCE_KEY) ? '✓' : '' }}</span>
        <span>{{ $t('@OPENGUI:固定显示：外观按钮') }}</span>
      </button>
      <div class="header-ctx-menu__sep" role="separator"></div>
      <div class="header-ctx-menu__group">{{ $t('@OPENGUI:固定显示：顶部工具图标') }}</div>
      <button
        v-for="tool in headerToolPinItems"
        :key="tool.id"
        type="button"
        class="header-ctx-menu__item"
        role="menuitemcheckbox"
        :aria-checked="isHeaderPinChecked(tool.id)"
        @click="toggleHeaderPin(tool.id)"
        @keydown="onHeaderPinKeydown($event, tool.id)"
      >
        <span class="header-ctx-menu__check" aria-hidden="true">{{ isHeaderPinChecked(tool.id) ? '✓' : '' }}</span>
        <span>{{ $t('@OPENGUI:固定显示：{name}', { name: tool.name }) }}</span>
      </button>
      <div class="header-ctx-menu__sep" role="separator"></div>
      <div class="header-ctx-menu__footer">{{ $t('@OPENGUI:用户设置按钮始终保留') }}</div>
    </div>
  </Teleport>
  </el-config-provider>
</template>

<style>
body {
  font-family: var(--font-sans);
  margin: 0;
  padding: 0;
  background-color: var(--bg-page);
  overflow: hidden;
  height: 100vh;
}

.main-container {
  position: fixed;
  top: 64px;
  bottom: 32px;
  left: 0;
  right: 0;
  padding: 0;
  overflow: hidden;
  z-index: var(--z-menu);
  background: var(--bg-page);
}
/* footer 走 fixed,不再依赖文档流 #app 高度撑开;
   之前 main-container 已是 position: fixed 脱离文档流,导致 #app 高度坍缩,
   position: static 的 footer 跑到 #app 顶部(top: 0) */
.main-footer {
  position: fixed;
  bottom: 0;
  left: 0;
  right: 0;
  height: 32px;
  z-index: var(--z-menu);
  background: var(--bg-footer);
  border-top: 1px solid var(--border-color-light);
  /* 左 / 中 / 右 三区栅格：中列的「默认模型」永远居中，
     两侧各自挤占剩余空间，不会互相重叠（改前中列是绝对定位，会和远程地址叠字） */
  display: grid;
  grid-template-columns: 1fr auto 1fr;
  align-items: center;
  gap: var(--spacing-md);
  padding: 0 var(--spacing-md);
}

.footer-left,
.footer-right {
  display: flex;
  align-items: center;
  gap: var(--spacing-md);
  min-width: 0;   /* 允许内部远程地址按自身 max-width 截断，而不是把中列顶出去 */
}

/* 子项也解除 min-width:auto：
   flex/grid 的「自动最小尺寸」默认取 min-content，URL 这类长串会被算成整串宽度，
   结果是左列不收缩、直接把居中的「默认模型」压住。显式 0 之后
   RemoteRepoCard 自己的 max-width + ellipsis 才会生效。 */
.footer-left > *,
.footer-right > * {
  min-width: 0;
}

/* 左列在角色未确认 / hub 无内容时也要占满 32px 底栏高度：
   避免空 flex 项 height:0，加载前后图标/文字从 0 高度盒子里溢出成「幽灵残影」。 */
.footer-left {
  height: 100%;
  min-height: 28px;
  overflow: hidden;
}

/* 顶栏右键菜单：单层平面容器（ Teleport 到 body，需非 scoped 样式命中） */
.header-ctx-menu {
  position: fixed;
  z-index: var(--z-menu-float);
  width: 248px;
  max-height: calc(100vh - 16px);
  overflow-y: auto;
  padding: 4px 0;
  background: var(--bg-container);
  color: var(--text-primary);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-base);
  box-shadow: 0 6px 20px rgba(0, 0, 0, 0.12);
  font-size: var(--font-size-sm);
  user-select: none;
}

.header-ctx-menu__item {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  width: 100%;
  padding: 6px 12px 6px 8px;
  border: none;
  border-radius: 0;
  background: transparent;
  color: inherit;
  font: inherit;
  text-align: left;
  cursor: pointer;
}

.header-ctx-menu__item:hover,
.header-ctx-menu__item:focus-visible {
  background: var(--bg-hover);
  outline: none;
}

.header-ctx-menu__check {
  width: 14px;
  flex: none;
  text-align: center;
  color: var(--color-primary);
  font-weight: 600;
}

.header-ctx-menu__sep {
  height: 1px;
  margin: 4px 0;
  background: var(--border-color-light, var(--border-color));
}

.header-ctx-menu__group {
  padding: 4px 12px 2px;
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
}

.header-ctx-menu__footer {
  padding: 6px 12px 4px;
  color: var(--text-secondary);
  font-size: var(--font-size-xs);
}

.footer-right {
  justify-content: flex-end;
  gap: var(--spacing-sm);
}

.config-broken-banner {
  position: fixed;
  top: 64px;
  left: 0;
  right: 0;
  height: 40px;
  z-index: var(--z-menu);
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 0 var(--spacing-lg);
  background: var(--tint-warning-14);
  border-bottom: 1px solid color-mix(in srgb, var(--color-warning) 35%, transparent);
  color: var(--text-primary);
  animation: banner-slide-down var(--transition-slow) var(--ease-custom);
}

[data-theme="dark"] .config-broken-banner {
  background: color-mix(in srgb, var(--color-warning) 16%, transparent);
  border-bottom-color: color-mix(in srgb, var(--color-warning) 38%, transparent);
}

@keyframes banner-slide-down {
  from {
    transform: translateY(-100%);
    opacity: 0;
  }
  to {
    transform: translateY(0);
    opacity: 1;
  }
}

.config-broken-banner .banner-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  min-width: 0;
}

.config-broken-banner .banner-icon {
  color: var(--color-warning-dark);
  flex-shrink: 0;
}

.config-broken-banner .banner-text {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  min-width: 0;
}

.config-broken-banner .banner-title {
  font-weight: 600;
  white-space: nowrap;
}

.config-broken-banner .banner-detail {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  cursor: pointer;
  white-space: nowrap;
  text-decoration: underline dotted;
  text-underline-offset: 3px;
  transition: color var(--transition-fast) var(--ease-custom);
}

.config-broken-banner .banner-detail:hover {
  color: var(--text-primary);
}

.config-broken-banner .banner-path {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  max-width: 55vw;
}

.config-broken-banner .banner-actions {
  flex-shrink: 0;
}

/* ── Git 视图(当前项目)与远程仓库视图的外壳 ────────────────────────────
   .git-pane 取代原来 .view-pane.grid-layout 的双重身份:自己只负责"列方向
   flex + 撑满",网格布局下移到里面的 .grid-layout。
   .grid-layout 的类名必须保留 —— 竖分隔条靠 querySelector('.grid-layout')
   读写 grid-template-columns(水平分隔条已移除,不再写 grid-template-rows)。
   2026-11-25:Tab 行拆走后 .git-pane__body 外壳不再需要,grid-layout 直接
   挂在 .git-pane 下;同一条 .git-tabs / .git-tab 样式被 remotes 视图的子 Tab 复用。 */
.git-pane,
.remotes-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  overflow: hidden;
}

.git-tabs {
  flex: 0 0 auto;
  display: flex;
  align-items: stretch;
  gap: 2px;
  padding: 0 var(--spacing-md);
  border-bottom: 1px solid var(--border-color-light);
  background: var(--bg-panel);
}

.git-tab {
  position: relative;
  display: inline-flex;
  align-items: center;
  height: 38px;
  padding: 0 var(--spacing-base);
  border: none;
  background: transparent;
  color: var(--text-secondary);
  font: inherit;
  /* 2026-12-25 字号阶梯：Tab 16 → 14（Tab 不是标题；同页已有 20px 页面标题） */
  font-size: var(--font-size-base);
  white-space: nowrap;
  cursor: pointer;
  transition: color var(--transition-fast), background var(--transition-fast);
}
.git-tab__icon {
  flex: 0 0 auto;
  margin-right: 6px;
  opacity: 0.9;
}
.git-tab.is-active .git-tab__icon {
  opacity: 1;
}
.git-tab:hover {
  color: var(--text-primary);
  background: var(--bg-component-hover);
}
.git-tab.is-active {
  color: var(--color-primary);
  font-weight: var(--font-weight-medium);
}
/* 选中态下划线压在 1px 分隔线上(bottom:-1px),视觉上把两个区域连起来 */
.git-tab.is-active::after {
  content: '';
  position: absolute;
  left: var(--spacing-sm);
  right: var(--spacing-sm);
  bottom: -1px;
  height: 2px;
  border-radius: var(--radius-xs);
  background: var(--color-primary);
}
.git-tab:focus-visible {
  outline: var(--focus-outline);
  outline-offset: -2px;
}

/* 当前项目那格:min-height:0 是关键 —— 没有它,grid 的 min-content 会把
   flex 项顶高,底部的提交历史会被挤出视口(与 .dir-list--panel 同一个坑) */
.git-pane > .grid-layout {
  flex: 1 1 auto;
  min-height: 0;
}

/* 远程仓库视图:子 Tab 之下是仓库卡片网格(.repo-list 自带 flex:1 撑满) */
.remotes-pane__body {
  flex: 1 1 auto;
  min-height: 0;
  display: flex;
  flex-direction: column;
  overflow: hidden;
}

.grid-layout {
  display: grid;
  /* 2 列 × 2 行:左 GitStatus(跨两行) | 4px 竖分隔条 | 右(上 commit-form / 下 log-list)
     右侧两行的高度:上 auto —— 跟着提交表单的内容走(展开「正文及页脚」、出现提交命令
     预览时自然变高);下 minmax(0, 1fr) —— 提交历史吃掉剩余高度。
     两行之间没有分隔条,也不再是可按比例拖拽的两块(见 .commit-form-panel 的注释)。 */
  grid-template-columns: 0.25fr 4px 0.75fr;
  grid-template-rows: auto minmax(0, 1fr);
  grid-template-areas:
    "git-status v-resizer commit-form"
    "git-status v-resizer log-list";
  gap: 0;
  height: 100%;
}

/* 非 Git 仓库:右侧只保留 RecentDirectoriesList 一块,让它占满右侧整列。
   用 minmax(0, 1fr) 替代 1fr,让 grid row 高度不被子项 min-content 撑大。
   注意:这里也要重置 grid-template-columns,否则 @media (max-width:1024px)
   媒体查询的 5 列布局会覆盖默认 3 列,让右列 (commit-form) 被挤窄。
   selector 重复 .grid-layout 提升 specificity(media query 用了 !important,
   这里 selector 升级到 (0,2,0) 匹配 media query 的 !important 优先级) */
.grid-layout.grid-layout--no-bottom {
  grid-template-rows: minmax(0, 1fr);
  grid-template-columns: 0.25fr 4px 0.75fr !important;
}

.git-status-panel {
  grid-area: git-status;
  overflow: hidden;
  max-height: 100%;
  padding: 0;
  background: var(--bg-panel);
  border-radius: 0;
  /* 内 1px 描边:与右侧分隔条对齐,亮色下可见,深色下自然隐入 */
  box-shadow: inset -1px 0 0 var(--border-color-light);
}

.commit-form-panel {
  grid-area: commit-form;
  overflow: hidden;
  max-height: 100%;
  padding: 0;
  background: var(--bg-container);
  border-radius: 0;
  /* 右侧列上方面板:只给左右内描边(与竖分隔条对齐)。
     底边不画线 —— 高度按内容自适应,再画一条横线就会和下面「提交历史」
     之间多出一道分隔线(靠 --bg-container / --bg-panel 的底色差分层就够了)。 */
  box-shadow:
    inset -1px 0 0 var(--border-color-light),
    inset 1px 0 0 var(--border-color-light);
}
/* 非 git 仓库空态:卡片不再贴左右分隔条 */
.commit-form-panel--empty {
  padding: 0 var(--spacing-md);
  /* 让子组件 RecentDirectoriesList 用 height:100% 撑满 panel 自身高度 */
  display: flex;
  flex-direction: column;
  min-height: 0;
}

/* ── 无事可做时把整个提交区收起来（2026-10-06）───────────────────────
   判据：`gitStore.commitAreaIdle`（= `commitAreaNeeded` 取反 —— 工作区无变更、无待推送、
   用户配置问过且配好了、非合并中、没有操作在跑），绑定在 `.commit-form-panel` 上。

   为什么现在能整块收（而不是像上一版只收按钮行 + 表单）：那一版刻意留着 header
   右侧三个图标，理由是「工作区干净恰好是最想 pull/fetch 的时刻」。2026-10-06 把
   **命令历史 + Git 操作** 从提交流里搬走（先是顶栏，2026-12-24 再收回 Git 视图：
   Git 操作挂 GitStatus 头部、命令历史收进 Git 操作抽屉）后，提交流里的入口一个都
   不剩 —— 整块收掉不再丢功能；剩下的那个 ✨ AI 生成提交信息在"没有变更"时本来也
   没意义（正是用户原话点出来的那条）。

   机制：面板正好是"单子元素的 grid item"，用 grid-template-rows: 1fr ↔ 0fr，
   0 行时子盒(整张卡片，含它自己的内边距/描边)被 overflow: hidden 剪掉，
   省下的高度整块让给下面的提交历史。
   写 0px / max-height 都不插值（见 memory lessons/kanban-empty-column-collapse）。
   `> * { min-height: 0 }` 不能省：否则子项的自动最小尺寸会把 0 行顶回去。
   只作用于 git 仓库那一支（:not(--empty)）—— 非 git 空态是另一套 flex 布局，
   别一起改。

   ⚠️ **两个方向都不做过渡**：用户 2026-10-06 先提「每次切到这个页面都会从下边过渡上去」，
   再提「连"滑出来"都不想要」。这块高度一变，下面的提交历史就被推着走 —— 任何过渡都会被
   读成"提交历史在滑"；而它只在两种时机变：后台状态落定（不是用户动作）和工作区出现/清空
   变更。两者都不值得为它做动画，瞬时切换最干净。**别再顺手加 transition（一个方向也别加）**。

   配合：面板高度**默认就是 0** —— `gitStore.commitAreaIdle` 是"确知有东西要展示"的取反，
   状态/配置还没回来时一律算收起。这样首屏根本不存在"先展开再收起"那一下。
   改判据时别退回成正向写法（详见 store 里那段注释）。 */
.commit-form-panel:not(.commit-form-panel--empty) {
  display: grid;
  grid-template-rows: 1fr;

  > * {
    min-height: 0;
  }

  &.is-idle {
    grid-template-rows: 0fr;
  }
}

.log-list-panel {
  grid-area: log-list;
  overflow: hidden;
  max-height: 100%;
  padding: 0;
  background: var(--bg-panel);
  border-radius: 0;
  /* 内 1px 描边:只跟左侧竖分隔条对齐。顶边不画线 —— 上方「提交表单」面板
     已经按内容自适应,这两条相邻的横线就是用户说的那道"分隔线"。 */
  box-shadow: inset 1px 0 0 var(--border-color-light);
}

.main-header {
  position: fixed;
  top: 0;
  left: 0;
  right: 0;
  z-index: var(--z-menu);
  height: 64px;
  box-sizing: border-box;
  padding: 0 var(--spacing-lg);
  display: grid;
  grid-template-columns: 1fr minmax(0, auto) 1fr;
  align-items: center;
  gap: var(--spacing-base);
}

.header-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  justify-self: start;
  position: relative;
  z-index: 2;
  min-width: 0;
}

.header-brand-link {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  text-decoration: none;
  color: inherit;
  cursor: pointer;
  padding: 4px var(--spacing-sm);
  margin-left: calc(-1 * var(--spacing-sm));
  border-radius: var(--radius-md);
  transition:
    background-color var(--transition-base) var(--ease-custom),
    transform var(--transition-base) var(--ease-custom);
}

.header-brand-link:hover {
  background: var(--tint-primary-08);
}

.header-brand-link:active {
  transform: scale(0.98);
}

.header-brand-link:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring-soft);
}

.header-center {
  min-width: 0;
  /* 为当前目录和整排工具预留宽度，长项目名在目录按钮内省略。 */
  max-width: min(920px, 100%);
  display: flex;
  align-items: center;
  justify-content: center;
  justify-self: center;
  z-index: 1;
  overflow: visible;
}

.logo {
  height: 32px;
  width: auto;
}

/* 跳过导航链接:默认移出视口,获得焦点时滑入(仅键盘用户可见) */
.skip-link {
  position: fixed;
  top: 8px;
  left: 8px;
  z-index: var(--z-dialog);
  padding: 8px 14px;
  border-radius: var(--radius-md);
  background: var(--color-primary);
  color: #fff;
  font-size: var(--font-size-base);
  text-decoration: none;
  transform: translateY(-200%);
  transition: transform var(--transition-fast) var(--ease-standard);
}

.skip-link:focus,
.skip-link:focus-visible {
  transform: translateY(0);
  outline: 2px solid var(--color-primary-dark);
  outline-offset: 2px;
}

h1 {
  margin: 0;
  font-size: var(--font-size-xl);
  text-wrap: balance; /* 避免标题末行只剩一个词 */
  font-weight: 700;
  letter-spacing: -0.6px;
  font-family: var(--font-sans);
  color: var(--text-title);
}

.header-brand-link h1 span {
  color: var(--color-primary);
}

.header-info {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  justify-self: end;
  min-width: 0;
  position: relative;
  z-index: 2;
}

/* 调整用户信息和目录选择的排列 */
#user-info {
  display: flex;
  align-items: center;
  padding: 6px var(--spacing-base);
  border-radius: var(--radius-lg);
  border: none;
  box-shadow: none;
  flex-shrink: 0;
  transition:
    border-color var(--transition-base) var(--ease-custom),
    box-shadow var(--transition-base) var(--ease-custom),
    background-color var(--transition-base) var(--ease-custom),
    transform var(--transition-base) var(--ease-custom);
  background: var(--bg-panel);
  cursor: default;
}

#user-info:hover {
  background: var(--tint-primary-10);
  box-shadow: var(--focus-ring-soft);
  transform: translateY(-0.5px);
}

#user-info:focus-within {
  box-shadow: var(--focus-ring);
}

.command-history-section {
  display: flex;
  align-items: center;
}

/* 顶部右侧动作区 */
.header-actions-right {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
}

/* header 右侧系统监控告警指示器（CPU/内存）—— 2027-01-02 改为「常态不渲染」
   2026-12-31 降噪成两颗 8px 灰点；用户随后反馈「置灰的话就可以不用展示了」，
   于是常态（两项都 <80%）整块 v-if 不渲染、不占位，顶栏右侧只留实例切换器 /
   外观菜单 / 用户卡。只有负载真的高了才把**高负载的那一颗**连同百分比读数显示出来
   （模块 v-if="monitorHighLoad"，item 各自 v-if="monitorXxxLevel"）。
   - ≥80%：圆点染琥珀（--role-active-bar）/ ≥90% 红（--role-error-bar），
     百分比数字用主题翻转档 --color-warning-dark / --color-danger-dark
   - hover：完整详情 tooltip（CPU 型号 / 核数 / 内存 / 空闲，文案原样）
   - 点击：跳转系统监控视图（activeView = 'monitor'）
   命中区按 --hit-target-min（28px）给，整块是一个真 button（键盘可达）。
   圆点默认值仍是中性灰，仅作 defensive default —— 常态不会走到这里。 */
.header-monitor {
  display: flex;
  align-items: center;
  justify-content: center;
  height: 42px;
  flex-shrink: 0;
}

.header-monitor__button {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 10px;
  height: var(--hit-target);
  padding: 0 8px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--text-meta);
  font-family: inherit;
  cursor: pointer;
  transition: background var(--transition-base) var(--ease-custom);
}

.header-monitor__button:hover {
  background: var(--bg-hover);
}

.header-monitor__button:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring-soft);
}

.header-monitor__item {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  min-width: 0;
}

/* 小圆点 = 水位指示。常态不渲染（见模板 v-if）；显示了就一定是 warn/danger，
   圆点实心色走 --role-*-bar（见 monitorDotStyle），默认灰仅作 defensive default。 */
.header-monitor__dot {
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: var(--text-meta);
  opacity: 0.55;
  flex-shrink: 0;
  transition: background var(--transition-base) var(--ease-custom), opacity var(--transition-base) var(--ease-custom);
}

.header-monitor__label {
  font-size: var(--font-size-xs);
  font-weight: 600;
  color: var(--text-meta);
  letter-spacing: 0.3px;
  opacity: 0.8;
}

/* 百分比读数：只在有高负载项时整块才渲染，所以这里直接内联显示 */
.header-monitor__value {
  display: inline;
  font-size: var(--font-size-xs);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  min-width: 28px;
  text-align: right;
}

.header-monitor__item.is-warn .header-monitor__label,
.header-monitor__item.is-danger .header-monitor__label {
  opacity: 1;
}

.header-monitor__item.is-warn .header-monitor__dot,
.header-monitor__item.is-danger .header-monitor__dot {
  opacity: 1;
}

/* 高负载时整块略微提亮，提示"这里有东西要看"（不改尺寸，不加边框） */
.header-monitor__button.is-high-load {
  background: var(--bg-subtle);
}

.header-monitor__tooltip {
  font-size: var(--font-size-sm);
  line-height: 1.6;
  white-space: nowrap;
}

.user-label {
  font-weight: bold;
}

.user-name {
  font-weight: bold;
  cursor: help;
  transition: color var(--transition-base) ease;
  max-width: 80px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.user-name:hover {
  color: var(--color-primary);
}

.branch-name {
  font-family: var(--font-mono);
}

.status-box {
  background-color: var(--bg-code);
  border: 1px solid var(--border-color-medium);
  border-radius: var(--radius-md);
  padding: 15px;
  white-space: pre-wrap;
  font-family: var(--font-mono);
  overflow-y: auto;
}

/* 用户未配置提示卡片 —— 复用 .state-block(state-block--warning variant) */
.user-unconfigured-card {
  height: 100%;
  padding: var(--spacing-xl);
  /* state-block 默认 gap 为 12px,这里通过子元素自管 margin 保留原节奏 */
  gap: 0;
}

.user-unconfigured-icon {
  --state-icon-size: 72px;
  /* 强化 warning 视觉:加细描边 */
  border: 1.5px solid color-mix(in srgb, var(--color-warning) 25%, transparent);
}

.user-unconfigured-title {
  font-size: var(--font-size-lg);
}

.user-unconfigured-desc {
  max-width: 40ch;
}

.user-unconfigured-actions {
  margin: var(--spacing-base) 0 var(--spacing-lg);
}

.user-unconfigured-primary-btn {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-xs);
  padding: 8px 20px;
  background: var(--color-primary);
  color: #fff;
  border: none;
  border-radius: var(--radius-md);
  font-size: var(--font-size-sm);
  font-weight: 500;
  cursor: pointer;
  transition: opacity var(--transition-fast), transform var(--transition-fast), box-shadow var(--transition-fast);
}

.user-unconfigured-primary-btn:hover {
  opacity: 0.92;
  transform: translateY(-1px);
  box-shadow: var(--shadow-md);
}

.user-unconfigured-primary-btn:active {
  opacity: 1;
  transform: translateY(0);
}

.user-unconfigured-primary-btn:focus-visible {
  outline: none;
  box-shadow: var(--focus-ring);
}

.user-unconfigured-divider {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
  width: 100%;
  max-width: 360px;
  margin-bottom: var(--spacing-base);
}

.user-unconfigured-divider::before,
.user-unconfigured-divider::after {
  content: '';
  flex: 1;
  height: 1px;
  background: var(--border-color);
}

.user-unconfigured-divider span {
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  white-space: nowrap;
}

.user-unconfigured-code {
  background: var(--bg-code-dark);
  color: #e2e8f0;
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  line-height: 1.8;
  padding: var(--spacing-base) var(--spacing-lg);
  border-radius: var(--radius-md);
  text-align: left;
  width: 100%;
  max-width: 360px;
  user-select: text;
}

.user-unconfigured-code .code-prompt {
  color: var(--color-success, #52c41a);
  margin-right: 6px;
  user-select: none;
}

/* 加载中样式 */
.loading-container {
  display: flex;
  justify-content: center;
  align-items: center;
  height: 100%;
}

.loading-card {
  position: relative;
  width: 260px;
  text-align: center;
  padding: 36px 32px 32px;
  border-radius: var(--radius-xl);
  background: var(--bg-container);
  border: 1px solid var(--border-color);
  box-shadow: var(--dialog-shadow);
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 18px;
  overflow: hidden;
  isolation: isolate;
}

/* 顶部高光：让卡片有一层环境光，增加层次 */
.loading-card::before {
  content: '';
  position: absolute;
  inset: 0;
  background: radial-gradient(
    120% 80% at 50% 0%,
    var(--tint-primary-12) 0%,
    transparent 60%
  );
  pointer-events: none;
  z-index: -1;
}

.loading-spinner {
  width: 84px;
  height: 84px;
  display: flex;
  align-items: center;
  justify-content: center;
  position: relative;
}

/* 柔和光晕 */
.loading-spinner::after {
  content: '';
  position: absolute;
  inset: 14px;
  border-radius: 50%;
  background: radial-gradient(
    circle,
    var(--tint-primary-18) 0%,
    transparent 70%
  );
  filter: blur(6px);
  z-index: -1;
}

.loading-spinner__svg {
  width: 100%;
  height: 100%;
  transform-origin: 50% 50%;
}

.loading-spinner__ring {
  transform-origin: 50% 50%;
}

.loading-spinner__ring--outer {
  animation: loading-spin-outer 1.4s linear infinite;
}

.loading-spinner__ring--middle {
  animation: loading-spin-middle 2.1s linear infinite reverse;
}

.loading-spinner__ring--inner {
  animation: loading-spin-inner 2.8s linear infinite;
}

@keyframes loading-spin-outer {
  to { transform: rotate(360deg); }
}

@keyframes loading-spin-middle {
  to { transform: rotate(360deg); }
}

@keyframes loading-spin-inner {
  to { transform: rotate(360deg); }
}

.loading-text {
  display: inline-flex;
  align-items: baseline;
  gap: 4px;
  font-size: var(--font-size-base);
  font-weight: var(--font-weight-medium);
  color: var(--text-secondary);
  letter-spacing: var(--letter-spacing-wide);
  user-select: none;
}

.loading-text__label {
  /* 给文字一点点节奏感 */
  color: var(--text-primary);
}

/* 三个跳动点：交错延迟 */
.loading-dots {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  margin-left: 2px;
  transform: translateY(-1px);
}

.loading-dots__dot {
  width: 4px;
  height: 4px;
  border-radius: 50%;
  background: var(--color-primary);
  display: inline-block;
  animation: loading-dot-bounce 1.2s var(--ease-in-out) infinite;
}

.loading-dots__dot:nth-child(2) {
  animation-delay: var(--transition-fast);
  background: var(--color-primary-light);
}

.loading-dots__dot:nth-child(3) {
  animation-delay: var(--transition-slow);
  background: var(--action-sky);
}

@keyframes loading-dot-bounce {
  0%, 60%, 100% {
    transform: translateY(0) scale(1);
    opacity: 0.55;
  }
  30% {
    transform: translateY(-3px) scale(1.15);
    opacity: 1;
  }
}

/* 减弱 motion */
@media (prefers-reduced-motion: reduce) {
  .loading-spinner__ring--outer,
  .loading-spinner__ring--middle,
  .loading-spinner__ring--inner,
  .loading-dots__dot {
    animation-duration: 3s;
  }
}

/* 深色主题微调 */
[data-theme="dark"] .loading-card {
  background: var(--bg-container-dark);
  border-color: var(--border-color-dark);
  box-shadow:
    0 18px 40px rgba(0, 0, 0, 0.55),
    0 4px 14px rgba(0, 0, 0, 0.4),
    0 0 0 1px rgba(255, 255, 255, 0.04);
}

[data-theme="dark"] .loading-card::before {
  background: radial-gradient(
    120% 80% at 50% 0%,
    var(--tint-primary-18) 0%,
    transparent 60%
  );
}

[data-theme="dark"] .loading-spinner__ring--outer {
  stroke: url(#loading-gradient);
  filter: drop-shadow(0 0 4px var(--tint-primary-45));
}

[data-theme="dark"] .loading-dots__dot {
  filter: drop-shadow(0 0 4px var(--tint-primary-45));
}

.user-warning {
  color: var(--color-warning-dark);
  font-weight: bold;
}

/* 非Git仓库初始化卡片相关样式已随原卡片整体移除 —— 中间空态改为 RecentDirectoriesList */

/* 底栏本身不可点：整条 hover 变底色的旧样式会让 32px 状态栏在被划过时整条闪一下，
   真正可交互的是里面的分支/模型/版本几个控件，各自有 hover 反馈 */
.footer-model-hint {
  display: flex;
  align-items: center;
  gap: 5px;
  background: transparent;
  border: 1px solid transparent;
  padding: 3px 10px;
  border-radius: var(--radius-md);
  cursor: pointer;
  color: inherit;
  font: inherit;
  user-select: none;
  transition:
    background-color var(--transition-base) var(--ease-custom),
    border-color var(--transition-base) var(--ease-custom),
    color var(--transition-base) var(--ease-custom),
    transform var(--transition-fast) var(--ease-custom);
}

.footer-model-hint:hover {
  background: var(--tint-primary-12);
  border-color: color-mix(in srgb, var(--color-primary) 35%, transparent);
}

.footer-model-hint:hover .footer-model-hint__name {
  color: var(--color-primary);
  opacity: 1;
}

.footer-model-hint:active {
  transform: scale(0.97);
}

.footer-model-hint:focus-visible {
  outline: none;
  border-color: var(--color-primary);
  box-shadow: var(--focus-ring-soft);
}

.footer-model-hint__icon {
  position: relative;
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.footer-model-hint__logo {
  width: 16px;
  height: 16px;
  object-fit: contain;
  border-radius: 3px;
  opacity: 0.9;
  transition: opacity var(--transition-base) var(--ease-custom);
}

/* 模型家族角标：右下角，底栏背景色描边与主图标分隔 */
.footer-model-hint__badge {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: var(--bg-footer);
  box-shadow: 0 0 0 1.5px var(--bg-footer);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
  opacity: 0.95;
  transition: opacity var(--transition-base) var(--ease-custom);
}

.footer-model-hint__badge-logo {
  width: 8px;
  height: 8px;
  object-fit: contain;
  border-radius: 50%;
  display: block;
}

.footer-model-hint:hover .footer-model-hint__logo,
.footer-model-hint:hover .footer-model-hint__badge {
  opacity: 1;
}

.footer-model-hint__label {
  font-size: var(--font-size-xs);
  opacity: 0.55;
}

.footer-model-hint__name {
  font-size: var(--font-size-xs);
  font-weight: 500;
  opacity: 0.85;
  max-width: 200px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  transition: color var(--transition-base) var(--ease-custom), opacity var(--transition-base) var(--ease-custom);
}

/* 「自动切换」小标：g ai 对话里模型被自动换掉后，底栏用琥珀色标出——
   和默认模型的区别一眼能看出来（flat 的 tinted 底色，不用圆角 + 边框）。 */
.footer-model-hint__auto {
  flex: none;
  padding: 0 5px;
  background: var(--role-active-surface);
  color: var(--role-active-ink);
  font-size: var(--font-size-xs);
  line-height: 16px;
  white-space: nowrap;
}

/* app body 包含活动栏 + 内容区 */
.app-body {
  display: flex;
  width: 100%;
  height: 100%;
  gap: 0;
  overflow: hidden;
}

/* 视图面板 - 占满剩余空间 */
.view-pane {
  flex: 1;
  min-width: 0;
  height: 100%;
  overflow: hidden;
}

/* 编辑器面板不用 grid */
.editor-pane {
  display: flex;
}

/* 源码地图面板 */
.source-map-pane {
  display: flex;
  overflow: hidden;
}

/* 控制台面板:CustomCommandsPanel + CommandConsole 自管内部布局,外层 flex 即可 */
.console-pane {
  display: flex;
  overflow: hidden;
}

/* 项目管理面板：ProjectManagerView 自管内部布局（标题栏 + 可滚动列表 + 推荐区） */
.projects-pane {
  display: flex;
  overflow: hidden;
}

/* ── 小屏适配：顶栏先减信息密度（2026-10-17）───────────────────────────
   顶栏是三段 grid（品牌 | 目录胶囊 + 打开方式工具行 | 实例/外观/
   CPU·MEM/用户）。问题不在总宽，而在「1fr auto 1fr」把中列钉在视口正中：
   右区（≈330px）一旦比 1fr 轨道宽，就把中列顶过去。1280 下轨道只有 258px，
   工具行最后两三枚图标直接压在 CPU/MEM 上。
   所以 ≤1680 把网格改成「左聚合 + 右聚合」——中列贴住 logo，空档留在右区前面，
   不再按视口中心摆；1680 以上窗口够宽，保持原来的居中排布。
   再往下按「丢失代价从低到高」收。CPU/MEM 已改为「常态不渲染、≥80% 才出现」
   （2027-01-02），不再占顶栏，这里也就不必再为它预留宽度。
     1. ≤1360：品牌文字收掉，只留 logo（无障碍名字挂在链接的 aria-label 上）
     2. ≤1200：目录胶囊后的工具行整排收掉（左聚合后 1280 的笔记本刚好放得下，
        阈值按 1300 收会让顶栏中间空掉一大块、编辑器/终端入口也一起消失）
   收掉工具行后这一列的最小内容宽度 ≈ 180px，768 宽仍能一行放下三个区块。 */
@media (max-width: 1680px) {
  .main-header {
    grid-template-columns: auto minmax(0, 1fr) auto;
  }

  .header-center {
    justify-self: start;
    justify-content: flex-start;
    max-width: 100%;
  }
}

@media (max-width: 1360px) {
  .header-brand-link h1 {
    display: none;
  }
}

@media (max-width: 720px) {
  .header-info .header-monitor__button { padding-inline: 4px; gap: 6px; }
  .main-header .header-info { gap: 0; }
  .header-info #user-info { padding: 4px; }
  .header-info .user-name { display: none; }
}

/* 窄窗通过调色板切换明暗，给目录和右侧操作留出空间。 */
@media (max-width: 440px) {
  .main-header.app-header { column-gap: 2px; }
  .header-center .directory-selector--header { padding-inline: 0; }
  .header-center .directory-selector--header .directory-display { min-width: 0; padding-inline: 2px; }
  .header-info .header-monitor__button { gap: 4px; padding-inline: 2px; }
  .header-info .header-monitor__item { gap: 3px; }
}

@media (max-width: 375px) {
  .header-center .directory-display__name { display: none; }
}

@media (max-width: 1300px) {
  .main-header {
    gap: var(--spacing-sm);
  }
}

/* 小屏堆叠态（≤1120px）：最近项目面板不再压在一屏里，改成按内容长、由这一层滚动
   （卡片区 36vh 自己滚 + 下面整块 AI 解读/追问区，见 RecentDirectoriesList 的媒体查询）。 */
@media (max-width: 1120px) {
  .commit-form-panel--empty {
    overflow-y: auto;
  }
}

</style>

<style scoped>
.logo {
  will-change: filter;
  transition: filter var(--transition-slow);
}

.logo:hover {
  filter: drop-shadow(0 0 2em #42b883aa);
}

/* 垂直分隔条样式 —— 默认 4px 透明细列(不挤压两侧),hover 时整列变浅蓝高亮 */
.vertical-resizer {
  grid-area: v-resizer;
  cursor: var(--cursor-col-resize);
  position: relative;
  z-index: 10;
  background-color: transparent;
  transition: background-color var(--transition-fast);
}

.vertical-resizer::after {
  content: '';
  position: absolute;
  top: 0;
  bottom: 0;
  left: 50%;
  transform: translateX(-50%);
  width: 1px;
  background-color: transparent;
  transition: background-color var(--transition-fast), width var(--transition-fast), box-shadow var(--transition-fast);
  pointer-events: none;
}

.vertical-resizer:hover,
.vertical-resizer.active {
  background-color: var(--tint-primary-12);
}

.vertical-resizer:hover::after,
.vertical-resizer.active::after {
  width: 2px;
  background-color: var(--color-primary);
}

.directory-display {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  flex: 1;
  min-width: 0;
  /* 防止flex子项溢出 */
}

:deep(.form-item .el-form-item__label) {
  padding: 0 0 var(--spacing-base) 0;
  font-weight: 500;
  color: var(--color-text-title);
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

.user-settings-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 0;
}

/* footer-actions、footer-btn、primary-btn、cancel-btn、danger-btn 样式已移至 @/styles/common.scss */

/* 国际化测试组件样式 */
.i18n-test-wrapper {
  position: fixed;
  top: 64px;
  left: 0;
  right: 0;
  bottom: 0;
  background: var(--bg-page);
  z-index: 999;
  overflow-y: auto;
}


</style>


