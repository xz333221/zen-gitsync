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
import { onMounted, ref, computed, onBeforeUnmount, watch } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { $t } from '@/lang/static'
import { fetchAppVersion, startAppUpgrade, restartApp, type AppVersionInfo } from '@/utils/appVersion'
import { urlForPort } from '@/utils/backendUrl'
import UpgradeDialog from './UpgradeDialog.vue'

// autoCheck=false：由 App.vue 传 initCompleted 控制，等首屏门控完成后再发 /api/app-version。
// 该接口要探测外网 registry 源（弱网/多镜像超时可达数秒），跟首屏门控请求同时发出会抢连接；
// 默认 true 保持独立挂载时的原有行为。
const props = withDefaults(defineProps<{ autoCheck?: boolean }>(), { autoCheck: true })

// 由 vite.config.ts 在构建时从外层 package.json 注入
const buildVersion = import.meta.env.PKG_VERSION
// 用户 2026-10-11：GitHub 上只打 tag、不发 Release，/releases 页面是空的；
// 版本号跳转到 tags 页才能看到各版本。
const releasesUrl = 'https://github.com/xz333221/zen-gitsync/tags'

// 升级成功后会被后端返回的 current 覆盖，确保 footer 立刻反映新版本
const runtimeVersion = ref<string>(buildVersion)
const displayVersion = computed(() => runtimeVersion.value || buildVersion)

const latestInfo = ref<AppVersionInfo | null>(null)
const upgradeDialogVisible = ref(false)
const upgradeLogs = ref('')
const upgradeStatus = ref<'running' | 'success' | 'failed'>('running')

// 后端探测后实际使用的源与目标版本：升级失败时手动命令要跟它保持一致，
// 否则用户复制的命令可能指向一个本来就不通/没有该版本的源
const upgradeMirror = ref('')
const upgradeVersion = ref('')

// 升级成功 → 自动重启的倒计时（秒）。0 表示不启动自动重启
const AUTO_REFRESH_SECONDS = 5
const countdown = ref(0)
let countdownTimer: ReturnType<typeof setInterval> | null = null

// 防止用户倒计时归零 + 手动点"立即重启"双触发
const restartInFlight = ref(false)

const CACHE_KEY = 'app-version-check'
const CACHE_TTL_MS = 60 * 60 * 1000 // 1 小时

function readCache(): AppVersionInfo | null {
  try {
    const raw = sessionStorage.getItem(CACHE_KEY)
    if (!raw) return null
    const { at, data } = JSON.parse(raw)
    if (Date.now() - at > CACHE_TTL_MS) return null
    // 旧版本把失败结果也写进了缓存；命中它会让升级入口凭空消失一小时，直接丢弃
    if (!data || data.success === false || !data.latest) return null
    return data
  } catch {
    return null
  }
}

function writeCache(data: AppVersionInfo) {
  try {
    sessionStorage.setItem(CACHE_KEY, JSON.stringify({ at: Date.now(), data }))
  } catch {}
}

// 最近一次发起检查的时间：页面常驻时回到前台按间隔补查，不靠手动刷新
let lastCheckAt = 0
const RECHECK_INTERVAL_MS = 5 * 60 * 1000

async function checkUpdate(silent = false) {
  lastCheckAt = Date.now()
  const cached = readCache()
  if (cached) {
    latestInfo.value = cached
  }
  try {
    const info = await fetchAppVersion()
    latestInfo.value = info
    // 失败结果不落缓存：网络抖动一次就藏掉升级入口一小时，恢复后也看不到
    if (info.success && info.latest) {
      writeCache(info)
    }
    // 把后端读到的真实版本覆盖到 footer，让用户立即看到当前版本
    if (info.current) {
      runtimeVersion.value = info.current
    }
    if (!silent && info.success && info.hasUpdate) {
      ElMessage({
        type: 'success',
        message: $t('@F13B4:发现新版本 {version}', { version: info.latest ?? '' }),
        duration: 4000
      })
    }
  } catch (err: any) {
    if (!silent) {
      ElMessage({
        type: 'warning',
        message: $t('@F13B4:检查更新失败 {error}', { error: err?.message || '' })
      })
    }
  }
}

