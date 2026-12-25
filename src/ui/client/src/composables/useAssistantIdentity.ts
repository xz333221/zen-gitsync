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
// 对话里「回答我的这个助手是谁」：昵称 + 头像（图片 URL）。
//
// 分两种来源，按**当前引擎**切换：
//   · 本机引擎（gai / 外部 CLI）—— 本机 g ai 的身份（useAgentIdentity：/api/agent-identity）
//   · 跨机器引擎（`peer:<对端 id>`）—— 回答来自**那台对端电脑**上的 g ai，显示对方的
//     昵称 + 头像（对端清单来自 /api/peer-settings，与引擎选择器同一份模块级缓存）
//
// 为什么单独一个 composable：这个判断同时用在气泡（assistant-name / assistant-avatar）、
// 欢迎页（头像 / 标题 / 描述）与「复制会话」导出上 —— 各处自己判断一遍必然漏。
// 用户反馈（2026-12-25）：连着「xz的服务器」聊天，气泡还写着本机「七彩虹的agent」+ 本机头像，
// 新建会话的首页也还是本机「智能体助手」那一套。
import { computed, type Ref } from 'vue'
import { $t } from '@/lang/static'
import { peerIdOfEngine } from '@/utils/agentEngine'
import { useAgentIdentity } from '@/composables/useAgentIdentity'
import { usePeers, type PeerRow } from '@/composables/usePeers'
import { peerAvatarImageUrl } from '@/utils/peerAvatar'

/**
 * @param engine 当前展示的引擎（已有会话取它自己的，没有会话取"下次新建会用哪个"）
 */
export function useAssistantIdentity(engine: Readonly<Ref<string | null | undefined>>) {
  const { name: localName, avatar: localAvatar } = useAgentIdentity()
  const peers = usePeers()

  const peerId = computed(() => peerIdOfEngine(engine.value))
  /** 当前引擎是不是跨机器对端；是的话 peer 仍可能为 null（清单没拉到 / 对端已删） */
  const isPeer = computed(() => !!peerId.value)
  const peer = computed<PeerRow | null>(() =>
    peerId.value ? peers.find(p => p.id === peerId.value) || null : null
  )

  /** 昵称：对端引擎取对方昵称，查不到用通用称呼；本机引擎沿用本机身份 */
  const name = computed(() => (isPeer.value
    ? (peer.value?.name || $t('@AGENT:跨机器 g ai'))
    : localName.value))

  /** 头像：对端引擎取对方头像（emoji 折成 SVG，拿不到用 🌐 兜底，绝不回落到本机头像） */
  const avatar = computed(() => (isPeer.value
    ? peerAvatarImageUrl(peer.value?.avatar)
    : localAvatar.value))

  return { isPeer, peer, name, avatar }
}
