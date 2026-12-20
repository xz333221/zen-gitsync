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
import { ref, computed, watch, onBeforeUnmount } from 'vue'
import { ElMessage } from 'element-plus'
import { CopyDocument } from '@element-plus/icons-vue'
import { $t } from '@/lang/static'
import IconButton from '@components/IconButton.vue'
import CustomCommandManager from '@components/CustomCommandManager.vue'
import { useConfigStore } from '@stores/configStore'
import { useGitStore } from '@stores/gitStore'
import { replaceVariables } from '@/utils/commandParser'

// @CMDPANEL: file path: components\CustomCommandsPanel.vue

// 手风琴折叠状态（仿 VS Code 抽屉）
const collapsed = ref(false)

function toggleCollapsed() {
  collapsed.value = !collapsed.value
}

// 管理弹窗
const managerVisible = ref(false)
function openManager() {
  managerVisible.value = true
}

const configStore = useConfigStore()
const gitStore = useGitStore()
const commands = computed(() => configStore.customCommands || [])
const isRunning = ref<Record<string, boolean>>({})

// ──────────────────────────────────────────────
// 定时提交:按设定间隔自动 git add-all + commit
// - 间隔任意(分钟/小时/天),启动时可立即提交一次
// - 提交信息:默认提交信息(configStore.defaultCommitMessage)或 AI 生成
// - setTimeout 链式调度(而非 setInterval),避免上一次还没跑完就叠下一次
// - 设置持久化到 localStorage,刷新后不用重新填
// ──────────────────────────────────────────────
const SCHEDULE_SETTINGS_KEY = 'zen-gitsync:schedule-commit-settings'

type ScheduleUnit = 'min' | 'hour' | 'day'
type MessageMode = 'default' | 'ai'
interface ScheduleLog {
  time: number
  message: string
  ok: boolean
  skipped?: boolean
  error?: string
  /** 失败发生在哪个阶段,决定日志用「提交失败」「拉取失败」还是「推送失败」措辞 */
  stage?: 'commit' | 'pull' | 'push'
}

const scheduleEnabled = ref(false)
const scheduleInterval = ref(30)
const scheduleUnit = ref<ScheduleUnit>('min')
const scheduleCommitNow = ref(true)
// 提交成功后自动 push 到远程(默认开启);没有远程/无上游时后端报错,只记日志不中断定时
const scheduleAutoPush = ref(true)
const scheduleMessageMode = ref<MessageMode>('default')
// 默认模式下的自定义提交信息:空串 = 不覆盖,按「全局默认信息 → chore 兜底」链取值
const scheduleCustomMessage = ref('')
const scheduleBusy = ref(false)
const nextCommitAt = ref(0)
const nowTick = ref(Date.now())
const scheduleLogs = ref<ScheduleLog[]>([])
// 启动时的工作目录快照:运行中若用户切换了项目目录,
// 继续自动提交会把变更提交到错误的仓库,必须拦下
const scheduleStartDir = ref('')

const UNIT_MS: Record<ScheduleUnit, number> = { min: 60_000, hour: 3_600_000, day: 86_400_000 }

const intervalMs = computed(() => {
  const v = Math.max(1, Number(scheduleInterval.value) || 1)
  return v * UNIT_MS[scheduleUnit.value]
})

// 设置持久化:启动状态不持久化(刷新后默认停止,避免用户不知情时后台一直在提交)
watch([scheduleInterval, scheduleUnit, scheduleCommitNow, scheduleMessageMode, scheduleCustomMessage, scheduleAutoPush], () => {
  try {
    localStorage.setItem(SCHEDULE_SETTINGS_KEY, JSON.stringify({
      interval: scheduleInterval.value,
      unit: scheduleUnit.value,
      commitNow: scheduleCommitNow.value,
      messageMode: scheduleMessageMode.value,
      customMessage: scheduleCustomMessage.value,
      autoPush: scheduleAutoPush.value
    }))
  } catch { /* 隐私模式等场景 localStorage 不可用,忽略 */ }
}, { deep: true })

try {
  const saved = JSON.parse(localStorage.getItem(SCHEDULE_SETTINGS_KEY) || '{}')
  if (saved.interval) scheduleInterval.value = Math.max(1, Number(saved.interval) || 30)
  if (saved.unit && UNIT_MS[saved.unit as ScheduleUnit]) scheduleUnit.value = saved.unit as ScheduleUnit
  if (typeof saved.commitNow === 'boolean') scheduleCommitNow.value = saved.commitNow
  if (saved.messageMode === 'ai' || saved.messageMode === 'default') scheduleMessageMode.value = saved.messageMode
  if (typeof saved.customMessage === 'string') scheduleCustomMessage.value = saved.customMessage
  // 没存过就保持默认 true;存过就尊重用户选择
  if (typeof saved.autoPush === 'boolean') scheduleAutoPush.value = saved.autoPush
} catch { /* 解析失败用默认值 */ }

// 「默认提交信息」实际会用的内容,用于输入框 placeholder 预览
const defaultMessagePreview = computed(() =>
  configStore.defaultCommitMessage || `chore: auto commit at ${fmtClock(Date.now())}`
)

