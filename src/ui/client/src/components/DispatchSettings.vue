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
  「派发设置」—— g ai 主动派活的开关 + 派活时的执行器优先级。

  两件事放在一起是因为它们服务同一个目的：把活派给**更便宜的执行器**去做，
  而不是全在主 agent 这边烧 token。设置本身落在 config.json 的 ui 段
  （dispatchExecutorPriority / agentProactiveDispatch）：
    · 顶层新键会被 config.js 的 saveConfig 随 `...projectConfig` 吞进项目级配置；
    · ui 段走 save-ui-settings 的按 key 浅合并，不会跟别处的整段 ui 快照打架。

  为什么顺序只能前端算：执行器"装没装"的唯一数据源是 /api/check-tools（toolsStore），
  服务端没有这份数据。这里排好序，派活时挑第一个已安装的，再把**具体 id**
  随请求体发过去（见 composables/useTaskExecutorSelection 的 dispatchTarget）。

  样式：平铺行 + hover 底色，不套"圆角 + 单 border"的卡片 —— 与工作台其它列表一致。
-->
<script setup lang="ts">
import { computed } from 'vue'
import { $t } from '@/lang/static'
import { ArrowUp, ArrowDown, X as Close, Plus } from 'kubai-icons-vue/line'
import { useConfigStore } from '@/stores/configStore'
import { useTaskExecutorSelection } from '@/composables/useTaskExecutorSelection'
import { TASK_EXECUTOR_OPTIONS, taskExecutorName, type TaskExecutorId } from '@/utils/taskExecutor'
import { AGENT_ENGINE_OPTIONS, isAgentEngineId, type AgentEngineId } from '@/utils/agentEngine'
import { buildModelPickerOptions } from '@/utils/modelPickerOptions'
import TaskExecutorIcon from '@components/TaskExecutorIcon.vue'
import ModelPickerOption from '@components/ModelPickerOption.vue'

const configStore = useConfigStore()
const { availability, dispatchTarget, noExecutorInstalled, executorModelText, executorModelTitle } = useTaskExecutorSelection()

const list = computed<TaskExecutorId[]>(() => configStore.ui.dispatchExecutorPriority)
const configuredModels = computed<Record<string, string>>(() => configStore.ui.dispatchExecutorModels || {})
const modelHubAvailable = computed(() => configStore.modelHubAvailable === true)
const chatTheme = computed<'light' | 'dark'>(() => configStore.resolvedTheme === 'dark' ? 'dark' : 'light')
// 选项与主 Agent 控制台的派发模型下拉共用一份口径（模型 logo + 供应商名/图标）
const modelOptions = computed(() => buildModelPickerOptions(configStore.models, chatTheme.value))

/** 某执行器当前配置的模型（空串 = 跟随 CLI 自带模型，走 CLI 自己的登录态/积分） */
function executorModel(id: TaskExecutorId): string {
  return String(configuredModels.value[id] || '')
}

/** 选执行器模型：立刻落盘 ui.dispatchExecutorModels（空串保留，表示跟随 CLI 自带模型） */
function pickExecutorModel(id: TaskExecutorId, value: unknown) {
  const next = { ...configuredModels.value, [id]: typeof value === 'string' ? value : '' }
  void configStore.saveDispatchSettings({ dispatchExecutorModels: next })
}
const proactive = computed(() => configStore.ui.agentProactiveDispatch)
const canAdd = computed(() => TASK_EXECUTOR_OPTIONS.some(opt => !list.value.includes(opt.id)))

/** 每次改动立刻落盘：拖动/上下移这种动作没有"保存"按钮，攒着丢了最气人 */
function persist(next: TaskExecutorId[]) {
  void configStore.saveDispatchSettings({ dispatchExecutorPriority: next })
}

function move(index: number, delta: number) {
  const next = [...list.value]
  const target = index + delta
  if (target < 0 || target >= next.length) return
  ;[next[index], next[target]] = [next[target], next[index]]
  persist(next)
}

function remove(id: TaskExecutorId) {
  persist(list.value.filter(item => item !== id))
}

function add(id: unknown) {
  if (typeof id !== 'string') return
  if (list.value.includes(id as TaskExecutorId)) return
  persist([...list.value, id as TaskExecutorId])
}

function toggleProactive(value: boolean) {
  void configStore.saveDispatchSettings({ agentProactiveDispatch: value })
}