async function handleUpgrade() {
  if (!latestInfo.value?.hasUpdate) return

  try {
    await ElMessageBox.confirm(
      $t('@F13B4:确定要从 {current} 升级到 {latest} 吗？', {
        current: latestInfo.value.current,
        latest: latestInfo.value.latest
      }),
      $t('@F13B4:升级'),
      {
        confirmButtonText: $t('@F13B4:确定升级'),
        cancelButtonText: $t('@F13B4:取消'),
        type: 'info'
      }
    )
  } catch {
    return // 用户取消
  }

  upgradeLogs.value = ''
  upgradeStatus.value = 'running'
  upgradeMirror.value = ''
  upgradeVersion.value = ''
  upgradeDialogVisible.value = true

  await startAppUpgrade((evt) => {
    if (evt.type === 'done') {
      // 记下实际用过的源与版本：升级失败时弹出的手动命令要指向同一个源，
      // 而不是无脑回落到 registry.npmjs.org（国内很可能正是它慢/不通）
      if (evt.mirror) upgradeMirror.value = evt.mirror
      if (evt.version) upgradeVersion.value = evt.version
      upgradeStatus.value = evt.code === 0 ? 'success' : 'failed'
      if (evt.code === 0) {
        // 升级成功后清掉缓存，等下次进页面自动重查
        try { sessionStorage.removeItem(CACHE_KEY) } catch {}
        // 立即把 footer 上的版本号更新到后端报告的 latest，
        // 这样用户不重启也能看到"已经升级到 vX.Y.Z"的提示
        if (latestInfo.value?.latest) {
          runtimeVersion.value = latestInfo.value.latest
        }
        // 启动自动刷新倒计时：N 秒后自动调用重启接口 + 刷新页面
        startAutoRefreshCountdown()
      }
    } else if (evt.message) {
      upgradeLogs.value += evt.message
    }
  }, {
    // 把用户刚才在弹窗里确认的那个版本带过去，省掉后端再问一遍「最新版是多少」
    version: latestInfo.value?.latest ?? null
  })
}

function startAutoRefreshCountdown() {
  // 防止重复启动
  cancelAutoRefreshCountdown()
  countdown.value = AUTO_REFRESH_SECONDS
  countdownTimer = setInterval(() => {
    countdown.value -= 1
    if (countdown.value <= 0) {
      // 倒计时归零：清理 timer 并自动触发重启
      if (countdownTimer) {
        clearInterval(countdownTimer)
        countdownTimer = null
      }
      handleRestart()
    }
  }, 1000)
}

function cancelAutoRefreshCountdown() {
  if (countdownTimer) {
    clearInterval(countdownTimer)
    countdownTimer = null
  }
  countdown.value = 0
}

function handleCancelAutoRefresh() {
  // 子组件(UpgradeDialog)汇报"用户选择稍后或关闭弹窗"
  cancelAutoRefreshCountdown()
}

async function handleRestart() {
  // 用户主动点"立即重启"或在倒计时归零时触发：先取消倒计时避免重复触发
  cancelAutoRefreshCountdown()
  if (restartInFlight.value) return
  restartInFlight.value = true
  try {
    const port = await restartApp()
    // 重定向到新端口的同一个 path（保留 query + hash），保证 SPA 路由不丢
    // 而不是 window.location.reload() —— 后端进程已退，reload 拿不到新 chunk
    const { pathname, search, hash } = window.location
    // 主机名沿用当前页的(在 localhost 下会换成 127.0.0.1,见 utils/backendUrl)
    window.location.href = urlForPort(port, `${pathname}${search}${hash}`)
    // 成功分支不重置 restartInFlight —— 浏览器即将跳转，组件即将卸载
  } catch (err: any) {
    // 后端通过 NDJSON 'error' / 'timeout' 推过来的 message 是中文,优先展示;
    // 前端自己抛的英文 code 用 i18n 兜底
    const raw = err?.message || ''
    const fallbackKey: Record<string, string> = {
      'restart.timeout': '@F13B4:重启超时',
      'restart.stream-closed': '@F13B4:重启失败,请刷新页面重试',
      'restart.failed': '@F13B4:重启失败'
    }
    const localized = fallbackKey[raw]
    ElMessage({
      type: 'warning',
      message: localized
        ? $t(localized)
        : $t('@F13B4:重启失败 {error}', { error: raw })
    })
    restartInFlight.value = false
  }
}

function handleVisibilityChange() {
  if (!initialCheckStarted) return
  if (document.visibilityState !== 'visible') return
  if (Date.now() - lastCheckAt < RECHECK_INTERVAL_MS) return
  checkUpdate(true)
}