// ──────────────────────────────────────────────
// 等效命令行:把当前定时提交设置翻译成等价的 `g` CLI 调用,
// 让用户能在终端里跑同样的定时任务(GUI 关掉后依然生效)。
// 参数名与 src/gitCommit.js 的解析保持一致:
//   -y                使用配置里的默认提交信息(不弹交互)
//   -m="<msg>"        指定提交信息
//   --ai              AI 生成提交信息
//   --interval=<秒>    提交间隔 —— 注意 CLI 单位是「秒」,界面是分钟/小时/天,需要换算
//   --path="<dir>"     工作目录
// 三档信息优先级与 runScheduledCommit 完全对齐:自定义信息 > 全局默认 > 时间戳兜底。
// 注意:CLI 每一轮(有/无本地变更)都会检查远程更新并在落后时自动 pull,
// 与界面定时提交的 sync-remote 步骤一致;有变更时顺序同为 add-all → commit → pull → push。
// ──────────────────────────────────────────────
const cliEquivalentCommand = computed(() => {
  const parts = ['g']
  const custom = scheduleCustomMessage.value.trim()
  if (scheduleMessageMode.value === 'ai') {
    parts.push('--ai')
  } else if (custom) {
    parts.push(`-m="${custom.replace(/"/g, '\\"')}"`)
  } else if (configStore.defaultCommitMessage) {
    parts.push('-y')
  } else {
    // 全局默认信息为空:界面走时间戳兜底,CLI 也用 -m 显式给出同款信息
    // (直接 -y 会拿到空提交信息,git commit 会以 empty message 中止)
    parts.push(`-m="chore: auto commit at ${fmtClock(Date.now())}"`)
  }
  parts.push(`--interval=${Math.round(intervalMs.value / 1000)}`)
  if (configStore.currentDirectory) parts.push(`--path="${configStore.currentDirectory}"`)
  return parts.join(' ')
})

// 界面上有、但 CLI 没有对应开关的行为差异 —— 只在这两条被关掉时提示,
// 避免平时给用户塞无用的说明文字。
const cliHints = computed(() => {
  const hints: string[] = []
  if (!scheduleCommitNow.value) hints.push($t('@CMDPANEL:命令行模式启动时会立即提交一次，没有跳过参数'))
  if (!scheduleAutoPush.value) hints.push($t('@CMDPANEL:命令行模式提交成功后会推送远程，没有关闭参数'))
  return hints
})

async function copyCliCommand() {
  try {
    await navigator.clipboard.writeText(cliEquivalentCommand.value)
    ElMessage.success($t('@CMDPANEL:命令行已复制'))
  } catch (e: any) {
    ElMessage.error(`${$t('@CMDPANEL:复制失败')}${e?.message ? ': ' + e.message : ''}`)
  }
}

let scheduleTimer: ReturnType<typeof setTimeout> | null = null
let tickTimer: ReturnType<typeof setInterval> | null = null

function armNextTimer() {
  if (!scheduleEnabled.value) return
  // 关键:先清掉可能存在的旧定时器再排新的。
  // 否则定时运行中点「立即提交一次」会再排一条链,提交频率就不再是设定间隔了。
  if (scheduleTimer) clearTimeout(scheduleTimer)
  nextCommitAt.value = Date.now() + intervalMs.value
  scheduleTimer = setTimeout(runScheduledCommit, intervalMs.value)
}

function toggleSchedule(running: boolean | string | number) {
  if (running) {
    scheduleEnabled.value = true
    scheduleStartDir.value = configStore.currentDirectory || ''
    nowTick.value = Date.now()
    tickTimer = setInterval(() => { nowTick.value = Date.now() }, 1000)
    if (scheduleCommitNow.value) {
      runScheduledCommit()
    } else {
      armNextTimer()
    }
    ElMessage.success($t('@CMDPANEL:定时提交已启动'))
  } else {
    scheduleEnabled.value = false
    if (scheduleTimer) { clearTimeout(scheduleTimer); scheduleTimer = null }
    if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
    nextCommitAt.value = 0
    ElMessage.info($t('@CMDPANEL:定时提交已停止'))
  }
}

onBeforeUnmount(() => {
  if (scheduleTimer) clearTimeout(scheduleTimer)
  if (tickTimer) clearInterval(tickTimer)
})

function pushLog(entry: ScheduleLog) {
  scheduleLogs.value.unshift(entry)
  // 只保留最近 20 条,防长时间运行内存膨胀
  if (scheduleLogs.value.length > 20) scheduleLogs.value.length = 20
}

// 日志文案:失败时要区分是提交、拉取还是推送阶段挂的,否则会显示成「提交失败: 推送失败」
function logText(log: ScheduleLog) {
  if (log.ok) return log.message
  if (log.stage === 'push') return $t('@CMDPANEL:推送失败')
  if (log.stage === 'pull') return `${$t('@CMDPANEL:拉取失败')}: ${log.error || ''}`
  return `${$t('@CMDPANEL:提交失败')}: ${log.error || ''}`
}

