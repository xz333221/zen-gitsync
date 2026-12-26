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

// 本地 mock hub + 本地假 g ui 的端到端流程：
//   POST /api/device/bind → 拿到 deviceToken → 连 /ws/device → hello → ping/pong →
//   设备方法 projects.list / sessions.list / sessions.get / chat（含流式 delta）全部走通。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createTestWsServer } from '../../test/helpers/wsServer.mjs';
import { CloudRelayClient } from './client.js';
import { createRelayHandlers } from './handlers.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(check, timeoutMs = 4000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await sleep(5);
  }
}

test('mock hub 全流程：绑定 → 连接 → 心跳 → projects/sessions/chat 流式转发', async () => {
  // ── 本地假 g ui（/api/agent/chat SSE）──
  let chatBody = null;
  const chatRequests = [];
  const localServer = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      if (req.method === 'POST' && req.url === '/api/agent/chat') {
        chatBody = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        chatRequests.push(chatBody);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache',
        });
        res.write(`data: ${JSON.stringify({ type: 'meta', sessionId: chatBody.sessionId || 'ag-new00001', isNew: !chatBody.sessionId, title: '继续聊' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'content', delta: '第一段' })}\n\n`);
        await sleep(40);
        res.write(`data: ${JSON.stringify({ type: 'content', delta: '，第二段' })}\n\n`);
        res.write(`data: ${JSON.stringify({ type: 'done', content: '第一段，第二段' })}\n\n`);
        res.end();
        return;
      }
      if (req.method === 'POST' && req.url === '/api/agent/abort') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"success":true}');
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json' });
      res.end('{"message":"not found"}');
    });
  });
  await new Promise((resolve) => localServer.listen(0, '127.0.0.1', resolve));
  const localPort = localServer.address().port;

  // ── 内存会话 store + 方法处理 ──
  const sessions = new Map();
  sessions.set('ag-sess001', {
    version: 1,
    sessionId: 'ag-sess001',
    title: '排查部署脚本失败',
    cwd: 'D:/ws/demo',
    createdAt: '2026-12-26T09:00:00.000Z',
    updatedAt: '2026-12-26T09:05:00.000Z',
    messages: [
      { role: 'system', content: '内部提示词' },
      { role: 'user', content: '帮我看看部署脚本' },
      { role: 'assistant', content: '好的，先看日志。' },
    ],
  });
  const inMemoryStore = {
    contentText(content) {
      if (typeof content === 'string') return content;
      if (Array.isArray(content)) return content.filter((p) => p?.type === 'text').map((p) => p.text).join('\n');
      return '';
    },
    listMeta: async () => Array.from(sessions.values()).map((s) => ({
      sessionId: s.sessionId,
      title: s.title,
      cwd: s.cwd,
      createdAt: s.createdAt,
      updatedAt: s.updatedAt,
      messageCount: s.messages.length,
      preview: '好的，先看日志。',
      visibleMessageCount: 2,
    })),
    read: async (id) => {
      const s = sessions.get(id);
      if (!s) {
        const err = new Error('会话不存在');
        err.statusCode = 404;
        throw err;
      }
      return JSON.parse(JSON.stringify(s));
    },
    write: async (id, data) => { sessions.set(id, JSON.parse(JSON.stringify(data))); },
    delete: async (id) => {
      if (!sessions.delete(id)) {
        const err = new Error('会话不存在');
        err.statusCode = 404;
        throw err;
      }
    },
  };
  const handlers = createRelayHandlers({
    getLocalPort: () => localPort,
    sessionStore: inMemoryStore,
    searchSessions: async () => ({ hits: [] }),
    listProjects: async () => [
      { path: 'D:/ws/demo', name: 'demo', lastActiveAt: '2026-12-26T09:05:00.000Z' },
    ],
  });

  // ── 本地 mock hub（HTTP bind + WS /ws/device）──
  const DEVICE_TOKEN = 'dt_e2e_token_123';
  const DEVICE_ID = 'dev-e2e001';
  const hubMessages = [];
  const hubWaiters = [];
  let hubConn = null;
  const hub = createTestWsServer({
    authorize: (req) => {
      const u = new URL(req.url, 'http://localhost');
      if (u.pathname !== '/ws/device') return null;
      return u.searchParams.get('token') === DEVICE_TOKEN ? { id: DEVICE_ID } : null;
    },
    onConnection: (conn) => {
      hubConn = conn;
      conn.on('message', (raw) => {
        const msg = JSON.parse(raw);
        hubMessages.push(msg);
        for (const w of [...hubWaiters]) {
          if (w.pred(msg)) {
            hubWaiters.splice(hubWaiters.indexOf(w), 1);
            w.resolve(msg);
          }
        }
      });
    },
    onRequest: (req, res) => {
      if (req.method === 'POST' && req.url === '/api/device/bind') {
        const chunks = [];
        req.on('data', (c) => chunks.push(c));
        req.on('end', () => {
          const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          if (body.code !== 'K7M2QX9P') {
            res.writeHead(400, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ message: '绑定码无效' }));
            return;
          }
          res.writeHead(201, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            ok: true,
            deviceId: DEVICE_ID,
            deviceToken: DEVICE_TOKEN,
            device: { id: DEVICE_ID, name: body.name, platform: body.platform, version: body.version, hostname: body.hostname },
          }));
        });
        return true;
      }
    },
  });
  const hubBase = await hub.listen();
  const client = new CloudRelayClient({
    hubUrl: hubBase,
    token: DEVICE_TOKEN,
    device: { name: 'e2e电脑', platform: 'win32', version: '2.21.1', hostname: 'e2e-host' },
    handlers,
  });

  const waitHub = (pred) => new Promise((resolve) => {
    const hit = hubMessages.find(pred);
    if (hit) return resolve(hit);
    hubWaiters.push({ pred, resolve });
  });

  try {
    // 1. 绑定（模拟设置页 POST /api/device/bind）
    const bindRes = await fetch(`${hubBase}/api/device/bind`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'K7M2QX9P', name: 'e2e电脑', platform: 'win32', version: '2.21.1', hostname: 'e2e-host' }),
    });
    assert.equal(bindRes.status, 201);
    const bindData = await bindRes.json();
    assert.equal(bindData.deviceId, DEVICE_ID);
    assert.equal(bindData.deviceToken, DEVICE_TOKEN);

    // 2. 连接
    client.start();
    await waitUntil(() => hubConn && hubConn.open);
    const hello = await waitHub((m) => m.type === 'hello');
    assert.equal(hello.device.name, 'e2e电脑');
    assert.equal(hello.device.version, '2.21.1');
    await waitUntil(() => client.getStatus().connected);

    // 3. ping → pong
    hubConn.send(JSON.stringify({ type: 'ping' }));
    await waitHub((m) => m.type === 'pong');

    // 4. projects.list
    hubConn.send(JSON.stringify({ type: 'req', id: 'h-p', method: 'projects.list', params: {} }));
    const projectsRes = await waitHub((m) => m.type === 'res' && m.id === 'h-p');
    assert.equal(projectsRes.ok, true);
    assert.deepEqual(projectsRes.data.projects, [
      { path: 'D:/ws/demo', name: 'demo', lastActiveAt: '2026-12-26T09:05:00.000Z' },
    ]);

    // 5. sessions.list / sessions.get
    hubConn.send(JSON.stringify({ type: 'req', id: 'h-sl', method: 'sessions.list', params: { q: '部署' } }));
    const listRes = await waitHub((m) => m.type === 'res' && m.id === 'h-sl');
    assert.equal(listRes.ok, true);
    assert.equal(listRes.data.sessions[0].id, 'ag-sess001');
    assert.equal(listRes.data.sessions[0].projectName, 'demo');
    assert.equal(listRes.data.sessions[0].messageCount, 2);

    hubConn.send(JSON.stringify({ type: 'req', id: 'h-sg', method: 'sessions.get', params: { sessionId: 'ag-sess001' } }));
    const getRes = await waitHub((m) => m.type === 'res' && m.id === 'h-sg');
    assert.equal(getRes.ok, true);
    assert.deepEqual(getRes.data.messages.map((m) => m.role), ['user', 'assistant']);
    assert.equal(getRes.data.messages[1].content, '好的，先看日志。');

    // 6. chat 流式：对话期间照常回 pong
    hubConn.send(JSON.stringify({ type: 'req', id: 'h-chat', method: 'chat', params: { sessionId: 'ag-sess001', text: '继续说说' } }));
    await waitUntil(() => chatRequests.length === 1);
    assert.equal(chatBody.userMessage, '继续说说');
    assert.equal(chatBody.sessionId, 'ag-sess001');
    assert.equal(chatBody.cloudRelay, true);
    await sleep(10);
    hubConn.send(JSON.stringify({ type: 'ping' }));
    await waitHub((m) => m.type === 'pong');
    const chatRes = await waitHub((m) => m.type === 'res' && m.id === 'h-chat');
    assert.equal(chatRes.ok, true);
    assert.equal(chatRes.data.sessionId, 'ag-sess001');
    assert.equal(chatRes.data.message.content, '第一段，第二段');
    const deltas = hubMessages.filter((m) => m.type === 'stream' && m.id === 'h-chat' && m.event?.type === 'delta');
    assert.deepEqual(deltas.map((m) => m.event.text), ['第一段', '，第二段']);
  } finally {
    client.stop();
    localServer.closeAllConnections?.();
    await new Promise((resolve) => localServer.close(resolve));
    await hub.close();
  }
});
