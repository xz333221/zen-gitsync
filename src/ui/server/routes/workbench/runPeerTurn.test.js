// 跨机器 g ai 引擎的一轮（runPeerTurn）：会话 engine = `peer:<对端 id>` 时
// 不跑本机模型，把问题发给那台对端，答案按普通一轮写进会话并推 SSE。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runPeerTurn } from './runPeerTurn.js';

test('runPeerTurn：按对端 id 提问（去掉 peer: 前缀），会话记 user/assistant，SSE 推 content+done', async () => {
  const sent = [];
  const session = { sessionId: 's-peer-1', engine: 'peer:node-3fb83eea', messages: [] };
  let called = null;
  const answer = await runPeerTurn({
    session,
    userMessage: '看下你那边 git 状态',
    send: (o) => sent.push(o),
    ask: async (ref, question, opts) => {
      called = { ref, question, opts };
      return { answer: '干净，没改动', sessionId: 'remote-sess-9', ms: 12 };
    }
  });

  assert.equal(called.ref, 'node-3fb83eea', '对端 id 要去掉 peer: 前缀');
  assert.equal(called.question, '看下你那边 git 状态');
  assert.ok(called.opts.signal instanceof AbortSignal || called.opts.signal === undefined);

  assert.deepEqual(session.messages.map((m) => m.role), ['user', 'assistant'], 'user 在前、assistant 在后');
  assert.equal(session.messages[0].content, '看下你那边 git 状态');
  assert.equal(session.messages[1].content, '干净，没改动');

  const content = sent.find((e) => e.type === 'content');
  const done = sent.find((e) => e.type === 'done');
  assert.equal(content?.delta, '干净，没改动');
  assert.equal(done?.content, '干净，没改动');
  assert.equal(answer.answer, '干净，没改动');
});

test('runPeerTurn：对端返回空正文时给兜底文案（界面不留一条空气泡）', async () => {
  const sent = [];
  const session = { sessionId: 's-peer-2', engine: 'peer:node-abc', messages: [] };
  await runPeerTurn({
    session,
    userMessage: '在吗',
    send: (o) => sent.push(o),
    ask: async () => ({ answer: '   ', sessionId: '' })
  });
  assert.equal(session.messages[1].content, '（对端没有返回内容）');
  assert.equal(sent.find((e) => e.type === 'done')?.content, '（对端没有返回内容）');
});

test('runPeerTurn：对端报错时向上抛（由路由转成 error 事件），user 消息留在会话里', async () => {
  const session = { sessionId: 's-peer-3', engine: 'peer:node-abc', messages: [] };
  await assert.rejects(
    () => runPeerTurn({
      session,
      userMessage: '你好',
      send: () => {},
      ask: async () => { throw new Error('连不上对端'); }
    }),
    /连不上对端/
  );
  assert.equal(session.messages.length, 1);
  assert.equal(session.messages[0].role, 'user');
});