/** 静态可选引擎（不含跨机器 peer —— 对端清单是运行期动态的，不能当全局默认） */
const defaultEngineOptions = computed(() => AGENT_ENGINE_OPTIONS
  .filter(o => o.id === 'gai' || !String(o.id).startsWith('peer:')) as Array<{ id: 'gai' | TaskExecutorId; name: string }>)

function isEngineMissing(id: 'gai' | TaskExecutorId): boolean {
  return id !== 'gai' && availability.value[id] === false
}

/** 默认主 Agent（新建会话使用）：写入 config.json 的 agentEngine；面板的新建会话默认值会同步跟着变 */
async function pickDefaultEngine(value: unknown) {
  if (typeof value !== 'string' || !isAgentEngineId(value)) return
  await configStore.saveAiSettings({ agentEngine: value as AgentEngineId })
}

/** 只读展示用：链尾那句"当前会用 xxx" */
const targetName = computed(() => taskExecutorName(dispatchTarget.value))
</script>

<template>
  <section class="dps">
    <header class="dps__head">
      <h3 class="dps__title">{{ $t('@AGENT:派发设置') }}</h3>
      <p class="dps__intro">
        {{ $t('@AGENT:g ai 可以把活派给本地 CLI 执行器去做 —— 它们的 token 通常比主 agent 便宜。') }}
      </p>
    </header>

    <!-- ⓪ 默认主 Agent：新建智能体会话使用哪个引擎（写 config.json 的 agentEngine） -->
    <div class="dps__block">
      <div class="dps__block-head">
        <span class="dps__row-name">{{ $t('@AGENT:默认主 Agent') }}</span>
        <span class="dps__target">{{ $t('@AGENT:新建会话使用') }}</span>
      </div>
      <div class="dps__engine">
        <el-select
          :model-value="configStore.agentEngine"
          class="dps__engine-select"
          :aria-label="$t('@AGENT:默认主 Agent')"
          @update:model-value="pickDefaultEngine"
        >
          <el-option
            v-for="opt in defaultEngineOptions"
            :key="opt.id"
            :label="opt.name"
            :value="opt.id"
          >
            <span class="dps__engine-opt">
              <span>{{ opt.name }}</span>
              <span v-if="isEngineMissing(opt.id)" class="dps__missing">
                {{ $t('@42BB9:未安装') }}
              </span>
            </span>
          </el-option>
        </el-select>
        <span class="dps__row-hint">
          {{ $t('@AGENT:主 Agent 用哪个引擎跑对话；改完新建会话生效，已建立的会话保持不变。') }}
        </span>
      </div>
    </div>

    <!-- ① 主动派活 -->
    <div class="dps__row dps__row--switch">
      <div class="dps__row-main">
        <span class="dps__row-name">{{ $t('@AGENT:让 g ai 主动派活') }}</span>
        <span class="dps__row-hint">
          {{ $t('@AGENT:遇到要改多个文件、跑构建测试这类活，它直接派出去，不再自己从头做；问答与单文件小改仍自己做。') }}
        </span>
      </div>
      <el-switch
        :model-value="proactive"
        class="dps__switch"
        @update:model-value="toggleProactive"
      />
    </div>

    <!-- ② 执行器优先级 -->
    <div class="dps__block">
      <div class="dps__block-head">
        <span class="dps__row-name">{{ $t('@AGENT:派活执行器优先级') }}</span>
        <span
          v-if="list.length"
          class="dps__target"
          :class="{ 'dps__target--missing': noExecutorInstalled }"
        >
          {{ noExecutorInstalled
            ? $t('@AGENT:未安装执行器')
            : $t('@AGENT:当前会用：{name}', { name: targetName }) }}
        </span>
      </div>

      <p v-if="!list.length" class="dps__empty">
        {{ noExecutorInstalled
          ? $t('@WORKBENCH:未检测到本地可用的 CLI 执行器，无法派发任务')
          : $t('@AGENT:还没排优先级 —— 派活沿用下拉里选中的那个执行器。') }}
      </p>

      <ul v-else class="dps__list">
        <li v-for="(id, index) in list" :key="id" class="dps__item">
          <span class="dps__order">{{ index + 1 }}</span>
          <TaskExecutorIcon :executor="id" class="dps__icon" />
          <span class="dps__name">{{ taskExecutorName(id) }}</span>
          <template v-if="modelHubAvailable">
            <el-select
              :model-value="executorModel(id)"
              class="dps__model-select"
              size="small"
              :placeholder="$t('@AGENT:跟随 CLI 自带模型')"
              :aria-label="$t('@AGENT:派活时这个执行器使用的模型')"
              :title="executorModelTitle(id) || $t('@AGENT:派活时这个执行器使用的模型')"
              @update:model-value="pickExecutorModel(id, $event)"
            >
              <el-option :label="$t('@AGENT:跟随 CLI 自带模型')" value="" />
              <el-option
                v-for="opt in modelOptions"
                :key="opt.value"
                :label="opt.label"
                :value="opt.value"
              >
                <ModelPickerOption
                  :label="opt.label"
                  :logo="opt.logo"
                  :family-logo="opt.familyLogo"
                  :provider="opt.provider"
                />
              </el-option>
            </el-select>
            <span
              v-if="executorModelText(id)"
              class="dps__model dps__model--probe"
              :title="executorModelTitle(id)"
            >{{ executorModelText(id) }}</span>
          </template>
          <span
            v-else-if="executorModelText(id)"
            class="dps__model"
            :title="executorModelTitle(id)"
          >{{ executorModelText(id) }}</span>
          <span v-if="!availability[id]" class="dps__missing">{{ $t('@42BB9:未安装') }}</span>
          <span class="dps__actions">
            <button
              type="button"
              class="dps__act"
              :disabled="index === 0"
              :title="$t('@AGENT:往前挪一位')"
              :aria-label="$t('@AGENT:往前挪一位')"
              @click="move(index, -1)"
            >
              <el-icon><ArrowUp /></el-icon>
            </button>
            <button
              type="button"
              class="dps__act"
              :disabled="index === list.length - 1"
              :title="$t('@AGENT:往后挪一位')"
              :aria-label="$t('@AGENT:往后挪一位')"
              @click="move(index, 1)"
            >
              <el-icon><ArrowDown /></el-icon>
            </button>
            <button
              type="button"
              class="dps__act dps__act--danger"
              :title="$t('@AGENT:移出优先级')"
              :aria-label="$t('@AGENT:移出优先级')"
              @click="remove(id)"
            >
              <el-icon><Close /></el-icon>
            </button>
          </span>
        </li>
      </ul>

      <el-dropdown v-if="canAdd" trigger="click" class="dps__add" @command="add">
        <button type="button" class="dps__add-btn">
          <el-icon><Plus /></el-icon>
          <span>{{ $t('@AGENT:添加执行器') }}</span>
        </button>
        <template #dropdown>
          <el-dropdown-menu>
            <el-dropdown-item
              v-for="opt in TASK_EXECUTOR_OPTIONS.filter(o => !list.includes(o.id))"
              :key="opt.id"
              :command="opt.id"
            >
              <span class="dps__add-item">
                <TaskExecutorIcon :executor="opt.id" class="dps__icon" />
                <span>{{ opt.name }}</span>
                <span v-if="!availability[opt.id]" class="dps__missing">{{ $t('@42BB9:未安装') }}</span>
              </span>
            </el-dropdown-item>
          </el-dropdown-menu>
        </template>
      </el-dropdown>

      <p class="dps__foot">
        {{ noExecutorInstalled
          ? $t('@WORKBENCH:未检测到本地可用的 CLI 执行器，无法派发任务')
          : $t('@AGENT:派活时从列表头开始，挑第一个本机已安装的执行器；一个都没装就沿用下拉里的选择。') }}
      </p>
    </div>
  </section>
