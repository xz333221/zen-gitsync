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
// 服务端「按优先级链挑执行器」解析 + 无人值守派发默认值 + 派发器接入的回归测试。
//
// 守的 bug（2026-12-26）：唤醒轮 / 定时任务 / MCP 派发在未显式指定 executor 时
// 绕过 ui.dispatchExecutorPriority，直接回落到 config.taskExecutor（本机 claude 未装
// → spawn claude.exe ENOENT）。这里钉住：
//   1. 合法 id / 非法值 / 去重 / 保序；
//   2. 跳过未安装的执行器；全不可用 → taskExecutor → claude；
//   3. 优先级生效时模型自选的 executor 让位；优先级为空保持原行为；
//   4. 派发器未显式传 executor 时也走优先级链，显式传了仍以显式为准。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const projectRoot = path.resolve(import.meta.dirname, '../../../../..');

// ---- 环境隔离:必须在 import 之前完成（派发器会用到 tasks.json 等路径）----
const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zgs-executor-priority-'));
const savedEnv = {
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  HOMEDRIVE: process.env.HOMEDRIVE,
  HOMEPATH: process.env.HOMEPATH,
};
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const load = p => import(pathToFileURL(path.join(projectRoot, p)).href);
const {
  normalizeExecutorPriority,
  pickByPriority,
  availabilityFromToolsStatus,
  resolvePriorityExecutor,
  resolveUnattendedDispatchDefaults,
} = await load('src/ui/server/routes/workbench/executorPriority.js');
const { createDispatcher, resolveExecutor } = await load('src/ui/server/routes/workbench/dispatchInstruction.js');
const { runDispatchTask, createUnattendedDispatchTask } = await load('src/ui/server/routes/workbench/agentRoutes.js');

const proj = path.join(fakeHome, 'proj-priority');

before(async () => {
  await fs.mkdir(proj, { recursive: true });
});

after(async () => {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await fs.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
});

test('normalizeExecutorPriority：合法 id、过滤非法、去重、保持原顺序', () => {
  assert.deepEqual(
    normalizeExecutorPriority(['qoder', 'nope', 'codebuddy', 'qoder', 42, '', 'claude', 'CLAUDE']),
    ['qoder', 'codebuddy', 'claude'],
    '非法项过滤、重复项去重、顺序不变（CLAUDE 不是合法 id）',
  );
  assert.deepEqual(normalizeExecutorPriority([]), []);
  assert.deepEqual(normalizeExecutorPriority(undefined), []);
  assert.deepEqual(normalizeExecutorPriority('claude'), []);
  assert.deepEqual(
    normalizeExecutorPriority(['pi', 'codex', 'claude', 'pi']),
    ['pi', 'codex', 'claude'],
  );
});

test('pickByPriority：按顺序挑第一个已安装的，全不可用回落 fallback', () => {
  assert.equal(
    pickByPriority(['qoder', 'codebuddy', 'claude'], { qoder: false, codebuddy: true, claude: true }, 'claude'),
    'codebuddy',
  );
  assert.equal(
    pickByPriority(['qoder', 'codebuddy'], { claude: true }, 'claude'),
    'claude',
  );
  assert.equal(pickByPriority([], { claude: true }, 'codex'), 'codex');
});

test('availabilityFromToolsStatus：只认布尔 true，覆盖全部合法执行器 id', () => {
  const availability = availabilityFromToolsStatus({ claude: true, codebuddy: 'yes', codex: 1, qoder: true });
  assert.equal(availability.claude, true);
  assert.equal(availability.codebuddy, false);
  assert.equal(availability.codex, false);
  assert.equal(availability.qoder, true);
  assert.equal(Object.keys(availability).length, 9);
});

const cfgWith = (cfg) => ({ loadConfig: async () => cfg });

