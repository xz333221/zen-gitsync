<script setup lang="ts">
import { ref } from 'vue'
import { $t } from '@/lang/static'
import { useConfigStore } from '@/stores/configStore'
import ColorThemePicker from './ColorThemePicker.vue'

const config = useConfigStore()
const trigger = ref<HTMLButtonElement>()
const opened = ref(false)
const menu = ref<HTMLDivElement>()

function focusSelectedMode() {
  if (trigger.value?.matches(':focus-visible')) {
    menu.value?.querySelector<HTMLButtonElement>('[aria-pressed="true"]')?.focus()
  }
}

const modes = [
  { id: 'light', labelKey: '@42BB9:浅色' },
  { id: 'dark', labelKey: '@42BB9:深色' },
  { id: 'auto', labelKey: '@42BB9:跟随系统' },
] as const

function closeMenu() {
  opened.value = false
  trigger.value?.focus()
}
</script>

<template>
  <el-popover
    v-model:visible="opened"
    placement="bottom-start"
    :fallback-placements="['bottom-start', 'top-start']"
    trigger="click"
    :width="304"
    :popper-options="{ modifiers: [{ name: 'preventOverflow', options: { padding: 8 } }] }"
    popper-style="border-radius: var(--radius-xl); box-shadow: var(--shadow-lg);"
    :persistent="false"
    @after-enter="focusSelectedMode"
  >
    <template #reference>
      <button
        ref="trigger"
        type="button"
        class="modern-btn btn-icon-32 appearance-trigger"
        :aria-label="$t('@42BB9:外观')"
        :title="$t('@42BB9:外观')"
        :aria-expanded="opened"
        :disabled="!config.isUiLoaded"
        @keydown.esc="closeMenu"
      >
        <svg width="19" height="19" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true">
          <path d="M12 3a9 9 0 1 0 0 18c2.1 0 2.5-1.8 1.5-3.1-1-1.5.1-3.3 1.9-3.3H17c2.5 0 4-1.7 4-4C21 6.4 17.2 3 12 3Z"/>
          <g fill="currentColor" stroke="none">
            <circle cx="7" cy="13" r="1.45"/><circle cx="9" cy="8.5" r="1.45"/>
            <circle cx="14" cy="7.5" r="1.45"/><circle cx="17" cy="11" r="1.45"/>
          </g>
        </svg>
      </button>
    </template>
    <div ref="menu" class="appearance-menu" @keydown.esc.stop="closeMenu">
      <strong>{{ $t('@42BB9:外观') }}</strong>
      <div class="appearance-modes" role="group" :aria-label="$t('@42BB9:主题')">
        <button
          v-for="mode in modes"
          :key="mode.id"
          type="button"
          :aria-pressed="config.theme === mode.id"
          :data-mode="mode.id"
          @click="config.setThemeMode(mode.id)"
        >{{ $t(mode.labelKey) }}</button>
      </div>
      <strong>{{ $t('@42BB9:主题色') }}</strong>
      <ColorThemePicker :model-value="config.ui.colorTheme" @update:model-value="config.setColorTheme" />
    </div>
  </el-popover>
</template>

<style scoped>
button.appearance-trigger { color: var(--color-primary); }
.appearance-menu {
  display: grid;
  gap: 10px;
  padding: 4px;
  max-height: calc(100vh - 106px);
  overflow-y: auto;
  color: var(--text-primary);
  font-size: var(--font-size-mid);
}
.appearance-modes {
  display: flex;
  gap: 2px;
  background: var(--bg-panel);
  padding: 3px;
  border-radius: var(--radius-lg);
  margin-bottom: 6px;
}
.appearance-modes button {
  flex: 1;
  font: inherit;
  color: var(--text-secondary);
  cursor: pointer;
  background: transparent;
  padding: 7px 2px;
  border: none;
  border-radius: var(--radius-md);
}
.appearance-modes button:hover { color: var(--color-primary); }
.appearance-modes button:focus-visible { outline: var(--focus-outline); }
.appearance-modes button[aria-pressed="true"] {
  background: var(--bg-container);
  color: var(--color-primary);
  font-weight: 600;
  box-shadow: var(--shadow-sm);
}
</style>
