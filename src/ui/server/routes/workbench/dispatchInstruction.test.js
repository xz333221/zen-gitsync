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

// 共用派发器的回归测试。
//
// 守的是 2026-09-28 这次改造立下的三条：
//   1. 派发只有**一份实现** —— HTTP 端点与内置智能体的 dispatch_task 工具都落到这里。
//      本文件直接测这份实现；两个入口各自的"取字段 / 压成字符串"由
//      agentRoutes.test.js 与 scripts/verify-workbench-agent-dispatch.mjs 覆盖。
//   2. 闸门语义不变：autoRun=false → 只建任务不执行。
//   3. 落点依据如实记录（explicit / mention / agent / default），
//      它是用户在活动流里回答"为什么派到这儿了"的唯一依据。
//
// 隔离：必须在 import 之前把 USERPROFILE/HOME 指向 mkdtemp 沙箱 ——
// dispatchInstruction.js 会经 shared.js 算出 tasks.json / orchestrator.json 的真实路径，
// 不隔离就是在用户真实的 ~/.zen-gitsync 上写任务（同 jobStore.test.js 的做法）。
//
// 执行入口用 runTask 注入口桩掉：真跑一次会 spawn 用户本机的 claude CLI。

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../../../..');

// ---- 环境隔离:必须在 import 之前完成 ----
const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zgs-dispatch-test-'));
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
const { createDispatcher, resolveExecutor } = await load('src/ui/server/routes/workbench/dispatchInstruction.js');
const { readOrchestrator, setDefaultPrompt } = await load('src/ui/server/routes/workbench/orchestratorStore.js');
const { readJson, TASKS_FILE, MAX_INSTRUCTION_CHARS } = await load('src/ui/server/routes/workbench/shared.js');
const { FOLLOW_OWN_MODEL } = await load('src/ui/server/routes/workbench/executorGateway.js');

// 两个项目目录：proj 是"选中/当前"的落点，other 用来证明显式指定优先于默认
const proj = path.join(fakeHome, 'proj-alpha');
const other = path.join(fakeHome, 'proj-beta');

/** 记录被派出去的执行（不真的 spawn 本地 CLI） */
const launched = [];

function makeDispatcher(overrides = {}) {
  return createDispatcher({
    configManager: {
      getRecentDirectories: async () => [proj, other],
      readRawConfigFile: async () => ({ models: [] }),
      // 全局默认执行器：默认测例里用 codex，好和"回落 claude"区分开
      loadConfig: async () => ({ taskExecutor: 'codex' }),
      ...overrides.configManager,
    },
    getCurrentProjectPath: () => proj,
    runTask: (...args) => { launched.push(args); return Promise.resolve(); },
  });
}

const readTasks = async () => (await readJson(TASKS_FILE, { tasks: [] })).tasks || [];

before(async () => {
  await fs.mkdir(proj, { recursive: true });
  await fs.mkdir(other, { recursive: true });
});

after(async () => {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await fs.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
});

test('派发建出一条任务，标题取首行、正文是整段指令', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const result = await dispatchInstruction({
    text: '给登录模块补错误处理\n第二行是细节',
    // 只建不跑：这一条测的是"任务长什么样"，不是执行
    autoRun: false,
  });

  assert.equal(result.ran, false);
  assert.equal(result.task.projectPath, proj);
  assert.equal(result.task.title, '给登录模块补错误处理');
  assert.equal(result.task.desc, '给登录模块补错误处理\n第二行是细节');
  assert.equal(result.task.status, 'todo');
  assert.equal(result.instruction.status, 'created');
  assert.equal(result.instruction.taskId, result.task.id);
  assert.equal(result.executor, null, '只建不跑时不该去解析执行器');

  const tasks = await readTasks();
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].id, result.task.id);
});

test('落点：显式指定优先于默认项目，并如实记进指令流水', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const result = await dispatchInstruction({
    text: '把 README 的安装步骤补齐',
    projectPath: other,
    autoRun: false,
  });
  assert.equal(result.task.projectPath, other);
  assert.equal(result.instruction.targetSource, 'explicit');
  assert.equal(result.target.path, other);
});

test('落点：没给目标时退到默认项目，依据记为 default', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const result = await dispatchInstruction({ text: '随便做点什么', autoRun: false });
  assert.equal(result.task.projectPath, proj);
  assert.equal(result.instruction.targetSource, 'default');
});

