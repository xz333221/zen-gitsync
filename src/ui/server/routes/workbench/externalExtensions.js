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
// 外部 CLI 引擎（claude / codex / opencode / codebuddy / pi / codearts / qoder / mcode / dsh）
// 的**扩展接入提示词**。
//
// 为什么需要单独一份、不能直接用 g ai 的 extensions.promptSuffix():
//   g ai 的 extensionSection 写的是「这些 MCP 工具已挂到你的工具列表里，直接调用即可」——
//   对外部 CLI 那是假话：它们有自己的工具表，不会读 zen-gitsync 的 mcp.json。
//   硬塞过去模型会以为自己有 mcp__* 工具，然后调用失败。
//
// 这里给外部引擎的是**真实情况**：
//   ① Skill：纯文本 + SKILL.md 路径，任何有文件读取能力的 Agent 都能用（与 g ai 同一套清单）；
//   ② MCP：列出 zen-gitsync 里配置了哪些服务（含命令），说明它们还没进你的工具表，
//      要用就按你自己的 CLI 格式登记（或让用户配）；同时给出 `g mcp install <target>`；
//   ③ zen-gitsync 自己的工具（派发等）：**不用注册**，`g mcp call <tool> '<json>'`
//      当轮就能调（含 workbench_dispatch）—— 这是「换主 Agent 也能派活」的关键。
//
// 纯函数、不读磁盘：skills / mcpServers 由调用方（agentRoutes）从 getWebExtensions 取好后传入。
import { buildSkillsPrompt } from '../../../../cli/ai/skills.js';
import { TARGETS } from '../../../../mcp/install.js';

/** `g mcp install` 支持的外部目标（zen 自己不算外部目标） */
export const INSTALL_TARGETS = TARGETS.filter(t => t.id !== 'zen').map(t => t.id);

/**
 * 外部引擎派发任务的调用方式（写进派活策略段，模型照抄即可）。
 * 独立成常量：提示词文案与单测引用同一份，改命令时不会只改一边。
 */
export const EXTERNAL_DISPATCH_CMD = 'g mcp call workbench_dispatch \'{"text":"..."}\'';

/**
 * 带来源会话 id 的派发命令：多带一个 `session_id`，任务跑完后 dispatchWatch 会
 * 唤醒这条会话汇报（外部引擎与 g ai 的 dispatch_task 同闭环）。
 * sessionId 只接受简单字符集（会话 id 形如 ag-xxxx），不合法就退回不带 id 的基础命令。
 *
 * @param {string} [sessionId]
 * @returns {string}
 */
export function buildExternalDispatchCmd(sessionId) {
  const sid = String(sessionId || '').trim();
  if (!/^[\w.-]+$/.test(sid)) return EXTERNAL_DISPATCH_CMD;
  return `g mcp call workbench_dispatch '{"text":"...","session_id":"${sid}"}'`;
}

/**
 * 把 extensions.mcp 的连接对象归一成提示词要显示的列表项（纯函数，便于单测）。
 *
 * @param {object} extensions - AgentExtensions 实例（或同形状的测试桩）
 * @returns {Array<{ id:string, transport:string, command:string, tools:string[], error:string }>}
 */
export function summarizeMcpServers(extensions) {
  const connections = Array.isArray(extensions?.mcp?.connections) ? extensions.mcp.connections : [];
  return connections.map(c => {
    const cfg = c?.config || {};
    const args = Array.isArray(cfg.args) ? cfg.args.map(String) : [];
    const command = c?.transport === 'http'
      ? String(cfg.url || cfg.command || '')
      : [cfg.command, ...args].filter(Boolean).map(String).join(' ');
    return {
      id: String(c?.id || ''),
      transport: String(c?.transport || 'stdio'),
      command,
      tools: Array.isArray(c?.tools) ? c.tools.map(t => String(t?.name || t)).filter(Boolean) : [],
      error: typeof c?.error === 'string' ? c.error : '',
    };
  });
}

/**
 * 拼「外部引擎可用的扩展与工具接入」提示词块。
 *
 * @param {{ skills?: Array<object>, mcpServers?: Array<object>, locale?: string, installTargets?: string[] }} [input]
 * @returns {string} 始终非空（哪怕没有 skill/MCP，也要告诉它 `g mcp call` 怎么用）
 */
