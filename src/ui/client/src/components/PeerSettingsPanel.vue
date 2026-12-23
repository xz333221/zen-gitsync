<template>
  <div class="peer-panel">
    <!-- 读失败必须显眼：表单里此时是默认值，一按保存就会把真实名字/头像/开关覆盖掉 -->
    <div v-if="loadError" class="peer-error">
      <span>{{ $t('@PEER:读取配置失败：{msg}', { msg: loadError }) }}</span>
      <button class="peer-btn" type="button" @click="load">{{ $t('@PEER:重试') }}</button>
    </div>

    <!-- ── 本机节点 ─────────────────────────────────────────────── -->
    <section class="peer-sec">
      <div class="peer-sec-head">
        <h3>{{ $t('@PEER:本机节点') }}</h3>
        <span class="peer-id">{{ self.id }}</span>
        <span class="peer-run" :class="running ? 'is-on' : 'is-off'">
          {{ !loaded ? $t('@PEER:读取中…') : running ? $t('@PEER:运行中') : $t('@PEER:已停止') }}
        </span>
      </div>

      <div class="peer-form">
        <label class="peer-label">{{ $t('@PEER:昵称') }}</label>
        <input
          v-model="self.name"
          class="peer-input"
          maxlength="40"
          :placeholder="loaded ? $t('@PEER:这台电脑叫什么') : $t('@PEER:读取中…')"
        />

        <label class="peer-label">{{ $t('@PEER:头像') }}</label>
        <AvatarPicker v-model="self.avatar" />

        <label class="peer-label">{{ $t('@PEER:端口') }}</label>
        <input v-model.number="self.port" type="number" min="1" max="65535" class="peer-input peer-input--num" />

        <label class="peer-label">{{ $t('@PEER:允许其他机器提问') }}</label>
        <div class="peer-switch">
          <el-switch v-model="self.enabled" />
          <span class="peer-hint-inline">{{ !loaded ? '—' : self.enabled ? $t('@PEER:已开启') : $t('@PEER:已关闭') }}</span>
        </div>
      </div>

      <div class="peer-token">
        <span class="peer-label">{{ $t('@PEER:令牌') }}</span>
        <code class="peer-token-value" :title="self.token">{{ self.token || (loaded ? '—' : '…') }}</code>
        <button class="peer-btn" type="button" @click="copyToken">{{ $t('@PEER:复制') }}</button>
        <button class="peer-btn peer-btn--warn" type="button" @click="rotateToken">{{ $t('@PEER:重置') }}</button>
      </div>

      <p class="peer-hint">
        {{ $t('@PEER:把地址和令牌给对方，对方就能问你。改完即刻生效，不需要重启。') }}
      </p>

      <div class="peer-actions">
        <button class="peer-btn peer-btn--primary" type="button" :disabled="savingSelf || !loaded" @click="saveSelf">
          {{ savingSelf ? $t('@PEER:保存中…') : $t('@PEER:保存') }}
        </button>
        <span v-if="savedAt" class="peer-saved">{{ $t('@PEER:已保存') }}</span>
      </div>
    </section>

    <!-- ── 飞书连接 ─────────────────────────────────────────────── -->
    <section class="peer-sec">
      <div class="peer-sec-head">
        <h3>{{ $t('@PEER:飞书连接') }}</h3>
        <span class="peer-run" :class="feishu.enabled && feishu.status?.connected ? 'is-on' : 'is-off'">
          {{ feishuStateLabel() }}
        </span>
        <button class="peer-btn peer-btn--ghost peer-guide-toggle" type="button" @click="feishuGuideOpen = !feishuGuideOpen">
          {{ feishuGuideOpen ? $t('@PEER:收起创建步骤') : $t('@PEER:查看创建步骤') }}
        </button>
      </div>

      <div class="peer-form">
        <label class="peer-label">{{ $t('@PEER:启用飞书连接') }}</label>
        <div class="peer-switch">
          <el-switch v-model="feishu.enabled" />
          <span class="peer-hint-inline">{{ feishu.enabled ? $t('@PEER:已开启') : $t('@PEER:已关闭') }}</span>
        </div>

        <label class="peer-label">App ID</label>
        <input v-model="feishu.appId" class="peer-input" placeholder="cli_xxxxxxxxxxxx" />

        <label class="peer-label">App Secret</label>
        <input
          v-model="feishu.appSecret"
          class="peer-input"
          type="password"
          autocomplete="off"
          :placeholder="feishu.hasSecret ? $t('@PEER:已保存（留空不修改）') : $t('@PEER:开放平台 → 凭证与基础信息')"
        />

        <label class="peer-label">{{ $t('@PEER:群 Chat ID') }}</label>
        <input v-model="feishu.chatId" class="peer-input" placeholder="oc_xxxxxxxxxxxx" />

        <label class="peer-label">{{ $t('@PEER:允许的用户 open_id') }}</label>
        <input
          v-model="feishu.allowedUsersText"
          class="peer-input"
          :placeholder="$t('@PEER:留空不限制；多个用逗号分隔')"
        />
      </div>

      <div v-if="feishu.botOpenId" class="peer-token">
        <span class="peer-label">{{ $t('@PEER:本机机器人') }}</span>
        <code class="peer-token-value" :title="feishu.botOpenId">{{ feishu.botName || 'bot' }} · {{ feishu.botOpenId }}</code>
        <button class="peer-btn" type="button" @click="copyBotOpenId">{{ $t('@PEER:复制') }}</button>
      </div>

      <p v-if="feishu.status?.error" class="peer-hint peer-hint--error">{{ feishu.status.error }}</p>

      <p class="peer-hint">
        {{ $t('@PEER:飞书长连接由本机主动出站建立，不需要开端口，也不局限局域网。两台机器各建一个飞书自建应用，把两个机器人都拉进同一个群；权限需要 im:message:send_as_bot 与 im:message.group_at_msg.include_bot:readonly（要让 g ai 回发图片还需 im:resource:upload 或 im:resource），并订阅 im.message.receive_v1 事件。') }}
      </p>
      <p class="peer-hint">
        {{ $t('@PEER:现在也能用手机飞书直接给这台机器的 g ai 发指令：私聊机器人，或在群里艾特机器人，回复会发回飞书。') }}
      </p>

      <div v-if="feishuGuideOpen" class="peer-guide">
        <p class="peer-guide-intro">
          {{ $t('@PEER:每台机器各建一个飞书企业自建应用（长连接是集群模式：同一个应用多条连接时事件只随机推给其中一条），两个机器人都拉进同一个私有群。') }}
          <a class="peer-guide-link" href="https://open.feishu.cn/app" target="_blank" rel="noopener noreferrer">open.feishu.cn/app ↗</a>
        </p>
        <ol class="peer-guide-list">
          <li>{{ $t('@PEER:打开 open.feishu.cn/app → 创建企业自建应用') }}</li>
          <li>{{ $t('@PEER:应用详情 → 添加应用能力 → 开启「机器人」') }}</li>
          <li>{{ $t('@PEER:权限管理添加 im:message:send_as_bot（以应用身份发消息）与 im:message.group_at_msg.include_bot:readonly（接收其他机器人和用户提到当前机器人的消息）') }}</li>
          <li>{{ $t('@PEER:版本管理与发布 → 创建版本并发布（企业管理员审批通过）') }}</li>
          <li>{{ $t('@PEER:建一个私有群（只放自己和两个机器人），把两个机器人都拉进群；群右上角 → 群设置 → 复制群 ID（oc_ 开头）') }}</li>
          <li>{{ $t('@PEER:在每台机器上填好上面的 App ID / App Secret / 群 Chat ID 并保存，然后启动 g ui（它会主动连上飞书长连接）') }}</li>
          <li>{{ $t('@PEER:回到开发者后台 → 事件与回调 → 订阅方式选「使用长连接接收事件」并保存（需已有 g ui 连着才能保存）→ 添加事件 im.message.receive_v1 → 再发布一次版本') }}</li>
          <li>{{ $t('@PEER:配对：在 B 机器复制上面的「本机机器人」open_id 和令牌；在 A 机器「添加对端」填 feishu://<open_id> 和令牌') }}</li>
        </ol>
      </div>

      <div class="peer-actions">
        <button class="peer-btn peer-btn--primary" type="button" :disabled="savingFeishu || !loaded" @click="saveFeishu">
          {{ savingFeishu ? $t('@PEER:保存中…') : $t('@PEER:保存') }}
        </button>
      </div>
    </section>

    <!-- ── 对端清单 ─────────────────────────────────────────────── -->
    <section class="peer-sec">
      <div class="peer-sec-head">
        <h3>{{ $t('@PEER:对端') }}</h3>
        <button class="peer-btn peer-btn--ghost" type="button" :disabled="loading" @click="load">
          {{ $t('@PEER:刷新') }}
        </button>
      </div>

      <div v-if="!loaded" class="peer-empty">
        {{ $t('@PEER:读取中…') }}
      </div>
      <div v-else-if="!peers.length" class="peer-empty">
        {{ $t('@PEER:还没有对端。在另一台机器上打开本页，把这边的地址和令牌填进去即可。') }}
      </div>

      <ul v-else class="peer-list">
        <li v-for="p in peers" :key="p.id || p.url" class="peer-row">
          <span class="peer-dot" :class="p.online ? 'is-on' : 'is-off'" :title="p.online ? $t('@PEER:在线') : $t('@PEER:离线')" />
          <!-- 对方头像：对方在它自己那边设的（emoji 或 data URL 图片），随 /api/peer/info 带过来 -->
          <span v-if="p.view" class="peer-avatar" :title="p.name">
            <img v-if="p.view.img" :src="p.view.img" alt="" />
            <span v-else>{{ p.view.text }}</span>
          </span>
          <span class="peer-row-name">{{ p.name }}</span>
          <span class="peer-row-url">{{ p.url }}</span>
          <span class="peer-row-ver" :title="peerVerLine(p)">{{ peerVerLine(p) }}</span>
          <button class="peer-btn peer-btn--ghost" type="button" @click="testPeer(p)">{{ $t('@PEER:测试') }}</button>
          <button class="peer-btn peer-btn--danger" type="button" @click="removePeer(p)">{{ $t('@PEER:删除') }}</button>
        </li>
      </ul>
    </section>

    <!-- ── 添加对端 ─────────────────────────────────────────────── -->
    <section class="peer-sec">
      <div class="peer-sec-head">
        <h3>{{ $t('@PEER:添加对端') }}</h3>
      </div>
      <div class="peer-form">
        <label class="peer-label">{{ $t('@PEER:地址') }}</label>
        <input
          v-model="draft.url"
          class="peer-input"
          :placeholder="`http://192.168.1.20:${defaultPort}  ·  feishu://ou_xxx`"
        />

        <label class="peer-label">{{ $t('@PEER:令牌') }}</label>
        <input v-model="draft.token" class="peer-input" :placeholder="$t('@PEER:对方「本机节点」里那串令牌')" />
      </div>
      <div class="peer-actions">
        <button class="peer-btn peer-btn--primary" type="button" :disabled="adding" @click="addPeer">
          {{ adding ? $t('@PEER:连接中…') : $t('@PEER:添加并测试') }}
        </button>
        <span class="peer-hint-inline">{{ $t('@PEER:会先真连一次；连上后自动用对方自己设置的昵称。') }}</span>
      </div>
    </section>
  </div>
