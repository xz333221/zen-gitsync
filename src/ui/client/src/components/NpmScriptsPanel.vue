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
import { ref, computed, onMounted } from 'vue';
import { ElMessage } from 'element-plus';
import { FolderOpen as FolderOpened, ChevronRight, LoaderCircle, FolderGit, Settings, Play, RotateCw } from 'kubai-icons-vue/line'
import { $t } from '@/lang/static';
import NpmSettingsDialog from './NpmSettingsDialog.vue';
import IconButton from '@components/IconButton.vue';
import SvgIcon from '@components/SvgIcon/index.vue';

interface PackageInfo {
  path: string;
  relativePath: string;
  name: string;
  scripts: Record<string, string>;
  repository?: {
    type: string;
    url: string;
  } | string;
}

// 手风琴折叠状态（仿 VS Code 抽屉）
const collapsed = ref(true)

function toggleCollapsed() {
  collapsed.value = !collapsed.value
}

// 状态
const packages = ref<PackageInfo[]>([]);
const isLoading = ref(false);
const expandedPackages = ref<Set<string>>(new Set());

/**
 * 面板存在的前提:这个目录里真的扫到了带 scripts 的 package.json。
 * 一个都没有(纯文档/纯资源目录)时整块不渲染 —— 只留一个点开也是空的标题行,
 * 等于在左栏白占一行还让人以为点错了。扫描中也不渲染:反正默认是收起的,
 * 先闪一下再消失反而更晃。
 */
const visible = computed(() => packages.value.length > 0);

// 设置对话框
const showSettingsDialog = ref(false);
const selectedPackagePath = ref('');
const selectedPackageInfo = ref<PackageInfo | null>(null);

function openSettings(pkg: PackageInfo) {
  selectedPackagePath.value = pkg.path;
  selectedPackageInfo.value = pkg;
  showSettingsDialog.value = true;
}

function closeSettings() {
  showSettingsDialog.value = false;
  selectedPackagePath.value = '';
  selectedPackageInfo.value = null;
}

// 设置完成后刷新
function handleSettingsComplete() {
  closeSettings();
  loadNpmScripts();
}

// 解析repository URL
function getRepositoryUrl(repository: PackageInfo['repository']): string | null {
  if (!repository) return null;
  
  if (typeof repository === 'string') {
    return repository;
  }
  
  if (typeof repository === 'object' && repository.url) {
    let url = repository.url;
    // 移除 git+ 前缀
    url = url.replace(/^git\+/, '');
    // 移除 .git 后缀
    url = url.replace(/\.git$/, '');
    return url;
  }
  
  return null;
}

// 打开仓库链接
function openRepository(pkg: PackageInfo) {
  const url = getRepositoryUrl(pkg.repository);
  if (url) {
    window.open(url, '_blank');
  }
}

// 高度调节
const panelHeight = ref(300);
const isResizing = ref(false);
const startY = ref(0);
const startHeight = ref(0);
const MIN_PANEL_HEIGHT = 200;
const MAX_PANEL_HEIGHT = 600;
const KEY_NUDGE_PX = 16; // 每次 Arrow 调整 16px,与拖拽 1px 步长互补

function startResize(e: MouseEvent) {
  isResizing.value = true;
  startY.value = e.clientY;
  startHeight.value = panelHeight.value;
  document.addEventListener('mousemove', handleResize);
  document.addEventListener('mouseup', stopResize);
  e.preventDefault();
}

function handleResize(e: MouseEvent) {
  if (!isResizing.value) return;
  const deltaY = startY.value - e.clientY;
  const newHeight = Math.max(MIN_PANEL_HEIGHT, Math.min(MAX_PANEL_HEIGHT, startHeight.value + deltaY));
  panelHeight.value = newHeight;
}

function stopResize() {
  isResizing.value = false;
  document.removeEventListener('mousemove', handleResize);
  document.removeEventListener('mouseup', stopResize);
}

