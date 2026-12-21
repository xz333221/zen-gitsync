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
/**
 * 启动时加载完当前目录后，决定是否需要把默认视图从 'git' 切到 'editor'。
 *
 * 规则：
 * - 只在项目窗口角色（project）生效：hub 没有文件空间 tab，由 App 的 role watcher 管；
 * - 非 Git 仓库目录默认落到「文件空间」；
 * - 用户已经手动切过视图（activeView 不再是初始的 'git'）时不覆盖。
 */
export function resolveViewAfterDirectoryLoad(params: {
  role: string
  isGitRepo: boolean
  activeView: string
}): 'editor' | null {
  if (params.role !== 'project') return null
  if (params.isGitRepo) return null
  if (params.activeView !== 'git') return null
  return 'editor'
}
