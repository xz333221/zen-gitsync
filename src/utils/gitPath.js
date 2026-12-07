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
// git status --porcelain 的路径反转义。
//
// 含空格的路径会被 git 加上双引号（**core.quotepath=false 也一样**，实测 `?? "a b.md"`），
// core.quotepath=true（出厂默认）时引号内还有 `\350\264\246` 形式的八进制转义。
// 项目里到处下发 core.quotepath=false 只关掉了八进制转义，引号本身没人处理 ——
// 谁直接拿路径用，谁就会拿到一个首尾带 `"`、指向不存在文件的路径。
//
// 前端同款实现在 src/ui/client/src/utils/gitPathUnquote.ts（浏览器没有 Buffer，
// 用 TextEncoder/TextDecoder 走字节），两边行为要一致，改一处记得同步另一处。
export function unquoteGitPorcelainPath(raw) {
  if (typeof raw !== 'string') return raw;
  // 只处理"整段就是一个被引号包裹的路径"；rename 行（`R  "old" -> "new"`）里有裸引号，
  // 匹配不上就原样返回 —— ` -> ` 与文件名本身可能包含的 `->` 无法靠字符串可靠区分。
  const matched = /^"((?:[^"\\]|\\.)*)"$/.exec(raw);
  if (!matched) return raw;
  const inner = matched[1];
  const bytes = [];
  const pushChar = (ch) => {
    const buf = Buffer.from(ch, 'utf8');
    for (let k = 0; k < buf.length; k++) bytes.push(buf[k]);
  };
  const simpleEscapes = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 };
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (ch !== '\\') { pushChar(ch); continue; }
    const next = inner[i + 1];
    if (next >= '0' && next <= '7') {
      const oct = inner.slice(i + 1, i + 4);
      if (/^[0-7]{3}$/.test(oct)) { bytes.push(parseInt(oct, 8)); i += 3; continue; }
    }
    if (next && Object.prototype.hasOwnProperty.call(simpleEscapes, next)) {
      bytes.push(simpleEscapes[next]);
      i += 1;
      continue;
    }
    // 孤立反斜杠：git 不会产生，按原字符保留，别把路径吃短
    pushChar(ch);
  }
  return Buffer.from(bytes).toString('utf8');
}
