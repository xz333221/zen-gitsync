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
  模型下拉里的一条展示：供应商 logo（认不出退首字母方块）+ 模型家族小角标
  + 模型名 + 可选供应商名。样式延续 AgentView 的 agent-model-* 那套刻度，
  主 Agent 控制台与派发设置共用，别各抄一份。
-->
<script setup lang="ts">
import { computed } from 'vue'

const props = defineProps<{
  label: string
  logo?: string
  familyLogo?: string
  provider?: string
  selected?: boolean
  /** 额外给 label 挂的 class（例如控制台按钮沿用旧的 oc__model-name） */
  labelClass?: string
}>()

const initial = computed(() => String(props.label || '?').trim().slice(0, 1).toUpperCase() || '?')

function hideBrokenImage(e: Event) {
  const el = e.target as HTMLElement | null
  if (!el) return
  const badge = el.closest('.model-opt__badge') as HTMLElement | null
  if (badge) badge.style.display = 'none'
  else el.style.display = 'none'
}
</script>

<template>
  <span class="model-opt" :class="{ 'model-opt--selected': selected }">
    <span class="model-opt__icon">
      <img v-if="logo" class="model-opt__logo" :src="logo" alt="" @error="hideBrokenImage" />
      <span v-else class="model-opt__logo model-opt__logo--fallback" aria-hidden="true">{{ initial }}</span>
      <span v-if="familyLogo" class="model-opt__badge" aria-hidden="true">
        <img class="model-opt__badge-logo" :src="familyLogo" alt="" @error="hideBrokenImage" />
      </span>
    </span>
    <span class="model-opt__label" :class="labelClass">{{ label }}</span>
    <span v-if="provider" class="model-opt__provider">{{ provider }}</span>
  </span>
</template>

<style scoped>
.model-opt {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  min-width: 0;
  width: 100%;
}
.model-opt--selected {
  width: auto;
}
.model-opt__icon {
  position: relative;
  width: 20px;
  height: 20px;
  flex: none;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}
.model-opt__logo {
  width: 18px;
  height: 18px;
  flex: none;
  border-radius: 3px;
  object-fit: contain;
}
/* 模型家族角标：右下角，背景色描边与主图标分隔 */
.model-opt__badge {
  position: absolute;
  right: -2px;
  bottom: -2px;
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: var(--bg-container);
  box-shadow: 0 0 0 1.5px var(--bg-container);
  display: flex;
  align-items: center;
  justify-content: center;
  pointer-events: none;
}
.model-opt__badge-logo {
  width: 9px;
  height: 9px;
  object-fit: contain;
  border-radius: 50%;
}
/* 供应商图标缺省（认不出的服务商 / 图片加载失败）时占住同一格，避免文字比别的行靠左 */
.model-opt__logo--fallback {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  box-sizing: border-box;
  border: 1px solid var(--border-color);
  font-size: 10px;
  font-weight: 600;
  line-height: 1;
  color: var(--text-meta);
}
.model-opt__label {
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.model-opt__provider {
  margin-left: auto;
  padding-left: 10px;
  font-size: 12px;
  color: var(--el-text-color-secondary, #909399);
  white-space: nowrap;
  flex: none;
}
</style>
