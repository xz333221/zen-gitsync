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
import { computed, ref } from 'vue'

/**
 * 「编排台左栏此刻选中的是哪一项」—— 只在一个页面会话内有效，不落盘。
 *
 * 为什么需要它（2026-12-12 用户问的）：g ai 面板的"所属项目"是**会话的 cwd**，
 * 而主 Agent 控制台常驻在 hub 窗口里，cwd 是启动目录（`C:\Users\xuze`，非 Git 仓库），
 * 跟左栏点谁毫无关系。用户说「这个项目」「这儿」时指的分明是选中的那一个，
 * 模型却只能靠 list_projects 猜 —— 于是把焦点作为**请求级上下文**带给它。
 *
 * 写者只有 WorkbenchBoard：`selectedProject` 变（含"全部项目"→ null）就写一次。
 * 读者是 AgentView 发送消息时取一次；值随请求走，**不进会话历史**（同 dirStatus）。
 * 离开看板时清空 —— 否则在别的板块问"这个项目"会莫名其妙指到上一次看板的选择。
 */
export const useWorkspaceFocusStore = defineStore('workspaceFocus', () => {
  const project = ref<{ path: string; name: string } | null>(null)

  function set(next: { path?: string; name?: string } | null) {
    const path = typeof next?.path === 'string' ? next.path.trim() : ''
    if (!path) {
      project.value = null
      return
    }
    project.value = { path, name: typeof next?.name === 'string' ? next.name.trim() : '' }
  }

  function clear() {
    project.value = null
  }

  /** 请求体里要带的那一份（没有焦点时 undefined —— 其它入口的请求保持逐字节不变） */
  const forRequest = computed(() => (project.value
    ? { path: project.value.path, name: project.value.name }
    : undefined))

  return { project, forRequest, set, clear }
})
