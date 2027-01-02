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
<template>
  <CommonDialog
    :model-value="visible"
    :title="$t('@42BB9:设置')"
    size="large"
    :destroy-on-close="true"
    custom-class="user-settings-dialog"
    @update:model-value="handleDialogVisibleChange"
  >
    <div
      class="user-settings-content"
      v-loading="isLoading"
      :element-loading-text="$t('@42BB9:正在加载配置...')"
      element-loading-background="rgba(0, 0, 0, 0.15)"
    >
      <!-- 左侧标签页切换 -->
      <div class="settings-tabs">
        <div
          class="tab-item"
          :class="{ active: activeTab === 'general' }"
          @click="activeTab = 'general'"
        >
          <span>{{ $t('@42BB9:通用设置') }}</span>
        </div>
        <div
          class="tab-item"
          :class="{ active: activeTab === 'tasks' }"
          @click="onClickTasksTab"
        >
          <span>{{ $t('@42BB9:任务与派发') }}</span>
        </div>
        <div
          class="tab-item"
          :class="{ active: activeTab === 'ai-models' }"
          @click="activeTab = 'ai-models'"
        >
          <span>{{ $t('@42BB9:AI 模型配置') }}</span>
        </div>
        <div
          class="tab-item"
          :class="{ active: activeTab === 'git' }"
          @click="activeTab = 'git'"
        >
          <span>{{ $t('@42BB9:Git 全局设置') }}</span>
        </div>
        <div
          class="tab-item"
          :class="{ active: activeTab === 'commit' }"
          @click="activeTab = 'commit'"
        >
          <span>{{ $t('@42BB9:提交设置') }}</span>
        </div>
        <div
          class="tab-item"
          :class="{ active: activeTab === 'config' }"
          @click="onClickConfigTab"
        >
          <span>{{ $t('@42BB9:编辑配置') }}</span>
        </div>
        <div
          class="tab-item"
          :class="{ active: activeTab === 'editor' }"
          @click="activeTab = 'editor'"
        >
          <span>{{ $t('@42BB9:编辑器设置') }}</span>
        </div>
        <!-- 记忆库：懒加载 —— 点进来才拉，否则打开设置弹窗就多一次无用请求。
             与「编辑配置」tab 同一套约定（见 onClickConfigTab）。 -->
        <div
          class="tab-item"
          :class="{ active: activeTab === 'memory' }"
          @click="onClickMemoryTab"
        >
          <span>{{ $t('@42BB9:记忆库') }}</span>
        </div>
      </div>

      <!-- 右侧内容区域 -->
      <div class="settings-panels">
        <!-- 通用设置面板 -->
        <div v-show="activeTab === 'general'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:通用配置') }}</p>
                <p class="info-desc">{{ $t('@42BB9:自定义应用的外观和语言') }}</p>
              </div>
            </div>
          </div>
          <p class="settings-lifetime-note">{{ $t('@42BB9:标注「实时生效」或开关类选项按原逻辑生效，其余表单修改需点击底部「保存」后生效') }}</p>

          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:外观') }}</span>
            </div>
            <div class="settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:主题') }}</label>
                <el-select v-model="tempTheme" class="modern-input" size="default">
                  <el-option :label="$t('@42BB9:浅色')" value="light" />
                  <el-option :label="$t('@42BB9:深色')" value="dark" />
                  <el-option :label="$t('@42BB9:跟随系统')" value="auto" />
                </el-select>
              </div>
              <div class="setting-row setting-row--span">
                <span class="setting-label">{{ $t('@42BB9:主题色') }}</span>
                <ColorThemePicker v-model="tempColorTheme" />
              </div>
            </div>
          </div>

          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:语言') }}</span>
            </div>
            <div class="settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:界面语言') }}</label>
                <el-select v-model="tempLocale" class="modern-input" size="default">
                  <el-option label="简体中文" value="zh-CN" />
                  <el-option label="English" value="en-US" />
                </el-select>
              </div>
            </div>
          </div>

          <!-- 启动端口：g ui 启动时怎么挑端口。默认范围内顺序（端口稳定，浏览器通知授权
               按 origin 记住，不会每次启动都要重新允许）；随机仍保留给需要避开固定端口的人。
               端口在启动时决定，所以是草稿模式、下次启动生效。 -->
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:启动端口') }}</span>
            </div>
            <div class="settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:端口分配方式') }}</label>
                <div class="project-toggle">
                  <el-radio-group v-model="tempStartupPortMode" size="default">
                    <el-radio-button value="sequential">{{ $t('@42BB9:范围内顺序') }}</el-radio-button>
                    <el-radio-button value="random">{{ $t('@42BB9:随机') }}</el-radio-button>
                  </el-radio-group>
                  <span class="setting-hint-block startup-port-hint">
                    {{ $t('@42BB9:顺序：从起始端口起按顺序找第一个空闲端口，端口稳定（浏览器通知授权不会因换端口反复申请）；随机：在范围内随机选起点。修改后下次启动 g ui 生效') }}
                  </span>
                </div>
              </div>
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:端口范围') }}</label>
                <div class="project-toggle">
                  <div class="port-range-controls">
                    <el-input-number
                      v-model="tempStartupPortMin"
                      :min="1024"
                      :max="65535"
                      :step="1"
                      :precision="0"
                      controls-position="right"
                      class="port-range-input"
                    />
                    <span class="port-range-sep">–</span>
                    <el-input-number
                      v-model="tempStartupPortMax"
                      :min="1024"
                      :max="65535"
                      :step="1"
                      :precision="0"
                      controls-position="right"
                      class="port-range-input"
                    />
                  </div>
                  <span class="setting-hint-block startup-port-hint">
                    {{ $t('@42BB9:范围 1024-65535，起始端口不能大于结束端口') }}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- 进度报告：主 Agent 自动汇报的间隔。控制台（右栏「进度报告」面板标题旁）
               那个下拉是同一个值的另一个入口 —— 值存在服务端 orchestrator.json，
               两边读写的都是那一份，不存在"设置里改了控制台不变"。
               即时保存而不是草稿模式：间隔是"现在就开始按它跑"的活设置，
               攒到「保存设置」再提交，期间用户看到的控制台还是旧间隔在跑。 -->
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:进度报告') }}</span>
            </div>
            <div class="settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:自动报告间隔') }}</label>
                <div class="project-toggle">
                  <el-select
                    :model-value="tempReportIntervalMs"
                    class="modern-input"
                    size="default"
                    :disabled="savingReportInterval"
                    @update:model-value="onReportIntervalChange"
                  >
                    <el-option
                      v-for="ms in REPORT_INTERVAL_OPTIONS_MS"
                      :key="ms"
                      :label="$t(reportIntervalLabelKey(ms), reportIntervalLabelParams(ms))"
                      :value="ms"
                    />
                  </el-select>
                  <span class="setting-hint-block report-interval-hint">
                    {{ $t('@42BB9:主 Agent 按这个间隔自动汇报正在执行的任务进度；关掉后仍可在控制台手动点「立即报告」') }}
                  </span>
                </div>
              </div>
            </div>
          </div>

          <!-- 界面（视图模式 / 分割比例 / 控制台 / 布局比例） -->
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:界面') }}</span>
            </div>
            <div class="settings-grid">
              <!-- 文件列表视图模式 -->
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:文件列表视图') }}</label>
                <el-radio-group v-model="configStore.ui.fileListViewMode" size="default">
                  <el-radio-button value="list">{{ $t('@42BB9:列表') }}</el-radio-button>
                  <el-radio-button value="tree">{{ $t('@42BB9:树状') }}</el-radio-button>
                </el-radio-group>
              </div>

              <!-- 文件差异分割比例 -->
              <div class="setting-row">
                <label class="setting-label">
                  {{ $t('@42BB9:文件差异分割') }}
                  <span class="setting-hint-inline">{{ configStore.ui.fileDiffSplitPercent }}%</span>
                </label>
                <el-slider
                  v-model="configStore.ui.fileDiffSplitPercent"
                  :min="15"
                  :max="85"
                  :step="1"
                  class="setting-slider"
                />
              </div>

              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:AI 差异说明') }}</label>
                <div class="project-toggle">
                  <el-switch
                    :model-value="configStore.aiDiffSummaryEnabled"
                    :disabled="!configStore.currentDirectory"
                    @change="handleAiDiffSummaryEnabledChange"
                  />
                  <span class="setting-hint-block" :title="configStore.currentDirectory">
                    {{ $t('@42BB9:在当前项目的文件差异和提交详情中显示 AI 生成的说明') }}
                    <template v-if="currentProjectName"> · {{ currentProjectName }}</template>
                  </span>
                </div>
              </div>

              <!-- Markdown 预览主题（全局唯一）：文件预览 / 差异预览 / AI 说明共用同一套配色。
                   光看下拉里的名字看不出主题长什么样，所以右侧常驻一块实时预览：
                   默认渲染当前生效的那套，鼠标悬停下拉项时临时切到那一套（只预览，不改配置）。 -->
              <div class="setting-row setting-row--full setting-row--span">
                <label class="setting-label">{{ $t('@42BB9:Markdown 预览主题') }}</label>
                <div class="md-theme-panel">
                  <div class="md-theme-col">
                    <el-select
                      :model-value="configStore.markdownTheme"
                      class="modern-input md-theme-select"
                      size="default"
                      filterable
                      @update:model-value="onMarkdownThemeChange"
                      @visible-change="onMarkdownThemeDropdownVisible"
                    >
                      <el-option
                        v-for="opt in markdownThemeOptions"
                        :key="opt.value"
                        :label="opt.value"
                        :value="opt.value"
                        @mouseenter="onMarkdownThemeHover(opt.value)"
                      >
                        <span class="md-theme-option">
                          <span
                            class="md-theme-swatch"
                            :style="{ background: opt.bg || 'transparent', color: opt.fg || 'inherit' }"
                          >Aa</span>
                          <span>{{ opt.value }}</span>
                        </span>
                      </el-option>
                    </el-select>
                    <span class="setting-hint-block">
                      {{ $t('@42BB9:整个应用只用一个主题，同时作用于文件预览、差异预览与 AI 说明') }}
                    </span>
                    <span class="setting-hint-block">
                      {{ $t('@42BB9:鼠标移到下拉项上可即时预览，点击即应用') }}
                    </span>
                  </div>

                  <div class="md-theme-preview">
                    <div class="md-theme-preview__head">
                      <span>{{ $t('@42BB9:效果预览') }}</span>
                      <span class="md-theme-preview__name">{{ mdThemePreviewName }}</span>
                      <span
                        class="md-theme-preview__tag"
                        :class="{ 'is-hover': !!mdThemeHovered }"
                      >
                        {{ mdThemeHovered ? $t('@42BB9:悬停预览，未应用') : $t('@42BB9:当前生效') }}
                      </span>
                    </div>
                    <div ref="mdThemePreviewRef" class="md-theme-preview__body"></div>
                  </div>
                </div>
              </div>

              <!-- 命令控制台（跨整行的复合控件）：4 个开关 + 比例滑条，
                   只在半格里会把 el-switch 的 active-text 压成竖排单字（实测），
                   所以整行跨两列 + 内部两列网格。 -->
              <div class="setting-row setting-row--full setting-row--span">
                <label class="setting-label">{{ $t('@42BB9:命令控制台') }}</label>
                <div class="console-sub-options">
                  <el-switch
                    v-model="configStore.ui.commandConsole.expanded"
                    :active-text="$t('@42BB9:默认展开')"
                  />
                  <el-switch
                    v-model="configStore.ui.commandConsole.useTerminal"
                    :active-text="$t('@42BB9:使用终端执行')"
                  />
                  <el-switch
                    v-model="configStore.ui.commandConsole.showTerminalSessions"
                    :active-text="$t('@42BB9:显示终端会话')"
                  />
                  <div class="console-split-row">
                    <span class="setting-hint-block">
                      {{ $t('@42BB9:控制台高度比例') }}: {{ configStore.ui.commandConsole.splitPercent }}%
                    </span>
                    <el-slider
                      v-model="configStore.ui.commandConsole.splitPercent"
                      :min="15"
                      :max="85"
                      :step="1"
                      class="setting-slider"
                    />
                  </div>
                </div>
              </div>

              <!-- 布局比例重置 -->
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:布局比例') }}</label>
                <div class="layout-actions">
                  <el-button @click="onResetUiLayout" size="default">
                    {{ $t('@42BB9:重置为默认布局') }}
                  </el-button>
                  <span class="setting-hint-block">{{ $t('@42BB9:恢复默认的左/中/右/上面板比例') }}</span>
                </div>
              </div>
            </div>
          </div>

          <!-- 顶栏工具图标：勾选的固定在顶栏，取消勾选的收进右侧「更多」菜单 -->
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:顶部工具栏') }}</span>
            </div>
            <!-- 不套 setting-row：这里是一整格工具开关网格(两列)，塞进 160px 标签列会被挤成竖排 -->
            <div class="header-tools-row">
              <div class="header-tools">
                <div
                  v-for="tool in headerToolOptions"
                  :key="tool.id"
                  class="header-tool"
                  :class="{ 'is-off': !isHeaderToolVisible(tool.id) }"
                >
                  <span class="header-tool__icon">
                    <svg-icon :icon-class="tool.icon" :class="{ 'icon-invert-dark': tool.id === 'codex', 'icon-outline-dark': DARK_TILE_ICON_IDS.has(tool.id) }" />
                  </span>
                  <span class="header-tool__name">{{ tool.name }}</span>
                  <el-switch
                    class="header-tool__switch"
                    :model-value="isHeaderToolVisible(tool.id)"
                    @change="(v: string | number | boolean) => toggleHeaderTool(tool.id, !!v)"
                  />
                </div>
              </div>
              <span class="setting-hint-block">
                {{ $t('@42BB9:勾选后固定在顶栏显示，取消勾选的工具会收进右侧「更多」菜单') }}
              </span>
            </div>
          </div>

          <!-- 系统集成：把 g ui 注册进 Windows 资源管理器右键菜单（写 HKCU，不需要管理员权限） -->
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:系统集成') }}</span>
            </div>
            <div class="settings-grid">
              <!-- 说明文案较长，整行铺开：半宽单元格里会被挤成好几行 -->
              <div class="setting-row setting-row--span">
                <label class="setting-label">{{ $t('@42BB9:资源管理器右键菜单') }}</label>
                <div class="layout-actions">
                  <el-button
                    size="default"
                    :loading="explorerMenuBusy"
                    :disabled="!explorerMenuSupported"
                    @click="onToggleExplorerMenu"
                  >
                    {{ explorerMenuInstalled ? $t('@42BB9:从右键菜单移除') : $t('@42BB9:添加到右键菜单') }}
                  </el-button>
                  <span class="setting-hint-block">{{ explorerMenuHint }}</span>
                </div>
              </div>
            </div>
          </div>
        </div>

        <!-- 任务与派发面板：真实手动执行器选择 + 自动派发优先级 + 工作台提示词 -->
        <div v-show="activeTab === 'tasks'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:任务与派发') }}</p>
                <p class="info-desc">{{ $t('@42BB9:集中管理任务执行器、派发优先级与工作台提示词') }}</p>
              </div>
            </div>
          </div>
          <p class="settings-lifetime-note">
            {{ $t('@42BB9:标注「实时生效」或开关类选项按原逻辑生效，其余表单修改需点击底部「保存」后生效') }}
          </p>

          <div class="settings-subtabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="settings-subtab"
              :class="{ active: tasksSubTab === 'execution' }"
              :aria-selected="tasksSubTab === 'execution'"
              @click="tasksSubTab = 'execution'"
            >{{ $t('@42BB9:任务执行') }}</button>
            <button
              type="button"
              role="tab"
              class="settings-subtab"
              :class="{ active: tasksSubTab === 'dispatch' }"
              :aria-selected="tasksSubTab === 'dispatch'"
              @click="tasksSubTab = 'dispatch'"
            >{{ $t('@42BB9:派发设置') }}</button>
            <button
              type="button"
              role="tab"
              class="settings-subtab"
              :class="{ active: tasksSubTab === 'prompts' }"
              :aria-selected="tasksSubTab === 'prompts'"
              @click="tasksSubTab = 'prompts'"
            >{{ $t('@42BB9:工作台提示词') }}</button>
          </div>

          <div v-show="tasksSubTab === 'execution'" class="tasks-subpanel">
            <div class="settings-section">
              <div class="section-title">
                <span>{{ $t('@42BB9:任务执行') }}</span>
              </div>
              <div class="settings-grid">
                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:任务执行器') }}</label>
                  <div class="project-toggle">
                    <!-- fit-input-width=false：下拉宽度跟着**内容**走，模型名不被截断 -->
                    <el-select
                      :model-value="activeExecutor"
                      class="modern-input"
                      size="default"
                      :fit-input-width="false"
                      @update:model-value="onChooseExecutor"
                    >
                      <el-option
                        v-for="opt in TASK_EXECUTOR_OPTIONS"
                        :key="opt.id"
                        :label="opt.name"
                        :value="opt.id"
                        :disabled="!availability[opt.id]"
                      >
                        <span class="executor-option">
                          <TaskExecutorIcon :executor="opt.id" class="executor-option__icon" />
                          {{ opt.name }}
                          <span
                            v-if="executorModelSuffix(opt.id)"
                            class="executor-option__model"
                            :title="executorModelSuffix(opt.id) ? executorModelTitle(opt.id) : ''"
                          >{{ executorModelSuffix(opt.id) }}</span>
                          <span v-if="!availability[opt.id]" class="executor-option__missing">{{ $t('@42BB9:未安装') }}</span>
                        </span>
                      </el-option>
                    </el-select>
                    <span class="setting-hint-block executor-manual-hint">{{ $t('@42BB9:工作台手动执行任务时使用此执行器（即时保存）') }}</span>
                    <div v-if="hasPriority" class="dispatch-priority-status">
                      <span class="dispatch-priority-status__text">
                        {{ $t('@42BB9:g ai 自动派发按优先级执行：{chain}（当前生效：{name}）', { chain: priorityChain, name: dispatchTargetName }) }}
                      </span>
                      <button
                        type="button"
                        class="dispatch-priority-link"
                        @click="goToDispatchSettings"
                      >{{ $t('@42BB9:修改派发优先级') }}</button>
                    </div>
                  </div>
                </div>

                <!-- Worktree 隔离全局总开关 -->
                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:WorkTree 隔离') }}</label>
                  <div class="project-toggle">
                    <el-switch v-model="tempWorktreeIsolation" size="small" />
                    <span class="setting-hint-block">{{ $t('@42BB9:任务执行时进独立工作树,合并与否由你决定;关闭后所有任务直接在项目目录执行') }}</span>
                  </div>
                </div>

                <!-- 任务 / 对话执行结束提示 -->
                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:任务与对话完成提示') }}</label>
                  <div class="project-toggle notify-channels">
                    <div class="notify-channel">
                      <div class="notify-channel__head">
                        <el-switch v-model="tempNotifyPageOnTaskDone" size="small" />
                        <span class="notify-channel__label">{{ $t('@42BB9:页面提示') }}</span>
                      </div>
                      <span class="setting-hint-block notify-hint">
                        {{ $t('@42BB9:任务或对话结束时在页面内弹一条提示') }}
                      </span>
                    </div>

                    <div class="notify-channel">
                      <div class="notify-channel__head">
                        <el-switch
                          v-model="tempNotifyBrowserOnTaskDone"
                          size="small"
                          @change="onBrowserNotifyToggleChange"
                        />
                        <span class="notify-channel__label">{{ $t('@42BB9:浏览器通知') }}</span>
                      </div>
                      <span class="setting-hint-block notify-hint">
                        {{ $t('@42BB9:页面在后台或别的窗口时发系统通知；首次使用时会向浏览器申请通知权限') }}
                      </span>
                      <span v-if="notifyPermissionState === 'denied'" class="setting-hint-block notify-hint notify-hint--warn">
                        {{ $t('@42BB9:浏览器已拒绝通知权限，系统通知发不出去（可在浏览器地址栏的站点设置里恢复）') }}
                      </span>
                      <span v-else-if="notifyPermissionState === 'unsupported'" class="setting-hint-block notify-hint notify-hint--warn">
                        {{ $t('@42BB9:当前环境不支持系统通知') }}
                      </span>
                    </div>

                    <div class="notify-channel">
                      <div class="notify-channel__head">
                        <el-switch v-model="tempNotifySoundOnTaskDone" size="small" />
                        <span class="notify-channel__label">{{ $t('@42BB9:提示音') }}</span>
                      </div>
                      <span class="setting-hint-block notify-hint">
                        {{ $t('@42BB9:任务或对话跑完、出错各响一声（主动停止不响）') }}
                      </span>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          </div>

          <div
            v-show="tasksSubTab === 'dispatch'"
            ref="dispatchPanelRef"
            class="tasks-subpanel tasks-subpanel--dispatch"
            tabindex="-1"
          >
            <DispatchSettings />
          </div>

          <div v-show="tasksSubTab === 'prompts'" class="tasks-subpanel tasks-subpanel--prompts">
            <!-- 预设提示词（智能体视图欢迎页的快捷卡片，按板块分开配，全局配置、跨项目共享） -->
            <div class="settings-section">
              <div class="section-title model-section-title">
                <span>{{ $t('@42BB9:预设提示词') }}</span>
                <button
                  v-if="presetModeDraft === 'default'"
                  type="button"
                  class="add-model-btn"
                  :disabled="presetDraft.length >= PRESET_MAX"
                  @click="addPreset"
                >+ {{ $t('@42BB9:添加一条') }}</button>
              </div>
              <!-- 提示词来源：默认（手工/内置预设）或 Agent 按最近对话生成（每条带文件空间） -->
              <div class="preset-modes" role="group" :aria-label="$t('@42BB9:提示词来源')">
                <button
                  type="button"
                  class="preset-mode"
                  :class="{ active: presetModeDraft === 'default' }"
                  :aria-pressed="presetModeDraft === 'default'"
                  @click="presetModeDraft = 'default'"
                >{{ $t('@42BB9:默认提示词') }}</button>
                <button
                  type="button"
                  class="preset-mode"
                  :class="{ active: presetModeDraft === 'ai' }"
                  :aria-pressed="presetModeDraft === 'ai'"
                  @click="presetModeDraft = 'ai'"
                >{{ $t('@42BB9:Agent 生成') }}</button>
              </div>
              <p class="preset-hint">
                <template v-if="presetModeDraft === 'ai'">
                  {{ $t('@42BB9:Agent 生成：进入欢迎页时读取最近对话与项目清单，请模型生成带文件空间的快捷建议（哪个项目做什么）。没有可用模型或失败时自动退回默认提示词') }}
                </template>
                <template v-else>
                  {{ $t('@42BB9:智能体欢迎页的快捷卡片，按板块分开配。「通用」是所有板块的兜底；单独给某个板块配一套后，只在该板块生效') }}
                </template>
              </p>

              <p v-if="presetModeDraft === 'ai'" class="preset-hint">
                {{ $t('@42BB9:下面的预设提示词会保留但暂不在欢迎页展示；切回「默认提示词」即可继续使用') }}
              </p>

              <template v-if="presetModeDraft === 'default'">
              <!-- 作用域切换：通用 + 各板块。有自定义的板块带一枚小圆点（不然得逐个点开才知道配过没） -->
              <div class="preset-scopes" role="tablist" :aria-label="$t('@42BB9:选择要配置的板块')">
                <button
                  v-for="scope in AGENT_PRESET_SCOPES"
                  :key="scope.id || 'common'"
                  type="button"
                  role="tab"
                  class="preset-scope"
                  :class="{ active: presetScope === scope.id }"
                  :aria-selected="presetScope === scope.id"
                  :title="savedPresetsFor(scope.id).length > 0 ? $t('@42BB9:已单独配置') : ''"
                  @click="presetScope = scope.id"
                >
                  <span>{{ scopeLabel(scope.id) }}</span>
                  <span v-if="savedPresetsFor(scope.id).length > 0" class="preset-scope-dot" aria-hidden="true" />
                </button>
              </div>

              <p class="preset-scope-note">
                <template v-if="presetScope === ''">
                  {{ $t('@42BB9:「通用」是所有板块的兜底 —— 某个板块没单独配置时用它') }}
                </template>
                <template v-else-if="presetScopeIsCustom">
                  {{ $t('@42BB9:「{scope}」用的是你单独配的那套，只在这个板块生效', { scope: scopeLabel(presetScope) }) }}
                </template>
                <template v-else>
                  {{ $t('@42BB9:「{scope}」还没单独配置，下面是内置文案 —— 改完保存就会成为它的自定义', { scope: scopeLabel(presetScope) }) }}
                </template>
              </p>

              <div v-if="presetDraft.length === 0" class="preset-empty">
                {{ $t('@42BB9:已删光所有预设 —— 点「恢复默认」用回内置版本，或「添加一条」自己写') }}
              </div>

              <div class="preset-list">
                <div v-for="(item, idx) in presetDraft" :key="item.id" class="preset-card">
                  <div class="preset-card-head">
                    <span class="preset-card-index">{{ String(idx + 1).padStart(2, '0') }}</span>
                    <el-input
                      v-model="item.label"
                      :maxlength="60"
                      class="preset-card-label"
                      :placeholder="$t('@42BB9:标题，例如：查看项目结构')"
                    />
                    <div class="preset-card-acts">
                      <button
                        type="button"
                        class="preset-act-btn"
                        :disabled="idx === 0"
                        :title="$t('@42BB9:上移')"
                        :aria-label="$t('@42BB9:上移')"
                        @click="movePreset(idx, -1)"
                      >
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="18 15 12 9 6 15" /></svg>
                      </button>
                      <button
                        type="button"
                        class="preset-act-btn"
                        :disabled="idx === presetDraft.length - 1"
                        :title="$t('@42BB9:下移')"
                        :aria-label="$t('@42BB9:下移')"
                        @click="movePreset(idx, 1)"
                      >
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9" /></svg>
                      </button>
                      <button
                        type="button"
                        class="preset-act-btn preset-act-btn--danger"
                        :title="$t('@42BB9:删除')"
                        :aria-label="$t('@42BB9:删除')"
                        @click="removePreset(idx)"
                      >
                        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><line x1="18" y1="6" x2="6" y2="18" /><line x1="6" y1="6" x2="18" y2="18" /></svg>
                      </button>
                    </div>
                  </div>
                  <el-input
                    v-model="item.prompt"
                    type="textarea"
                    :rows="2"
                    :maxlength="4000"
                    :placeholder="$t('@42BB9:点击卡片发送给 g ai 的内容')"
                  />
                </div>
              </div>

              <div class="preset-foot">
                <span class="preset-count">{{ presetDraft.length }} / {{ PRESET_MAX }}</span>
                <button type="button" class="model-btn" @click="handleResetPresets">
                  {{ presetScope === '' ? $t('@42BB9:恢复通用默认') : $t('@42BB9:恢复本板块默认') }}
                </button>
              </div>
              </template>
            </div>
          </div>
        </div>

        <!-- AI 模型配置面板 -->
        <div v-show="activeTab === 'ai-models'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:AI 模型配置') }}</p>
                <p class="info-desc">{{ $t('@42BB9:管理 AI 模型的 API 端点、凭据与默认模型') }}</p>
              </div>
            </div>
          </div>

          <div class="settings-subtabs" role="tablist">
            <button
              type="button"
              role="tab"
              class="settings-subtab"
              :class="{ active: aiModelsSubTab === 'models' }"
              :aria-selected="aiModelsSubTab === 'models'"
              @click="aiModelsSubTab = 'models'"
            >{{ $t('@42BB9:模型配置') }}</button>
            <button
              type="button"
              role="tab"
              class="settings-subtab"
              :class="{ active: aiModelsSubTab === 'services' }"
              :aria-selected="aiModelsSubTab === 'services'"
              @click="aiModelsSubTab = 'services'"
            >{{ $t('@42BB9:AI 服务') }}</button>
          </div>

          <div v-show="aiModelsSubTab === 'models'" class="ai-models-subpanel">
          <div class="settings-section">
            <div class="section-title model-section-title">
              <span>{{ $t('@42BB9:已配置模型') }}</span>
              <span class="model-list-drag-hint">{{ $t('@42BB9:拖动调整顺序') }}</span>
            </div>

            <!-- 已保存模型列表：直接用 ai-model-form 包的 SavedModelList（与 demo 同一套 UI）——
                 连通性状态、额度/余额、导入导出、复制、自动选择可用模型开关都在组件里。
                 数据由服务端 routes/aiModelStore.js 落到 config.json（不落包中间件的内存清单）。 -->
            <SavedModelList
              :key="hubSyncModelListKey"
              api-base="/api/ai-model"
              :theme="settingsTheme"
              :locale="localeStore.currentLocale"
              @save="handleSavedModelsChanged"
              @delete="handleSavedModelsChanged"
              @copy="handleSavedModelsChanged"
              @import="handleSavedModelsChanged"
              @set-default="handleSavedModelsChanged"
              @reorder="handleSavedModelsChanged"
              @auto-switch="handleAutoSwitchNotice"
            />

            <!-- 默认模型失效（额度用完 / 限流）时不会再整块不可用，这里把兜底口径说清楚 -->
            <p class="setting-hint-block model-fallback-hint">
              {{ $t('@42BB9:默认模型调用失败时，会自动依次尝试其余已配置模型（最多 3 个）') }}
            </p>

            <!-- 模型温度（temperature）：按模型单独配置（2026-12-30 起）
                 口径：默认不传（由供应商用自己的默认值）；打开开关才发送，默认值 1；
                 kimi-k3.2-flash 是思考模型、只接受 1 —— 锁死显示 1，不可修改（后端也会强制写成 1）。 -->
            <div class="settings-section model-temperature-section">
              <div class="section-title model-section-title">
                <span>{{ $t('@42BB9:模型温度（temperature）') }}</span>
              </div>
              <p class="setting-hint-block model-temperature-hint">
                {{ $t('@42BB9:默认不传 temperature（由模型供应商决定）；打开开关才会发送，默认 1，可填 0～2。') }}
              </p>
              <p v-if="!temperatureModelRows.length" class="setting-hint-block model-temperature-empty">
                {{ $t('@42BB9:还没有已配置的模型') }}
              </p>
              <div v-else class="model-temperature-list">
                <div
                  v-for="row in temperatureModelRows"
                  :key="row.id"
                  class="model-temperature-row"
                >
                  <div class="model-temperature-name">
                    <span class="model-temperature-title">{{ row.label }}</span>
                    <span class="model-temperature-sub">{{ row.model }}</span>
                  </div>
                  <div class="model-temperature-control">
                    <span v-if="row.locked" class="model-temperature-locked">
                      {{ $t('@42BB9:固定 {value}（该模型只接受 1，不可修改）', { value: row.value }) }}
                    </span>
                    <template v-else>
                      <label class="model-temperature-toggle">
                        <input
                          type="checkbox"
                          :checked="row.enabled"
                          :disabled="savingTemperature"
                          @change="onTemperatureToggle(row, $event)"
                        />
                        <span>{{ $t('@42BB9:传 temperature') }}</span>
                      </label>
                      <el-input-number
                        v-if="row.enabled"
                        :model-value="row.value"
                        :min="TEMPERATURE_MIN"
                        :max="TEMPERATURE_MAX"
                        :step="0.1"
                        :precision="2"
                        :disabled="savingTemperature"
                        size="small"
                        controls-position="right"
                        class="model-temperature-input"
                        @change="onTemperatureChange(row, $event)"
                      />
                    </template>
                  </div>
                </div>
              </div>
            </div>

            <!-- 本机 WorkBuddy 本地桥接的详细接入指南（折叠块，随本机环境预置）。
                 账号令牌仍由 DSH 的 WorkBuddy 连接器保管；这里只展示本机回环地址、
                 已保存的模型名、启动脚本和排障入口，不把任何真实令牌写进前端。 -->
            <details class="model-gateway-help">
              <summary>{{ $t('@42BB9:WorkBuddy 免费模型怎么接？本机已配置好，点开看详细步骤') }}</summary>
              <div class="model-gateway-body">
                <p>{{ $t('@42BB9:本机已配置好 WorkBuddy 国内版的限免模型 Hy4.1 flash（hy4.1-flash）：Zen GitSync 通过本地回环桥接调用它，不需要把 WorkBuddy 账号密码或真实登录令牌填进 Zen GitSync。') }}</p>
                <div class="model-gateway-ready">
                  <span class="model-gateway-ready-badge">{{ $t('@42BB9:本机已预置') }}</span>
                  <span>{{ $t('@42BB9:已保存模型') }} <code>WorkBuddy · Hy4.1 flash (免费)</code> · <code>hy4.1-flash</code> · <code>http://127.0.0.1:39320/v1</code></span>
                </div>

                <h4>{{ $t('@42BB9:日常使用') }}</h4>
                <ol>
                  <li>{{ $t('@42BB9:模型卡片显示「已连接」即可直接使用；如显示不可用，先启动本机桥接：双击运行') }} <code>%USERPROFILE%\.zen-gitsync\workbuddy-bridge\start-bridge.cmd</code>{{ $t('@42BB9:（也可在终端运行同一目录下的 bridge.mjs）。') }}</li>
                  <li>{{ $t('@42BB9:桥接只监听本机回环地址 127.0.0.1:39320。用浏览器打开') }} <code>http://127.0.0.1:39320/health</code>{{ $t('@42BB9:，返回') }} <code>{"ok":true}</code> {{ $t('@42BB9:即表示桥接正常。') }}</li>
                  <li>{{ $t('@42BB9:回到本页点「全部检测」或该模型卡片上的测试按钮，显示「已连接」即可使用；需要作为主力模型时，点卡片上的星标「设为默认」。') }}</li>
                </ol>

                <h4>{{ $t('@42BB9:手动添加或重装时填写') }}</h4>
                <ol>
                  <li>{{ $t('@42BB9:点上方「添加模型」→「自定义模型」，接口地址填') }} <code>http://127.0.0.1:39320/v1</code>{{ $t('@42BB9:，模型名填') }} <code>hy4.1-flash</code>{{ $t('@42BB9:，显示名称可填') }} <code>WorkBuddy · Hy4.1 flash (免费)</code>{{ $t('@42BB9:。') }}</li>
                  <li>{{ $t('@42BB9:API Key 填本地桥接密钥：打开') }} <code>%USERPROFILE%\.zen-gitsync\workbuddy-bridge\config.json</code>{{ $t('@42BB9:，复制其中的') }} <code>apiKey</code> {{ $t('@42BB9:字段。它只是随机生成的本机访问密钥，不是 WorkBuddy 的登录令牌。') }}</li>
                  <li>{{ $t('@42BB9:保存后点「全部检测」。接口支持流式回复与函数工具调用，已实测普通对话、流式输出和 tool_calls。') }}</li>
                </ol>

                <h4>{{ $t('@42BB9:工作原理与排障') }}</h4>
                <ul>
                  <li>{{ $t('@42BB9:链路：Zen GitSync → 本机 OpenAI 兼容桥接（127.0.0.1:39320）→ WorkBuddy 国内版网关。桥接复用 DSH Desktop 中 WorkBuddy 连接器的登录态和协议转换，并与连接器共享令牌续期；因此需要保持 DSH 中已安装并登录 WorkBuddy 连接器。') }}</li>
                  <li>{{ $t('@42BB9:只开放当前限免的 hy4.1-flash；倍率、额度和活动期限以 WorkBuddy 上游为准。若检测失败：先看桥接日志') }} <code>%USERPROFILE%\.zen-gitsync\workbuddy-bridge\bridge.log</code>{{ $t('@42BB9:，再到 DSH → 插件 → workbuddy连接器 → 国内版检查登录状态，重新登录后重开桥接即可。') }}</li>
                  <li>{{ $t('@42BB9:这里配置的模型供内置 g ai 及模型中心功能使用，外部 CLI 引擎（Claude Code / Codex 等）仍走各自的模型配置。本地桥接没有开机自启；电脑重启后运行一次上面的 start-bridge.cmd。请勿把本地密钥或回环接口暴露到公网，并遵守 WorkBuddy 服务条款。') }}</li>
                </ul>
              </div>
            </details>
          </div>

          <!-- 模型中心同步：从用户的模型中心（ai-model-hub）拉取已启用的模型合并进本机列表 -->
          <div class="settings-section model-hub-section">
            <div class="section-title model-section-title">
              <span>{{ $t('@42BB9:模型中心同步') }}</span>
              <button
                type="button"
                class="add-model-btn"
                :disabled="hubSyncBusy"
                @click="handleHubSyncNow"
              >{{ hubSyncBusy ? $t('@42BB9:同步中…') : $t('@42BB9:立即同步') }}</button>
            </div>
            <p class="preset-hint">
              {{ $t('@42BB9:开启后从模型中心拉取已启用的模型到本机模型列表；本地模型保留，不覆盖已有默认模型') }}
            </p>
            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:启用同步') }}</label>
              <div class="project-toggle">
                <el-switch
                  v-model="hubSync.enabled"
                  :disabled="hubSyncBusy"
                  @change="handleHubSyncToggle"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:开启或保存后自动同步一次；模型中心里停用的模型会从本机移除') }}
                </span>
              </div>
            </div>
            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:模型中心地址') }}</label>
              <div class="project-toggle">
                <el-input
                  v-model="hubSync.url"
                  class="model-hub-url-input"
                  :disabled="hubSyncBusy"
                  placeholder="https://ai.flowdash.cn"
                  @change="handleHubSyncFieldChange"
                />
              </div>
            </div>
            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:访问密钥') }}</label>
              <div class="project-toggle">
                <el-input
                  v-model="hubSyncApiKeyInput"
                  type="password"
                  show-password
                  class="model-hub-key-input"
                  :disabled="hubSyncBusy"
                  :placeholder="hubSync.hasApiKey ? $t('@42BB9:已保存（{key}），留空表示不改', { key: hubSync.apiKeyMasked }) : 'ak_...'"
                  @change="handleHubSyncKeyChange"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:模型中心里生成的访问密钥（ak_ 开头）；留空表示沿用已保存的密钥') }}
                </span>
              </div>
            </div>
            <p class="setting-hint-block model-hub-status">
              <template v-if="hubSync.lastSyncAt">
                {{ $t('@42BB9:上次同步：{time}', { time: formatHubSyncTime(hubSync.lastSyncAt) }) }}<span v-if="hubSync.lastSyncResult"> · {{ hubSync.lastSyncResult }}</span>
              </template>
              <template v-else>{{ $t('@42BB9:尚未同步') }}</template>
            </p>
          </div>

          </div>

          <div v-show="aiModelsSubTab === 'services'" class="ai-models-subpanel">
          <!-- 智能体运行时（全局设置，CLI `g ai` 与 Web 智能体共用） -->
          <div class="settings-section">
            <div class="section-title model-section-title">
              <span>{{ $t('@42BB9:智能体运行时') }}</span>
            </div>
            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:单轮最大工具调用次数') }}</label>
              <div class="project-toggle">
                <el-input-number
                  v-model="aiMaxToolIterationsInput"
                  :min="1"
                  :max="10000"
                  :step="10"
                  :disabled="savingAiSettings"
                  class="ai-iterations-input"
                  @change="handleAiMaxToolIterationsChange"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:一条消息内智能体最多连续调用多少次工具。达到上限本轮会被强制结束，需要再发一条消息才能继续') }}
                </span>
              </div>
            </div>
            <div class="setting-row">
              <label class="setting-label">{{ $t('@CTX:单次请求 token 上限') }}</label>
              <div class="project-toggle">
                <el-input-number
                  v-model="aiMaxRequestTokensInput"
                  :min="20000"
                  :max="1000000"
                  :step="50000"
                  :disabled="savingAiSettings"
                  class="ai-iterations-input"
                  @change="handleAiMaxRequestCharsChange"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@CTX:单次请求最多带进模型的 token 数。模型窗口是 1M，这里留 20% 给模型输出与推理，所以默认 800,000。调大后能一次贴入更长的材料，代价是每轮请求更大更慢；单条超长消息超出部分会被首尾保留地省略') }}
                </span>
              </div>
            </div>
            <!-- 时间线合并：决定一轮回复的思考 / 工具 / 正文是汇总成一个气泡，
                 还是按发生顺序分段交错（思考 → 工具 → 回答 → 再思考）。 -->
            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:时间线合并') }}</label>
              <div class="project-toggle">
                <el-switch
                  v-model="aiMergeTurnTimelineInput"
                  size="small"
                  :disabled="savingAiSettings"
                  @change="handleAiMergeTurnTimelineChange"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:开启时思考、工具调用与正文合并展示在同一气泡；关闭时按发生顺序分段交错展示（思考→工具→回答→再思考）。切换后重新打开会话生效') }}
                </span>
              </div>
            </div>
          </div>

          <!-- 联网搜索（web_search / web_fetch 工具，全局配置、跨项目共享、默认开启） -->
          <div class="settings-section">
            <div class="section-title model-section-title">
              <span>{{ $t('@42BB9:联网搜索') }}</span>
            </div>
            <p class="preset-hint">
              {{ $t('@42BB9:让 g ai 能联网查资料：web_search 先回摘要，需要时它自己用 web_fetch 抓正文。默认开启') }}
            </p>

            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:启用联网搜索') }}</label>
              <div class="project-toggle">
                <el-switch
                  v-model="configStore.webSearch.enabled"
                  :disabled="savingWebSearch"
                  @change="persistWebSearch"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:关闭后 g ai 不再联网搜索与抓取网页（工具仍在，但会提示已关闭）') }}
                </span>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:搜索引擎') }}</label>
              <div class="project-toggle">
                <el-select
                  v-model="configStore.webSearch.provider"
                  class="web-search-provider-select"
                  :disabled="savingWebSearch"
                  @change="persistWebSearch"
                >
                  <el-option v-for="p in webSearchProviders" :key="p.id" :label="p.label" :value="p.id" />
                  <el-option :label="$t('@42BB9:全部（聚合）')" value="all" />
                </el-select>
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:默认用哪个引擎；模型也能按需临时指定。选「全部（聚合）」则每次并发多家、合并去重（更全，但各扣一份额度）') }}
                </span>
              </div>
            </div>

            <!-- 每个 provider 一行：Key 输入 / 实例地址 + 一句话说明 -->
            <div v-for="p in webSearchProviders" :key="`key-${p.id}`" class="setting-row">
              <label class="setting-label">
                <template v-if="p.needsBaseUrl">{{ p.label }} {{ $t('@42BB9:接口地址') }}</template>
                <template v-else>
                  {{ p.label }} {{ $t('@42BB9:API Key') }}
                  <span v-if="p.keyless" class="web-search-keyless-tag">{{ $t('@42BB9:可选') }}</span>
                </template>
              </label>
              <div class="project-toggle">
                <template v-if="p.needsBaseUrl">
                  <el-input
                    v-model="configStore.webSearch.baseUrls[p.id]"
                    class="web-search-key-input"
                    :placeholder="p.baseUrlPlaceholder || 'http://127.0.0.1:8899/'"
                    @change="persistWebSearch"
                  />
                  <span class="setting-hint-block ai-iterations-hint">
                    {{ $t('@42BB9:SearXNG 只支持搜索；抓正文会自动回退到 Firecrawl') }}
                  </span>
                </template>
                <template v-else>
                  <el-input
                    v-model="configStore.webSearch.apiKeys[p.id]"
                    type="password"
                    show-password
                    class="web-search-key-input"
                    :placeholder="p.keyless ? $t('@42BB9:可留空，用无 Key 模式') : $t('@42BB9:粘贴 API Key')"
                    @change="persistWebSearch"
                  />
                  <span class="setting-hint-block ai-iterations-hint">
                    <template v-if="p.id === 'firecrawl'">{{ $t('@42BB9:搜索 + 抓正文一体；无 Key 也能用（按 IP 限流），注册免费 Key 后每月 1,000 credits。') }}</template>
                    <template v-else-if="p.id === 'tavily'">{{ $t('@42BB9:为 LLM 设计的搜索；必须有 Key，免费 1,000 credits/月。') }}</template>
                    <template v-else-if="p.id === 'exa'">{{ $t('@42BB9:语义搜索；必须有 Key，注册后在 Dashboard 创建，免费 $10 credits/月。') }}</template>
                    <a class="web-search-apply-link" :href="p.applyUrl" target="_blank" rel="noopener noreferrer">
                      {{ $t('@42BB9:去申请 Key') }}
                    </a>
                  </span>
                </template>
              </div>
            </div>

            <div class="setting-row">
              <label class="setting-label">{{ $t('@42BB9:代理地址') }}</label>
              <div class="project-toggle">
                <el-input
                  v-model="configStore.webSearch.proxy"
                  class="web-search-proxy-input"
                  placeholder="http://127.0.0.1:7890"
                  @change="persistWebSearch"
                />
                <span class="setting-hint-block ai-iterations-hint">
                  {{ $t('@42BB9:留空 = 直连；需要代理才能访问搜索引擎时填这里，如 http://127.0.0.1:7890') }}
                </span>
              </div>
            </div>
          </div>

          </div>
        </div>

        <!-- Git 全局设置面板 -->
        <div v-show="activeTab === 'git'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:全局配置') }}</p>
                <p class="info-desc">{{ $t('@42BB9:这些设置将影响全局 Git 配置，对所有 Git 仓库生效') }}</p>
              </div>
            </div>
          </div>
          <p class="settings-lifetime-note">{{ $t('@42BB9:标注「实时生效」或开关类选项按原逻辑生效，其余表单修改需点击底部「保存」后生效') }}</p>
          <el-form class="user-form" label-width="auto" :model="{ tempUserName, tempUserEmail }">
            <div class="basic-info-section">
              <div class="basic-info-grid">
                <el-form-item class="form-item" :label="$t('@42BB9:用户名')">
                  <el-input 
                    v-model="tempUserName" 
                    :placeholder="$t('@42BB9:请输入 Git 用户名')" 
                    class="modern-input"
                  />
                </el-form-item>

                <el-form-item class="form-item" :label="$t('@42BB9:邮箱地址')">
                  <el-input 
                    v-model="tempUserEmail" 
                    :placeholder="$t('@42BB9:请输入 Git 邮箱地址')" 
                    class="modern-input"
                  />
                </el-form-item>
              </div>
            </div>
            
            <!-- 高级设置：常用全局 Git 配置 -->
            <div class="settings-section">
              <div class="section-title">
                <span>{{ $t('@42BB9:高级配置') }}</span>
              </div>
              <div class="settings-grid">
                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:自动设置上游') }}
                    <el-tooltip :content="$t('@42BB9:首次 git push 时，自动为当前分支创建远程同名分支并建立跟踪关系（等同于 push -u）。')" placement="top" :show-after="200">
                      <el-icon class="qmark"><InfoFilled /></el-icon>
                    </el-tooltip>
                  </label>
                  <el-switch v-model="cfgAutoSetupRemote" />
                </div>

                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:拉取策略') }}</label>
                  <el-select v-model="cfgPullRebase" class="modern-input" size="default">
                    <el-option :label="$t('@42BB9:merge (默认)')" value="false" />
                    <el-option label="rebase" value="true" />
                    <el-option :label="$t('@42BB9:rebase(保留合并)')" value="merges" />
                  </el-select>
                </div>

                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:自动清理远程分支') }}
                    <el-tooltip :content="$t('@42BB9:在 git fetch 时自动 prune，移除已在远程删除但本地仍保留的远程分支引用。')" placement="top" :show-after="200">
                      <el-icon class="qmark"><InfoFilled /></el-icon>
                    </el-tooltip>
                  </label>
                  <el-switch v-model="cfgFetchPrune" />
                </div>

                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:换行符处理') }}</label>
                  <el-select v-model="cfgCoreAutoCrlf" class="modern-input" size="default">
                    <el-option label="true (Windows)" value="true" />
                    <el-option label="input" value="input" />
                    <el-option label="false" value="false" />
                  </el-select>
                </div>

                <div class="setting-row">
                  <label class="setting-label">{{ $t('@42BB9:默认初始化分支') }}
                    <el-tooltip :content="$t('@42BB9:新建仓库时（git init）默认创建的分支名，常见为 main 或 master。')" placement="top" :show-after="200">
                      <el-icon class="qmark"><InfoFilled /></el-icon>
                    </el-tooltip>
                  </label>
                  <el-input v-model="cfgInitDefaultBranch" :placeholder="$t('@42BB9:例如: main')" class="modern-input" size="default" />
                </div>
              </div>
            </div>

          </el-form>
        </div>

        <!-- 提交设置面板 -->
        <div v-show="activeTab === 'commit'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@76872:提交设置') }}</p>
                <p class="info-desc">{{ $t('@76872:这些设置实时生效') }}</p>
              </div>
            </div>
          </div>

          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@76872:提交格式与行为') }}</span>
            </div>
            <div class="settings-grid commit-settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@76872:标准化提交') }}</label>
                <el-switch v-model="configStore.isStandardCommit" />
              </div>
              <div class="setting-row">
                <label class="setting-label">{{ $t('@76872:跳过钩子检查') }}
                  <el-tooltip :content="$t('@76872:添加 --no-verify 参数')" placement="top" :show-after="200">
                    <el-icon class="qmark"><InfoFilled /></el-icon>
                  </el-tooltip>
                </label>
                <el-switch v-model="configStore.skipHooks" />
              </div>
              <div class="setting-row">
                <label class="setting-label">{{ $t('@76872:回车自动提交') }}
                  <el-tooltip :content="$t('@76872:输入提交信息后按回车直接执行一键推送')" placement="top" :show-after="200">
                    <el-icon class="qmark"><InfoFilled /></el-icon>
                  </el-tooltip>
                </label>
                <el-switch v-model="configStore.autoQuickPushOnEnter" />
              </div>
              <div class="setting-row">
                <label class="setting-label">{{ $t('@76872:Push完成自动关闭') }}
                  <el-tooltip :content="$t('@76872:推送成功后自动关闭进度弹窗')" placement="top" :show-after="200">
                    <el-icon class="qmark"><InfoFilled /></el-icon>
                  </el-tooltip>
                </label>
                <el-switch v-model="configStore.autoClosePushModal" />
              </div>
              <div class="setting-row">
                <label class="setting-label">{{ $t('@76872:推送前拉取更新') }}
                  <el-tooltip :content="$t('@76872:推送前自动拉取远程更新，有冲突则停止推送')" placement="top" :show-after="200">
                    <el-icon class="qmark"><InfoFilled /></el-icon>
                  </el-tooltip>
                </label>
                <el-switch v-model="configStore.pullBeforePush" />
              </div>
              <div class="setting-row">
                <label class="setting-label">{{ $t('@76872:自动填充默认提交信息') }}
                  <el-tooltip :content="$t('@76872:打开页面或提交完成后自动填充默认提交信息')" placement="top" :show-after="200">
                    <el-icon class="qmark"><InfoFilled /></el-icon>
                  </el-tooltip>
                </label>
                <el-switch v-model="configStore.autoSetDefaultMessage" />
              </div>
            </div>
          </div>
        </div>

        <!-- 编辑配置 JSON 面板 -->
        <div v-show="activeTab === 'config'" class="settings-panel config-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:编辑当前项目的配置文件') }}</p>
                <p class="info-desc">{{ $t('@42BB9:直接编辑 JSON，支持所有配置项') }}</p>
              </div>
            </div>
          </div>
          <p class="settings-lifetime-note">{{ $t('@42BB9:标注「实时生效」或开关类选项按原逻辑生效，其余表单修改需点击底部「保存」后生效') }}</p>
          <div class="config-json-editor-wrap">
            <el-input
              v-model="configEditorText"
              type="textarea"
              spellcheck="false"
              autocomplete="off"
              :placeholder="$t('@42BB9:加载中...')"
              class="config-json-editor"
            />
          </div>
          <div class="config-panel-actions">
            <button type="button" class="dialog-cancel-btn system-config-btn" @click="openSystemConfigFile">
              {{ $t('@42BB9:打开系统配置文件') }}
            </button>
          </div>
        </div>

        <!-- 编辑器设置面板 -->
        <div v-show="activeTab === 'editor'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:编辑器设置') }}</p>
                <p class="info-desc">{{ $t('@42BB9:自定义编辑器行为') }}</p>
              </div>
            </div>
          </div>
          <p class="settings-lifetime-note">{{ $t('@42BB9:标注「实时生效」或开关类选项按原逻辑生效，其余表单修改需点击底部「保存」后生效') }}</p>
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:文件编辑') }}</span>
            </div>
            <div class="settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:自动保存') }}</label>
                <el-switch v-model="tempEditorAutoSave" />
              </div>
              <div class="setting-row setting-row--hint" v-if="tempEditorAutoSave">
                <span class="setting-hint">{{ $t('@42BB9:失去焦点时自动保存当前文件') }}</span>
              </div>
            </div>
          </div>
          <div class="settings-section">
            <div class="section-title">
              <span>{{ $t('@42BB9:文件树') }}</span>
            </div>
            <div class="settings-grid">
              <div class="setting-row">
                <label class="setting-label">{{ $t('@42BB9:自动刷新') }}</label>
                <el-switch v-model="tempFileTreeAutoRefresh" />
              </div>
              <div class="setting-row setting-row--hint" v-if="tempFileTreeAutoRefresh">
                <span class="setting-hint">{{ $t('@42BB9:定时刷新左侧文件树') }}</span>
              </div>
            </div>
          </div>
        </div>

        <!-- 记忆库面板：浏览 / 展开看正文 / 单条与批量删除。
             没有需要「保存」的设置项（全是即时操作），所以刻意不给 hasChanges 加分支 ——
             那样 footer 的「保存设置」按钮天然不出现（v-if="hasChanges"），行为是对的。
             v-show 是本文件所有 panel 的既有约定；数据靠 onClickMemoryTab 懒加载。 -->
        <div v-show="activeTab === 'memory'" class="settings-panel">
          <div class="info-section">
            <div class="info-card">
              <div class="info-content">
                <p class="info-title">{{ $t('@42BB9:跨轮记忆') }}</p>
                <p class="info-desc">
                  {{ $t('@42BB9:智能体在派发任务时会把这里当成"经验库"：开工前查、收尾时按四问自检记一条。') }}
                </p>
              </div>
            </div>
          </div>
          <MemoryPanel ref="memoryPanelRef" />
        </div>
      </div>
    </div>
    
    <template #footer v-if="activeTab !== 'commit'">
      <div class="user-settings-footer">
        <div></div>
        <div class="footer-actions">
          <button type="button" class="dialog-cancel-btn" @click="closeDialogImmediately" :disabled="isLoading">
            {{ hasChanges ? $t('@42BB9:取消') : $t('@42BB9:关闭') }}
          </button>
          <span v-if="hasUnsavedFormChanges && hasChanges" class="footer-unsaved-hint">
            {{ $t('@42BB9:有未保存的修改') }}
          </span>
          <button v-if="hasChanges" type="button" class="dialog-confirm-btn" @click="handleSave" :disabled="isLoading">
            <el-icon><Check /></el-icon>
            <span>{{ activeTab === 'config' ? $t('@42BB9:保存配置') : $t('@42BB9:保存设置') }}</span>
          </button>
        </div>
      </div>
    </template>
  </CommonDialog>