function fmtClock(ts: number) {
  const d = new Date(ts)
  const p = (n: number) => String(n).padStart(2, '0')
  return `${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`
}

const countdownText = computed(() => {
  if (!scheduleEnabled.value || !nextCommitAt.value) return ''
  const remain = Math.max(0, nextCommitAt.value - nowTick.value)
  const s = Math.floor(remain / 1000)
  const p = (n: number) => String(n).padStart(2, '0')
  const h = Math.floor(s / 3600)
  const m = Math.floor((s % 3600) / 60)
  const sec = s % 60
  return h > 0 ? `${p(h)}:${p(m)}:${p(sec)}` : `${p(m)}:${p(sec)}`
})

// 手动「立即提交一次」:不改调度状态,只跑一轮
async function commitOnceNow() {
  if (scheduleBusy.value) return
  await runScheduledCommit()
}

interface SyncRemoteResult {
  ok: boolean
  pulled: boolean
  behind: number
  error?: string
}

// 与 CLI judgeRemote 对齐:检查远程更新,落后则 git pull。
// 任何网络/解析错误都收敛成结果对象,不让异常打断定时调度链。
async function syncRemoteUpdates(): Promise<SyncRemoteResult> {
  try {
    const resp = await fetch('/api/sync-remote', { method: 'POST' })
    const data = await resp.json().catch(() => ({}))
    if (!data?.success) {
      return {
        ok: false,
        pulled: false,
        behind: Number(data?.behind) || 0,
        error: data?.error || $t('@CMDPANEL:拉取远程更新失败')
      }
    }
    return {
      ok: true,
      pulled: !!data.pulled,
      behind: Number(data.behind) || 0
    }
  } catch (e: any) {
    return {
      ok: false,
      pulled: false,
      behind: 0,
      error: e?.message || $t('@CMDPANEL:拉取远程更新失败')
    }
  }
}

async function runScheduledCommit() {
  if (scheduleBusy.value) return
  scheduleBusy.value = true
  try {
    if (!gitStore.isGitRepo) {
      pushLog({ time: Date.now(), message: '', ok: false, error: $t('@CMDPANEL:当前目录不是Git仓库') })
      return
    }

    // 目录守卫:项目目录变了就立刻停掉定时,绝不往错误的仓库里自动提交。
    // 仅对「定时运行中」生效 —— 手动点「立即提交一次」时 scheduleEnabled 为 false,
    // scheduleStartDir 还没被赋值(空串),若不限定会永远判定为「目录已切换」而误拦。
    if (scheduleEnabled.value && (configStore.currentDirectory || '') !== scheduleStartDir.value) {
      pushLog({
        time: Date.now(), message: '', ok: false,
        error: $t('@CMDPANEL:项目目录已切换，定时提交已自动停止')
      })
      scheduleEnabled.value = false
      if (scheduleTimer) { clearTimeout(scheduleTimer); scheduleTimer = null }
      if (tickTimer) { clearInterval(tickTimer); tickTimer = null }
      nextCommitAt.value = 0
      ElMessage.warning($t('@CMDPANEL:项目目录已切换，定时提交已自动停止'))
      return
    }

    // 1. 刷新工作区状态
    await gitStore.fetchStatusPorcelain()
    if (gitStore.fileList.length === 0) {
      // 无本地变更也同步远程更新（与 CLI judgeRemote 一致）：落后则 pull,再记跳过日志
      const noChangeSync = await syncRemoteUpdates()
      if (!noChangeSync.ok) {
        pushLog({
          time: Date.now(),
          message: '',
          ok: false,
          stage: 'pull',
          error: noChangeSync.error
        })
        return
      }
      pushLog({
        time: Date.now(),
        message: noChangeSync.pulled
          ? $t('@CMDPANEL:无变更，跳过本次提交（已拉取远程更新 {count} 个提交）', {
              count: noChangeSync.behind
            })
          : $t('@CMDPANEL:无变更，跳过本次提交'),
        ok: true,
        skipped: true
      })
      return
    }

    // 2. 生成提交信息
    let message = ''
    if (scheduleMessageMode.value === 'ai') {
      const res = await fetch('/api/config/generate-commit-message', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      })
      const data = await res.json()
      if (!data.success) {
        pushLog({ time: Date.now(), message: '', ok: false, error: data.error || $t('@CMDPANEL:AI 生成失败') })
        return
      }
      message = data.scope
        ? `${data.type}(${data.scope}): ${data.description}`
        : `${data.type}: ${data.description}`
    } else {
      const ts = fmtClock(Date.now())
      // 优先级:自定义信息 > 全局默认提交信息 > chore 时间戳兜底
      message = scheduleCustomMessage.value.trim()
        || configStore.defaultCommitMessage
        || `chore: auto commit at ${ts}`
    }

    // 3. 暂存全部变更(静默 fetch,不走 addAllToStage 免得每轮弹 toast)
    const addResp = await fetch('/api/add-all', { method: 'POST' })
    const addResult = await addResp.json()
    if (!addResult.success) {
      pushLog({ time: Date.now(), message, ok: false, error: addResult.error || 'git add 失败' })
      return
    }

    // 4. 提交(commitChanges 会顺带刷新状态和历史;锁定文件由后端 /api/commit 自动排除)
    const ok = await gitStore.commitChanges(message, false)
    pushLog({ time: Date.now(), message, ok })
    if (!ok) return

    // 5. 提交后同步远程更新（CLI 顺序:commit → pull → push）
    const syncResult = await syncRemoteUpdates()
    if (!syncResult.ok) {
      pushLog({
        time: Date.now(),
        message,
        ok: false,
        stage: 'pull',
        error: syncResult.error
      })
      return
    }
    if (syncResult.pulled) {
      pushLog({
        time: Date.now(),
        message: $t('@CMDPANEL:已拉取远程更新 {count} 个提交', { count: syncResult.behind }),
        ok: true
      })
    }

    // 6. 自动推送:仅在提交/同步成功后推;推送失败不影响定时继续(记一条日志即可,
    //    没有配置远程/无上游是很常见的状态,不该中断整个调度链)
    if (scheduleAutoPush.value) {
      const pushed = await gitStore.pushToRemote()
      if (!pushed) {
        pushLog({ time: Date.now(), message, ok: false, stage: 'push' })
      }
    }
  } catch (e: any) {
    pushLog({ time: Date.now(), message: '', ok: false, error: e?.message || String(e) })
  } finally {
    scheduleBusy.value = false
    // 链式调度:本轮跑完再排下一轮,间隔从「本轮完成时刻」起算
    if (scheduleEnabled.value) armNextTimer()
  }
}

