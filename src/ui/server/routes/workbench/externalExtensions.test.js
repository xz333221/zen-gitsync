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
// 外部引擎的扩展接入提示词块单测。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { ALL_TOOLS } from '../../../../mcp/tools/index.js';
import { buildExternalExtensionSection, summarizeMcpServers, INSTALL_TARGETS, EXTERNAL_DISPATCH_CMD, buildExternalDispatchCmd } from './externalExtensions.js';

const skills = [
  { id: 'pdf', name: 'pdf', description: '处理 PDF', file: 'C:/skills/pdf/SKILL.md', scope: 'global' },
];

test('没有任何扩展时也给出 g mcp call 的用法（派发靠它，不能省）', () => {
  const zh = buildExternalExtensionSection({ skills: [], mcpServers: [], locale: 'zh' });
  assert.match(zh, /g mcp list/);
  assert.match(zh, /g mcp call <工具名>/);
  assert.match(zh, /workspace_overview/);
  assert.match(zh, /g mcp install <target>/);
  assert.doesNotMatch(zh, /已安装的 Skill/);
  assert.doesNotMatch(zh, /在 zen-gitsync 里配置的 MCP 服务/);
});

test('有 skill 与 MCP 时：带 SKILL.md 路径、服务器命令与工具名，且不谎称已挂进工具表', () => {
  const mcpServers = [
    { id: 'fs', transport: 'stdio', command: 'npx -y @modelcontextprotocol/server-filesystem D:/ws', tools: ['read_file', 'list_dir'], error: '' },
    { id: 'broken', transport: 'http', command: 'http://127.0.0.1:9999/mcp', tools: [], error: 'timeout' },
  ];
  const zh = buildExternalExtensionSection({ skills, mcpServers, locale: 'zh' });
  assert.match(zh, /已安装的 Skill/);
  assert.match(zh, /C:\/skills\/pdf\/SKILL\.md/);
  assert.match(zh, /fs（stdio：npx -y @modelcontextprotocol\/server-filesystem D:\/ws）— 2 个工具：read_file, list_dir/);
  assert.match(zh, /broken（http：http:\/\/127\.0\.0\.1:9999\/mcp）— 连接失败：timeout/);
  assert.match(zh, /不会自动出现在你的工具表|不会自动出现/);
  assert.match(zh, /`g mcp call` 调不到它们/);
  assert.match(zh, /改用户全局配置前先征得用户同意/);
  assert.match(zh, /g mcp install <target>/);
});

test('英文界面走英文，且安装目标来自 TARGETS（不手写第二份清单）', () => {
  const en = buildExternalExtensionSection({ skills, mcpServers: [], locale: 'en-US' });
  assert.match(en, /Installed skills/);
  assert.match(en, /Calling zen-gitsync's own tools/);
  assert.doesNotMatch(en, /直接调用/);
  assert.match(en, /claude-code/);
  assert.match(en, /codex/);

  const zh = buildExternalExtensionSection({ locale: 'zh' });
  for (const t of INSTALL_TARGETS) {
    assert.ok(zh.includes(t), `提示词里缺 target ${t}`);
  }
  assert.ok(!INSTALL_TARGETS.includes('zen'), 'zen 自己不是 g mcp install 的外部目标');
});

test('summarizeMcpServers: stdio 带 args、http 用 url、错误原样带出', () => {
  const fake = {
    mcp: {
      connections: [
        { id: 'a', transport: 'stdio', config: { command: 'npx', args: ['-y', 'pkg'] }, tools: [{ name: 't1' }], error: null },
        { id: 'b', transport: 'http', config: { url: 'http://127.0.0.1:1/mcp' }, tools: [], error: 'boom' },
      ],
    },
  };
  const out = summarizeMcpServers(fake);
  assert.equal(out[0].command, 'npx -y pkg');
  assert.deepEqual(out[0].tools, ['t1']);
  assert.equal(out[0].error, '');
  assert.equal(out[1].command, 'http://127.0.0.1:1/mcp');
  assert.equal(out[1].error, 'boom');

  // 没有 mcp 的扩展层（没装任何服务）返回空数组，不抛
  assert.deepEqual(summarizeMcpServers({}), []);
  assert.deepEqual(summarizeMcpServers(null), []);
});

test('源码守卫：agentRoutes 的外部引擎分支确实拼进了扩展块与 MCP 派发策略', () => {
  const src = readFileSync(new URL('./agentRoutes.js', import.meta.url), 'utf8');
  assert.match(src, /buildExternalExtensionSection\(\{/);
  assert.match(src, /mcpServers:\s*summarizeMcpServers\(extensions\)/);
  // 两段都必须真的落到 promptPrefix 上（只 import 不拼 = 模型永远看不到）
  assert.match(src, /promptPrefix = promptPrefix \? `\$\{promptPrefix\}\\n\\n\$\{extensionBlock\}` : extensionBlock/);
  assert.match(src, /toolCmd:\s*buildExternalDispatchCmd\(session\.sessionId\)/);
  // 命令本身指向真实存在的 MCP 工具（拼写漂了模型会调一个不存在的名字）
  assert.match(EXTERNAL_DISPATCH_CMD, /^g mcp call workbench_dispatch '.*text.*'$/);
});

test('buildExternalDispatchCmd: 带合法会话 id 时写进 session_id（醒来要认会话）；非法值退回基础命令', () => {
  const cmd = buildExternalDispatchCmd('ag-mvzh17c0-kb8ihnqm');
  assert.ok(cmd.includes('"session_id":"ag-mvzh17c0-kb8ihnqm"'), cmd);
  assert.ok(cmd.includes('"text"'), '不能丢掉 text 字段');
  assert.match(cmd, /^g mcp call workbench_dispatch '\{.*\}'$/);

  // 空 / 非法字符 / 注入尝试 → 退回不带 id 的命令，不把脏值拼进 shell 片段
  assert.equal(buildExternalDispatchCmd(''), EXTERNAL_DISPATCH_CMD);
  assert.equal(buildExternalDispatchCmd('ag-1"; rm -rf /'), EXTERNAL_DISPATCH_CMD);
});

test('workbench_dispatch 工具 schema 暴露 session_id（用注册后的 MCP 工具派发时也能带回来）', () => {
  const tool = ALL_TOOLS.find(t => t.name === 'workbench_dispatch');
  assert.ok(tool, '缺少 workbench_dispatch');
  assert.ok(tool.inputSchema?.properties?.session_id, 'schema 里必须有 session_id');
  assert.ok(String(tool.description).includes('派发'));
});