</template>

<script setup lang="ts">
import { $t } from '@/lang/static'
import { ref, watch, computed, nextTick, onBeforeUnmount } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { Check, Info as InfoFilled } from 'kubai-icons-vue/line'
import { createPreview, type PreviewInstance } from 'flowdash-md-preview'
import CommonDialog from './CommonDialog.vue'
import { useGitStore } from '@/stores/gitStore'
import { useLocaleStore } from '@/stores/localeStore'
import ColorThemePicker from './ColorThemePicker.vue'
import type { ColorTheme } from '@/utils/colorTheme'
import { useConfigStore } from '@/stores/configStore'
import { useToolsStore, type ToolId } from '@/stores/toolsStore'
import { TASK_EXECUTOR_OPTIONS, taskExecutorName, type TaskExecutorId } from '@/utils/taskExecutor'
import { useTaskExecutorSelection } from '@/composables/useTaskExecutorSelection'
import DispatchSettings from './DispatchSettings.vue'
import { hasUnsavedSettingsChanges, type SettingsDirtySnapshot } from './settingsDirty'
import { AGENT_PRESET_SCOPES, builtinPresetsForScope, newAgentPresetId, type AgentPresetPrompt, type AgentPresetsByView } from '@/utils/agentPresets'
import { DARK_TILE_ICON_IDS, TOOL_DISPLAY_NAMES } from '@/composables/useDirectoryOpenActions'
import {
  notificationPermission,
  requestNotificationPermission,
  type NotifyPermission
} from '@/utils/taskNotify'
import TaskExecutorIcon from './TaskExecutorIcon.vue'
import MemoryPanel from './MemoryPanel.vue'
import SvgIcon from './SvgIcon/index.vue'
import { type SupportLocale } from '@/locales'
import { SavedModelList } from 'ai-model-form/client'
import 'ai-model-form/dist/ai-model-form.css'
import { MARKDOWN_THEME_OPTIONS } from '@/utils/markdownTheme'
import { useThemeObserver } from '@/composables/useThemeObserver'
import {
  DEFAULT_REPORT_INTERVAL_MS,
  REPORT_INTERVAL_OPTIONS_MS,
  normalizeReportInterval,
  reportIntervalLabelKey,
  reportIntervalLabelParams,
} from '@/utils/progressReport'
import { WEB_SEARCH_PROVIDERS } from '@/utils/webSearchProviders'