// 高度调节
const panelHeight = ref(240)
const isResizing = ref(false)
const startY = ref(0)
const startHeight = ref(0)
const MIN_PANEL_HEIGHT = 120
const MAX_PANEL_HEIGHT = 600
const KEY_NUDGE_PX = 16

function startResize(e: MouseEvent) {
  isResizing.value = true
  startY.value = e.clientY
  startHeight.value = panelHeight.value
  document.addEventListener('mousemove', handleResize)
  document.addEventListener('mouseup', stopResize)
  e.preventDefault()
}

function handleResize(e: MouseEvent) {
  if (!isResizing.value) return
  const deltaY = startY.value - e.clientY
  panelHeight.value = Math.max(MIN_PANEL_HEIGHT, Math.min(MAX_PANEL_HEIGHT, startHeight.value + deltaY))
}

function stopResize() {
  isResizing.value = false
  document.removeEventListener('mousemove', handleResize)
  document.removeEventListener('mouseup', stopResize)
}

// OPT-4: 键盘方向键调高度,纯键盘用户也能调整面板尺寸
function onResizeKeydown(event: KeyboardEvent) {
  if (event.key === 'ArrowUp') {
    event.preventDefault()
    panelHeight.value = Math.min(MAX_PANEL_HEIGHT, panelHeight.value + KEY_NUDGE_PX)
  } else if (event.key === 'ArrowDown') {
    event.preventDefault()
    panelHeight.value = Math.max(MIN_PANEL_HEIGHT, panelHeight.value - KEY_NUDGE_PX)
  } else if (event.key === 'Home') {
    event.preventDefault()
    panelHeight.value = MAX_PANEL_HEIGHT
  } else if (event.key === 'End') {
    event.preventDefault()
    panelHeight.value = MIN_PANEL_HEIGHT
  }
}

// 执行命令
async function runCommand(cmd: any) {
  const id = String(cmd.id || cmd.name)
  if (isRunning.value[id]) return

  const targetDir = cmd.directory || configStore.currentDirectory || ''
  // 将所有参数替换为默认值（无默认值的留空）
  const paramsMap: Record<string, string> = {}
  if (Array.isArray(cmd.params)) {
    for (const p of cmd.params) {
      paramsMap[p.name] = p.defaultValue || ''
    }
  }
  const commandText = replaceVariables(cmd.command, paramsMap)

  isRunning.value[id] = true
  try {
    const resp = await fetch('/api/exec-in-terminal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ command: commandText, workingDirectory: targetDir })
    })
    const result = await resp.json()
    if (result?.success) {
      ElMessage.success($t('@CMDPANEL:已在新终端中执行', { name: cmd.name }))
      window.dispatchEvent(new Event('zen-gitsync:terminal-session-created'))
    } else {
      ElMessage.error(result?.error || $t('@CMDPANEL:执行失败'))
    }
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@CMDPANEL:执行失败'))
  } finally {
    isRunning.value[id] = false
  }
}
</script>