test('autoRun=true：交给执行入口，执行器按参数 > 配置默认解析', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const explicit = await dispatchInstruction({ text: '显式指定 opencode', autoRun: true, executor: 'opencode' });
  assert.equal(explicit.ran, true);
  assert.equal(explicit.executor, 'opencode');
  assert.equal(launched.length, 1);
  // 传给执行入口的是 (task, virtualSub, repoPath, branch, { executor, model })
  const [task, sub, repoPath, branch, opts] = launched[0];
  assert.equal(task.id, explicit.task.id);
  assert.equal(sub.id, `${explicit.task.id}__simple`, '一条任务 = 一次会话，运行载体的 id 仍是 __simple');
  assert.equal(sub.promptOverride, task.simpleOverride);
  assert.equal(repoPath, proj);
  assert.equal(branch, '');
  // worktree 三态随任务走:派发建的任务没拨过开关 = 'auto'(git 仓库自动进隔离)
  // model：没选模型 = 「跟随 CLI 自带模型」哨兵（执行入口凭它不注入模型中心网关）
  assert.deepEqual(opts, { executor: 'opencode', worktree: 'auto', model: FOLLOW_OWN_MODEL });

  // 不指定 → 配置里的全局默认（本例是 codex）
  const fallback = await dispatchInstruction({ text: '跟随全局默认', autoRun: true });
  assert.equal(fallback.executor, 'codex');

  // 非法值 → 回落 claude（resolveExecutor 的回落链）
  const bad = await dispatchInstruction({ text: '执行器写错了', autoRun: true, executor: 'not-a-cli' });
  assert.equal(bad.executor, 'codex', '非法值先归一到 undefined，再走配置默认');
  const { dispatchInstruction: noCfg } = createDispatcher({
    configManager: { getRecentDirectories: async () => [proj], readRawConfigFile: async () => ({ models: [] }) },
    getCurrentProjectPath: () => proj,
    runTask: () => Promise.resolve(),
  });
  const noCfgResult = await noCfg({ text: '连配置都读不到', autoRun: true });
  assert.equal(noCfgResult.executor, 'claude', '配置读不出来时回落 claude，而不是派发失败');
});

test('model：合法模型写进 task 并进 launch opts；不传 / 非法值不写字段', async () => {
  const models = [{ id: 'm1', name: 'Model One', model: 'gpt-one', baseURL: 'https://x', apiKey: 'k' }];
  const { dispatchInstruction } = makeDispatcher({
    configManager: { readRawConfigFile: async () => ({ models }) },
  });

  // 合法模型：写进 task.model，launch opts 也带上
  const withModel = await dispatchInstruction({ text: '指定模型', autoRun: true, executor: 'opencode', model: 'gpt-one' });
  assert.equal(withModel.task.model, 'gpt-one');
  {
    const [, , , , opts] = launched[launched.length - 1];
    assert.equal(opts.model, 'gpt-one');
    assert.equal(opts.executor, 'opencode');
  }
  const saved = (await readTasks()).find(t => t.id === withModel.task.id);
  assert.equal(saved.model, 'gpt-one');

  // 不传：任务上不写字段（不是空串）；launch opts 带「跟随 CLI 自带模型」哨兵
  const without = await dispatchInstruction({ text: '不指定模型', autoRun: true });
  assert.equal(Object.prototype.hasOwnProperty.call(without.task, 'model'), false);
  const [, , , , noOpts] = launched[launched.length - 1];
  assert.equal(noOpts.model, FOLLOW_OWN_MODEL, '没选模型 → 哨兵：执行入口不注入模型中心网关');

  // 空串：同样当没指定
  const empty = await dispatchInstruction({ text: '空模型', autoRun: false, model: '   ' });
  assert.equal(Object.prototype.hasOwnProperty.call(empty.task, 'model'), false);

  // 非法值：不落盘、不报错，launch 退回「跟随 CLI 自带模型」
  const bad = await dispatchInstruction({ text: '非法模型', autoRun: true, model: 'not-configured' });
  assert.equal(bad.ran, true);
  assert.equal(Object.prototype.hasOwnProperty.call(bad.task, 'model'), false);
  const [, , , , badOpts] = launched[launched.length - 1];
  assert.equal(badOpts.model, FOLLOW_OWN_MODEL);
});