const gitStore = useGitStore()
const localeStore = useLocaleStore()
const configStore = useConfigStore()
const toolsStore = useToolsStore()
const {
  active: activeExecutor,
  availability,
  choose: chooseExecutor,
  priority: dispatchPriority,
  hasPriority,
  dispatchTarget,
  executorModelText,
  executorModelTitle,
} = useTaskExecutorSelection()
const dispatchPanelRef = ref<HTMLElement | null>(null)
const tasksSubTab = ref<'execution' | 'dispatch' | 'prompts'>('execution')
const aiModelsSubTab = ref<'models' | 'services'>('models')
const priorityChain = computed(() => dispatchPriority.value.map(id => taskExecutorName(id)).join(' → '))
const dispatchTargetName = computed(() => taskExecutorName(dispatchTarget.value))

/** 空串/未探测到（含历史「未在配置中指定」占位）不渲染模型名后缀 */
function executorModelSuffix(id: TaskExecutorId): string {
  const text = executorModelText(id)
  return text === $t('@42BB9:未在配置中指定') ? '' : text
}

function onChooseExecutor(id: unknown) {
  const matched = TASK_EXECUTOR_OPTIONS.find(opt => opt.id === id)
  if (matched) chooseExecutor(matched.id)
}

function onClickTasksTab() {
  if (activeTab.value !== 'tasks') tasksSubTab.value = 'execution'
  activeTab.value = 'tasks'
}

