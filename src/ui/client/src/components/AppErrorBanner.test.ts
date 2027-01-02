// AppErrorBanner 文案回归:非幂等请求失败时按钮是「重新检查本地服务」并提示不会自动重发;
// 幂等 GET 失败时仍是「重试」。
import { describe, test, expect, vi } from 'vitest'
import { ref, computed } from 'vue'

const state = {
  isOnline: ref(false),
  lastError: ref('HTTP 502 Bad Gateway'),
  lastErrorAt: ref(Date.now()),
  isDismissed: ref(false),
  lastFailedRequest: ref<{ url: string; init?: RequestInit } | null>(null),
  retryIsIdempotent: computed(() => false),
  lastFailedRequestLabel: computed(() => ''),
  retryLast: vi.fn().mockResolvedValue(true),
  dismiss: vi.fn(),
}

vi.mock('@/composables/useNetworkStatus', () => ({
  useNetworkStatus: () => state,
}))
vi.mock('@/lang/static', () => ({
  $t: (key: string, params?: Record<string, unknown>) =>
    params ? String(key).replace(/\{(\w+)\}/g, (_m, k) => String(params[k] ?? `{${k}}`)) : key,
}))

import AppErrorBanner from './AppErrorBanner.vue'
import { mountWithSetup } from '@/test-utils/mount'

function mountBanner() {
  return mountWithSetup(AppErrorBanner as any, {
    global: {
      stubs: { 'el-icon': { template: '<i><slot /></i>' } },
    },
  })
}

describe('AppErrorBanner', () => {
  test('AB-01: 非幂等失败 → 按钮文案「重新检查本地服务」+ 显示不会自动重发提示', () => {
    state.isOnline.value = false
    state.isDismissed.value = false
    state.retryIsIdempotent = computed(() => false)
    state.lastFailedRequestLabel = computed(() => 'POST /api/git/push-with-upstream')
    const w = mountBanner()
    expect(w.find('.banner-btn--retry').text()).toContain('重新检查本地服务')
    expect(w.find('.banner-action-hint').text()).toContain('POST /api/git/push-with-upstream')
    expect(w.find('.banner-action-hint').text()).toContain('不会自动重发')
    w.unmount()
  })

  test('AB-02: 幂等 GET 失败 → 按钮仍是「重试」,不显示非幂等提示', () => {
    state.isOnline.value = false
    state.isDismissed.value = false
    state.retryIsIdempotent = computed(() => true)
    state.lastFailedRequestLabel = computed(() => 'GET /api/status_porcelain')
    const w = mountBanner()
    expect(w.find('.banner-btn--retry').text()).toContain('重试')
    expect(w.find('.banner-action-hint').exists()).toBe(false)
    w.unmount()
  })
})
