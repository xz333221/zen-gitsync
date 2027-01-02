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
// 派发监听器单测：注册 / 终态唤醒 / 忙重试 / 消费语义。
// 全部依赖注入替身，绝不真发 LLM 请求、不碰真实会话目录。

import { test } from 'node:test';
import assert from 'node:assert/strict';

const { createDispatchWatch, buildWakeMessage, formatDurationMs, WAKE_TURN_MAX_MS } = await import('./dispatchWatch.js');

const silent = { warn() {}, error() {}, info() {}, log() {} };

/** 现成的依赖组：闸真的会占、会话存内存 Map，runTurn 收集调用 */
function makeDeps(overrides = {}) {
  const sessions = new Map();
  const gate = new Set();
  const turnCalls = [];
  const deps = {
    readSession: async (id) => sessions.get(id) || null,
    // 存快照而不是对象引用：检查点落盘的断言要区分"中途写下去的版本"和"最终版"，
    // 引用的话中途读到的永远是最新内容，等于没测。
    writeSession: async (id, session) => {
      sessions.set(id, { ...session, messages: session.messages.map(m => ({ ...m })) });
    },
    acquireTurn: (id) => (gate.has(id) ? null : { token: id }),
    releaseTurn: (id) => { gate.delete(id); },
    runTurn: async ({ session, userMessage }) => {
      turnCalls.push({ sessionId: session.sessionId, userMessage });
      session.messages.push({ role: 'user', content: userMessage });
      session.messages.push({ role: 'assistant', content: '收到，任务已完成。' });
    },
    resolveTurnModel: async () => ({ model: 'test-model', name: '测试模型' }),
    logger: silent,
    retryDelayMs: 0,
    maxRetries: 3,
    ...overrides,
  };
  return { deps, sessions, gate, turnCalls };
}

function makeSession(id) {
  return {
    version: 1,
    sessionId: id,
    title: '测试会话',
    cwd: 'D:/proj',
    model: '',
    messages: [{ role: 'user', content: '帮我派个活' }],
  };
}

const DONE_JOB = {
  id: 'job-1',
  taskId: 'task-1',
  status: 'done',
  startedAt: '2026-11-26T01:00:00.000Z',
  endedAt: '2026-11-26T01:03:30.000Z',
  output: '改完了三个文件\n全部测试通过',
};

test('终态到达：往来源会话注入通知并跑完整一轮，会话落盘', async () => {
  const { deps, sessions, turnCalls } = makeDeps();
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);

  assert.equal(watch.register({ taskId: 'task-1', sessionId: 'sess-1', taskTitle: '拉代码' }), true);
  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(result.handled, true);
  assert.equal(result.woken, true);
  assert.equal(turnCalls.length, 1);
  assert.equal(turnCalls[0].sessionId, 'sess-1');
  assert.ok(turnCalls[0].userMessage.includes('「拉代码」'), '通知里要有任务标题');
  assert.ok(turnCalls[0].userMessage.includes('taskId=task-1'));
  assert.ok(turnCalls[0].userMessage.includes('执行成功'));
  assert.ok(turnCalls[0].userMessage.includes('全部测试通过'), '通知里要有输出结尾');
  // 落盘：原有 user + 通知 user + assistant 回复都进了会话
  const saved = sessions.get('sess-1');
  assert.equal(saved.messages.length, 3);
  assert.equal(saved.messages[1].content, turnCalls[0].userMessage);
  assert.equal(saved.messages[2].role, 'assistant');
});

test('不认识的 taskId：不处理', async () => {
  const { deps, turnCalls } = makeDeps();
  const watch = createDispatchWatch(deps);
  const result = await watch.handleJobUpdate({ ...DONE_JOB, taskId: 'task-其他' });
  assert.deepEqual(result, { handled: false });
  assert.equal(turnCalls.length, 0);
});

test('一条任务只唤醒一次：终态消费后再次终态不再跑（用户手动重跑不刷屏）', async () => {
  const { deps, sessions, turnCalls } = makeDeps();
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  await watch.handleJobUpdate(DONE_JOB);
  const again = await watch.handleJobUpdate(DONE_JOB);
  assert.deepEqual(again, { handled: false });
  assert.equal(turnCalls.length, 1);
});