export function buildExternalExtensionSection({
  skills = [],
  mcpServers = [],
  locale = 'zh',
  installTargets = INSTALL_TARGETS,
} = {}) {
  const en = String(locale || '').startsWith('en');
  const skillBlock = buildSkillsPrompt(skills, { locale, external: true });
  const targets = (installTargets.length ? installTargets : INSTALL_TARGETS).join(en ? ', ' : '、');
  const servers = Array.isArray(mcpServers) ? mcpServers.filter(s => s && s.id) : [];

  if (en) {
    const serverLines = servers.map(s => {
      const where = s.transport === 'http' ? `http: ${s.command || '(no url)'}` : `stdio: ${s.command || '(no command)'}`;
      if (s.error) return `- ${s.id} (${where}) — connection failed: ${s.error}`;
      const toolList = s.tools?.length ? ` — ${s.tools.length} tools: ${s.tools.join(', ')}` : '';
      return `- ${s.id} (${where})${toolList}`;
    });
    const serversSection = servers.length
      ? `\n\n## MCP servers configured in zen-gitsync\n${serverLines.join('\n')}\n`
        + 'These belong to g ai\'s extension layer; `g mcp call` cannot invoke them. To use one in your own session, '
        + 'register it in your CLI\'s own MCP config (prefer project-level config; ask the user before editing global config). '
        + 'It usually takes a new session / process restart to take effect.'
      : '';
    return `${skillBlock}\n\n# MCP and zen-gitsync tool access\n`
      + 'The extensions below are not automatically in your tool list unless you registered them yourself — use them as follows.\n'
      + `${serversSection}\n\n## Calling zen-gitsync's own tools (no registration needed, works this turn)\n`
      + '- `g mcp list` lists every tool; `g mcp call <tool> \'<json>\'` runs one, e.g. `g mcp call workspace_overview \'{}\'` '
      + '(or `g mcp call <tool> -` to read the JSON from stdin when quoting is awkward). '
      + 'Dispatch-style tools need a running g ui instance and forward to it; failures explain why.\n'
      + `- Optional — register zen-gitsync as your own MCP server (takes effect on a new session): \`g mcp install <target>\`, `
      + `then \`g mcp install --list\` to check status. Targets: ${targets}.`;
  }

  const serverLines = servers.map(s => {
    const where = s.transport === 'http' ? `http：${s.command || '(无 url)'}` : `stdio：${s.command || '(无命令)'}`;
    if (s.error) return `- ${s.id}（${where}）— 连接失败：${s.error}`;
    const toolList = s.tools?.length ? `— ${s.tools.length} 个工具：${s.tools.join(', ')}` : '';
    return `- ${s.id}（${where}）${toolList}`;
  });
  const serversSection = servers.length
    ? `\n\n## 在 zen-gitsync 里配置的 MCP 服务\n${serverLines.join('\n')}\n`
      + '这些服务属于 g ai 的扩展层，`g mcp call` 调不到它们。想在自己的会话里用，需要按你这个 CLI 的 MCP 配置格式把它们登记进去'
      + '（优先项目级配置；改用户全局配置前先征得用户同意），通常新开会话/重启进程后才生效。'
    : '';
  return `${skillBlock}\n\n# MCP 与 zen-gitsync 工具接入\n`
    + '下面的扩展不会自动出现在你的工具表里（除非你自己注册过），按需取用即可。\n'
    + `${serversSection}\n\n## 直接调用 zen-gitsync 自己的工具（无需注册，当轮生效）\n`
    + '- `g mcp list` 列出全部工具；`g mcp call <工具名> \'<JSON 参数>\'` 调用一个，例如 `g mcp call workspace_overview \'{}\'`'
    + '（引号不好写时用 `g mcp call <工具名> -` 从 stdin 读 JSON）。'
    + '派发类工具需要 g ui 正在运行，会转发给它；失败时结果里会说明原因。\n'
    + `- 可选：把 zen-gitsync 注册成你自己的 MCP 服务（新开会话后生效）—— \`g mcp install <target>\`，`
    + `用 \`g mcp install --list\` 看状态。可用 target：${targets}。`;
}

export default { buildExternalExtensionSection, summarizeMcpServers, INSTALL_TARGETS, EXTERNAL_DISPATCH_CMD, buildExternalDispatchCmd };