</template>

<style scoped lang="scss">
.dps {
  display: flex;
  flex-direction: column;
  gap: 16px;
  /* 分区之间的分隔线交给宿主（AgentPromptSettings 的 .aps__card 兄弟选择器）——
     自己画一条，放在右栏顶部会多出一条压在整个页头下面的横线 */
  min-width: 0;
}

.dps__head {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.dps__title {
  margin: 0;
  /* 2026-12-25：15px off-scale → 16（区块标题） */
  font-size: var(--font-size-md);
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-primary);
}

.dps__intro,
.dps__foot,
.dps__empty {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.65;
  color: var(--text-meta);
}

.dps__row,
.dps__item {
  display: flex;
  align-items: center;
  gap: 10px;
  border-radius: var(--radius-md);
  transition: background-color var(--transition-fast) var(--ease-custom);
}

.dps__row--switch {
  align-items: flex-start;
  gap: 14px;
  padding: 12px 14px;
  background: var(--bg-subtle);
  border: 1px solid var(--border-color-light, var(--border-color));
}

.dps__row-main {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
  flex: 1;
}

.dps__row-name {
  font-size: var(--font-size-mid);
  font-weight: 500;
  line-height: 1.45;
  color: var(--text-primary);
}

.dps__row-hint {
  font-size: var(--font-size-sm);
  line-height: 1.65;
  color: var(--text-meta);
}

