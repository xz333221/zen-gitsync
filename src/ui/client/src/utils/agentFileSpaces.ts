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
// 智能体对话的「文件空间」候选与文案。
//
// 候选来源 = GET /api/workbench/projects（最近目录 ∪ 任务里出现过的项目，带项目图标与名称）——
// 与工作台 / 最近项目面板同一份清单，不在前端另拼一套目录来源。所有入口共用一个模块级
// 缓存（30s），避免每挂一个输入框就打一次接口。
//
// 文件空间是会话级的可选工作区：不设定时由 Agent 自己按对话找项目；设定了就按该目录执行。
// 组件库（zen-ai-chat-ui）只认 FileSpaceOption / FileSpaceLabels 这两个形状。

import { ref } from 'vue'
import type { FileSpaceOption, FileSpaceLabels } from 'zen-ai-chat-ui'
import { $t } from '@/lang/static'
import { getFolderNameFromPath } from '@/utils/path'

const CACHE_TTL_MS = 30_000

const fileSpaces = ref<FileSpaceOption[]>([])
let loadedAt = 0
let inflight: Promise<void> | null = null

interface ProjectApiItem {
  path?: string
  name?: string
  iconUrl?: string | null
  exists?: boolean | null
  isCurrent?: boolean
}

/** 把 /api/workbench/projects 的项目映射成组件库的 FileSpaceOption（按项目名排序保留服务端顺序） */
export function mapProjectsToFileSpaces(projects: unknown): FileSpaceOption[] {
  const out: FileSpaceOption[] = []
  const seen = new Set<string>()
  for (const raw of Array.isArray(projects) ? projects : []) {
    const p = raw as ProjectApiItem | null
    if (!p || typeof p.path !== 'string' || !p.path) continue
    if (p.exists === false) continue
    if (seen.has(p.path)) continue
    seen.add(p.path)
    const label = (typeof p.name === 'string' && p.name.trim())
      || getFolderNameFromPath(p.path)
      || p.path
    out.push({
      value: p.path,
      label,
      title: p.path,
      ...(typeof p.iconUrl === 'string' && p.iconUrl ? { icon: p.iconUrl } : {})
    })
  }
  return out
}

export function useAgentFileSpaces() {
  /**
   * 拉一次可选文件空间（默认 30s 内复用缓存）。
   * 失败静默保留旧值：选择器仍显示「不设定空间」，不影响正常发消息。
   */
  async function ensureLoaded(force = false): Promise<void> {
    if (!force && loadedAt && Date.now() - loadedAt < CACHE_TTL_MS) return
    if (inflight) return inflight
    inflight = (async () => {
      try {
        const res = await fetch('/api/workbench/projects', { cache: 'no-store' }).then(r => r.json())
        if (res?.success && Array.isArray(res.projects)) {
          fileSpaces.value = mapProjectsToFileSpaces(res.projects)
          loadedAt = Date.now()
        }
      } catch {
        // 静默：候选列表是锦上添花，拿不到就只剩「不设定空间」仍可正常对话
      } finally {
        inflight = null
      }
    })()
    return inflight
  }

  return { fileSpaces, ensureLoaded }
}

/** 文件空间选择器的中文/英文文案（组件库默认是中文，这里按当前界面语言覆盖） */
export function agentFileSpaceLabels(): Partial<FileSpaceLabels> {
  return {
    title: $t('@AGENT:文件空间'),
    unset: $t('@AGENT:不设定空间'),
    unsetHint: $t('@AGENT:由 Agent 自行查找'),
    search: $t('@AGENT:搜索文件空间...'),
    empty: $t('@AGENT:暂无文件空间'),
  }
}

/**
 * 把会话的 fileSpace 路径映射成 ConversationItem.fileSpace 展示项：
 * 命中项目清单 → 用项目名 + 图标；没命中（项目被移出清单 / 目录已删）→ 退回路径末段名。
 */
export function fileSpaceDisplayFor(
  path: string | undefined | null,
  spaces: FileSpaceOption[]
): { label: string; title?: string; icon?: string } | undefined {
  const target = String(path || '').trim()
  if (!target) return undefined
  const hit = spaces.find(s => s.value === target)
  if (hit) {
    return {
      label: hit.label,
      title: hit.title || hit.value,
      ...(hit.icon ? { icon: hit.icon } : {})
    }
  }
  return {
    label: getFolderNameFromPath(target) || target,
    title: target
  }
}
