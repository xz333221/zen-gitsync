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
// 外部 CLI 引擎的「一轮对话」执行器。
//
// 与内置 g ai 的**根本差别**：谁跑智能体循环。
//   g ai     ── 服务端跑：streamChatOnce 拿 LLM 流 → 服务端 executeTool → 回灌 → 循环
//   外部 CLI ── CLI 跑：它有自己的工具集、系统提示词、权限模型。服务端退化成一根管子，
//               只负责 spawn、把它的 NDJSON 翻译成与 g ai **完全相同**的一组 SSE 事件。
//
// 所以这个文件里**没有**任何模型调用、工具执行、安全守卫 —— 那些都是 CLI 自己的事。
//
// ⚠️ 两条不重复实现的红线（本仓库 agentParity.test.js 就是为这类分叉立的规矩）：
//   1. **spawn 与协议解析一律复用 taskRunner.js**，绝不在这里再写一份。
//      `createClaudeEventHandler` / `createOpencodeEventHandler` /
//      `createCodexEventHandler` / `createCodebuddyEventHandler` /
//      `createPiEventHandler`
//      的签名是 `(job, appendOutput, appendThinking, toolCalls)` —— 回调早已抽象好，
//      这里只是换一组回调（推 SSE 而不是推工作台面板），所以适配层能很薄。
//   2. **权限档不在这里决定**。taskRunner 的 launcher 已经带死了各自的档位
//      （claude: --permission-mode bypassPermissions --dangerously-skip-permissions；
//        opencode: --auto；codex: --dangerously-bypass-approvals-and-sandbox；
//        codebuddy: -y；pi: -a —— 它没有权限系统，-a 是"信任项目本地配置"）。
//      与工作台任务执行保持一致。要改档位请改 launcher，别在这儿加参数。
//
// 关于 headless 权限（2026-09-28 实测，三家在非交互下的真实行为；codebuddy 2026-10-12 补测；
// pi 2026-10-13 核对官方文档）：
//   claude   默认档也能跑，但不放开会挡住写操作；工作台那套是 bypassPermissions。
//   codex    默认档是只读沙箱（写文件被拦），所以要 --dangerously-bypass-...
//   opencode **不给 --auto 会卡死**（在等一个永远不会有人回答的交互式批准）。
//   codebuddy 不给 -y 时写操作被拦（init 事件回传 permissionMode 可验证）；
//             另外它每次运行自带引擎服务器，默认端口 62443 会被 WorkBuddy
//             桌面版占着，所以 launcher 固定传 --port 0 让 OS 选空闲端口。
//   pi       **没有权限系统**（官方原话），不存在"等人点允许"卡死的问题；
//             但项目本地 .pi/ 配置默认不被信任，launcher 传 -a 显式信任。
//   这正是 AgentView 里没有终端、没人能点"允许"所决定的 —— 必须预设档位。

import { spawn, execFile } from 'child_process';
import { logger } from './shared.js';
import { engineLabel } from './agentEngines.js';
import { buildExternalEngineGateway } from './executorGateway.js';
import {
  createToolCallTracker,
  EXECUTOR_LAUNCHERS,
  EXECUTOR_HANDLERS,
  isBenignCliStderr,
} from './taskRunner.js';

/**
 * 引擎 → spawn 实现。直接复用 taskRunner 的运行时分发表（EXECUTOR_LAUNCHERS）——
 * 不在这里另抄一张表：那张表已经是"执行器 → launcher"的唯一真相源，抄一份就等于
 * 给未来某次"加了第五家只改了一处"埋雷。别名导出只为保持本模块对外的旧名字。
 */
export const ENGINE_LAUNCHERS = EXECUTOR_LAUNCHERS;

/** 引擎 → NDJSON 事件处理器工厂。同上，复用 taskRunner 的 EXECUTOR_HANDLERS。 */
export const ENGINE_HANDLERS = EXECUTOR_HANDLERS;

/** 输出片段最长保留多少字符（与前端 MAX_LOG_DISPLAY 的口径一致，防止会话文件膨胀） */
const MAX_ACCUM = 400_000;

/**
 * 杀掉 CLI 进程树。
 *
 * 为什么不能只 child.kill()：claude/opencode/codex 都会自己再拉起子进程（它跑的命令、
 * 它的内部 worker）。只杀父进程的话，用户点了「停止」但机器上还有东西在跑 ——
 * 表现为"界面停了，文件还在被改"。Windows 上必须 taskkill /T。
 */