async function goToDispatchSettings() {
  activeTab.value = 'tasks'
  tasksSubTab.value = 'dispatch'
  await nextTick()
  const panel = dispatchPanelRef.value
  if (!panel) return
  panel.scrollIntoView({ block: 'start', behavior: 'smooth' })
  panel.focus({ preventScroll: true })
}

/** 顶栏工具图标的勾选项（顺序 = 顶栏渲染顺序；claude 在顶栏是单独带右键菜单渲染的） */
const HEADER_TOOL_IDS: ToolId[] = ['vscode', 'claude', 'codex', 'opencode', 'codebuddy', 'pi', 'codearts', 'qoder', 'mcode', 'kimi', 'zcode', 'dsh']
/** 各工具在 sprite 里的图标名：除 claude 外都与 tool id 同名，claude 用 -color 后缀的彩色版 */
const HEADER_TOOL_ICONS: Record<ToolId, string> = {
  vscode: 'vscode',
  claude: 'claudecode-color',
  codex: 'codex',
  opencode: 'opencode',
  codebuddy: 'codebuddy',
  pi: 'pi',
  codearts: 'codearts',
  qoder: 'qoder',
  mcode: 'mcode',
  kimi: 'kimi',
  zcode: 'zcode',
  dsh: 'dsh',
}
const headerToolOptions = HEADER_TOOL_IDS.map((id) => ({
  id,
  name: TOOL_DISPLAY_NAMES[id],
  icon: HEADER_TOOL_ICONS[id],
}))

function isHeaderToolVisible(id: ToolId): boolean {
  return !configStore.ui.headerToolsHidden.includes(id)
}

/** 取消勾选 = 该工具收进顶栏右侧「更多」菜单；写新数组以触发 configStore 的落盘 watch */
function toggleHeaderTool(id: ToolId, show: boolean) {
  const next = new Set(configStore.ui.headerToolsHidden)
  if (show) next.delete(id)
  else next.add(id)
  configStore.ui.headerToolsHidden = [...next]
}

// ---------------- Markdown 预览主题（全应用唯一） ----------------
/** 可选主题（含小色块），直接来自 flowdash-md-preview 的预设表 */
const markdownThemeOptions = MARKDOWN_THEME_OPTIONS

/** 切换主题：写进 configStore（内部负责注入 CSS + 落盘）。
 *  右侧预览卡片跟着会切过去（下拉收起 → 悬停态清掉 → 卡片显示新的生效主题）。 */
async function onMarkdownThemeChange(value: string) {
  await configStore.setMarkdownTheme(value)
}

export type SettingsTab = 'general' | 'tasks' | 'ai-models' | 'git' | 'commit' | 'config' | 'editor' | 'memory'

const props = defineProps<{
  modelValue: boolean
  /** 打开 dialog 时自动跳转到指定 tab（用于 footer / 头部的快捷入口） */
  initialTab?: SettingsTab
}>()

const emit = defineEmits<{
  'update:modelValue': [value: boolean]
}>()

const visible = ref(false)
const isLoading = ref(false)
const activeTab = ref<SettingsTab>('general')

// 通用设置
const tempColorTheme = ref<ColorTheme>(configStore.ui.colorTheme)
const tempTheme = ref<'light' | 'dark' | 'auto'>('light')
const tempLocale = ref<SupportLocale>('zh-CN')
// 启动端口策略（全局草稿，随「保存设置」保存；下次启动 g ui 生效）
const tempStartupPortMode = ref<'sequential' | 'random'>('sequential')
const tempStartupPortMin = ref(4000)
const tempStartupPortMax = ref(6000)

// 任务/对话结束提示的三个通道开关（全局）。**平级且互相独立** —— 三者之间没有从属
// 关系，各存各的键（notifyPageOnTaskDone / notifyBrowserOnTaskDone / notifySoundOnTaskDone），
// 改一个绝不顺带改动另一个。默认值见 configStore（页面提示 + 提示音开，浏览器通知关）。
const tempNotifyPageOnTaskDone = ref(true)
const tempNotifyBrowserOnTaskDone = ref(false)
const tempNotifySoundOnTaskDone = ref(true)
// Worktree 隔离全局总开关（默认开）：关掉后所有任务直接在项目目录执行
const tempWorktreeIsolation = ref(true)
// 只读镜像，用来在开关下方如实展示"系统通知到底能不能发出去"：
// 权限已拒 / 环境不支持时，光看开关是不知道的，用户会以为开了却没动静。
const notifyPermissionState = ref<NotifyPermission>('default')

// 进度报告间隔（主 Agent 自动汇报的周期，毫秒；0 = 关闭）。
// 值**不住 config.json**：服务端 orchestrator.json 是唯一权威（右栏控制台那个下拉
// 轮询读的、自动定时器用的都是它），设置这里只是同一份值的另一个入口。
// 打开时读、改动即时 POST 回去 —— 与「AI 智能体运行时」几个输入框同一套交互。
const tempReportIntervalMs = ref<number>(DEFAULT_REPORT_INTERVAL_MS)
const savingReportInterval = ref(false)

// 联网搜索（web_search / web_fetch 工具，全局配置、跨项目共享）。
// 交互与「AI 智能体运行时」一致：改完即时保存，没有单独的"保存"按钮。
// 开关/下拉在 change 时提交；Key / 代理输入框在 el-input 的 change（失焦或回车）时提交，
// 避免每敲一个字符就写盘一次。绑定直接落在 configStore.webSearch 上（Pinia 的响应式 state）。
const webSearchProviders = WEB_SEARCH_PROVIDERS
const savingWebSearch = ref(false)

async function persistWebSearch() {
  if (savingWebSearch.value) return
  savingWebSearch.value = true
  try {
    await configStore.saveWebSearchSettings({
      enabled: configStore.webSearch.enabled,
      provider: configStore.webSearch.provider,
      apiKeys: { ...configStore.webSearch.apiKeys },
      baseUrls: { ...configStore.webSearch.baseUrls },
      proxy: configStore.webSearch.proxy,
    })
  } finally {
    savingWebSearch.value = false
  }
}

// 编辑器设置
const tempEditorAutoSave = ref(false)
// 文件树自动刷新:文件空间左侧资源管理器是否定时静默刷新(捕获编辑器/外部工具改动)
const tempFileTreeAutoRefresh = ref(true)

// AI 模型配置：列表直接用 ai-model-form 包的 SavedModelList（与 demo 同款 UI），
// logo / 连通性状态 / 额度 / 导入导出 / 复制 / 自动切换等渲染都在组件内部，
// 数据由服务端 routes/aiModelStore.js 落到 config.json（不依赖包中间件的内存清单）。
// 主题取**实际渲染中**的主题（data-theme），不是 configStore.theme —— 后者为 'auto' 时
// 按系统走，单色 logo 会挑错目录。
const { theme: settingsTheme } = useThemeObserver()

// 自动选择可用模型：组件把开关状态记在 localStorage（key = ai-model-form-auto-select:<apiBase>）。
// 约定默认开启：首次进入（键不存在）先写入 '1'，之后尊重用户手动关闭（'0'）。
const AI_AUTO_SELECT_STORAGE_KEY = 'ai-model-form-auto-select:/api/ai-model'
function ensureAutoSelectDefaultOn() {
  try {
    if (localStorage.getItem(AI_AUTO_SELECT_STORAGE_KEY) === null) {
      localStorage.setItem(AI_AUTO_SELECT_STORAGE_KEY, '1')
    }
  } catch { /* 无痕模式等写不进去：按组件自身默认（关）运行 */ }
}
ensureAutoSelectDefaultOn()

/** 组件里的增删改 / 导入 / 设默认都会直接写 config.json；刷新 store 让顶栏、底栏的默认模型标签同步 */
async function handleSavedModelsChanged() {
  try {
    await configStore.loadConfig(true)
  } catch { /* 刷新失败不影响列表本身（组件已拿到最新数据） */ }
}

/** 自动切换默认模型后给一条提示（组件只发事件，不弹 toast） */
function handleAutoSwitchNotice(payload: { to?: { displayName?: string; modelName?: string } }) {
  const name = payload?.to?.displayName || payload?.to?.modelName || ''
  if (!name) return
  void handleSavedModelsChanged()
  ElMessage.success($t('@42BB9:默认模型不可用，已自动切换到 {name}', { name }))
}

// ===== 模型温度（temperature）=====
// 口径与后端 src/utils/modelTemperature.js 一致：
//   · 默认不传（enabled=false）→ 请求体里不带 temperature 字段，用供应商默认；
//   · 打开开关 → 发送，默认 1，可填 0~2；
//   · kimi-k3.2-flash 只接受 1：锁死显示 1、不可修改（保存时后端也会强制写成 1）。
// 存储：config.json 的 models[] 每条上的 temperature 字段（没这个字段 = 不传）。
const TEMPERATURE_LOCKED_MODEL = 'kimi-k3.2-flash'
const TEMPERATURE_DEFAULT = 1
const TEMPERATURE_MIN = 0
const TEMPERATURE_MAX = 2
interface TemperatureModelRow {
  id: string
  label: string
  model: string
  locked: boolean
  enabled: boolean
  value: number
}
function parseModelTemperature(value: unknown): number | null {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) return null
  return Math.min(TEMPERATURE_MAX, Math.max(TEMPERATURE_MIN, n))
}
const temperatureModelRows = computed<TemperatureModelRow[]>(() =>
  (configStore.models || []).map((m: any) => {
    const model = String(m?.model || '')
    const locked = model.trim().toLowerCase() === TEMPERATURE_LOCKED_MODEL
    const t = parseModelTemperature(m?.temperature)
    return {
      id: String(m?.id || model),
      label: String(m?.name || model || m?.id || ''),
      model,
      locked,
      // 锁死模型永远算「已开启」（省得界面显示成"不传"）
      enabled: locked || t !== null,
      value: locked ? TEMPERATURE_DEFAULT : (t ?? TEMPERATURE_DEFAULT),
    }
  })
)
const savingTemperature = ref(false)
/** 改一条模型的 temperature 并写回（value=null 表示不传，删掉该字段） */
async function persistModelTemperature(modelId: string, value: number | null) {
  if (savingTemperature.value) return
  const updated = (configStore.models || []).map((m: any) => {
    if (String(m?.id || m?.model || '') !== modelId) return { ...m }
    const next = { ...m }
    if (value === null) delete next.temperature
    else next.temperature = value
    return next
  })
  savingTemperature.value = true
  try {
    const ok = await configStore.saveModels(updated as any)
    if (!ok) ElMessage.error($t('@42BB9:保存模型温度失败'))
  } finally {
    savingTemperature.value = false
  }
}
function onTemperatureToggle(row: TemperatureModelRow, ev: Event) {
  if (row.locked) return
  const checked = (ev?.target as HTMLInputElement | null)?.checked === true
  void persistModelTemperature(row.id, checked ? TEMPERATURE_DEFAULT : null)
}
function onTemperatureChange(row: TemperatureModelRow, value: unknown) {
  if (row.locked) return
  const n = parseModelTemperature(value)
  if (n === null) return
  void persistModelTemperature(row.id, n)
}

// ===== 模型中心同步（ai-model-hub）=====
// 配置存 config.json 顶层 modelHub，明文访问密钥不下发；输入框留空表示沿用已保存的密钥。
interface ModelHubSyncState {
  enabled: boolean
  url: string
  apiKeyMasked: string
  hasApiKey: boolean
  lastSyncAt: string
  lastSyncResult: string
}
const hubSync = ref<ModelHubSyncState>({
  enabled: false,
  url: 'https://ai.flowdash.cn',
  apiKeyMasked: '',
  hasApiKey: false,
  lastSyncAt: '',
  lastSyncResult: '',
})
const hubSyncApiKeyInput = ref('')
const hubSyncBusy = ref(false)
// 同步成功后递增，强制重挂载 SavedModelList 以重新拉取模型列表
const hubSyncModelListKey = ref(0)

function applyModelHubView(view: any) {
  if (!view || typeof view !== 'object') return
  hubSync.value = {
    enabled: view.enabled === true,
    url: typeof view.url === 'string' && view.url ? view.url : 'https://ai.flowdash.cn',
    apiKeyMasked: String(view.apiKeyMasked || ''),
    hasApiKey: view.hasApiKey === true,
    lastSyncAt: String(view.lastSyncAt || ''),
    lastSyncResult: String(view.lastSyncResult || ''),
  }
}

async function loadModelHubSettings() {
  try {
    const resp = await fetch('/api/ai-model/hub-sync')
    const data = await resp.json()
    if (data?.ok && data.modelHub) applyModelHubView(data.modelHub)
  } catch { /* 读取失败保持默认值，后续操作会再试 */ }
}

function formatHubSyncTime(iso: string): string {
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return iso
  return new Date(t).toLocaleString()
}

async function refreshModelsAfterHubSync() {
  hubSyncModelListKey.value += 1
  try { await configStore.loadConfig(true) } catch { /* 刷新失败不影响已同步的模型列表 */ }
}

async function saveModelHubSettings(options: { forceRun?: boolean } = {}) {
  if (hubSyncBusy.value) return
  hubSyncBusy.value = true
  try {
    const payload: Record<string, unknown> = {
      enabled: hubSync.value.enabled === true,
      url: hubSync.value.url,
    }
    const key = hubSyncApiKeyInput.value.trim()
    if (key) payload.apiKey = key

    const resp = await fetch('/api/ai-model/hub-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    })
    const data = await resp.json().catch(() => null)
    if (!resp.ok || !data?.ok) {
      ElMessage.error($t('@42BB9:保存模型中心设置失败：{msg}', { msg: data?.message || `HTTP ${resp.status}` }))
      return
    }
    hubSyncApiKeyInput.value = ''
    applyModelHubView(data.modelHub)
    let sync = data.sync
    if (options.forceRun && !sync) {
      // 开关关闭时保存不会自动同步：手动「立即同步」再调 /run 强制拉一次
      const runResp = await fetch('/api/ai-model/hub-sync/run', { method: 'POST' })
      const runData = await runResp.json().catch(() => null)
      if (runData?.modelHub) applyModelHubView(runData.modelHub)
      sync = runData || { ok: false, message: `HTTP ${runResp.status}` }
    }
    if (!sync) {
      ElMessage.success($t('@42BB9:模型中心设置已保存'))
      return
    }
    if (sync.ok) {
      await refreshModelsAfterHubSync()
      ElMessage.success($t('@42BB9:同步完成：拉取 {synced} 个，移除 {removed} 个，保留本地 {keptLocal} 个', {
        synced: Number(sync.synced) || 0,
        removed: Number(sync.removed) || 0,
        keptLocal: Number(sync.keptLocal) || 0,
      }))
    } else {
      ElMessage.error($t('@42BB9:同步失败：{msg}', { msg: sync.message || $t('@42BB9:未知错误') }))
    }
  } catch (err) {
    ElMessage.error($t('@42BB9:保存模型中心设置失败：{msg}', { msg: (err as Error).message }))
  } finally {
    hubSyncBusy.value = false
  }
}

function handleHubSyncToggle() { void saveModelHubSettings() }
function handleHubSyncFieldChange() { void saveModelHubSettings() }
function handleHubSyncKeyChange() {
  if (hubSyncApiKeyInput.value.trim()) void saveModelHubSettings()
}
function handleHubSyncNow() { void saveModelHubSettings({ forceRun: true }) }

// AI 智能体运行时（全局设置，立即持久化，与模型列表一样不走"保存"按钮）
const aiMaxToolIterationsInput = ref(1000)
// 首屏兜底值，必须与 src/cli/ai/context.js 的 REQUEST_DEFAULT_MAX_TOKENS 一致（800,000）——
// 配置到达前先把输入框填上这个数，避免闪现 0 再跳变。
const aiMaxRequestTokensInput = ref(800000)
// 思考 / 工具 / 正文是否合并展示（全局设置，与上面两项同一套"即时保存"交互）
const aiMergeTurnTimelineInput = ref(true)
const savingAiSettings = ref(false)

async function handleAiMaxToolIterationsChange(value: number | undefined) {
  const next = Number(value)
  // 输入框被清空/输入非法时不发请求，直接回滚成当前生效值
  if (!Number.isFinite(next) || next <= 0) {
    aiMaxToolIterationsInput.value = configStore.aiMaxToolIterations
    return
  }
  if (next === configStore.aiMaxToolIterations) return

  savingAiSettings.value = true
  try {
    const ok = await configStore.saveAiSettings({ aiMaxToolIterations: next })
    // 后端会把越界值夹取到合法区间，成功后以 store 回写后的值为准，避免输入框与磁盘不一致
    aiMaxToolIterationsInput.value = configStore.aiMaxToolIterations
    if (ok) ElMessage.success($t('@42BB9:已保存'))
  } finally {
    savingAiSettings.value = false
  }
}

// 单轮请求上下文上限（字符）。越界夹取到 [20,000, 1,000,000] 由后端负责，
// 前端只发意图、以回执为准 —— 与工具调用上限同一套交互。
async function handleAiMaxRequestCharsChange(value: number | undefined) {
  const next = Number(value)
  if (!Number.isFinite(next) || next <= 0) {
    aiMaxRequestTokensInput.value = configStore.aiMaxRequestTokens
    return
  }
  if (next === configStore.aiMaxRequestTokens) return

  savingAiSettings.value = true
  try {
    const ok = await configStore.saveAiSettings({ aiMaxRequestTokens: next })
    aiMaxRequestTokensInput.value = configStore.aiMaxRequestTokens
    if (ok) ElMessage.success($t('@42BB9:已保存'))
  } finally {
    savingAiSettings.value = false
  }
}

// 时间线合并开关：切换即保存，以 store 回写后的值为准（后端只收布尔值）
async function handleAiMergeTurnTimelineChange(value: boolean | string | number) {
  const next = value === true
  if (next === configStore.aiMergeTurnTimeline) return

  savingAiSettings.value = true
  try {
    const ok = await configStore.saveAiSettings({ aiMergeTurnTimeline: next })
    aiMergeTurnTimelineInput.value = configStore.aiMergeTurnTimeline
    if (ok) ElMessage.success($t('@42BB9:已保存'))
  } finally {
    savingAiSettings.value = false
  }
}

/**
 * 打开设置弹窗时读服务端当前的报告间隔。
 *
 * 读整份 orchestrator 状态而不是单开一个 GET：这个接口本来就在被右栏 5s 轮询，
 * 多一个入口不会多一份口径；读失败不弹错（保持默认值），别为这一个数字
 * 打断用户改别的设置。
 */
async function loadReportInterval() {
  try {
    const res = await fetch('/api/workbench/orchestrator', { cache: 'no-store' }).then(r => r.json())
    if (res?.success) {
      tempReportIntervalMs.value = normalizeReportInterval(res.reportIntervalMs)
    }
  } catch {
    // 读不到就留着兜底默认值：下一次轮询/手动改都会纠正过来
  }
}

/**
 * 改报告间隔：即时保存到服务端。
 *
 * 为什么不是草稿模式：间隔是"服务端定时器下一刻就按它跑"的活设置，也是右栏
 * 控制台下拉正在显示的值。攒到「保存设置」再提交的话，弹窗开着的那段时间里
 * 控制台仍按旧间隔跑，用户会以为改了没生效。
 *
 * 以回执为准（res.reportIntervalMs 过了服务端白名单归一），不回写请求值 ——
 * 与 useOrchestrator.setReportInterval 同一套口径。
 */
async function onReportIntervalChange(value: number) {
  const next = normalizeReportInterval(value)
  if (next === tempReportIntervalMs.value) return
  savingReportInterval.value = true
  try {
    const res = await fetch('/api/workbench/orchestrator/report-interval', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ intervalMs: next }),
    }).then(r => r.json())
    if (!res?.success) {
      ElMessage.error($t('@42BB9:保存失败'))
      return
    }
    tempReportIntervalMs.value = normalizeReportInterval(res.reportIntervalMs)
    ElMessage.success($t('@42BB9:已保存'))
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    savingReportInterval.value = false
  }
}

