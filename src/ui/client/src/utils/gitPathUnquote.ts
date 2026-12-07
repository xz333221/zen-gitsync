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
// git status --porcelain 路径的反转义。
//
// git 在 porcelain v1 里对"需要引用"的路径会输出 `"path"`。触发条件之一是路径含空格，
// 且 **core.quotepath=false 也照样包引号**（实测：`?? "a b.md"`）。core.quotepath=true
// （出厂默认）时引号内还会把非 ASCII 字节写成 `\350\264\246` 形式的八进制转义。
//
// 以前的实现直接取 match[2] 当路径用，于是 UI 里所有带空格的文件都多一对引号：
//   - 暂存 → `fatal: pathspec '"Areas .../AI 账号.md"' did not match any files`
//   - 看 diff / 生成 AI 差异说明 → ENOENT
// 项目里到处下发 core.quotepath=false 只关掉了八进制转义，没解决引号本身，所以这条一直漏着。

// 只匹配"整段就是一个被引号包裹的路径"：引号内允许 `\X` 转义，但不允许裸引号。
// rename 行是 `R  "old" -> "new"`，中间的裸引号会让它匹配失败 —— 那种行原样返回，
// 因为 ` -> ` 分隔与文件名本身可能包含的 `->` 无法靠字符串可靠区分，硬切会把名字切坏。
const QUOTED_SINGLE_PATH = /^"((?:[^"\\]|\\.)*)"$/

const SIMPLE_ESCAPES: Record<string, number> = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92
}

function decodeQuotedBytes(inner: string): string {
  const encoder = new TextEncoder()
  const bytes: number[] = []
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i]
    if (ch !== '\\') {
      // 普通字符可能是非 ASCII，先按 UTF-8 拆成字节，和八进制字节混在同一缓冲区里
      for (const b of encoder.encode(ch)) bytes.push(b)
      continue
    }
    const next = inner[i + 1]
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i + 1, i + 4)
      if (/^[0-7]{3}$/.test(oct)) {
        bytes.push(parseInt(oct, 8))
        i += 3
        continue
      }
    }
    if (next && Object.prototype.hasOwnProperty.call(SIMPLE_ESCAPES, next)) {
      bytes.push(SIMPLE_ESCAPES[next])
      i += 1
      continue
    }
    // 孤立反斜杠：git 不会产生，按原字符保留，别把路径吃短
    for (const b of encoder.encode(ch)) bytes.push(b)
  }
  return new TextDecoder('utf-8').decode(new Uint8Array(bytes))
}

/**
 * 把 porcelain 输出里的路径还原成真实路径；没被引号包裹的原样返回。
 */
export function unquoteGitStatusPath(raw: string): string {
  const matched = QUOTED_SINGLE_PATH.exec(raw)
  if (!matched) return raw
  return decodeQuotedBytes(matched[1])
}