<template>
  <div class="custom-commands-panel">
    <div class="panel-header accordion-header" @click="toggleCollapsed">
      <div class="header-left">
        <el-icon class="accordion-chevron" :class="{ 'is-collapsed': collapsed }">
          <!-- chevron-right.svg（Tabler icons，MIT）：展开态由 CSS 旋转 90° -->
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M9 6l6 6l-6 6" />
          </svg>
        </el-icon>
        <!-- list-details.svg（Tabler icons，MIT）：原 command-list 精灵 -->
        <svg class="cmd-panel-icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
          <path d="M13 5h8" />
          <path d="M13 9h5" />
          <path d="M13 15h8" />
          <path d="M13 19h5" />
          <path d="M3 5a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1l0-4" />
          <path d="M3 15a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v4a1 1 0 0 1-1 1h-4a1 1 0 0 1-1-1l0-4" />
        </svg>
        <span class="panel-title">{{ $t('@CMDPANEL:自定义命令') }}</span>
      </div>
      <div class="header-right" @click.stop>
        <IconButton
          size="small"
          :tooltip="$t('@CMDPANEL:管理命令')"
          @click="openManager"
        >
          <el-icon>
            <!-- settings.svg（Tabler icons，MIT） -->
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M10.325 4.317c.426-1.756 2.924-1.756 3.35 0a1.724 1.724 0 0 0 2.573 1.066c1.543-.94 3.31.826 2.37 2.37a1.724 1.724 0 0 0 1.065 2.572c1.756.426 1.756 2.924 0 3.35a1.724 1.724 0 0 0-1.066 2.573c.94 1.543-.826 3.31-2.37 2.37a1.724 1.724 0 0 0-2.572 1.065c-.426 1.756-2.924 1.756-3.35 0a1.724 1.724 0 0 0-2.573-1.066c-1.543.94-3.31-.826-2.37-2.37a1.724 1.724 0 0 0-1.065-2.572c-1.756-.426-1.756-2.924 0-3.35a1.724 1.724 0 0 0 1.066-2.573c-.94-1.543.826-3.31 2.37-2.37c1 .608 2.296.07 2.572-1.065" />
              <path d="M9 12a3 3 0 1 0 6 0a3 3 0 0 0-6 0" />
            </svg>
          </el-icon>
        </IconButton>
      </div>
    </div>

    <!-- 拖拽调高度（展开时显示） OPT-4: 补 role/tabindex/aria-orientation + 键盘 nudge -->
    <div
      v-show="!collapsed"
      class="resize-handle"
      role="separator"
      tabindex="0"
      aria-orientation="horizontal"
      :aria-valuenow="panelHeight"
      :aria-valuemin="MIN_PANEL_HEIGHT"
      :aria-valuemax="MAX_PANEL_HEIGHT"
      :aria-label="$t('@CMDPANEL:调整自定义命令面板高度（上下方向键）')"
      @mousedown="startResize"
      @keydown="onResizeKeydown"
    />

    <div v-if="!collapsed && commands.length === 0" class="empty-container">
      <svg class="empty-icon" viewBox="0 0 1024 1024" width="40" height="40">
        <path fill="currentColor" d="M832 384H576V128H192v768h640V384zm-26.496-64L640 154.496V320h165.504zM160 64h480l256 256v608a32 32 0 0 1-32 32H160a32 32 0 0 1-32-32V96a32 32 0 0 1 32-32z"/>
      </svg>
      <p class="empty-text">{{ $t('@CMDPANEL:暂无自定义命令') }}</p>
      <el-button size="small" text type="primary" @click="openManager">
        {{ $t('@CMDPANEL:去添加') }}
      </el-button>
    </div>

    <div v-else-if="!collapsed" class="commands-list" :style="{ maxHeight: panelHeight + 'px' }">
      <div
        v-for="cmd in commands"
        :key="cmd.id || cmd.name"
        class="command-item"
        :class="{ running: isRunning[String(cmd.id || cmd.name)] }"
        @click="runCommand(cmd)"
      >
        <div class="command-left">
          <el-icon class="play-icon" :class="{ 'is-loading': isRunning[String(cmd.id || cmd.name)] }">
            <!-- player-play.svg / loader.svg（Tabler icons，MIT）：
                 空闲 = 播放；运行中 = 辐射状 busy 图标（点击运行中的条目无操作，纯状态） -->
            <svg v-if="!isRunning[String(cmd.id || cmd.name)]" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M7 4v16l13-8l-13-8" />
            </svg>
            <svg v-else viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M12 6l0-3" />
              <path d="M16.25 7.75l2.15-2.15" />
              <path d="M18 12l3 0" />
              <path d="M16.25 16.25l2.15 2.15" />
              <path d="M12 18l0 3" />
              <path d="M7.75 16.25l-2.15 2.15" />
              <path d="M6 12l-3 0" />
              <path d="M7.75 7.75l-2.15-2.15" />
            </svg>
          </el-icon>
          <div class="command-info">
            <span class="command-name">{{ cmd.name }}</span>
            <span v-if="cmd.description" class="command-desc">{{ cmd.description }}</span>
            <span v-else class="command-desc command-text">{{ cmd.command }}</span>
          </div>
        </div>
      </div>
    </div>

    <!-- 定时提交:按间隔自动 add-all + commit,支持默认信息 / AI 生成 -->
    <div class="schedule-section" :class="{ 'is-running': scheduleEnabled }">
      <div class="schedule-header">
        <div class="schedule-header-left">
          <el-icon class="schedule-icon">
            <!-- clock.svg（Tabler icons，MIT） -->
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0-18 0" />
              <path d="M12 7v5l3 3" />
            </svg>
          </el-icon>
          <span class="schedule-title">{{ $t('@CMDPANEL:定时提交') }}</span>
          <span v-if="scheduleEnabled && countdownText" class="schedule-countdown">
            {{ $t('@CMDPANEL:下次提交') }} {{ countdownText }}
          </span>
        </div>
        <div class="schedule-header-right" @click.stop>
          <el-switch
            v-model="scheduleEnabled"
            :disabled="!gitStore.isGitRepo || (!scheduleEnabled && scheduleBusy)"
            :aria-label="$t('@CMDPANEL:定时提交')"
            @change="toggleSchedule"
          />
        </div>
      </div>

      <div class="schedule-body">
        <div class="schedule-row">
          <span class="schedule-label">{{ $t('@CMDPANEL:提交间隔') }}</span>
          <div class="schedule-controls">
            <el-input-number
              v-model="scheduleInterval"
              :min="1"
              :max="999"
              :step="scheduleUnit === 'min' ? 5 : 1"
              size="small"
              controls-position="right"
              class="schedule-interval-input"
              :disabled="scheduleEnabled"
            />
            <el-select
              v-model="scheduleUnit"
              size="small"
              class="schedule-unit-select"
              :disabled="scheduleEnabled"
            >
              <el-option :label="$t('@CMDPANEL:分钟')" value="min" />
              <el-option :label="$t('@CMDPANEL:小时')" value="hour" />
              <el-option :label="$t('@CMDPANEL:天')" value="day" />
            </el-select>
            <el-checkbox
              v-model="scheduleCommitNow"
              size="small"
              :disabled="scheduleEnabled"
              class="schedule-commit-now"
            >
              {{ $t('@CMDPANEL:启动时立即提交一次') }}
            </el-checkbox>
          </div>
        </div>

        <div class="schedule-row">
          <span class="schedule-label">{{ $t('@CMDPANEL:提交信息') }}</span>
          <div class="schedule-controls">
            <el-radio-group
              v-model="scheduleMessageMode"
              size="small"
              :disabled="scheduleEnabled"
            >
              <el-radio value="default">{{ $t('@CMDPANEL:默认提交信息') }}</el-radio>
              <el-radio value="ai">
                {{ $t('@CMDPANEL:AI 生成') }}
                <el-tooltip placement="top" effect="dark" :show-after="200">
                  <template #content>
                    <span>{{ $t('@CMDPANEL:使用通用设置中已配置的默认模型，按当前变更生成 Conventional Commits 信息') }}</span>
                  </template>
                  <el-icon class="schedule-help-icon"><svg viewBox="0 0 1024 1024" xmlns="http://www.w3.org/2000/svg"><path fill="currentColor" d="M512 64a448 448 0 1 1 0 896 448 448 0 0 1 0-896zm0 64a384 384 0 1 0 0 768 384 384 0 0 0 0-768zm0 128a96 96 0 0 1 96 96c0 36.032-20.864 64.192-51.392 82.752-8.832 5.376-16.832 9.6-27.264 14.272l-5.312 2.368v16.832a32 32 0 0 1-63.488 5.632L448 576v-64a32 32 0 0 1 32-32c22.528 0 32.896-3.776 44.48-10.816C537.344 461.632 544 452.032 544 416a32 32 0 0 0-64 0 32 32 0 0 1-64 0 96 96 0 0 1 96-96zm0 416a40 40 0 1 1 0-80 40 40 0 0 1 0 80z"/></svg></el-icon>
                </el-tooltip>
              </el-radio>
            </el-radio-group>
            <el-button
              size="small"
              class="schedule-once-btn"
              :disabled="!gitStore.isGitRepo || scheduleBusy"
              :loading="scheduleBusy"
              @click="commitOnceNow"
            >
              {{ $t('@CMDPANEL:立即提交一次') }}
            </el-button>
          </div>
        </div>

        <!-- 默认模式:展示实际会用的信息并可编辑;留空则回落到全局默认/时间戳兜底 -->
        <div v-if="scheduleMessageMode === 'default'" class="schedule-row">
          <span class="schedule-label">{{ $t('@CMDPANEL:信息内容') }}</span>
          <div class="schedule-controls">
            <el-input
              v-model="scheduleCustomMessage"
              size="small"
              class="schedule-message-input"
              :placeholder="defaultMessagePreview"
              :maxlength="200"
              clearable
              :disabled="scheduleEnabled"
            />
          </div>
        </div>

        <div class="schedule-row">
          <span class="schedule-label">{{ $t('@CMDPANEL:推送') }}</span>
          <div class="schedule-controls">
            <el-checkbox
              v-model="scheduleAutoPush"
              size="small"
              :disabled="scheduleEnabled"
            >
              {{ $t('@CMDPANEL:提交后自动推送到远程') }}
            </el-checkbox>
          </div>
        </div>

        <!-- 等效命令行:把当前设置翻译成等价的 CLI 调用,可一键复制到终端执行 -->
        <div class="schedule-row schedule-cli-row">
          <span class="schedule-label">{{ $t('@CMDPANEL:等效命令行') }}</span>
          <div class="schedule-controls">
            <div class="schedule-cli-box">
              <code class="schedule-cli-text">{{ cliEquivalentCommand }}</code>
              <IconButton
                size="small"
                :tooltip="$t('@CMDPANEL:复制命令行')"
                custom-class="schedule-cli-copy"
                @click="copyCliCommand"
              >
                <el-icon><CopyDocument /></el-icon>
              </IconButton>
            </div>
          </div>
        </div>
        <div v-if="cliHints.length > 0" class="schedule-cli-hints">
          <div v-for="(hint, idx) in cliHints" :key="idx" class="schedule-cli-hint">
            {{ hint }}
          </div>
        </div>

        <!-- 运行日志:只展示最近几条 -->
        <div v-if="scheduleLogs.length > 0" class="schedule-logs">
          <div
            v-for="(log, idx) in scheduleLogs.slice(0, 3)"
            :key="log.time + '-' + idx"
            class="schedule-log-item"
            :class="{ 'is-error': !log.ok, 'is-skipped': log.skipped }"
          >
            <span class="schedule-log-time">{{ fmtClock(log.time) }}</span>
            <span class="schedule-log-text">
              {{ logText(log) }}
            </span>
          </div>
        </div>
      </div>
    </div>
  </div>

  <!-- 命令管理弹窗 -->
  <CustomCommandManager
    v-model:visible="managerVisible"
    :fullscreen="true"
    @execute-command="runCommand"
  />
