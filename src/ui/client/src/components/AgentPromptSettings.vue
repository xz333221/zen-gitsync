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
  智能体视图 · 「设置」Tab 里的提示词设置。

  两块提示词，来源不同、存的地方也不同，别把它们当成一件事：
    ① g ai 智能体的默认提示词 —— config.json 的 agentDefaultPrompt（走 /api/config/save-ai-settings）
    ② 派发任务的提示词 —— orchestrator.json 的 defaultPrompt / projectPrompts，
       和工作台「预设提示词」是**同一份数据**（同一组接口），在哪边改都一样。
       这里不自己拼提示词、也不自己存一份镜像 —— 两边各存一份必然分叉。

  两块都会在**和 g ai 对话时**每轮注入（服务端 chatPrompts.js 现读现拼，只进请求副本、
  不落会话历史），所以改完下一次发消息就生效，不需要新开会话。

  版式：宽面板分两栏（左＝两块提示词这种长文本，右＝派发设置 / 跨机器这种开关类），
  窄面板（悬浮 dock 的 560px）自动回落成单栏，顺序仍是"提示词 → 派发设置 → 跨机器"。
  以前是一列 max-width:860 靠左摆，1700px 的窗口右边空掉近一半 —— 内容没变，只是没地方放。
  分区用「标题 + 分隔线」平铺，不做"圆角 + 单 border"的卡片（与本页其它面板一套语言）。
-->
<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { $t } from '@/lang/static'
import PeerSettingsPanel from './PeerSettingsPanel.vue'
import CloudRelaySettingsPanel from './CloudRelaySettingsPanel.vue'
import { ElMessage } from 'element-plus'
import { useConfigStore } from '@/stores/configStore'
import { useOrchestrator } from '@/composables/useOrchestrator'
import { canonicalProjectPath, getFolderNameFromPath } from '@/utils/path'

const configStore = useConfigStore()
const {
  defaultPrompt,
  projectPrompts,
  loadOrchestrator,
  saveDefaultPrompt,
  saveProjectPrompt,
} = useOrchestrator()

/** g ai 默认提示词上限：与服务端 AGENT_DEFAULT_PROMPT_MAX 对齐（20000） */
const GAI_MAX_CHARS = 20000
/** 派发任务的提示词上限：与服务端 MAX_DEFAULT_PROMPT_CHARS 对齐（4000） */
const MAX_CHARS = 4000

// ── ⓪ 欢迎页快捷提示词来源 ───────────────────────────────
// default = 预设提示词（内置 / 自定义，在「通用设置 → AI 模型配置」里编辑）
// ai      = 按最近对话 + 项目清单由 Agent 现场生成，每条带对应文件空间
const presetModeDraft = ref<'default' | 'ai'>(configStore.agentPresetMode === 'ai' ? 'ai' : 'default')
const savingPresetMode = ref(false)
const presetModeSaved = ref(false)
const presetModeDirty = computed(() =>
  presetModeDraft.value !== (configStore.agentPresetMode === 'ai' ? 'ai' : 'default')
)

// 别的入口（通用设置）改了来源后，本页草稿跟着对齐（仅在没有未保存改动时）
watch(() => configStore.agentPresetMode, (mode) => {
  if (!presetModeDirty.value) presetModeDraft.value = mode === 'ai' ? 'ai' : 'default'
})

async function savePresetMode() {
  if (savingPresetMode.value || !presetModeDirty.value) return
  savingPresetMode.value = true
  try {
    const ok = await configStore.saveAiSettings({ agentPresetMode: presetModeDraft.value })
    if (ok) {
      presetModeSaved.value = true
      ElMessage.success($t('@AGENT:已保存快捷提示词来源'))
    }
  } finally {
    savingPresetMode.value = false
  }
}

// ── ① g ai 智能体的默认提示词 ─────────────────────────────
const gaiDraft = ref('')
const savingGai = ref(false)
const gaiSaved = ref(false)

