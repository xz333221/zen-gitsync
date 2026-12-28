// 外部引擎一轮对话的适配器单测。
//
// 这里**故意不 mock 事件处理器** —— 用的是 taskRunner 里真的那几个
// （createClaudeEventHandler / createOpencodeEventHandler / createCodexEventHandler /
//   createCodebuddyEventHandler / createPiEventHandler），
// 只把 spawn 换成假的子进程喂固定的 NDJSON。这样测的是"各家协议 → SSE 事件"这条真链路：
// mock 掉处理器就只能测到我自己写的胶水，而那恰恰是最不容易错的部分。
//
// 每个引擎的样例 NDJSON 都取自实测（见 taskRunner 各 handler 的头部注释与
// taskRunner.*.test.js 的 fixture 口径）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';

import { runExternalTurn } from './runExternalTurn.js';
import { FOLLOW_OWN_MODEL } from './executorGateway.js';

/** 假子进程：按顺序把 lines 推给 stdout，然后 close。 */
function fakeChild(lines, { exitCode = 0 } = {}) {
  const child = new EventEmitter();
  child.pid = 4242;
  child.exitCode = null;
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = () => { child.exitCode = 0; child.emit('close', 0); };
  setImmediate(() => {
    for (const l of lines) child.stdout.push(`${l}\n`);
    child.stdout.push(null);
    child.exitCode = exitCode;
    child.emit('close', exitCode);
  });
  return child;
}

/** 收事件的小工具 */
function collector() {
  const events = [];
  return {
    events,
    send: (evt) => events.push(evt),
    of: (type) => events.filter(e => e.type === type),
    types: () => events.map(e => e.type),
  };
}

const baseSession = () => ({ messages: [], engineSessionId: '' });

test('claude:stream-json → content / thinking / tool_call_start / tool_result / done', async () => {
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-1' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'thinking', thinking: '先看看' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'ls' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't1', content: 'a.txt\nb.txt' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '结束' }] } }),
  ];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'claude', userMessage: '列个目录', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.equal(c.of('content').map(e => e.delta).join(''), '你好结束');
  assert.equal(c.of('thinking').map(e => e.delta).join(''), '先看看');
  const starts = c.of('tool_call_start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].toolCallId, 't1');
  assert.equal(starts[0].name, 'Bash');
  assert.match(starts[0].argsPreview, /ls/);
  const results = c.of('tool_result');
  assert.equal(results.length, 1);
  assert.match(String(results[0].result), /a\.txt/);
  assert.equal(c.of('done').length, 1);
  assert.equal(c.of('error').length, 0);
  assert.equal(c.of('done')[0].content, '你好结束');

  // 续聊标识搬运：claude 的 session_id → session.engineSessionId
  assert.equal(session.engineSessionId, 'claude-sess-1');
  // 思考过程落盘：历史记录带 reasoning_content，刷新后能还原思考块
  const assistant = session.messages.find(m => m.role === 'assistant');
  assert.equal(assistant.reasoning_content, '先看看');
});

test('落盘：假 handler 的思考 + 正文 + 工具调用，reasoning_content 正确', async () => {
  const session = baseSession();
  const c = collector();
  const handlers = {
    fake: (_job, appendText, appendThinking, tracker) => {
      appendThinking('先想');
      appendThinking('再想');
      appendText('好了');
      tracker.record({ id: 't1', name: 'Read', input: { path: 'a' }, status: 'completed', output: 'ok' });
      tracker.flush();
    },
  };
  await runExternalTurn({
    session, engine: 'fake', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { fake: async () => ({ pid: 1, child: fakeChild([]) }) },
    handlers,
  });

  const assistant = session.messages.find(m => m.role === 'assistant');
  assert.equal(assistant.content, '好了');
  assert.equal(assistant.reasoning_content, '先想再想');
  assert.equal(assistant.tool_calls[0].id, 't1');
  assert.equal(c.of('thinking').map(e => e.delta).join(''), '先想再想');
});