// ── 预设提示词（智能体视图欢迎页的快捷卡片）──────────────────
// **按板块分开配**：'' 是「通用」（所有板块的兜底），其余键是各板块自己的那一套
// （数据在 config.json 的 agentPresetPrompts / agentPresetPromptsByView）。
// 编辑走**草稿模式**（与「通用设置」「Git 设置」同一套交互）：改动先落 presetDrafts，
// footer 的「保存设置」按 hasChanges 出现，保存时全量提交；
// 「恢复默认」是例外 —— 它是个明确动作，点了立即把**当前板块**恢复成内置并重置它的草稿。
// 条数上限与后端 src/config.js 的 AGENT_PRESET_PROMPTS_MAX 保持一致。
const PRESET_MAX = 12
/** 当前编辑的作用域：'' = 通用，其余 = 板块 id */
const presetScope = ref('')
/** 欢迎页快捷提示词来源草稿：'default'（预设提示词）| 'ai'（Agent 按最近对话生成） */
const presetModeDraft = ref<'default' | 'ai'>('default')
/** 各作用域的草稿（键同 presetScope）。没配过的作用域，草稿 = 那一套内置文案 */
const presetDrafts = ref<Record<string, AgentPresetPrompt[]>>({})

/** 某个作用域已保存的自定义；没配过 → 空数组 */
function savedPresetsFor(scope: string): AgentPresetPrompt[] {
  if (!scope) return configStore.agentPresetPrompts || []
  return configStore.agentPresetPromptsByView?.[scope] || []
}

/** 某个作用域当前"生效"的内容：自定义优先，否则内置 —— 设置面板拿它当编辑起点 */
function effectivePresetsFor(scope: string): AgentPresetPrompt[] {
  const saved = savedPresetsFor(scope)
  return saved.length > 0 ? saved : builtinPresetsForScope(scope)
}

/** 用当前生效值重置**全部**作用域的草稿（打开弹窗 / 保存成功后各一次） */
function initPresetDraft() {
  const drafts: Record<string, AgentPresetPrompt[]> = {}
  for (const { id } of AGENT_PRESET_SCOPES) {
    drafts[id] = effectivePresetsFor(id).map(x => ({ ...x }))
  }
  presetDrafts.value = drafts
  presetModeDraft.value = configStore.agentPresetMode === 'ai' ? 'ai' : 'default'
}

const presetDraft = computed<AgentPresetPrompt[]>(() => presetDrafts.value[presetScope.value] || [])
/** 作用域的显示名。模板里当函数调用（切语言时跟着重渲染），别缓存成 computed */
function scopeLabel(id: string): string {
  const found = AGENT_PRESET_SCOPES.find(s => s.id === id)
  return found ? $t(found.labelKey) : id
}
/** 当前作用域是不是"用户自定义过"（false = 正在编辑内置文案） */
const presetScopeIsCustom = computed(() => savedPresetsFor(presetScope.value).length > 0)

/** 草稿 vs 当前生效值（自定义或内置）—— 有差异 footer 才出现「保存设置」 */
const presetDirty = computed(() =>
  presetModeDraft.value !== (configStore.agentPresetMode === 'ai' ? 'ai' : 'default')
  || AGENT_PRESET_SCOPES.some(({ id }) =>
    JSON.stringify(presetDrafts.value[id] || []) !== JSON.stringify(effectivePresetsFor(id))
  )
)

function addPreset() {
  const list = presetDrafts.value[presetScope.value]
  if (!list || list.length >= PRESET_MAX) return
  list.push({ id: newAgentPresetId(), label: '', prompt: '' })
}

function removePreset(idx: number) {
  presetDrafts.value[presetScope.value]?.splice(idx, 1)
}

function movePreset(idx: number, delta: number) {
  const list = presetDrafts.value[presetScope.value]
  if (!list) return
  const next = idx + delta
  if (next < 0 || next >= list.length) return
  // splice 出再插回：Vue 会按 key 复用节点，输入框焦点/光标都不丢
  const [item] = list.splice(idx, 1)
  list.splice(next, 0, item)
}

/**
 * 把草稿拼成提交载荷。
 *
 * 只提交**和内置文案不一样**的作用域：没动过的作用域不该被快照成自定义 ——
 * 那会让它不再跟随内置文案更新，也不再跟随界面语言切换。
 * 拼出来的形状就是磁盘形状（通用是数组，板块是对象；没自定义的板块连键都不出现）。
 */
function buildPresetsPayload(): { agentPresetPrompts: AgentPresetPrompt[]; agentPresetPromptsByView: AgentPresetsByView } {
  let globalPresets: AgentPresetPrompt[] = []
  const byView: AgentPresetsByView = {}
  for (const { id } of AGENT_PRESET_SCOPES) {
    const draft = (presetDrafts.value[id] || []).map(x => ({ id: x.id, label: x.label.trim(), prompt: x.prompt.trim() }))
    if (JSON.stringify(draft) === JSON.stringify(builtinPresetsForScope(id))) continue
    if (!id) globalPresets = draft
    else byView[id] = draft
  }
  return { agentPresetPrompts: globalPresets, agentPresetPromptsByView: byView }
}

/** 某个作用域恢复成内置：通用 → 存空数组；板块 → 去掉那个键（= 继承通用那套） */
async function handleResetPresets() {
  const scope = presetScope.value
  if (!scope) {
    const ok = await configStore.saveAiSettings({ agentPresetPrompts: [] })
    if (!ok) return
  } else {
    const next = { ...(configStore.agentPresetPromptsByView || {}) }
    delete next[scope]
    const ok = await configStore.saveAiSettings({ agentPresetPromptsByView: next })
    if (!ok) return
  }
  // 只重置当前作用域的草稿：别的板块可能改了一半，别一起丢掉
  presetDrafts.value = {
    ...presetDrafts.value,
    [scope]: builtinPresetsForScope(scope).map(x => ({ ...x }))
  }
  ElMessage.success($t('@42BB9:已恢复为内置预设'))
}

const currentProjectName = computed(() => {
  const path = configStore.currentDirectory.replace(/[\\/]+$/, '')
  return path.split(/[\\/]/).pop() || path
})

function handleAiDiffSummaryEnabledChange(value: string | number | boolean) {
  void configStore.setAiDiffSummaryEnabled(value === true)
}

const dirtyBaselineVersion = ref(0)

const generalDirty = computed(() =>
  tempColorTheme.value !== initColorTheme ||
  tempTheme.value !== initTheme ||
  tempLocale.value !== initLocale ||
  tempStartupPortMode.value !== initStartupPortMode ||
  tempStartupPortMin.value !== initStartupPortMin ||
  tempStartupPortMax.value !== initStartupPortMax
)

const tasksDirty = computed(() =>
  tempWorktreeIsolation.value !== initWorktreeIsolation ||
  tempNotifyPageOnTaskDone.value !== initNotifyPageOnTaskDone ||
  tempNotifyBrowserOnTaskDone.value !== initNotifyBrowserOnTaskDone ||
  tempNotifySoundOnTaskDone.value !== initNotifySoundOnTaskDone ||
  presetDirty.value
)

const gitDirty = computed(() =>
  tempUserName.value !== initUserName ||
  tempUserEmail.value !== initUserEmail ||
  cfgAutoSetupRemote.value !== initAutoSetupRemote ||
  cfgPullRebase.value !== initPullRebase ||
  cfgFetchPrune.value !== initFetchPrune ||
  cfgCoreAutoCrlf.value !== initCoreAutoCrlf ||
  (cfgInitDefaultBranch.value || '').trim() !== initInitDefaultBranch
)

const editorDirty = computed(() =>
  tempEditorAutoSave.value !== configStore.ui.editorAutoSave ||
  tempFileTreeAutoRefresh.value !== configStore.ui.fileTreeAutoRefresh
)

const hasChanges = computed(() => {
  if (activeTab.value === 'config') return true
  if (activeTab.value === 'general') return generalDirty.value
  if (activeTab.value === 'tasks') return tasksDirty.value
  if (activeTab.value === 'git') return gitDirty.value
  if (activeTab.value === 'editor') return editorDirty.value
  return false
})

/** 当前弹窗表单草稿（只汇总需要点底部「保存」才落盘的项；即时保存的控件不进这里） */
function currentSettingsSnapshot(): SettingsDirtySnapshot {
  return {
    theme: tempTheme.value,
    colorTheme: String(tempColorTheme.value),
    locale: tempLocale.value,
    startupPortMode: tempStartupPortMode.value,
    startupPortMin: tempStartupPortMin.value,
    startupPortMax: tempStartupPortMax.value,
    worktreeIsolation: tempWorktreeIsolation.value,
    notifyPageOnTaskDone: tempNotifyPageOnTaskDone.value,
    notifyBrowserOnTaskDone: tempNotifyBrowserOnTaskDone.value,
    notifySoundOnTaskDone: tempNotifySoundOnTaskDone.value,
    userName: tempUserName.value,
    userEmail: tempUserEmail.value,
    autoSetupRemote: cfgAutoSetupRemote.value,
    pullRebase: cfgPullRebase.value,
    fetchPrune: cfgFetchPrune.value,
    coreAutoCrlf: cfgCoreAutoCrlf.value,
    initDefaultBranch: (cfgInitDefaultBranch.value || '').trim(),
    editorAutoSave: tempEditorAutoSave.value,
    fileTreeAutoRefresh: tempFileTreeAutoRefresh.value,
  }
}

/** 打开弹窗 / 保存成功时的基线 */
function baselineSettingsSnapshot(): SettingsDirtySnapshot {
  return {
    theme: initTheme,
    colorTheme: String(initColorTheme),
    locale: initLocale,
    startupPortMode: initStartupPortMode,
    startupPortMin: initStartupPortMin,
    startupPortMax: initStartupPortMax,
    worktreeIsolation: initWorktreeIsolation,
    notifyPageOnTaskDone: initNotifyPageOnTaskDone,
    notifyBrowserOnTaskDone: initNotifyBrowserOnTaskDone,
    notifySoundOnTaskDone: initNotifySoundOnTaskDone,
    userName: initUserName,
    userEmail: initUserEmail,
    autoSetupRemote: initAutoSetupRemote,
    pullRebase: initPullRebase,
    fetchPrune: initFetchPrune,
    coreAutoCrlf: initCoreAutoCrlf,
    initDefaultBranch: initInitDefaultBranch,
    editorAutoSave: configStore.ui.editorAutoSave,
    fileTreeAutoRefresh: configStore.ui.fileTreeAutoRefresh,
  }
}

const hasUnsavedFormChanges = computed(() => {
  // 基线是普通 let 变量，靠版本号把「保存后基线更新」这件事通知给 computed
  void dirtyBaselineVersion.value
  return hasUnsavedSettingsChanges(
    currentSettingsSnapshot(),
    baselineSettingsSnapshot(),
    presetDirty.value || configEditorDirty.value
  )
})

// Git 设置
const tempUserName = ref('')
const tempUserEmail = ref('')

// 配置编辑器
const configEditorText = ref('')
const configEditorInitialText = ref('')
const configEditorSaving = ref(false)
const configEditorDirty = computed(() => configEditorText.value !== configEditorInitialText.value)

// 常用全局 Git 配置
const cfgAutoSetupRemote = ref(false)
const cfgPullRebase = ref<'false' | 'true' | 'merges'>('false')
const cfgFetchPrune = ref(false)
const cfgCoreAutoCrlf = ref<'true' | 'input' | 'false'>('true')
const cfgInitDefaultBranch = ref('main')

// ===== 提交设置（由 configStore 统一管理，实时持久化） =====
// commitIsStandard → configStore.isStandardCommit
// commitSkipHooks → configStore.skipHooks
// commitAutoQuickPush → configStore.autoQuickPushOnEnter

// 初始值（用于仅保存变更项）
let initUserName = ''
let initUserEmail = ''
let initAutoSetupRemote = false
let initPullRebase: 'false' | 'true' | 'merges' = 'false'
let initFetchPrune = false
let initCoreAutoCrlf: 'true' | 'input' | 'false' = 'true'
let initInitDefaultBranch = 'main'
let initColorTheme = tempColorTheme.value
let initTheme: 'light' | 'dark' | 'auto' = 'light'
let initLocale: SupportLocale = 'zh-CN'
let initStartupPortMode: 'sequential' | 'random' = 'sequential'
let initStartupPortMin = 4000
let initStartupPortMax = 6000
let initNotifyPageOnTaskDone = true
let initNotifyBrowserOnTaskDone = false
let initNotifySoundOnTaskDone = true
let initWorktreeIsolation = true

// 同步 v-model
watch(() => props.modelValue, async (val) => {
  visible.value = val
  if (val) {
    // 组件（SavedModelList）挂载时会读这个键决定自动选择开关；首开默认开启
    ensureAutoSelectDefaultOn()
    // 打开时先强制刷新一次配置:
    // 另一个 g ui 实例(独立进程)改过的全局配置(AI 模型/主题等),
    // 本页面 configStore 里还是启动时的旧快照,不刷新就看不到对方的修改。
    await configStore.loadConfig(true)
    void loadModelHubSettings()

    // 执行器模型同理强制重探：用户很可能刚改过 CLI 配置文件就想回来确认生效，
    // 走 TTL 缓存会显示改之前的模型名（那正是"看不到"的老问题）
    void toolsStore.fetchExecutorModels(true)

    // 打开时加载数据
    tempUserName.value = gitStore.userName
    tempUserEmail.value = gitStore.userEmail
    configEditorText.value = '' // 延迟加载，点击 tab 时才加载
    configEditorInitialText.value = ''

    // 加载通用设置
    tempTheme.value = configStore.theme
    tempColorTheme.value = configStore.ui.colorTheme
    tempLocale.value = configStore.locale
    tempStartupPortMode.value = configStore.startupPortMode
    tempStartupPortMin.value = configStore.startupPortMin
    tempStartupPortMax.value = configStore.startupPortMax
    tempNotifyPageOnTaskDone.value = configStore.notifyPageOnTaskDone
    tempNotifyBrowserOnTaskDone.value = configStore.notifyBrowserOnTaskDone
    tempNotifySoundOnTaskDone.value = configStore.notifySoundOnTaskDone
    tempWorktreeIsolation.value = configStore.worktreeIsolation
    // 每次打开都重读权限：用户可能在浏览器地址栏里改过，或上一次授权弹窗刚被关掉
    notifyPermissionState.value = notificationPermission()
    // 资源管理器右键菜单状态：可能在别的实例里加过/删过，同样每次打开重读
    void loadExplorerMenuStatus()
    // 报告间隔同理：别的实例/控制台可能刚改过，打开时以服务端当前值为准
    void loadReportInterval()
    aiMaxToolIterationsInput.value = configStore.aiMaxToolIterations
    aiMaxRequestTokensInput.value = configStore.aiMaxRequestTokens
    aiMergeTurnTimelineInput.value = configStore.aiMergeTurnTimeline
    // 预设提示词草稿：每次打开都用当前生效值重置 —— 上次「取消」丢弃的编辑
    // 不该残留到下一次打开（这里的 configStore 刚被强制刷新过，拿的是最新盘上值）
    initPresetDraft()
    // 加载编辑器设置
    tempEditorAutoSave.value = configStore.ui.editorAutoSave
    tempFileTreeAutoRefresh.value = configStore.ui.fileTreeAutoRefresh

    // 外部指定了跳转 tab（footer / 头部按钮）→ 切过去
    if (props.initialTab) {
      activeTab.value = props.initialTab
    } else {
      activeTab.value = 'general'
    }
    tasksSubTab.value = 'execution'
    aiModelsSubTab.value = 'models'

    try {
      isLoading.value = true
      await loadGlobalGitConfigs()
    } finally {
      isLoading.value = false
    }

    // 记录初始值
    initUserName = tempUserName.value
    initUserEmail = tempUserEmail.value
    initAutoSetupRemote = cfgAutoSetupRemote.value
    initPullRebase = cfgPullRebase.value
    initFetchPrune = cfgFetchPrune.value
    initCoreAutoCrlf = cfgCoreAutoCrlf.value
    initInitDefaultBranch = cfgInitDefaultBranch.value
    initColorTheme = tempColorTheme.value
    initTheme = tempTheme.value
    initLocale = tempLocale.value
    initStartupPortMode = tempStartupPortMode.value
    initStartupPortMin = tempStartupPortMin.value
    initStartupPortMax = tempStartupPortMax.value
    initNotifyPageOnTaskDone = tempNotifyPageOnTaskDone.value
    initNotifyBrowserOnTaskDone = tempNotifyBrowserOnTaskDone.value
    initNotifySoundOnTaskDone = tempNotifySoundOnTaskDone.value
    initWorktreeIsolation = tempWorktreeIsolation.value
    dirtyBaselineVersion.value += 1
  }
}, { immediate: true })

// 监听 initialTab 变化:支持 dialog 已打开期间外部再触发跳转
// (例:连续点击 footer 不同入口、或者外部编程式调度)
watch(() => props.initialTab, (newTab) => {
  if (newTab && visible.value) {
    activeTab.value = newTab
  }
})

