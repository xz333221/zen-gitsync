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
import { ref, computed, onMounted, onBeforeUnmount } from 'vue'
import { $t } from '@/lang/static'
import { ElMessage, ElMessageBox } from 'element-plus'
import { RotateCw as Refresh, Search } from 'kubai-icons-vue/line'
import { useMonitorStore } from '@/stores/monitorStore'
import type { PortEntry } from '@/stores/monitorStore'

const store = useMonitorStore()

// 端口搜索（同时匹配进程名 / PID / 端口 / 站点域名 / 项目名，大小写不敏感）
const portSearch = ref('')

// 仅看项目相关（2026-12-31）：端口表默认 118 行、大半是 svchost / 系统 UDP 5353 这类
// 噪声。默认只显示「非系统进程 + 非系统服务端口 + 非 mDNS/LLMNR 这类发现类 UDP 组播」，
// 能识别出站点的端口（site / project 由服务端从本机 nginx 配置补）无论进程是什么都留下；
// 切到「全部」才把系统级条目放出来（纯前端过滤，不再多发一次接口请求）。
const onlyProjectPorts = ref(true)

// 系统关键进程（与 isProtectedProcess 共用同一份名单：既不可终止，也默认不展示）
const SYSTEM_PIDS = new Set([0, 1, 4])
const SYSTEM_PROCESS_NAMES = new Set([
  'system', 'idle', 'registry', 'memory compression', 'secure system',
  'smss.exe', 'csrss.exe', 'wininit.exe', 'winlogon.exe', 'services.exe',
  'lsass.exe', 'svchost.exe', 'fontdrvhost.exe', 'dwm.exe',
])
// 系统服务常驻的固定端口：这些进程名可能不是 system 系（如 spoolsv.exe），
// 但同样是"机器自带、跟项目无关"的监听，默认折叠。只收公认的系统服务端口，不收
// 3000/8080 这类开发者常用口。
const SYSTEM_PORTS = new Set([
  135, 137, 138, 139, 445, 5040, 5357, 7680, 9993, // Windows RPC / SMB / WSD / 投递优化 / ZeroTier
  1900, 3702, 5353, 5355, // SSDP / WS-Discovery / mDNS / LLMNR：发现类 UDP 组播，每个网卡每组播地址都会冒一行
])

function isSystemProcess(port: PortEntry): boolean {
  if (SYSTEM_PIDS.has(Number(port.pid))) return true
  const name = (port.processName || '').trim().toLowerCase()
  if (!name) return false
  return SYSTEM_PROCESS_NAMES.has(name) || SYSTEM_PROCESS_NAMES.has(name.replace(/\.exe$/, ''))
}

/** 是否「项目相关」：认得出站点/项目的、或占着非系统端口的监听、或服务类进程的非系统口 */
function isProjectRelated(port: PortEntry): boolean {
  if (port.site || port.project) return true
  if (isSystemProcess(port)) return false
  if (SYSTEM_PORTS.has(Number(port.localPort))) return false
  // 未识别进程名且是高位动态端口（>= 49152）的 UDP：基本是系统/后台软件内部通信用，默认折叠
  const name = (port.processName || '').trim().toLowerCase()
  if (!name && String(port.protocol).toUpperCase().startsWith('UDP') && Number(port.localPort) >= 49152) return false
  return true
}

// 端口排序：默认按端口升序
const sortField = ref<'port' | 'pid' | 'process'>('port')
const sortOrder = ref<'asc' | 'desc'>('asc')

function toggleSort(field: 'port' | 'pid' | 'process') {
  if (sortField.value === field) {
    sortOrder.value = sortOrder.value === 'asc' ? 'desc' : 'asc'
  } else {
    sortField.value = field
    sortOrder.value = 'asc'
  }
}

const filteredPorts = computed<PortEntry[]>(() => {
  let list = store.ports.slice()
  // 先按「仅看项目相关 / 全部」过滤，再做关键词搜索；搜索时仍只在当前范围里找
  if (onlyProjectPorts.value) {
    list = list.filter(isProjectRelated)
  }
  const q = portSearch.value.trim().toLowerCase()
  if (q) {
    list = list.filter((p) => {
      return (
        String(p.localPort).includes(q) ||
        String(p.pid).includes(q) ||
        (p.processName || '').toLowerCase().includes(q) ||
        (p.localAddress || '').toLowerCase().includes(q) ||
        (p.protocol || '').toLowerCase().includes(q) ||
        (p.state || '').toLowerCase().includes(q) ||
        (p.site || '').toLowerCase().includes(q) ||
        (p.project || '').toLowerCase().includes(q)
      )
    })
  }
  const dir = sortOrder.value === 'asc' ? 1 : -1
  list.sort((a, b) => {
    let av: number | string
    let bv: number | string
    if (sortField.value === 'port') {
      av = a.localPort
      bv = b.localPort
    } else if (sortField.value === 'pid') {
      av = Number(a.pid) || 0
      bv = Number(b.pid) || 0
    } else {
      av = (a.processName || '').toLowerCase()
      bv = (b.processName || '').toLowerCase()
    }
    if (av < bv) return -1 * dir
    if (av > bv) return 1 * dir
    return 0
  })
  return list
})