test('落盘：没有思考内容时不写 reasoning_content 字段（保持老记录兼容）', async () => {
  const session = baseSession();
  const c = collector();
  const handlers = {
    fake: (_job, appendText) => { appendText('只回答'); },
  };
  await runExternalTurn({
    session, engine: 'fake', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { fake: async () => ({ pid: 1, child: fakeChild([]) }) },
    handlers,
  });

  const assistant = session.messages.find(m => m.role === 'assistant');
  assert.equal(assistant.content, '只回答');
  assert.equal('reasoning_content' in assistant, false);
});

test('claude:result 事件的 usage 映射成 job.usage 并随返回值返回', async () => {
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'claude-sess-u' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '好了' }] } }),
    JSON.stringify({
      type: 'result', subtype: 'success',
      usage: {
        input_tokens: 100,
        output_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 5,
      },
    }),
  ];
  const session = baseSession();
  const c = collector();
  const result = await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.deepEqual(result.usage, {
    inputTokens: 135, outputTokens: 20, totalTokens: 155, cachedTokens: 30,
  });
  assert.equal(c.of('done').length, 1);
});

test('claude:没有 result usage 时返回对象不带 usage 字段', async () => {
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '你好' }] } }),
  ];
  const session = baseSession();
  const c = collector();
  const result = await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.equal('usage' in result, false);
});

test('opencode:--format json → 同一组事件（含 completed 态工具）', async () => {
  const lines = [
    JSON.stringify({ type: 'step_start', sessionID: 'oc-1', part: { type: 'step-start' } }),
    JSON.stringify({ type: 'text', sessionID: 'oc-1', part: { id: 'p1', type: 'text', text: '看看' } }),
    JSON.stringify({ type: 'reasoning', sessionID: 'oc-1', part: { id: 'p2', type: 'reasoning', text: '思考中' } }),
    JSON.stringify({ type: 'tool_use', sessionID: 'oc-1', part: { id: 'p3', callID: 'c1', type: 'tool', tool: 'bash', state: { status: 'completed', input: { cmd: 'ls' }, output: 'ok' } } }),
    JSON.stringify({ type: 'step_finish', sessionID: 'oc-1', part: { type: 'step-finish' } }),
  ];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'opencode', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { opencode: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.equal(c.of('content').map(e => e.delta).join(''), '看看');
  assert.equal(c.of('thinking').map(e => e.delta).join(''), '思考中');
  assert.equal(c.of('tool_call_start')[0].name, 'bash');
  assert.match(String(c.of('tool_result')[0].result), /ok/);
  assert.equal(c.of('done').length, 1);
  assert.equal(session.engineSessionId, 'oc-1');
});

test('codex:exec --json → 同一组事件（item.* 分派）', async () => {
  const lines = [
    JSON.stringify({ type: 'thread.started', thread_id: 'th-1' }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '好了' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i2', type: 'reasoning', text: '想想' } }),
    JSON.stringify({ type: 'item.completed', item: { id: 'i3', type: 'command_execution', command: 'ls', status: 'completed', aggregated_output: 'files', exit_code: 0 } }),
    JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } }),
  ];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'codex', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { codex: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.equal(c.of('content').map(e => e.delta).join(''), '好了');
  assert.equal(c.of('thinking').map(e => e.delta).join(''), '想想');
  assert.equal(c.of('tool_call_start')[0].name, 'command_execution');
  assert.match(String(c.of('tool_result')[0].result), /files/);
  assert.equal(c.of('done').length, 1);
  assert.equal(session.engineSessionId, 'th-1');
});

test('codebuddy:stream-json → 同一组事件（协议与 claude 对齐，特有事件被忽略）', async () => {
  // 样例取自 2026-10-12 实测（CLI 2.164.0）：init 带 session_id / apiKeySource，
  // 工具调用是"tool_use(running) → user(tool_result)"两条，另有 system/status、
  // ai-title 两个 cbc 特有事件必须被无视。
  const lines = [
    JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cbc-sess-1', apiKeySource: 'www.workbuddy.cn', model: 'fast-model', permissionMode: 'bypassPermissions' }),
    JSON.stringify({ type: 'system', subtype: 'status', status: 'compacting', session_id: 'cbc-sess-1' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '读一下' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 'tu-1', name: 'Read', input: { file_path: 'a.txt' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'tu-1', content: [{ type: 'text', text: 'hello' }] }] } }),
    JSON.stringify({ type: 'ai-title', title: '读文件' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '完了' }] } }),
    JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: 'cbc-sess-1' }),
  ];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'codebuddy', userMessage: '读 a.txt', cwd: 'D:/ws',
    send: c.send,
    launchers: { codebuddy: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.equal(c.of('content').map(e => e.delta).join(''), '读一下完了');
  const starts = c.of('tool_call_start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].toolCallId, 'tu-1');
  assert.equal(starts[0].name, 'Read');
  assert.match(String(c.of('tool_result')[0].result), /hello/);
  assert.equal(c.of('error').length, 0);
  assert.equal(c.of('done').length, 1);
  // 续聊标识搬运：cbc 的 session_id → session.engineSessionId（--resume 用）
  assert.equal(session.engineSessionId, 'cbc-sess-1');
});

