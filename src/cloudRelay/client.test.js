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
import { createTestWsServer } from '../../test/helpers/wsServer.mjs';
import { CloudRelayClient, buildDeviceWsUrl } from './client.js';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
async function waitUntil(check, timeoutMs = 3000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await sleep(5);
  }
}

test('buildDeviceWsUrl：http/https 换算 ws/wss 并带 token', () => {
  assert.equal(
    buildDeviceWsUrl('https://ai.flowdash.cn', 'dt_abc'),
    'wss://ai.flowdash.cn/ws/device?token=dt_abc',
  );
  assert.equal(
    buildDeviceWsUrl('http://127.0.0.1:8790/', 'a+b'),
    'ws://127.0.0.1:8790/ws/device?token=a%2Bb',
  );
  assert.equal(
    buildDeviceWsUrl('ai.flowdash.cn', 'tok'),
    'wss://ai.flowdash.cn/ws/device?token=tok',
  );
});

test('连接后发 hello；ping 立即回 pong；req 分发 stream/res（未知方法 400）', async () => {
  const received = [];
  let conn = null;
  let releaseSlow = null;
  const hub = createTestWsServer({
    authorize: () => ({ id: 'dev-1' }),
    onConnection: (c) => { conn = c; },
  });
  const base = await hub.listen();
  let client = null;
  try {
    let slowStarted = false;
    client = new CloudRelayClient({
      hubUrl: base,
      token: 'dt_test',
      device: { name: '测试机', platform: 'win32', version: '1.2.3', hostname: 'host-1' },
      handlers: {
        ping: async () => ({ ts: 12345 }),
        slow: async (params) => {
          slowStarted = true;
          await new Promise((resolve) => { releaseSlow = resolve; });
          return { echo: params.x };
        },
        streamy: async (_params, ctx) => {
          ctx.sendStream({ type: 'delta', text: '你' });
          ctx.sendStream({ type: 'delta', text: '好' });
          return { done: true };
        },
      },
    });
    client.start();
    await waitUntil(() => conn && conn.open);

    const first = await new Promise((resolve) => conn.once('message', resolve));
    const hello = JSON.parse(first);
    assert.equal(hello.type, 'hello');
    assert.deepEqual(hello.device, {
      name: '测试机',
      platform: 'win32',
      version: '1.2.3',
      hostname: 'host-1',
      protocolVersion: 1,
    });
    await waitUntil(() => client.getStatus().connected === true);

    // 先发一个挂起的 req，再发 ping：pong 不能等挂起 handler 结束
    conn.on('message', (raw) => received.push(JSON.parse(raw)));
    conn.send(JSON.stringify({ type: 'req', id: 'r-slow', method: 'slow', params: { x: 7 } }));
    await waitUntil(() => slowStarted);
    const t0 = Date.now();
    conn.send(JSON.stringify({ type: 'ping' }));
    await waitUntil(() => received.some((m) => m.type === 'pong'));
    assert.ok(Date.now() - t0 < 500, 'pong 应立即返回');
    assert.ok(!received.some((m) => m.type === 'res' && m.id === 'r-slow'));

    releaseSlow();
    await waitUntil(() => received.some((m) => m.type === 'res' && m.id === 'r-slow'));
    const slowRes = received.find((m) => m.type === 'res' && m.id === 'r-slow');
    assert.deepEqual(slowRes, { type: 'res', id: 'r-slow', ok: true, data: { echo: 7 } });

    conn.send(JSON.stringify({ type: 'req', id: 'r-s', method: 'streamy', params: {} }));
    await waitUntil(() => received.some((m) => m.type === 'res' && m.id === 'r-s'));
    const streams = received.filter((m) => m.type === 'stream' && m.id === 'r-s');
    assert.deepEqual(streams.map((m) => m.event), [
      { type: 'delta', text: '你' },
      { type: 'delta', text: '好' },
    ]);
    assert.deepEqual(
      received.find((m) => m.type === 'res' && m.id === 'r-s'),
      { type: 'res', id: 'r-s', ok: true, data: { done: true } },
    );

    conn.send(JSON.stringify({ type: 'req', id: 'r-p', method: 'ping', params: {} }));
    await waitUntil(() => received.some((m) => m.type === 'res' && m.id === 'r-p'));
    assert.equal(received.find((m) => m.type === 'res' && m.id === 'r-p').data.ts, 12345);

    conn.send(JSON.stringify({ type: 'req', id: 'r-u', method: 'nope', params: {} }));
    await waitUntil(() => received.some((m) => m.type === 'res' && m.id === 'r-u'));
    const unknown = received.find((m) => m.type === 'res' && m.id === 'r-u');
    assert.equal(unknown.ok, false);
    assert.equal(unknown.error.status, 400);
    assert.match(unknown.error.message, /未知方法/);
  } finally {
    client?.stop();
    await hub.close();
  }
});