// OPT-4: 键盘方向键调高度,纯键盘用户也能调整面板尺寸
// 与 App.vue 主分隔条的 nudge 思路一致
function onResizeKeydown(event: KeyboardEvent) {
  // 上箭头 = 面板增高(向上拖),下箭头 = 面板降低(向下拖)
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

// 加载npm脚本
async function loadNpmScripts() {
  const startTime = Date.now();
  console.log('[NPM面板] 开始加载npm脚本...');
  
  try {
    isLoading.value = true;
    
    // 创建 AbortController 用于超时控制
    const abortController = new AbortController();
    const SCAN_TIMEOUT = 30000; // 30秒超时
    
    // 设置超时定时器
    const timeoutId = setTimeout(() => {
      abortController.abort();
      console.warn(`[NPM面板] 超时${SCAN_TIMEOUT}ms，中断请求`);
    }, SCAN_TIMEOUT);
    
    console.log(`[NPM面板] 发起请求到后端（超时${SCAN_TIMEOUT}ms）...`);
    const fetchStartTime = Date.now();
    const response = await fetch('/api/scan-npm-scripts', {
      signal: abortController.signal
    });
    
    // 清除超时定时器
    clearTimeout(timeoutId);
    const fetchTime = Date.now() - fetchStartTime;
    console.log(`[NPM面板] 后端响应完成，耗时${fetchTime}ms`);
    
    const parseStartTime = Date.now();
    const result = await response.json();
    const parseTime = Date.now() - parseStartTime;
    console.log(`[NPM面板] JSON解析完成，耗时${parseTime}ms`);
    
    if (result.success) {
      // 如果扫描被取消，不更新数据
      if (result.cancelled) {
        console.log(`[NPM面板] 扫描被取消，总耗时${Date.now() - startTime}ms`);
        return;
      }
      
      packages.value = result.packages;
      // // 默认展开所有包
      // packages.value.forEach(pkg => {
      //   expandedPackages.value.add(pkg.path);
      // });
      
      console.log(`[NPM面板] 加载完成，找到${packages.value.length}个package.json，共${result.totalScripts}个脚本，总耗时${Date.now() - startTime}ms`);
      
      // 如果没有找到任何脚本，显示提示
      if (packages.value.length === 0) {
        console.log('[NPM面板] 未找到包含scripts的package.json');
      }
    } else {
      console.error(`[NPM面板] 加载失败，耗时${Date.now() - startTime}ms`);
      ElMessage.error($t('@NPM01:加载npm脚本失败'));
    }
  } catch (error: any) {
    if (error.name === 'AbortError') {
      // 超时
      console.warn(`[NPM面板] 请求超时被中断，耗时${Date.now() - startTime}ms`);
      ElMessage.warning('NPM脚本扫描超时，请稍后重试');
    } else {
      console.error(`[NPM面板] 加载失败，耗时${Date.now() - startTime}ms，错误:`, error);
      // 不弹出错误提示，避免打扰用户
    }
  } finally {
    isLoading.value = false;
  }
}

// 切换包展开状态
function togglePackage(packagePath: string) {
  if (expandedPackages.value.has(packagePath)) {
    expandedPackages.value.delete(packagePath);
  } else {
    expandedPackages.value.add(packagePath);
  }
}

// 执行npm脚本
async function runScript(packagePath: string, scriptName: string) {
  try {
    const response = await fetch('/api/run-npm-script', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ packagePath, scriptName })
    });
    
    const result = await response.json();
    
    if (result.success) {
      ElMessage.success(`${$t('@NPM01:已在新终端中执行')}: ${scriptName}`);
    } else {
      ElMessage.error(result.error || $t('@NPM01:执行脚本失败'));
    }
  } catch (error) {
    console.error('执行npm脚本失败:', error);
    ElMessage.error(`${$t('@NPM01:执行脚本失败')}: ${(error as Error).message}`);
  }
}

onMounted(() => {
  loadNpmScripts();
});
</script>

<template>
  <div v-if="visible" class="npm-scripts-panel">
    <div class="panel-header accordion-header" @click="toggleCollapsed">
      <div class="header-left">
        <el-icon class="accordion-chevron" :class="{ 'is-collapsed': collapsed }"><ChevronRight /></el-icon>
        <svg-icon icon-class="npm" class-name="npm-icon" />
        <span class="panel-title">{{ $t('@NPM01:NPM 脚本') }}</span>
      </div>
      <div class="header-right" @click.stop>
        <IconButton
          size="small"
          :disabled="isLoading"
          @click="loadNpmScripts"
        >
          <el-icon :class="{ 'is-rotating': isLoading }">
            <RotateCw />
          </el-icon>
        </IconButton>
      </div>
    </div>

    <!-- 调节高度的拖拽条（展开时显示） OPT-4: 补 role/tabindex/aria-orientation + 键盘 nudge -->
    <div
      v-show="!collapsed"
      class="resize-handle"
      role="separator"
      tabindex="0"
      aria-orientation="horizontal"
      :aria-valuenow="panelHeight"
      :aria-valuemin="MIN_PANEL_HEIGHT"
      :aria-valuemax="MAX_PANEL_HEIGHT"
      :aria-label="$t('@NPM01:调整 NPM 脚本面板高度（上下方向键）')"
      @mousedown="startResize"
      @keydown="onResizeKeydown"
    ></div>

