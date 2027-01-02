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
import { ref, computed, onMounted, onBeforeUnmount, watch } from 'vue'
import { $t } from '@/lang/static'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Trash as Delete, Pencil as Edit } from 'kubai-icons-vue/line'
import { FilePickerModal as FilePicker } from 'local-file-picker/client'
import { MindMap, markdownToMindMap, type MindMapNode } from 'flow-mindmap'
import 'flow-mindmap/style.css'
import { useMindmapStore, isUnderDir } from '@/stores/mindmapStore'
import { useConfigStore } from '@/stores/configStore'
import { useLocaleStore } from '@/stores/localeStore'
import { openPathInFileManager } from '@/composables/useDirectoryOpenActions'
import { storeToRefs } from 'pinia'
import EmptyState from '@/components/EmptyState.vue'

const store = useMindmapStore()
const configStore = useConfigStore()
const { currentLocale } = storeToRefs(useLocaleStore())

// local-file-picker 主题跟随系统配置
const isDark = computed(() => configStore.resolvedTheme === 'dark')

// MindMap 组件 ref — 用 expose 方法做 exportData / getMarkdown 等
const mmRef = ref<InstanceType<typeof MindMap> | null>(null)

// 目录选择（local-file-picker）：一次可多选目录
const filePickerVisible = ref(false)

function openDirPicker() {
  filePickerVisible.value = true
}

async function onPickerConfirm(paths: string[]) {
  filePickerVisible.value = false
  const list = (paths || []).filter(Boolean)
  if (list.length === 0) return
  try {
    const added = await store.addDirs(list)
    if (added > 0) {
      ElMessage.success($t('@MINDMAP:已添加目录', { n: added }))
    } else {
      ElMessage.info($t('@MINDMAP:重复目录已忽略'))
    }
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:读取目录失败'))
  }
}

// 分组折叠状态（key = 目录路径，不持久化）
const collapsedGroups = ref<Record<string, boolean>>({})

function toggleGroup(dir: string) {
  collapsedGroups.value = { ...collapsedGroups.value, [dir]: !collapsedGroups.value[dir] }
  // 点击分组头即把它设为「新建 / 从 MD 导入」的目标目录
  store.activeDir = dir
}

function baseName(dir: string): string {
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
  return parts[parts.length - 1] || dir
}

// 分组头第二行只放「上级目录」：目录名上面那行已经有了，绝对路径在 240px 宽里
// 从尾部截断后只剩盘符和 workspace 这类人人都有的段，等于什么都没说。
function parentLabel(dir: string): string {
  const sep = dir.includes('\\') ? '\\' : '/'
  const parts = dir.replace(/[\\/]+$/, '').split(/[\\/]/)
  parts.pop()
  if (!parts.length) return dir
  const tail = parts.slice(-2)
  return (parts.length > 2 ? '…' + sep : '') + tail.join(sep)
}

function isActiveDir(dir: string): boolean {
  return !!store.activeDir && store.activeDir.toLowerCase() === dir.toLowerCase()
}

// 解析「新建 / 导入」的目标目录；解析不出时给出提示
function pickTargetDir(): string | null {
  const { dir, ambiguous } = store.resolveTargetDir()
  if (dir) return dir
  ElMessage.warning(
    ambiguous
      ? $t('@MINDMAP:请选择目标目录')
      : $t('@MINDMAP:请先添加目录')
  )
  return null
}

