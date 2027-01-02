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
// 路由级回归：任务删除的 draftOnly 条件。
// 自动丢弃只能按条件删「新建且从未填写过」的空白草稿；已有任务（即使被清空）
// 即便被这条路径命中也要拒绝，显式删除（不带 draftOnly）仍可删任意任务。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../../../..');

const sandbox = mkdtempSync(path.join(os.tmpdir(), 'zen-wb-routes-draft-'));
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

function writeTasks(tasks) {
  writeFileSync(TASKS_FILE, JSON.stringify({ tasks }, null, 2), 'utf8');
}

function readTasks() {
  return JSON.parse(readFileSync(TASKS_FILE, 'utf8')).tasks || [];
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
  const call = async (method, route, { params = {}, body = {}, query = {} } = {}) => {
    const handler = app.routes.get(`${method} ${route}`);
    assert.ok(handler, `路由未注册: ${method} ${route}`);
    const res = makeRes();
    await handler({ params, body, query, method: method.toUpperCase(), path: route }, res);
    return res;
  };
  return { call };
}

test('draftOnly 删除：已有任务被清空也拒绝，保留记录', async () => {
  writeTasks([
    { id: 'existing', title: '', desc: '', projectPath: sandbox },
  ]);
  const { call } = mount();
  const res = await call('delete', '/api/workbench/tasks/:id', {
    params: { id: 'existing' },
    query: { draftOnly: '1' },
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(readTasks().map(t => t.id), ['existing']);
});

test('draftOnly 删除：新建且从未填写的草稿允许自动丢弃', async () => {
  writeTasks([
    { id: 'draft-1', title: '', desc: '', draft: true, projectPath: sandbox },
  ]);
  const { call } = mount();
  const res = await call('delete', '/api/workbench/tasks/:id', {
    params: { id: 'draft-1' },
    query: { draftOnly: '1' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(readTasks().length, 0);
});

test('draftOnly 删除：填写过的草稿（已无 draft 标记）拒绝删除', async () => {
  writeTasks([
    { id: 'touched', title: '有内容', desc: '', projectPath: sandbox },
  ]);
  const { call } = mount();
  const res = await call('delete', '/api/workbench/tasks/:id', {
    params: { id: 'touched' },
    query: { draftOnly: 'true' },
  });
  assert.equal(res.statusCode, 409);
  assert.deepEqual(readTasks().map(t => t.id), ['touched']);
});

test('显式删除（不带 draftOnly）仍可删任意任务', async () => {
  writeTasks([
    { id: 'existing', title: '', desc: '', projectPath: sandbox },
  ]);
  const { call } = mount();
  const res = await call('delete', '/api/workbench/tasks/:id', {
    params: { id: 'existing' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(readTasks().length, 0);
});

test('新建空白任务带 draft 标记；保存非空内容后清除标记', async () => {
  writeTasks([]);
  const { call } = mount();
  const created = await call('post', '/api/workbench/tasks', {
    body: { title: '', desc: '' },
  });
  assert.equal(created.statusCode, 200);
  assert.equal(created.body.success, true);
  const id = created.body.task.id;
  assert.equal(created.body.task.draft, true);

  const updated = await call('post', '/api/workbench/tasks', {
    body: { id, title: '写好了', desc: '内容' },
  });
  assert.equal(updated.statusCode, 200);
  assert.equal(updated.body.task.draft, undefined);
  assert.equal(readTasks()[0].draft, undefined);
});
