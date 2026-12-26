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

const sandboxHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-cloud-relay-route-'));
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
const dataDir = path.join(sandboxHome, '.zen-gitsync');
await fs.mkdir(dataDir, { recursive: true });

const { registerCloudRelayRoutes, normalizeHubUrl } = await import('./cloudRelay.js');
const { CONFIG_FILE } = await import('../../../paths.js');
assert.ok(CONFIG_FILE.startsWith(sandboxHome), '沙箱未生效，拒绝继续');

function createHarness(options = {}) {
  const routes = new Map();
  const app = {
    get(p, h) { routes.set(`GET ${p}`, h); },
    post(p, h) { routes.set(`POST ${p}`, h); },
  };
  registerCloudRelayRoutes({ app, ...options });
  async function request(key, { body, query } = {}) {
    const handler = routes.get(key);
    if (!handler) throw new Error(`没有注册的路由：${key}`);
    const res = {
      code: 200,
      body: null,
      status(code) { this.code = code; return this; },
      json(value) { this.body = value; return this; },
    };
    await handler({ method: key.split(' ')[0], body, query: query || {} }, res, () => {});
    return res;
  }
  return { request, routes };
}

function fakeRuntime() {
  const calls = { apply: 0, stop: 0 };
  const status = { state: 'connected', connected: true, error: '', reconnectAttempt: 0, lastConnectedAt: 1 };
  return {
    calls,
    runtime: {
      getCloudRelayStatus: () => status,
      applyCloudRelayRuntime: async () => { calls.apply += 1; return status; },
      stopCloudRelayRuntime: async () => { calls.stop += 1; },
    },
  };
}

test('normalizeHubUrl：默认 https、去尾斜杠、拒绝非 http(s)', () => {
  assert.equal(normalizeHubUrl(''), 'https://ai.flowdash.cn');
  assert.equal(normalizeHubUrl('ai.flowdash.cn/'), 'https://ai.flowdash.cn');
  assert.equal(normalizeHubUrl('http://127.0.0.1:8790///'), 'http://127.0.0.1:8790');
  assert.throws(() => normalizeHubUrl('ftp://example.com'), /http/);
});

test('bind 保存 cloudRelay 到 config.json 且响应不回显令牌；status/name/unbind 生效', async () => {
  await fs.rm(CONFIG_FILE, { force: true });
  const { calls, runtime } = fakeRuntime();
  const fetchCalls = [];
  const fetchFn = async (url, opts) => {
    fetchCalls.push({ url, opts });
    return new Response(JSON.stringify({
      ok: true,
      deviceId: 'dev-1a2b',
      deviceToken: 'dt_super_secret_token',
      device: { id: 'dev-1a2b' },
    }), { status: 201, headers: { 'Content-Type': 'application/json' } });
  };
  const { request } = createHarness({
    role: 'hub',
    runtime,
    fetchFn,
    getVersion: () => '9.9.9',
    hostnameFn: () => 'test-host',
    platform: 'win32',
  });

  const bind = await request('POST /api/cloud-relay/bind', {
    body: { hubUrl: 'ai.flowdash.cn/', name: '我的测试机', code: 'K7M2QX9P' },
  });
  assert.equal(bind.code, 200);
  assert.equal(bind.body.success, true);
  assert.equal(bind.body.status.bound, true);
  assert.equal(bind.body.status.deviceId, 'dev-1a2b');
  assert.equal(bind.body.status.url, 'https://ai.flowdash.cn');
  assert.ok(!JSON.stringify(bind.body).includes('dt_super_secret_token'), '响应不得回显明文令牌');
  assert.equal(calls.apply, 1);

  assert.equal(fetchCalls.length, 1);
  assert.equal(fetchCalls[0].url, 'https://ai.flowdash.cn/api/device/bind');
  const sent = JSON.parse(fetchCalls[0].opts.body);
  assert.deepEqual(sent, {
    code: 'K7M2QX9P',
    name: '我的测试机',
    platform: 'win32',
    version: '9.9.9',
    hostname: 'test-host',
  });

  const rawConfig = JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'));
  assert.deepEqual(rawConfig.cloudRelay, {
    url: 'https://ai.flowdash.cn',
    deviceId: 'dev-1a2b',
    deviceToken: 'dt_super_secret_token',
    name: '我的测试机',
    unbound: false,
  });

  const status = await request('GET /api/cloud-relay/status');
  assert.equal(status.body.status.bound, true);
  assert.ok(!JSON.stringify(status.body).includes('dt_super_secret_token'));

  const rename = await request('POST /api/cloud-relay/name', { body: { name: '改过的名字' } });
  assert.equal(rename.body.status.name, '改过的名字');
  assert.equal(calls.apply, 2);

  const unbind = await request('POST /api/cloud-relay/unbind', { body: {} });
  assert.equal(unbind.body.success, true);
  assert.equal(unbind.body.status.bound, false);
  assert.equal(unbind.body.status.state, 'unbound');
  assert.ok(!JSON.stringify(unbind.body).includes('dt_super_secret_token'));
  assert.equal(calls.stop, 1);
  const afterUnbind = JSON.parse(await fs.readFile(CONFIG_FILE, 'utf8'));
  assert.equal(afterUnbind.cloudRelay.deviceToken, '');
  assert.equal(afterUnbind.cloudRelay.deviceId, '');
  assert.equal(afterUnbind.cloudRelay.unbound, true);
  assert.equal(afterUnbind.cloudRelay.name, '改过的名字');
});

test('bind 缺绑定码 400；hub 返回绑定码错误时把消息带出来', async () => {
  const { runtime } = fakeRuntime();
  const { request } = createHarness({
    role: 'hub',
    runtime,
    fetchFn: async () => new Response(JSON.stringify({ message: '绑定码无效' }), {
      status: 400,
      headers: { 'Content-Type': 'application/json' },
    }),
  });
  const empty = await request('POST /api/cloud-relay/bind', { body: { code: '' } });
  assert.equal(empty.code, 400);
  assert.match(empty.body.error, /绑定码/);
  const bad = await request('POST /api/cloud-relay/bind', { body: { code: 'BAD' } });
  assert.equal(bad.code, 400);
  assert.equal(bad.body.error, '绑定码无效');
});

test('project 角色把 bind/status 转发给 hub', async () => {
  const forwarded = [];
  const fetchFn = async (url, opts) => {
    forwarded.push({ url, opts });
    return new Response(JSON.stringify({ success: true, status: { bound: true } }), {
      status: 200,
      headers: { 'Content-Type': 'application/json' },
    });
  };
  const { request } = createHarness({
    role: 'project',
    query: { findHubInstance: async () => ({ port: 5599 }) },
    fetchFn,
  });
  const bind = await request('POST /api/cloud-relay/bind', { body: { code: 'X', hubUrl: 'https://ai.flowdash.cn' } });
  assert.equal(bind.body.status.bound, true);
  assert.equal(forwarded[0].url, 'http://127.0.0.1:5599/api/cloud-relay/bind');
  const status = await request('GET /api/cloud-relay/status');
  assert.equal(status.body.status.bound, true);
  assert.equal(forwarded[1].url, 'http://127.0.0.1:5599/api/cloud-relay/status');
});