</template>

<script setup lang="ts">
// 跨机器设置面板：本机身份（昵称/头像/端口/开关/令牌）+ 对端清单。
//
// 为什么放在设置弹窗里而不是新开一个页面：这是"一次配好、长期不管"的东西，
// 与 AI 模型、Git 全局设置同一类；跨机器问答本身在对话框里，不需要单独入口。
//
// 数据来源是 /api/peer-settings（本机主服务），**不是** peer 端口那套带令牌的接口
// —— 那套是给别的机器用的，这套只给本机界面用。
import { onMounted, reactive, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { $t } from '@/lang/static'
import AvatarPicker from './AvatarPicker.vue'
import { resolveAvatar } from '@/utils/peerAvatar'
import { refreshAgentIdentity } from '@/composables/useAgentIdentity'

interface SelfInfo {
  id: string
  name: string
  avatar: string
  port: number
  host: string
  enabled: boolean
  token: string
}

interface PeerRow {
  id: string
  name: string
  avatar?: string
  /** 头像怎么画（内置图 / data URL / emoji），在 load() 里一次算好，模板直接用 */
  view?: { img: string; text: string } | null
  url: string
  online: boolean
  version?: string
  /** 对端自报的系统（老版本对端没有 → null，显示"系统未知"，不代表对方没有系统） */
  os?: { platform?: string; arch?: string; label?: string } | null
  shell?: string
  error?: string
}

interface FeishuStatus {
  running: boolean
  connected: boolean
  state: string
  appId: string
  chatId: string
  botOpenId: string
  botName: string
  error: string
  startedAt: number
}

const self = reactive<SelfInfo>({ id: '', name: '', avatar: '', port: 5600, host: '0.0.0.0', enabled: false, token: '' })
const peers = ref<PeerRow[]>([])
const defaultPort = ref(5600)
const draft = reactive({ url: '', token: '' })
const feishu = reactive({
  enabled: false,
  appId: '',
  chatId: '',
  appSecret: '',
  botOpenId: '',
  botName: '',
  allowedUsersText: '',
  hasSecret: false,
  status: null as FeishuStatus | null
})
const savingFeishu = ref(false)
const feishuGuideOpen = ref(false)

/** 把服务端返回的飞书视图套到表单上（appSecret 不回显，也不清空用户正在输入的内容）。 */
function applyFeishu(info: any) {
  if (!info) return
  feishu.enabled = info.enabled === true
  feishu.appId = info.appId || ''
  feishu.chatId = info.chatId || ''
  feishu.botOpenId = info.botOpenId || ''
  feishu.botName = info.botName || ''
  feishu.allowedUsersText = Array.isArray(info.allowedUsers) ? info.allowedUsers.join(', ') : ''
  feishu.hasSecret = info.hasSecret === true
  feishu.status = info.status || null
}

function feishuStateLabel(): string {
  if (!feishu.enabled) return $t('@PEER:已关闭')
  const s = feishu.status
  if (!s?.running) return s?.error ? $t('@PEER:连接失败') : $t('@PEER:已停止')
  return s.connected ? $t('@PEER:已连接') : $t('@PEER:连接中…')
}

/** 把 avatar 值折成模板能直接用的形状；认不出返回 null（不占位）。 */
function avatarView(value?: string): { img: string; text: string } | null {
  const resolved = resolveAvatar(value)
  if (resolved.kind === 'image') return { img: resolved.src, text: '' }
  if (resolved.kind === 'text') return { img: '', text: resolved.text }
  return null
}

/**
 * 对端那一行右侧的说明：在线时是"系统 · 版本"（如 `Windows 11 · 2.19.18`），
 * 拿不到系统就写"系统未知"；离线时仍然只显示原因（不要拿旧版本号冒充在线）。
 */
function peerVerLine(p: PeerRow): string {
  if (!p.online) return p.error || $t('@PEER:离线')
  const sys = p.os?.label || $t('@PEER:系统未知')
  return p.version ? `${sys} · ${p.version}` : sys
}

const loading = ref(false)
const loaded = ref(false)
const loadError = ref('')
const savingSelf = ref(false)
const adding = ref(false)
const savedAt = ref(0)
const running = ref(false)

async function readJson(res: Response) {
  const data = await res.json().catch(() => null)
  if (!res.ok || !data || data.success === false) {
    throw new Error(data?.error || `HTTP ${res.status}`)
  }
  return data
}

async function load() {
  loading.value = true
  loadError.value = ''
  try {
    // ① 先只读配置本身（?probe=0 不探活，毫秒级）：昵称/头像/端口/开关/令牌/对端清单。
    //    这一步必须快 —— 探活单台超时 2.5s，一台离线的对端就能把整个响应拖到 3s，
    //    期间面板只能显示默认值（已停止 / 昵称空 / 令牌—），看着像配置丢了。
    const quick = await readJson(await fetch('/api/peer-settings?probe=0'))
    Object.assign(self, quick.self)
    running.value = quick.running === true
    peers.value = (quick.peers || []).map((p: PeerRow) => ({ ...p, view: avatarView(p.avatar) }))
    applyFeishu(quick.feishu)
    loaded.value = true

    // ② 再后台补一次带探活的（对端在线状态 / 系统 / 版本）。
    //    失败只影响"在线状态"，已经画出来的身份不动 —— 别把首屏数据也丢了。
    try {
      const full = await readJson(await fetch('/api/peer-settings'))
      Object.assign(self, full.self)
      running.value = full.running === true
      peers.value = (full.peers || []).map((p: PeerRow) => ({ ...p, view: avatarView(p.avatar) }))
      applyFeishu(full.feishu)
    } catch {
      /* 探活失败就保留首屏数据（对端显示为离线，name/url 仍在） */
    }
  } catch (err: any) {
    // 只记文案不外抛：表单此时不可保存（见模板的 :disabled="!loaded"），
    // 否则用户会用空值把真实配置覆盖掉
    loadError.value = String(err?.message || err)
  } finally {
    loading.value = false
  }
}

async function saveSelf() {
  savingSelf.value = true
  try {
    const data = await readJson(await fetch('/api/peer-settings/self', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: self.name, avatar: self.avatar, port: self.port, enabled: self.enabled })
    }))
    Object.assign(self, data.self)
    running.value = data.running === true
    savedAt.value = Date.now()
    // 昵称/头像改了要立刻反映到 dock、顶栏按钮和对话气泡（它们读的是同一份共享身份）
    void refreshAgentIdentity()
    ElMessage.success($t('@PEER:设置已保存'))
    // 项目窗口自己不改端口，是让 hub 去改；hub 不在时会带一句 warning 回来
    if (data.warning) ElMessage.warning(String(data.warning))
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  } finally {
    savingSelf.value = false
  }
}

