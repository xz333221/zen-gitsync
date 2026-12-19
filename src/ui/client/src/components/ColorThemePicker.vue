<script setup lang="ts">
import { useId } from 'vue'
import { $t } from '@/lang/static'
import { COLOR_THEMES, type ColorTheme } from '@/utils/colorTheme'

const groupName = useId()

defineProps<{ modelValue: ColorTheme }>()
defineEmits<{ 'update:modelValue': [theme: ColorTheme] }>()
</script>

<template>
  <div class="color-theme-picker" role="group" :aria-label="$t('@42BB9:主题色')">
    <label
      v-for="option in COLOR_THEMES"
      :key="option.id"
      class="color-choice"
      :data-palette="option.id"
    >
      <input
        type="radio"
        :name="groupName"
        :value="option.id"
        :checked="modelValue === option.id"
        @change="$emit('update:modelValue', option.id)"
      />
      <span class="color-sample" aria-hidden="true">
        <svg v-if="modelValue === option.id" viewBox="0 0 20 20" width="16" height="16" fill="none">
          <path d="m4 10 4 4 8-8" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round" />
        </svg>
      </span>
      {{ $t(option.labelKey) }}
    </label>
  </div>
</template>

<style scoped>
.color-theme-picker {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(min(116px, 100%), 1fr));
  gap: 6px;
}
.color-choice {
  position: relative;
  display: flex;
  gap: 9px;
  padding: 9px 10px;
  align-items: center;
  font-size: var(--font-size-mid);
  color: var(--text-secondary);
  border-radius: var(--radius-lg);
  cursor: pointer;
  transition: background var(--transition-fast);
}
.color-choice input {
  position: absolute;
  inset: 0;
  width: 100%;
  height: 100%;
  margin: 0;
  opacity: 0;
  cursor: pointer;
}
.color-choice:hover { background: var(--bg-hover); }
.color-choice:has(:checked) {
  background: color-mix(in srgb, var(--palette-swatch) 14%, transparent);
  color: var(--text-primary);
  font-weight: 600;
}
.color-choice:has(:focus-visible) { outline: var(--focus-outline); }
.color-sample {
  flex: none;
  display: grid;
  place-items: center;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  background: var(--palette-swatch);
  color: white;
  box-shadow: inset 0 0 0 1px rgb(0 0 0 / 6%);
}
.color-choice:has(:checked) .color-sample { background: var(--palette-button); }
</style>