test('model：不传时按解析出的执行器取派发设置里配的模型；显式 > 执行器配置 > 默认', async () => {
  const models = [
    { id: 'm1', name: 'Model One', model: 'gpt-one', baseURL: 'https://x', apiKey: 'k' },
    { id: 'm2', name: 'Model Two', model: 'gpt-two', baseURL: 'https://y', apiKey: 'k' },
  ];
  const cfg = {
    models,
    // 全局默认执行器 codex，但优先级列表第一是 opencode（已安装）
    taskExecutor: 'codex',
    ui: {
      dispatchExecutorPriority: ['opencode', 'codex'],
      dispatchExecutorModels: { opencode: 'gpt-two', codex: 'gpt-one', claude: 'gpt-404' },
    },
  };
  const { dispatchInstruction } = makeDispatcher({
    configManager: {
      readRawConfigFile: async () => cfg,
      loadConfig: async () => cfg,
      getRecentDirectories: async () => [proj, other],
    },
    executorProbe: async () => ({ opencode: true, codex: true, claude: true }),
  });

  // 不传 model、不传 executor → 这次实际解析出的执行器是 opencode → 用它的配置 gpt-two
  const byExecutor = await dispatchInstruction({ text: '用执行器配置的模型', autoRun: true });
  assert.equal(byExecutor.executor, 'opencode');
  assert.equal(byExecutor.task.model, 'gpt-two');
  {
    const [, , , , opts] = launched[launched.length - 1];
    assert.equal(opts.model, 'gpt-two');
    assert.equal(opts.executor, 'opencode');
  }
  const savedByExecutor = (await readTasks()).find(t => t.id === byExecutor.task.id);
  assert.equal(savedByExecutor.model, 'gpt-two', '执行器配置的模型要落到 task.model（任务详情可见）');

  // 显式指定优先于执行器配置
  const explicit = await dispatchInstruction({ text: '显式优先', autoRun: true, model: 'gpt-one' });
  assert.equal(explicit.task.model, 'gpt-one');
  {
    const [, , , , opts] = launched[launched.length - 1];
    assert.equal(opts.model, 'gpt-one');
  }

  // 执行器配置的模型不存在（claude → gpt-404）→ 忽略、按「跟随 CLI 自带模型」处理，不写 task.model，不报错
  const badExecutorModel = await dispatchInstruction({ text: '执行器配了坏模型', autoRun: true, executor: 'claude' });
  assert.equal(badExecutorModel.ran, true);
  assert.equal(Object.prototype.hasOwnProperty.call(badExecutorModel.task, 'model'), false);
  {
    const [, , , , opts] = launched[launched.length - 1];
    assert.equal(opts.model, FOLLOW_OWN_MODEL);
  }

  // 只建不跑（autoRun=false）：执行器还没解析，不按未解析/显式传入的执行器写模型
  const notRunWithExecutor = await dispatchInstruction({ text: '只建不跑但传了执行器', autoRun: false, executor: 'opencode' });
  assert.equal(Object.prototype.hasOwnProperty.call(notRunWithExecutor.task, 'model'), false,
    'autoRun=false 时执行器尚未解析，不该按请求里的 executor 落模型（点执行时会再补）');
  // autoRun=false + 显式 model 仍然写入
  const notRunExplicit = await dispatchInstruction({ text: '只建不跑但显式指定模型', autoRun: false, model: 'gpt-one' });
  assert.equal(notRunExplicit.task.model, 'gpt-one');
});

test('worktree 全局总开关关闭：派发执行不进隔离（auto 任务也直接落主工作区）', async () => {
  // 总开关在 config.json 的 worktreeIsolation（默认开）；关闭后任务上的三态开关失效
  const { dispatchInstruction } = makeDispatcher({
    configManager: { loadConfig: async () => ({ taskExecutor: 'codex', worktreeIsolation: false }) },
  });
  const result = await dispatchInstruction({ text: '总开关关了', autoRun: true });
  assert.equal(result.ran, true);
  const [, , , , opts] = launched[launched.length - 1];
  assert.equal(opts.worktree, false, '总开关关 = 一律不进 worktree，哪怕任务是默认的 auto');
});

test('预设提示词按落点项目解析并抄进任务；显式关掉时不带', async () => {
  await setDefaultPrompt('派发时先跑一遍 lint');
  try {
    const { dispatchInstruction } = makeDispatcher();
    const withPrompt = await dispatchInstruction({ text: '带预设提示词', autoRun: false });
    assert.match(withPrompt.task.simpleOverride, /先跑一遍 lint/);
    assert.equal(withPrompt.instruction.promptSource !== '', true);
    // 分段快照：任务详情「提示词」区只读拆两段展示用（执行仍只认 simpleOverride）
    assert.deepEqual(withPrompt.task.promptParts, { global: '派发时先跑一遍 lint', project: '' });

    const without = await dispatchInstruction({ text: '这次不带', autoRun: false, useDefaultPrompt: false });
    assert.equal(without.task.simpleOverride, '');
    assert.equal(without.task.promptParts, undefined);
    assert.equal(without.instruction.promptSource, '');
  } finally {
    await setDefaultPrompt('');
  }
});