// ---------------- Markdown 预览主题：实时预览卡片 ----------------
// 说明：这一整块必须放在 `visible` 声明之后 —— watch 的取值函数在注册时就会执行一次，
// 放到前面会踩 const 的暂时性死区。

/** 预览卡片里的示例文档：标题 / 正文 / 引用 / 列表 / 代码 / 表格各来一段，
 *  够看清一套主题的配色与排版。文案跟着语言走（中英文字形也是观感的一部分），
 *  markdown 结构留在代码里 —— 整段丢进语言文件会被 vue-i18n 把表格里的 `|`
 *  当成复数分隔符，消息编译失败后 $t 只会吐回原始 key。 */
const mdThemeSample = computed(() => [
  `# ${$t('@42BB9:Markdown 主题预览')}`,
  '',
  $t('@42BB9:这段话用来看主题的正文配色：**加粗**、*斜体*、`行内代码` 与 [链接](https://example.com)。'),
  '',
  `> ${$t('@42BB9:引用块：左侧竖条用的是主题强调色。')}`,
  '',
  `- ${$t('@42BB9:列表项一')}`,
  `- [x] ${$t('@42BB9:已完成的任务')}`,
  `- [ ] ${$t('@42BB9:待办的任务')}`,
  '',
  '```js',
  'const total = items.length * 2',
  '```',
  '',
  '| A | B |',
  '| --- | --- |',
  '| 1 | 2 |',
].join('\n'))

/** 悬停中的主题名（仅预览，不写配置）；空串 = 卡片展示当前生效的那套 */
const mdThemeHovered = ref('')

/** 下拉是否展开。收起后仍会飘来 mouseenter（列表重排/隐藏时浏览器把事件落在光标下的那一项上），
 *  不挡住的话卡片会停在一个用户根本没在看的主题上 */
const mdThemeDropdownOpen = ref(false)

/** 卡片当前展示的主题名：悬停优先，否则用生效值 */
const mdThemePreviewName = computed(() => mdThemeHovered.value || configStore.markdownTheme)

/** 卡片容器（内容由 flowdash-md-preview 的 createPreview 注入） */
const mdThemePreviewRef = ref<HTMLElement | null>(null)

/** createPreview 实例。它的主题 CSS 是按实例作用域注入的
 *  （选择器前缀是一个随机 data 属性，优先级高于全局那套 .md-preview），
 *  所以卡片能显示"非当前"主题，而不会反过来把全应用的预览配色改掉。 */
let mdThemePreview: PreviewInstance | null = null
/** 实例上当前生效的主题名，避免每次同步都重建 <style> */
let mdThemePreviewApplied = ''

/** 懒创建。容器不存在（弹窗没开 / 已被 destroy-on-close 干掉）时返回 null 而不是抛错 */
function ensureMdThemePreview(): PreviewInstance | null {
  const host = mdThemePreviewRef.value
  if (!host) return null
  // 弹窗关闭会连容器一起销毁，重新打开是新节点：实例还在就换掉它，避免往旧节点里塞内容
  if (mdThemePreview && mdThemePreview.element !== host) {
    destroyMdThemePreview()
  }
  if (!mdThemePreview) {
    mdThemePreview = createPreview(host, {
      theme: configStore.markdownTheme,
      initialValue: mdThemeSample.value,
    })
    mdThemePreviewApplied = configStore.markdownTheme
  }
  return mdThemePreview
}

/** 把示例文档与目标主题刷到卡片上（内容没变时 update 是空操作） */
function syncMdThemePreview() {
  const preview = ensureMdThemePreview()
  if (!preview) return
  preview.update(mdThemeSample.value)
  if (mdThemePreviewApplied !== mdThemePreviewName.value) {
    preview.setTheme(mdThemePreviewName.value)
    mdThemePreviewApplied = mdThemePreviewName.value
  }
}

function destroyMdThemePreview() {
  mdThemePreview?.destroy()
  mdThemePreview = null
  mdThemePreviewApplied = ''
}

/** 悬停下拉项 → 卡片临时切到该主题（下拉已收起时的事件一律忽略） */
function onMarkdownThemeHover(theme: string) {
  if (!mdThemeDropdownOpen.value) return
  mdThemeHovered.value = theme
  syncMdThemePreview()
}

/** 下拉展开（可能是刚打开，容器这时才真正可用）时同步一次；
 *  收起（含点选后自动收起）→ 回到生效的主题，卡片不会停在"未应用"的那套上 */
function onMarkdownThemeDropdownVisible(opened: boolean) {
  mdThemeDropdownOpen.value = opened
  if (!opened) mdThemeHovered.value = ''
  syncMdThemePreview()
}

// destroy-on-close 下弹窗一关内容就没了，实例必须跟着销毁：
// 否则它注入到 head 的主题 <style> 会一直留着（虽然作用域是随机的，但没必要留）。
watch(visible, async (val) => {
  if (!val) {
    destroyMdThemePreview()
    return
  }
  // el-dialog 的内容要等一帧才挂上；最多等几帧，拿不到容器就先跳过（下次悬停还会重试）
  for (let i = 0; i < 5 && !mdThemePreviewRef.value; i += 1) await nextTick()
  syncMdThemePreview()
})

onBeforeUnmount(destroyMdThemePreview)

function closeDialogImmediately() {
  visible.value = false
  emit('update:modelValue', false)
}

async function requestCloseDialog() {
  if (!visible.value) return
  if (hasUnsavedFormChanges.value) {
    try {
      await ElMessageBox.confirm(
        $t('@42BB9:有未保存的修改，确定放弃吗？'),
        $t('@42BB9:提示'),
        {
          confirmButtonText: $t('@42BB9:放弃修改'),
          cancelButtonText: $t('@42BB9:继续编辑'),
          type: 'warning',
        }
      )
    } catch {
      return
    }
  }
  closeDialogImmediately()
}

function handleDialogVisibleChange(val: boolean) {
  if (val) {
    visible.value = true
    emit('update:modelValue', true)
    return
  }
  void requestCloseDialog()
}

// 读取单个全局配置
async function getGlobalConfig(key: string): Promise<string> {
  try {
    const res = await fetch(`/api/git/global-config?key=${encodeURIComponent(key)}`)
    const data = await res.json()
    if (data.success) {
      return String(data.value || '')
    }
  } catch (e) {
    // ignore
  }
  return ''
}

// 设置单个全局配置
async function setGlobalConfig(key: string, value: string) {
  const res = await fetch('/api/git/global-config', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ key, value })
  })
  const data = await res.json()
  if (!data.success) throw new Error(data.error || `${$t('@42BB9:设置 ')}${key}${$t('@42BB9: 失败')}`)
}

// 加载常用配置
async function loadGlobalGitConfigs() {
  const [autoSetup, pullRebase, fetchPrune, autocrlf, defBranch] = await Promise.all([
    getGlobalConfig('push.autoSetupRemote'),
    getGlobalConfig('pull.rebase'),
    getGlobalConfig('fetch.prune'),
    getGlobalConfig('core.autocrlf'),
    getGlobalConfig('init.defaultBranch')
  ])

  cfgAutoSetupRemote.value = (autoSetup || 'false').toLowerCase() === 'true'
  const pr = (pullRebase || 'false').toLowerCase()
  cfgPullRebase.value = (pr === 'true' || pr === 'merges') ? pr as any : 'false'
  cfgFetchPrune.value = (fetchPrune || 'false').toLowerCase() === 'true'
  const ac = (autocrlf || 'true').toLowerCase()
  cfgCoreAutoCrlf.value = (ac === 'true' || ac === 'input') ? ac as any : 'false'
  cfgInitDefaultBranch.value = defBranch || 'main'
}

// 保存常用配置（仅保存已变更项）
async function saveGlobalGitConfigs() {
  const tasks: Promise<any>[] = []
  try {
    if (cfgAutoSetupRemote.value !== initAutoSetupRemote) {
      tasks.push(setGlobalConfig('push.autoSetupRemote', cfgAutoSetupRemote.value ? 'true' : 'false'))
    }
    if (cfgPullRebase.value !== initPullRebase) {
      tasks.push(setGlobalConfig('pull.rebase', cfgPullRebase.value))
    }
    if (cfgFetchPrune.value !== initFetchPrune) {
      tasks.push(setGlobalConfig('fetch.prune', cfgFetchPrune.value ? 'true' : 'false'))
    }
    if (cfgCoreAutoCrlf.value !== initCoreAutoCrlf) {
      tasks.push(setGlobalConfig('core.autocrlf', cfgCoreAutoCrlf.value))
    }
    const trimmed = (cfgInitDefaultBranch.value || '').trim()
    if (trimmed && trimmed !== initInitDefaultBranch) {
      tasks.push(setGlobalConfig('init.defaultBranch', trimmed))
    }
    if (tasks.length === 0) {
      // 无需保存
      return true
    }
    await Promise.all(tasks)
    ElMessage.success($t('@42BB9:已保存变更的 Git 配置'))
    // 更新初始值为最新
    initAutoSetupRemote = cfgAutoSetupRemote.value
    initPullRebase = cfgPullRebase.value
    initFetchPrune = cfgFetchPrune.value
    initCoreAutoCrlf = cfgCoreAutoCrlf.value
    initInitDefaultBranch = trimmed || initInitDefaultBranch
    dirtyBaselineVersion.value += 1
    return true
  } catch (e) {
    ElMessage.error((e as Error).message)
    return false
  }
}

// 保存通用设置
async function saveGeneralSettings() {
  const settings: { colorTheme?: ColorTheme, theme?: 'light' | 'dark' | 'auto', locale?: SupportLocale, notifyPageOnTaskDone?: boolean, notifyBrowserOnTaskDone?: boolean, notifySoundOnTaskDone?: boolean, worktreeIsolation?: boolean, startupPortMode?: 'sequential' | 'random', startupPortMin?: number, startupPortMax?: number } = {}

  // 启动端口校验放在最前：范围非法时整次通用设置保存中止（避免只保存了主题/语言却悄悄丢了端口修改）
  const draftPortMin = Number(tempStartupPortMin.value)
  const draftPortMax = Number(tempStartupPortMax.value)
  if (!Number.isInteger(draftPortMin) || !Number.isInteger(draftPortMax) || draftPortMin < 1024 || draftPortMax > 65535) {
    ElMessage.warning($t('@42BB9:端口范围必须在 1024 到 65535 之间'))
    return false
  }
  if (draftPortMin > draftPortMax) {
    ElMessage.warning($t('@42BB9:起始端口不能大于结束端口'))
    return false
  }

  if (tempTheme.value !== initTheme) settings.theme = tempTheme.value
  if (tempColorTheme.value !== initColorTheme) settings.colorTheme = tempColorTheme.value

  // 保存语言设置（如果与初始值不同）
  if (tempLocale.value !== initLocale) settings.locale = tempLocale.value

  // 保存三个提示通道开关（各自与初始值比较，只把变了的那个发出去）
  if (tempNotifyPageOnTaskDone.value !== initNotifyPageOnTaskDone) {
    settings.notifyPageOnTaskDone = tempNotifyPageOnTaskDone.value
  }
  if (tempNotifyBrowserOnTaskDone.value !== initNotifyBrowserOnTaskDone) {
    settings.notifyBrowserOnTaskDone = tempNotifyBrowserOnTaskDone.value
  }
  if (tempNotifySoundOnTaskDone.value !== initNotifySoundOnTaskDone) {
    settings.notifySoundOnTaskDone = tempNotifySoundOnTaskDone.value
  }
  // Worktree 隔离总开关
  if (tempWorktreeIsolation.value !== initWorktreeIsolation) {
    settings.worktreeIsolation = tempWorktreeIsolation.value
  }
  // 启动端口策略
  if (tempStartupPortMode.value !== initStartupPortMode) {
    settings.startupPortMode = tempStartupPortMode.value
  }
  if (draftPortMin !== initStartupPortMin || draftPortMax !== initStartupPortMax) {
    settings.startupPortMin = draftPortMin
    settings.startupPortMax = draftPortMax
  }

  // 只要有设置项就保存（包括主题或语言）
  if (Object.keys(settings).length) {
    const saved = await configStore.saveGeneralSettings(settings)
    if (saved) {
      initTheme = tempTheme.value
      initColorTheme = tempColorTheme.value
      initLocale = tempLocale.value
      initNotifyPageOnTaskDone = tempNotifyPageOnTaskDone.value
      initNotifyBrowserOnTaskDone = tempNotifyBrowserOnTaskDone.value
      initNotifySoundOnTaskDone = tempNotifySoundOnTaskDone.value
      initWorktreeIsolation = tempWorktreeIsolation.value
      initStartupPortMode = tempStartupPortMode.value
      initStartupPortMin = draftPortMin
      initStartupPortMax = draftPortMax
      dirtyBaselineVersion.value += 1
      ElMessage.success($t('@42BB9:通用设置已保存'))
    }
    return saved
  }

  return true
}

// 浏览器通知开关被拨到"开"的那一刻申请通知权限 —— 这是**唯一**的申请入口
// （页面内首次点击的自动申请 2026-10-05 已删除，那正是"每次开 GUI 都弹授权框"的来源）。
//
// ⚠️ 必须挂在点击事件上，不能等任务跑完再补申请：浏览器只在**用户手势**里响应
// requestPermission（Chrome 之后不再允许非手势调用弹窗），在 SSE 回调里调只会拿回
// 'default'，然后就永久卡住 —— 用户会觉得"开了开关但从来没提示过"。
// 关掉时不申请（没意义），但把状态回读一次，保证下方提示行即时更新。
async function onBrowserNotifyToggleChange(value: string | number | boolean) {
  if (value === true) {
    notifyPermissionState.value = await requestNotificationPermission()
    if (notifyPermissionState.value === 'denied') {
      ElMessage.warning($t('@42BB9:浏览器已拒绝通知权限，系统通知发不出去'))
    }
  } else {
    notifyPermissionState.value = notificationPermission()
  }
}

// ===== 系统集成：资源管理器右键菜单（仅 Windows，写 HKCU 注册表）=====
// 状态不在 configStore 里（写的是注册表，不是配置文件），所以打开弹窗时单独问后端一次；
// 点按钮立即生效，不走 footer 的"保存设置" —— 注册表没有"未保存"这个中间态。
const explorerMenuSupported = ref(false)
const explorerMenuInstalled = ref(false)
const explorerMenuBusy = ref(false)

const explorerMenuHint = computed(() => {
  if (!explorerMenuSupported.value) return $t('@42BB9:仅支持 Windows 资源管理器')
  if (explorerMenuInstalled.value) return $t('@42BB9:已添加：右键文件夹（或文件夹空白处）即可用 g UI 打开该目录')
  return $t('@42BB9:右键文件夹（或文件夹空白处）即可用 g UI 打开该目录；Windows 11 需在「显示更多选项」中查找')
})

async function loadExplorerMenuStatus() {
  try {
    const res = await fetch('/api/explorer-context-menu')
    const data = await res.json()
    if (!data?.success) return
    explorerMenuSupported.value = data.supported === true
    explorerMenuInstalled.value = data.installed === true
  } catch {
    // 后端挂了就当"不支持"：按钮置灰，总比显示成"已添加"却点不动强
    explorerMenuSupported.value = false
  }
}

