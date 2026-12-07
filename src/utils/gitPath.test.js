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
// 契约：porcelain 的路径必须还原成真实路径，否则暂存/diff 全部指向不存在的文件。
// 前端 src/ui/client/src/utils/gitPathUnquote.test.ts 是同一套算法的另一份实现，
// 两份用例要保持一致 —— 改了一边记得同步另一边。

import test from 'node:test'
import assert from 'node:assert/strict'
import { unquoteGitPorcelainPath } from './gitPath.js'

// 真实踩坑现场：obsidian vault 里 `AI 账号.md` 的未解决冲突
const REAL_PATH = 'Areas 领域（长期、无截止，持续维护）/个人信息/各种账号/AI账号/AI 账号.md'

test('去掉空格触发的包裹引号（core.quotepath=false 的实测输出）', () => {
  assert.equal(unquoteGitPorcelainPath(`"${REAL_PATH}"`), REAL_PATH)
})

test('解码 core.quotepath=true 的八进制转义', () => {
  // '\\350' 在 JS 里是「反斜杠 + 350」两个部分，正是 git 输出的样子
  assert.equal(unquoteGitPorcelainPath('"AI \\350\\264\\246\\345\\217\\267.md"'), 'AI 账号.md')
})

test('八进制与非 ASCII 混排时按 UTF-8 还原', () => {
  assert.equal(unquoteGitPorcelainPath('"Areas 领域\\357\\274\\214x.md"'), 'Areas 领域，x.md')
})

test('没被引号包裹的路径原样返回', () => {
  assert.equal(unquoteGitPorcelainPath('中文名.md'), '中文名.md')
  assert.equal(unquoteGitPorcelainPath('src/a.ts'), 'src/a.ts')
})

test('解码转义的双引号与反斜杠', () => {
  assert.equal(unquoteGitPorcelainPath('"a\\"b.md"'), 'a"b.md')
  assert.equal(unquoteGitPorcelainPath('"a\\\\b.md"'), 'a\\b.md')
})

test('rename 行（含裸引号）不切分、原样返回', () => {
  const renameLine = '"old.md" -> "new.md"'
  assert.equal(unquoteGitPorcelainPath(renameLine), renameLine)
})

test('空串、单个引号、非字符串不被吞掉', () => {
  assert.equal(unquoteGitPorcelainPath(''), '')
  assert.equal(unquoteGitPorcelainPath('"'), '"')
  assert.equal(unquoteGitPorcelainPath(undefined), undefined)
})