async function saveFeishu() {
  savingFeishu.value = true
  try {
    const data = await readJson(await fetch('/api/peer-settings/feishu', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        enabled: feishu.enabled,
        appId: feishu.appId,
        appSecret: feishu.appSecret,
        chatId: feishu.chatId,
        allowedUsers: feishu.allowedUsersText.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean)
      })
    }))
    feishu.appSecret = ''
    applyFeishu(data.feishu)
    running.value = data.running === true
    ElMessage.success($t('@PEER:飞书设置已保存'))
    if (data.warning) ElMessage.warning(String(data.warning))
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  } finally {
    savingFeishu.value = false
  }
}

async function copyBotOpenId() {
  try {
    await navigator.clipboard.writeText(feishu.botOpenId)
    ElMessage.success($t('@PEER:已复制机器人 open_id'))
  } catch {
    ElMessage.warning($t('@PEER:复制失败，请手动复制'))
  }
}

async function copyToken() {
  try {
    await navigator.clipboard.writeText(self.token)
    ElMessage.success($t('@PEER:令牌已复制'))
  } catch {
    ElMessage.warning($t('@PEER:复制失败，请手动选中那串令牌'))
  }
}

async function rotateToken() {
  try {
    await ElMessageBox.confirm(
      $t('@PEER:重置后旧令牌立即失效，已经配对过的机器都要重新填。确定重置？'),
      $t('@PEER:重置令牌'),
      { type: 'warning' }
    )
  } catch {
    return
  }
  try {
    const data = await readJson(await fetch('/api/peer-settings/token', { method: 'POST' }))
    Object.assign(self, data.self)
    running.value = data.running === true
    ElMessage.success($t('@PEER:令牌已重置'))
    if (data.warning) ElMessage.warning(String(data.warning))
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  }
}