// 新建文件（explicitDir 来自分组头的「在此新建」）
async function handleNewFile(explicitDir?: string) {
  const targetDir = explicitDir || pickTargetDir()
  if (!targetDir) return
  if (explicitDir) store.activeDir = explicitDir
  if (!(await confirmDiscardIfDirty())) return
  let name = ''
  try {
    const res = await ElMessageBox.prompt(
      $t('@MINDMAP:输入文件名提示'),
      $t('@MINDMAP:新建思维导图'),
      {
        confirmButtonText: $t('@MINDMAP:新建'),
        cancelButtonText: $t('@MINDMAP:取消'),
        inputPlaceholder: $t('@MINDMAP:文件名占位'),
        inputValidator: (v: string) => {
          if (!v || !v.trim()) return $t('@MINDMAP:名称不能为空')
          if (/[\\/:*?"<>|]/.test(v)) return $t('@MINDMAP:名称含非法字符')
          return true
        }
      }
    )
    name = res.value.trim()
  } catch {
    return
  }
  try {
    await store.createFile(name, true, targetDir)
    ElMessage.success($t('@MINDMAP:已新建并打开'))
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:新建失败'))
  }
}

// 保存
async function handleSave(silent = false) {
  if (!store.current) return
  try {
    const content = mmRef.value?.exportData()
    if (!content) {
      if (!silent) ElMessage.warning($t('@MINDMAP:无法获取数据'))
      return
    }
    await store.saveCurrent(content)
    if (!silent) ElMessage.success($t('@MINDMAP:已保存'))
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:保存失败'))
  }
}

// Debounce 自动保存 — 编辑停止 1500ms 后静默写盘
const AUTOSAVE_DELAY = 1500
let autosaveTimer: ReturnType<typeof setTimeout> | null = null

function scheduleAutosave() {
  if (!store.current || !store.dirty) return
  if (autosaveTimer) clearTimeout(autosaveTimer)
  autosaveTimer = setTimeout(() => {
    autosaveTimer = null
    if (store.current && store.dirty) {
      handleSave(true)
    }
  }, AUTOSAVE_DELAY)
}

function cancelAutosave() {
  if (autosaveTimer) {
    clearTimeout(autosaveTimer)
    autosaveTimer = null
  }
}

// 切换文件（带 dirty 确认）
async function confirmDiscardIfDirty(): Promise<boolean> {
  if (!store.dirty || !store.current) return true
  try {
    await ElMessageBox.confirm(
      $t('@MINDMAP:未保存提示', { title: store.current.title }),
      $t('@MINDMAP:未保存的改动'),
      {
        confirmButtonText: $t('@MINDMAP:保存'),
        cancelButtonText: $t('@MINDMAP:丢弃'),
        distinguishCancelAndClose: true,
        type: 'warning'
      }
    )
    cancelAutosave()
    const content = mmRef.value?.exportData()
    if (content) {
      await store.saveCurrent(content)
      ElMessage.success($t('@MINDMAP:已保存'))
    }
    return true
  } catch (action) {
    if (action === 'cancel') {
      cancelAutosave()
      return true
    }
    return false
  }
}

async function handleOpenFile(filePath: string) {
  if (store.current && store.current.path === filePath) return
  if (!(await confirmDiscardIfDirty())) return
  try {
    await store.openFile(filePath, true)
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:打开失败'))
  }
}

// 移除目录（只从列表移除，不删除磁盘文件）
async function handleRemoveDir(dir: string) {
  const holdsCurrent = !!store.current && isUnderDir(store.current.path, dir)
  let message = $t('@MINDMAP:确认移除目录提示', { dir })
  if (holdsCurrent) message = `${message} ${$t('@MINDMAP:当前文件将保持打开')}`
  try {
    await ElMessageBox.confirm(message, $t('@MINDMAP:移除目录'), {
      confirmButtonText: $t('@MINDMAP:移除目录'),
      cancelButtonText: $t('@MINDMAP:取消'),
      type: 'warning'
    })
  } catch {
    return
  }
  store.removeDir(dir)
  ElMessage.success($t('@MINDMAP:已移除目录'))
}

// ── 目录右键菜单 ────────────────────────────────────────────────
// 目录上的操作（打开目录 / 在此新建 / 移除目录）统一收进右键菜单：
// 行内 hover 按钮会随鼠标出现/消失, 容易误点, 且每个分组头都要为它留出遮罩位置。
interface DirCtxMenu {
  x: number
  y: number
  dir: string
}
const ctxMenu = ref<DirCtxMenu | null>(null)

function openDirContextMenu(e: MouseEvent, dir: string) {
  e.preventDefault()
  ctxMenu.value = { x: e.clientX, y: e.clientY, dir }
}

function closeCtxMenu() {
  ctxMenu.value = null
}

// 在系统文件管理器 / 访达里打开目录
async function ctxOpenDir() {
  const dir = ctxMenu.value?.dir
  closeCtxMenu()
  if (!dir) return
  const r = await openPathInFileManager(dir)
  if (r.success) ElMessage.success(r.message || $t('@MINDMAP:已在文件管理器中打开'))
  else ElMessage.error(r.error || $t('@MINDMAP:打开目录失败'))
}

// 在该目录下新建思维导图（等价原分组头的「在此新建」）
function ctxNewFile() {
  const dir = ctxMenu.value?.dir
  closeCtxMenu()
  if (dir) handleNewFile(dir)
}

function ctxRemoveDir() {
  const dir = ctxMenu.value?.dir
  closeCtxMenu()
  if (dir) handleRemoveDir(dir)
}

// 删除 / 重命名
async function handleDelete(file: { path: string; title: string }) {
  try {
    await ElMessageBox.confirm(
      $t('@MINDMAP:确认删除提示', { title: file.title }),
      $t('@MINDMAP:删除'),
      {
        confirmButtonText: $t('@MINDMAP:删除'),
        cancelButtonText: $t('@MINDMAP:取消'),
        type: 'warning'
      }
    )
  } catch {
    return
  }
  try {
    await store.deleteFile(file.path)
    ElMessage.success($t('@MINDMAP:已删除'))
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:删除失败'))
  }
}

async function handleRename(file: { path: string; title: string }) {
  let newName = ''
  try {
    const res = await ElMessageBox.prompt(
      $t('@MINDMAP:输入新名称提示'),
      $t('@MINDMAP:重命名'),
      {
        confirmButtonText: $t('@MINDMAP:确定'),
        cancelButtonText: $t('@MINDMAP:取消'),
        inputValue: file.title,
        inputValidator: (v: string) => {
          if (!v || !v.trim()) return $t('@MINDMAP:名称不能为空')
          if (/[\\/:*?"<>|]/.test(v)) return $t('@MINDMAP:名称含非法字符')
          return true
        }
      }
    )
    newName = res.value.trim()
  } catch {
    return
  }
  try {
    await store.renameFile(file.path, newName)
    ElMessage.success($t('@MINDMAP:已重命名'))
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:重命名失败'))
  }
}

// MindMap 事件
function onMindMapChange(_node: MindMapNode) {
  store.markDirty()
  scheduleAutosave()
}
function onMindMapSelect(_nodes: MindMapNode[] | null) {
  // flow-mindmap 0.5.0 builtInDrawers 模式下,选择高亮由组件内部处理。
}

// 从 markdown 导入（explicitDir 来自分组头的「在此新建」入口）
async function handleImportMarkdown(explicitDir?: string) {
  const targetDir = explicitDir || pickTargetDir()
  if (!targetDir) return
  let md = ''
  let name = ''
  try {
    const res = await ElMessageBox.prompt(
      $t('@MINDMAP:粘贴Markdown提示'),
      $t('@MINDMAP:从Markdown导入'),
      {
        confirmButtonText: $t('@MINDMAP:导入'),
        cancelButtonText: $t('@MINDMAP:取消'),
        inputType: 'textarea',
        inputPlaceholder: $t('@MINDMAP:Markdown占位'),
        inputValidator: (v: string) => {
          if (!v || !v.trim()) return $t('@MINDMAP:内容不能为空')
          return true
        }
      }
    )
    md = res.value
  } catch {
    return
  }
  try {
    const res = await ElMessageBox.prompt(
      $t('@MINDMAP:输入文件名提示'),
      $t('@MINDMAP:文件名'),
      {
        confirmButtonText: $t('@MINDMAP:新建'),
        cancelButtonText: $t('@MINDMAP:取消'),
        inputValidator: (v: string) => {
          if (!v || !v.trim()) return $t('@MINDMAP:名称不能为空')
          if (/[\\/:*?"<>|]/.test(v)) return $t('@MINDMAP:名称含非法字符')
          return true
        }
      }
    )
    name = res.value.trim()
  } catch {
    return
  }
  try {
    await store.createFile(name, true, targetDir)
    const data = markdownToMindMap(md, name)
    const json = JSON.stringify(data, null, 2)
    await store.saveCurrent(json)
    ElMessage.success($t('@MINDMAP:已导入'))
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:导入失败'))
  }
}

// 导出 markdown（复制到剪贴板）
async function handleExportMarkdown() {
  if (!mmRef.value) return
  try {
    const md = mmRef.value.getMarkdown()
    await navigator.clipboard.writeText(md)
    ElMessage.success($t('@MINDMAP:已复制Markdown'))
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MINDMAP:复制失败'))
  }
}

// 快捷键 Ctrl+S 保存
function onKeydown(e: KeyboardEvent) {
  if ((e.ctrlKey || e.metaKey) && e.key === 's') {
    e.preventDefault()
    if (store.current && store.dirty) {
      cancelAutosave()
      handleSave()
    }
  }
}

// 当前 content 变化时，用 key 强制 MindMap 重新挂载
const mmKey = ref(0)
watch(
  () => store.current?.path,
  () => {
    mmKey.value++
  }
)

// flow-mindmap 0.5.0 builtInDrawers 模式:
// MindMap 默认 builtInDrawers=true,组件内部自渲染 Drawer + Panel
// (settings/data/markdown/note/outline)。canvas-toggle-preview 仍 emit
// 给宿主控制 previewMode。
const previewMode = ref(false)

function onCanvasTogglePreview() {
  previewMode.value = !previewMode.value
}

// 把 store.current.content 解析成 MindMap 的 data prop
const mmData = computed(() => {
  const c = store.current?.content
  if (!c) return null
  try {
    return JSON.parse(c)
  } catch {
    return null
  }
})

// 生命周期
onMounted(async () => {
  window.addEventListener('keydown', onKeydown)
  // 点击任意位置（含左键点击分组头展开/折叠）都关掉右键菜单
  document.addEventListener('click', closeCtxMenu)
  await store.init()
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onKeydown)
  document.removeEventListener('click', closeCtxMenu)
  cancelAutosave()
})

// 格式化
function formatTime(ms: number): string {
  if (!ms) return '-'
  const d = new Date(ms)
  const now = Date.now()
  const diff = now - ms
  if (diff < 60_000) return $t('@MINDMAP:刚刚')
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)}${$t('@MINDMAP:分钟前')}`
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)}${$t('@MINDMAP:小时前')}`
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

function formatSize(bytes: number): string {
  if (!bytes) return '0 B'
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}
</script>

<template>
  <div class="mindmap-view">
    <!-- 顶部工具栏 -->
    <div class="mm-toolbar">
      <div class="mm-toolbar-left">
        <el-button size="small" @click="openDirPicker">
          <!-- folder-plus.svg（Tabler icons，MIT） -->
          <template #icon>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M12 19h-7a2 2 0 0 1-2-2v-11a2 2 0 0 1 2-2h4l3 3h7a2 2 0 0 1 2 2v3.5" />
              <path d="M16 19h6" />
              <path d="M19 16v6" />
            </svg>
          </template>
          {{ $t('@MINDMAP:添加目录') }}
        </el-button>
        <el-tooltip v-if="store.dirs.length > 0" placement="bottom-start" :show-after="200">
          <template #content>
            <div class="mm-dir-tooltip">
              <div v-for="d in store.dirs" :key="d">{{ d }}</div>
            </div>
          </template>
          <el-tag size="small" type="info" class="mm-dir-tag">
            {{ $t('@MINDMAP:个目录', { n: store.dirs.length }) }}
          </el-tag>
        </el-tooltip>
        <span class="mm-dir-empty" v-else>{{ $t('@MINDMAP:请先添加目录') }}</span>
      </div>
      <div class="mm-toolbar-right">
        <!--
          2026-12-31：没有任何目录时，新建 / 导入 / 复制 / 保存四颗按钮全是禁用态还占满整排
          （审计里看到空态顶栏一半是灰按钮）。这一排本身只在"有目录"时才有意义，
          空态直接不渲染，只留左边的「添加目录」主 CTA 与外链；
          有目录（哪怕还没选中文件）再恢复，各按钮自己的禁用逻辑不变。
        -->
        <template v-if="store.dirs.length > 0">
        <el-button
          size="small"
          :disabled="store.dirs.length === 0"
          @click="handleNewFile()"
        >
          <!-- plus.svg（Tabler icons，MIT） -->
          <template #icon>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M12 5l0 14" />
              <path d="M5 12l14 0" />
            </svg>
          </template>
          {{ $t('@MINDMAP:新建') }}
        </el-button>
        <el-button
          size="small"
          :disabled="store.dirs.length === 0"
          @click="handleImportMarkdown()"
        >
          <!-- file-import.svg（Tabler icons，MIT） -->
          <template #icon>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M14 3v4a1 1 0 0 0 1 1h4" />
              <path d="M5 13v-8a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2h-5.5m-9.5-2h7m-3-3l3 3l-3 3" />
            </svg>
          </template>
          {{ $t('@MINDMAP:从MD导入') }}
        </el-button>
        <el-button
          size="small"
          :disabled="!store.current"
          @click="handleExportMarkdown"
        >
          <!-- file-pencil.svg（Tabler icons，MIT） -->
          <template #icon>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M14 3v4a1 1 0 0 0 1 1h4" />
              <path d="M17 21h-10a2 2 0 0 1-2-2v-14a2 2 0 0 1 2-2h7l5 5v11a2 2 0 0 1-2 2" />
              <path d="M10 18l5-5a1.414 1.414 0 0 0-2-2l-5 5v2h2" />
            </svg>
          </template>
          {{ $t('@MINDMAP:复制MD') }}
        </el-button>
        <el-button
          size="small"
          type="primary"
          :disabled="!store.current || !store.dirty"
          :loading="store.loading"
          @click="() => { cancelAutosave(); handleSave() }"
        >
          <!-- device-floppy.svg（Tabler icons，MIT）：保存 -->
          <template #icon>
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
              <path d="M6 4h10l4 4v10a2 2 0 0 1-2 2h-12a2 2 0 0 1-2-2v-12a2 2 0 0 1 2-2" />
              <path d="M10 14a2 2 0 1 0 4 0a2 2 0 1 0-4 0" />
              <path d="M14 4l0 4l-6 0l0-4" />
            </svg>
          </template>
          {{ $t('@MINDMAP:保存') }}
        </el-button>
        </template>
        <!--
          迁移出口：本地思维导图板块将来由在线版接管（2026-12-12 用户定的方向）。
          放工具栏末尾而不是空态里 —— 一旦打开文件，空态就消失了，而"去哪儿"这件事
          任何时候都该看得见。外链一律 target=_blank + rel=noopener。
          2026-12-31：它在上面 v-if 模板之外 —— 空态里仍然留着（"去哪儿"任何时候都该看得见），
          收掉的只是那排全是禁用态的文件操作按钮。
        -->
        <a
          class="mm-web-link"
          href="https://mindmap.flowdash.cn/"
          target="_blank"
          rel="noopener noreferrer"
          :title="$t('@MINDMAP:在新窗口打开在线版') + ' · mindmap.flowdash.cn'"
        >
          <!-- external-link.svg（Tabler icons，MIT） -->
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 6h-6a2 2 0 0 0 -2 2v10a2 2 0 0 0 2 2h10a2 2 0 0 0 2 -2v-6" />
            <path d="M11 13l9 -9" />
            <path d="M15 4h5v5" />
          </svg>
          {{ $t('@MINDMAP:在线版') }}
        </a>
        <span v-if="store.current" class="mm-status">
          <span class="mm-status-title" :title="store.current.title">{{ store.current.title }}</span>
          <span v-if="store.dirty" class="mm-status-dirty">●</span>
        </span>
      </div>
    </div>

    <div class="mm-body">
      <!-- 左侧：按目录分组的文件列表 -->
      <div class="mm-sidebar">
        <div class="mm-sidebar-header">
          <span class="mm-sidebar-title">{{ $t('@MINDMAP:文件列表') }}</span>
          <el-button
            size="small"
            text
            :loading="store.refreshing"
            @click="store.refresh()"
            :disabled="store.dirs.length === 0"
          >
            <!-- refresh.svg（Tabler icons，MIT） -->
            <template #icon>
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                <path d="M20 11a8.1 8.1 0 0 0-15.5-2m-.5-4v4h4" />
                <path d="M4 13a8.1 8.1 0 0 0 15.5 2m.5 4v-4h-4" />
              </svg>
            </template>
          </el-button>
        </div>

        <div class="mm-sidebar-list" v-loading="store.refreshing">
          <div v-if="store.error" class="mm-sidebar-error">{{ store.error }}</div>
          <EmptyState
            v-if="store.dirs.length === 0"
            class="mm-sidebar-empty"
            size="inline"
            :title="$t('@MINDMAP:请先添加目录')"
          />
          <template v-else>
            <div v-for="group in store.groups" :key="group.dir" class="mm-group">
              <div
                class="mm-group-header"
                :class="{ active: isActiveDir(group.dir) }"
                :title="group.dir"
                @click="toggleGroup(group.dir)"
                @contextmenu="openDirContextMenu($event, group.dir)"
              >
                <el-icon class="mm-group-caret" :class="{ collapsed: collapsedGroups[group.dir] }">
                  <!-- chevron-down.svg（Tabler icons，MIT）：收起态由 CSS 旋转 -90° -->
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
                    <path d="M6 9l6 6l6-6" />
                  </svg>
                </el-icon>
                <div class="mm-group-info">
                  <div class="mm-group-name">
                    <span class="mm-group-title">{{ baseName(group.dir) }}</span>
                    <span class="mm-group-count">{{ group.files.length }}</span>
                  </div>
                  <div class="mm-group-path">{{ parentLabel(group.dir) }}</div>
                </div>
              </div>

              <div v-show="!collapsedGroups[group.dir]" class="mm-group-body">
                <div v-if="group.error" class="mm-group-error" :title="group.error">
                  <span>{{ $t('@MINDMAP:目录不存在或已删除') }}</span>
                  <el-button
                    size="small"
                    text
                    type="danger"
                    @click="handleRemoveDir(group.dir)"
                  >{{ $t('@MINDMAP:移除目录') }}</el-button>
                </div>
                <EmptyState
                  v-else-if="group.files.length === 0"
                  class="mm-sidebar-empty"
                  size="inline"
                  :title="$t('@MINDMAP:该目录暂无思维导图')"
                />
                <template v-else>
                  <div
                    v-for="f in group.files"
                    :key="f.path"
                    class="mm-file-item"
                    :class="{ active: store.current?.path === f.path }"
                    @click="handleOpenFile(f.path)"
                  >
                    <div class="mm-file-info">
                      <div class="mm-file-title" :title="f.title">{{ f.title }}</div>
                      <div class="mm-file-meta">
                        {{ formatTime(f.mtime) }} · {{ formatSize(f.size) }}
                      </div>
                    </div>
                    <div class="mm-file-actions" @click.stop>
                      <el-button
                        size="small"
                        text
                        :icon="Edit"
                        @click="handleRename(f)"
                        :title="$t('@MINDMAP:重命名')"
                      />
                      <el-button
                        size="small"
                        text
                        type="danger"
                        :icon="Delete"
                        @click="handleDelete(f)"
                        :title="$t('@MINDMAP:删除')"
                      />
                    </div>
                  </div>
                </template>
              </div>
            </div>
          </template>
        </div>
      </div>

      <!-- 右侧：导图画布 -->
      <div class="mm-editor">
        <div class="mm-stage">
          <div class="mm-canvas">
            <EmptyState
              v-if="!store.current"
              class="mm-editor-empty"
              :title="$t('@MINDMAP:思维导图编辑器')"
              :hint="store.dirs.length > 0 ? $t('@MINDMAP:从左侧选择或新建') : $t('@MINDMAP:先选择目录提示')"
            >
              <template #icon>
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round" stroke-linejoin="round">
                  <circle cx="12" cy="12" r="2" />
                  <circle cx="5" cy="5" r="2" />
                  <circle cx="19" cy="5" r="2" />
                  <circle cx="5" cy="19" r="2" />
                  <circle cx="19" cy="19" r="2" />
                  <line x1="10.5" y1="10.5" x2="6.5" y2="6.5" />
                  <line x1="13.5" y1="10.5" x2="17.5" y2="6.5" />
                  <line x1="10.5" y1="13.5" x2="6.5" y2="17.5" />
                  <line x1="13.5" y1="13.5" x2="17.5" y2="17.5" />
                </svg>
              </template>
            </EmptyState>
            <MindMap
              v-else
              :key="mmKey"
              ref="mmRef"
              :data="mmData"
              :preview-mode="previewMode"
              @change="onMindMapChange"
              @select="onMindMapSelect"
              @canvas-toggle-preview="onCanvasTogglePreview"
            />
          </div>
        </div>
      </div>
    </div>

    <!-- 目录选择（local-file-picker，支持多选目录） -->
    <!-- 传入当前目标目录作为 defaultPath：用户添加目录时不用每次都从根目录找,
         已选过的话直接定位到上次的位置;无效时 picker 自动回落到用户目录 -->
    <FilePicker
      :visible="filePickerVisible"
      mode="directory"
      :multiple="true"
      :theme="isDark ? 'dark' : 'light'"
      :locale="currentLocale"
      :default-path="store.activeDir || store.dirs[0] || ''"
      @close="filePickerVisible = false"
      @confirm="onPickerConfirm"
    />

    <!-- 目录右键菜单：打开目录 / 在此新建 / 移除目录 -->
    <teleport to="body">
      <div
        v-if="ctxMenu"
        class="ctx-menu"
        :style="{ left: ctxMenu.x + 'px', top: ctxMenu.y + 'px' }"
        @click.stop
      >
        <button class="ctx-menu-item" @click="ctxOpenDir">
          <!-- folder icon -->
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>
            <path d="M3 7v10a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V9a2 2 0 0 0-2-2"/>
          </svg>
          {{ $t('@MINDMAP:打开目录') }}
        </button>
        <button class="ctx-menu-item" @click="ctxNewFile">
          <!-- new-file icon -->
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z"/>
            <polyline points="14 2 14 8 20 8"/>
            <line x1="12" y1="13" x2="12" y2="19"/><line x1="9" y1="16" x2="15" y2="16"/>
          </svg>
          {{ $t('@MINDMAP:在此新建') }}
        </button>
        <div class="ctx-menu-sep" />
        <button class="ctx-menu-item ctx-menu-item--danger" @click="ctxRemoveDir">
          <!-- trash icon -->
          <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
            <polyline points="3 6 5 6 21 6"/><path d="M19 6l-1 14a2 2 0 0 1-2 2H8a2 2 0 0 1-2-2L5 6"/>
            <path d="M10 11v6"/><path d="M14 11v6"/>
            <path d="M9 6V4a1 1 0 0 1 1-1h4a1 1 0 0 1 1 1v2"/>
          </svg>
          {{ $t('@MINDMAP:移除目录') }}
        </button>
      </div>
    </teleport>
  </div>
</template>

<style scoped>
.mindmap-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-page);
  overflow: hidden;
}

/* ── 工具栏 ───────────────────────────────────────────────────── */
.mm-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 14px;
  background: var(--bg-container);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
  gap: 12px;
}

.mm-toolbar-left,
.mm-toolbar-right {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

/* 左侧占满剩余空间,让目录标签有地方展开; */
/* 右侧保持原大小不被压缩,确保所有按钮始终可见。 */
.mm-toolbar-left {
  flex: 1;
}

.mm-toolbar-right {
  flex-shrink: 0;
}

/* 在线版外链：与右侧操作组同高，但刻意比按钮轻一档 ——
   它是"离开本地"的出口，不是对本文件的操作，不该和「保存」抢主色。
   不做边框/底色块（按钮已经够多了），hover 只给中性底色。 */
.mm-web-link {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 4px;
  flex-shrink: 0;
  height: 24px;
  margin-left: 4px;
  padding: 0 6px;
  border-radius: 4px;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  text-decoration: none;
  transition: color 0.15s ease, background-color 0.15s ease;
}

.mm-web-link svg {
  width: 13px;
  height: 13px;
}

/* 2026-12-31 a11y：24px 高外链 → 命中区纵向扩到 --hit-target-min（28px） */
.mm-web-link::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.mm-web-link:hover {
  color: var(--text-secondary);
  background: var(--bg-hover);
}

.mm-web-link:focus-visible {
  outline: 2px solid var(--border-focus);
  outline-offset: 1px;
}

/* 保存按钮不可用时仍是「主色淡底 + 白字」，看着像一颗能点的主按钮。
   置灰成和旁边 ghost 按钮同一档（中性底 + meta 字），禁用态才读得出"现在没得存"。 */
.mm-toolbar-right :deep(.el-button--primary.is-disabled) {
  background: var(--bg-hover);
  border-color: var(--border-color);
  color: var(--text-meta);
}

/* 已添加目录数的标签（hover 通过 tooltip 看完整路径列表） */
.mm-dir-tag {
  flex-shrink: 0;
}

.mm-dir-tooltip {
  max-width: 520px;
  word-break: break-all;
  line-height: 1.6;
}

.mm-dir-empty {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-style: italic;
}

.mm-status {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-left: 4px;
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
}

.mm-status-title {
  max-width: 160px;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  font-weight: 500;
}

.mm-status-dirty {
  color: var(--color-warning-dark);
  font-size: var(--font-size-base);
  line-height: 1;
}

/* ── 主体 ─────────────────────────────────────────────────────── */
.mm-body {
  flex: 1;
  min-height: 0;
  display: flex;
  overflow: hidden;
}

/* ── 左侧目录分组 ─────────────────────────────────────────────── */
.mm-sidebar {
  width: 240px;
  flex-shrink: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-container);
  border-right: 1px solid var(--border-color);
}

.mm-sidebar-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-panel);
}

