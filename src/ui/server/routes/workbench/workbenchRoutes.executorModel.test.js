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
// 路由级回归：POST /tasks/:id/run 与 POST /jobs/:id/continue 的「按执行器取派发设置里的模型」。
//
// 钉住的口径（与 executorModel.js 一致）：
//   1. 任务显式指定 task.model → 用它（不再看执行器配置）
//   2. 未指定 → 按本次解析出的执行器 id 查 ui.dispatchExecutorModels[executorId]，
//      命中且经 resolveModels 校验 → 用它并写回 task.model（任务详情可见）
//   3. 否则不写 task.model → runTask 的 opts.model 为 __cli_own__ 哨兵（跟随 CLI 自带模型）
//   4. 非法 / 不存在的模型名一律忽略回落，不报错、不 500
//
// 隔离策略同 taskRunner.thinking.test.js：import 之前把 USERPROFILE/HOME 指向 mkdtemp 沙箱，
// 并把 runTask 桩注入进去（不真的 spawn CLI）。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { mkdtempSync, writeFileSync, readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../../../..');

// ---- 环境隔离:必须在 import 工作台模块之前完成（paths.js 在加载时求值 os.homedir）----
const sandbox = mkdtempSync(path.join(os.tmpdir(), 'zen-wb-routes-model-'));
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
const { jobs, bus } = await import(
  pathToFileURL(path.join(projectRoot, 'src/ui/server/routes/workbench/jobStore.js')).href
);
const { FOLLOW_OWN_MODEL } = await import(
  pathToFileURL(path.join(projectRoot, 'src/ui/server/routes/workbench/executorGateway.js')).href
);

const MODELS = [
  { id: 'm1', name: 'DeepSeek Flash', model: 'deepseek-flash', baseURL: 'https://api.deepseek.com/v1' },
  { id: 'm2', name: 'GPT One', model: 'gpt-one', baseURL: 'https://api.openai.com/v1' },
  { id: 'm3', name: 'GPT Two', model: 'gpt-two', baseURL: 'https://api.openai.com/v1', isDefault: true },
];

/** 假 configManager：readRawConfigFile 与 loadConfig 都返回同一份配置 */
function makeConfigManager(overrides = {}) {
  const cfg = {
    models: MODELS,
    taskExecutor: 'claude',
    ui: {
      dispatchExecutorPriority: [],
      dispatchExecutorModels: {},
    },
    ...overrides,
  };
  return {
    readRawConfigFile: async () => cfg,
    loadConfig: async () => cfg,
    getRecentDirectories: async () => [],
  };
}

/** 假 express app：记录路由 → handler（最后一个参数才是 handler，前面可能有中间件） */
function makeApp() {
  const routes = new Map();
  const record = (method) => (route, ...handlers) => {
    routes.set(`${method} ${route}`, handlers[handlers.length - 1]);
  };
  return {
    routes,
    get: record('get'),
    post: record('post'),
    put: record('put'),
    delete: record('delete'),
  };
}

/** 假 res：asyncRoute 出错时走 res.status(code).json(...)，所以 status 要返回 this */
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

/** 装配路由，返回 { call(routeKey, req) } 与 runTask 调用记录 */
function mount(overrides = {}) {
  const app = makeApp();
  const launchCalls = [];
  registerWorkbenchRoutes({
    app,
    getCurrentProjectPath: () => sandbox,
    getProjectRoomId: () => 'room-test',
    io: null,
    configManager: makeConfigManager(overrides),
    getAiContextSnapshotter: () => null,
    runTask: async (task, sub, repoPath, branch, opts) => {
      launchCalls.push({ task, sub, repoPath, branch, opts });
      return 'done';
    },
  });
  const call = async (method, route, { params = {}, body = {}, query = {} } = {}) => {
    const handler = app.routes.get(`${method} ${route}`);
    assert.ok(handler, `路由未注册: ${method} ${route}`);
    const res = makeRes();
    await handler({ params, body, query, method: method.toUpperCase(), path: route }, res);
    return res;
  };
  return { call, launchCalls, app };
}