</template>

<style scoped>
.custom-commands-panel {
  position: relative;
  background: var(--bg-container);
  border-radius: 0;
  overflow: hidden;
  box-shadow: var(--shadow-md);
}

.resize-handle {
  position: absolute;
  top: 0;
  left: 0;
  right: 0;
  height: 8px;
  cursor: var(--cursor-row-resize);
  z-index: 10;
  transition: background var(--transition-base) ease;
  /* OPT-4: padding 提命中区,背景只画在 content-box 不影响视觉 */
  padding: 2px 0;
  background: transparent;
  background-clip: content-box;
  box-sizing: border-box;
}

.resize-handle:focus-visible {
  outline: none;
}

.resize-handle:focus-visible::before {
  background: var(--color-primary) !important;
  box-shadow: 0 0 0 2px var(--focus-ring-color);
}

.resize-handle::before {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  transform: translate(-50%, -50%);
  width: 40px;
  height: 3px;
  border-radius: var(--radius-xs);
  background: transparent;
  transition: background var(--transition-base) ease;
}

.resize-handle:hover::before {
  background: rgba(102, 126, 234, 0.4);
}

.resize-handle:active::before {
  background: rgba(102, 126, 234, 0.7);
}

.accordion-header {
  cursor: pointer;
  user-select: none;
}