async function addPeer() {
  if (!draft.url.trim() || !draft.token.trim()) {
    ElMessage.warning($t('@PEER:地址和令牌都要填'))
    return
  }
  adding.value = true
  try {
    const data = await readJson(await fetch('/api/peer-settings/peers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: draft.url.trim(), token: draft.token.trim() })
    }))
    ElMessage.success($t('@PEER:已连上「{name}」', { name: data.peer?.name || draft.url }))
    draft.url = ''
    draft.token = ''
    await load()
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  } finally {
    adding.value = false
  }
}

async function testPeer(p: PeerRow) {
  try {
    const data = await readJson(await fetch(`/api/peer-settings/peers/${encodeURIComponent(p.id || p.name)}/test`, { method: 'POST' }))
    p.online = data.online
    p.version = data.version || ''
    p.os = data.os || null
    p.shell = data.shell || ''
    p.error = data.error || ''
    if (data.online) ElMessage.success($t('@PEER:「{name}」在线', { name: p.name }))
    else ElMessage.error($t('@PEER:「{name}」连不上：{msg}', { name: p.name, msg: data.error || $t('@PEER:离线') }))
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  }
}

async function removePeer(p: PeerRow) {
  try {
    await ElMessageBox.confirm($t('@PEER:移除「{name}」？', { name: p.name }), $t('@PEER:移除对端'), { type: 'warning' })
  } catch {
    return
  }
  try {
    await readJson(await fetch(`/api/peer-settings/peers/${encodeURIComponent(p.id || p.name)}`, { method: 'DELETE' }))
    ElMessage.success($t('@PEER:已移除'))
    await load()
  } catch (err: any) {
    ElMessage.error(String(err?.message || err))
  }
}