// 草稿从 store 抄一次（store 是全局单例，别在每次渲染时重置，否则打字会被覆盖）
const gaiStored = computed(() => configStore.agentDefaultPrompt || '')
const gaiDirty = computed(() => gaiDraft.value.trim() !== gaiStored.value.trim())

async function saveGai() {
  if (savingGai.value || !gaiDirty.value) return
  savingGai.value = true
  try {
    const ok = await configStore.saveAiSettings({ agentDefaultPrompt: gaiDraft.value })
    if (ok) {
      // 以回执为准（服务端会截断到上限），别让输入框显示得跟磁盘不一致
      gaiDraft.value = gaiStored.value
      gaiSaved.value = true
      ElMessage.success($t('@AGENT:已保存 g ai 默认提示词'))
    }
  } finally {
    savingGai.value = false
  }
}

// ── ② 派发任务的提示词（与工作台同一份）────────────────────
// 项目级这一栏跟着**当前项目**走：这里的对话就是在这个项目里跑的，
// 与派发时"按落点项目解析"是同一个口径（服务端 resolveDispatchPrompt）。
const projectPath = computed(() => configStore.currentDirectory || '')
const projectName = computed(() => getFolderNameFromPath(projectPath.value) || projectPath.value)
const projectPrompt = computed(() => {
  const key = canonicalProjectPath(projectPath.value)
  return (key && projectPrompts.value?.[key]?.prompt) || ''
})

const globalDraft = ref('')
const projectDraft = ref('')
const savingDispatch = ref(false)
const dispatchSaved = ref(false)
/** 编排状态没读到时给一句说明 —— 否则两栏显示为空，用户会以为"我的设置丢了" */
const dispatchLoadFailed = ref(false)

const dispatchDirty = computed(() =>
  globalDraft.value.trim() !== (defaultPrompt.value || '').trim()
  || (!!projectPath.value && projectDraft.value.trim() !== projectPrompt.value.trim())
)

/** 把服务端值抄成草稿。切项目 / 首次加载完都要抄一次 */
function syncDispatchDraft() {
  globalDraft.value = defaultPrompt.value || ''
  projectDraft.value = projectPrompt.value
}

onMounted(async () => {
  gaiDraft.value = gaiStored.value
  syncDispatchDraft()
  // 编排状态里才有派发提示词。失败不弹错（面板本身还能用，只是这两栏显示为空）
  const ok = await loadOrchestrator(true)
  dispatchLoadFailed.value = !ok
  if (ok) syncDispatchDraft()
})

async function saveDispatch() {
  if (savingDispatch.value || !dispatchDirty.value) return
  savingDispatch.value = true
  try {
    let ok = true
    const nextGlobal = globalDraft.value.trim()
    if (nextGlobal !== (defaultPrompt.value || '').trim()) {
      ok = await saveDefaultPrompt(nextGlobal)
    }
    const nextProject = projectDraft.value.trim()
    if (ok && projectPath.value && nextProject !== projectPrompt.value.trim()) {
      ok = await saveProjectPrompt(projectPath.value, nextProject)
    }
    if (ok) {
      syncDispatchDraft()
      dispatchSaved.value = true
    }
  } finally {
    savingDispatch.value = false
  }
}
</script>