.dps__switch {
  flex-shrink: 0;
  margin-top: 1px;
}

.dps__block {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.dps__engine {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 10px;
}

.dps__engine-select {
  width: 200px;
  flex-shrink: 0;
}

.dps__engine-opt {
  display: flex;
  align-items: center;
  gap: 8px;
}

.dps__block-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  min-height: 22px;
  padding: 0 2px;
}

.dps__target {
  /* 2026-12-25：11.5px off-scale → 12 */
  font-size: var(--font-size-sm);
  line-height: 1.6;
  color: var(--text-meta);
  padding: 1px 8px;
  border-radius: var(--radius-pill, 999px);
  background: var(--bg-subtle);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
  max-width: 55%;
}

.dps__target--missing {
  color: var(--role-error-ink, var(--color-danger));
  background: color-mix(in srgb, var(--role-error-ink, var(--color-danger)) 10%, transparent);
}

.dps__empty {
  padding: 12px 14px;
  border: 1px dashed var(--border-color);
  border-radius: var(--radius-lg);
}

.dps__list {
  list-style: none;
  margin: 0;
  padding: 0;
  display: flex;
  flex-direction: column;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  overflow: hidden;
  background: var(--bg-subtle);
}

.dps__item {
  padding: 8px 10px;
  border-radius: 0;
}

.dps__item + .dps__item {
  border-top: 1px solid var(--border-color-light, var(--border-color));
}

.dps__item:hover {
  background: var(--bg-hover);
}

.dps__order {
  width: 18px;
  height: 18px;
  flex-shrink: 0;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  border-radius: 50%;
  background: var(--bg-panel);
  font-size: var(--font-size-xs);
  line-height: 1;
  color: var(--text-secondary);
  font-variant-numeric: tabular-nums;
}

.dps__icon {
  width: 17px;
  height: 17px;
  flex-shrink: 0;
}

.dps__name {
  font-size: var(--font-size-mid);
  color: var(--text-primary);
  white-space: nowrap;
}

.dps__model {
  font-size: var(--font-size-sm);
  color: var(--text-meta);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.dps__model-select {
  width: 170px;
  flex-shrink: 0;
}

/* CLI 配置探测结果：只读参考信息，弱于下拉 */
.dps__model--probe {
  font-size: var(--font-size-xs);
  opacity: 0.8;
  min-width: 0;
}

.dps__missing {
  font-size: var(--font-size-xs);
  color: var(--role-error-ink, var(--color-danger));
  opacity: 0.85;
  flex-shrink: 0;
}

.dps__actions {
  margin-left: auto;
  display: flex;
  align-items: center;
  gap: 2px;
  flex-shrink: 0;
}

/* 危险动作静息灰、hover 才红（与工作台其它图标按钮同一套手势） */
.dps__act {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 24px;
  height: 24px;
  padding: 0;
  border: 0;
  border-radius: var(--radius-base);
  background: transparent;
  color: var(--text-meta);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
    background-color var(--transition-fast) var(--ease-custom);
}

.dps__act:hover:not(:disabled) {
  background: var(--bg-active);
  color: var(--text-primary);
}

.dps__act--danger:hover:not(:disabled) {
  color: var(--role-error-ink, var(--color-danger));
}

.dps__act:disabled {
  opacity: 0.3;
  cursor: not-allowed;
}

.dps__act:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 1px;
}

.dps__add {
  align-self: stretch;
  margin: 0;
  display: block;
}

.dps__add-btn {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  width: 100%;
  height: 32px;
  padding: 0 10px;
  box-sizing: border-box;
  border: 1px dashed var(--border-color);
  border-radius: var(--radius-lg);
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-family: inherit;
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
    border-color var(--transition-fast) var(--ease-custom),
    background-color var(--transition-fast) var(--ease-custom);
}

.dps__add-btn:hover {
  color: var(--color-primary);
  border-color: color-mix(in srgb, var(--color-primary) 45%, var(--border-color));
  background: var(--tint-primary-04);
}

.dps__add-btn:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 1px;
}

.dps__add-item {
  display: flex;
  align-items: center;
  gap: 8px;
}
</style>