test('pi:--mode json → 同一组事件（自有 JSONL 协议，大事件被忽略）', async () => {
  // 样例取自 2026-10-13 实测（CLI v1.2.0 + mock provider 真跑一轮）：
  // 首条 session header 带会话 id；正文走 message_update 的 text_delta；
  // 工具是 tool_execution_start/end 平铺两条；message_start 里那条 system
  // prompt 有几万字节，必须被 handler 无视（否则淹没有用输出）。
  const lines = [
    JSON.stringify({ type: 'session', version: 3, id: 'pi-sess-1', timestamp: '2026-10-13T04:06:14.099Z', cwd: 'D:/ws' }),
    JSON.stringify({ type: 'agent_start' }),
    JSON.stringify({ type: 'turn_start' }),
    JSON.stringify({ type: 'message_start', message: { role: 'system', content: '', sections: { preamble: 'You are an expert coding assistant…' } } }),
    JSON.stringify({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: 'run echo' }] } }),
    JSON.stringify({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '让我跑个命令。' } }),
    JSON.stringify({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'toolcall_start', contentIndex: 1, id: 'call_1', toolName: 'bash' } }),
    JSON.stringify({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'toolcall_delta', contentIndex: 1, delta: '{"command":"echo mock-output"}' } }),
    JSON.stringify({ type: 'tool_execution_start', toolCallId: 'call_1', toolName: 'bash', args: { command: 'echo mock-output' } }),
    JSON.stringify({ type: 'tool_execution_end', toolCallId: 'call_1', toolName: 'bash', result: { content: [{ type: 'text', text: 'mock-output\n' }], details: {} }, isError: false, durationMs: 54 }),
    JSON.stringify({ type: 'message_update', usage: {}, assistantMessageEvent: { type: 'text_delta', contentIndex: 0, delta: '跑完了' } }),
    JSON.stringify({ type: 'turn_end', message: { role: 'assistant' }, toolResults: [] }),
    JSON.stringify({ type: 'agent_end', messages: [], willRetry: false }),
    JSON.stringify({ type: 'agent_settled', aborted: false }),
  ];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'pi', userMessage: 'run echo', cwd: 'D:/ws',
    send: c.send,
    launchers: { pi: async () => ({ pid: 4242, child: fakeChild(lines) }) },
  });

  assert.equal(c.of('content').map(e => e.delta).join(''), '让我跑个命令。跑完了');
  const starts = c.of('tool_call_start');
  assert.equal(starts.length, 1);
  assert.equal(starts[0].toolCallId, 'call_1');
  assert.equal(starts[0].name, 'bash');
  assert.match(String(c.of('tool_result')[0].result), /mock-output/);
  assert.equal(c.of('error').length, 0);
  assert.equal(c.of('done').length, 1);
  // 续聊标识搬运：pi 的 session header id → session.engineSessionId（--session 用）
  assert.equal(session.engineSessionId, 'pi-sess-1');
});

test('非 JSON 行（CLI 的告警）原样贴出来，不当成事件丢掉', async () => {
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async () => ({ pid: 4242, child: fakeChild(['Warning: something odd', '{"type":"result","subtype":"success"}']) }) },
  });
  assert.match(c.of('content').map(e => e.delta).join(''), /Warning: something odd/);
  assert.equal(c.of('error').length, 0, '告警不该被判成失败');
});