<template>
  <div class="aps">
    <div class="aps__scroll">
      <header class="aps__head">
        <h3 class="aps__title">{{ $t('@AGENT:提示词设置') }}</h3>
        <p class="aps__intro">
          {{ $t('@AGENT:这里配的两块提示词，和 g ai 对话时每一轮都会自动带上。改完下一次发消息就生效，不用新开会话。') }}
        </p>
      </header>

      <div class="aps__cols">
        <!-- 左栏：两块提示词 —— 长文本，占宽的那一侧 -->
        <div class="aps__col aps__col--main">
          <!-- ── ⓪ 欢迎页快捷提示词来源 ── -->
          <section class="aps__card aps__card--presetmode">
            <div class="aps__card-head">
              <h4 class="aps__card-title">{{ $t('@AGENT:欢迎页快捷提示词') }}</h4>
            </div>
            <p class="aps__hint">
              {{ $t('@AGENT:欢迎页快捷提示词的来源：默认用固定预设；选 Agent 生成时，会根据最近对话和项目清单现场生成带文件空间的建议卡片。默认提示词在「通用设置 → AI 模型配置 → 预设提示词」里编辑。') }}
            </p>
            <div class="aps__modes" role="group" :aria-label="$t('@AGENT:欢迎页快捷提示词')">
              <button
                type="button"
                class="aps__mode"
                :class="{ 'is-active': presetModeDraft === 'default' }"
                :aria-pressed="presetModeDraft === 'default'"
                @click="presetModeDraft = 'default'"
              >
                <span class="aps__mode-dot" aria-hidden="true" />
                <span class="aps__mode-text">
                  <span class="aps__mode-title">{{ $t('@AGENT:默认提示词') }}</span>
                  <small class="aps__mode-desc">{{ $t('@AGENT:内置或自定义的固定预设') }}</small>
                </span>
              </button>
              <button
                type="button"
                class="aps__mode"
                :class="{ 'is-active': presetModeDraft === 'ai' }"
                :aria-pressed="presetModeDraft === 'ai'"
                @click="presetModeDraft = 'ai'"
              >
                <span class="aps__mode-dot" aria-hidden="true" />
                <span class="aps__mode-text">
                  <span class="aps__mode-title">{{ $t('@AGENT:Agent 生成') }}</span>
                  <small class="aps__mode-desc">{{ $t('@AGENT:按最近对话生成，带对应文件空间') }}</small>
                </span>
              </button>
            </div>
            <div class="aps__foot">
              <span v-if="presetModeSaved && !presetModeDirty" class="aps__saved">{{ $t('@AGENT:已保存') }}</span>
              <span class="aps__spacer" />
              <button
                type="button"
                class="aps__btn aps__btn--primary"
                :disabled="savingPresetMode || !presetModeDirty"
                @click="savePresetMode"
              >{{ savingPresetMode ? $t('@AGENT:保存中…') : $t('@AGENT:保存') }}</button>
            </div>
          </section>

          <!-- ── ① g ai 智能体的默认提示词 ── -->
          <section class="aps__card aps__card--gai">
            <div class="aps__card-head">
              <h4 class="aps__card-title">{{ $t('@AGENT:g ai 智能体的默认提示词') }}</h4>
              <span class="aps__count">{{ gaiDraft.length }} / {{ GAI_MAX_CHARS }}</span>
            </div>
            <p class="aps__hint">
              {{ $t('@AGENT:只作用于 g ai 自己：每次对话都会带上（定时任务也一样）。派发出去的任务读不到这一段。') }}
            </p>
            <textarea
              id="aps-gai"
              v-model="gaiDraft"
              class="aps__area"
              rows="6"
              :maxlength="GAI_MAX_CHARS"
              :placeholder="$t('@AGENT:例如：回答用中文；改完代码先跑一遍验证再汇报；不要动 dist 目录')"
            />
            <div class="aps__foot">
              <span v-if="gaiSaved && !gaiDirty" class="aps__saved">{{ $t('@AGENT:已保存') }}</span>
              <span class="aps__spacer" />
              <button
                type="button"
                class="aps__btn aps__btn--primary"
                :disabled="savingGai || !gaiDirty"
                @click="saveGai"
              >{{ savingGai ? $t('@AGENT:保存中…') : $t('@AGENT:保存') }}</button>
            </div>
          </section>

          <!-- ── ② 派发任务的提示词 ── -->
          <section class="aps__card aps__card--dispatch">
            <div class="aps__card-head">
              <h4 class="aps__card-title">{{ $t('@AGENT:派发任务的提示词') }}</h4>
            </div>
            <p class="aps__hint">
              {{ $t('@AGENT:与工作台「预设提示词」是同一份设置，在哪边改都一样。派发任务时附加在指令之前，和 g ai 对话时也会带上。') }}
            </p>

            <div class="aps__field">
              <div class="aps__card-head">
                <label class="aps__label" for="aps-global">{{ $t('@AGENT:全局提示词') }}</label>
                <span class="aps__count">{{ globalDraft.length }} / {{ MAX_CHARS }}</span>
              </div>
              <textarea
                id="aps-global"
                v-model="globalDraft"
                class="aps__area"
                rows="5"
                :maxlength="MAX_CHARS"
                :placeholder="$t('@AGENT:对所有项目生效。例如：回答用中文；改完代码必须跑一遍测试；不要动 dist 目录')"
              />
            </div>

            <div class="aps__field">
              <div class="aps__card-head">
                <label class="aps__label" for="aps-project">
                  {{ projectPath ? $t('@AGENT:「{name}」的项目提示词', { name: projectName }) : $t('@AGENT:项目提示词') }}
                </label>
                <span v-if="projectPath" class="aps__count">{{ projectDraft.length }} / {{ MAX_CHARS }}</span>
              </div>
              <textarea
                id="aps-project"
                v-model="projectDraft"
                class="aps__area"
                rows="5"
                :maxlength="MAX_CHARS"
                :disabled="!projectPath"
                :placeholder="projectPath
                  ? $t('@AGENT:只在这个项目派发/对话时附加。例如：包管理器用 pnpm；改动集中在 src/ui 下')
                  : $t('@AGENT:当前没有打开项目，项目级提示词暂时不能设置')"
              />
              <p class="aps__hint">
                {{ projectPath
                  ? $t('@AGENT:项目提示词追加在全局提示词之后（不覆盖全局），在「{name}」里派发或对话时一起带上', { name: projectName })
                  : $t('@AGENT:先在左上角切到一个项目，才能设置它的提示词') }}
              </p>
            </div>

            <div class="aps__foot">
              <span v-if="dispatchSaved && !dispatchDirty" class="aps__saved">{{ $t('@AGENT:已保存') }}</span>
              <span v-else-if="dispatchLoadFailed" class="aps__saved">{{ $t('@AGENT:读取设置失败，请稍后重试') }}</span>
              <span class="aps__spacer" />
              <button
                type="button"
                class="aps__btn aps__btn--primary"
                :disabled="savingDispatch || !dispatchDirty"
                @click="saveDispatch"
              >{{ savingDispatch ? $t('@AGENT:保存中…') : $t('@AGENT:保存') }}</button>
            </div>
          </section>
        </div>

        <!-- 右栏：开关类的设置（派发 / 跨机器）。与左栏在**同一个滚动容器**里：
             再开一个 flex:1 的兄弟节点会在窄面板里各分一半高度、各滚各的。 -->
        <div class="aps__col aps__col--side">
          <!-- 宿主追加的设置块（派发设置） -->
          <section class="aps__card aps__card--runtime">
            <slot />
          </section>

          <!-- ── ③ 跨机器 ──
               为什么在"智能体设置"里而不是全局设置：这是"另一个 g ai"的能力矩阵
               （让不让别人问我 / 我能问谁），用户找它时想的是智能体，不是应用偏好。
               面板本身自管读写（点保存即生效），所以这里不需要 footer。 -->
          <section class="aps__card aps__card--peer">
            <div class="aps__card-head">
              <h4 class="aps__card-title">{{ $t('@AGENT:跨机器') }}</h4>
            </div>
            <p class="aps__hint">
              {{ $t('@AGENT:配对之后，别的机器上的 g ai 就能问你；你也能在对话里让它去问对方。改完即刻生效。') }}
            </p>
            <PeerSettingsPanel />
          </section>

          <!-- ── ④ 模型中心连接 ──
               型号中心（ai.flowdash.cn）做中介：本机主动出站连过去，手机网页就能看到
               本机项目/会话并继续聊天。绑定令牌只落本机配置，接口不回显。 -->
          <section class="aps__card aps__card--cloud">
            <div class="aps__card-head">
              <h4 class="aps__card-title">{{ $t('@AGENT:模型中心连接') }}</h4>
            </div>
            <p class="aps__hint">
              {{ $t('@AGENT:绑定模型中心后，手机网页可以查看本机项目与会话并继续聊天。') }}
            </p>
            <CloudRelaySettingsPanel />
          </section>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped lang="scss">