let initialCheckStarted = false
function startInitialCheck() {
  if (initialCheckStarted) return
  initialCheckStarted = true
  // 静默检查（1 小时内的结果走缓存，命中时不打扰用户）
  checkUpdate(true)
}

onBeforeUnmount(() => {
  cancelAutoRefreshCountdown()
  document.removeEventListener('visibilitychange', handleVisibilityChange)
})

onMounted(() => {
  if (props.autoCheck) startInitialCheck()
  document.addEventListener('visibilitychange', handleVisibilityChange)
})

watch(() => props.autoCheck, (enabled) => {
  if (enabled) startInitialCheck()
})
</script>

<template>
  <div class="app-version-badge">
    <!-- GitHub 链接 -->
    <el-tooltip :content="$t('@F13B4:在 GitHub 上查看源码')" placement="top" effect="dark" :show-after="300">
      <a
        href="https://github.com/xz333221/zen-gitsync"
        target="_blank"
        rel="noopener noreferrer"
        class="badge-icon-link"
        :aria-label="$t('@F13B4:在 GitHub 上查看源码')"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
          <path d="M12 2C6.477 2 2 6.484 2 12.017c0 4.425 2.865 8.18 6.839 9.504.5.092.682-.217.682-.483 0-.237-.008-.868-.013-1.703-2.782.605-3.369-1.343-3.369-1.343-.454-1.158-1.11-1.466-1.11-1.466-.908-.62.069-.608.069-.608 1.003.07 1.531 1.032 1.531 1.032.892 1.53 2.341 1.088 2.91.832.092-.647.35-1.088.636-1.338-2.22-.253-4.555-1.113-4.555-4.951 0-1.093.39-1.988 1.029-2.688-.103-.253-.446-1.272.098-2.65 0 0 .84-.27 2.75 1.026A9.564 9.564 0 0 1 12 6.844a9.59 9.59 0 0 1 2.504.337c1.909-1.296 2.747-1.027 2.747-1.027.546 1.379.202 2.398.1 2.651.64.7 1.028 1.595 1.028 2.688 0 3.848-2.339 4.695-4.566 4.943.359.309.678.92.678 1.855 0 1.338-.012 2.419-.012 2.747 0 .268.18.58.688.482A10.02 10.02 0 0 0 22 12.017C22 6.484 17.522 2 12 2z"/>
        </svg>
      </a>
    </el-tooltip>

    <!-- NPM 链接 -->
    <el-tooltip :content="$t('@F13B4:在 npm 上查看包')" placement="top" effect="dark" :show-after="300">
      <a
        href="https://www.npmjs.com/package/zen-gitsync"
        target="_blank"
        rel="noopener noreferrer"
        class="badge-icon-link badge-icon-link--npm"
        :aria-label="$t('@F13B4:在 npm 上查看包')"
      >
        <svg viewBox="0 0 24 24" width="15" height="15" aria-hidden="true" fill="currentColor" xmlns="http://www.w3.org/2000/svg">
          <path d="M2 2v20h20V2H2zm17.167 17.167H12.5v-10h-3.333v10H4.833V4.833h14.334v14.334z"/>
        </svg>
      </a>
    </el-tooltip>

    <!-- 版本号 -->
    <el-tooltip :content="$t('@F13B4:查看更新')" placement="top" effect="dark" :show-after="300">
      <a
        :href="releasesUrl"
        target="_blank"
        rel="noopener noreferrer"
        class="version-link"
      >v{{ displayVersion }}</a>
    </el-tooltip>

    <button
      v-if="latestInfo?.hasUpdate"
      type="button"
      class="upgrade-btn"
      :title="$t('@F13B4:发现新版本 {version}，点击升级', { version: latestInfo.latest ?? '' })"
      :aria-label="$t('@F13B4:发现新版本 {version}，点击升级', { version: latestInfo.latest ?? '' })"
      @click="handleUpgrade"
    >
      <span class="upgrade-btn__dot" aria-hidden="true"></span>
      <span class="upgrade-btn__label">{{ $t('@F13B4:升级') }}</span>
      <span class="upgrade-btn__version">v{{ latestInfo.latest }}</span>
    </button>

    <UpgradeDialog
      v-model="upgradeDialogVisible"
      :logs="upgradeLogs"
      :status="upgradeStatus"
      :countdown="countdown"
      :mirror="upgradeMirror"
      :version="upgradeVersion"
      @retry="handleUpgrade"
      @restart="handleRestart"
      @cancel="handleCancelAutoRefresh"
    />
  </div>
