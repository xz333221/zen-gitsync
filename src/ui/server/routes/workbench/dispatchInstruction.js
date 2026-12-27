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
// 「派发一条指令」的**唯一实现**。
//
// 两个入口共用它，刻意不各写一份：
//   1. POST /api/workbench/orchestrator/dispatch —— 人在主 Agent 控制台敲的指令；
//   2. 内置智能体的 dispatch_task 工具        —— g ai 自己派出去的活
//      （见 cli/ai/tools.js 的 toolDispatchTask 与 routes/workbench/agentRoutes.js 的 ctx 注入）。
//
// 为什么必须共用：这条链路里全是"口径"——落点怎么判、预设提示词附加哪一级、
// 指令流水记什么、执行器怎么回落、附件从暂存区怎么搬。两份实现分叉的失效方式是
// 「不报错，只是 prompt 里少一段 / 落点不一样」，只能靠人眼比对才发现 —— 与
// agentParity.test.js 里钉的那几条（提示词四处、路径归一三处）同一类坑。
//
// 依赖全部走形参或独立模块（configManager / getCurrentProjectPath 由调用方注入），
// 所以本文件不 import index.js —— 那条边一旦建立就是循环依赖。

import fsp from 'node:fs/promises';
import { HttpError } from '../../utils/asyncRoute.js';
import {
  logger,
  readJson,
  writeJson,
  nowIso,
  genId,
  TASKS_FILE,
  MAX_INSTRUCTION_CHARS,
} from './shared.js';
import { claimStagedAttachments } from './attachmentUtils.js';
import { readOrchestrator, resolveDispatchPrompt, appendInstruction } from './orchestratorStore.js';
import { buildProjectEntries } from './projectRegistry.js';
import { resolveInstructionTarget } from './targetResolver.js';
import { runSingleSubtask } from './taskRunner.js';
import { worktreeIsolationEnabled } from './worktreeOps.js';
// resolveModels 是运行期取模型的唯一入口（内置默认模型不落盘，直读 raw.models
// 会判成"未配置模型"），见 config.js 的同名函数
import { normalizeTaskExecutor as normalizeExecutorId, resolveModels } from '../../../../config.js';
import { publish } from './jobStore.js';
import { resolvePriorityExecutor } from './executorPriority.js';

/**
 * 解析本次执行用哪个执行器：
 *   1. 显式指定（requested）优先 —— 人工控制台已按优先级算好 dispatchExecutor 放进请求；
 *   2. 未显式指定 → 按 config 的 ui.dispatchExecutorPriority 挑第一个已安装的
 *      （可用性复用 /api/check-tools 的探测，30s 缓存）；优先级为空或全不可用 →
 *      回落 config.taskExecutor → 最后 'claude'。
 * 配置读失败一律回落 'claude' —— 执行器选不出来不该挡住任务本身能跑。
 *
 * ⚠️ 两个 normalizeTaskExecutor **同名但语义相反**，这里必须用 config.js 那个：
 *   · config.js      ：非法 / 缺省返回 **null**（给"?? 回落"用），本函数要的就是它；
 *   · taskRunner.js  ：非法 / 缺省返回 **'claude'**（给"永远给得出一个值"用），
 *                      taskRunner 自己是执行入口，必须拿到可 spawn 的名字。
 *   2026-09-28 修：此前本函数用的是 taskRunner 那版，于是 `explicit` 恒为真值 →
 *   **下面读配置那一段从来没被执行过**，"设置里的全局默认执行器"永远不会生效，
 *   每次悄悄用 claude。表现和注释里担心的 ReferenceError 一模一样，但成因是重名，
 *   所以两处名字都保留（各自都是对的），只在导入时改名区分。
 *
 * ⚠️ `configManager` **必须从参数传进来**：这个模块是模块作用域，而 configManager
 * 由调用方注入 —— 直接引用会抛 ReferenceError，被下面这个 try 吞掉，表现为同一种
 * "默认执行器不生效"。以后往这个函数里加依赖，一律走形参。
 */
