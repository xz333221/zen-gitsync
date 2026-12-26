// Copyright 2026 xz333221
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.
//
// 跨机器引擎（peer:<对端 id>）对话时，气泡/欢迎页显示的是**那台对端**的昵称 + 头像，
// 不是本机 g ai 的（用户反馈 2026-12-25：连「xz的服务器」聊天，气泡还写着本机「七彩虹的agent」）。
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { ref } from 'vue'
import { $t } from '@/lang/static'
import { useAssistantIdentity } from './useAssistantIdentity'
import { loadPeers } from './usePeers'
import { refreshAgentIdentity } from './useAgentIdentity'
import { avatarForExecutor } from '@/utils/agentAvatar'

const LOCAL_AVATAR = 'data:image/png;base64,TG9jYWw='
const PEER_AVATAR = '🐭'

function stubFetch() {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    const u = String(url)
    if (u.includes('/api/agent-identity')) {
      return new Response(JSON.stringify({ success: true, name: '七彩虹的agent', avatar: LOCAL_AVATAR }), { status: 200 })
    }
    if (u.includes('/api/peer-settings')) {
      return new Response(JSON.stringify({
        success: true,
        peers: [
          { id: 'node-xz', name: 'xz的服务器', avatar: PEER_AVATAR, online: true },
          { id: 'node-img', name: '另一台', avatar: 'data:image/png;base64,UGVlcg==', online: true },
        ],
      }), { status: 200 })
    }
    return new Response('{}', { status: 200 })
  }))
}

describe('useAssistantIdentity', () => {
  beforeEach(async () => {
    stubFetch()
    await Promise.all([refreshAgentIdentity(), loadPeers(true)])
  })

  afterEach(() => {
    vi.unstubAllGlobals()
  })

  test('本机引擎：沿用本机 g ai 的昵称 + 头像', () => {
    const engine = ref<string>('gai')
    const { isPeer, name, avatar } = useAssistantIdentity(engine)
    expect(isPeer.value).toBe(false)
    expect(name.value).toBe('七彩虹的agent')
    expect(avatar.value).toBe(LOCAL_AVATAR)
  })

  test('跨机器引擎：显示对端昵称 + 对端头像（emoji 折成 SVG data URL）', () => {
    const engine = ref<string>('peer:node-xz')
    const { isPeer, peer, name, avatar } = useAssistantIdentity(engine)
    expect(isPeer.value).toBe(true)
    expect(peer.value?.name).toBe('xz的服务器')
    expect(name.value).toBe('xz的服务器')
    expect(avatar.value.startsWith('data:image/svg+xml;charset=utf-8,')).toBe(true)
    expect(decodeURIComponent(avatar.value)).toContain(PEER_AVATAR)
    expect(avatar.value).not.toBe(LOCAL_AVATAR)
  })

  test('对端头像是图片 → 原样用', () => {
    const engine = ref<string>('peer:node-img')
    const { name, avatar } = useAssistantIdentity(engine)
    expect(name.value).toBe('另一台')
    expect(avatar.value).toBe('data:image/png;base64,UGVlcg==')
  })

  test('对端清单里查不到（已删除 / 还没拉到）：回落通用称呼 + 🌐，不回落到本机身份', () => {
    const engine = ref<string>('peer:node-missing')
    const { isPeer, peer, name, avatar } = useAssistantIdentity(engine)
    expect(isPeer.value).toBe(true)
    expect(peer.value).toBeNull()
    expect(name.value).toBe($t('@AGENT:跨机器 g ai'))
    expect(decodeURIComponent(avatar.value)).toContain('🌐')
  })

  test('外部 CLI 引擎：用该引擎的品牌头像 + 展示名，不再显示本机身份', () => {
    const engine = ref<string>('claude')
    const { isPeer, name, avatar } = useAssistantIdentity(engine)
    expect(isPeer.value).toBe(false)
    expect(name.value).toBe('Claude Code')
    expect(avatar.value).toBe(avatarForExecutor('claude'))
    expect(avatar.value).not.toBe(LOCAL_AVATAR)

    engine.value = 'codex'
    expect(name.value).toBe('Codex')
    expect(avatar.value).toBe(avatarForExecutor('codex'))

    // 切回内置 g ai → 回到本机身份（自定义昵称 + 头像）
    engine.value = 'gai'
    expect(name.value).toBe('七彩虹的agent')
    expect(avatar.value).toBe(LOCAL_AVATAR)
  })

  test('切换引擎（新建会话时在下拉里选对端）→ 身份跟着变', () => {
    const engine = ref<string>('gai')
    const { name, avatar } = useAssistantIdentity(engine)
    expect(name.value).toBe('七彩虹的agent')
    engine.value = 'peer:node-xz'
    expect(name.value).toBe('xz的服务器')
    expect(avatar.value).not.toBe(LOCAL_AVATAR)
    engine.value = 'gai'
    expect(name.value).toBe('七彩虹的agent')
    expect(avatar.value).toBe(LOCAL_AVATAR)
  })
})