test('空指令 / 超长指令一律 400，不留下任务', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const before = (await readTasks()).length;
  await assert.rejects(() => dispatchInstruction({ text: '   ' }), err => err.statusCode === 400 && /指令内容不能为空/.test(err.message));
  // 用常量而不是写死数字：上限放宽过（4000 → 100000），钉死的用例会在放宽那天
  // 悄悄变成"检查 4001 字"——它照样通过，却再也不测真正那道闸门了。
  await assert.rejects(
    () => dispatchInstruction({ text: 'x'.repeat(MAX_INSTRUCTION_CHARS + 1) }),
    err => err.statusCode === 400 && /指令过长/.test(err.message),
  );
  assert.equal((await readTasks()).length, before);
});

test('刚好卡在上限的指令放行（闸门是 >，不是 >=）', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const result = await dispatchInstruction({
    text: 'x'.repeat(MAX_INSTRUCTION_CHARS),
    autoRun: false,
  });
  // 整段正文原样落进任务：截断发生在"下发预览"那一层，不在派发这一层
  assert.equal(result.task.desc.length, MAX_INSTRUCTION_CHARS);
});

test('指令正文原样进任务，不被悄悄截断', async () => {
  const { dispatchInstruction } = makeDispatcher();
  // 2026-09-29：用户粘一整段报错日志被 400 挡回来。除了放宽上限，还要钉住
  // "整段进 desc" —— 因为 dispatchInstruction 是唯一拿得到原文的地方，
  // 一旦这里截了，任务执行时模型看到的就是半截需求，而界面毫无异样。
  const long = Array.from({ length: 3000 }, (_, i) => `第 ${i} 行：原始需求内容`).join('\n');
  assert.ok(long.length > 20000 && long.length < MAX_INSTRUCTION_CHARS);
  const result = await dispatchInstruction({ text: long, autoRun: false });
  assert.equal(result.task.desc, long);
  assert.equal(result.instruction.text, long, '指令流水那份也存完整原文（截断只发生在 5s 轮询下发时）');
});

test('目标目录不存在：记一条 rejected 流水再抛 400', async () => {
  const { dispatchInstruction } = makeDispatcher();
  const missing = path.join(fakeHome, 'not-created-yet');
  await assert.rejects(
    () => dispatchInstruction({ text: '派到一个不存在的目录', projectPath: missing, autoRun: false }),
    err => err.statusCode === 400 && /项目目录不存在/.test(err.message),
  );
  const state = await readOrchestrator();
  const rejected = state.instructions.filter(i => i.status === 'rejected');
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason, '项目目录不存在');
  assert.equal(rejected[0].projectPath, missing);
});

test('resolveExecutor：显式 > 配置默认 > claude', async () => {
  assert.equal(await resolveExecutor('opencode', null), 'opencode');
  assert.equal(await resolveExecutor('', { loadConfig: async () => ({ taskExecutor: 'codex' }) }), 'codex');
  assert.equal(await resolveExecutor('', { loadConfig: async () => ({ taskExecutor: 'nope' }) }), 'claude');
  assert.equal(await resolveExecutor('', { loadConfig: async () => { throw new Error('读盘炸了'); } }), 'claude');
});

test('wakeSessionId：真开跑才发 dispatch:wake 事件（外部引擎派发完成后唤醒来源会话）', async () => {
  const { bus } = await load('src/ui/server/routes/workbench/jobStore.js');
  const events = [];
  const onEvent = (e) => { if (e?.event === 'dispatch:wake') events.push(e.payload); };
  bus.on('event', onEvent);
  try {
    const dispatch = makeDispatcher();
    const res = await dispatch.dispatchInstruction({ text: '外部引擎派活', autoRun: true, wakeSessionId: 'ag-test-1' });
    assert.equal(res.ran, true);
    assert.equal(events.length, 1);
    assert.equal(events[0].taskId, res.task.id);
    assert.equal(events[0].sessionId, 'ag-test-1');
    assert.equal(events[0].taskTitle, res.task.title);

    // 只建不跑：不登记唤醒（用户自己点执行时人就在旁边看着）
    events.length = 0;
    const res2 = await dispatch.dispatchInstruction({ text: '只建不跑', autoRun: false, wakeSessionId: 'ag-test-1' });
    assert.equal(res2.ran, false);
    assert.equal(events.length, 0);
  } finally {
    bus.off('event', onEvent);
  }
});