test('会话被占：按间隔重试，闸松开后唤醒', async () => {
  const { deps, sessions, gate, turnCalls } = makeDeps();
  sessions.set('sess-1', makeSession('sess-1'));
  gate.add('sess-1');
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  const pending = watch.handleJobUpdate(DONE_JOB);
  // 第一轮重试间隙让出闸
  setTimeout(() => gate.delete('sess-1'), 5);
  const result = await pending;
  assert.equal(result.woken, true);
  assert.equal(turnCalls.length, 1);
});

test('会话持续被占：重试耗尽后放弃并记 busy', async () => {
  const { deps, gate, turnCalls } = makeDeps({ maxRetries: 2, retryDelayMs: 0 });
  gate.add('sess-1');
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  const result = await watch.handleJobUpdate(DONE_JOB);
  assert.equal(result.woken, false);
  assert.equal(result.reason, 'busy');
  assert.equal(turnCalls.length, 0);
});

test('来源会话已被删：不外抛，记 error', async () => {
  const { deps, turnCalls } = makeDeps();
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-没了' });
  const result = await watch.handleJobUpdate(DONE_JOB);
  assert.equal(result.woken, false);
  assert.equal(result.reason, 'error');
  assert.equal(turnCalls.length, 0);
});

test('注册补查：终态抢在 register 前面的任务（spawn 秒败）也照样唤醒', async () => {
  const { deps, sessions, turnCalls } = makeDeps({
    findLatestTerminalJob: (taskId) => (taskId === 'task-1' ? DONE_JOB : null),
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(turnCalls.length, 1, '注册时发现已有终态 → 立即唤醒');
});

test('buildWakeMessage：cancelled 带取消提示、error 带错误信息、输出按尾部截取', () => {
  const cancelled = buildWakeMessage(
    { taskId: 't', taskTitle: '标题', projectPath: '' },
    { status: 'cancelled' },
  );
  assert.ok(cancelled.includes('已被用户取消'));
  assert.ok(cancelled.includes('不要自动重跑'));

  const failed = buildWakeMessage(
    { taskId: 't', taskTitle: '标题' },
    { status: 'error', error: 'x'.repeat(600) },
  );
  assert.ok(failed.includes('执行出错'));
  assert.ok(failed.includes('x'.repeat(500)), '错误信息保留前 500 字');
  assert.ok(!failed.includes('x'.repeat(501)), '错误信息被截断');

  const withOutput = buildWakeMessage(
    { taskId: 't', taskTitle: '标题' },
    { status: 'done', output: 'a'.repeat(2000) + '结尾标记' },
    { outputTailChars: 100 },
  );
  assert.ok(withOutput.includes('结尾标记'));
  assert.ok(!withOutput.includes('a'.repeat(150)), '只给尾部');
});

test('formatDurationMs：秒 / 分秒 / 整分（浮点毫秒先取整秒再拆，不出小数尾巴）', () => {
  assert.equal(formatDurationMs(45_000), '45秒');
  assert.equal(formatDurationMs(210_000), '3分30秒');
  assert.equal(formatDurationMs(180_000), '3分');
  assert.equal(formatDurationMs(637_209), '10分37秒');
  assert.equal(formatDurationMs(637_208.9999), '10分37秒');
});

test('唤醒轮有硬上限（无人值守必须兜底）', () => {
  assert.equal(WAKE_TURN_MAX_MS, 15 * 60_000);
});

// ── 2026-11-26 用户消息抢占 + 检查点落盘 ─────────────────────
// 用户的原始反馈：任务完成后，通知消息再发消息就撞"该会话正在生成中"，
// 而且通知的回复是"突然出现"的。前者靠 abort 通道 + 对话路由抢占修复，
// 后者靠轮内检查点落盘修复 —— 这里把三件事都钉住。

test('唤醒轮占用闸时带 stage 标记与 abort 通道（抢占的依据）', async () => {
  const { WAKE_TURN_STAGE } = await import('./dispatchWatch.js');
  let acquiredOpts = null;
  const { deps } = makeDeps({
    acquireTurn: (id, opts) => { acquiredOpts = opts || null; return { token: 't' }; },
  });
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  await watch.handleJobUpdate(DONE_JOB);
  assert.ok(acquiredOpts, '唤醒轮应当带 options 占闸');
  assert.equal(acquiredOpts.stage, WAKE_TURN_STAGE);
  assert.equal(typeof acquiredOpts.abort, 'function', '必须挂 abort 通道，否则 /api/agent/abort 与抢占都掐不动它');
  assert.equal(typeof acquiredOpts.onAbandon, 'function', '必须挂 onAbandon（宽限兜底强制放闸的停写标志）');
});

test('唤醒轮 abort 通道真的能掐到 runTurn 的 signal', async () => {
  let acquiredOpts = null;
  let sawAborted = null;
  const { deps, sessions } = makeDeps({
    acquireTurn: (id, opts) => { acquiredOpts = opts || null; return { token: 't' }; },
    runTurn: async ({ signal }) => {
      acquiredOpts.abort();
      sawAborted = signal.aborted;
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  await watch.handleJobUpdate(DONE_JOB);
  assert.equal(sawAborted, true, '外部调 abort 后，runTurn 收到的 signal 必须是 aborted');
});

test('唤醒轮检查点落盘：跑的过程中通知消息就可见（不用等整轮结束）', async () => {
  const { deps, sessions } = makeDeps({
    checkpointMs: 5,
    runTurn: async ({ session, userMessage }) => {
      session.messages.push({ role: 'user', content: userMessage });
      // 轮还挂着：模拟模型在跑工具 / 写汇报
      await new Promise(resolve => setTimeout(resolve, 40));
      session.messages.push({ role: 'assistant', content: '汇报完毕' });
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  const pending = watch.handleJobUpdate(DONE_JOB);
  await new Promise(resolve => setTimeout(resolve, 25));
  const mid = sessions.get('sess-1');
  assert.equal(mid.messages.length, 2, '检查点窗口内通知消息就应已落盘（前端靠它渐进看到汇报）');
  await pending;
  const final = sessions.get('sess-1');
  assert.equal(final.messages.length, 3, '整轮结束后最终版照常落盘');
});

test('被抢占（闸被强制收走）后：检查点与最终落盘都停，不覆盖用户轮次的消息', async () => {
  let acquiredOpts = null;
  let writeCount = 0;
  const { deps, sessions } = makeDeps({
    checkpointMs: 5,
    acquireTurn: (id, opts) => { acquiredOpts = opts || null; return { token: 't' }; },
    writeSession: async () => { writeCount += 1; },
    runTurn: async ({ session, userMessage }) => {
      session.messages.push({ role: 'user', content: userMessage });
      // 模拟用户消息抢占：宽限兜底强制放闸（onAbandon）→ 唤醒轮的写必须全停
      acquiredOpts.onAbandon();
      await new Promise(resolve => setTimeout(resolve, 20));
      session.messages.push({ role: 'assistant', content: '迟到的汇报' });
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });
  const result = await watch.handleJobUpdate(DONE_JOB);
  assert.equal(result.woken, true);
  assert.equal(writeCount, 0, '被抢占后任何落盘都必须停（再写就是覆盖用户轮次的会话快照）');
});

// ── 唤醒轮自己跑挂了要补跑（2026-12-11）─────────────────────────────
//
// 现场：14 条唤醒通知里有 3 条的会话尾部停在一条 tool 结果上，既没有正文也没有
// 报错（其中一条用户后来追问「我看你派出的任务已经完成了，你没有收到通知吗？」）。
// 两个原因叠在一起：agentChat 的失败出口只 send 不落库（唤醒轮的 send 是空壳），
// 而这边「注册即消费」—— 一次失败就永久沉默。
//
// 补跑必须**不重复注入通知**：会话里认 `taskId=` 已存在就走 resume 续跑。

test('唤醒轮没跑完（请求失败）会补跑一次：resume 续跑，且不重复注入通知', async () => {
  const calls = [];
  const { deps, sessions } = makeDeps({
    runTurn: async ({ session, userMessage, resume }) => {
      calls.push({ userMessage, resume });
      if (calls.length === 1) {
        // 首次：通知已入栈，模型动手后请求失败 —— 这正是现场的悬空形状
        session.messages.push({ role: 'user', content: userMessage });
        session.messages.push({ role: 'assistant', content: '', tool_calls: [{ id: 'c1', function: { name: 'run_command', arguments: '{}' } }] });
        session.messages.push({ role: 'tool', tool_call_id: 'c1', name: 'run_command', content: 'ok' });
        return { aborted: false, failed: 'request', error: '网关 502' };
      }
      session.messages.push({ role: 'assistant', content: '补跑成功：任务已完成。' });
      return { aborted: false };
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1', taskTitle: '拉代码' });

  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(calls.length, 2, '失败后要补跑一次');
  assert.equal(calls[0].resume, false);
  assert.equal(calls[1].resume, true, '补跑要在现有尾巴上续跑（上一轮的 tool 结果就是上下文）');
  assert.equal(calls[1].userMessage, '', '补跑不能再压一条通知，否则会话里会出现两条"任务完成"');
  assert.equal(result.woken, true, '补跑成功仍算唤醒成功');
  const saved = sessions.get('sess-1');
  const notifies = saved.messages.filter(m => m.role === 'user' && String(m.content).startsWith('【系统通知】'));
  assert.equal(notifies.length, 1, '会话里只能有一条任务完成通知');
  assert.equal(saved.messages[saved.messages.length - 1].role, 'assistant', '补跑后尾巴必须收住');
});

test('补跑也只补一次：第二次仍失败就收手，reason 报真实原因', async () => {
  let n = 0;
  const { deps, sessions } = makeDeps({
    retryDelayMs: 0,
    runTurn: async ({ session, userMessage, resume }) => {
      n += 1;
      // 首次注入通知并落盘，第二次（resume）不再注入
      if (!resume) session.messages.push({ role: 'user', content: userMessage });
      return { aborted: false, failed: 'empty' };
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });

  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(n, 2, 'MAX_WAKE_RETRIES=1 → 总共跑两次，不能无限补');
  assert.equal(result.woken, false);
  assert.equal(result.reason, 'empty', 'reason 要能说明到底为什么没汇报');
});

test('aborted 不补跑：用户按了停止 / 撞上 15 分钟上限，不能反手再跑一轮', async () => {
  let n = 0;
  const { deps, sessions } = makeDeps({
    retryDelayMs: 0,
    runTurn: async ({ session, userMessage }) => {
      n += 1;
      session.messages.push({ role: 'user', content: userMessage });
      return { aborted: true, failed: 'aborted' };
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });

  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(n, 1, 'aborted 不是"上游抖一下"，重跑等于不听劝阻');
  assert.equal(result.reason, 'aborted');
});

test('runTurn 直接抛错：先把中断说明落盘再外抛，补跑能接着走', async () => {
  let n = 0;
  const { deps, sessions } = makeDeps({
    retryDelayMs: 0,
    runTurn: async ({ session, userMessage, resume }) => {
      n += 1;
      if (!resume) session.messages.push({ role: 'user', content: userMessage });
      if (n === 1) throw new Error('工具执行炸了');
      session.messages.push({ role: 'assistant', content: '补跑收尾' });
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });

  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(n, 2, '抛错也属于可补跑的抖动');
  assert.equal(result.woken, true);
  const saved = sessions.get('sess-1');
  assert.ok(
    saved.messages.some(m => m.role === 'assistant' && /\[本轮中断\].*抛出异常/.test(String(m.content || ''))),
    '抛错那一轮也要在历史里留痕（否则仍是悬空）'
  );
  assert.equal(saved.messages[saved.messages.length - 1].content, '补跑收尾');
});

// ── 会话被占：排队等放闸，而不是等满 20 分钟放弃（2026-12-11）──────────
//
// 现场日志（hub.log）里 5 次「会话持续被占用，放弃唤醒」，其中 3 次是同一个主 Agent
// 会话 —— 它常连着跑十几分钟一轮（用户对话 + 唤醒轮 + 派发的后续动作），而唤醒轮
// 只会 30s 轮询一次、20 分钟后放弃，任务卡片就永远停在"已完成但没汇报"。

test('会话被占：放闸事件一响就立刻接手，不用等轮询刻度', async () => {
  const gate = new Set(['sess-1']);
  const listeners = [];
  const turns = [];
  let released;
  const finished = new Promise(resolve => { released = resolve });

  const { deps, sessions } = makeDeps({
    // 轮询刻度故意设长：只有事件通道能让它在 300ms 内醒过来
    retryDelayMs: 1000,
    maxRetries: 100,
    acquireTurn: (id) => {
      if (gate.has(id)) return null;
      gate.add(id);
      return { token: 1 };
    },
    releaseTurn: (id) => gate.delete(id),
    subscribeReleases: (fn) => { listeners.push(fn); return () => {}; },
    runTurn: async ({ session, userMessage }) => {
      turns.push(userMessage);
      session.messages.push({ role: 'user', content: userMessage });
      session.messages.push({ role: 'assistant', content: '任务完成，汇报如下。' });
      released();
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1', taskTitle: '拉代码' });

  const started = Date.now();
  const pendingCall = watch.handleJobUpdate(DONE_JOB);
  await new Promise(r => setTimeout(r, 50));   // 先让它撞一次"被占"，登记排队

  // 模拟别的轮次收尾放闸
  gate.delete('sess-1');
  for (const fn of listeners) fn('sess-1');

  await finished;
  assert.ok(Date.now() - started < 900, `放闸后应立刻接手，实际等了 ${Date.now() - started}ms`);
  assert.equal(turns.length, 1, '只唤醒一次，不能新旧两条路径都跑');
  assert.equal(sessions.get('sess-1').messages.at(-1).content, '任务完成，汇报如下。');

  // 轮询循环随后退出（taken-over），不重复唤醒
  const settled = await pendingCall;
  assert.equal(settled.reason, 'taken-over');
  assert.equal(turns.length, 1);
});

// ── 被抢占不能算"汇报过了"（2026-12-11）──────────────────────────────
//
// 用户发消息会掐断唤醒轮，而 runWakeTurn 在被抢占时**跳过最终落盘** —— 通知和
// 回复一起消失。可用户往往正是发了句「做完了吗」把它顶掉的：把这一轮当成"已唤醒"
// 就等于当面不回他。现在改成重新排队，等他那一轮放闸再补汇报（上限 2 次）。

test('唤醒轮被抢占：重新排队，用户那一轮放闸后再汇报一次', async () => {
  const gate = new Set();
  const listeners = [];
  const messages = [];
  let acquired = 0;
  let firstTurnDone = false;

  const { deps, sessions } = makeDeps({
    retryDelayMs: 0,
    subscribeReleases: (fn) => { listeners.push(fn); return () => {}; },
    acquireTurn: (id, opts) => {
      if (gate.has(id)) return null;
      gate.add(id);
      acquired += 1;
      // 首次：刚占上闸就被用户消息抢占（宽限兜底强制放闸）
      if (acquired === 1) opts?.onAbandon?.();
      return { token: acquired };
    },
    releaseTurn: (id) => gate.delete(id),
    runTurn: async ({ session, userMessage }) => {
      messages.push(userMessage);
      // 抢占那一轮什么都不落盘（runWakeTurn 的 wasPreempted 分支会跳过写）
      if (!firstTurnDone) { firstTurnDone = true; return; }
      session.messages.push({ role: 'user', content: userMessage });
      session.messages.push({ role: 'assistant', content: '补汇报：任务已完成，改动见上方工具卡。' });
    },
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1', taskTitle: '拉代码' });

  const first = await watch.handleJobUpdate(DONE_JOB);
  assert.equal(first.preempted, true);
  assert.equal(first.requeued, true, '被抢占要重新排队，不能当汇报过了');

  // 用户那一轮跑完 → 放闸 → 排队的唤醒立刻接手
  gate.delete('sess-1');
  for (const fn of listeners) fn('sess-1');
  await new Promise(r => setTimeout(r, 30));

  assert.equal(messages.length, 2, '抢占一次后必须补跑一次');
  const saved = sessions.get('sess-1');
  const notifies = saved.messages.filter(m => m.role === 'user' && String(m.content).startsWith('【系统通知】'));
  assert.equal(notifies.length, 1, '补跑重新注入通知（上一轮整轮没落盘），但不能出现两条');
  assert.equal(saved.messages.at(-1).content, '补汇报：任务已完成，改动见上方工具卡。');
});

test('连续被抢占：重排有上限，不会无限刷', async () => {
  const gate = new Set();
  const listeners = [];
  let attempts = 0;

  const { deps, sessions } = makeDeps({
    retryDelayMs: 0,
    subscribeReleases: (fn) => { listeners.push(fn); return () => {}; },
    acquireTurn: (id, opts) => {
      if (gate.has(id)) return null;
      gate.add(id);
      attempts += 1;
      opts?.onAbandon?.();          // 每次都被抢占
      return { token: attempts };
    },
    releaseTurn: (id) => gate.delete(id),
    runTurn: async () => {},        // 被抢占的轮次什么都不落盘
  });
  sessions.set('sess-1', makeSession('sess-1'));
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-1' });

  await watch.handleJobUpdate(DONE_JOB);
  for (let i = 0; i < 6; i++) {
    gate.delete('sess-1');
    for (const fn of listeners) fn('sess-1');
    await new Promise(r => setTimeout(r, 20));
  }

  // 首次 + MAX_PREEMPT_REQUEUE(2) 次重排 = 3；再多就是无限刷
  assert.equal(attempts, 3, `重排必须有上限，实际跑了 ${attempts} 次`);
});

// ── 唤醒轮跑完必须真的放闸（2026-12-21 用户报「派两个任务只收到一条通知」）──
//
// 生产里 acquireTurn 返回的是 sessionGate 的 turn 对象 { token: 数字 }，而
// releaseSession 校验的是数字 token；dispatchWatch 原来把整个 turn 对象传进去，
// `current.token !== token` 恒真 → releaseSession 静默返回 false，闸永久泄漏。
// 第一条唤醒跑完后闸仍挂着 wake-report，第二条任务完成时 acquire 失败，只能排队
// 等放闸事件 / 轮询到 20 分钟后放弃，于是用户只收到一条系统通知。
// 这里必须用真实 sessionGate（假闸的 releaseTurn 不看 token，抓不到这个错）。
test('真实 sessionGate：唤醒轮结束后必须放闸，第二条任务才能接着汇报', async () => {
  const { acquireSessionTurn, releaseSession, isSessionBusy, getSessionTurn } = await import('./sessionGate.js');
  const sid = 'sess-gate-token-regression';
  const { deps, sessions } = makeDeps({
    acquireTurn: (id, opts) => acquireSessionTurn(id, opts),
    releaseTurn: (id, token) => releaseSession(id, token),
    checkpointMs: 0,
  });
  sessions.set(sid, makeSession(sid));
  const watch = createDispatchWatch(deps);

  watch.register({ taskId: 'task-1', sessionId: sid });
  const first = await watch.handleJobUpdate(DONE_JOB);
  assert.equal(first.woken, true);
  assert.equal(isSessionBusy(sid), false, '唤醒轮结束必须放闸（不能把 turn 对象当数字 token 传）');
  assert.equal(getSessionTurn(sid), null, '闸上不能残留已结束的 turn');

  watch.register({ taskId: 'task-2', sessionId: sid });
  const second = await watch.handleJobUpdate({ ...DONE_JOB, taskId: 'task-2', output: '第二条完成' });
  assert.equal(second.woken, true, '第二条任务应能立刻占闸唤醒，不应排队');
  assert.equal(isSessionBusy(sid), false, '第二条唤醒结束后同样要放闸');
  const notified = sessions.get(sid).messages.filter(m => m.role === 'user'
    && typeof m.content === 'string' && m.content.includes('taskId=task-2'));
  assert.equal(notified.length, 1, '第二条任务的通知只落一次');
});

test('外部 CLI 会话：唤醒走它自己的 CLI（runExternalTurn），不跑内置 runTurn、不要求 g ai 模型', async () => {
  const extCalls = [];
  const { deps, sessions, turnCalls } = makeDeps({
    isExternalEngine: (e) => e === 'claude' || e === 'codex',
    resolveTurnModel: async () => { throw new Error('外部会话不该来取 g ai 模型') },
    runExternalTurn: async (args) => {
      extCalls.push(args);
      args.session.messages.push({ role: 'user', content: args.userMessage });
      args.session.messages.push({ role: 'assistant', content: '已收到，任务做完了。' });
      args.session.engineSessionId = 'claude-sess-9';
      return { aborted: false };
    },
  });
  sessions.set('sess-ext', { ...makeSession('sess-ext'), engine: 'claude', engineSessionId: '' });
  const watch = createDispatchWatch(deps);
  assert.equal(watch.register({ taskId: 'task-1', sessionId: 'sess-ext', taskTitle: '拉代码' }), true);
  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(result.handled, true);
  assert.equal(result.woken, true);
  assert.equal(turnCalls.length, 0, '外部会话不该跑 g ai 的 runTurn');
  assert.equal(extCalls.length, 1);
  assert.equal(extCalls[0].engine, 'claude');
  assert.ok(extCalls[0].userMessage.includes('taskId=task-1'), '唤醒通知里要有 taskId');
  assert.ok(extCalls[0].userMessage.includes('「拉代码」'));

  const saved = sessions.get('sess-ext');
  assert.equal(saved.engineSessionId, 'claude-sess-9', '外部引擎的续聊 id 要落盘');
  assert.equal(saved.model, '', '不要用 g ai 模型覆盖外部会话的 model');
  assert.equal(saved.messages[saved.messages.length - 1].role, 'assistant');
});

test('外部 CLI 会话报错：当作可补跑失败，补跑时发短继续指令而不是重复贴通知', async () => {
  let calls = 0;
  const prompts = [];
  const { deps, sessions } = makeDeps({
    isExternalEngine: () => true,
    resolveTurnModel: async () => { throw new Error('不该取模型') },
    runExternalTurn: async (args) => {
      calls += 1;
      prompts.push(args.userMessage);
      args.session.messages.push({ role: 'user', content: args.userMessage });
      if (calls === 1) {
        args.send({ type: 'error', error: 'CLI 启动失败' });
        return { aborted: false };
      }
      args.session.messages.push({ role: 'assistant', content: '补跑汇报' });
      return { aborted: false };
    },
  });
  sessions.set('sess-ext2', { ...makeSession('sess-ext2'), engine: 'codex' });
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-1', sessionId: 'sess-ext2', taskTitle: '拉代码' });
  const result = await watch.handleJobUpdate(DONE_JOB);

  assert.equal(result.woken, true);
  assert.equal(calls, 2, '报错后补跑一次');
  assert.ok(prompts[0].includes('taskId=task-1'));
  assert.ok(prompts[1].includes('续上一条任务完成通知'), '补跑不该把整条通知重复贴一遍');
  assert.ok(!prompts[1].includes('taskId=task-1'));
});

test('外部 CLI 会话唤醒：带上会话级模型与 rawConfig（供网关 env 使用）', async () => {
  const extCalls = [];
  const rawConfig = {
    modelHub: { url: 'https://hub.example', apiKey: 'ak_secret' },
    models: [{ name: 'Alpha', model: 'alpha-model' }],
  };
  const { deps, sessions } = makeDeps({
    isExternalEngine: () => true,
    readRawConfig: async () => rawConfig,
    resolveTurnModel: async () => { throw new Error('外部会话不该来取 g ai 模型') },
    runExternalTurn: async (args) => {
      extCalls.push(args);
      args.session.messages.push({ role: 'user', content: args.userMessage });
      args.session.messages.push({ role: 'assistant', content: '汇报完成' });
      return { aborted: false };
    },
  });
  sessions.set('sess-ext-model', {
    ...makeSession('sess-ext-model'),
    engine: 'claude',
    engineModel: 'alpha-model',
  });
  const watch = createDispatchWatch(deps);
  watch.register({ taskId: 'task-model', sessionId: 'sess-ext-model', taskTitle: '带模型唤醒' });
  const result = await watch.handleJobUpdate({ ...DONE_JOB, taskId: 'task-model' });

  assert.equal(result.woken, true);
  assert.equal(extCalls.length, 1);
  assert.equal(extCalls[0].model, 'alpha-model');
  assert.equal(extCalls[0].rawConfig, rawConfig);
});