</template>

<style scoped lang="scss">
.app-version-badge {
  display: inline-flex;
  align-items: center;
  gap: var(--spacing-base);
  margin-left: auto;
}

/* ── 图标链接（GitHub / NPM） ── */
/* 2026-12-31 a11y：可见方块仍是 22px（底栏 32px 高放得下），命中区用透明 ::after 扩到
   28px（--hit-target-min），与 common.scss 的 .hit-target 同一口径；触屏抬到 32px。 */
.badge-icon-link {
  position: relative;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 22px;
  height: 22px;
  border-radius: var(--radius-base);
  color: var(--text-meta);
  opacity: 0.7;
  text-decoration: none;
  transition: color var(--transition-base) ease, opacity var(--transition-base) ease, background var(--transition-base) ease;

  &:hover {
    opacity: 1;
    color: var(--text-secondary);
    background: var(--bg-hover);
  }

  &::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: max(100%, var(--hit-target));
    height: max(100%, var(--hit-target));
    transform: translate(-50%, -50%);
  }
}

@media (hover: none) {
  .badge-icon-link::after {
    width: max(100%, var(--hit-target));
    height: max(100%, var(--hit-target));
  }
}
.badge-icon-link--npm:hover {
  color: var(--color-npm);
}
.badge-icon-link:first-child:hover {
  color: var(--text-primary);
}

.version-link {
  position: relative;
  display: inline-flex;
  align-items: center;
  font-family: monospace;
  font-size: var(--font-size-xs);
  color: var(--text-secondary);
  text-decoration: none;
  padding: 2px 6px;
  border-radius: var(--radius-base);
  transition: color var(--transition-base), background-color var(--transition-base);

  &:hover {
    color: var(--color-primary);
    background-color: rgba(0, 0, 0, 0.04);
  }

  /* 版本号文字只有 ~19px 高（2px padding + 13px 行高）：命中区纵向扩到 28px，不改变视觉行高 */
  &::after {
    content: '';
    position: absolute;
    top: 50%;
    left: 50%;
    width: max(100%, var(--hit-target));
    height: max(100%, var(--hit-target));
    transform: translate(-50%, -50%);
  }
}

.upgrade-btn {
  // 独立的胶囊按钮：不再被 el-tooltip 包裹，避免 tooltip padding 区域扩大误点击区
  // 直接给 button 元素加样式，hover/active 都在自身范围内
  appearance: none;
  outline: none;
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 22px;
  padding: 0 10px 0 8px;
  margin: 0;
  border: 0;
  border-radius: 11px;
  cursor: pointer;
  font-family: inherit;
  font-size: var(--font-size-xs);
  font-weight: 600;
  line-height: 1;
  color: #fff;
  background: linear-gradient(135deg, var(--color-primary) 0%, var(--color-primary-dark) 100%);
  box-shadow: var(--shadow-sm);
  transition:
    transform var(--transition-fast) var(--ease-custom),
    box-shadow var(--transition-fast) var(--ease-custom),
    filter var(--transition-fast) var(--ease-custom);
  white-space: nowrap;
  user-select: none;

  &:hover {
    filter: brightness(1.08);
    box-shadow: var(--shadow-md);
    transform: translateY(-1px);
  }

  &:active {
    transform: translateY(0);
    filter: brightness(0.96);
    box-shadow: var(--shadow-sm);
  }

  &:focus-visible {
    outline: var(--focus-outline);
    outline-offset: 2px;
  }
}

.upgrade-btn__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #fff;
  box-shadow: 0 0 0 2px rgba(255, 255, 255, 0.35);
  animation: upgrade-pulse 1.6s ease-in-out infinite;
  flex-shrink: 0;
}

.upgrade-btn__label {
  letter-spacing: 0.5px;
}

.upgrade-btn__version {
  font-family: monospace;
  font-size: var(--font-size-xs);
  font-weight: 500;
  padding: 1px 5px;
  border-radius: var(--radius-md);
  background: rgba(255, 255, 255, 0.22);
  line-height: 1.2;
}

@keyframes upgrade-pulse {
  0%, 100% { opacity: 1; transform: scale(1); }
  50% { opacity: 0.55; transform: scale(0.8); }
}
</style>
