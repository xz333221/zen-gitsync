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
// `g mcp call` / `g mcp list` —— 让任何有 shell 的 Agent 直接调 zen-gitsync 的 MCP 工具,
// **不需要**先改自己的 MCP 客户端配置。
//
// 为什么需要这条命令(与 `g mcp` / `g mcp install` 是三条不同的路):
//   · `g mcp`        = stdio 协议服务端,给 MCP 客户端连的;
//   · `g mcp install`= 把 zen 的 MCP 写进别的 Agent 的配置(下次启动/新会话才生效);
//   · `g mcp call`   = 一次性调用,当轮就能用。
//
// 外部 CLI(claude/codex/opencode/...)的 MCP 配置只在进程启动时读取, 改完要新开会话才生效。
// 而「派发任务」这类能力需要当场可用 —— 主 Agent 切到外部 CLI 后, 让它直接:
//   g mcp call workbench_dispatch '{"text":"..."}'
// 比让它自己改配置、再等下一轮可靠得多, 也不依赖它会不会写某家的配置格式。
//
// 输出口径:stdout 只放结果(字符串原样、对象 JSON 美化), 诊断/错误一律走 stderr,
// 退出码 0 = 成功, 1 = 工具不存在或执行失败, 2 = 参数错误。
import { ALL_TOOLS } from './tools/index.js';

const USAGE = [
  'g mcp call —— 直接调用一个 zen-gitsync 工具(不需要注册 MCP 客户端)',
  '',
  '用法:',
  '  g mcp list [--json]              列出全部工具(名字 + 说明;--json 带 inputSchema)',
  '  g mcp call <工具名> [JSON参数]   调用工具;参数省略 = {}',
  '  g mcp call <工具名> -            从 stdin 读 JSON 参数(参数太长或含引号时用)',
  '',
  '例子:',
  '  g mcp call workspace_overview',
  '  g mcp call workbench_dispatch \'{"text":"修复登录页的样式问题"}\'',
  '  g mcp call workbench_tasks --help',
].join('\n');

/** 取说明文字的首行(避免一次列 24 条时刷屏)。 */
function firstLine(text, max = 120) {
  const line = String(text || '').split(/\r?\n/)[0].trim();
  return line.length > max ? `${line.slice(0, max - 1)}…` : line;
}

/**
 * 解析 `g mcp call` 的 JSON 参数。
 *
 * 接受 undefined / 空串 / '-' / JSON 文本;'-' 表示从 stdin 读(参数里带引号或太长时走这条)。
 * 只认普通对象 —— 工具参数在 schema 里都是 object。
 *
 * @param {string|undefined} raw
 * @param {{ readStdin?: () => Promise<string> }} [io]
 * @returns {Promise<{ ok: true, args: object } | { ok: false, error: string }>}
 */
export async function parseCallArgs(raw, io = {}) {
  if (raw === undefined || raw === '') return { ok: true, args: {} };
  let text = String(raw);
  if (text.trim() === '-') {
    try {
      text = await (io.readStdin ? io.readStdin() : readStdin());
    } catch (err) {
      return { ok: false, error: `读取 stdin 失败: ${err?.message || err}` };
    }
    if (!String(text || '').trim()) return { ok: true, args: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(String(text));
  } catch (err) {
    return { ok: false, error: `参数不是合法 JSON: ${err?.message || err}` };
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '参数必须是一个 JSON 对象,例如 {"text":"..."}' };
  }
  return { ok: true, args: parsed };
}

function readStdin() {
  return new Promise((resolve, reject) => {
    let data = '';
    process.stdin.setEncoding('utf8');
    process.stdin.on('data', chunk => { data += chunk; });
    process.stdin.on('end', () => resolve(data));
    process.stdin.on('error', reject);
  });
}

/**
 * `g mcp list` 的实现。
 *
 * @param {string[]} argv
 * @param {{ tools?: Array<object>, stdout?: (s: string) => void }} [io]
 * @returns {number} 退出码
 */
export function runMcpList(argv = [], io = {}) {
  const tools = Array.isArray(io.tools) ? io.tools : ALL_TOOLS;
  const stdout = io.stdout || (s => console.log(s));
  if (argv.includes('--help') || argv.includes('-h')) {
    stdout(USAGE);
    return 0;
  }
  if (argv.includes('--json')) {
    stdout(JSON.stringify(tools.map(t => ({
      name: t.name,
      description: t.description,
      inputSchema: t.inputSchema,
    })), null, 2));
    return 0;
  }
  const lines = tools.map(t => `- ${t.name}: ${firstLine(t.description)}`);
  stdout(`${tools.length} 个工具:\n${lines.join('\n')}\n\n用 \`g mcp call <工具名> '<JSON参数>'\` 调用;--json 可看完整参数 schema。`);
  return 0;
}

/**
 * `g mcp call` 的实现。
 *
 * 可注入 `tools` / 输出 / stdin, 单测不碰真实用户数据(只调假工具)。
 *
 * @param {string[]} argv - `call` 之后的参数
 * @param {{ tools?: Array<object>, stdout?: (s: string) => void, stderr?: (s: string) => void,
 *           readStdin?: () => Promise<string>, cwd?: string }} [io]
 * @returns {Promise<number>} 退出码
 */
export async function runMcpCall(argv = [], io = {}) {
  const tools = Array.isArray(io.tools) ? io.tools : ALL_TOOLS;
  const stdout = io.stdout || (s => console.log(s));
  const stderr = io.stderr || (s => console.error(s));

  if (argv.length === 0 || argv[0] === '--help' || argv[0] === '-h') {
    // 没带工具名 = 用法说明(走 stdout 方便 `g mcp call --help | less`)
    stdout(USAGE);
    return argv.length === 0 ? 2 : 0;
  }

  const name = String(argv[0]).trim();
  const tool = tools.find(t => t.name === name);
  if (!tool) {
    stderr(`未知工具: ${name}`);
    stderr(`可用工具: ${tools.map(t => t.name).join(', ')}`);
    return 1;
  }
  if (argv[1] === '--help' || argv[1] === '-h') {
    stdout(`${tool.name}\n${tool.description}\n\n参数 schema:\n${JSON.stringify(tool.inputSchema || {}, null, 2)}`);
    return 0;
  }

  const parsedArgs = await parseCallArgs(argv[1], io);
  if (!parsedArgs.ok) {
    stderr(parsedArgs.error);
    return 2;
  }

  try {
    const result = await tool.handler(parsedArgs.args, {
      cwd: io.cwd || process.cwd(),
      locale: 'zh',
      transport: 'cli',
    });
    if (typeof result === 'string') stdout(result);
    else stdout(JSON.stringify(result ?? null, null, 2));
    return 0;
  } catch (err) {
    stderr(`调用失败: ${err?.message || err}`);
    return 1;
  }
}

export default { runMcpCall, runMcpList, parseCallArgs };