.accordion-header:hover {
  background: var(--bg-input-hover) !important;
}

.accordion-chevron {
  color: var(--text-secondary);
  transition: transform var(--transition-base) ease;
  transform: rotate(90deg);
  flex-shrink: 0;
}

.accordion-chevron.is-collapsed {
  transform: rotate(0deg);
}

.panel-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px 4px 5px var(--spacing-md);
  background: var(--bg-input);
}

.header-left {
  display: flex;
  align-items: center;
  gap: 8px;
}

.cmd-panel-icon {
  width: 16px;
  height: 16px;
  color: var(--color-primary);
}

.panel-title {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.header-right {
  display: flex;
  align-items: center;
  gap: 2px;
}

.empty-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 16px 12px;
  gap: 6px;
}

.empty-icon {
  color: var(--text-meta);
  opacity: 0.5;
}

.empty-text {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  margin: 0;
}

.commands-list {
  overflow-y: auto;
  overflow-x: hidden;
}

.command-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 5px var(--spacing-md);
  cursor: pointer;
  transition: background var(--transition-fast) ease;
  border-bottom: 1px solid var(--border-color-light);
  user-select: none;
}

.command-item:last-child {
  border-bottom: none;
}

.command-item:hover {
  background: var(--bg-hover);
}

.command-item.running {
  opacity: 0.7;
  cursor: not-allowed;
}

.command-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.play-icon {
  flex-shrink: 0;
  font-size: var(--font-size-base);
  color: var(--color-primary);
  opacity: 0.85;
  transition: opacity var(--transition-fast);
}

.command-item:hover .play-icon {
  opacity: 1;
}

.command-info {
  display: flex;
  flex-direction: column;
  min-width: 0;
}

.command-name {
  font-size: var(--font-size-sm);
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.command-desc {
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  margin-top: 1px;
}

.command-text {
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
}

/* ── 定时提交区块 ── */
.schedule-section {
  border-top: 1px solid var(--border-color-light);
  background: var(--bg-input);
}

.schedule-header {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 5px var(--spacing-md);
}

.schedule-header-left {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.schedule-icon {
  font-size: var(--font-size-base);
  color: var(--color-primary);
  flex-shrink: 0;
}

.schedule-title {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--text-primary);
}

.schedule-countdown {
  font-size: var(--font-size-xs);
  color: var(--color-success-dark);
  font-family: var(--font-mono);
  white-space: nowrap;
}

.schedule-header-right {
  display: flex;
  align-items: center;
}

.schedule-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 2px var(--spacing-md) var(--spacing-md);
}

