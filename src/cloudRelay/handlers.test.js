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

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createRelayHandlers } from './handlers.js';
import { RelayRequestError } from './client.js';

// 沙箱 HOME：agentSessionStore 经 paths.js 在模块加载时定死数据目录
const sandboxHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-cloud-relay-'));
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
await fs.mkdir(path.join(sandboxHome, '.zen-gitsync'), { recursive: true });

const { agentSessionStore, searchAgentSessions } = await import('../ui/server/routes/workbench/agentSessionStore.js');

function makeSession(id, { title, cwd, createdAt, updatedAt, messages }) {
  return {
    version: 1,
    sessionId: id,
    title,
    source: 'web',
    cwd,
    model: '',
    engine: 'gai',
    engineSessionId: '',
    createdAt,
    updatedAt,
    messages,
  };
}

const enc = new TextEncoder();
function sseResponse(events) {
  const stream = new ReadableStream({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(enc.encode(`data: ${JSON.stringify(evt)}\n\n`));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function makeHandlers(overrides = {}) {
  const streamEvents = [];
  const handlers = createRelayHandlers({
    getLocalPort: () => 4321,
    sessionStore: agentSessionStore,
    searchSessions: searchAgentSessions,
    listProjects: async () => [
      { path: 'D:/ws/old', name: 'old', lastActiveAt: '2026-01-01T00:00:00.000Z' },
      { path: 'D:/ws/new', name: 'new', lastActiveAt: '2026-03-01T00:00:00.000Z' },
    ],
    ...overrides,
  });
  return { handlers, streamEvents };
}

test('ping / projects.list：按最近活跃倒序', async () => {
  const { handlers } = makeHandlers();
  const pong = await handlers.ping();
  assert.equal(typeof pong.ts, 'number');
  const { projects } = await handlers['projects.list']();
  assert.deepEqual(projects.map((p) => p.name), ['new', 'old']);
  assert.equal(projects[0].path, 'D:/ws/new');
  assert.match(projects[0].lastActiveAt, /^2026-03-01T/);
});

test('sessions.list / get / update / delete：真实会话文件增删改查', async () => {
  const { handlers } = makeHandlers();
  const base = path.join(sandboxHome, '.zen-gitsync', 'agent-sessions');
  await fs.rm(base, { recursive: true, force: true });
  await agentSessionStore.write('ag-relay001', makeSession('ag-relay001', {
    title: '排查部署脚本',
    cwd: 'D:/ws/demo',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:05:00.000Z',
    messages: [
      { role: 'system', content: '内部系统提示词' },
      { role: 'user', content: '帮我看看部署脚本' },
      { role: 'assistant', content: [{ type: 'text', text: '好的，先看日志' }] },
      { role: 'tool', content: '工具输出不应展示' },
    ],
  }));
  await agentSessionStore.write('ag-relay002', makeSession('ag-relay002', {
    title: '另一个项目',
    cwd: 'D:/ws/other',
    createdAt: '2026-12-26T10:00:00.000Z',
    updatedAt: '2026-12-26T10:01:00.000Z',
    messages: [{ role: 'user', content: '部署脚本怎么改' }],
  }));

  const list = await handlers['sessions.list']({ limit: 10 });
  assert.deepEqual(list.sessions.map((s) => s.id), ['ag-relay002', 'ag-relay001']);
  const first = list.sessions[1];
  assert.equal(first.title, '排查部署脚本');
  assert.equal(first.projectPath, 'D:/ws/demo');
  assert.equal(first.projectName, 'demo');
  assert.equal(first.messageCount, 2);
  assert.match(first.preview, /好的，先看日志/);

  const byProject = await handlers['sessions.list']({ project: 'D:/ws/demo' });
  assert.deepEqual(byProject.sessions.map((s) => s.id), ['ag-relay001']);

  const filtered = await handlers['sessions.list']({ q: '怎么改' });
  assert.deepEqual(filtered.sessions.map((s) => s.id), ['ag-relay002']);

  const limited = await handlers['sessions.list']({ limit: 1 });
  assert.equal(limited.sessions.length, 1);
  assert.equal(limited.sessions[0].id, 'ag-relay002');

  const detail = await handlers['sessions.get']({ sessionId: 'ag-relay001' });
  assert.equal(detail.session.id, 'ag-relay001');
  assert.deepEqual(detail.messages.map((m) => m.role), ['user', 'assistant']);
  assert.equal(detail.messages[1].content, '好的，先看日志');
  assert.ok(detail.messages[0].id.startsWith('ag-relay001-m'));
  assert.equal(typeof detail.messages[0].createdAt, 'string');
});

test('sessions.get 不存在返回 404，update 改名，delete 删除', async () => {
  const { handlers } = makeHandlers();
  await assert.rejects(
    () => handlers['sessions.get']({ sessionId: 'ag-missing01' }),
    (err) => err instanceof RelayRequestError && err.status === 404,
  );
  await agentSessionStore.write('ag-mutate01', makeSession('ag-mutate01', {
    title: '旧标题',
    cwd: 'D:/ws/demo',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:00:00.000Z',
    messages: [{ role: 'user', content: '你好' }],
  }));
  const updated = await handlers['sessions.update']({ sessionId: 'ag-mutate01', patch: { title: '新标题' } });
  assert.equal(updated.session.title, '新标题');
  assert.equal((await agentSessionStore.read('ag-mutate01')).title, '新标题');

  await assert.rejects(
    () => handlers['sessions.update']({ sessionId: 'ag-mutate01', patch: { title: '  ' } }),
    (err) => err instanceof RelayRequestError && err.status === 400,
  );

  const del = await handlers['sessions.delete']({ sessionId: 'ag-mutate01' });
  assert.deepEqual(del, { ok: true });
  await assert.rejects(
    () => handlers['sessions.delete']({ sessionId: 'ag-mutate01' }),
    (err) => err instanceof RelayRequestError && err.status === 404,
  );
});

test('chat：流式 delta 映射 + 请求体带 projectPath/cloudRelay + 最终 res 字段', async () => {
  let capturedUrl = '';
  let capturedBody = null;
  const { handlers, streamEvents } = makeHandlers({
    fetchFn: async (url, opts) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(opts.body);
      return sseResponse([
        { type: 'meta', sessionId: 'ag-chat0001', isNew: true, title: '你好' },
        { type: 'content', delta: '你' },
        { type: 'content', delta: '好' },
        { type: 'done', content: '你好' },
      ]);
    },
  });
  const result = await handlers.chat(
    { projectPath: 'D:/ws/demo', text: '你好' },
    { sendStream: (event) => streamEvents.push(event) },
  );
  assert.equal(capturedUrl, 'http://127.0.0.1:4321/api/agent/chat');
  assert.equal(capturedBody.userMessage, '你好');
  assert.equal(capturedBody.projectPath, 'D:/ws/demo');
  assert.equal(capturedBody.cloudRelay, true);
  assert.equal(capturedBody.sessionId, undefined);
  assert.deepEqual(streamEvents.filter((e) => e.type === 'delta').map((e) => e.text), ['你', '好']);
  assert.equal(result.sessionId, 'ag-chat0001');
  assert.equal(result.message.role, 'assistant');
  assert.equal(result.message.content, '你好');
  assert.equal(result.session.id, 'ag-chat0001');
});

test('chat：空文本 400；上游 SSE error 事件 → stream error + 抛出带状态错误', async () => {
  const { handlers, streamEvents } = makeHandlers();
  await assert.rejects(
    () => handlers.chat({ text: '   ' }, { sendStream: () => {} }),
    (err) => err instanceof RelayRequestError && err.status === 400,
  );

  const failing = makeHandlers({
    fetchFn: async () => sseResponse([
      { type: 'meta', sessionId: 'ag-err00001', isNew: false },
      { type: 'error', error: '未配置 AI 模型', code: 'NO_MODEL' },
    ]),
  });
  await assert.rejects(
    () => failing.handlers.chat({ text: '你好' }, {
      sendStream: (event) => failing.streamEvents.push(event),
    }),
    (err) => err instanceof RelayRequestError && err.status === 500 && /未配置 AI 模型/.test(err.message),
  );
  assert.ok(failing.streamEvents.some((e) => e.type === 'error' && /未配置 AI 模型/.test(e.message)));
});

test('abort：中止进行中的 chat 并调用本机 /api/agent/abort', async () => {
  await agentSessionStore.write('ag-abort001', makeSession('ag-abort001', {
    title: '中止测试',
    cwd: 'D:/ws/demo',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:00:00.000Z',
    messages: [{ role: 'user', content: '之前的话' }],
  }));
  let localAbortBody = null;
  let chatStarted;
  const started = new Promise((resolve) => { chatStarted = resolve; });
  const { handlers } = makeHandlers({
    fetchFn: async (url, opts) => {
      const u = String(url);
      if (u.endsWith('/api/agent/abort')) {
        localAbortBody = JSON.parse(opts.body);
        return new Response(JSON.stringify({ success: true }), { status: 200 });
      }
      if (u.endsWith('/api/agent/chat')) {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(enc.encode('data: {"type":"meta","sessionId":"ag-abort001"}\n\n'));
            chatStarted();
            opts.signal.addEventListener('abort', () => {
              try { controller.error(Object.assign(new Error('aborted'), { name: 'AbortError' })); } catch {}
            });
          },
        });
        return new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const events = [];
  const pending = handlers.chat(
    { sessionId: 'ag-abort001', text: '继续说' },
    { sendStream: (event) => events.push(event) },
  );
  await started;
  const abortRes = await handlers.abort({ sessionId: 'ag-abort001' });
  assert.deepEqual(abortRes, { ok: true });
  const result = await pending;
  assert.equal(result.sessionId, 'ag-abort001');
  assert.deepEqual(localAbortBody, { sessionId: 'ag-abort001' });
});

test('chat：engine / model 原样透传给本机 /api/agent/chat', async () => {
  let capturedBody = null;
  const { handlers } = makeHandlers({
    fetchFn: async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return sseResponse([
        { type: 'meta', sessionId: 'ag-eng00001', isNew: true, title: '你好' },
        { type: 'content', delta: '好' },
        { type: 'done', content: '好' },
      ]);
    },
  });
  await handlers.chat(
    { projectPath: 'D:/ws/demo', text: '你好', engine: 'claude', model: 'deepseek-v3' },
    { sendStream: () => {} },
  );
  assert.equal(capturedBody.engine, 'claude');
  assert.equal(capturedBody.model, 'deepseek-v3');
});

test('chat：attachments 里的图片 → images、其它文件 → attachments；纯图片消息也放行', async () => {
  let capturedBody = null;
  const { handlers } = makeHandlers({
    fetchFn: async (url, opts) => {
      capturedBody = JSON.parse(opts.body);
      return sseResponse([
        { type: 'meta', sessionId: 'ag-img000001', isNew: true, title: '看图' },
        { type: 'content', delta: '看到了' },
        { type: 'done', content: '看到了' },
      ]);
    },
  });
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  const pdf = 'data:application/pdf;base64,JVBERi0=';
  await handlers.chat(
    { projectPath: 'D:/ws/demo', text: '看看这张图', attachments: [
      { name: 'a.png', type: 'image/png', dataUrl: png },
      { name: '说明.pdf', type: 'application/pdf', dataUrl: pdf },
      { name: '坏数据', type: 'text/plain', dataUrl: 'not-a-data-url' },
    ] },
    { sendStream: () => {} },
  );
  // 图片原样进 images（多模态），非图片进 attachments（本机落盘给路径），非法项被丢掉
  assert.deepEqual(capturedBody.images, [png]);
  assert.deepEqual(capturedBody.attachments, [{ name: '说明.pdf', dataUrl: pdf }]);

  // 只发图不写字：不再按「消息内容不能为空」拦下
  await handlers.chat({ text: '', attachments: [{ name: 'b.png', dataUrl: png }] }, { sendStream: () => {} });
  assert.equal(capturedBody.userMessage, '');
  assert.deepEqual(capturedBody.images, [png]);

  // 既没文字也没附件：照旧 400
  await assert.rejects(
    () => handlers.chat({ text: '  ', attachments: [{ name: 'x', dataUrl: 'junk' }] }, { sendStream: () => {} }),
    (err) => err instanceof RelayRequestError && err.status === 400,
  );
});

test('sessions.get：多模态 user 消息还原成 attachments（历史里能看到图）', async () => {
  const { handlers } = makeHandlers();
  const png = 'data:image/png;base64,iVBORw0KGgo=';
  await agentSessionStore.write('ag-img000002', makeSession('ag-img000002', {
    title: '看图的历史',
    cwd: 'D:/ws/demo',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:05:00.000Z',
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看看这张图' }, { type: 'image_url', image_url: { url: png } }] },
      { role: 'user', content: [{ type: 'image_url', image_url: { url: png } }] },
      { role: 'assistant', content: '看到了' },
    ],
  }));
  const { messages } = await handlers['sessions.get']({ sessionId: 'ag-img000002' });
  assert.equal(messages.length, 3);
  assert.equal(messages[0].content, '看看这张图');
  assert.equal(messages[0].attachments.length, 1);
  assert.equal(messages[0].attachments[0].preview, png);
  assert.equal(messages[0].attachments[0].type, 'image/png');
  // 只发了图的消息也留在历史里（content 为空串，但带 attachments）
  assert.equal(messages[1].content, '');
  assert.equal(messages[1].attachments.length, 1);
  assert.equal(messages[2].attachments, undefined);
});

test('agent.options：返回引擎清单与本机模型列表（只挑安全字段）', async () => {
  const { handlers } = makeHandlers({
    fetchFn: async (url) => {
      if (String(url).endsWith('/api/config/getConfig')) {
        return new Response(JSON.stringify({
          models: [
            { model: 'deepseek-v3', name: 'DeepSeek V3', baseURL: 'https://x/v1', apiKey: 'sk-secret', isDefault: true },
            { model: 'qwen-max', name: '', baseURL: 'https://y/v1' },
            { model: '', name: '无效项', baseURL: 'https://z/v1' },
            { model: 'no-base', name: '没有 baseURL', baseURL: '' },
          ],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response('not found', { status: 404 });
    },
  });
  const opts = await handlers['agent.options']({});
  assert.ok(Array.isArray(opts.engines) && opts.engines.length >= 2);
  assert.equal(opts.engines[0].id, 'gai');
  assert.deepEqual(opts.models, [
    { model: 'deepseek-v3', name: 'DeepSeek V3', isDefault: true },
    { model: 'qwen-max', name: 'qwen-max', isDefault: false },
  ]);
  assert.ok(!JSON.stringify(opts).includes('sk-secret'));
});
