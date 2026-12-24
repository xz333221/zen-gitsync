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

// mcode 执行器（MiniMax Code CLI，2026-12-12 接入）的回归测试。
//
// 钉住的口径（来自官方 @minimax-ai/code-sdk 的公开契约 + install.ps1）：
//   1. 白名单 / 归一化里有 mcode（config.js 与 taskRunner 两份清单一致）
//   2. spawn argv：`exec` + **--input - --input-format json**（prompt 走 stdin 的
//      JSON 信封，位置参数 prompt 与它互斥）+ --cwd + **--permission full**
//      （headless 没有 ask 档）+ --output-format stream-json；
//      续聊时 --session <id>；不传模型（跟随 CLI 自己的配置）
//   3. 事件映射（schemaVersion 1）：第一条事件的 sessionId 落 job.claudeSessionId；
//      agent_message / reasoning 的 contentDelta（增量）与 content（快照）按 item.id
//      累积去重；tool_call 的 status 是实验性 string|number，以 item.completed 判终态；
//      turn.failed 与 exec.completed 的非 succeeded 终态落 job.agentError
//      （进程可能 exit 0），result.output 是终态快照不当正文
//
// 隔离策略同 taskRunner.qoder.test.js。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../../../..');

// ---- 环境隔离:必须在 import taskRunner.js 之前完成 ----
const sandbox = mkdtempSync(path.join(os.tmpdir(), 'zen-taskrunner-mcode-test-'));
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const {
  createMcodeEventHandler,
  buildMcodeArgs,
  buildMcodeEnv,
  normalizeTaskExecutor,
  TASK_EXECUTORS,
} = await import(
  pathToFileURL(path.join(projectRoot, 'src/ui/server/routes/workbench/taskRunner.js')).href
);

/** 事件信封的公共字段（schemaVersion 1 每个事件都带） */
const envelope = (type, extra = {}) => ({
  schemaVersion: 1,
  type,
  sequence: 1,
  timestampMs: 0,
  runId: 'run-1',
  sessionId: 'mcode-sess-1',
  turnId: 'turn-1',
  ...extra,
});

function makeSink() {
  const sink = { output: [], thinking: [] };
  sink.appendOutput = (t) => { if (t) sink.output.push(t); };
  sink.appendThinking = (t) => { if (t) sink.thinking.push(t); };
  return sink;
}

function makeTrackerSpy() {
  const records = [];
  return {
    records,
    record: (r) => records.push(r),
    flush: () => {},
  };
}

test('normalizeTaskExecutor：mcode 在白名单里，非法值回落 claude', () => {
  assert.deepEqual(TASK_EXECUTORS, ['claude', 'opencode', 'codex', 'codebuddy', 'pi', 'codearts', 'qoder', 'mcode', 'dsh']);
  assert.equal(normalizeTaskExecutor('mcode'), 'mcode');
  assert.equal(normalizeTaskExecutor('MCode'), 'mcode');
  assert.equal(normalizeTaskExecutor(' mcode '), 'mcode');
  assert.equal(normalizeTaskExecutor(undefined), 'claude');
  assert.equal(normalizeTaskExecutor('minimax'), 'claude');
});

test('buildMcodeArgs：无头参数 + stdin 信封 + 权限档 + cwd', () => {
  const args = buildMcodeArgs('D:\\repo', '');
  assert.deepEqual(args, [
    'exec',
    '--input', '-',
    '--input-format', 'json',
    '--cwd', 'D:\\repo',
    '--permission', 'full',
    '--output-format', 'stream-json',
  ]);
  // prompt 必须走 stdin（不带位置参数 prompt），否则 Windows 32K 命令行上限会炸长 prompt
  assert.equal(args[args.indexOf('--input') + 1], '-');
  // 无头任务不能问批准：headless 没有 ask 档（官方 SDK 文档）
  assert.equal(args[args.indexOf('--permission') + 1], 'full');
  // 不传模型：跟随 CLI 自己的配置
  assert.ok(!args.includes('--model'));
});

test('buildMcodeArgs：有续聊 id 时带 --session（与 --continue 互斥，只用前者）', () => {
  const args = buildMcodeArgs('D:\\repo', 'sess-abc');
  assert.deepEqual(args.slice(0, 3), ['exec', '--session', 'sess-abc']);
  assert.ok(args.includes('--input'));
  assert.ok(!args.includes('--continue'));
});

test('buildMcodeEnv：只统一 locale，不动凭据与数据目录', () => {
  const prev = process.env.MINIMAX_DATA_DIR;
  process.env.MINIMAX_DATA_DIR = 'D:\\mcode-data';
  try {
    const env = buildMcodeEnv();
    assert.equal(env.LANG, 'zh_CN.UTF-8');
    assert.equal(env.MINIMAX_DATA_DIR, 'D:\\mcode-data');
  } finally {
    if (prev === undefined) delete process.env.MINIMAX_DATA_DIR;
    else process.env.MINIMAX_DATA_DIR = prev;
  }
});