<div v-if="!collapsed && isLoading" class="loading-container">
      <el-icon class="is-loading loading-icon"><LoaderCircle /></el-icon>
      <p class="loading-text">{{ $t('@NPM01:正在扫描项目中的 npm 脚本...') }}</p>
    </div>

    <div v-else-if="!collapsed" class="packages-container" :style="{ maxHeight: panelHeight + 'px' }">

      <div 
        v-for="pkg in packages" 
        :key="pkg.path" 
        class="package-item"
      >
        <div 
          class="package-header"
          @click="togglePackage(pkg.path)"
        >
          <el-icon class="expand-icon" :class="{ expanded: expandedPackages.has(pkg.path) }"><ChevronRight /></el-icon>
          <el-icon class="folder-icon">
            <FolderOpened />
          </el-icon>
          <div class="package-info">
            <span class="package-name">{{ pkg.name }}</span>
            <span class="package-path">{{ pkg.relativePath }}</span>
          </div>
          <el-tooltip 
            v-if="getRepositoryUrl(pkg.repository)"
            :content="getRepositoryUrl(pkg.repository)!"
            placement="bottom" 
            :show-after="300"
          >
            <el-icon class="repo-icon" @click.stop="openRepository(pkg)"><FolderGit /></el-icon>
          </el-tooltip>
          <el-icon class="settings-icon" @click.stop="openSettings(pkg)"><Settings /></el-icon>
        </div>

        <div 
          v-if="expandedPackages.has(pkg.path)" 
          class="scripts-list"
        >
          <div 
            v-for="(command, scriptName) in pkg.scripts"
            :key="scriptName"
            class="script-item"
            @click="runScript(pkg.path, scriptName)"
          >
            <div class="script-left">
              <el-icon class="play-icon"><Play /></el-icon>
              <span class="script-name">{{ scriptName }}</span>
            </div>
            <span class="script-command">{{ command }}</span>
          </div>
        </div>
      </div>
    </div>
    
    <!-- 设置对话框 -->
    <NpmSettingsDialog 
      v-if="selectedPackageInfo"
      :visible="showSettingsDialog"
      :package-info="selectedPackageInfo"
      @close="closeSettings"
      @complete="handleSettingsComplete"
    />
  </div>
</template>

<style scoped>
.npm-scripts-panel {
  position: relative;
  background: var(--bg-container);
  border-radius: 0;
  margin-top: var(--spacing-md);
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
  /* OPT-4: 触摸命中区从 8px 提到 12px,WCAG 2.5.5 ≥ 24×24 不强求(分隔条特殊)
     但键盘 Tab 聚焦时仍能看到焦点环;这里加 padding 提命中区,视觉不变 */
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
  padding: 5px 8px 5px var(--spacing-md);
  background: var(--bg-input);
}

.header-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
}

.npm-icon {
  width: 18px;
  height: 18px;
}

.panel-title {
  /* 2026-12-25 字号阶梯：面板标题 12 → 13（与 AI 启动建议同一档） */
  font-size: var(--font-size-mid);
  font-weight: 600;
  color: var(--color-text);
}

.package-count {
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  padding: var(--spacing-xs) 6px;
  background: var(--bg-container);
  border-radius: var(--radius-md);
  border: 1px solid var(--border-card);
}

.header-right {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
}

.is-rotating {
  animation: rotating 1s linear infinite;
}

@keyframes rotating {
  from { transform: rotate(0deg); }
  to { transform: rotate(360deg); }
}

.loading-container {
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  padding: 20px var(--spacing-md);
  gap: var(--spacing-base);
}

.loading-icon {
  font-size: 32px;
  color: var(--color-primary);
}