test('断线后指数退避重连，重新握手会再发 hello', async () => {
  const connections = [];
  const hellos = [];
  const hub = createTestWsServer({
    authorize: () => ({ id: 'dev-2' }),
    onConnection: (conn) => {
      connections.push(conn);
      conn.once('message', (raw) => hellos.push(JSON.parse(raw)));
    },
  });
  const base = await hub.listen();
  const client = new CloudRelayClient({
    hubUrl: base,
    token: 'dt_reconnect',
    device: { name: 'n', platform: 'p', version: 'v', hostname: 'h' },
    reconnectBaseMs: 20,
    reconnectMaxMs: 80,
    handlers: {},
  });
  try {
    client.start();
    await waitUntil(() => connections.length === 1 && hellos.length === 1);
    connections[0].close();
    await waitUntil(() => connections.length === 2 && hellos.length === 2, 3000);
    assert.equal(hellos[1].type, 'hello');
  } finally {
    client.stop();
    await hub.close();
  }
});

test('握手 401 停止重连并标记 auth_failed', async () => {
  let attempts = 0;
  const hub = createTestWsServer({
    authorize: () => { attempts += 1; return null; },
  });
  const base = await hub.listen();
  const client = new CloudRelayClient({
    hubUrl: base,
    token: 'dt_bad',
    reconnectBaseMs: 20,
    reconnectMaxMs: 40,
    handlers: {},
  });
  try {
    client.start();
    await waitUntil(() => client.getStatus().state === 'auth_failed');
    const attemptsAtAuth = attempts;
    await sleep(150);
    assert.equal(attempts, attemptsAtAuth, '401 之后不能再发起连接尝试');
    assert.equal(client.getStatus().connected, false);
    assert.match(client.getStatus().error, /重新绑定/);
  } finally {
    client.stop();
    await hub.close();
  }
});

test('连接断开时通知挂起请求取消并清空 inFlight', async () => {
  let conn = null;
  const hub = createTestWsServer({
    authorize: () => ({ id: 'dev-3' }),
    onConnection: (c) => { conn = c; },
  });
  const base = await hub.listen();
  let aborted = false;
  let started = false;
  const client = new CloudRelayClient({
    hubUrl: base,
    token: 'dt_abort',
    handlers: {
      wait: async (_params, ctx) => {
        started = true;
        await new Promise((resolve, reject) => {
          ctx.signal.addEventListener('abort', () => {
            aborted = true;
            reject(new Error('aborted'));
          });
        });
      },
    },
  });
  try {
    client.start();
    await waitUntil(() => conn && conn.open);
    conn.send(JSON.stringify({ type: 'req', id: 'r-wait', method: 'wait', params: {} }));
    await waitUntil(() => started);
    conn.close();
    await waitUntil(() => aborted);
    assert.equal(client.getStatus().connected, false);
  } finally {
    client.stop();
    await hub.close();
  }
});