test('resolvePriorityExecutor：跳过未安装的，选优先级链上第一个已安装执行器', async () => {
  const result = await resolvePriorityExecutor({
    configManager: cfgWith({
      taskExecutor: 'claude',
      ui: { dispatchExecutorPriority: ['claude', 'codebuddy', 'qoder'] },
    }),
    probe: async () => ({ claude: false, codebuddy: true, qoder: true }),
  });
  assert.deepEqual(result, { executor: 'codebuddy', priorityActive: true });
});

test('resolvePriorityExecutor：优先级全不可用时回落 taskExecutor，再回落 claude', async () => {
  const fallback = await resolvePriorityExecutor({
    configManager: cfgWith({
      taskExecutor: 'codex',
      ui: { dispatchExecutorPriority: ['claude', 'codebuddy'] },
    }),
    probe: async () => ({ claude: false, codebuddy: false }),
  });
  assert.deepEqual(fallback, { executor: 'codex', priorityActive: true });

  const claude = await resolvePriorityExecutor({
    configManager: cfgWith({
      taskExecutor: 'not-a-cli',
      ui: { dispatchExecutorPriority: ['claude', 'codebuddy'] },
    }),
    probe: async () => ({}),
  });
  assert.deepEqual(claude, { executor: 'claude', priorityActive: true });
});

test('resolvePriorityExecutor：优先级为空（或全是非法值）时不探测，直接回落 taskExecutor / claude', async () => {
  let probed = 0;
  const probe = async () => { probed += 1; return { codebuddy: true }; };

  const inactive = await resolvePriorityExecutor({
    configManager: cfgWith({ taskExecutor: 'pi', ui: { dispatchExecutorPriority: [] } }),
    probe,
  });
  assert.deepEqual(inactive, { executor: 'pi', priorityActive: false });

  const dirty = await resolvePriorityExecutor({
    configManager: cfgWith({ taskExecutor: 'pi', ui: { dispatchExecutorPriority: ['nope', 123] } }),
    probe,
  });
  assert.deepEqual(dirty, { executor: 'pi', priorityActive: false });
  assert.equal(probed, 0, '优先级为空不该触发可用性探测');

  const broken = await resolvePriorityExecutor({
    configManager: { loadConfig: async () => { throw new Error('读盘炸了'); } },
    probe,
  });
  assert.deepEqual(broken, { executor: 'claude', priorityActive: false });
  assert.equal(probed, 0);

  const rawOnly = await resolvePriorityExecutor({
    configManager: {
      readRawConfigFile: async () => ({
        taskExecutor: 'codex',
        ui: { dispatchExecutorPriority: ['codebuddy'] },
      }),
    },
    probe: async () => ({ codebuddy: true }),
  });
  assert.deepEqual(rawOnly, { executor: 'codebuddy', priorityActive: true });
});

test('resolveUnattendedDispatchDefaults：优先级非空 → forceExecutor；为空 → 保持原行为', async () => {
  const active = await resolveUnattendedDispatchDefaults({
    configManager: cfgWith({
      taskExecutor: 'claude',
      ui: { dispatchExecutorPriority: ['claude', 'codebuddy'] },
    }),
    probe: async () => ({ claude: false, codebuddy: true }),
  });
  assert.deepEqual(active, { executor: 'codebuddy', useDefaultPrompt: true, forceExecutor: true });

  const inactive = await resolveUnattendedDispatchDefaults({
    configManager: cfgWith({ taskExecutor: 'codex', ui: { dispatchExecutorPriority: [] } }),
    probe: async () => ({ codebuddy: true }),
  });
  assert.deepEqual(inactive, { executor: '', useDefaultPrompt: true, forceExecutor: false });
});

const makeDispatchStub = (captured) => async (payload) => {
  captured.push(payload);
  return {
    task: { id: 't1', title: 'T' },
    target: { name: 'proj', path: proj, source: 'default' },
    instruction: { reason: '' },
    ran: true,
    executor: payload.executor || '',
  };
};