.mm-sidebar-title {
  /* 2026-12-25 字号阶梯：侧栏标题 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-secondary);
  letter-spacing: 0.5px;
  text-transform: uppercase;
}

.mm-sidebar-list {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  /* 行是通栏的（见下方分组 / 文件行），所以左右不留内边距，
     高亮从侧栏左边一直铺到右边，不做"一块圆角卡片"。 */
  padding: 4px 0;
}

/* 空态排版交给 EmptyState（inline 档），这里只留"在侧栏里占多大地方" */
.mm-sidebar-empty {
  padding: 24px 12px;
}

.mm-sidebar-error {
  padding: 24px 12px;
  text-align: center;
  font-size: var(--font-size-sm);
  color: var(--color-danger-dark);
}

/* ── 目录分组 ─────────────────────────────────────────────────── */
.mm-group {
  margin: 0;
}

/* 分组之间用一条通栏细线断开，代替"每组一张卡" */
.mm-group + .mm-group {
  /* 2026-12-25 间距：2 → 8。原 2px 的顶线贴着上下两组，分组边界读不出来 */
  margin-top: 8px;
  border-top: 1px solid var(--border-color);
}

.mm-group-header {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 8px 12px;
  cursor: pointer;
  transition: background var(--transition-fast) ease;
}