function killChildTree(child) {
  if (!child || !child.pid || child.exitCode !== null) return;
  try {
    if (process.platform === 'win32') {
      execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
    } else {
      child.kill('SIGTERM');
    }
  } catch { /* 尽力而为：杀不掉也不该让整轮对话抛错 */ }
}

/**
 * 跑一轮外部 CLI 引擎的对话。
 *
 * @param {object}   args
 * @param {object}   args.session        会话记录（会被就地更新：messages / engineSessionId）
 * @param {string}   args.engine         'claude' | 'opencode' | 'codex' | 'codebuddy' | 'pi'
 * @param {string}   args.userMessage    用户这一轮说的话
 * @param {string}   args.cwd            工作目录
 * @param {string}   [args.promptPrefix] 拼在用户消息**前面**的工作区状态块（见 agentRoutes）
 * @param {string[]} [args.filePaths]    本轮附件落盘的绝对路径，附在用户消息后面
 * @param {AbortSignal} [args.signal]    用户点「停止」时中止
 * @param {string|object} [args.model]     hub 模型名或模型对象（见 executorGateway.resolveExternalModel）
 * @param {object}   [args.rawConfig]     原始配置（含 modelHub / models），用于算网关 env
 * @param {object}   [args.env]           已算好的网关 env 叠加（给了就不再从 rawConfig 算）
 * @param {(evt: object) => void} args.send  SSE 发送器
 * @param {(child: object) => void} [args.onChild]  spawn 成功后回传，供路由层做中止兜底
 * @param {object}   [args.launchers]    注入口（单测传假的，避免真 spawn CLI）
 * @param {object}   [args.handlers]     注入口（同上）
 * @param {Function} [args.killTree]     杀进程树的实现（单测注入，Windows 上真实现走 taskkill）
 * @returns {Promise<{aborted: boolean, usage?: {inputTokens: number, outputTokens: number, totalTokens: number, cachedTokens: number}}>}
 *   usage 来自 handler 落在 job 上的本轮用量（目前 claude 的 result 事件提供）；没有就不带该字段。
 */
