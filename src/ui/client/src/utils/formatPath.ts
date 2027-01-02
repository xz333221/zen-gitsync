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
 * 中间省略路径：保留盘符/根（如 C:\、D:/、/、~/）与末级目录名，中间用 … 省略。
 *
 * 为什么不直接交给 CSS `direction: rtl; text-overflow: ellipsis`：
 * RTL 从右往左省略会把左侧盘符吃掉（用户看到 `…rkspace\github_...` 根本分不清在哪个盘、
 * 哪个工作区），而且末尾带 `\` 时还会触发 Unicode bidi 重排。
 * 这里纯函数先裁好字符串，交给 LTR 原样展示，首端（盘符）与末端（项目名）都在。
 *
 * 规则：
 * - 长度不超过 maxLen（默认 48）时原样返回（短路径一个字不改）。
 * - 超长时格式为 `<根><分隔符>…<分隔符><末段>`；若末段本身放不下，退化为保留根 + `…` + 末段尾部字符。
 * - 盘符统一成带分隔符的形式（如 `C:\`），分隔符跟随原路径风格（含 `/` 用 `/`，否则 `\`）。
 */
export function formatMiddleEllipsisPath(fullPath: string, maxLen = 48): string {
  const raw = String(fullPath || '')
  if (!raw) return ''
  if (raw.length <= maxLen) return raw

  const isPosix = raw.includes('/') && !raw.includes('\\')
  const sep = isPosix ? '/' : '\\'
  const segments = raw.split(/[\\/]+/).filter(Boolean)

  // 根部分：盘符 `C:\`、UNC `\\server\share\`、POSIX `/`、或相对首段
  let root = ''
  let bodySegments: string[] = []

  const winDrive = raw.match(/^([a-zA-Z]:)[\\/]+(.*)$/)
  const unc = raw.match(/^(\\\\[^\\/]+[\\/]+[^\\/]+)[\\/]+(.*)$/)
  const posixAbs = !winDrive && !unc && /^[/\\]/.test(raw) && segments.length > 0

  if (winDrive) {
    root = `${winDrive[1]}${sep}`
    bodySegments = winDrive[2].split(/[\\/]+/).filter(Boolean)
  } else if (unc) {
    const parts = unc[1].split(/[\\/]+/).filter(Boolean)
    root = `${sep}${sep}${parts[0]}${sep}${parts[1]}${sep}`
    bodySegments = unc[2].split(/[\\/]+/).filter(Boolean)
  } else if (posixAbs) {
    root = sep
    bodySegments = segments
  } else if (segments.length > 1) {
    root = `${segments[0]}${sep}`
    bodySegments = segments.slice(1)
  } else {
    // 无分隔符的单段超长字符串（比如超长文件名），直接保留首尾
    const half = Math.max(2, Math.floor((maxLen - 1) / 2))
    return `${raw.slice(0, half)}…${raw.slice(-Math.max(2, maxLen - half - 1))}`
  }

  const tail = bodySegments.length ? bodySegments[bodySegments.length - 1] : ''
  if (!tail) return root

  // 目标形态：`C:\…\github_workspace\zen-gitsync`（尽量多带一级父目录，方便区分同名末级）
  const candidateTail = bodySegments.length >= 2
    ? `${bodySegments[bodySegments.length - 2]}${sep}${tail}`
    : tail
  const withParent = `${root}…${sep}${candidateTail}`
  if (withParent.length <= maxLen) return withParent

  const minimal = `${root}…${sep}${tail}`
  if (minimal.length <= maxLen) return minimal

  // 极端窄宽度：保住根与末段开头/结尾的可辨认部分
  const room = Math.max(2, maxLen - root.length - 2)
  const left = Math.max(1, Math.floor(room * 0.4))
  const right = Math.max(1, room - left)
  return `${root}…${tail.slice(0, left)}${tail.slice(-right)}`
}