.mm-group-header:hover {
  background: var(--bg-container-hover);
}

/* 「新建 / 导入」的目标目录：只把标题和三角染成主色、计数换一层淡底，不再铺一整块
   底色 —— 否则它会和下面「当前打开文件」的选中底色连成一个糖果状的高亮块。
   目标目录同时也是打开文件所在目录（最常见的情况），靠标题颜色足够。 */
.mm-group-header.active .mm-group-title {
  color: var(--color-primary);
}

.mm-group-header.active .mm-group-caret {
  color: var(--color-primary);
}

.mm-group-caret {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  flex-shrink: 0;
  transition: transform var(--transition-fast) ease;
}

.mm-group-caret.collapsed {
  transform: rotate(-90deg);
}

.mm-group-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.mm-group-name {
  display: flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
}

.mm-group-title {
  /* 2026-12-25 字号阶梯：分组标题 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--text-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mm-group-header.active .mm-group-title {
  color: var(--color-primary);
}

.mm-group-count {
  font-size: var(--font-size-xs);
  line-height: 16px;
  padding: 0 5px;
  border-radius: 4px;
  background: var(--bg-panel);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
  flex-shrink: 0;
}

.mm-group-header.active .mm-group-count {
  background: color-mix(in srgb, var(--color-primary) 12%, var(--bg-panel));
}

/* 上级目录小字：同名目录也能分辨（完整路径在分组头的 title 里） */
.mm-group-path {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mm-group-body {
  padding: 0;
}

.mm-group-error {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 4px;
  padding: 8px 12px 8px 30px;
  font-size: var(--font-size-sm);
  color: var(--color-danger-dark);
}

/* ── 文件条目 ─────────────────────────────────────────────────── */
.mm-file-item {
  display: flex;
  align-items: center;
  gap: 8px;
  /* 左边 30px = 分组头的「三角 + 间距」，让文件名正好落在目录名下面
     2026-12-25 间距：上下 6 → 8，文件行不再紧贴（项间无 margin，靠这 8px 留白） */
  padding: 8px 12px 8px 30px;
  cursor: pointer;
  transition: background var(--transition-fast) ease;
  position: relative;
}

.mm-file-item:hover {
  background: var(--bg-container-hover);
}

/* 选中行：通栏底色（不圆角）。上方分组头不铺底色，两者不会再连成一块 */
.mm-file-item.active {
  background: color-mix(in srgb, var(--color-primary) 10%, var(--bg-container));
}

.mm-file-item.active .mm-file-title {
  color: var(--color-primary);
  font-weight: 600;
}

.mm-file-info {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 3px;
}

.mm-file-title {
  /* 2026-12-25 字号阶梯：文件主项 13 → 14 */
  font-size: var(--font-size-base);
  color: var(--text-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.mm-file-meta {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* 文件行的 hover 操作按钮：不占位，hover 时浮在行右端，用行底色遮住被盖住的文字 */
.mm-file-actions {
  position: absolute;
  top: 0;
  bottom: 0;
  right: 12px;
  display: flex;
  align-items: center;
  gap: 2px;
  background: inherit;
  padding-left: 8px;
  opacity: 0;
  pointer-events: none;
  transition: opacity var(--transition-fast) ease, background var(--transition-fast) ease;
}

.mm-file-item:hover .mm-file-actions {
  opacity: 1;
  pointer-events: auto;
}

/* 遮罩上的 danger 图标压深一档：Element 的 var(--color-danger) 在浅色遮罩上只有 ~2.5:1，
   小图标会看不清是"删除"；var(--git-status-locked) ≈ 4.2:1。深色主题下浅红反而更清楚，所以只改浅色主题。 */
html:not(.dark) .mm-file-actions :deep(.el-button--danger) {
  color: var(--git-status-locked);
}

/* ── 右侧编辑区 ───────────────────────────────────────────────── */
.mm-editor {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  position: relative;
  background: var(--bg-container);
}

/* 画布那一栏：铺满导图 */
.mm-stage {
  flex: 1;
  min-width: 0;
  min-height: 0;
  display: flex;
  flex-direction: column;
}

.mm-canvas {
  position: relative;
  flex: 1;
  min-height: 0;
  min-width: 0;
}

.mm-canvas :deep(.zm-mindmap),
.mm-canvas > * {
  width: 100%;
  height: 100%;
}

.mm-editor-empty {
  position: absolute;
  inset: 0;
}

/* ── 目录右键菜单 ─────────────────────────────────────────────── */
/* teleport 到 body：scoped 属性会跟着一起带过去，所以样式仍写在 <style scoped> 里。
   与 EditorView 的右键菜单保持同一套观感。 */
.ctx-menu {
  position: fixed;
  z-index: var(--z-menu-float);
  /* 使用容器背景而非面板背景:深色主题下 --bg-panel 是半透明 rgba,
     会导致右键菜单"通透",文字与底层内容重叠看不清。 */
  background: var(--bg-container);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-md);
  box-shadow: 0 8px 24px rgba(0, 0, 0, 0.35);
  padding: 4px;
  min-width: 160px;
  user-select: none;
}

.ctx-menu-item {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  padding: 6px 10px;
  background: none;
  border: none;
  border-radius: var(--radius-base);
  cursor: pointer;
  font-size: var(--font-size-mid);
  color: var(--text-primary);
  text-align: left;
  transition: background var(--transition-fast);
}

.ctx-menu-item:hover {
  background: var(--bg-hover);
}

.ctx-menu-item--danger {
  color: var(--color-danger-dark);
}

.ctx-menu-item--danger:hover {
  background: rgba(239, 68, 68, 0.1);
}

.ctx-menu-sep {
  height: 1px;
  background: var(--border-color);
  margin: 4px 2px;
}

/* ── 响应式 ───────────────────────────────────────────────────── */
@media (max-width: 900px) {
  .mm-sidebar {
    width: 180px;
  }
}
</style>