test('codex 收尾的 "failed to record rollout items" 是无害噪音，不混进回复正文', async () => {
  const session = baseSession();
  const c = collector();
  const child = new EventEmitter();
  child.pid = 1; child.exitCode = null;
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = () => {};
  setImmediate(() => {
    child.stdout.push(`${JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: '改完了' } })}\n`);
    // 2026-12-27 实测：codex 在 Windows 上每轮收尾必打这一行（openai/codex#19475）
    child.stderr.push('2026-12-27T09:34:53.698757Z ERROR codex_core::session: failed to record rollout items: thread 01a2b69e-5156-7f62-8770-2bc2ecbfd189 not found\n');
    child.stderr.push('some other warning\n');
    child.stdout.push(null);
    child.stderr.push(null);
    child.exitCode = 0;
    child.emit('close', 0);
  });
  await runExternalTurn({
    session, engine: 'codex', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { codex: async () => ({ pid: 1, child }) },
  });
  const text = c.of('content').map(e => e.delta).join('');
  assert.ok(!text.includes('failed to record rollout items'), '已知无害噪音不该出现在正文里');
  assert.match(text, /改完了/);
  assert.match(text, /some other warning/, '别的 stderr 噪音照常贴出来');
});

test('跨数据块被切断的 NDJSON 行要能拼回来', async () => {
  const session = baseSession();
  const c = collector();
  const child = new EventEmitter();
  child.pid = 1; child.exitCode = null;
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = () => {};
  setImmediate(() => {
    // 一条 JSON 被从中间切开推送
    child.stdout.push('{"type":"assistant","message":{"content":[{"type":"te');
    child.stdout.push('xt","text":"拼回来了"}]}}\n');
    child.stdout.push(null);
    child.emit('close', 0);
  });
  await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async () => ({ pid: 1, child }) },
  });
  assert.equal(c.of('content').map(e => e.delta).join(''), '拼回来了');
});

test('工作区状态块拼在用户消息前面（不写进用户的仓库文件）', async () => {
  const session = baseSession();
  const c = collector();
  let seenPrompt = '';
  await runExternalTurn({
    session, engine: 'claude', userMessage: '我的仓库有哪些', cwd: 'D:/ws',
    promptPrefix: '【工作区状态】快照目录: C:/u/.zen-gitsync/ai-context',
    send: c.send,
    launchers: { claude: async (_cwd, prompt) => { seenPrompt = prompt; return { pid: 1, child: fakeChild([]) }; } },
  });
  assert.match(seenPrompt, /【工作区状态】/);
  assert.match(seenPrompt, /我的仓库有哪些/);
  assert.ok(seenPrompt.indexOf('【工作区状态】') < seenPrompt.indexOf('我的仓库有哪些'), '状态块必须在用户消息之前');
});

test('附件只传绝对路径，内容不进 prompt', async () => {
  const session = baseSession();
  const c = collector();
  let seenPrompt = '';
  await runExternalTurn({
    session, engine: 'claude', userMessage: '看看附件', cwd: 'D:/ws',
    filePaths: ['C:/u/.zen-gitsync/agent-attachments/2026-09-28/a.pdf'],
    send: c.send,
    launchers: { claude: async (_cwd, prompt) => { seenPrompt = prompt; return { pid: 1, child: fakeChild([]) }; } },
  });
  assert.match(seenPrompt, /a\.pdf/);
  assert.match(seenPrompt, /绝对路径/);
});

test('续聊：把上次的 engineSessionId 交给 launcher（--resume / --session）', async () => {
  const session = { messages: [], engineSessionId: 'prev-id' };
  const c = collector();
  let resumeArg = null;
  await runExternalTurn({
    session, engine: 'claude', userMessage: '继续', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async (_cwd, _prompt, resumeId) => { resumeArg = resumeId; return { pid: 1, child: fakeChild([]) }; } },
  });
  assert.equal(resumeArg, 'prev-id');
});

test('launcher 抛错（CLI 没装）→ 发 error，不让整轮静默失败', async () => {
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'codex', userMessage: 'hi', cwd: 'D:/ws',
    send: c.send,
    launchers: { codex: async () => { throw new Error('spawn codex ENOENT'); } },
  });
  assert.equal(c.of('error').length, 1);
  assert.match(c.of('error')[0].error, /Codex 启动失败/);
  assert.match(c.of('error')[0].error, /ENOENT/);
  assert.equal(c.of('done').length, 0, '启动失败不该再发 done');
});