function writeTasks(tasks) {
  writeFileSync(TASKS_FILE, JSON.stringify({ tasks }, null, 2), 'utf8');
}

function readTasks() {
  return JSON.parse(readFileSync(TASKS_FILE, 'utf8')).tasks || [];
}

function collectTaskUpdates() {
  const events = [];
  const handler = (evt) => {
    if (evt && evt.event === 'task:update') events.push(evt.payload);
  };
  bus.on('event', handler);
  return { events, stop: () => bus.off('event', handler) };
}

// ── POST /api/workbench/tasks/:id/run ────────────────────────────────────

test('run: 无显式 model → 按 executor 取 dispatchExecutorModels，写回 task.model 并发布 task:update', async () => {
  writeTasks([{ id: 't1', title: '任务一', desc: '', projectPath: sandbox }]);
  const { call, launchCalls } = mount({
    ui: { dispatchExecutorPriority: [], dispatchExecutorModels: { opencode: 'gpt-two', claude: 'gpt-one' } },
  });
  const updates = collectTaskUpdates();
  try {
    const res = await call('post', '/api/workbench/tasks/:id/run', {
      params: { id: 't1' },
      body: { executor: 'opencode' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    // 写回任务并落盘
    const saved = readTasks().find(t => t.id === 't1');
    assert.equal(saved.model, 'gpt-two', '执行器配置命中时落到 task.model');
    assert.ok(saved.updatedAt, '写回时刷新 updatedAt');
    assert.ok(updates.events.some(t => t.id === 't1' && t.model === 'gpt-two'), '发布 task:update');
    // 传给执行入口的 opts
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].opts.executor, 'opencode');
    assert.equal(launchCalls[0].opts.model, 'gpt-two');
  } finally {
    updates.stop();
  }
});

test('run: 任务显式 task.model 优先于执行器配置', async () => {
  writeTasks([{ id: 't2', title: '任务二', desc: '', projectPath: sandbox, model: 'gpt-one' }]);
  const { call, launchCalls } = mount({
    ui: { dispatchExecutorPriority: [], dispatchExecutorModels: { opencode: 'gpt-two' } },
  });
  const res = await call('post', '/api/workbench/tasks/:id/run', {
    params: { id: 't2' },
    body: { executor: 'opencode' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(readTasks().find(t => t.id === 't2').model, 'gpt-one');
  assert.equal(launchCalls[0].opts.model, 'gpt-one');
});

test('run: 执行器配置了不存在的模型 → 忽略、按跟随 CLI 自带模型处理（opts.model 为哨兵），不报错', async () => {
  writeTasks([{ id: 't3', title: '任务三', desc: '', projectPath: sandbox }]);
  const { call, launchCalls } = mount({
    ui: { dispatchExecutorPriority: [], dispatchExecutorModels: { opencode: 'not-a-model' } },
  });
  const res = await call('post', '/api/workbench/tasks/:id/run', {
    params: { id: 't3' },
    body: { executor: 'opencode' },
  });
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.success, true);
  const saved = readTasks().find(t => t.id === 't3');
  assert.equal(saved.model, undefined, '非法模型不写 task.model');
  assert.equal(launchCalls[0].opts.model, FOLLOW_OWN_MODEL, '哨兵：不注入模型中心网关，走 CLI 自己的登录态');
  assert.equal(launchCalls[0].opts.executor, 'opencode');
});

test('run: 执行器没配模型 → 不写 task.model，opts.model 为跟随 CLI 自带模型哨兵', async () => {
  writeTasks([{ id: 't4', title: '任务四', desc: '', projectPath: sandbox }]);
  const { call, launchCalls } = mount({
    ui: { dispatchExecutorPriority: [], dispatchExecutorModels: { opencode: '' } },
  });
  const res = await call('post', '/api/workbench/tasks/:id/run', {
    params: { id: 't4' },
    body: { executor: 'claude' },
  });
  assert.equal(res.statusCode, 200);
  const saved = readTasks().find(t => t.id === 't4');
  assert.equal(saved.model, undefined);
  assert.equal(launchCalls[0].opts.model, FOLLOW_OWN_MODEL);
});

test('run: 任务不存在 → 404，不调用执行入口', async () => {
  writeTasks([]);
  const { call, launchCalls } = mount();
  const res = await call('post', '/api/workbench/tasks/:id/run', {
    params: { id: 'missing' },
    body: { executor: 'opencode' },
  });
  assert.equal(res.statusCode, 404);
  assert.equal(res.body.success, false);
  assert.equal(launchCalls.length, 0);
});

// ── POST /api/workbench/jobs/:id/continue ────────────────────────────────

function putDoneJob(id, agent = 'opencode', taskId = 'tc') {
  jobs.set(id, {
    id,
    taskId,
    subId: `${taskId}__simple`,
    title: '续接任务',
    status: 'done',
    agent,
    claudeSessionId: 'session-xyz',
    cwd: sandbox,
    worktree: null,
    endedAt: '2026-12-27T00:00:00.000Z',
  });
}

test('continue: 无显式 model → 按上一轮 executor 取 dispatchExecutorModels，写回 task.model 并传给执行入口', async () => {
  writeTasks([{ id: 'tc', title: '续接任务', desc: '', projectPath: sandbox }]);
  putDoneJob('j1', 'opencode');
  const { call, launchCalls } = mount({
    ui: { dispatchExecutorPriority: [], dispatchExecutorModels: { opencode: 'gpt-two', claude: 'gpt-one' } },
  });
  const updates = collectTaskUpdates();
  try {
    const res = await call('post', '/api/workbench/jobs/:id/continue', {
      params: { id: 'j1' },
      body: { userMessage: '继续' },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.success, true);
    const saved = readTasks().find(t => t.id === 'tc');
    assert.equal(saved.model, 'gpt-two');
    assert.ok(updates.events.some(t => t.id === 'tc' && t.model === 'gpt-two'));
    assert.equal(launchCalls.length, 1);
    assert.equal(launchCalls[0].opts.executor, 'opencode');
    assert.equal(launchCalls[0].opts.model, 'gpt-two');
    assert.equal(launchCalls[0].opts.resumeSessionId, 'session-xyz');
  } finally {
    updates.stop();
    jobs.delete('j1');
  }
});

test('continue: 任务显式 task.model 优先；非法执行器配置忽略回落', async () => {
  writeTasks([
    { id: 'tc2', title: '续接任务2', desc: '', projectPath: sandbox, model: 'gpt-one' },
    { id: 'tc3', title: '续接任务3', desc: '', projectPath: sandbox },
  ]);
  putDoneJob('j2', 'opencode', 'tc2');
  putDoneJob('j3', 'opencode', 'tc3');
  const { call, launchCalls } = mount({
    ui: { dispatchExecutorPriority: [], dispatchExecutorModels: { opencode: 'gpt-bad' } },
  });
  try {
    // 显式优先
    const r1 = await call('post', '/api/workbench/jobs/:id/continue', {
      params: { id: 'j2' },
      body: { userMessage: '继续' },
    });
    assert.equal(r1.statusCode, 200);
    assert.equal(launchCalls[0].opts.model, 'gpt-one');
    assert.equal(readTasks().find(t => t.id === 'tc2').model, 'gpt-one');

    // 非法执行器配置 → 回落「跟随 CLI 自带模型」
    const r2 = await call('post', '/api/workbench/jobs/:id/continue', {
      params: { id: 'j3' },
      body: { userMessage: '继续' },
    });
    assert.equal(r2.statusCode, 200);
    assert.equal(launchCalls[1].opts.model, FOLLOW_OWN_MODEL);
    assert.equal(readTasks().find(t => t.id === 'tc3').model, undefined);
  } finally {
    jobs.delete('j2');
    jobs.delete('j3');
  }
});
