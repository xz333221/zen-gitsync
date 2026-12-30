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
import { defineStore } from 'pinia'
import { ref } from 'vue'

/**
 * 「g ai 对话里模型被自动切换后，当前实际在用的模型」—— 只在一个页面会话内有效，不落盘。
 *
 * 为什么需要它（2026-12-30 用户报）：主模型失败、服务端切到备用模型后，App.vue 底栏
 * 的「默认模型 xxx」读的是 configStore 的默认模型，完全看不出对话里已经换了模型。
 * 写者只有 AgentView（收到 model_switched 就写，切会话 / 新建 / 手动改选后清掉）；
 * 读者是 App.vue 底栏 —— 有值时底栏改显示「当前模型 xxx（自动切换）」。
 */
export interface ChatModelOverride {
  /** 展示名（实际在用的那个模型的 name） */
  label: string
  /** config.models[].model */
  model: string
  /** 认服务商图标用 */
  baseURL?: string
}

export const useChatModelOverrideStore = defineStore('chatModelOverride', () => {
  const override = ref<ChatModelOverride | null>(null)

  function set(next: ChatModelOverride | null) {
    const label = typeof next?.label === 'string' ? next.label.trim() : ''
    if (!label) {
      override.value = null
      return
    }
    override.value = {
      label,
      model: typeof next?.model === 'string' ? next.model.trim() : '',
      baseURL: typeof next?.baseURL === 'string' ? next.baseURL.trim() : '',
    }
  }

  function clear() {
    override.value = null
  }

  return { override, set, clear }
})
