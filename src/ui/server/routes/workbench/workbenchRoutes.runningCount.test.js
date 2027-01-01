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
// 路由级回归：GET /api/workbench/running-count 的口径必须与
// GET /api/workbench/orchestrator 的 running.length 完全一致
// （running | pending 都算，且返回体不带 instructions / activity / tasks）。
//
// 隔离策略同 workbenchRoutes.executorModel.test.js：import 之前把 USERPROFILE/HOME
// 指向 mkdtemp 沙箱。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../../../..');

const sandbox = mkdtempSync(path.join(os.tmpdir(), 'zen-wb-routes-running-'));
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const wbDir = path.join(sandbox, '.zen-gitsync');
const TASKS_FILE = path.join(wbDir, 'tasks.json');
mkdirSync(wbDir, { recursive: true });

const { registerWorkbenchRoutes } = await import(
  pathToFileURL(path.join(projectRoot, 'src/ui/server/routes/workbench/index.js')).href
);
const { jobs } = await import(
  pathToFileURL(path.join(projectRoot, 'src/ui/server/routes/workbench/jobStore.js')).href
);

function makeApp() {
  const routes = new Map();
  const record = (method) => (route, ...handlers) => {
    routes.set(`${method} ${route}`, handlers[handlers.length - 1]);
  };
  return { routes, get: record('get'), post: record('post'), put: record('put'), delete: record('delete') };
}

function makeRes() {
  const res = {
    headersSent: false,
    statusCode: 200,
    body: null,
    status(code) { res.statusCode = code; return res; },
    json(body) { res.body = body; return res; },
    set() { return res; },
  };
  return res;
}

function mount() {
  const app = makeApp();
  registerWorkbenchRoutes({
    app,
    getCurrentProjectPath: () => sandbox,
    getProjectRoomId: () => 'room-test',
    io: null,
    configManager: {
      readRawConfigFile: async () => ({ models: [] }),
      loadConfig: async () => ({ models: [] }),
      getRecentDirectories: async () => [],
    },
    getAiContextSnapshotter: () => null,
    runTask: async () => 'done',
  });
  const call = async (route) => {
    const handler = app.routes.get(`get ${route}`);
    assert.ok(handler, `路由未注册: get ${route}`);
    const res = makeRes();
    await handler({ params: {}, body: {}, query: {}, method: 'GET', path: route }, res);
    return res;
  };
  return { call };
}

test('running-count 的 count 与 orchestrator 的 running.length 相等（running | pending 都算）', async () => {
  writeFileSync(TASKS_FILE, JSON.stringify({
    tasks: [
      { id: 't1', title: '任务一', desc: '', projectPath: sandbox },
      { id: 't2', title: '任务二', desc: '', projectPath: sandbox },
    ],
  }, null, 2), 'utf8');
  const now = new Date().toISOString();
  jobs.set('j-run', { id: 'j-run', taskId: 't1', subId: 's1', title: '任务一', status: 'running', pid: process.pid, startedAt: now });
  jobs.set('j-pend', { id: 'j-pend', taskId: 't2', subId: 's2', title: '任务二', status: 'pending', startedAt: now });
  jobs.set('j-done', { id: 'j-done', taskId: 't1', subId: 's3', title: '任务一', status: 'done', startedAt: now, endedAt: now });

  try {
    const { call } = mount();
    const light = await call('/api/workbench/running-count');
    assert.equal(light.statusCode, 200);
    assert.equal(light.body.success, true);
    assert.equal(light.body.count, 2);
    assert.ok(Array.isArray(light.body.running));
    assert.equal(light.body.running.length, 2);
    // 轻量接口不塞大块内容
    assert.equal(light.body.instructions, undefined);
    assert.equal(light.body.activity, undefined);
    assert.equal(light.body.tasks, undefined);

    const orch = await call('/api/workbench/orchestrator');
    assert.equal(orch.statusCode, 200);
    assert.equal(light.body.count, orch.body.running.length, '口径必须与 /orchestrator 的 running.length 一致');
  } finally {
    jobs.delete('j-run');
    jobs.delete('j-pend');
    jobs.delete('j-done');
  }
});
