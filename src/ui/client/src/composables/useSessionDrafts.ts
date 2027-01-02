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
import { nextTick, watch, type Ref } from 'vue'
import type { PastedTextBlock, SelectedFile } from 'zen-ai-chat-ui'

/** 一份会话草稿：手打的正文 + 待发附件 + 粘贴折叠成的方块（zen-ai-chat-ui beta.64 起） */
interface SessionDraft {
  text: string
  files: SelectedFile[]
  pastedTexts: PastedTextBlock[]
}

/** 输入框（ChatInput / ChatContainer）暴露的草稿读写能力 */
export interface DraftInputHandle {
  /** pastedTexts 是 beta.64 才有的字段 —— 老实现（或测试桩）不返回也认 */
  getDraft?: () => { text: string; files: SelectedFile[]; pastedTexts?: PastedTextBlock[] }
  setDraft?: (text: string, files?: SelectedFile[], pastedTexts?: PastedTextBlock[]) => void
}

/** 新建会话（还没落盘、currentSessionId 为 null）时草稿挂在哪个 key 下 */
export const NEW_SESSION_DRAFT_KEY = '__new__'

/**
 * 会话级输入框草稿。
 *
 * 输入框（ChatInput）的草稿文字 / 待发附件是组件内部状态，整个页面只有**一个**实例 ——
 * 不按会话分开的话，A 会话里打的字切到 B 会话还挂在输入框里（用户 2026-12-26 截图指出）。
 * 这里按会话 id 把草稿存进一份内存 Map：切走时收起当前会话的草稿，切到哪条就把哪条的
 * 草稿填回去（没有草稿就清空），切回来还能接着打。
 *
 * 两处要盯着：
 *   · `sessionId` 变化 —— `flush: 'sync'`：`loadSession` 里改完 currentSessionId 紧接着
 *     `sessionLoading = true`，ChatContainer 会被 v-if 卸载，慢一拍就读不到旧草稿了。
 *   · 输入框（重新）挂载 —— 加载会话期间输入框是卸载的，切换那一刻的 ref 要么还是旧实例、
 *     要么已经是 null，新实例挂上后得再补一次 restore（见第二个 watch）。
 *
 * 不做持久化：草稿只是"这次打开页面期间别串会话"，刷新即清是预期行为（与输入框原本的
 * 内存态一致）。
 */
export function useSessionDrafts<T extends DraftInputHandle>(options: {
  /** 当前会话 id（null = 新建会话草稿态） */
  sessionId: Ref<string | null>
  /** 输入框实例（ChatInput，或带内置输入框的 ChatContainer） */
  inputRef: Ref<T | null>
}) {
  const { sessionId, inputRef } = options
  const cache = new Map<string, SessionDraft>()

  const keyOf = (id: string | null | undefined) => id || NEW_SESSION_DRAFT_KEY

  function read(): SessionDraft | null {
    const handle = inputRef.value
    if (!handle?.getDraft) return null
    const draft = handle.getDraft()
    return {
      text: draft?.text || '',
      files: [...(draft?.files || [])],
      // 粘贴大段文本折叠成的方块也要跟着草稿走，切会话切回来不能丢
      pastedTexts: [...(draft?.pastedTexts || [])]
    }
  }

  function write(draft: SessionDraft | undefined) {
    const handle = inputRef.value
    if (!handle?.setDraft) return
    handle.setDraft(draft?.text || '', draft?.files || [], draft?.pastedTexts || [])
  }

  function save(key: string) {
    const draft = read()
    if (!draft) return
    if (draft.text || draft.files.length > 0 || draft.pastedTexts.length > 0) cache.set(key, draft)
    else cache.delete(key)
  }

  function restore(key: string) {
    write(cache.get(key))
  }

  watch(
    sessionId,
    (next, prev) => {
      const prevKey = keyOf(prev)
      const nextKey = keyOf(next)
      if (prevKey === nextKey) return
      save(prevKey)
      restore(nextKey)
    },
    { flush: 'sync' }
  )

  // 输入框（重新）挂上时补填一次：加载会话期间 ChatContainer 是卸载的，
  // 切换那一刻的 restore 落在旧实例 / 空 ref 上，这里才是真正生效的那次。
  watch(inputRef, (handle) => {
    if (!handle) return
    nextTick(() => restore(keyOf(sessionId.value)))
  })

  /** 草稿已随「发送」被输入框清掉 —— 缓存里这条会话的旧草稿也一并删掉，别留给下一次 */
  function clearCurrent() {
    cache.delete(keyOf(sessionId.value))
  }

  /** 删会话时顺手清掉它的草稿 */
  function drop(id: string) {
    cache.delete(keyOf(id))
  }

  return { clearCurrent, drop }
}