onMounted(async () => {
  try {
    const data = await readJson(await fetch('/api/peer-settings/defaults'))
    defaultPort.value = data.port || 5600
    if (!self.port) self.port = defaultPort.value
  } catch { /* 老服务端没有这个端点就按默认值显示 */ }
  await load()
})
</script>

<style scoped>
/* 平铺分区 + 分隔线，不做"圆角 + 单层边框"的卡片（用户明确不喜欢那种观感） */
.peer-panel {
  display: flex;
  flex-direction: column;
  gap: 4px;
  padding: 4px 2px 12px;
  color: var(--text-primary);
}

.peer-error {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 8px 0 4px;
  padding: 8px 10px;
  font-size: 12px;
  color: #e5484d;
  background: color-mix(in srgb, #e5484d 8%, transparent);
  border-radius: 4px;
}

.peer-sec {
  padding: 12px 0;
  border-bottom: 1px solid var(--border-color);
}

.peer-sec:last-child {
  border-bottom: none;
}

.peer-sec-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 10px;
}

.peer-sec-head h3 {
  margin: 0;
  font-size: 13px;
  font-weight: 600;
}

.peer-run {
  font-size: 11px;
  padding: 1px 6px;
  border-radius: 3px;
  background: var(--bg-hover);
  color: var(--text-secondary);
}