test('协议层报错（codebuddy 找不到会话）→ 发 error，不落空 assistant、不发 done', async () => {
  // 实测：用子会话 id 去 --resume，CLI 只吐这一条 NDJSON，退出码 0
  const lines = [
    JSON.stringify({ type: 'error', error: 'No conversation found with session ID: sub-sess' }),
  ];
  const session = baseSession();
  session.engineSessionId = 'sub-sess';
  const c = collector();
  await runExternalTurn({
    session, engine: 'codebuddy', userMessage: '接着聊', cwd: 'D:/ws',
    send: c.send,
    launchers: { codebuddy: async () => ({ pid: 1, child: fakeChild(lines) }) },
  });

  assert.equal(c.of('error').length, 1);
  assert.match(c.of('error')[0].error, /No conversation found/);
  assert.equal(c.of('done').length, 0, '失败轮不该发 done（否则界面显示成"已完成"）');
  assert.equal(session.messages.filter(m => m.role === 'assistant').length, 0, '不该落一条空的 assistant');
});

test('未知引擎 → 明确报错（不静默当内置处理）', async () => {
  const c = collector();
  await runExternalTurn({ session: baseSession(), engine: 'gemini', userMessage: 'hi', cwd: 'D:/ws', send: c.send });
  assert.equal(c.of('error').length, 1);
  assert.match(c.of('error')[0].error, /未知的外部引擎/);
});

test('落盘：user + assistant(带 tool_calls) + tool 结果，形状与 g ai 一致', async () => {
  const lines = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '看完了' }] } }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't9', name: 'Read', input: { path: 'a.md' } }] } }),
    JSON.stringify({ type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 't9', content: '内容' }] } }),
  ];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'claude', userMessage: '看看', cwd: 'D:/ws',
    send: c.send,
    launchers: { claude: async () => ({ pid: 1, child: fakeChild(lines) }) },
  });

  assert.equal(session.messages[0].role, 'user');
  const assistant = session.messages.find(m => m.role === 'assistant');
  assert.equal(assistant.content, '看完了');
  assert.equal(assistant.tool_calls[0].id, 't9');
  assert.equal(assistant.tool_calls[0].type, 'function');
  assert.equal(assistant.tool_calls[0].function.name, 'Read');
  const tool = session.messages.find(m => m.role === 'tool');
  assert.equal(tool.tool_call_id, 't9');
  assert.equal(tool.content, '内容');
});

test('中止：用户点停止 → 杀掉子进程树并标 [已停止]', async () => {
  const session = baseSession();
  const c = collector();
  const ac = new AbortController();
  let killed = false;
  const child = new EventEmitter();
  child.pid = 999; child.exitCode = null;
  child.stdout = new Readable({ read() {} });
  child.stderr = new Readable({ read() {} });
  child.kill = () => { child.exitCode = 143; child.emit('close', 143); };
  setImmediate(() => {
    child.stdout.push(JSON.stringify({ type: 'assistant', message: { content: [
      { type: 'thinking', thinking: '想到一半' },
      { type: 'text', text: '写了一半' },
    ] } }) + '\n');
    ac.abort();
  });

  await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    signal: ac.signal,
    send: c.send,
    launchers: { claude: async () => ({ pid: 999, child }) },
    // 注入杀掉实现：真实现走 taskkill，假子进程上观察不到，只能注入
    killTree: () => { killed = true; child.kill(); },
  });

  assert.equal(killed, true, '中止必须杀掉子进程（否则界面停了、机器上还在跑）');
  assert.match(c.of('done')[0].content, /已停止/);
  // 中止时已累计的思考与正文同样落盘
  const assistant = session.messages.find(m => m.role === 'assistant');
  assert.equal(assistant.content, '写了一半');
  assert.equal(assistant.reasoning_content, '想到一半');
});