/* 每行 = 固定左列标签 + 控件组。
   标签列宽 52 + gap 8 = 60px，与 .schedule-cli-hints 的 padding-left 同一口径，
   所有控件都从这一条左边界开始。
   注意这里**不给 .schedule-row 开 flex-wrap**：一旦整行换行，第二行会从 x=0 起
   （贴着侧栏边），与上一行控件差 60px —— 这就是之前「分钟/复选框掉到第二行、
   对齐全断」的成因。现在改成让控件组自己换行（.schedule-controls 带 flex-wrap），
   换行后仍然对齐在 60px 那条线上。 */
.schedule-row {
  display: flex;
  align-items: flex-start;
  gap: 8px;
}

.schedule-controls {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  row-gap: 6px;
  flex: 1 1 auto;
  min-width: 0;
}

.schedule-label {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  flex-shrink: 0;
  min-width: 52px;
  /* 行盒高度写死成控件高度（--control-height-sm = 24px），
     这样 align-items:flex-start 下标签文字仍然与同行控件垂直居中 ——
     等价命令那行控件更高时，标签留在第一行而不是被拉到中间。 */
  line-height: 24px;
}

/* 提交间隔是一个值：数字框 + 单位下拉必须同行、同高、相邻。
   窄侧栏（180px）下这对会一起换行，不拆开。 */
.schedule-interval-input {
  flex: 0 0 78px;
  width: 78px;
}

.schedule-unit-select {
  flex: 0 0 72px;
  width: 72px;
}

.schedule-commit-now {
  margin-left: 0;
}

/* 控件组的出现压缩了单选项的可用宽度：EP 默认给 .el-radio 30px 右外边距。
   实测两枚（默认提交信息 92px + AI 生成 73px）+ 30px = 195，而控件列只有 175px
   → 各自掉一行。收到 8px 后 173 ≤ 175，回到同一行。 */
.schedule-section :deep(.el-radio) {
  margin-right: 8px;
}

.schedule-section :deep(.el-radio:last-of-type) {
  margin-right: 0;
}

.schedule-commit-now :deep(.el-checkbox__label) {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
}

/* 「立即提交一次」跟在校验项后面，不再 margin-left:auto 甩到右端 ——
   它属于这一行，不属于行的另一端。 */
.schedule-once-btn {
  margin-left: 0;
}

.schedule-message-input {
  flex: 1;
  min-width: 160px;
}

.schedule-message-input :deep(.el-input__inner) {
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
}

.schedule-help-icon {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  margin-left: 2px;
  vertical-align: middle;
  cursor: help;
}

/* ── 等效命令行 ── */
.schedule-cli-row {
  align-items: flex-start;
}

.schedule-cli-row .schedule-controls {
  align-items: flex-start;
}

.schedule-cli-box {
  flex: 1 1 auto;
  min-width: 0;
  width: 100%;
  display: flex;
  align-items: flex-start;
  gap: 2px;
  padding: 3px 2px 3px 6px;
  background: var(--bg-container);
  border: 1px solid var(--border-color-light);
  border-radius: var(--radius-xs);
}

.schedule-cli-text {
  flex: 1;
  min-width: 0;
  font-family: var(--font-mono);
  font-size: var(--font-size-xs);
  line-height: 1.5;
  color: var(--text-secondary);
  /* 窄侧栏里命令普遍超宽:换行显示完整内容,而不是横向截断 */
  white-space: pre-wrap;
  word-break: break-all;
  /* 单击即全选整条命令,方便手动复制(不依赖剪贴板权限) */
  user-select: all;
}

:deep(.schedule-cli-copy) {
  flex-shrink: 0;
}

.schedule-cli-hints {
  display: flex;
  flex-direction: column;
  gap: 1px;
  padding-left: 60px;
}

.schedule-cli-hint {
  font-size: var(--font-size-xs);
  line-height: 1.5;
  color: var(--text-meta);
}

.schedule-cli-hint::before {
  content: '·';
  margin-right: 4px;
}

.schedule-logs {
  display: flex;
  flex-direction: column;
  gap: 2px;
  max-height: 66px;
  overflow-y: auto;
  background: var(--bg-container);
  border-radius: var(--radius-xs);
  padding: 4px 6px;
}

.schedule-log-item {
  display: flex;
  align-items: baseline;
  gap: 8px;
  font-size: var(--font-size-xs);
  line-height: 1.6;
  min-width: 0;
}

.schedule-log-time {
  font-family: var(--font-mono);
  color: var(--text-meta);
  flex-shrink: 0;
}

.schedule-log-text {
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  min-width: 0;
}

.schedule-log-item.is-error .schedule-log-text {
  color: var(--color-danger-dark);
}

.schedule-log-item.is-skipped .schedule-log-text {
  color: var(--text-meta);
  font-style: italic;
}
</style>
