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
// 会话列表「更多 → 复制会话」的数据取用：列表里**任意**一条会话都能复制成可粘贴的 Markdown。
//
// 为什么要分两条路：列表里的条目多数并不是当前打开的那条 —— 内存里根本没有它的消息，
// 拿不到 messages 就没法拼。所以：
//   · 当前会话（调用方把 messages 传进来）：直接用内存里那份。流式中的内容还没落盘，
//     走接口反而拿不全。
//   · 其它会话：现拉 /api/agent/sessions/:id，再走与 loadSession 同一个转换
//     （convertSessionToMessages），与原来看这条会话看到的是同一份内容。
// 拼装与范围（brief / full）沿用 utils/agentSessionExport，与「复制执行内容」同一口径。

import { ElMessage } from 'element-plus'
import type { ChatMessage } from 'zen-ai-chat-ui'
import { convertSessionToMessages } from '@/composables/useAgentChat'
import { $t } from '@/lang/static'
import { useConfigStore } from '@/stores/configStore'
import { agentEngineName, type AgentEngineId } from '@/utils/agentEngine'
import { buildAgentSessionText, type AgentSessionScope } from '@/utils/agentSessionExport'
import { copyTextToClipboard } from '@/utils/clipboard'

export interface CopyAgentSessionOptions {
  /** 要复制的会话 id */
  sessionId: string
  /** 复制范围：brief 只留对话正文；full 追加思考 / 工具调用 */
  scope: AgentSessionScope
  /**
   * 要复制的正是当前打开的会话时，把内存里的 messages 传进来（流式内容接口里还没有）。
   * 不传 → 按 sessionId 去接口取详情。
   */
  messages?: ChatMessage[]
  /** 会话标题（列表项上的那个）；空则导出成「无标题」 */
  title?: string
  /** 引擎显示名；不传时从会话详情里的 engine 换算 */
  engine?: string
  /** 导出正文里助手的称呼（默认本机 g ai / 跨机器时是对端昵称，见 useAssistantIdentity） */
  assistantName?: string
}

/**
 * 复制一条会话到剪贴板。
 * 成功 / 空会话 / 失败都会弹一句提示（空会话不把空串写进剪贴板，那样用户粘出来是空白还以为成功了）。
 * @returns 真的写进剪贴板了为 true
 */
export async function copyAgentSession(options: CopyAgentSessionOptions): Promise<boolean> {
  let messages = options.messages
  let title = options.title
  let engine = options.engine

  if (!messages) {
    try {
      const resp = await fetch(`/api/agent/sessions/${encodeURIComponent(options.sessionId)}`)
      const res = await resp.json()
      if (!res.success) {
        ElMessage.error(res.error || $t('@AGENT:加载会话失败'))
        return false
      }
      const configStore = useConfigStore()
      messages = convertSessionToMessages(res.session, { mergeTimeline: configStore.aiMergeTurnTimeline })
      if (!title) title = res.session?.title || ''
      if (!engine && res.session?.engine) engine = agentEngineName(res.session.engine as AgentEngineId)
    } catch (err: any) {
      ElMessage.error($t('@AGENT:加载会话失败') + ': ' + (err?.message || err))
      return false
    }
  }

  const text = buildAgentSessionText(
    messages || [],
    { title, engine, assistantName: options.assistantName },
    { scope: options.scope }
  )
  if (!text) {
    ElMessage.warning($t('@AGENT:暂无会话内容可复制'))
    return false
  }
  const ok = await copyTextToClipboard(text)
  if (!ok) {
    ElMessage.error($t('@AGENT:复制失败'))
    return false
  }
  ElMessage.success($t('@AGENT:已复制会话'))
  return true
}