.aps {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-container);
  overflow: hidden;
  /* 两栏的判据用**面板自己**的宽度，不用视口宽度：
     同一份面板既要撑满 1700px 的工作区，也要塞进悬浮 dock 的 560px，
     视口永远是满的，媒体查询在这儿会判错 */
  container-type: inline-size;
}

/* 面板自己滚：两块 textarea 在矮窗口里会比可用高度高 */
.aps__scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 22px 24px 40px;
  display: flex;
  flex-direction: column;
  gap: 20px;
  line-height: 1.55;
}

.aps__head {
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--border-color);
}
.aps__title {
  margin: 0;
  /* 2026-12-25 字号阶梯：页面标题 18 → 20（off-scale 值收进 token） */
  font-size: var(--font-size-xl);
  font-weight: 600;
  letter-spacing: 0.01em;
  color: var(--text-primary);
}
.aps__intro {
  margin: 0;
  max-width: 82ch;
  /* 2026-12-25：12.5px off-scale → 13（说明段） */
  font-size: var(--font-size-mid);
  line-height: 1.65;
  color: var(--text-meta);
}

/* 窄（dock 560px）单栏；宽了才分两栏，右栏用一条竖线跟左栏分开 */
.aps__cols {
  display: grid;
  grid-template-columns: minmax(0, 1fr);
  gap: 0;
  align-items: start;
}
@container (min-width: 900px) {
  .aps__cols {
    grid-template-columns: minmax(0, 1.18fr) minmax(0, 1fr);
  }
  .aps__col--side {
    margin-left: 32px;
    padding-left: 32px;
    border-left: 1px solid var(--border-color);
  }
}