// ── 格式化工具 ──────────────────────────────────────────────────────────
function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  let v = bytes
  let i = 0
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024
    i++
  }
  return `${v.toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

function formatUptime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return '-'
  const d = Math.floor(seconds / 86400)
  const h = Math.floor((seconds % 86400) / 3600)
  const m = Math.floor((seconds % 3600) / 60)
  const s = Math.floor(seconds % 60)
  const parts: string[] = []
  if (d > 0) parts.push(`${d} ${$t('@MONITOR:天')}`)
  if (h > 0) parts.push(`${h} ${$t('@MONITOR:时')}`)
  if (m > 0) parts.push(`${m} ${$t('@MONITOR:分')}`)
  parts.push(`${s} ${$t('@MONITOR:秒')}`)
  return parts.join(' ')
}

/* 数值到颜色的映射。文字和进度条分两档取色：
   - 文字走 `--role-*-ink`：这是为「小字过 AA」压暗/提亮过的那一档。原来直接吃
     Element Plus 的 `--color-success` / `--color-warning`，浅色下 24px 大字只有
     2.2:1（大字号下限 3:1），12px 磁盘百分比 2.2:1（下限 4.5:1）—— 全屏最该读的
     数字反而是最淡的。
   - 进度条走 `--role-*-bar`：实心色块不承载文字，不该吃对比度预算，比 ink 亮一档
     正好（与看板进度条同一套口径）。 */
function usageInk(percent: number): string {
  if (percent >= 90) return 'var(--role-error-ink)'
  if (percent >= 70) return 'var(--role-active-ink)'
  return 'var(--role-done-ink)'
}

function usageBar(percent: number): string {
  if (percent >= 90) return 'var(--role-error-bar)'
  if (percent >= 70) return 'var(--role-active-bar)'
  return 'var(--role-done-bar)'
}

// ── kill 进程 ────────────────────────────────────────────────────────────
const killingPids = ref<Set<string | number>>(new Set())

/* 系统关键进程：整表 76 行如果每行都给一颗「终止」，一半是系统进程 ——
   既是一片红噪声，也是真会把机器按死的按钮。
   只能靠 pid + 进程名判（后端 /api/monitor/ports 不返回所属账户）。
   名单只收「杀了会导致会话崩溃/系统重启」的，不收 explorer.exe 这类可自愈的。
   名单与上面的 isSystemProcess 共用（默认过滤也按它折叠）。 */
function isProtectedProcess(port: PortEntry): boolean {
  return isSystemProcess(port)
}

async function handleKill(port: PortEntry) {
  const pid = port.pid
  const procName = port.processName || $t('@MONITOR:未知进程')
  try {
    await ElMessageBox.confirm(
      $t('@MONITOR:确认终止进程提示')
        .replace('{pid}', String(pid))
        .replace('{process}', procName)
        .replace('{port}', String(port.localPort)),
      $t('@MONITOR:终止进程'),
      {
        confirmButtonText: $t('@MONITOR:终止'),
        cancelButtonText: $t('@MONITOR:取消'),
        type: 'warning'
      }
    )
  } catch {
    return // 用户取消
  }

  killingPids.value.add(pid)
  try {
    await store.killProcess(pid, true)
    ElMessage.success(
      $t('@MONITOR:已终止进程').replace('{pid}', String(pid))
    )
  } catch (e: any) {
    ElMessage.error(e?.message || $t('@MONITOR:终止进程失败'))
  } finally {
    killingPids.value.delete(pid)
  }
}

// ── 刷新控制 ────────────────────────────────────────────────────────────
function handleManualRefresh() {
  store.refresh().catch((e: any) => {
    ElMessage.error(e?.message || $t('@MONITOR:刷新失败'))
  })
}

function handleAutoRefreshChange(on: boolean) {
  store.setAutoRefresh(on)
}

function handleShowAllPortsChange(on: boolean) {
  store.setShowAllPorts(on)
}

// ── 生命周期 ────────────────────────────────────────────────────────────
onMounted(() => {
  store.startAutoRefresh()
})

onBeforeUnmount(() => {
  store.stopAutoRefresh()
})
</script>

<template>
  <div class="monitor-view">
    <!-- 顶部工具栏 -->
    <div class="monitor-toolbar">
      <div class="toolbar-title">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M22 12h-4l-3 9L9 3l-3 9H2" />
        </svg>
        <span>{{ $t('@MONITOR:系统监控') }}</span>
        <span v-if="store.overview" class="toolbar-host">{{ store.overview.system.hostname }} · {{ store.overview.system.platform }}/{{ store.overview.system.arch }}</span>
      </div>
      <div class="toolbar-actions">
        <el-tooltip :content="$t('@MONITOR:显示所有连接')" placement="bottom">
          <el-switch
            :model-value="store.showAllPorts"
            @change="handleShowAllPortsChange"
            size="small"
          />
        </el-tooltip>
        <span class="toolbar-label">{{ $t('@MONITOR:全部连接') }}</span>
        <el-tooltip :content="$t('@MONITOR:自动刷新')" placement="bottom">
          <el-switch
            :model-value="store.autoRefresh"
            @change="handleAutoRefreshChange"
            size="small"
          />
        </el-tooltip>
        <span class="toolbar-label">{{ $t('@MONITOR:自动') }}</span>
        <el-button
          size="small"
          :icon="Refresh"
          :loading="store.loading"
          @click="handleManualRefresh"
        >
          {{ $t('@MONITOR:刷新') }}
        </el-button>
      </div>
    </div>

    <!-- KPI 卡片 + 磁盘占用 -->
    <div
      class="monitor-cards"
      :class="{ 'monitor-cards--no-disks': !store.overview?.disks }"
      v-if="store.overview"
    >
      <div class="metric-card">
        <div class="metric-card__header">
          <!-- cpu.svg（Tabler icons，MIT） -->
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M5 6a1 1 0 0 1 1-1h12a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1h-12a1 1 0 0 1-1-1l0-12" />
            <path d="M9 9h6v6h-6l0-6" />
            <path d="M3 10h2" />
            <path d="M3 14h2" />
            <path d="M10 3v2" />
            <path d="M14 3v2" />
            <path d="M21 10h-2" />
            <path d="M21 14h-2" />
            <path d="M14 21v-2" />
            <path d="M10 21v-2" />
          </svg>
          <span>{{ $t('@MONITOR:CPU 占用') }}</span>
        </div>
        <div class="metric-card__body">
          <div class="metric-value" :style="{ color: usageInk(store.overview.cpu.usage) }">
            {{ store.overview.cpu.usage.toFixed(1) }}<span class="metric-unit">%</span>
          </div>
          <div class="metric-sub">{{ store.overview.cpu.cores }} {{ $t('@MONITOR:核心') }}</div>
        </div>
        <el-progress
          :percentage="store.overview.cpu.usage"
          :stroke-width="6"
          :show-text="false"
          :color="usageBar(store.overview.cpu.usage)"
        />
        <div class="metric-card__footer" :title="store.overview.cpu.model">
          {{ store.overview.cpu.model }}
        </div>
      </div>

      <div class="metric-card">
        <div class="metric-card__header">
          <!-- memory.svg（Tabler icons，MIT）：内存条 -->
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M12 11v2" />
            <path d="M16 11v2" />
            <path d="M3 7h18a1 1 0 0 1 1 1v1a1 1 0 0 1-1 1a1 1 0 0 0-1 1v1a1 1 0 0 0 1 1a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1h-18a1 1 0 0 1-1-1v-2a1 1 0 0 1 1-1a1 1 0 0 0 1-1v-1a1 1 0 0 0-1-1a1 1 0 0 1-1-1v-1a1 1 0 0 1 1-1" />
            <path d="M8 11v2" />
            <path d="M4 17v2" />
            <path d="M7 17v2" />
            <path d="M10 17v2" />
            <path d="M20 17v2" />
            <path d="M17 17v2" />
            <path d="M13 17v2" />
          </svg>
          <span>{{ $t('@MONITOR:内存占用') }}</span>
        </div>
        <div class="metric-card__body">
          <div class="metric-value" :style="{ color: usageInk(store.overview.memory.usagePercent) }">
            {{ store.overview.memory.usagePercent.toFixed(1) }}<span class="metric-unit">%</span>
          </div>
          <div class="metric-sub">
            {{ formatBytes(store.overview.memory.used) }} / {{ formatBytes(store.overview.memory.total) }}
          </div>
        </div>
        <el-progress
          :percentage="store.overview.memory.usagePercent"
          :stroke-width="6"
          :show-text="false"
          :color="usageBar(store.overview.memory.usagePercent)"
        />
        <div class="metric-card__footer">
          {{ $t('@MONITOR:空闲') }} {{ formatBytes(store.overview.memory.free) }}
        </div>
      </div>

      <div class="metric-card">
        <div class="metric-card__header">
          <!-- clock.svg（Tabler icons，MIT） -->
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M3 12a9 9 0 1 0 18 0a9 9 0 0 0-18 0" />
            <path d="M12 7v5l3 3" />
          </svg>
          <span>{{ $t('@MONITOR:系统运行时间') }}</span>
        </div>
        <div class="metric-card__body">
          <div class="metric-value">{{ formatUptime(store.overview.system.uptime) }}</div>
          <div class="metric-sub">{{ store.overview.system.nodeVersion }}</div>
        </div>
        <div class="metric-card__footer">
          {{ store.overview.system.hostname }}
        </div>
      </div>

      <div class="metric-card">
        <div class="metric-card__header">
          <!-- activity.svg（Tabler icons，MIT） -->
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M3 12h4l3 8l4-16l3 8h4" />
          </svg>
          <span>{{ $t('@MONITOR:监听端口') }}</span>
        </div>
        <div class="metric-card__body">
          <div class="metric-value">{{ store.ports.length }}</div>
          <div class="metric-sub">
            {{ $t('@MONITOR:TCP') }} {{ store.ports.filter(p => p.protocol === 'TCP').length }} ·
            {{ $t('@MONITOR:UDP') }} {{ store.ports.filter(p => p.protocol === 'UDP').length }}
          </div>
        </div>
        <div class="metric-card__footer">
          {{ store.showAllPorts ? $t('@MONITOR:显示全部连接') : $t('@MONITOR:仅监听端口') }}
        </div>
      </div>

      <!-- 磁盘占用：与四个 KPI 卡片同排 -->
      <div class="metric-card disk-card" v-if="store.overview.disks">
        <div class="metric-card__header">
          <!-- database.svg（Tabler icons，MIT）：磁盘占用（存储语义） -->
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" xmlns="http://www.w3.org/2000/svg">
            <path d="M4 6a8 3 0 1 0 16 0a8 3 0 1 0-16 0" />
            <path d="M4 6v6a8 3 0 0 0 16 0v-6" />
            <path d="M4 12v6a8 3 0 0 0 16 0v-6" />
          </svg>
          <span>{{ $t('@MONITOR:磁盘占用') }}</span>
        </div>
        <div class="disks-rows" v-if="store.overview.disks.drives.length > 0">
          <div class="disk-item" v-for="d in store.overview.disks.drives" :key="d.mount">
            <div class="disk-row">
              <span class="disk-mount">{{ d.mount }}</span>
              <el-progress
                class="disk-bar"
                :percentage="d.usagePercent"
                :stroke-width="6"
                :show-text="false"
                :color="usageBar(d.usagePercent)"
              />
              <span class="disk-percent" :style="{ color: usageInk(d.usagePercent) }">
                {{ d.usagePercent.toFixed(1) }}%
              </span>
            </div>
            <!-- 用量走第二行（挂在进度条左边界下面）：卡片最窄时也放得下，
                 不会把百分比挤出卡片右边缘 -->
            <div class="disk-usage">{{ formatBytes(d.used) }} / {{ formatBytes(d.total) }}</div>
          </div>
        </div>
        <div v-else class="disks-empty">{{ $t('@MONITOR:暂无磁盘数据') }}</div>
        <!-- 汇总行只在「多块盘」时才有信息量：单盘时它逐字等于上面那一行，
             同屏写两遍同一组数字 -->
        <div
          v-if="store.overview.disks.drives.length > 1"
          class="metric-card__footer disks-summary"
        >
          {{ formatBytes(store.overview.disks.used) }} / {{ formatBytes(store.overview.disks.total) }}
          · {{ store.overview.disks.usagePercent.toFixed(1) }}%
        </div>
      </div>
    </div>

    <!-- 加载占位 -->
    <div v-if="!store.overview && store.loading" class="monitor-placeholder">
      <el-icon class="is-loading"><Refresh /></el-icon>
      <span>{{ $t('@MONITOR:加载中') }}</span>
    </div>

    <!-- 错误提示 -->
    <div v-if="store.error && !store.overview" class="monitor-error">
      <svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
        <circle cx="12" cy="12" r="10" />
        <line x1="12" y1="8" x2="12" y2="12" />
        <line x1="12" y1="16" x2="12.01" y2="16" />
      </svg>
      <span>{{ store.error }}</span>
      <el-button size="small" @click="handleManualRefresh">{{ $t('@MONITOR:重试') }}</el-button>
    </div>

    <!-- 端口列表 -->
    <div class="monitor-ports" v-if="store.overview">
      <div class="ports-header">
        <span class="ports-title">
          {{ $t('@MONITOR:端口占用列表') }}
          <span class="ports-count" :title="onlyProjectPorts ? $t('@MONITOR:已隐藏系统占用') : ''">
            {{ filteredPorts.length }} / {{ store.ports.length }}
          </span>
        </span>
        <div class="ports-tools">
          <!-- 仅看项目相关 / 全部（2026-12-31）：默认折叠系统级条目，纯前端过滤，不再请求接口 -->
          <div class="ports-scope" role="group" :aria-label="$t('@MONITOR:端口显示范围')">
            <button
              type="button"
              class="ports-scope__btn"
              :class="{ 'is-active': onlyProjectPorts }"
              :aria-pressed="onlyProjectPorts"
              @click="onlyProjectPorts = true"
            >{{ $t('@MONITOR:仅看项目相关') }}</button>
            <button
              type="button"
              class="ports-scope__btn"
              :class="{ 'is-active': !onlyProjectPorts }"
              :aria-pressed="!onlyProjectPorts"
              @click="onlyProjectPorts = false"
            >{{ $t('@MONITOR:全部') }}</button>
          </div>
          <el-input
            v-model="portSearch"
            :placeholder="$t('@MONITOR:搜索端口 / PID / 进程名 / 站点')"
            size="small"
            clearable
            class="ports-search"
          >
            <template #prefix>
              <el-icon><Search /></el-icon>
            </template>
          </el-input>
        </div>
      </div>

      <div class="ports-table-wrap">
        <table class="ports-table">
          <thead>
            <tr>
              <th class="col-protocol">{{ $t('@MONITOR:协议') }}</th>
              <th class="col-address">{{ $t('@MONITOR:本地地址') }}</th>
              <th class="col-port sortable" @click="toggleSort('port')">
                {{ $t('@MONITOR:端口') }}
                <span class="sort-arrow" :class="{ active: sortField === 'port', desc: sortOrder === 'desc' }">↕</span>
              </th>
              <th class="col-state">{{ $t('@MONITOR:状态') }}</th>
              <th class="col-pid sortable" @click="toggleSort('pid')">
                PID
                <span class="sort-arrow" :class="{ active: sortField === 'pid', desc: sortOrder === 'desc' }">↕</span>
              </th>
              <th class="col-process sortable" @click="toggleSort('process')">
                {{ $t('@MONITOR:进程') }}
                <span class="sort-arrow" :class="{ active: sortField === 'process', desc: sortOrder === 'desc' }">↕</span>
              </th>
              <th class="col-action">{{ $t('@MONITOR:操作') }}</th>
            </tr>
          </thead>
          <tbody>
            <tr v-for="(p, idx) in filteredPorts" :key="`${p.protocol}-${p.localPort}-${p.pid}-${idx}`">
              <td class="col-protocol">
                <span class="proto-badge" :class="`proto-${p.protocol.toLowerCase()}`">{{ p.protocol }}</span>
              </td>
              <td class="col-address">{{ p.localAddress }}</td>
              <td class="col-port"><span class="port-num">{{ p.localPort }}</span></td>
              <td class="col-state">
                <span class="state-tag" :class="`state-${(p.state || 'unknown').toLowerCase()}`">
                  {{ p.state || '-' }}
                </span>
              </td>
              <td class="col-pid">{{ p.pid }}</td>
              <!-- 进程列：认得出的端口（服务端从本机 nginx 配置补的 site / project）在进程名下方
                   挂一行小字标出站点与项目；认不出就只显示进程名，不臆造 -->
              <td class="col-process" :title="[p.processName, p.site, p.project].filter(Boolean).join(' · ')">
                <span class="proc-name">{{ p.processName || $t('@MONITOR:未知') }}</span>
                <span v-if="p.site || p.project" class="proc-site">
                  <span v-if="p.project" class="proc-site__project">{{ p.project }}</span>
                  <span v-if="p.site" class="proc-site__domain">{{ p.site }}</span>
                </span>
              </td>
              <td class="col-action">
                <span
                  v-if="isProtectedProcess(p)"
                  class="kill-protected"
                  :title="$t('@MONITOR:系统进程，不可终止')"
                >{{ $t('@MONITOR:系统') }}</span>
                <el-button
                  v-else
                  class="kill-btn"
                  size="small"
                  text
                  :loading="killingPids.has(p.pid)"
                  :disabled="killingPids.has(p.pid)"
                  @click="handleKill(p)"
                >
                  {{ $t('@MONITOR:终止') }}
                </el-button>
              </td>
            </tr>
            <tr v-if="filteredPorts.length === 0">
              <td colspan="7" class="ports-empty">
                <template v-if="portSearch">{{ $t('@MONITOR:无匹配结果') }}</template>
                <template v-else-if="onlyProjectPorts && store.ports.length > 0">
                  {{ $t('@MONITOR:没有项目相关的端口') }}
                  <button type="button" class="ports-empty__link" @click="onlyProjectPorts = false">
                    {{ $t('@MONITOR:查看全部') }}
                  </button>
                </template>
                <template v-else>{{ $t('@MONITOR:暂无端口占用') }}</template>
              </td>
            </tr>
          </tbody>
        </table>
      </div>
    </div>
  </div>
</template>

<style scoped>
.monitor-view {
  display: flex;
  flex-direction: column;
  height: 100%;
  min-height: 0;
  background: var(--bg-page);
  overflow: hidden;
}

/* ── 顶部工具栏 ─────────────────────────────────────────────────────── */
.monitor-toolbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 16px;
  background: var(--bg-container);
  border-bottom: 1px solid var(--border-color);
  flex-shrink: 0;
}

.toolbar-title {
  display: flex;
  align-items: center;
  gap: 8px;
  /* 2026-12-25 字号阶梯：页面标题 14 → 20（图标是固定 18px，不随字号涨） */
  font-size: var(--font-size-xl);
  font-weight: 600;
  color: var(--text-primary);
}

.toolbar-title svg {
  color: var(--color-primary);
}

.toolbar-host {
  margin-left: 8px;
  padding: 2px 8px;
  font-size: var(--font-size-xs);
  font-weight: 500;
  color: var(--text-meta);
  background: var(--bg-subtle);
  border-radius: var(--radius-pill);
}

.toolbar-actions {
  display: flex;
  align-items: center;
  gap: 8px;
}
/* 2026-12-31 a11y：工具栏里的小号 el-button（刷新 / 立即报告等）实测 24px 高 →
   命中区纵向扩到 --hit-target-min（28px）。统一在这里兜住，不逐颗改。 */
.toolbar-actions .el-button {
  position: relative;
}
.toolbar-actions .el-button::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}

.toolbar-label {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  margin-right: 4px;
}

/* ── KPI 指标带 ─────────────────────────────────────────────────────── */
/* 五组指标并成一条带，靠 1px 间隙露出容器底色当分隔线：
   原来每格是「白底 + 1px 描边 + 圆角 + hover 阴影」的卡片，五张排下来
   屏幕上是五块尺寸相同的小方框，边界噪声比信息本身还抢眼。
   现在容器铺 `--border-color`、格子铺 `--bg-container`、`gap: 1px` ——
   任何断点（5 列 / 2 列 / 1 列）都自带细线，不需要按 nth-child 补线。 */
.monitor-cards {
  display: grid;
  /* 四组 KPI + 右侧磁盘组同排；磁盘组多占一点宽度放进度条 */
  grid-template-columns: repeat(4, minmax(0, 1fr)) minmax(0, 1.35fr);
  gap: 1px;
  margin: 12px 16px;
  background: var(--border-color);
  border-radius: var(--radius-lg);
  overflow: hidden;
  flex-shrink: 0;
}

/* 无磁盘数据时退回四列，避免右侧留出空列 */
.monitor-cards--no-disks {
  grid-template-columns: repeat(4, minmax(0, 1fr));
}

.metric-card {
  background: var(--bg-container);
  padding: 14px 16px;
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.metric-card__header {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--text-meta);
}

.metric-card__header svg {
  color: var(--text-meta);
}

.metric-card__body {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.metric-value {
  font-size: var(--font-size-2xl);
  font-weight: 700;
  line-height: 1.2;
  color: var(--text-primary);
  font-variant-numeric: tabular-nums;
}

.metric-unit {
  font-size: var(--font-size-base);
  font-weight: 600;
  margin-left: 2px;
}

.metric-sub {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.metric-card__footer {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ── 磁盘卡片 ───────────────────────────────────────────────────────── */
.disk-card {
  min-width: 0;
  /* 兜底：任何情况下内容都不许画到卡片外面
     （1280 宽下曾是 5 列布局、卡片只有 291px，
     原来的四列 grid + nowrap 用量文本需要 300px，25.5% 直接落到卡外） */
  overflow: hidden;
}

.disks-rows {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 8px;
  flex: 1;
  min-height: 0;
}

.disk-item {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.disk-row {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}

.disk-bar {
  flex: 1 1 auto;
  min-width: 40px;
}

.disk-mount {
  flex: 0 0 34px;
  font-family: var(--font-mono);
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-primary);
  text-align: center;
  padding: 1px 0;
  background: var(--tint-primary-12);
  border-radius: var(--radius-base);
}

/* 用量行挂到进度条左边界下面（34 + 8 = 42），形成悬挂缩进 */
.disk-usage {
  padding-left: 42px;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.disk-percent {
  flex: 0 0 auto;
  min-width: 46px;
  font-size: var(--font-size-sm);
  font-weight: 700;
  font-variant-numeric: tabular-nums;
  text-align: right;
  white-space: nowrap;
}

.disks-summary {
  font-variant-numeric: tabular-nums;
}

.disks-empty {
  flex: 1;
  display: flex;
  align-items: center;
  justify-content: center;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
}

/* ── 占位 / 错误 ─────────────────────────────────────────────────────── */
.monitor-placeholder,
.monitor-error {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 60px 20px;
  color: var(--text-meta);
  font-size: var(--font-size-base);
}

.monitor-error {
  color: var(--color-danger-dark);
}

/* ── 端口列表 ───────────────────────────────────────────────────────── */
.monitor-ports {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-container);
  margin: 0 16px 16px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  overflow: hidden;
}

.ports-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  border-bottom: 1px solid var(--border-color);
  background: var(--bg-panel);
  flex-shrink: 0;
}

.ports-title {
  /* 2026-12-25 字号阶梯：区块标题 13 → 14（高于表头 13） */
  font-size: var(--font-size-base);
  font-weight: 600;
  color: var(--text-primary);
}

.ports-title {
  display: inline-flex;
  align-items: baseline;
  gap: 8px;
  min-width: 0;
}

/* 当前显示条数 / 总条数：过滤生效时一眼看出"被折叠了多少" */
.ports-count {
  font-size: var(--font-size-xs);
  font-weight: 500;
  font-variant-numeric: tabular-nums;
  color: var(--text-meta);
}

.ports-tools {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  justify-content: flex-end;
}

/* 范围切换：分段按钮（无描边药丸），选中档用主色浅底 + 主色字 */
.ports-scope {
  display: inline-flex;
  align-items: center;
  padding: 2px;
  gap: 2px;
  background: var(--bg-subtle);
  border-radius: var(--radius-base);
}

.ports-scope__btn {
  position: relative;
  min-height: var(--hit-target);
  padding: 0 10px;
  font-size: var(--font-size-sm);
  font-family: inherit;
  color: var(--text-secondary);
  background: transparent;
  border: none;
  border-radius: var(--radius-base);
  cursor: pointer;
  white-space: nowrap;
  transition: background var(--transition-fast) ease, color var(--transition-fast) ease;
}

.ports-scope__btn:hover {
  color: var(--text-primary);
  background: var(--bg-container-hover);
}

.ports-scope__btn.is-active {
  color: var(--color-primary-dark);
  background: var(--tint-primary-12);
  font-weight: 600;
}

.ports-scope__btn:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 1px;
}

.ports-search {
  width: 260px;
}

.ports-table-wrap {
  flex: 1;
  min-height: 0;
  overflow: auto;
}

.ports-table {
  width: 100%;
  border-collapse: collapse;
  font-size: var(--font-size-mid);
  table-layout: fixed;
}

.ports-table thead {
  position: sticky;
  top: 0;
  background: var(--bg-container);
  z-index: 1;
}

.ports-table th {
  text-align: left;
  padding: 8px 12px;
  font-weight: 600;
  color: var(--text-secondary);
  border-bottom: 1px solid var(--border-color);
  white-space: nowrap;
  user-select: none;
}

.ports-table th.sortable {
  cursor: pointer;
}

.ports-table th.sortable:hover {
  color: var(--color-primary);
}

.sort-arrow {
  display: inline-block;
  margin-left: 4px;
  opacity: 0.4;
  font-size: var(--font-size-xs);
  transition: opacity var(--transition-fast) ease;
}

.sort-arrow.active {
  opacity: 1;
  color: var(--color-primary);
}

.sort-arrow.active.desc::before {
  content: '↓';
}

.sort-arrow.active:not(.desc)::before {
  content: '↑';
}

.sort-arrow:not(.active)::before {
  content: '↕';
}

.ports-table td {
  padding: 8px 12px;
  border-bottom: 1px solid var(--border-color);
  color: var(--text-primary);
  vertical-align: middle;
}

.ports-table tbody tr:hover {
  background: var(--bg-container-hover);
}

.ports-table tbody tr:last-child td {
  border-bottom: none;
}

/* 列宽 */
.col-protocol { width: 70px; }
.col-address { width: 30%; }
.col-port { width: 90px; }
.col-state { width: 110px; }
.col-pid { width: 80px; }
.col-process { width: auto; }
.col-action { width: 80px; text-align: right; }

/* 终止按钮：
   原来是 `type="danger" plain` —— 76 行 × 红描边药丸 = 一整片红，
   破坏性动作的颜色被摊到"什么都不是"的程度。
   现在默认中性（meta 色、无底色），只有手真的伸过去（hover / focus）才转红；
   系统进程那一列干脆不给按钮，写一个不可点的「系统」。 */
.kill-btn.el-button {
  position: relative;
  height: 24px;
  min-width: 40px;
  padding: 0 6px;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  background: transparent;
}

/* 2026-12-31 a11y：24px 高终止按钮 → 命中区纵向扩到 --hit-target-min（28px），视觉不变 */
.kill-btn.el-button::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: 100%;
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}
.kill-btn.el-button:hover,
.kill-btn.el-button:focus-visible {
  color: var(--color-danger-dark);
  background: var(--tint-danger-08);
}

.kill-btn.el-button.is-disabled,
.kill-btn.el-button.is-loading {
  color: var(--text-meta);
  background: transparent;
}

.kill-protected {
  display: inline-block;
  padding: 0 6px;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  cursor: help;
}

/* 协议徽标 */
.proto-badge {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  padding: 1px 6px;
  font-size: var(--font-size-xs);
  font-weight: 700;
  letter-spacing: 0.5px;
  border-radius: var(--radius-base);
  font-family: var(--font-mono);
}

.proto-badge.proto-tcp {
  color: var(--color-primary-dark);
  background: var(--tint-primary-12);
}

.proto-badge.proto-udp {
  color: var(--color-warning-dark);
  background: var(--tint-warning-14);
}

.proto-badge.proto-tcp6 {
  color: var(--text-meta);
  background: var(--tint-info-12);
}

/* 端口号：等宽 */
.port-num {
  font-family: var(--font-mono);
  font-weight: 600;
  color: var(--color-primary);
}

/* 状态标签 */
.state-tag {
  display: inline-flex;
  align-items: center;
  padding: 1px 6px;
  font-size: var(--font-size-xs);
  font-weight: 600;
  border-radius: var(--radius-base);
  letter-spacing: 0.3px;
}

.state-tag.state-listening,
.state-tag.state-listen {
  color: var(--color-success-dark);
  background: var(--tint-success-14);
}

.state-tag.state-established {
  color: var(--color-primary-dark);
  background: var(--tint-primary-12);
}

.state-tag.state-time_wait,
.state-tag.state-close_wait,
.state-tag.state-closing {
  color: var(--text-meta);
  background: var(--bg-subtle);
}

.state-tag.state-unknown,
.state-tag.state- {
  color: var(--text-meta);
  background: var(--bg-subtle);
}

.ports-empty {
  text-align: center;
  padding: 40px 12px;
  color: var(--text-meta);
  font-size: var(--font-size-mid);
}

/* 空态里「查看全部」的文字链接：可点目标也按 --hit-target 给够高度 */
.ports-empty__link {
  position: relative;
  display: inline-block;
  margin-left: 4px;
  padding: 0;
  font-size: inherit;
  font-family: inherit;
  color: var(--color-primary-dark);
  background: none;
  border: none;
  text-decoration: underline;
  cursor: pointer;
}

.ports-empty__link::after {
  content: '';
  position: absolute;
  top: 50%;
  left: 50%;
  width: max(100%, var(--hit-target));
  height: max(100%, var(--hit-target));
  transform: translate(-50%, -50%);
}

.ports-empty__link:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
}

/* 进程列：进程名 + 站点/项目小字（2026-12-31） */
.col-process .proc-name {
  display: block;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.col-process .proc-site {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-top: 1px;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.col-process .proc-site__project {
  flex: 0 0 auto;
  color: var(--color-primary-dark);
  font-weight: 600;
}

.col-process .proc-site__domain {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
}

/* ── 响应式 ─────────────────────────────────────────────────────────── */
@media (max-width: 1200px) {
  .monitor-cards,
  .monitor-cards--no-disks {
    grid-template-columns: repeat(2, minmax(0, 1fr));
  }
  /* 磁盘卡片换行后占满整行 */
  .disk-card {
    grid-column: 1 / -1;
  }
}

@media (max-width: 720px) {
  .monitor-cards,
  .monitor-cards--no-disks {
    grid-template-columns: 1fr;
  }
  .ports-search {
    width: 160px;
  }
  .ports-header {
    flex-wrap: wrap;
    gap: 8px;
  }
  /* 单列时磁盘卡已经很窄，用量行不再悬挂缩进，省下 42px */
  .disk-usage {
    padding-left: 0;
  }
}
</style>
