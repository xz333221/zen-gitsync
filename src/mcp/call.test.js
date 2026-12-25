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
// `g mcp call` / `g mcp list` 的单测。
//
// 全部走注入口(假工具 / 假 stdin / 假输出),不碰真实用户数据、不起进程。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { parseCallArgs, runMcpCall, runMcpList } from './call.js';
import { ALL_TOOLS } from './tools/index.js';

function fakeIo(extra = {}) {
  const out = [];
  const err = [];
  return {
    out,
    err,
    io: {
      stdout: s => out.push(String(s)),
      stderr: s => err.push(String(s)),
      ...extra,
    },
  };
}

test('parseCallArgs: 省略参数 → {}；合法对象原样透传；非法输入给能读懂的错', async () => {
  assert.deepEqual(await parseCallArgs(undefined), { ok: true, args: {} });
  assert.deepEqual(await parseCallArgs(''), { ok: true, args: {} });
  assert.deepEqual(await parseCallArgs('{"text":"修复登录页"}'), { ok: true, args: { text: '修复登录页' } });

  const bad = await parseCallArgs('{not json');
  assert.equal(bad.ok, false);
  assert.match(bad.error, /不是合法 JSON/);

  const arr = await parseCallArgs('[1,2]');
  assert.equal(arr.ok, false);
  assert.match(arr.error, /JSON 对象/);
});

test('parseCallArgs: 参数传 "-" 时从 stdin 读（长参数/含引号时用）', async () => {
  const r = await parseCallArgs('-', { readStdin: async () => '{"project_path":"D:/ws","auto_run":false}' });
  assert.equal(r.ok, true);
  assert.deepEqual(r.args, { project_path: 'D:/ws', auto_run: false });

  // 空 stdin 当没传参数，不是报错
  const empty = await parseCallArgs('-', { readStdin: async () => '  \n' });
  assert.deepEqual(empty, { ok: true, args: {} });
});

test('runMcpCall: 对象结果 JSON 美化输出、字符串结果原样输出，退出码 0', async () => {
  const seen = [];
  const tools = [
    { name: 'echo_obj', description: 'x', inputSchema: {}, handler: async (args, ctx) => { seen.push({ args, ctx }); return { ok: true, args }; } },
    { name: 'echo_str', description: 'y', inputSchema: {}, handler: async () => '纯文本结果' },
  ];

  const obj = fakeIo({ tools, cwd: 'D:/ws' });
  const code1 = await runMcpCall(['echo_obj', '{"a":1}'], obj.io);
  assert.equal(code1, 0);
  assert.deepEqual(JSON.parse(obj.out.join('\n')), { ok: true, args: { a: 1 } });
  assert.equal(seen[0].ctx.cwd, 'D:/ws');
  assert.equal(seen[0].ctx.transport, 'cli');

  const str = fakeIo({ tools });
  const code2 = await runMcpCall(['echo_str'], str.io);
  assert.equal(code2, 0);
  assert.equal(str.out.join('\n'), '纯文本结果');
});

test('runMcpCall: 未知工具 / 参数错 / 工具抛错 → 非零退出码且错误走 stderr', async () => {
  const tools = [{ name: 'boom', description: '', inputSchema: {}, handler: async () => { throw new Error('炸了'); } }];

  const unknown = fakeIo({ tools });
  assert.equal(await runMcpCall(['nope'], unknown.io), 1);
  assert.match(unknown.err.join('\n'), /未知工具: nope/);

  const badArgs = fakeIo({ tools });
  assert.equal(await runMcpCall(['boom', '{bad'], badArgs.io), 2);
  assert.match(badArgs.err.join('\n'), /不是合法 JSON/);

  const thrown = fakeIo({ tools });
  assert.equal(await runMcpCall(['boom'], thrown.io), 1);
  assert.match(thrown.err.join('\n'), /调用失败: 炸了/);
});

test('runMcpList: 纯文本列出名字+首行说明；--json 带 inputSchema', async () => {
  const tools = [
    { name: 'alpha', description: '第一条说明\n第二行不该出现', inputSchema: { type: 'object', properties: { x: { type: 'string' } } } },
    { name: 'beta', description: '第二条', inputSchema: { type: 'object', properties: {} } },
  ];

  const plain = fakeIo({ tools });
  assert.equal(runMcpList([], plain.io), 0);
  const text = plain.out.join('\n');
  assert.match(text, /- alpha: 第一条说明/);
  assert.doesNotMatch(text, /第二行不该出现/);
  assert.match(text, /- beta: 第二条/);

  const json = fakeIo({ tools });
  assert.equal(runMcpList(['--json'], json.io), 0);
  const parsed = JSON.parse(json.out.join('\n'));
  assert.equal(parsed.length, 2);
  assert.deepEqual(parsed[0].inputSchema.properties, { x: { type: 'string' } });
});

test('真实工具表里有 workbench_dispatch（提示词里教模型调的那条命令确实指向存在的工具）', () => {
  const names = ALL_TOOLS.map(t => t.name);
  assert.ok(names.includes('workbench_dispatch'), '缺少 workbench_dispatch —— 外部引擎派发的命令会失效');
  assert.ok(names.includes('workspace_overview'));
});