test('唤醒轮 / 定时任务 dispatchTask：优先级生效时跳过未安装执行器，模型自选 executor 让位', async () => {
  const configManager = cfgWith({
    taskExecutor: 'claude',
    ui: { dispatchExecutorPriority: ['claude', 'codebuddy'] },
  });
  const probe = async () => ({ claude: false, codebuddy: true });
  const captured = [];
  const dispatch = makeDispatchStub(captured);

  // 唤醒轮：模型自己传了 executor（claude 未安装），优先级生效时必须让位给 codebuddy
  const wakeDispatchTask = createUnattendedDispatchTask({ dispatch, configManager, probe });
  await wakeDispatchTask({ text: '唤醒轮派活', executor: 'claude' });
  assert.equal(captured[0].executor, 'codebuddy', '唤醒轮应跟随优先级并跳过未安装的 claude');

  // 定时任务：模型没传 executor，同样按优先级链选 codebuddy
  const scheduleDispatchTask = createUnattendedDispatchTask({ dispatch, configManager, probe });
  await scheduleDispatchTask({ text: '定时任务派活' });
  assert.equal(captured[1].executor, 'codebuddy', '定时任务应跟随优先级链');

  // resolveExecutor 直调同一口径（用于 orchestrator/dispatch 未显式传 executor 的场景）
  assert.equal(await resolveExecutor('', configManager, { probe }), 'codebuddy');
});

test('优先级为空时行为不变：模型自选 executor 照常生效，没传则交给默认解析', async () => {
  const configManager = cfgWith({ taskExecutor: 'codex', ui: { dispatchExecutorPriority: [] } });
  const captured = [];
  const dispatch = makeDispatchStub(captured);
  const task = createUnattendedDispatchTask({
    dispatch,
    configManager,
    probe: async () => ({ codebuddy: true }),
  });

  await task({ text: '模型指定 pi', executor: 'pi' });
  assert.equal(captured[0].executor, 'pi');

  await task({ text: '模型没指定' });
  assert.equal(captured[1].executor, '', '优先级为空时留给 dispatchInstruction 回落 taskExecutor');
});

test('runDispatchTask：forceExecutor 决定是否忽略模型自选 executor', async () => {
  const captured = [];
  const dispatch = makeDispatchStub(captured);

  await runDispatchTask({
    dispatch,
    payload: { text: 'A', executor: 'claude' },
    defaults: { executor: 'codebuddy', useDefaultPrompt: true, forceExecutor: true },
  });
  assert.equal(captured[0].executor, 'codebuddy');

  await runDispatchTask({
    dispatch,
    payload: { text: 'B', executor: 'pi' },
    defaults: { executor: '', useDefaultPrompt: true, forceExecutor: false },
  });
  assert.equal(captured[1].executor, 'pi');
});

test('dispatchInstruction（orchestrator/dispatch 与 MCP 同入口）：未显式传 executor 走优先级，显式传了以显式为准', async () => {
  const launched = [];
  const manager = {
    getRecentDirectories: async () => [proj],
    readRawConfigFile: async () => ({ models: [] }),
    loadConfig: async () => ({
      taskExecutor: 'claude',
      worktreeIsolation: false,
      ui: { dispatchExecutorPriority: ['claude', 'codebuddy'] },
    }),
  };
  const { dispatchInstruction } = createDispatcher({
    configManager: manager,
    getCurrentProjectPath: () => proj,
    runTask: (...args) => { launched.push(args); return Promise.resolve(); },
    executorProbe: async () => ({ claude: false, codebuddy: true }),
  });

  // 外部引擎经 MCP workbench_dispatch 不传 executor → 不应静默走未安装的 taskExecutor(claude)
  const auto = await dispatchInstruction({ text: '不传 executor 的派发', projectPath: proj, autoRun: true });
  assert.equal(auto.executor, 'codebuddy');
  assert.equal(launched[0][4].executor, 'codebuddy');

  // 人工控制台已按优先级算好 dispatchExecutor 并显式放进请求 → 以显式为准
  const explicit = await dispatchInstruction({ text: '显式传 executor 的派发', projectPath: proj, autoRun: true, executor: 'qoder' });
  assert.equal(explicit.executor, 'qoder');
  assert.equal(launched[1][4].executor, 'qoder');
});
