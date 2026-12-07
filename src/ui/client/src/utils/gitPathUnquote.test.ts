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
// porcelain 路径反转义的契约：带空格的文件不能被引号污染，
// 否则暂存报 `pathspec ... did not match any files`、diff 读文件 ENOENT。

import { describe, expect, test } from 'vitest'
import { unquoteGitStatusPath } from './gitPathUnquote'

// 真实踩坑现场：obsidian vault 里 `AI 账号.md` 的未解决冲突
const REAL_PATH = 'Areas 领域（长期、无截止，持续维护）/个人信息/各种账号/AI账号/AI 账号.md'

describe('unquoteGitStatusPath', () => {
  test('去掉空格触发的包裹引号（core.quotepath=false 的实测输出）', () => {
    expect(unquoteGitStatusPath(`"${REAL_PATH}"`)).toBe(REAL_PATH)
  })

  test('解码 core.quotepath=true 的八进制转义', () => {
    expect(unquoteGitStatusPath('"AI \\350\\264\\246\\345\\217\\267.md"')).toBe('AI 账号.md')
  })

  test('八进制与非 ASCII 混排时按 UTF-8 还原', () => {
    // 「领域」是原样中文，「\\357\\274\\214」是全角逗号的字节（字符串里要写双反斜杠，
    // 单反斜杠 + 数字会被解析成 legacy octal 转义，esbuild 直接报错）
    expect(unquoteGitStatusPath('"Areas 领域\\357\\274\\214x.md"')).toBe('Areas 领域，x.md')
  })

  test('没被引号包裹的路径原样返回', () => {
    expect(unquoteGitStatusPath('中文名.md')).toBe('中文名.md')
    expect(unquoteGitStatusPath('src/a.ts')).toBe('src/a.ts')
  })

  test('解码转义的双引号与反斜杠', () => {
    expect(unquoteGitStatusPath('"a\\"b.md"')).toBe('a"b.md')
    expect(unquoteGitStatusPath('"a\\\\b.md"')).toBe('a\\b.md')
  })

  test('rename 行（含裸引号）不切分、原样返回', () => {
    const renameLine = '"old.md" -> "new.md"'
    expect(unquoteGitStatusPath(renameLine)).toBe(renameLine)
  })

  test('空串与单引号字符不被吞掉', () => {
    expect(unquoteGitStatusPath('')).toBe('')
    expect(unquoteGitStatusPath('"')).toBe('"')
  })
})