.aps__col {
  display: flex;
  flex-direction: column;
  gap: 0;
  min-width: 0;
}

@container (min-width: 900px) {
  .aps__col--main {
    /* 让左栏文字与右侧按钮的右边缘都停在同一条竖线上 */
    padding-right: 2px;
  }
}

/* 分区走「标题 + 分隔线」平铺，不画圆角 + 单 border 的卡片 */
.aps__modes {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
  gap: 10px;
}

.aps__mode {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 11px 12px;
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  background: var(--bg-container);
  color: var(--text-primary);
  font-family: inherit;
  text-align: left;
  cursor: pointer;
  transition: border-color var(--transition-fast) var(--ease-custom),
    background-color var(--transition-fast) var(--ease-custom);
}

.aps__mode:hover {
  border-color: var(--border-input-hover);
  background: var(--bg-hover);
}

.aps__mode:focus-visible {
  outline: var(--focus-outline);
  outline-offset: 1px;
}

.aps__mode.is-active {
  border-color: color-mix(in srgb, var(--color-primary) 58%, var(--border-color));
  background: var(--tint-primary-06);
}

.aps__mode-dot {
  position: relative;
  flex: 0 0 auto;
  width: 15px;
  height: 15px;
  margin-top: 1px;
  border-radius: 50%;
  border: 1.5px solid var(--border-input-hover);
  background: transparent;
  transition: border-color var(--transition-fast) var(--ease-custom);
}

.aps__mode.is-active .aps__mode-dot {
  border-color: var(--color-primary);
}

.aps__mode.is-active .aps__mode-dot::after {
  content: '';
  position: absolute;
  inset: 2.5px;
  border-radius: 50%;
  background: var(--color-primary);
}

.aps__mode-text {
  display: flex;
  flex-direction: column;
  gap: 2px;
  min-width: 0;
}