export async function resolveExecutor(requested, configManager, { probe } = {}) {
  const explicit = normalizeExecutorId(requested);
  if (explicit) return explicit;
  const { executor } = await resolvePriorityExecutor({ configManager, probe });
  return executor;
}

/**
 * 建一个派发器。configManager / getCurrentProjectPath 是这条链路上唯二来自装配层的
 * 依赖（前者读全局默认执行器，后者是落点解析的最后兜底），其余全在独立模块里。
 *
 * @param {Object} deps
 * @param {Object} [deps.configManager]
 * @param {() => string} [deps.getCurrentProjectPath]
 * @param {(task: object, sub: object, repoPath: string, branch: string, opts: object) => Promise<any>} [deps.runTask]
 *        执行入口。**只为测试留的注入口**（与 aiContext 的 snapshotter、remoteRepos 的
 *        *Impl 同一套做法）：单测里真跑一次就会 spawn 用户本机真实的 claude CLI，
 *        既有额度消耗又不可复现。生产不传，走 taskRunner.runSingleSubtask。
 */
export function createDispatcher({ configManager, getCurrentProjectPath, runTask, executorProbe } = {}) {
  const launch = typeof runTask === 'function' ? runTask : runSingleSubtask;
  /**
   * 派发一条指令：落到某个项目下建一个任务，视闸门决定是否立刻执行。
   *
   * @param {Object} payload
   * @param {string} payload.text                指令正文（会原样成为该任务的 prompt）
   * @param {string} [payload.projectPath]       显式指定的落点；缺省交给 targetResolver 判断
   * @param {boolean} [payload.autoRun]          默认 true；false = 只建任务不执行
   * @param {boolean} [payload.useDefaultPrompt] 默认 true；false = 本次不附加预设提示词
   * @param {string} [payload.executor]          claude | opencode | codex | codebuddy | pi | codearts | qoder | mcode | dsh；缺省走配置默认
   * @param {string} [payload.model]             模型中心里配置的模型名（m.model）；不传 / 空 =
   *        不写这个字段，执行时回落默认模型。传了但不在已配置模型列表里也当没指定。
   * @param {boolean} [payload.imageText]        本次派发是否把图片先转成文字描述。
   *        不传 = 不记（执行时按执行器兜底：codearts 开、别家关，见 taskRunner 的
   *        shouldDescribeImages）。显式传 true/false 会记在任务上，重跑沿用。
   * @param {Array} [payload.attachments]        暂存区附件记录 [{ id, ext, originalName }]
   * @returns {Promise<{task: object, instruction: object, ran: boolean, target: object}>}
   */
  async function dispatchInstruction(payload = {}) {
    const text = typeof payload.text === 'string' ? payload.text.trim() : '';
    if (!text) throw new HttpError(400, '指令内容不能为空');
    // 上限来自 shared.js，不在这里写死数字：写死过一次（4000），前端提示、
    // 工具描述、这条校验各说各的，改的时候漏一处就变成"界面说能发、后端说不能"。
    if (text.length > MAX_INSTRUCTION_CHARS) {
      throw new HttpError(400, `指令过长（上限 ${MAX_INSTRUCTION_CHARS} 字）`);
    }

    const fallbackPath = typeof getCurrentProjectPath === 'function' ? getCurrentProjectPath() : '';
    const bodyPath = typeof payload.projectPath === 'string' ? payload.projectPath.trim() : '';

    // 先把任务与项目清单读出来：解析落点要用它们。
    // 清单复用 buildProjectEntries（与看板 / 运行环境上下文同一套口径），
    // 刻意**不走** listProjects —— 那会 spawn git，派发不值得为它多等一轮。
    const data = await readJson(TASKS_FILE, { tasks: [] });
    const tasks = data.tasks || [];

    let recentDirs = [];
    try {
      if (configManager && typeof configManager.getRecentDirectories === 'function') {
        recentDirs = (await configManager.getRecentDirectories()) || [];
      }
    } catch (err) {
      logger.warn('[workbench] 派发时读取最近目录失败，落点解析退化为仅按任务路径:', err.message);
    }

    const target = await resolveInstructionTarget({
      text,
      projects: buildProjectEntries({ recentDirs, tasks }),
      explicitPath: bodyPath,
      defaultPath: fallbackPath,
      // 懒取模型：只有「指令里没点名、也没被显式指定」时才会真的读 config 去问模型
      getModel: async () => {
        if (!configManager) return null;
        const rawConfig = await configManager.readRawConfigFile();
        const models = resolveModels(rawConfig);
        return models.find(m => m.isDefault) || models[0] || null;
      },
      onAgentError: (err) => {
        logger.warn('[workbench] 主 Agent 判断指令落点失败，退到默认项目:', err.message);
      },
    });

    const targetPath = target.path;
    if (!targetPath) {
      throw new HttpError(400, '没能识别出目标项目，也没有默认项目可用 —— 先在左侧打开或选一个项目');
    }

    // 目标目录必须真的存在：跑在不存在的工作区上只会拿到一堆无意义的报错
    let stat = null;
    try { stat = await fsp.stat(targetPath); } catch { /* 下面统一报错 */ }
    if (!stat || !stat.isDirectory()) {
      const rejected = await appendInstruction({
        text,
        projectPath: targetPath,
        status: 'rejected',
        reason: '项目目录不存在',
        targetSource: target.source,
      });
      publish('orchestrator:instruction', rejected);
      throw new HttpError(400, `项目目录不存在：${targetPath}`);
    }

    const autoRun = payload.autoRun !== false;
    const orchestratorState = await readOrchestrator();

    // 预设提示词按**落点项目**解析：全局那条对所有项目生效，项目级那条只在这个项目追加。
    // useDefaultPrompt=false 是"这一次不附加" —— 全局提示词若没法单次关掉，
    // 偶尔发一条纯指令就得先去设置里把它删了，再粘回来。
    const dispatchPrompt = payload.useDefaultPrompt === false
      ? { text: '', source: '' }
      : resolveDispatchPrompt(orchestratorState, targetPath);

    // tasks / data 已在上面读好（落点解析要用），这里不再重复读一遍
    const now = nowIso();
    const taskId = genId();

    // 附件从暂存区搬进任务自己的目录（`_task-{id}/`），这样删除任务时会被一并清掉。
    // 校验与搬运都在 claimStagedAttachments 里 —— 看板「新建任务」弹窗走的是同一个函数，
    // 两份实现分叉的表现是"不报错，只是其中一条路建出来的任务丢了附件"。
    const attachments = await claimStagedAttachments(payload.attachments, taskId, now);

    // 模型：只认模型中心已配置列表里的 m.model。非法 / 空一律当没指定 ——
    // 不落盘、不报错（调用方写错了模型名不该让整条任务派不出去），执行时回落默认模型。
    // 取值必须走 resolveModels（内置默认模型不落盘，直读 raw.models 会误判为未配置）。
    let model = '';
    const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : '';
    if (requestedModel && configManager && typeof configManager.readRawConfigFile === 'function') {
      try {
        const rawConfig = await configManager.readRawConfigFile();
        const hit = resolveModels(rawConfig).find(m => m && m.model === requestedModel);
        if (hit) model = requestedModel;
        else logger.warn(`[workbench] 派发指定的模型不在模型中心配置列表中，按默认模型处理: ${requestedModel}`);
      } catch (err) {
        logger.warn('[workbench] 派发时校验模型失败，按默认模型处理:', err?.message || err);
      }
    }

    const task = {
      id: taskId,
      // 标题取指令首行并截断：看板卡片只占一行，整段指令塞进标题会把卡片撑爆
      title: text.split('\n')[0].slice(0, 120),
      desc: text,
      // 预设提示词（全局 + 落点项目）在派发这一刻抄进任务（这次生效的是什么，任务自己记着）。
      // 之后用户改设置不会回头改写它 —— 一条已存在的任务，"它当时是被怎么派出去的"
      // 是既成事实，不是当前配置的投影。
      simpleOverride: dispatchPrompt.text,
      projectPath: targetPath,
      attachments,
      status: 'todo',
      createdAt: now,
      updatedAt: now,
    };
    // 分段快照：任务详情「提示词」区只读拆两段展示（全局 / 项目）。
    // 执行链路只认 simpleOverride 合并文本，这个字段纯展示、可缺省。
    if (dispatchPrompt.parts && (dispatchPrompt.parts.global || dispatchPrompt.parts.project)) {
      task.promptParts = dispatchPrompt.parts;
    }
    // 「图片先转文字」的选择记在任务上：重跑不该让用户再勾一次。
    // 不传就不写字段（= 执行时按执行器兜底），而不是写成 false —— 那会把
    // "这次没选" 说成 "这次明确不要"。
    if (typeof payload.imageText === 'boolean') {
      task.imageText = payload.imageText;
    }
    // 模型：没指定就不写字段（= 执行时回落默认模型），不写空字符串
    if (model) task.model = model;
    tasks.push(task);
    await writeJson(TASKS_FILE, { tasks });

    const willRun = autoRun;
    const record = await appendInstruction({
      text,
      projectPath: targetPath,
      taskId: task.id,
      status: willRun ? 'accepted' : 'created',
      // 只建不跑（autoRun=false）时不留 reason：这不是失败，是调用方明确要的形态。
      // 流水里的 status='created' 已经说清了，硬塞一句解释反而是替用户编话。
      reason: '',
      // 落点是怎么定下来的（explicit / mention / agent / default），
      // 记下来才能在流水里回答用户那句"为什么派到这儿了"
      targetSource: target.source,
      // 附带的是哪一级预设提示词（'' = 没带）。流水里要能说清"这段话是谁加的"
      promptSource: dispatchPrompt.source,
    });

    publish('task:created', { task });
    publish('orchestrator:instruction', record);

    // 与 POST /tasks/:id/run 走同一条执行路径，避免出现第二套执行入口
    let executor = null;
    if (willRun) {
      const virtualSub = {
        id: `${task.id}__simple`,
        title: task.title,
        desc: task.desc || '',
        status: 'todo',
        // 提示词取自 task.simpleOverride（派发时已把
        // 全局/项目预设提示词抄进去），而不是在这里再解析一次配置
        promptOverride: task.simpleOverride || '',
        attachments: [],
      };
      // 派发入口可以显式指定执行器；不传则按优先级链 / 全局默认解析（resolveExecutor）
      executor = await resolveExecutor(payload.executor, configManager, { probe: executorProbe });
      const launchOpts = {
        executor,
        // worktree 三态与 POST /tasks/:id/run 同口径:auto = git 仓库自动进隔离;
        // 全局总开关(worktreeIsolation,默认开)关掉时一律 false —— 任务开关失效
        worktree: (await worktreeIsolationEnabled(configManager))
          ? (task.worktree === false ? false : (task.worktree === true ? true : 'auto'))
          : false,
      };
      // 只指定了模型才带这个键 —— 没指定时保持改造前 opts 的形状，不多挂一个 undefined
      if (task.model) launchOpts.model = task.model;
      launch(task, virtualSub, targetPath, '', launchOpts).catch(err => {
        publish('task:error', { taskId: task.id, error: err.message });
      });
      // 唤醒登记：调用方（外部引擎经 MCP workbench_dispatch）带了来源会话 id 时，
      // 发一条事件让 agentRoutes 的 dispatchWatch 盯住这条任务；跑完会通知并唤醒该会话。
      // 只建不跑（autoRun=false）的任务不登记 —— 用户自己点执行时人就在旁边看着。
      const wakeSessionId = typeof payload.wakeSessionId === 'string' ? payload.wakeSessionId.trim() : '';
      if (wakeSessionId) {
        publish('dispatch:wake', {
          taskId: task.id,
          sessionId: wakeSessionId,
          taskTitle: task.title,
          projectPath: targetPath,
        });
      }
    }

    // executor 一并回给调用方：HTTP 响应与 dispatch_task 的结果文案都要说清"这条任务
    // 交给了谁"。只建不跑时是 null —— 那时不必为它多读一次配置。
    return { task, instruction: record, ran: willRun, target, executor };
  }

  return { dispatchInstruction };
}