async function onToggleExplorerMenu() {
  const installing = !explorerMenuInstalled.value
  explorerMenuBusy.value = true
  try {
    const res = await fetch(`/api/explorer-context-menu/${installing ? 'install' : 'uninstall'}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      // 菜单标题跟随当前界面语言：用户此刻看到的是中文，右键菜单就写中文
      body: JSON.stringify({ label: $t('@42BB9:用 g UI 打开') }),
    })
    const data = await res.json().catch(() => null)
    if (!res.ok || !data?.success) {
      ElMessage.error(data?.error || $t('@42BB9:操作失败，请重试'))
      return
    }
    explorerMenuInstalled.value = installing
    ElMessage.success(installing ? $t('@42BB9:已添加到资源管理器右键菜单') : $t('@42BB9:已从资源管理器右键菜单移除'))
  } catch (e) {
    ElMessage.error((e as Error).message)
  } finally {
    explorerMenuBusy.value = false
  }
}

// 重置界面布局比例（左/中/右/上面板比例）
// configStore.resetUiLayout() 会：
//   1) 把 ui.layout 改回 defaultUiSettings.layout
//   2) 立即落盘到 ~/.zen-gitsync/config.json（不走防抖）
//   3) 返回新的 layout 让 App.vue 重新应用比例
async function onResetUiLayout() {
  try {
    // 触发 configStore 内置的 resetUiLayout（落盘 + 内存更新）
    const newLayout = await configStore.resetUiLayout()
    // 通知 App.vue 立刻把新比例应用到 DOM
    window.dispatchEvent(new CustomEvent('ui-layout-reset', { detail: { layout: newLayout } }))
    ElMessage.success($t('@42BB9:布局比例已重置为默认值'))
  } catch (e) {
    ElMessage.error(`${$t('@42BB9:重置布局失败: ')}${(e as Error).message}`)
  }
}

// 预设提示词：草稿全量提交（按板块）。校验只拦"点了没反应"的坏数据（空条目），
// 长度/条数上限由 input 的 maxlength 与后端归一化兜底。
async function savePresetPrompts(): Promise<boolean> {
  // 默认模式：校验草稿并提交预设；Agent 生成模式：只切来源，不把内置文案快照成自定义
  if (presetModeDraft.value === 'default') {
    for (const scope of AGENT_PRESET_SCOPES) {
      const draft = presetDrafts.value[scope.id] || []
      const scopeName = $t(scope.labelKey)
      if (draft.length === 0) {
        ElMessage.warning($t('@42BB9:「{scope}」一条预设都没有 —— 想用回内置版本请点「恢复默认」，或先添加一条', { scope: scopeName }))
        return false
      }
      if (draft.some(x => !x.label.trim() || !x.prompt.trim())) {
        ElMessage.warning($t('@42BB9:「{scope}」有预设的标题或内容为空', { scope: scopeName }))
        return false
      }
    }
    const payload = buildPresetsPayload()
    const ok = await configStore.saveAiSettings({
      agentPresetMode: 'default',
      agentPresetPrompts: payload.agentPresetPrompts,
      agentPresetPromptsByView: payload.agentPresetPromptsByView,
    })
    if (!ok) return false
  } else {
    const ok = await configStore.saveAiSettings({ agentPresetMode: 'ai' })
    if (!ok) return false
  }
  // 用 trim 后的值对齐草稿：否则"看着一样但还挂着 dirty"（末尾空格造成假差异）
  initPresetDraft()
  ElMessage.success($t('@42BB9:预设提示词已保存'))
  return true
}

async function saveTasksSettings(): Promise<boolean> {
  const generalSaved = await saveGeneralSettings()
  if (!generalSaved) return false
  if (presetDirty.value) {
    const ok = await savePresetPrompts()
    if (!ok) return false
  }
  return true
}

// 保存设置
async function handleSave() {  // 配置编辑 tab 单独处理
  if (activeTab.value === 'config') {
    await saveConfigJson()
    return
  }
  // 编辑器设置直接写入 store（watch 自动持久化到文件）
  if (activeTab.value === 'editor') {
    configStore.ui.editorAutoSave = tempEditorAutoSave.value
    configStore.ui.fileTreeAutoRefresh = tempFileTreeAutoRefresh.value
    dirtyBaselineVersion.value += 1
    ElMessage.success($t('@42BB9:编辑器设置已保存'))
    closeDialogImmediately()
    return
  }
  // AI 模型配置的项都是即时保存，没有底部保存草稿
  if (activeTab.value === 'ai-models') {
    closeDialogImmediately()
    return
  }
  // 任务与派发：WorkTree / 提示通道开关 + 工作台提示词
  if (activeTab.value === 'tasks') {
    const saved = await saveTasksSettings()
    if (saved) closeDialogImmediately()
    return
  }
  // 保存通用设置
  const generalSaved = await saveGeneralSettings()
  if (!generalSaved) return
  
  // 保存 Git 设置
  if (!tempUserName.value || !tempUserEmail.value) {
    ElMessage.warning($t('@42BB9:用户名和邮箱不能为空'))
    return
  }

  // 仅在用户信息发生变化时保存
  let userSaved = true
  if (tempUserName.value !== initUserName || tempUserEmail.value !== initUserEmail) {
    userSaved = await gitStore.restoreUserConfig(tempUserName.value, tempUserEmail.value)
    if (userSaved) {
      initUserName = tempUserName.value
      initUserEmail = tempUserEmail.value
      dirtyBaselineVersion.value += 1
    }
  }

  const cfgSaved = await saveGlobalGitConfigs()
  if (userSaved && cfgSaved) {
    closeDialogImmediately()
  }
}

// 点击配置 tab：加载配置 JSON
async function onClickConfigTab() {
  activeTab.value = 'config'
  if (configEditorText.value) return
  try {
    const formatResp = await fetch('/api/config/check-file-format')
    const formatData = await formatResp.json()
    if (!formatData.success) {
      ElMessage.warning(formatData.message || $t('@42BB9:配置文件格式可能有问题'))
    }
    configEditorText.value = JSON.stringify(configStore.config, null, 2)
    configEditorInitialText.value = configEditorText.value
  } catch {
    ElMessage.error($t('@42BB9:加载配置失败'))
  }
}

/**
 * 点击「记忆库」tab：首次进来才拉数据。
 *
 * 为什么不像别的 tab 那样直接 `activeTab = 'memory'`：panel 用的是 v-show
 * （本文件既有约定），意味着**打开设置弹窗时它就已经挂载了**。不懒加载的话，
 * 用户只是来改个主题，也会顺带触发一次 /api/memory/scopes。
 * 与「编辑配置」tab 的 onClickConfigTab 同一套理由与写法。
 */
const memoryPanelRef = ref<{ reload?: () => Promise<void> } | null>(null)
let memoryTabLoaded = false
function onClickMemoryTab() {
  activeTab.value = 'memory'
  if (memoryTabLoaded) return
  memoryTabLoaded = true
  // 组件自己 onMounted 就会 load 一次；这里只补一次"第二次点进来"的刷新，
  // 让用户在别处（比如任务跑完写了新经验）切回来能看到最新的
  nextTick(() => { memoryPanelRef.value?.reload?.() })
}

// 保存配置 JSON
async function saveConfigJson() {
  let parsed: any
  try {
    parsed = JSON.parse(configEditorText.value)
  } catch (e: any) {
    ElMessage.error(`${$t('@42BB9:JSON 解析失败: ')}${e.message || e}`)
    return
  }
  try {
    configEditorSaving.value = true
    const resp = await fetch('/api/config/saveAll', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ config: parsed })
    })
    const data = await resp.json()
    if (!data.success) {
      ElMessage.error(`${$t('@42BB9:保存失败: ')}${data.error || $t('@42BB9:未知错误')}`)
      return
    }
    await configStore.loadConfig()
    ElMessage.success($t('@42BB9:配置已保存'))
    closeDialogImmediately()
  } catch (err: any) {
    ElMessage.error(`${$t('@42BB9:保存配置失败: ')}${err.message || err}`)
  } finally {
    configEditorSaving.value = false
  }
}

// 打开系统配置文件
async function openSystemConfigFile() {
  try {
    const resp = await fetch('/api/config/open-file', { method: 'POST' })
    const data = await resp.json()
    if (data.success) {
      ElMessage.success($t('@42BB9:已用系统程序打开配置文件'))
    } else {
      ElMessage.error(data.error || $t('@42BB9:打开文件失败'))
    }
  } catch (err: any) {
    ElMessage.error(`${$t('@42BB9:打开文件失败: ')}${err.message || err}`)
  }
}
</script>

<style scoped>
/* 用户设置对话框样式 */
.user-settings-content {
  display: flex;
  gap: var(--spacing-lg);
  /* 高度链：全局把 .el-dialog__body 设成「flex 列 + 剩余高度」（common.scss），
     这里顶满它，左右两列各自管自己的滚动 —— 左侧导航固定，只有右侧内容滚。 */
  height: 100%;
  min-height: 0;
}

/* 左侧标签页 - 平铺导航栏（一条底色的导航轨，不画 border / 不做卡片） */
.settings-tabs {
  display: flex;
  flex-direction: column;
  gap: 2px;
  width: 180px;
  flex-shrink: 0;
  min-height: 0;
  /* 标签多起来时自己滚，不把右侧一起顶长 */
  overflow-y: auto;
  padding: 4px;
  background: var(--bg-panel);
  border-radius: var(--radius-md);
}

.tab-item {
  display: flex;
  align-items: center;
  padding: 9px 12px;
  border-radius: var(--radius-base);
  cursor: pointer;
  transition: var(--transition-ui-base);
  color: var(--el-text-color-regular);
  font-size: var(--font-size-sm);
  position: relative;
  user-select: none;
}

.tab-item::before {
  content: '';
  position: absolute;
  left: 0;
  top: 50%;
  transform: translateY(-50%);
  width: 3px;
  height: 0;
  background: var(--color-primary);
  border-radius: 0 3px 3px 0;
  transition: height var(--transition-base) ease;
}

.tab-item:hover {
  background: rgba(0, 0, 0, 0.04);
  color: var(--el-text-color-primary);
}

.tab-item:hover::before {
  height: 50%;
}

.tab-item.active {
  background: var(--tint-primary-08);
  color: var(--color-primary);
  font-weight: 600;
}

.tab-item.active::before {
  height: 60%;
}

.tab-item .el-icon {
  font-size: var(--font-size-md);
}

/* 右侧面板：唯一的纵向滚动容器
   预留滚动条槽位，切 tab 时内容不会左右抖一下 */
.settings-panels {
  flex: 1;
  min-width: 0;
  min-height: 0;
  overflow-y: auto;
  padding-right: 6px;
  scrollbar-gutter: stable;
}

.settings-panel {
  /* 内容比可视高度短时也要占满，否则底部留白归滚动容器管，会被滚掉 */
  min-height: 100%;
  /* 设置项统一的两列节奏：标签列宽度 + 间隙 = 控件列的起始缩进 */
  --setting-label-width: 160px;
}

.user-form {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-base);
}

.basic-info-section {
  padding-top: 14px;
}

.basic-info-grid {
  display: flex;
  gap: var(--spacing-xl);
  align-items: center;
}

.form-item {
  flex: 1;
  margin-bottom: 0;
}

/* 用户设置-高级配置布局 */
.settings-section {
  /* 2026-12-25：分区之间 8+14 → 16+20（36px）。原来 22px 的一截空隙里
     上一段说明的末行和下一个标题几乎贴住，右侧长表单读起来像一整块。 */
  margin-top: 16px;
  padding-top: 20px;
}

/* 2026-12-25 单列设置行（AI 模型配置的「智能体运行时 / 联网搜索」等）：
   原来 .setting-row 是直接子元素、彼此零外边距 —— 上一行的说明文字下面
   紧接着就是下一行的输入框，截图里像用排版挤在一起。这里补齐两件事：
   ① 行间留 16px；② 标签与控件「首行」对齐（原来 align-items:center，
      带说明的行里标签吊在输入框 + 说明的中间，读不出它管哪一行）。 */
.settings-section > .setting-row + .setting-row {
  margin-top: 16px;
}
.settings-section > .setting-row {
  align-items: start;
}
.settings-section > .setting-row > .setting-label {
  /* 与默认 32px 高的输入框 / 下拉同轴：12px 字放 32px 行盒里正好居中 */
  line-height: 32px;
}
/* 开关行只有 24px 高（el-switch small），标签跟着它对齐，不往下坠 4px */
.settings-section > .setting-row:has(.el-switch) > .setting-label {
  line-height: 24px;
}

.section-title {
  display: flex;
  align-items: center;
  margin-bottom: var(--spacing-lg);
  font-weight: 600;
  color: var(--color-text-title);
}

.settings-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: var(--spacing-md) var(--spacing-xl);
  /* 两列网格里单元格只有内容区的一半宽，标签列沿用 160px 会把控件区压到 ~150px：
     实测下拉文案被截断、el-switch 的 active-text 被压成竖排单字。
     网格内收窄标签列，把省出来的宽度还给控件；单列区域仍用 160px 节奏。 */
  --setting-label-width: 118px;
}

.setting-row {
  display: grid;
  grid-template-columns: var(--setting-label-width) 1fr;
  gap: var(--spacing-md);
  align-items: center;
}

.setting-label {
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--el-text-color-regular);
  text-align: right;
  padding-right: var(--spacing-base);
}

.setting-label .qmark {
  margin-left: 6px;
  
  color: var(--el-text-color-secondary);
  vertical-align: -1px;
  cursor: help;
}

.setting-label .qmark:hover {
  color: var(--color-primary);
}


:deep(.settings-grid .el-switch) {
  --el-switch-on-color: var(--color-primary);
  --el-switch-off-color: var(--el-border-color);
}

:deep(.settings-grid .el-select) {
  width: 100%;
}

:deep(.settings-grid .el-input) {
  width: 100%;
}

/* "界面" 子分区专用样式 */
/* 命令控制台不跨整行——让它在 col 1 单元格内，避免里面的 slider 撑满整个对话框宽度。
   保持默认的 .setting-row 布局（160px label + 1fr control），
   1fr 区域 = col 1 宽度 - 160px，与"文件差异分割"slider 所在 col 2 的 1fr 区域等宽，
   两个 slider 自然对齐。 */
.setting-row--full {
  align-items: start; /* label 顶部对齐到 sub-options 顶部 */
}
/* 跨整行：说明文案长（系统集成那类），半宽单元格里会被压成好几行 */
.setting-row--span {
  grid-column: 1 / -1;
}
.console-sub-options {
  /* 3 个开关 + 比例滑条：两列网格，跨行后宽度够了就不必再竖着堆 4 层 */
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: var(--spacing-sm) var(--spacing-xl);
}
/* 开关的 active-text 在窄容器里会被逐字折行（CJK min-content = 1 字宽），
   这里显式禁止换行，保证「默认展开 / 使用终端执行 / 显示终端会话」单行显示 */
:deep(.console-sub-options .el-switch__label) {
  white-space: nowrap;
}
/* 顶栏工具图标：两列网格，每项 = 品牌图标 + 名称 + 右侧开关。
   整体从控件列起（标签列 + 间隙），左侧留白和其它设置项的内容对齐，不贴分区标题的左边 */
.header-tools-row {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
  padding-left: calc(var(--setting-label-width) + var(--spacing-md));
}
.header-tools {
  display: grid;
  grid-template-columns: repeat(2, minmax(0, 1fr));
  gap: 10px var(--spacing-xl);
}
.header-tool {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.header-tool__icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 16px;
  height: 16px;
  flex: 0 0 16px;
  font-size: var(--font-size-md);
}
.header-tool__name {
  min-width: 0;
  overflow: hidden;
  white-space: nowrap;
  text-overflow: ellipsis;
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--el-text-color-regular);
}
/* 开关贴格子右侧：两列的开关各成一列，扫一眼就知道哪些开了 */
.header-tool__switch {
  margin-left: auto;
  flex-shrink: 0;
  --el-switch-on-color: var(--color-primary);
  --el-switch-off-color: var(--el-border-color);
}
/* 取消勾选 = 该工具收进「更多」菜单：图标降饱和 + 名称转次要色，和开着的区分开 */
.header-tool.is-off .header-tool__icon {
  opacity: 0.55;
  filter: grayscale(0.6);
}
.header-tool.is-off .header-tool__name {
  color: var(--el-text-color-secondary);
}
.console-split-row {
  display: flex;
  flex-direction: column;
  gap: 4px;
  margin-top: var(--spacing-xs);
}
.layout-actions {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  flex-wrap: wrap; /* 空间不足时让提示文案换行到下一行，而不是被压成一列字 */
}
/* CJK 文本在 flex 里的 min-content 只有一个字宽，不给下限会被压成竖排 */
.layout-actions .setting-hint-block {
  flex: 1 1 auto;
  min-width: 16ch;
}
.project-toggle {
  display: flex;
  flex-direction: column;
  align-items: flex-start;
  /* 2026-12-25：控件到说明 4 → 6，与行间 16 一起把"控件—说明"和"下一行"分开 */
  gap: 6px;
  min-width: 0;
}
.project-toggle .setting-hint-block {
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
/* 智能体运行时的说明较长，允许换行完整展示（默认 hint 是单行省略号截断） */
.project-toggle .ai-iterations-hint {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.5;
}
/* 报告间隔的说明同样较长（还要交代"关掉后能手动报"），单行省略号会把半句话吞掉 —
   与上面那条同一处理 */
.project-toggle .report-interval-hint {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.5;
}
/* 任务完成提示的说明/告警同理：单行截断会把"浏览器已拒绝权限"这类关键信息吃掉 */
.project-toggle .notify-hint {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.5;
}
/* 启动端口说明较长：允许换行完整展示，不截断 */
.project-toggle .startup-port-hint {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.5;
}
.port-range-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}
.port-range-input {
  width: 130px;
}
.port-range-sep {
  color: var(--el-text-color-secondary);
}
/* 「当前模型：xxx」这行第三个：它和上面两条不同 —— 上面是"说明"，这条是**事实值**。
   单行截断会把模型名腰斩在 `opencode-go/space-bunn…`（实测），而那正是这行唯一的信息量，
   截了等于没写。选项里的模型名（.executor-option__model）已经这么修过一次了。 */
.project-toggle .setting-hint-block.executor-model-line {
  white-space: normal;
  overflow: visible;
  text-overflow: clip;
  line-height: 1.5;
}
.notify-hint--warn {
  color: var(--color-warning-dark);
}
/* 三个提示通道（页面提示 / 浏览器通知 / 提示音）**平级**，纵向排开、互不缩进 ——
   2026-10-05 之前是「总开关 + 缩进的提示音子开关」，那种缩进在这儿会撒谎：
   三者之间没有从属关系，关掉任意一个都不影响另外两个。 */
.notify-channels {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-sm);
}
.notify-channel {
  display: flex;
  flex-direction: column;
  gap: 2px;
}
.notify-channel__head {
  display: flex;
  align-items: center;
  gap: var(--spacing-sm);
}
.notify-channel__label {
  font-size: var(--font-size-xs);
  color: var(--el-text-color-regular);
}
.ai-iterations-input {
  width: 140px;
}
.setting-hint-inline {
  margin-left: 8px;
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  font-weight: 400;
}
/* 2026-12-25：说明文字 11 → 12（与全站字号阶梯一致；11px 的整句说明在
   深色设置面板里发虚）。默认仍是单行省略，长说明按上面的规则显式换行。 */
.setting-hint-block {
  font-size: var(--font-size-sm);
  color: var(--el-text-color-secondary);
}
.model-fallback-hint {
  margin: 10px 0 0;
  line-height: 1.5;
}
/* 模型温度（temperature）设置：一行一条模型（左边名字，右边开关 / 数值输入 / 锁定说明）。
   不用「圆角 + 单 border」那套（用户明确不喜欢），用 flat 的浅底色分组。 */
.model-temperature-hint {
  margin: 4px 0 8px;
  line-height: 1.5;
}
.model-temperature-empty {
  margin: 4px 0 0;
}
.model-temperature-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-top: 8px;
}
.model-temperature-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 6px 10px;
  background: var(--el-fill-color-light);
}
.model-temperature-name {
  display: flex;
  flex-direction: column;
  min-width: 0;
}
.model-temperature-title {
  font-size: var(--font-size-sm);
  color: var(--el-text-color-primary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.model-temperature-sub {
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}
.model-temperature-control {
  display: flex;
  align-items: center;
  gap: 10px;
  flex: none;
}
.model-temperature-toggle {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  font-size: var(--font-size-sm);
  color: var(--el-text-color-regular);
  cursor: pointer;
}
.model-temperature-locked {
  font-size: var(--font-size-sm);
  color: var(--el-text-color-secondary);
}
.model-temperature-input {
  width: 110px;
}
/* 联网搜索分区。Key 是敏感凭据：输入框给足宽度、右侧显示"可选/去申请"提示。
   标记与链接都不用"圆角 + 单 border"那种样式（用户明确不喜欢）。 */
.web-search-provider-select {
  width: 180px;
}
.web-search-key-input,
.web-search-proxy-input {
  width: 100%;
  max-width: 420px;
}
.web-search-keyless-tag {
  margin-left: 6px;
  font-size: var(--font-size-xs);
  font-weight: 400;
  color: var(--el-text-color-secondary);
}
.web-search-apply-link {
  margin-left: 6px;
  color: var(--el-color-primary);
  text-decoration: none;
  white-space: nowrap;
}
.web-search-apply-link:hover {
  text-decoration: underline;
}
.setting-slider {
  width: 100%;
}
:deep(.setting-slider .el-slider__runway) {
  margin: 0;
}

/* 深色主题适配（面板头已无卡片底，只剩分隔线，跟随 --border-color 自动翻转） */
[data-theme="dark"] .info-card {
  border-bottom-color: var(--border-color);
}

[data-theme="dark"] .basic-info-section {
  background: rgba(255, 255, 255, 0.03);
  border-color: rgba(255, 255, 255, 0.1);
}

[data-theme="dark"] .basic-info-section:hover {
  border-color: var(--tint-primary-30);
  box-shadow: var(--shadow-md);
}

[data-theme="dark"] .label-icon {
  color: rgba(255, 255, 255, 0.5);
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
  color: var(--color-primary);
}

:deep(.modern-input .el-input__wrapper) {
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-input);
  box-shadow: var(--shadow-sm);
  transition: var(--transition-ui-base);
  background: var(--bg-container);
}

:deep(.modern-input .el-input__wrapper:hover) {
  border-color: var(--color-gray-300);
  box-shadow: var(--shadow-md);
}

:deep(.modern-input.is-focus .el-input__wrapper) {
  border-color: #3498db;
  box-shadow: 0 0 0 2px rgba(52, 152, 219, 0.1), 0 2px 6px rgba(0, 0, 0, 0.08);
}

:deep(.modern-input .el-input__inner) {
  
  color: var(--text-title);
  font-weight: 400;
}

:deep(.modern-input .el-input__inner::placeholder) {
  color: var(--color-gray-400);
  font-weight: 400;
}

.info-section {
  margin-bottom: var(--spacing-base);
}

/* 面板头：从「蓝色渐变卡片 + 描边 + 4px 渐变竖条」降级成纯标题 + 一条细线。
   原来每个 tab 顶上都是一块带边界的色块，七块同构地重复，视觉噪声比标题本身大；
   而且它不可点却有 hover 阴影。现在只留排版层级：标题大一号、说明走 meta 色，
   下面用 1px 分隔线接第一个分区 —— 和广场的分组头是同一套写法。 */
.info-card {
  display: block;
  padding: 4px 0 14px;
  background: none;
  border: 0;
  border-bottom: 1px solid var(--border-color);
  border-radius: 0;
}

.info-icon {
  width: 24px;
  height: 24px;
  display: flex;
  align-items: center;
  justify-content: center;
  color: var(--color-primary);
  flex-shrink: 0;
  margin-top: 0;
}

.info-icon .el-icon {
  font-size: var(--font-size-xl);
}

.info-content {
  flex: 1;
}

.info-title {
  margin: 0 0 4px 0;
  font-size: var(--font-size-md);
  font-weight: 600;
  color: var(--text-title);
  letter-spacing: 0.2px;
}

.info-desc {
  margin: 0;
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  line-height: 1.55;
}

.user-settings-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  padding: 12px 0 0;
  /* 内容区是可滚动的：没有这条线时，滚到中间的行会被 footer 齐刷刷切一半，
     看上去像渲染坏了。一条 hairline 把「滚动区」和「操作区」分开就正常了。 */
  border-top: 1px solid var(--border-color);
}

/* 保存边界提示：非实时生效页面顶部的一行弱说明 / footer 的未保存提示 */
.settings-lifetime-note {
  margin: 10px 0 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.footer-unsaved-hint {
  font-size: 12px;
  color: var(--text-secondary);
  white-space: nowrap;
}

/* 任务与派发 / AI 模型配置的二级子 tab */
.settings-subtabs {
  display: flex;
  align-items: center;
  gap: 4px;
  margin-top: 14px;
  padding-bottom: 8px;
  border-bottom: 1px solid var(--border-color);
}

.settings-subtab {
  padding: 5px 12px;
  border: 0;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
    background-color var(--transition-fast) var(--ease-custom);
}

.settings-subtab:hover {
  color: var(--text-primary);
  background: var(--bg-hover);
}

.settings-subtab.active {
  color: var(--color-primary);
  background: var(--tint-primary-08);
  font-weight: 600;
}

.settings-subtab:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 1px;
}

.tasks-subpanel,
.ai-models-subpanel {
  min-width: 0;
}

.tasks-subpanel--dispatch {
  padding-top: 16px;
  outline: none;
}

.tasks-subpanel--prompts .settings-section:first-child {
  margin-top: 0;
}

.dispatch-priority-status {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-top: 2px;
  font-size: 12px;
  line-height: 1.5;
  color: var(--text-secondary);
}

.project-toggle .executor-manual-hint {
  font-size: 12px;
  color: var(--text-secondary);
}

.dispatch-priority-link {
  padding: 0;
  border: 0;
  background: transparent;
  color: var(--color-primary);
  font-family: inherit;
  font-size: 12px;
  cursor: pointer;
}

.dispatch-priority-link:hover {
  text-decoration: underline;
}

.dispatch-priority-link:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 2px;
  border-radius: 2px;
}

.model-list-drag-hint {
  font-size: 12px;
  font-weight: 400;
  color: var(--text-secondary);
  cursor: default;
  user-select: none;
}

/* 配置编辑面板 */
.config-panel {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-md);
}

.config-json-editor-wrap {
  flex: 1;
  border-radius: var(--radius-lg);
  overflow: hidden;
  border: 1.5px solid var(--border-color-medium);
  transition: border-color var(--transition-base) ease;
  min-height: 280px;
}

.config-json-editor-wrap:focus-within {
  border-color: var(--color-primary);
  box-shadow: var(--shadow-focus);
}

:deep(.config-json-editor) {
  height: 100%;
  .el-textarea__inner {
    height: 280px;
    min-height: 280px;
    font-family: var(--font-mono);
    font-size: var(--font-size-sm);
    line-height: 1.6;
    border: none;
    box-shadow: none;
    resize: none;
    border-radius: var(--radius-lg);
  }
}

.config-panel-actions {
  display: flex;
  justify-content: flex-start;
}

.system-config-btn {
  background: var(--bg-panel);
  color: var(--text-secondary);
  border: 1px solid var(--border-color-medium);
}

.system-config-btn:hover {
  background: var(--bg-panel-hover);
  border-color: var(--color-primary);
  color: var(--color-primary);
}

/* footer-actions、dialog-cancel-btn、dialog-confirm-btn 基础样式已移至 @/styles/common.scss */

/* 提交设置 - 单列布局 */
.commit-settings-grid {
  grid-template-columns: 1fr !important;
}

.commit-settings-grid .setting-label {
  text-align: left;
  padding-right: 0;
}

/* 自建本地网关接入说明（折叠块，默认收起，不抢「添加模型」的注意力） */
.model-gateway-help {
  margin-top: 10px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-lg);
  background: var(--el-fill-color-light);
  font-size: var(--font-size-sm);
  line-height: 1.65;
  color: var(--el-text-color-secondary);
}

.model-gateway-help > summary {
  padding: 8px 12px;
  cursor: pointer;
  color: var(--el-text-color-primary);
  user-select: none;
}

.model-gateway-help > summary:focus-visible {
  outline: var(--focus-outline, 2px solid var(--color-primary));
  outline-offset: -2px;
  border-radius: var(--radius-lg);
}

.model-gateway-body {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 0 12px 10px;
}

.model-gateway-body p {
  margin: 0;
}

.model-gateway-body ol,
.model-gateway-body ul {
  margin: 0;
  padding-left: 18px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.model-gateway-body ul {
  list-style: disc;
}

.model-gateway-body h4 {
  margin: 6px 0 0;
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--el-text-color-primary);
}

.model-gateway-body code {
  padding: 1px 5px;
  border-radius: 4px;
  background: var(--el-fill-color-darker);
  color: var(--el-text-color-primary);
  font-family: var(--font-mono);
  font-size: 0.92em;
  overflow-wrap: anywhere;
  word-break: break-all;
}

.model-gateway-ready {
  display: flex;
  align-items: baseline;
  flex-wrap: wrap;
  gap: 4px 6px;
  padding: 6px 8px;
  border: 1px solid var(--el-color-success-light-7);
  border-radius: 6px;
  background: var(--el-color-success-light-9);
  color: var(--el-text-color-regular);
}

.model-gateway-ready-badge {
  flex: none;
  margin-right: 2px;
  padding: 0 6px;
  border-radius: 999px;
  background: var(--el-color-success);
  color: #fff;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1.7;
}

.model-gateway-note {
  color: var(--el-text-color-secondary);
  opacity: 0.9;
}

/* AI 模型配置 */
.model-section-title {
  justify-content: space-between;
}

.add-model-btn {
  font-size: var(--font-size-xs);
  padding: 4px 12px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--color-primary);
  background: transparent;
  color: var(--color-primary);
  cursor: pointer;
  transition: background var(--transition-base), color var(--transition-base);
}

.add-model-btn:hover {
  background: var(--color-primary);
  color: #fff;
}

.model-hub-status {
  margin: 12px 0 0;
}

.model-hub-url-input,
.model-hub-key-input {
  max-width: 360px;
}

.model-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
  margin-bottom: 12px;
}

.model-empty {
  font-size: var(--font-size-sm);
  color: var(--el-text-color-secondary);
  padding: 12px 0;
}

.model-card {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-lg);
  background: var(--bg-container);
  transition: border-color var(--transition-base);
}

.model-card:hover {
  border-color: var(--color-primary);
}

.model-info {
  flex: 1;
  min-width: 0;
}

/* 服务商 logo：装饰性图标（下面那行 baseURL 已经说明了是哪家），跟着卡片垂直居中。
   认不出的服务商退成首字母砖，卡片左边距不塌、列表节奏一致。 */
.model-logo {
  flex-shrink: 0;
  width: 20px;
  height: 20px;
  object-fit: contain;
}

.model-logo--fallback {
  display: flex;
  align-items: center;
  justify-content: center;
  border-radius: var(--radius-base);
  background: var(--el-fill-color-light);
  color: var(--el-text-color-secondary);
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  text-transform: uppercase;
}

.model-name-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 3px;
}

.model-name {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-title);
}

.model-default-badge {
  font-size: var(--font-size-xs);
  padding: 1px 7px;
  border-radius: var(--radius-pill);
  background: var(--tint-primary-12);
  color: var(--color-primary);
  font-weight: 500;
}
.model-meta {
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-actions {
  display: flex;
  gap: 6px;
  flex-shrink: 0;
}

.model-btn {
  font-size: var(--font-size-sm);
  padding: 3px 10px;
  border-radius: var(--radius-md);
  border: 1px solid var(--el-border-color);
  background: transparent;
  color: var(--el-text-color-regular);
  cursor: pointer;
  transition: var(--transition-ui-base);
}

.model-btn:hover {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.model-btn--danger:hover {
  border-color: var(--el-color-danger);
  color: var(--color-danger-dark);
}

/* 预设提示词（智能体视图欢迎页快捷卡片） */
.preset-hint {
  font-size: var(--font-size-sm);
  color: var(--el-text-color-secondary);
  line-height: 1.6;
  margin: 0 0 14px;
}

/* 预设提示词来源切换：默认预设 / Agent 生成（与作用域标签同一套平铺语言） */
.preset-modes {
  display: inline-flex;
  gap: 2px;
  margin-bottom: 8px;
    padding: 3px;
  border-radius: var(--radius-md);
  background: var(--bg-panel);
}

.preset-mode {
  padding: 5px 12px;
  border: none;
  border-radius: var(--radius-sm);
  background: transparent;
  color: var(--text-secondary);
  font-family: inherit;
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: var(--transition-ui-base);
}

.preset-mode:hover {
  color: var(--color-primary);
}

.preset-mode.active {
  background: var(--bg-container);
  color: var(--color-primary);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}

/* 作用域切换：一行平铺的文字标签，选中态只靠底色 + 主色文字（不画边框、不做胶囊） */
.preset-scopes {
  display: flex;
  flex-wrap: wrap;
  gap: 2px;
  margin-bottom: 6px;
}

.preset-scope {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 3px 9px;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--el-text-color-secondary);
  font-family: inherit;
  font-size: var(--font-size-sm);
  line-height: 20px;
  cursor: pointer;
  transition: var(--transition-ui-base);
}

.preset-scope:hover {
  background: var(--bg-hover);
  color: var(--text-primary);
}

.preset-scope.active {
  background: var(--tint-primary-12);
  color: var(--color-primary);
}

/* 有自定义的板块带一枚小圆点 —— 否则要逐个点开才知道哪些配过 */
.preset-scope-dot {
  width: 5px;
  height: 5px;
  border-radius: 50%;
  background: currentColor;
  opacity: 0.7;
}

.preset-scope-note {
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  line-height: 1.6;
  margin: 0 0 10px;
}

.preset-empty {
  font-size: var(--font-size-sm);
  color: var(--el-text-color-secondary);
  padding: 12px 0;
}

.preset-list {
  display: flex;
  flex-direction: column;
  gap: 2px;
  margin-bottom: 10px;
}

/* 列表行不画卡片：padding + hover 底色区分（与项目列表 .proj-item 同一套语言） */
.preset-card {
  padding: 7px 10px;
  border-radius: var(--radius-md);
  transition: background var(--transition-base);
}

.preset-card:hover {
  background: var(--bg-hover);
}

.preset-card-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.preset-card-index {
  flex-shrink: 0;
  width: 18px;
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.preset-card-label {
  flex: 1;
  min-width: 0;
}

.preset-card-acts {
  display: flex;
  gap: 2px;
  flex-shrink: 0;
}

/* 图标按钮：无背景无边框，hover 才浮出色块（与顶栏 icon 按钮同一取向） */
.preset-act-btn {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  padding: 0;
  border: none;
  border-radius: var(--radius-md);
  background: transparent;
  color: var(--el-text-color-secondary);
  cursor: pointer;
  transition: var(--transition-ui-base);
}

.preset-act-btn:hover:not(:disabled) {
  background: var(--tint-primary-12);
  color: var(--color-primary);
}

.preset-act-btn--danger:hover:not(:disabled) {
  background: var(--el-color-danger-light-9);
  color: var(--el-color-danger);
}

.preset-act-btn:disabled {
  opacity: 0.35;
  cursor: not-allowed;
}

.preset-foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
}

.preset-count {
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  font-variant-numeric: tabular-nums;
}

.model-form {
  padding: 16px;
  border: 1px solid var(--el-border-color);
  border-radius: var(--radius-xl);
  background: var(--bg-container);
  margin-top: 4px;
}

.model-form-title {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--color-text-title);
  margin-bottom: 14px;
}

.model-form-grid {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-bottom: 14px;
}

.model-form-row {
  display: grid;
  grid-template-columns: 100px 1fr;
  gap: var(--spacing-md);
  align-items: center;
}

.model-form-label {
  font-size: var(--font-size-sm);
  font-weight: 500;
  color: var(--el-text-color-regular);
  text-align: right;
  padding-right: var(--spacing-base);
}

.model-form-label .req {
  color: var(--color-danger-dark);
  margin-left: 2px;
}

.model-form-actions {
  display: flex;
  justify-content: flex-end;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.model-test-result {
  flex: 1;
  min-width: 0;
}

.model-test-badge {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: var(--font-size-sm);
  padding: 3px 10px;
  border-radius: var(--radius-lg);
  max-width: 100%;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.model-test-badge--ok {
  background: rgba(103, 194, 58, 0.12);
  color: #4caf50;
  border: 1px solid rgba(103, 194, 58, 0.3);
}

.model-test-badge--fail {
  background: rgba(245, 108, 108, 0.1);
  color: var(--color-danger-dark);
  border: 1px solid rgba(245, 108, 108, 0.25);
}

.model-test-btn {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  padding: 6px 14px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--el-border-color);
  background: transparent;
  color: var(--el-text-color-regular);
  font-size: var(--font-size-sm);
  cursor: pointer;
  transition: var(--transition-ui-base);
}

.model-test-btn:hover:not(:disabled) {
  border-color: var(--color-primary);
  color: var(--color-primary);
}

.model-test-btn:disabled {
  opacity: var(--disabled-opacity);
  cursor: not-allowed;
}

@keyframes model-spin {
  to { transform: rotate(360deg); }
}

.model-test-spin {
  display: inline-block;
  width: 12px;
  height: 12px;
  border: 2px solid currentColor;
  border-top-color: transparent;
  border-radius: 50%;
  animation: model-spin 0.7s linear infinite;
}

.preset-option-name {
  display: block;
  font-size: var(--font-size-sm);
  color: var(--color-text-title);
  font-weight: 500;
}

.preset-option-url {
  display: block;
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  margin-top: 1px;
}

:deep(.el-select-dropdown__item) {
  height: auto;
  padding: 6px 12px;
  line-height: 1.3;
}

/* 任务执行器下拉选项：右侧「未安装」小标（沿用 preset-option 的排版习惯） */
.executor-option {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.executor-option__icon { font-size: var(--font-size-base); flex: none; }

.executor-option__missing {
  margin-left: auto;
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
}

/* 选项里那个模型名：承载信息的元文字，用 --text-meta 而不是 --text-tertiary
   （后者是对比度不达 AA 的装饰档，只配给状态点/图标用）。
   这里**不设 max-width** —— 设置弹窗有大把横向空间，配合 fit-input-width=false
   让它完整显示；模型名截成 `opencode-go/space-bunny-…` 等于白显示
   （窄栏那两处 picker 才需要截断，见各自的 max-width） */
.executor-option__model {
  white-space: nowrap;
  font-size: var(--font-size-xs);
  color: var(--text-meta);
}

/* 「当前模型：xxx（别名 · 服务商）」—— 事实值，比上一条说明文字实一档。
   ⚠️ 它在 `.project-toggle` 里，会被那条「单行 + 省略号」的 hint 规则吃掉模型名；
   允许换行的覆盖写在 `.notify-hint` 旁边（三条"别截断"的 hint 放一起），别在这重复。 */
.executor-model-line {
  font-weight: 500;
}
.executor-model-line__detail {
  font-weight: 400;
  color: var(--el-text-color-secondary);
  /* 括号里那段（别名 · 服务商 / CLI 内最近使用）整体换行，别断在括号中间 ——
     窄列下 "（CLI 内最 / 近使用）" 这种断法比截断好不了多少 */
  white-space: nowrap;
}

/* ---------------- Markdown 预览主题（全局唯一） ---------------- */
/* 左列下拉 + 右列实时预览卡片。下拉弹层贴着 select 左边缘、宽度 = select 宽度，
   卡片落在 320px 之后，所以展开时弹层不会盖住正在看的预览。 */
.md-theme-panel {
  display: grid;
  grid-template-columns: 300px minmax(0, 1fr);
  gap: var(--spacing-lg);
  align-items: start;
  min-width: 0;
}

.md-theme-col {
  display: flex;
  flex-direction: column;
  gap: var(--spacing-xs);
  min-width: 0;
}

.md-theme-select {
  width: 100%;
}

.md-theme-preview {
  min-width: 0;
  border: 1px solid var(--el-border-color-lighter);
  border-radius: var(--radius-lg);
  overflow: hidden;
  /* 卡片底：主题自身会给 .md-preview 铺底色，这里只兜住加载/缺色时的观感 */
  background: var(--el-fill-color-blank);
}

.md-theme-preview__head {
  display: flex;
  align-items: center;
  gap: var(--spacing-base);
  padding: 5px 10px;
  font-size: var(--font-size-xs);
  color: var(--el-text-color-secondary);
  background: var(--el-fill-color-light);
  border-bottom: 1px solid var(--el-border-color-lighter);
}

.md-theme-preview__name {
  font-family: var(--font-mono);
  color: var(--el-text-color-primary);
}

.md-theme-preview__tag {
  margin-left: auto;
  flex: none;
  padding: 1px 8px;
  border-radius: var(--radius-pill);
  border: 1px solid var(--el-border-color-lighter);
  transition: color 0.15s, border-color 0.15s;
}

.md-theme-preview__tag.is-hover {
  color: var(--el-color-primary);
  border-color: var(--el-color-primary);
}

/* 固定高度：内容超出时由主题自己那层（overflow:auto）滚动，卡片高度不跳 */
.md-theme-preview__body {
  height: 208px;
}

/* 窄屏放不下两列：卡片落到下拉下方（弹层展开时可能压住卡片，收起后即可见） */
@media (max-width: 1100px) {
  .md-theme-panel {
    grid-template-columns: minmax(0, 1fr);
  }
}

/* 下拉项：左侧一块主题底色 + 主题名（el-option 的 slot 内容仍属本组件作用域，
   即便 dropdown 被 teleport 到 body，scoped 属性选择器也照样命中） */
.md-theme-option {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  width: 100%;
}

.md-theme-swatch {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  flex: none;
  width: 24px;
  height: 18px;
  border-radius: 4px;
  border: 1px solid var(--el-border-color-lighter);
  font-size: 11px;
  line-height: 1;
  font-weight: 600;
  overflow: hidden;
}
</style>