export async function runExternalTurn({
  session,
  engine,
  userMessage,
  cwd,
  promptPrefix = '',
  filePaths = [],
  model,
  rawConfig,
  env,
  signal,
  send,
  onChild,
  launchers = ENGINE_LAUNCHERS,
  handlers = ENGINE_HANDLERS,
  killTree = killChildTree,
} = {}) {
  const label = engineLabel(engine);
  const launch = launchers[engine];
  const makeHandler = handlers[engine];
  if (typeof launch !== 'function' || typeof makeHandler !== 'function') {
    send({ type: 'error', error: `未知的外部引擎: ${engine}` });
    return { aborted: false };
  }

  if (!Array.isArray(session.messages)) session.messages = [];

  // 附件只传**路径**，内容不进 prompt —— 与 g ai 那条链路同一条口径
  // （外部 CLI 自己有 read 工具，让它按需读，省 token 也更准）。
  const attachBlock = (Array.isArray(filePaths) ? filePaths : []).filter(Boolean).length > 0
    ? `\n\n---\n\n本轮附件已落盘到以下绝对路径，请按需读取：\n${filePaths.filter(Boolean).map(p => `- ${p}`).join('\n')}`
    : '';

  session.messages.push({ role: 'user', content: userMessage || ' ' });

  // 工作区状态块拼在**用户消息前面**：外部 CLI 都只认自己的约定文件，
  // 而往项目里写 AGENTS.md / CLAUDE.md 会弄脏用户的工作区（三个引擎实测也不一致：
  // claude 只读 CLAUDE.md、codex 只读 AGENTS.md、opencode 两个都不读）。
  // 所以统一走 prompt 前缀 —— 一份实现喂五家，且不碰用户的仓库。
  const prompt = `${promptPrefix ? `${promptPrefix}\n\n---\n\n` : ''}${userMessage || ''}${attachBlock}`;

  // 模型中心网关：已接入的引擎（claude / dsh / opencode / codex / codebuddy / pi）由
  // executorGateway 统一生成网关描述（env + 模型名 + hub 地址 + key），交给 launcher
  // 按各自的 CLI 约定落地；网关不可用 / 没传配置 / 未接入的引擎 → null → 保持老三参数调用。
  const gateway = rawConfig ? buildExternalEngineGateway({ engine, rawConfig, model }) : null;
  const envOverlay = env && typeof env === 'object' && Object.keys(env).length > 0
    ? env
    : (gateway ? gateway.env : {});
  const images = (Array.isArray(filePaths) ? filePaths : [])
    .filter(p => typeof p === 'string' && /\.(?:png|jpe?g|gif|webp|bmp)$/i.test(p.trim()))
    .map(p => p.trim());
  let launchOptions = null;
  if (gateway) {
    launchOptions = {
      env: envOverlay,
      model: gateway.model,
      provider: gateway.provider,
      apiBase: gateway.apiBase,
      apiKey: gateway.apiKey,
      ...(images.length > 0 ? { images } : {}),
    };
  } else if (Object.keys(envOverlay).length > 0) {
    // 兼容直接注入 env 的旧调用（没走 gateway 描述，也没有模型名/hub 地址）
    launchOptions = {
      env: envOverlay,
      ...(images.length > 0 ? { images } : {}),
    };
  } else if (images.length > 0) {
    launchOptions = { images };
  }

  let child;
  try {
    const launched = launchOptions
      ? await launch(cwd, prompt, session.engineSessionId || '', launchOptions)
      : await launch(cwd, prompt, session.engineSessionId || '');
    child = launched?.child;
    if (!child) throw new Error('launcher 未返回子进程');
  } catch (err) {
    const msg = `${label} 启动失败：${err?.message || err}`;
    send({ type: 'error', error: msg });
    return { aborted: false };
  }
  if (typeof onChild === 'function') onChild(child);

  // job 只是**载体**：taskRunner 的 handler 与 tracker 都按 job.toolCalls /
  // job.claudeSessionId 这两个字段工作。用一个轻量对象顶上，任务记录不受影响。
  const job = { toolCalls: [], claudeSessionId: session.engineSessionId || '' };

  let text = '';
  const appendText = (t) => {
    if (typeof t !== 'string' || !t) return;
    text = text.length > MAX_ACCUM ? text : text + t;
    send({ type: 'content', delta: t });
  };

  // 思考过程与正文同口径累计：SSE 实时推一份，落盘用累计文本（reasoning_content）。
  let thinking = '';
  const appendThinking = (t) => {
    if (typeof t !== 'string' || !t) return;
    thinking = thinking.length > MAX_ACCUM ? thinking : thinking + t;
    send({ type: 'thinking', delta: t });
  };

  // 工具调用：tracker 的增量回调直接映射成前端已有的两种事件。
  // 外部 CLI 都给不出"命令执行中的增量输出"（那是 g ai 服务端执行才有的），
  // 所以不发 tool_output —— 前端的 toolCall.result 从空开始、tool_result 时一次填满。
  //
  // ⚠️ **必须先补一条 tool_call_start**，哪怕这次更新已经是终态：
  //   claude 会先推 tool_use(running)、再推 tool_result；但 **opencode 与 codex 是
  //   一次性推一条已完成的事件**（opencode state.status=completed / codex item.completed），
  //   根本没有 running 阶段。前端收到 tool_result 时是按 toolCallId 去已有列表里 find 的，
  //   找不到就**静默丢弃** —— 表现是"工具明明跑了，界面上什么都没有"。
  //   所以这里按 id 记一份"已宣告过"，第一次见到就补 start。
  const announced = new Set();
  const tracker = createToolCallTracker(job, (updates) => {
    for (const u of updates) {
      if (!u) continue;
      const id = u.id || '';
      if (id && !announced.has(id)) {
        announced.add(id);
        // 完整参数一律带上：展开态就该看到原文，而不是 200 字摘要。
        // tracker 给的 u.arguments 本来就只受 taskRunner 的落盘预算约束
        // (MAX_TOOL_ARGS)，与内置 g ai 那条链路（agentChat.js）同一口径 ——
        // 两条路都别按工具类分叉，"正在跑"和"刷新后重放"必须看到同一份参数。
        // 计划类工具的 steps 也在这份 arguments 里，组件库按工具名自己认。
        send({ type: 'tool_call_start', toolCallId: id, name: u.name, argsPreview: u.argsPreview || '', arguments: u.arguments || '' });
      }
      if (u.status !== 'running') {
        send({
          type: 'tool_result',
          toolCallId: id,
          result: u.status === 'error' ? (u.error || u.result || '工具执行失败') : (u.result || ''),
        });
      }
    }
  });

  // 思考过程：与正文分开推，前端有独立可折叠区域
  const handleEvent = makeHandler(job, appendText, appendThinking, tracker);

  // NDJSON 分行：最后一段可能不完整，留给下一批（与 taskRunner 同一套做法）
  const lineBuf = { stdout: '', stderr: '' };
  const handleLine = (line, channel) => {
    const trimmed = line.trim();
    if (!trimmed) return;
    if (channel === 'stderr' || !trimmed.startsWith('{')) {
      // Claude Code 2.1.x 对不在自家目录里的自选模型（如模型中心的 deepseek-*）
      // 会往 stderr 打一行 [claude-code:unrecognized_model] {...} 告警。它不是
      // 回复内容，直接混进正文会让每条消息开头多一截 JSON 噪音，这里丢掉。
      if (trimmed.startsWith('[claude-code:unrecognized_model]')) return;
      // codex 的 stdin 提示也是 stderr 噪音（每次执行打一行），不是回复内容
      if (trimmed === 'Reading prompt from stdin...') return;
      // 各家 CLI 的已知无害噪音（如 codex 收尾时的 failed to record rollout items，
      // 见 taskRunner.isBenignCliStderr）：混进正文会被误读成任务失败
      if (isBenignCliStderr(trimmed)) return;
      // 非 JSON 行：原样贴出来（CLI 的告警 / 老版本输出都是这种）
      appendText(trimmed + '\n');
      return;
    }
    let evt;
    try { evt = JSON.parse(trimmed); } catch { return; }
    handleEvent(evt);
  };
  const parseLines = (channel, buf) => {
    lineBuf[channel] += buf.toString('utf8');
    const lines = lineBuf[channel].split('\n');
    lineBuf[channel] = lines.pop() ?? '';
    for (const line of lines) handleLine(line, channel);
    tracker.flush?.();
  };
  if (child.stdout) child.stdout.on('data', (b) => parseLines('stdout', b));
  if (child.stderr) child.stderr.on('data', (b) => parseLines('stderr', b));

  // 中止：杀进程树，然后把已完成的部分当成本轮结果落盘（与 g ai 的"已停止"口径一致）
  let aborted = false;
  const onAbort = () => {
    aborted = true;
    killTree(child);
  };
  if (signal) {
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  }

  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.on('close', finish);
    child.on('error', (err) => {
      logger.warn(`[agent] ${engine} 子进程出错: ${err?.message || err}`);
      finish();
    });
  });
  signal?.removeEventListener?.('abort', onAbort);

  // 进程退出时 stdout 里可能残留最后一段没换行的 NDJSON
  if (lineBuf.stdout.trim()) for (const l of lineBuf.stdout.split('\n')) handleLine(l, 'stdout');
  if (lineBuf.stderr.trim()) for (const l of lineBuf.stderr.split('\n')) handleLine(l, 'stderr');
  tracker.flush?.();

  // 协议层报错（各家方言不同，handler 统一落到 job.agentError）。
  // 与内置 g ai 同口径：只发 error、不落一条空的 assistant —— 否则前端拿到的是
  // 一个空气泡（2026-10-21 用户报的"续接时不输出，直接结束"就是这条路径：
  // codebuddy 用错会话 id 时发 {"type":"error"} 且退出码 0）。
  if (!aborted && job.agentError) {
    send({ type: 'error', error: `${label}: ${job.agentError}` });
    return { aborted, ...(job.usage ? { usage: job.usage } : {}) };
  }

  // 落盘：assistant（带 tool_calls）+ 逐条 tool 结果，形状与 g ai 那条链路一致，
  // 前端 convertSessionToMessages 的合并逻辑不用改就能渲染历史。
  const calls = Array.isArray(job.toolCalls) ? job.toolCalls : [];
  const assistantMsg = { role: 'assistant', content: text };
  // 有思考才写字段：空的不写，保持旧会话记录形状不变（前端按 reasoning_content 还原气泡）
  if (thinking) assistantMsg.reasoning_content = thinking;
  if (calls.length > 0) {
    assistantMsg.tool_calls = calls.map(c => ({
      id: c.id,
      type: 'function',
      function: { name: c.name || 'tool', arguments: c.arguments || '' },
    }));
  }
  session.messages.push(assistantMsg);
  for (const c of calls) {
    session.messages.push({
      role: 'tool',
      tool_call_id: c.id,
      name: c.name || 'tool',
      content: String(c.status === 'error' ? (c.error || c.result || '') : (c.result || '')),
    });
  }

  // 续聊标识：各家字段名不同（claude session_id / opencode sessionID / codex thread_id /
  // codebuddy session_id / pi 的 session header id），但 taskRunner 的 handler 已经统一落到
  // job.claudeSessionId 上，这里只做搬运。
  if (job.claudeSessionId) session.engineSessionId = job.claudeSessionId;

  send({ type: 'done', content: aborted ? `${text}\n\n[已停止]` : text });
  return { aborted, ...(job.usage ? { usage: job.usage } : {}) };
}