test('mcode 事件：首条事件的 sessionId 落 claudeSessionId，后续不顶替', () => {
  const job = {};
  const handle = createMcodeEventHandler(job, () => {}, () => {}, makeTrackerSpy());
  handle(envelope('exec.started'));
  handle(envelope('session.started', { sessionId: 'sub-sess' }));
  assert.equal(job.claudeSessionId, 'mcode-sess-1');
});

test('mcode 事件：contentDelta 增量 + content 快照按 item.id 去重（正文不翻倍）', () => {
  const job = {};
  const sink = makeSink();
  const handle = createMcodeEventHandler(job, sink.appendOutput, sink.appendThinking, makeTrackerSpy());

  handle(envelope('item.started', { item: { id: 'm1', type: 'agent_message', contentDelta: '你好' } }));
  handle(envelope('item.updated', { item: { id: 'm1', type: 'agent_message', contentDelta: '，世界' } }));
  // item.completed 带完整快照：与已落地的部分前缀去重 → 不该再吐一遍
  handle(envelope('item.completed', { item: { id: 'm1', type: 'agent_message', content: '你好，世界' } }));
  // reasoning 走思考通道
  handle(envelope('item.updated', { item: { id: 'r1', type: 'reasoning', contentDelta: '先想想' } }));
  // 两者同时出现时以 content 为准（官方累加器同口径）
  handle(envelope('item.updated', { item: { id: 'm2', type: 'agent_message', contentDelta: '会被覆盖', content: '快照' } }));

  assert.deepEqual(sink.output, ['你好', '，世界', '快照']);
  assert.deepEqual(sink.thinking, ['先想想']);
});

test('mcode 事件：tool_call 以 item.completed 判终态，status 是数字也不硬解', () => {
  const job = {};
  const sink = makeSink();
  const tracker = makeTrackerSpy();
  const handle = createMcodeEventHandler(job, sink.appendOutput, sink.appendThinking, tracker);

  handle(envelope('item.started', {
    item: { id: 'i1', type: 'tool_call', toolCall: { id: 'tu-1', name: 'Bash', status: 1, input: { command: 'ls' } } },
  }));
  handle(envelope('item.completed', {
    item: { id: 'i1', type: 'tool_call', toolCall: { id: 'tu-1', status: 2, output: 'a.txt\nb.txt' } },
  }));
  handle(envelope('item.completed', {
    item: { id: 'i2', type: 'tool_call', toolCall: { id: 'tu-2', name: 'Edit', status: 'failed', error: 'boom' } },
  }));

  assert.deepEqual(tracker.records[0], { id: 'tu-1', name: 'Bash', input: { command: 'ls' }, status: 'running', output: undefined, error: '' });
  assert.equal(tracker.records[1].status, 'done');
  assert.match(String(tracker.records[1].output), /a\.txt/);
  assert.equal(tracker.records[2].status, 'error');
  assert.match(String(tracker.records[2].error), /boom/);
  assert.deepEqual(sink.output, []);
});

test('mcode 事件：turn.completed / exec.completed 的成功终态不当正文', () => {
  const job = {};
  const sink = makeSink();
  const tracker = makeTrackerSpy();
  const handle = createMcodeEventHandler(job, sink.appendOutput, sink.appendThinking, tracker);

  handle(envelope('turn.started'));
  handle(envelope('turn.completed', { durationMs: 12 }));
  handle(envelope('exec.completed', {
    result: { schemaVersion: 1, type: 'exec.result', status: 'succeeded', output: '最终快照', durationMs: 12 },
  }));
  // 未知事件 / 脏输入不能抛错，也不能污染正文与终态
  handle(null);
  handle('not-an-object');
  handle({ type: 'item.updated' });
  handle({ type: 'item.updated', item: null });
  handle(envelope('future.event', { whatever: true }));

  assert.deepEqual(sink.output, [], 'result.output 是终态快照，不是新的正文分片');
  assert.deepEqual(sink.thinking, []);
  assert.equal(tracker.records.length, 0);
  assert.equal(job.agentError, undefined);
});

test('mcode 事件：turn.failed / exec.completed 非 succeeded 落 agentError（进程可能 exit 0）', () => {
  const job = {};
  const handle = createMcodeEventHandler(job, () => {}, () => {}, makeTrackerSpy());
  handle(envelope('turn.failed', {
    status: 'failed',
    error: { category: 'runtime', code: 'not_logged_in', message: 'Not logged in' },
    durationMs: 3,
  }));
  assert.equal(job.agentError, 'Not logged in');

  const job2 = {};
  const handle2 = createMcodeEventHandler(job2, () => {}, () => {}, makeTrackerSpy());
  handle2(envelope('exec.completed', {
    result: { schemaVersion: 1, type: 'exec.result', status: 'timeout', durationMs: 30000 },
  }));
  assert.match(job2.agentError, /timeout/);

  const job3 = {};
  const handle3 = createMcodeEventHandler(job3, () => {}, () => {}, makeTrackerSpy());
  handle3(envelope('exec.completed', {
    result: { schemaVersion: 1, type: 'exec.result', status: 'succeeded', output: 'ok', durationMs: 1 },
  }));
  assert.equal(job3.agentError, undefined);
});