.peer-run.is-on {
  color: var(--role-done-ink, #3f9d5a);
}

.peer-id {
  font-family: var(--font-mono, monospace);
  font-size: 11px;
  color: var(--text-secondary);
}

.peer-form {
  display: grid;
  grid-template-columns: 110px minmax(0, 1fr);
  gap: 8px 12px;
  align-items: center;
  max-width: 640px;
}

.peer-label {
  font-size: 12px;
  color: var(--text-secondary);
}

.peer-input {
  width: 100%;
  padding: 6px 8px;
  font-size: 12px;
  color: var(--text-primary);
  background: var(--bg-input);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  outline: none;
}

.peer-input:focus {
  border-color: var(--role-active-edge, var(--border-color));
}

.peer-input--num {
  max-width: 120px;
}

.peer-switch {
  display: flex;
  align-items: center;
  gap: 8px;
}

.peer-token {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-top: 12px;
  max-width: 640px;
}

.peer-token-value {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  padding: 5px 8px;
  font-size: 11px;
  font-family: var(--font-mono, monospace);
  background: var(--bg-input);
  border-radius: 4px;
  color: var(--text-secondary);
}

.peer-hint {
  margin: 10px 0 0;
  font-size: 11px;
  line-height: 1.6;
  color: var(--text-secondary);
}

.peer-hint--error {
  color: #e5484d;
}

.peer-guide-toggle {
  margin-left: auto;
}

.peer-guide {
  margin-top: 10px;
  padding: 10px 12px;
  border-radius: 4px;
  background: var(--bg-subtle);
  font-size: 11px;
  line-height: 1.7;
  color: var(--text-secondary);
}

.peer-guide-intro {
  margin: 0 0 6px;
}

.peer-guide-link {
  color: var(--color-primary-dark);
  text-decoration: underline;
  white-space: nowrap;
}

.peer-guide-list {
  margin: 0;
  padding-left: 18px;
}

.peer-guide-list li {
  margin: 2px 0;
}

.peer-hint-inline {
  font-size: 11px;
  color: var(--text-secondary);
}

.peer-actions {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-top: 12px;
}

.peer-saved {
  font-size: 11px;
  color: var(--role-done-ink, var(--text-secondary));
}

.peer-empty {
  padding: 10px 0;
  font-size: 12px;
  color: var(--text-secondary);
}

.peer-list {
  margin: 0;
  padding: 0;
  list-style: none;
}

/* 平铺行 + hover 底色（不是卡片） */
.peer-row {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 8px 8px;
  border-radius: 4px;
  font-size: 12px;
}

.peer-row:hover {
  background: var(--bg-hover);
}

.peer-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex: 0 0 auto;
}