.aps__mode-title {
  font-size: var(--font-size-mid);
  font-weight: 600;
  line-height: 1.4;
}

.aps__mode.is-active .aps__mode-title {
  color: var(--text-primary);
}

.aps__mode-desc {
  font-size: var(--font-size-xs);
  line-height: 1.5;
  color: var(--text-meta);
}

.aps__card {
  display: flex;
  flex-direction: column;
  gap: 10px;
}
.aps__card + .aps__card {
  margin-top: 24px;
  padding-top: 24px;
  border-top: 1px solid var(--border-color);
}
.aps__card-head {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 20px;
}
.aps__card-title {
  margin: 0;
  /* 2026-12-25：15px off-scale → 16（卡片标题） */
  font-size: var(--font-size-md);
  font-weight: 600;
  line-height: 1.4;
  color: var(--text-primary);
}
.aps__label {
  font-size: var(--font-size-sm);
  font-weight: 600;
  color: var(--text-secondary);
}
.aps__count {
  margin-left: auto;
  flex: 0 0 auto;
  padding: 1px 7px;
  border-radius: var(--radius-pill, 999px);
  background: var(--bg-subtle);
  font-size: var(--font-size-xs);
  line-height: 1.6;
  color: var(--text-meta);
  font-variant-numeric: tabular-nums;
}
.aps__field { display: flex; flex-direction: column; gap: 6px; }
.aps__hint {
  margin: 0;
  font-size: var(--font-size-sm);
  line-height: 1.65;
  color: var(--text-meta);
}

.aps__area {
  width: 100%;
  box-sizing: border-box;
  resize: vertical;
  min-height: 108px;
  max-height: 320px;
  padding: 10px 12px;
  font-size: var(--font-size-mid);
  font-family: inherit;
  line-height: 1.6;
  color: var(--text-primary);
  background: var(--bg-subtle);
  border: 1px solid var(--border-color);
  border-radius: var(--radius-lg);
  outline: none;
  transition: border-color var(--transition-fast) var(--ease-custom),
    background-color var(--transition-fast) var(--ease-custom),
    box-shadow var(--transition-fast) var(--ease-custom);

  &:hover:not(:disabled) {
    border-color: var(--border-input-hover);
  }
  &:focus {
    border-color: var(--color-primary);
    background: var(--bg-container);
    box-shadow: 0 0 0 3px var(--tint-primary-12);
  }
  &::placeholder { color: var(--text-meta); }
  &:disabled { opacity: var(--disabled-opacity); cursor: not-allowed; }
}

.aps__foot {
  display: flex;
  align-items: center;
  gap: 10px;
  min-height: 32px;
  padding-top: 2px;
}
.aps__spacer { flex: 1; }
.aps__saved {
  font-size: var(--font-size-sm);
  color: var(--role-done-ink, var(--text-meta));
}
.aps__btn {
  height: 32px;
  border: 1px solid transparent;
  background: transparent;
  color: var(--text-secondary);
  font-size: var(--font-size-sm);
  font-weight: 500;
  line-height: 30px;
  padding: 0 14px;
  border-radius: var(--radius-md);
  cursor: pointer;
  transition: color var(--transition-fast) var(--ease-custom),
    background-color var(--transition-fast) var(--ease-custom),
    opacity var(--transition-fast) var(--ease-custom);

  &:hover:not(:disabled) { color: var(--color-primary); background: var(--bg-hover); }
  &:disabled { opacity: 0.45; cursor: default; }
  &:focus-visible { outline: var(--focus-outline); outline-offset: 1px; }
}
.aps__btn--primary {
  background: var(--color-primary);
  color: #fff;

  &:hover:not(:disabled) { background: var(--color-primary); color: #fff; opacity: 0.88; }
  &:disabled {
    background: var(--bg-subtle);
    border-color: var(--border-color);
    color: var(--text-meta);
    opacity: 0.9;
  }
}
</style>