.loading-text {
  
  color: var(--text-secondary);
  margin: 0;
}

.packages-container {
  padding: 4px 0;
  overflow-y: auto;
  transition: max-height var(--transition-fast) ease;
}

/* 行式列表（与上方 AI 启动建议同一族语法）：去掉每项的卡片外框/圆角，
   只留行间细分隔线，悬停整行高亮 */
.package-item {
  border-bottom: 1px solid var(--border-card);
  transition: var(--transition-ui-base);
}

.package-item:last-child {
  border-bottom: none;
}

.package-header {
  display: flex;
  align-items: center;
  padding: 5px 8px;
  background: var(--bg-input);
  cursor: pointer;
  transition: var(--transition-ui-base);
  gap: 6px;
}

.package-header:hover {
  background: var(--bg-input-hover);
}

.expand-icon {
  
  color: var(--text-secondary);
  transition: transform var(--transition-base) ease;
}

.expand-icon.expanded {
  transform: rotate(90deg);
}

.folder-icon {
  font-size: var(--font-size-lg);
  color: var(--color-primary);
}

.package-info {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  /* flex-direction: column; */
  flex: 1;
  min-width: 0;
}

.package-name {
  
  font-weight: 600;
  color: var(--color-text);
  white-space: nowrap;
  flex-shrink: 0;
}

.package-path {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  font-family: monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  min-width: 0;
  flex: 1;
}

.repo-icon,
.settings-icon {
  font-size: var(--font-size-md);
  color: var(--text-secondary);
  cursor: pointer;
  transition: var(--transition-ui-base);
  margin-left: var(--spacing-base);
  flex-shrink: 0;
  opacity: 0;
}

.package-header:hover .repo-icon,
.package-header:hover .settings-icon {
  opacity: 1;
}

.repo-icon:hover {
  color: var(--color-primary);
  transform: scale(1.1);
}

.settings-icon:hover {
  color: var(--color-primary);
  transform: rotate(30deg);
}

.script-count {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  padding: var(--spacing-xs) var(--spacing-base);
  background: var(--tint-primary-10);
  border-radius: var(--radius-md);
}

.scripts-list {
  background: var(--bg-container);
  max-height: 300px;
  overflow-y: auto;
  overflow-x: hidden;
}

.script-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 4px 12px 4px 20px;
  cursor: pointer;
  transition: var(--transition-ui-base);
  gap: var(--spacing-md);
  border-bottom: 1px solid var(--border-card);
}

.script-item:last-child {
  border-bottom: none;
}

.script-item:hover {
  background: var(--bg-input);
}

.script-item:hover .play-icon {
  color: var(--color-primary);
  transform: scale(1.1);
}

.script-left {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  min-width: 0;
  flex-shrink: 0;
}

.play-icon {
  font-size: var(--font-size-md);
  color: var(--text-secondary);
  transition: var(--transition-ui-base);
}

.script-name {
  /* 2026-12-25 字号阶梯：脚本主项 12 → 13 */
  font-size: var(--font-size-mid);
  font-weight: 500;
  color: var(--color-text);
  font-family: monospace;
}

.script-command {
  font-size: var(--font-size-sm);
  color: var(--text-secondary);
  font-family: monospace;
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  flex: 1;
  text-align: right;
}

/* 滚动条样式 */
.packages-container::-webkit-scrollbar {
  width: 8px;
}

.packages-container::-webkit-scrollbar-track {
  background: var(--bg-input);
  border-radius: var(--radius-base);
}

.packages-container::-webkit-scrollbar-thumb {
  background: var(--border-card);
  border-radius: var(--radius-base);
  transition: background var(--transition-base) ease;
}

.packages-container::-webkit-scrollbar-thumb:hover {
  background: var(--border-card-hover);
}

/* 脚本列表滚动条样式 */
.scripts-list::-webkit-scrollbar {
  width: 6px;
}

.scripts-list::-webkit-scrollbar-track {
  background: var(--bg-input);
  border-radius: var(--radius-base);
}

.scripts-list::-webkit-scrollbar-thumb {
  background: var(--border-card);
  border-radius: var(--radius-base);
  transition: background var(--transition-base) ease;
}

.scripts-list::-webkit-scrollbar-thumb:hover {
  background: var(--border-card-hover);
}
</style>