.peer-dot.is-on {
  background: var(--role-done-ink, #4caf50);
}

.peer-dot.is-off {
  background: var(--border-color);
}

.peer-avatar {
  flex: 0 0 auto;
  width: 22px;
  height: 22px;
  border-radius: 50%;
  overflow: hidden;
  display: inline-flex;
  align-items: center;
  justify-content: center;
  font-size: 12px;
  background: var(--bg-subtle);
  color: var(--text-secondary);
}

.peer-avatar img {
  width: 100%;
  height: 100%;
  object-fit: cover;
  display: block;
}

.peer-row-name {
  flex: 0 0 auto;
  font-weight: 500;
  max-width: 160px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.peer-row-url {
  flex: 1 1 auto;
  min-width: 0;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-family: var(--font-mono, monospace);
  font-size: 11px;
}

/* 纯文字（不是圆角胶囊）：系统 · 版本，宽度不够就截断，绝不换行把行撑高 */
.peer-row-ver {
  flex: 0 0 auto;
  max-width: 220px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  color: var(--text-secondary);
  font-size: 11px;
}

.peer-btn {
  padding: 4px 10px;
  font-size: 11px;
  color: var(--text-primary);
  background: var(--bg-input);
  border: 1px solid var(--border-color);
  border-radius: 4px;
  cursor: pointer;
}

.peer-btn:hover {
  background: var(--bg-hover);
}

.peer-btn:disabled {
  opacity: 0.6;
  cursor: default;
}

.peer-btn--primary {
  color: #fff;
  background: var(--color-primary, #3b82f6);
  border-color: transparent;
}

.peer-btn--primary:hover {
  background: var(--color-primary-dark, #2563eb);
}

.peer-btn--ghost {
  background: transparent;
}

/* 危险动作静息灰、hover 才红（与需求一致） */
.peer-btn--danger,
.peer-btn--warn {
  background: transparent;
  color: var(--text-secondary);
}

.peer-btn--danger:hover,
.peer-btn--warn:hover {
  color: #e5484d;
  border-color: #e5484d;
}
</style>