// ── 模型中心网关 env 传递 ────────────────────────────────────────────────
// 有网关配置 → launcher 收到第 4 个参数 { env }；没有 → 保持老三参数调用。
test('模型中心网关：传 rawConfig + model 时把 env 传给 claude launcher', async () => {
  const calls = [];
  const rawConfig = {
    modelHub: { enabled: false, url: 'https://hub.example', apiKey: 'ak_secret' },
    models: [
      { name: 'Alpha', model: 'alpha-model' },
      { name: 'Beta', model: 'beta-model', isDefault: true },
    ],
  };
  const lines = [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '可以' }] } })];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    model: 'alpha-model',
    rawConfig,
    send: c.send,
    launchers: {
      claude: async (...args) => {
        calls.push(args);
        return { pid: 1, child: fakeChild(lines) };
      },
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 4, '有网关 env 时传第 4 个参数');
  assert.equal(calls[0][3].env.ANTHROPIC_BASE_URL, 'https://hub.example');
  assert.equal(calls[0][3].env.ANTHROPIC_AUTH_TOKEN, 'ak_secret');
  assert.equal(calls[0][3].env.ANTHROPIC_MODEL, 'alpha-model');
  assert.equal(c.of('content').map(e => e.delta).join(''), '可以');
});

test('模型中心网关：model 是「跟随 CLI 自带模型」哨兵 → 不注入任何 env（哪怕网关可用）', async () => {
  const calls = [];
  const rawConfig = {
    modelHub: { enabled: false, url: 'https://hub.example', apiKey: 'ak_secret' },
    models: [
      { name: 'Alpha', model: 'alpha-model' },
      { name: 'Beta', model: 'beta-model', isDefault: true },
    ],
  };
  const lines = [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: '走自己的' }] } })];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    model: FOLLOW_OWN_MODEL,
    rawConfig,
    send: c.send,
    launchers: {
      claude: async (...args) => {
        calls.push(args);
        return { pid: 1, child: fakeChild(lines) };
      },
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 3, '选跟随自带时不能注入网关参数（CLI 走自己的登录态 / 配置）');
  assert.equal(c.of('content').map(e => e.delta).join(''), '走自己的');
});

test('模型中心网关：未配置网关时不传 env（保持老的三参数 launcher 调用）', async () => {
  const calls = [];
  const rawConfig = {
    modelHub: { enabled: true, url: 'https://hub.example', apiKey: '' },
    models: [{ name: 'Alpha', model: 'alpha-model', isDefault: true }],
  };
  const lines = [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'ok' }] } })];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'claude', userMessage: 'hi', cwd: 'D:/ws',
    model: 'alpha-model',
    rawConfig,
    send: c.send,
    launchers: {
      claude: async (...args) => {
        calls.push(args);
        return { pid: 1, child: fakeChild(lines) };
      },
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 3, '没有网关 env 时不能多传参数');
  assert.equal(c.of('content').map(e => e.delta).join(''), 'ok');
});

test('模型中心网关：dsh 引擎把 DEEPSEEK_* env 和解析出的模型名交给 launcher', async () => {
  const calls = [];
  const rawConfig = {
    modelHub: { enabled: false, url: 'https://hub.example', apiKey: 'ak_secret' },
    models: [
      { name: 'Alpha', model: 'alpha-model' },
      { name: 'Beta', model: 'beta-model', isDefault: true },
    ],
  };
  const lines = [JSON.stringify({ type: 'text', text: 'ok' })];
  const session = baseSession();
  const c = collector();
  await runExternalTurn({
    session, engine: 'dsh', userMessage: 'hi', cwd: 'D:/ws',
    model: 'alpha-model',
    rawConfig,
    send: c.send,
    launchers: {
      dsh: async (...args) => {
        calls.push(args);
        return { pid: 1, child: fakeChild(lines) };
      },
    },
  });

  assert.equal(calls.length, 1);
  assert.equal(calls[0].length, 4);
  assert.equal(calls[0][3].env.DEEPSEEK_BASE_URL, 'https://hub.example');
  assert.equal(calls[0][3].env.DEEPSEEK_API_KEY, 'ak_secret');
  assert.equal(calls[0][3].model, 'alpha-model');
  assert.equal(c.of('content').map(e => e.delta).join(''), 'ok');
  assert.equal(c.of('done').length, 1);
});
