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
// 智能体路由入口。
//
// 路由清单:
//   GET    /api/agent/sessions           — 列出会话(仅 metadata;?cwd= 按项目过滤,空 cwd 视为当前项目)
//   GET    /api/agent/sessions/search    — 全文检索会话正文(?q= 检索串,?cwd= 同上;必须在 :sessionId 之前注册)
//   GET    /api/agent/sessions/:id       — 获取会话详情(含完整消息)
//   GET    /api/agent/sessions/:id/image — 正文内嵌图片(按会话 cwd 解析,判定见 jobImage.js)
//   DELETE /api/agent/sessions/:id       — 删除会话
//   PUT    /api/agent/sessions/:id       — 重命名会话
//   POST   /api/agent/chat               — SSE 流式聊天(含工具调用;body.cwd 必须与服务端当前项目一致)

import path from 'node:path';
import { asyncRoute, HttpError } from '../../utils/asyncRoute.js';
import { agentSessionStore, searchAgentSessions } from './agentSessionStore.js';
import { runAgentTurn, buildWorkspaceFocusBlock } from './agentChat.js';
import { runExternalTurn } from './runExternalTurn.js';
import { resolveExternalSessionModel } from './executorGateway.js';
import { normalizeAgentEngine, isExternalEngine, isPeerEngine, engineLabel } from './agentEngines.js';
import { runPeerTurn } from './runPeerTurn.js';
// 外部 CLI 引擎的 Skill/MCP/工具接入块：它们看不到 g ai 的扩展层，只能靠提示词告诉它
// 有哪些 Skill（路径）、MCP 清单，以及怎么用 `g mcp call` 当轮调用 zen 自己的工具。
import { getWebExtensions } from './agentExtensions.js';
import { buildExternalExtensionSection, summarizeMcpServers, buildExternalDispatchCmd } from './externalExtensions.js';
import { saveAgentAttachments, MAX_ATTACHMENTS } from '../../utils/agentAttachments.js';
import { registerAgentMarketplaceRoutes } from './agentMarketplace.js';
import { createProjectListProvider } from './projectTool.js';
import { askPeerByRef, listPeerStatus } from '../../../../peer/client.js';
import { createDispatcher } from './dispatchInstruction.js';
import { normalizeExecutorPriority, resolveUnattendedDispatchDefaults } from './executorPriority.js';
import { createWorkspaceSnapshotter } from '../aiContext/wiring.js';
import { createDispatchWatch, WAKE_TURN_STAGE } from './dispatchWatch.js';
import { createTaskStatusProvider } from './taskStatusProvider.js';
// jobStore 的 bus：job:update 终态事件从这里转发给 dispatchWatch（派发任务完成后
// 自动唤醒来源会话，见 dispatchWatch.js 文件头）。
import { bus as jobBus, snapshotJobs } from './jobStore.js';
import { subscribeAgentSessionChanges } from './agentSessionEvents.js';
// 用户固定提示词（g ai 默认提示词 + 派发提示词）的解析 —— 两条引擎链路共用同一份
import { resolveChatPromptSection, buildDispatchPolicySection } from './chatPrompts.js';
// 「同一会话同一时刻只允许一个生成中的轮次」的闸，与定时任务调度器共享
// （见 sessionGate.js —— 拆出去是为了让调度器复用同一份判定口径）。
import {
  acquireSessionTurn,
  armSessionAbandon,
  getSessionTurn,
  isSessionBusy,
  onSessionAcquired,
  onSessionReleased,
  releaseSession,
  requestSessionAbort,
} from './sessionGate.js';
import { createScheduler } from './scheduler.js';
import { registerScheduleRoutes } from './scheduleRoutes.js';
import { resolveFileSpace, buildFileSpaceBlock, rememberFileSpace, recallFileSpace, forgetFileSpace } from './fileSpace.js';
import { registerAgentPresetSuggestionRoutes } from './agentPresetSuggestions.js';
import { normalizeItems, filterToRecentDirs, buildDirStatusBlock } from '../recentDirectoriesAiSummary.js';
import { nowIso, logger, fs, fsp, MAX_IMAGE_BYTES, SSE_HEARTBEAT_MS } from './shared.js';
// 正文内嵌图片的路径判定纯函数 —— 与任务对话的图片端点（workbench/index.js 的
// /api/workbench/jobs/:id/image）同一份：后缀白名单、root 内、防穿越。两份白名单
// 分叉时不会报错，只会让某一类图在任务对话里能看、在 Agent 对话里裂。
import { resolveJobImagePath, IMAGE_PATH_STATUS, IMAGE_PATH_ERRORS, isInsideRoot } from './jobImage.js';
// 请求预算的解析公式与 CLI `g ai` 共用同一份（cli/ai/context.js），Web 侧只管把
// 配置值喂进去、把结果传给 agentChat —— 2026-10-07 起每轮请求的字符预算可配。
import { resolveRequestBudget } from '../../../../cli/ai/context.js';
// 每轮用时记录的写入口径（与 CLI 侧共用一份，见函数上的注释）
import { recordTurnTiming } from '../../../../cli/ai/sessionStore.js';
// 运行期取模型的唯一入口：内置默认模型只在 defaultConfig 里，磁盘上的 config.json
// 没有 models 这个键 —— 直读 rawConfig.models 会在全新安装上判成"未配置 AI 模型"，
// 而设置页（走 loadConfig）明明显示着 agnes-3.0-flash。见 config.js 的 resolveModels。
import { resolveModels } from '../../../../config.js';
// 默认模型不可用（额度用完/被限流/网关报错）时的候选链：与其它 AI 生成功能共用
// 同一份排序/去重/上限口径（默认模型优先，最多 3 个）。见 utils/aiModelFallback.js。
import { buildModelFallbackChain, MAX_FALLBACK_MODELS } from '../../../../utils/aiModelFallback.js';

const { genSessionId, autoTitle, read: readSession, write: writeSession, delete: deleteSession, listMeta: listSessionsMeta, enforceRetention } = agentSessionStore;

// 轮次内"检查点落盘"的节流间隔。
// 为什么不是每个 token 写一次：一轮几千个增量，磁盘会被当成缓冲区用；
// 为什么不是只在结束时写：进程崩一次整轮就没了。2 秒是这两者之间的折中 ——
// 最坏丢 2 秒、正常一轮多几十次原子写。想看实时进度走 SSE，落盘只负责"别丢"。
const CHECKPOINT_MS = 2000;

// 项目路径规范化：Windows 路径大小写不敏感，POSIX 路径保留大小写语义。
function normalizeCwd(p) {
  const value = String(p || '').trim();
  if (!value) return '';
  const normalized = path.resolve(value).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

// 历史存量会话没有 cwd，暂时沿用升级前的可见性，避免升级后无法在 UI 中找回。
function sessionBelongsTo(sessionCwd, projectCwd) {
  const s = normalizeCwd(sessionCwd);
  const project = normalizeCwd(projectCwd);
  if (!s) return true;
  return Boolean(project && s === project);
}

// An ask_user call keeps its chat SSE request open until this map receives the
// matching response. The entry is removed on every completion or disconnect.
const pendingAgentQuestions = new Map();

function interactionKey(sessionId, interactionId) {
  return `${String(sessionId)}:${String(interactionId)}`;
}

export function waitForAgentAnswer({ sessionId, interactionId, question, options, allowFreeText, multiple, send, signal }) {
  const key = interactionKey(sessionId, interactionId);
  return new Promise((resolve) => {
    let settled = false;
    const cleanup = () => {
      pendingAgentQuestions.delete(key);
      signal?.removeEventListener?.('abort', onAbort);
    };
    const settle = (answer) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(answer);
    };
    const onAbort = () => settle('Cancelled by user; the question was not answered.');

    pendingAgentQuestions.set(key, {
      question,
      options,
      allowFreeText,
      multiple: multiple === true,
      settle,
    });
    signal?.addEventListener?.('abort', onAbort, { once: true });
    send({ type: 'ask_user', interactionId, question, options, allowFreeText, multiple: multiple === true });
    if (signal?.aborted) onAbort();
  });
}

export function submitAgentAnswer({ sessionId, interactionId, answer }) {
  const key = interactionKey(sessionId, interactionId);
  const pending = pendingAgentQuestions.get(key);
  if (!pending) return { ok: false, status: 404, error: 'No pending question for this session.' };

  // 单选发字符串、多选发数组；这里统一归一成"非空的字符串列表"
  const values = (Array.isArray(answer) ? answer : [answer])
    .map((v) => String(v ?? '').trim())
    .filter(Boolean);
  if (!values.length) return { ok: false, status: 400, error: 'Answer cannot be empty.' };
  if (!pending.allowFreeText && pending.options.length > 0) {
    const unknown = values.filter((v) => !pending.options.includes(v));
    if (unknown.length) return { ok: false, status: 400, error: 'Choose one of the listed options.' };
  }
  // 多选回给模型的是 JSON 数组字符串（单选/自由输入保持原样字符串）
  pending.settle(pending.multiple ? JSON.stringify(values) : values[0]);
  return { ok: true };
}

/**
 * 注册智能体路由。
 * @param {Object} deps
 * @param {import('express').Express} deps.app
 * @param {() => string} deps.getCurrentProjectPath
 * @param {Object} deps.configManager
 */
/**
 * 落点依据 → 一句话。给**模型**看的那份（前端 OrchesratorConsole 的 targetReason 是
 * 界面用的，走 i18n 且只有中英两版）。两边都要有，因为读者不同：模型读的是工具结果，
 * 用户读的是活动流。文案不共用，判断依据是同一组 source 取值（targetResolver 定义）。
 */
function targetSourceLabel(source) {
  switch (source) {
    case 'explicit': return '派发时显式指定了项目';
    case 'mention': return '指令里点明了这个项目';
    case 'agent': return '按指令语义判断';
    case 'default': return '没识别出项目，用了默认项目';
    default: return '未知';
  }
}

/**
 * dispatch_task 工具的实现：补上控制台当前的选择 → 交给共用派发器 → 压成一行
 * **给模型看**的字符串。
 *
 * 为什么结果要写得这么具体：它会作为工具结果进入会话历史，之后每一轮模型都读得到。
 * 只说"成功"的话，模型不知道任务落在哪个项目、有没有真跑起来，于是要么重复派发，
 * 要么向用户描述成"我已经在本地跑完了"（实际是另一个进程在跑）。所以三件事必须写清：
 * 落到哪个项目、有没有真的开始执行、凭什么这么落点。
 *
 * 失败一律转成字符串（工具的契约就是"结果永远是字符串，不向外抛"）：
 * HttpError 的 message 本来就是给人看的中文（"项目目录不存在：xxx"），直接透出。
 *
 * 导出只为单测（agentRoutes.test.js 钉住这几句文案与透传口径）——
 * 与 waitForAgentAnswer / submitAgentAnswer 同一取舍。
 */
export async function runDispatchTask({ dispatch, payload, defaults, onDispatched }) {
  try {
    const result = await dispatch({
      text: payload.text,
      projectPath: payload.projectPath,
      autoRun: payload.autoRun,
      // 工具没显式表态时跟随控制台的勾选；显式 false 才关掉（tools.js 已保证）
      useDefaultPrompt: payload.useDefaultPrompt === undefined
        ? defaults.useDefaultPrompt
        : payload.useDefaultPrompt,
      // 优先级链启用时，模型自己传的 executor 一律让位 —— 那是"我挑一个"，
      // 会把用户排好的成本顺序静默作废。具体执行器由前端按优先级算好后放进来。
      executor: defaults.forceExecutor
        ? defaults.executor
        : (payload.executor || defaults.executor),
      // 模型：工具显式给了才透传（非空字符串），没给 = 不传，由派发器按默认模型处理
      model: typeof payload.model === 'string' && payload.model.trim() ? payload.model.trim() : undefined,
    });

    const project = result.target?.name || result.target?.path?.split(/[\\/]/).filter(Boolean).pop() || '';
    const head = `已派发：任务「${result.task.title}」→ 项目「${project}」`;
    const facts = `taskId=${result.task.id}；落点依据：${targetSourceLabel(result.target?.source)}`;

    // 派发事实往外递（dispatchWatch 的 register 在这里挂）：钩子的失败不能影响
    // 工具结果本身 —— 盯不上是体验损失，把"已派发"说成失败是错误汇报。
    if (typeof onDispatched === 'function') {
      try {
        onDispatched(result);
      } catch (hookErr) {
        logger.warn(`[agent] dispatch_task 的 onDispatched 钩子失败: ${hookErr?.message || hookErr}`);
      }
    }

    if (!result.ran) {
      return `${head}，但**没有开始执行**（${result.instruction?.reason || '未开启自动执行'}）。${facts}。`
        + '它在看板的「待处理」列里，等用户自己点执行。'
    }
    return `${head}，已交给 ${engineLabel(result.executor)} 开始执行。${facts}。`
      + '它在独立进程里跑、不占用本次对话；任务结束后这条会话会自动收到一条系统通知'
      + '（含状态与输出摘要），届时再向用户汇报结果，等待期间可以用 task_status 工具查进度；'
      + '不要为同一件事重复派发。'
  } catch (err) {
    return `派发失败：${err?.message || String(err)}`
  }
}

/**
 * 无人值守派发（任务完成唤醒轮 / 定时任务）共用入口：
 * 派发前按当前配置的 ui.dispatchExecutorPriority 解析执行器（已安装的优先，
 * 全不可用回落 taskExecutor → claude），优先级生效时 forceExecutor 让模型自选的
 * executor 让位；优先级为空保持改造前行为（payload.executor / taskExecutor）。
 */
export function createUnattendedDispatchTask({ dispatch, configManager, probe, onDispatched }) {
  return async (payload) => runDispatchTask({
    dispatch,
    payload,
    defaults: await resolveUnattendedDispatchDefaults({ configManager, probe }),
    onDispatched,
  });
}

export function registerAgentRoutes({ app, getCurrentProjectPath, configManager, snapshotter, scheduler, role = 'project', executorProbe }) {
  // hub 是跨项目的常驻节点：没有「当前项目」，会话列表展示全量（前端不带 cwd），
  // 因此点开别的项目的会话也必须能续聊 —— 工作目录仍以会话自己的 cwd 为准（见 baseCwd）。
  const isHub = role === 'hub';

  registerAgentMarketplaceRoutes({ app, getCurrentProjectPath });
  // 欢迎页「AI 建议卡片」：按最近对话 + 项目清单生成带文件空间的快捷提示词。
  registerAgentPresetSuggestionRoutes({ app, configManager, getCurrentProjectPath });

  // list_projects 的数据源。在这里建一次、复用:它要读最近目录(配置)、tasks.json
  // 与看板统计,这些依赖只有本层拿得到 —— 与 taskRunner 的 setEnvContextProvider 同理。
  // 不给它加缓存:agent 一轮里最多问一两次,而"项目状态"本来就要现读才准。
  const listProjects = createProjectListProvider({ configManager, getCurrentProjectPath });

  // ask_peer 的两半：对端清单（实时探活）与"问一句"。数据源是 <DATA_DIR>/peers.json，
  // 与本机项目无关，所以直接复用 src/peer/ 的实现 —— 这里不做二次包装。
  // 工具在 CLI（g ai）下没有 peers 上下文，见 tools.js 的 toolAskPeer 兜底说明。
  const askPeer = askPeerByRef;
  const listPeers = () => listPeerStatus({ probe: true });

  // 把目录登记进「常用目录」(config.json 的 recentDirectories)。register_project 工具
  // 与 run_command 里"建了仓库就顺手登记"那一步共用它 —— 智能体建/克隆完新项目,
  // 用户下次在「切换工作目录」弹窗里就能直接看到,不必重启 GUI 或自己翻路径。
  //
  // 失败只 warn 不外抛:登记是锦上添花,不能让一条命令/一次工具调用因为写配置失败而报错。
  const registerProject = (configManager && typeof configManager.saveRecentDirectory === 'function')
    ? async (dir) => {
      try {
        await configManager.saveRecentDirectory(dir);
      } catch (err) {
        logger.warn(`[agent] 登记常用目录失败 ${dir}: ${err?.message || err}`);
      }
    }
    : undefined;

  // dispatch_task 的实现 —— 与 POST /api/workbench/orchestrator/dispatch 共用**同一份**
  // 派发实现（见 dispatchInstruction.js 的文件头）：落点怎么判、预设提示词附加哪一级、
  // 指令流水记什么、执行器怎么回落，只有一套。这里只是把同一套依赖再绑一次
  // （派发器无状态，两个实例等价）。
  const { dispatchInstruction } = createDispatcher({ configManager, getCurrentProjectPath, executorProbe });

  // 工作区状态快照（七个板块的摘要 + 落盘文件路径）。同样在这里建一次、复用 ——
  // 它要读配置、tasks.json、执行记录、git 状态、监控与思维导图,这些依赖本层一并拿得最全。
  //
  // `snapshotter` 是个**只为测试留的注入口**(与 remoteRepos 的 *Impl 同一套做法):
  // 生产不传,走真实实现;单测传一个空壳,免得跑一次对话就在测试机上 spawn `gh`
  // 和 PowerShell、还去连一次网。默认值写成参数默认值,不传时才构造。
  const workspaceSnapshotter = snapshotter || createWorkspaceSnapshotter({ configManager, getCurrentProjectPath });
  const getContextBlock = ({ locale } = {}) => workspaceSnapshotter.getBlock({ locale });

  // task_status 工具的数据源（tasks.json + 合并后的执行记录）。同样在这里建一次、复用。
  const taskStatus = createTaskStatusProvider();

  // ════════════════════════════════════════════════════════════════════════
  // 派发任务完成 → 自动唤醒派发它的那条 g ai 会话（dispatchWatch）。
  //
  // dispatch_task 的老文案是"跑完会有任务完成提示"，但那条提示只到用户的眼睛，
  // 到不了模型 —— 模型一轮结束就睡了，收尾全靠人喊。这里把闭环补上：
  //   派发成功（ran=true）→ 记 taskId → 来源会话；
  //   job 进终态（下面订阅 jobBus）→ 往来源会话注入系统通知并跑完整一轮。
  // ════════════════════════════════════════════════════════════════════════
  const dispatchWatch = createDispatchWatch({
    readSession,
    writeSession,
    // options 原样透传：唤醒轮要挂 abort 通道 / stage 标记（见 dispatchWatch.handleJobUpdate）
    acquireTurn: (sessionId, options) => acquireSessionTurn(sessionId, options),
    releaseTurn: (sessionId, token) => releaseSession(sessionId, token),
    runTurn: runAgentTurn,
    // 外部 CLI 引擎的会话（engine=claude/codex/...）唤醒时走它自己的 CLI 续聊；
    // 不能用内置 runAgentTurn —— 那会把 g ai 的循环跑进外部会话，还会误要求配 g ai 模型。
    runExternalTurn,
    isExternalEngine,
    // 外部引擎唤醒轮需要同一份 rawConfig 算网关 env / 解析会话级模型
    readRawConfig: async () => {
      if (!configManager || typeof configManager.readRawConfigFile !== 'function') return null;
      try { return await configManager.readRawConfigFile(); } catch { return null; }
    },
    resolveTurnModel: async () => {
      if (!configManager) throw new Error('configManager 不可用');
      const rawConfig = await configManager.readRawConfigFile();
      const models = resolveModels(rawConfig);
      const model = models.find(m => m.isDefault) || models[0];
      if (!model) throw new Error('未配置 AI 模型，无法自动汇报任务结果');
      return model;
    },
    // 唤醒轮的工具注入与普通对话同一份；dispatchTask 走无人值守解析（与定时任务
    // 同一口径：优先级链挑已安装执行器并锁死，见 executorPriority.js），链式派发回挂到
    // **本会话** —— 唤醒轮自己派出去的活完成后同样会汇报。
    buildTurnExtras: (entry) => ({
      listProjects,
      registerProject,
      dispatchTask: createUnattendedDispatchTask({
        dispatch: dispatchInstruction,
        configManager,
        probe: executorProbe,
        onDispatched: (result) => {
          if (!result?.ran || !result?.task?.id) return;
          dispatchWatch.register({
            taskId: result.task.id,
            sessionId: entry.sessionId,
            taskTitle: result.task.title || '',
            projectPath: result.target?.path || '',
          });
        },
      }),
      getContextBlock,
      taskStatus,
      // 跨机器工具与普通对话同一份实现。缺了它们，tools.js 会回"ask_peer 只在 GUI
      // 可用"，模型退化成 shell `g peer ask` —— 那是一条阻塞数分钟、还没有任何进度
      // 事件的命令，界面上就只剩半截工具卡（2026-11-26 实测）。
      askPeer,
      listPeers,
      // 无人值守版派活策略 —— 唤醒轮可能发生在没人看着的时候，别开"主动找活派"
      dispatchPolicySection: buildDispatchPolicySection({ scheduled: true, locale: 'zh' }),
    }),
    // 注册补查：spawn 秒败的任务，终态事件会抢在 register 前面（见 dispatchWatch.js）
    findLatestTerminalJob: (taskId) => {
      const list = snapshotJobs().filter(j => j && j.taskId === taskId
        && (j.status === 'done' || j.status === 'error' || j.status === 'cancelled'));
      if (!list.length) return null;
      return list.sort((a, b) =>
        String(b.endedAt || b.startedAt || '').localeCompare(String(a.endedAt || a.startedAt || '')))[0];
    },
    // 会话一放闸就接手排队的唤醒（见 sessionGate.onSessionReleased）：
    // 主 Agent 会话常连着跑十几分钟一轮，纯 30s 轮询会等满 20 分钟后放弃
    // （2026-12-11 日志里实测 5 次，对应的任务卡片写着完成、会话里没汇报）。
    subscribeReleases: onSessionReleased,
  });

  const TERMINAL_JOB_STATUSES = new Set(['done', 'error', 'cancelled']);
  jobBus.on('event', ({ event, payload }) => {
    // 外部引擎经 MCP `workbench_dispatch` 派发时带了来源会话 id：dispatchInstruction
    // 发这条事件 → 登记到 dispatchWatch，跑完同样唤醒该会话汇报（与 g ai 的 dispatch_task 同闭环）。
    if (event === 'dispatch:wake') {
      if (!payload?.taskId || !payload?.sessionId) return;
      const registered = dispatchWatch.register({
        taskId: payload.taskId,
        sessionId: payload.sessionId,
        taskTitle: payload.taskTitle || '',
        projectPath: payload.projectPath || '',
      });
      if (registered) {
        logger.info(`[dispatch-wake] 盯住外部引擎派发的任务 ${payload.taskId}，完成后唤醒会话 ${payload.sessionId}`);
      }
      return;
    }
    if (event !== 'job:update' || !payload) return;
    if (!TERMINAL_JOB_STATUSES.has(payload.status)) return;
    if (!dispatchWatch.isWatched(payload.taskId)) return;
    // 异步收尾：bus 回调里不能 await，失败在 handleJobUpdate 内部已记日志
    dispatchWatch.handleJobUpdate(payload)
      .catch(err => logger.warn(`[dispatch-watch] 唤醒流程异常: ${err?.message || err}`));
  });


  // 定时任务：调度器 + 路由（见 scheduler.js / scheduleRoutes.js）。
  //
  // 依赖注入的三件事与对话链路是**同一份实现**：list_projects、上下文快照、
  // dispatch_task。其中 dispatch 对定时任务**无条件开放** —— 用户在任务里写
  // "帮我派发 xx"就是要它去派；这与 /api/agent/chat 的 allowDispatch 闸门不冲突：
  // 那道闸防的是"普通对话里模型擅自往外派活"，而定时任务本身就是用户显式授权的动作。
  const scheduleDispatchTask = createUnattendedDispatchTask({
    dispatch: dispatchInstruction,
    configManager,
    probe: executorProbe,
  });
  const scheduleScheduler = scheduler || createScheduler({
    configManager,
    getCurrentProjectPath,
    listProjects,
    registerProject,
    dispatchTask: scheduleDispatchTask,
    getContextBlock,
    taskStatus,
  });
  registerScheduleRoutes({ app, scheduler: scheduleScheduler, getCurrentProjectPath });

  // ════════════════════════════════════════════════════════════════════════
  // §1. 会话列表
  // ════════════════════════════════════════════════════════════════════════
  /**
   * 预热工作区状态快照 —— 这是"初始加载"该做的事,但**不是**把七个界面板块都挂起来。
   *
   * 用户打开智能体页时前端会拉这个会话列表,此刻就顺手在后台把快照生成好;
   * 等他打完字发出去,快照早已就绪,那一轮就能带上完整上下文。
   * 刻意不 await:它要跑 gh/gitee/git/PowerShell,等它会让会话列表白屏几秒。
   * 也刻意不放在 registerAgentRoutes 里:启动时预热会让"打开服务"这条路径凭空多几次
   * 子进程与网络调用,而用户可能压根不会打开智能体页。
   */
  function warmSnapshotInBackground() {
    try {
      if (typeof workspaceSnapshotter?.warm === 'function') workspaceSnapshotter.warm().catch(() => {});
    } catch (err) {
      logger.warn(`[agentRoutes] 预热工作区快照失败: ${err?.message || err}`);
    }
  }

  /**
   * POST /api/ai-context/refresh   body: { sections?: string[], force?: boolean }
   *
   * 给前端"切到某个面板就更新对应板块"用的定向刷新口。**按板块**而不是全量:
   * 七个板块的取数成本差两个数量级,切个 Git 面板没必要顺带联网拉一遍仓库列表。
   *
   * 前端一律 fire-and-forget 调它(不等响应) —— 一次全量要 6~7 秒,没有哪个 UI 该等它。
   * 真正拖慢也不怕:force 仍受各板块自己的 forceTtlMs 地板限制,联网板块最多 60s 一次。
   *
   * 顺带把各板块状态回给调用方(采集时间/是否新鲜),排查"为什么模型看到的是旧的"时很好用。
   */
  app.post('/api/ai-context/refresh', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const ids = Array.isArray(body.sections) ? body.sections.map(String) : undefined;
    const force = body.force === true;
    const state = await workspaceSnapshotter.refreshSections(ids, { force });
    res.json({ success: true, ...state });
  }));

  /** GET 版本:只读回各板块状态,不触发任何取数(给未来做面板用) */
  app.get('/api/ai-context/state', asyncRoute(async (_req, res) => {
    res.json({ success: true, ...workspaceSnapshotter.getState() });
  }));

  app.get('/api/agent/sessions', asyncRoute(async (req, res) => {
    warmSnapshotInBackground();
    let sessions = await listSessionsMeta();
    // 按项目隔离:前端传当前项目路径时只返回该项目的会话
    const cwdFilter = String(req.query?.cwd || '').trim();
    if (cwdFilter) {
      sessions = sessions.filter(s => sessionBelongsTo(s.cwd, cwdFilter));
    }
    // 正在生成的会话要标出来 —— 左栏「正在生成中...」原来只认本窗口自己发起的流，
    // 飞书 / peer / 定时任务在后台环回跑的轮次看不见（用户 2026-12-22 问"看不出来"）。
    // 闸在同一进程里，直接读它；轮次属于别的 g ui 窗口时这里查不到，仍由前端本地态兜底。
    sessions = sessions.map(s => ({ ...s, isGenerating: isSessionBusy(s.sessionId) }));
    res.json({ success: true, sessions });
  }));

  /**
   * 会话全文检索（标题 + 用户/助手正文）。
   *
   * 为什么单独一个端点而不是给上面那条加 `?q=`：检索要返回**为什么命中**（命中次数 +
   * 上下文摘要），而列表接口的每一条都直接喂给组件库的 ConversationList（它只认
   * title/meta/badge 那几个字段）。两件事的数据形状不一样，硬塞会把列表接口变成
   * 两种响应体的联合类型。
   *
   * 注册位置必须早于 `/api/agent/sessions/:sessionId` —— 否则 express 会把 'search'
   * 当成 sessionId 传进会话详情，回一个 400「非法 sessionId」。
   */
  app.get('/api/agent/sessions/search', asyncRoute(async (req, res) => {
    const query = String(req.query?.q || '').slice(0, 200);
    const rawLimit = Number.parseInt(String(req.query?.limit || ''), 10);
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(rawLimit, 1), 100) : 30;
    if (!query.trim()) {
      return res.json({ success: true, hits: [], total: 0, scanned: 0, tookMs: 0 });
    }
    const cwdFilter = String(req.query?.cwd || '').trim();
    // 可见性口径与列表完全一致：传了项目就按 project 过滤，没传就是全部
    // （含无 cwd 的历史/跨机器会话）。规则只有 sessionBelongsTo 一份。
    const belongs = cwdFilter ? (s => sessionBelongsTo(s.cwd, cwdFilter)) : null;
    const result = await searchAgentSessions({ query, limit, belongs });
    res.json({ success: true, ...result });
  }));

  /**
   * GET /api/agent/events — SSE：会话目录变了就推一条，前端据此重拉列表。
   *
   * 为什么不是每个写入方各自发事件：会话文件是整机共享的，写盘方可能是远端 peer、
   * 另一个 g ui 窗口、CLI、定时任务 —— 逐个接线必然会漏一个。这里盯目录本身
   * （见 agentSessionEvents.js），所有写盘路径天然覆盖。
   *
   * 只推"变了"这一个事实，不推具体是哪条：前端拿到就重拉，口径与手动刷新完全一致，
   * 不会出现两套列表合并逻辑。
   */
  app.get('/api/agent/events', (req, res) => {
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();
    const send = (data) => {
      try { res.write(`data: ${JSON.stringify(data)}\n\n`); } catch {}
    };
    send({ type: 'hello' });
    const notify = () => send({ type: 'sessions_changed' });
    const dispose = subscribeAgentSessionChanges(notify);
    // 开跑 / 放闸的瞬间可能还没落盘（开头那一下没有任何文件变化）：补一条，
    // 左栏的「正在生成中...」才能即时亮起 / 熄灭，不用等下一次检查点写盘。
    const disposeAcquired = onSessionAcquired(notify);
    const disposeReleased = onSessionReleased(notify);
    const keepAlive = setInterval(() => {
      try { res.write(': keep-alive\n\n'); } catch {}
    }, SSE_HEARTBEAT_MS);
    req.on('close', () => {
      clearInterval(keepAlive);
      dispose();
      disposeAcquired();
      disposeReleased();
    });
  });

  // ════════════════════════════════════════════════════════════════════════
  // §2. 会话详情
  // ════════════════════════════════════════════════════════════════════════
  app.get('/api/agent/sessions/:sessionId', asyncRoute(async (req, res) => {
    const session = await readSession(req.params.sessionId);
    res.json({ success: true, session });
  }));

  // GET /api/agent/sessions/:id/image?path=…  —— 正文内嵌图片（模型写 ![说明](本机路径)）
  //
  // 与任务对话那一个端点（workbench/index.js 的 /api/workbench/jobs/:id/image）同一目的：
  // 智能体在本机干活，"展示一张图"最自然的写法是贴一条本机路径，而对话流是 markdown
  // 渲染 —— `<img src="c:\ws\repo\docs\a.png">` 在浏览器里永远是裂图。前端把这类路径
  // 重写成这个 URL（utils/localImageSrc.ts 的 resolveAgentImages，四个 g ai 对话入口共用）。
  //
  // 权限边界 = 「这个会话的 cwd 内的图片文件」：
  //   · 判定复用 jobImage.js 的纯函数（后缀白名单 + root 内 + 防穿越）；
  //   · 这里**再按 realpath 校验一次** —— lexical 判定挡不住会话目录里一个指向外部的
  //     符号链接，而会话内容很可能是从网上 clone 来的；
  //   · 响应带 nosniff + CSP(sandbox)：一份恶意 SVG 被直接在浏览器里打开时，它的脚本
  //     不能跑在本应用的源上（<img> 里本来就不会执行，这里防的是直接访问）。
  app.get('/api/agent/sessions/:sessionId/image', asyncRoute(async (req, res) => {
    const session = await readSession(req.params.sessionId);
    // 根 = 会话自己的 cwd（模型眼里"相对路径"的基准，就是它启动 g ai 的那个目录）。
    // 历史存量会话没有 cwd 时退回当前项目路径 —— 与列表可见性的老会话包容口径一致
    // （上面 sessionBelongsTo：没有 cwd 的老会话暂按当前项目可见）。
    const root = String(session.fileSpace || session.cwd || '').trim()
      || (typeof getCurrentProjectPath === 'function' ? getCurrentProjectPath() : '');

    const resolved = resolveJobImagePath({ root, requested: req.query.path });
    if (!resolved.ok) {
      throw new HttpError(
        IMAGE_PATH_STATUS[resolved.reason] || 400,
        IMAGE_PATH_ERRORS[resolved.reason] || '图片路径不合法',
      );
    }

    let realFile;
    try {
      realFile = await fsp.realpath(resolved.absPath);
    } catch {
      throw new HttpError(404, '图片不存在（模型给的路径在本机读不到）');
    }
    let realRoot;
    try {
      realRoot = await fsp.realpath(root);
    } catch {
      realRoot = root; // 根目录都没了的话，下面那次 stat 也会失败，不必在这里另报一种错
    }
    if (!isInsideRoot(realRoot, realFile)) {
      throw new HttpError(IMAGE_PATH_STATUS['outside-root'], IMAGE_PATH_ERRORS['outside-root']);
    }

    let stat;
    try {
      stat = await fsp.stat(realFile);
    } catch {
      throw new HttpError(404, '图片不存在（模型给的路径在本机读不到）');
    }
    if (!stat.isFile()) throw new HttpError(404, '路径不是一个文件');
    // 与附件同一个上限：正文里嵌一张 20MB 以上的图只会把页面拖死
    if (stat.size > MAX_IMAGE_BYTES) {
      throw new HttpError(413, `图片超过 ${MAX_IMAGE_BYTES / 1024 / 1024}MB，未加载`);
    }

    // mime 按**后缀**给（不读文件头）：后缀已过白名单，且这条内容只喂给 <img>
    res.set('Content-Type', resolved.mime);
    res.set('Content-Length', String(stat.size));
    res.set('Content-Disposition', 'inline');
    res.set('Cache-Control', 'private, max-age=300');
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox");
    const stream = fs.createReadStream(realFile);
    stream.on('error', () => res.end());
    stream.pipe(res);
  }));

  // ════════════════════════════════════════════════════════════════════════
  // §3. 删除会话
  // ════════════════════════════════════════════════════════════════════════
  app.delete('/api/agent/sessions/:sessionId', asyncRoute(async (req, res) => {
    await deleteSession(req.params.sessionId);
    forgetFileSpace(req.params.sessionId);
    res.json({ success: true });
  }));

  // ════════════════════════════════════════════════════════════════════════
  // §4. 重命名会话
  // ════════════════════════════════════════════════════════════════════════
  app.put('/api/agent/sessions/:sessionId', asyncRoute(async (req, res) => {
    const rawTitle = req.body?.title;
    const title = typeof rawTitle === 'string' ? rawTitle.trim() : '';
    const hasFileSpace = req.body?.fileSpace !== undefined;
    if (!title && !hasFileSpace) throw new HttpError(400, '标题不能为空');

    const session = await readSession(req.params.sessionId);
    if (hasFileSpace) {
      const resolved = await resolveFileSpace(req.body.fileSpace);
      if (!resolved.ok) throw new HttpError(400, resolved.error);
      session.fileSpace = resolved.path;
    }
    if (title) session.title = title;
    session.updatedAt = nowIso();
    await writeSession(session.sessionId, session);
    // 正在跑的那一轮手里还握着旧 session 对象；记下最新值，写盘前会回填（见 fileSpace.js）
    rememberFileSpace(session.sessionId, session.fileSpace || '');
    res.json({ success: true, session });
  }));

  // Submit the answer for an ask_user tool call while its SSE request is paused.
  app.post('/api/agent/respond', async (req, res) => {
    const sessionId = String(req.body?.sessionId || '').trim();
    const interactionId = String(req.body?.interactionId || '').trim();
    if (!sessionId || !interactionId) {
      return res.status(400).json({ success: false, error: 'Missing sessionId or interactionId.' });
    }
    const result = submitAgentAnswer({
      sessionId,
      interactionId,
      answer: req.body?.answer,
    });
    if (!result.ok) return res.status(result.status).json({ success: false, error: result.error });
    return res.json({ success: true });
  });

  // ════════════════════════════════════════════════════════════════════════
  // §4.5 停止当前这一轮
  // ════════════════════════════════════════════════════════════════════════
  //
  // 为什么需要一条独立路由：点「停止」原先只做前端 `abortController.abort()`
  // （useAgentChat.stop），服务端唯一的感知是 `req.socket` 的 close 事件。
  // 走 dev 态的 vite 代理时那段 close 不一定传到后端，生产态浏览器也可能只是
  // 停止读取而没有立刻关连接 —— 于是"用户已经点停止，服务端还在跑，闸一直占着，
  // 再发就撞『该会话正在生成中』"。停止必须是**显式**的一条请求，不能靠连接语义猜。
  //
  // 回执语义：
  //   hit=false  → 本来就没在跑，闸是空的，前端可以立刻重发
  //   hit=true   → 已掐断，但**不立即放闸**（那一轮还在写会话快照）。宽限期内
  //                它自己退出就由它的 finally 放；超时未退会被标记 abandoned 后
  //                强制放闸（见 sessionGate.requestSessionAbort）。
  app.post('/api/agent/abort', async (req, res) => {
    const sessionId = String(req.body?.sessionId || '').trim();
    if (!sessionId) return res.status(400).json({ success: false, error: '缺少 sessionId' });
    const result = requestSessionAbort(sessionId);
    return res.json({ success: true, sessionId, ...result });
  });

  // ════════════════════════════════════════════════════════════════════════
  // §5. SSE 流式聊天（含工具调用循环）
  // ════════════════════════════════════════════════════════════════════════
  app.post('/api/agent/chat', async (req, res) => {
    // 本轮用时的起点：从请求到达算起（含附件落盘、模型配置读取这些准备工作），
    // 与前端"点下发送"的那一刻基本重合 —— 用户看到的计时就是这么量的。
    const turnStartedAt = Date.now();
    const userMessage = String(req.body?.userMessage || '').trim();
    const sessionIdInput = String(req.body?.sessionId || '').trim();
    const locale = String(req.body?.locale || req.headers['accept-language'] || 'zh').startsWith('en') ? 'en' : 'zh';
    // 重试上一轮：不压新的 user 消息，直接接着会话现有的尾巴（那条 user / 那批工具结果）跑。
    // 为什么需要它：失败可能发生在**工具循环的第二轮请求**上，那时会话里已经有
    // user + assistant(tool_calls) + 一批 tool 结果 —— 把 user 重发一遍，模型会看到
    // 两条一模一样的请求，还会把已经跑完的工具再跑一遍（见 agentChat.js 的 resume 参数）。
    const resume = req.body?.resume === true;

    // 远端 peer 提问：peer 服务端环回调本路由，带 peer:true（见 peer/localAsk.js）。
    //
    // 这类对话**不属于任何项目** —— 是另一台机器发起的问题，用户在这台机器上根本没
    // 为它选过项目。老版本按 hub 的当前项目（启动时的 process.cwd()）给它落 cwd，
    // 于是用户在本机的项目窗口里按项目过滤列表时永远看不到它（"另一台电脑问完，
    // 这台机器的会话列表没有新增"就是这么来的）。
    const peerAsk = req.body?.peer === true;

    // 模型中心设备中继（/api/agent/chat 的本机环回调用，见 src/cloudRelay/handlers.js）：
    // 它代表手机端在**指定项目**里新建/续聊会话，不受当前窗口所在项目限制；
    // 不传 projectPath 时行为与原来完全一致（沿用当前项目）。
    const cloudRelayAsk = req.body?.cloudRelay === true;
    const cloudRelayProjectPath = cloudRelayAsk ? String(req.body?.projectPath || '').trim() : '';

    // 图片附件（base64 dataURL 数组）：前端已限制只能选图片，这里再做一层白名单校验
    const images = (Array.isArray(req.body?.images) ? req.body.images : [])
      .filter(u => typeof u === 'string' && /^data:image\/[\w.+-]+;base64,/.test(u))
      .slice(0, 10);

    // 非图片附件：前端只传文件名 + 字节，服务端落盘到数据目录，只把**绝对路径**交给模型。
    // 内容不进消息体（省 token，模型自己用 read/grep 按需取），校验见 utils/agentAttachments.js。
    const rawAttachments = (Array.isArray(req.body?.attachments) ? req.body.attachments : [])
      .slice(0, MAX_ATTACHMENTS)
      .map(a => ({ name: a?.name, dataUrl: a?.dataUrl }));

    if (!resume && !userMessage && images.length === 0 && rawAttachments.length === 0) {
      return res.status(400).json({ success: false, error: '消息内容不能为空' });
    }
    // 续跑必须有会话可续（没有 sessionId 就没有"上一轮"这回事）
    if (resume && !sessionIdInput) {
      return res.status(400).json({ success: false, error: '重试需要指定会话' });
    }

    // 文件空间对话：客户端把"当前打开的文档"带上来，服务端只在请求副本里注入上下文（不落库）
    const openFilePath = String(req.body?.openFilePath || '').trim().slice(0, 512);

    // 用户为本会话选定的文件空间（body.fileSpace 出现时以它为准；'' = 取消设定，缺省 = 沿用会话已有值）
    const hasFileSpaceField = req.body?.fileSpace !== undefined;
    const rawFileSpace = req.body?.fileSpace;

    // 宿主补充的当前上下文说明（思维导图页：导图文件位置 + "生成导图"的输出约定）。
    // 为什么不用 openFilePath：导图落在用户自选目录里，常常在项目根之外，那条注入
    // 按"项目外忽略"会整段丢掉；而且这里要说的是格式约定，不是"哪个文件开着"。
    // 与其它请求级上下文同一条路 —— 内置引擎塞请求副本、外部引擎拼 prompt 前缀，都不落会话。
    const docNote = String(req.body?.docNote || '').trim().slice(0, 4000);

    // 切换工作目录弹窗里的 g ai 追问：客户端把"常用目录那批目录的状态"带上来。
    // 与 /api/recent_directories/summary 完全是同一份数据形状，走同一个归一化函数；
    // 真正拼块要等拿到 configManager（需要读最近目录白名单），见下面 cwd 那一段。
    const dirStatusItems = normalizeItems(req.body?.dirStatus);
    // 界面上那段自动解读的原文：用户说"那第二个呢"时指的就是它（详见 injectRequestContext）
    const dirSummary = String(req.body?.dirSummary || '').trim().slice(0, 2000);

    // 编排台左栏此刻选中的项目（界面焦点；见 buildWorkspaceFocusBlock）。
    // 按不可信数据处理：只收字符串、去换行、截断 —— 名称来自用户自建目录，
    // 一行文件名不该有能力顶坏提示词结构。这里只做形状校验，拼块在下面（需要 locale / cwd）。
    const focusRaw = req.body?.workspaceFocus;
    const workspaceFocus = (() => {
      const path = typeof focusRaw?.path === 'string'
        ? focusRaw.path.replace(/[\r\n]/g, ' ').trim().slice(0, 512)
        : '';
      if (!path) return null;
      const name = typeof focusRaw?.name === 'string'
        ? focusRaw.name.replace(/\s+/g, ' ').replace(/[\r\n]/g, ' ').trim().slice(0, 120)
        : '';
      return { path, name };
    })();

    // SSE 头
    res.set({
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache, no-transform',
      'Connection': 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    res.flushHeaders?.();
    // 先把流"点亮"：Firefox 在收到第一个 body 字节之前，不会把流式响应交给页面的
    // fetch（只 flush 头会一直卡着不 resolve，Chromium 则是收到头就 resolve）。
    // 一条惰性注释即可，代价 3 个字节。
    try { res.write(':\n\n'); } catch {}
    const send = (obj) => {
      try { res.write(`data: ${JSON.stringify(obj)}\n\n`); } catch {}
    };

    const abortController = new AbortController();
    let finished = false;
    let activeChild = null;
    // 轮次内的检查点落盘（见下面 session 确定后的那段定义；这里先声明，
    // 是为了让 finally 在任何退出路径上都能停掉定时器并做最后一次兜底写盘）
    let checkpointTimer = null;
    let flushSession = null;
    let finalPersisted = false;

    // 掐断这一轮的唯一动作。两个触发源共用它：
    //   · 客户端断开（socket close，见下面那段）
    //   · 用户点「停止」发来的 POST /api/agent/abort
    // 第二条是 2026-11-03 补的 —— 只靠 socket close 太看运气（vite 代理下不一定
    // 传得下来），停止必须是显式请求才靠得住。
    // 子进程补一刀 SIGKILL：外部 CLI（claude/codex）常带孙进程，SIGTERM 未必理，
    // 而这一轮卡在子进程上时，闸就跟着一起卡住。
    const abortTurn = () => {
      abortController.abort();
      const child = activeChild;
      if (!child) return;
      try { child.kill('SIGTERM'); } catch {}
      const killTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch {}
      }, 3000);
      killTimer.unref?.();
    };

    // 同一会话同一时刻只允许一个进行中的生成：跨视图（对话 Tab / 文件空间面板）
    // 或前端连点都靠这道闸挡住，否则两个流各自的会话快照会互相覆盖。
    //
    // 2026-11-03：占用从"读完会话再 acquire"提前到这里，并带上 token 与 abort 通道。
    // 原先是这里查一次、读完会话再 acquire，中间隔着 await readSession —— 两个并发
    // 请求都能穿过检查，第二个 acquire 返回 false 还被忽略，于是两轮同跑、先结束的
    // release 把闸提前放空。现在查与占是同一个原子调用，被占用时把占用时长回给前端，
    // 界面才能说清"上一轮还在收尾（已 12s）"而不是笼统一句"正在生成中"。
    let activeSessionKey = null;
    let acquiredTurn = null;
    // 心跳在拿到会话之后才起，但 onAbandon 回调可能在那之前就挂到轮次上 ——
    // 所以先声明成可变变量（null 时 clearInterval 是空操作）。
    let heartbeat = null;
    // 这一轮再也不会自己收尾时（宽限兜底强制放闸）的唯一善后：停心跳、关掉 SSE。
    // 不关的话，一个卡死的轮次会留下一个每 5s 往死 socket 写一次的定时器。
    const stopTurnStream = () => {
      if (heartbeat) clearInterval(heartbeat);
      try { res.end(); } catch {}
    };
    if (sessionIdInput) {
      const acquireThisTurn = () => acquireSessionTurn(sessionIdInput, {
        abort: abortTurn,
        onAbandon: stopTurnStream,
        stage: 'preparing',
      });
      acquiredTurn = acquireThisTurn();
      if (!acquiredTurn) {
        // 用户消息优先（2026-11-26）：占着闸的是后台汇报轮（派发任务完成后的自动
        // 唤醒轮，见 dispatchWatch.js）时，不等它跑完 —— 掐断它、等闸放回来再跑
        // 用户这轮。汇报轮无人观看，却可能带着工具链跑上十几分钟，让用户对着
        // "该会话正在生成中"干等是本末倒置。唤醒轮自己退出由它的 finally 放闸；
        // 卡死的话 3s 宽限兜底强制放（requestSessionAbort），这里最多等 5s。
        if (getSessionTurn(sessionIdInput)?.stage === WAKE_TURN_STAGE) {
          requestSessionAbort(sessionIdInput);
          const preemptDeadline = Date.now() + 5000;
          while (!acquiredTurn && Date.now() < preemptDeadline) {
            await new Promise(resolve => setTimeout(resolve, 120));
            acquiredTurn = acquireThisTurn();
          }
        }
      }
      if (!acquiredTurn) {
        const holder = getSessionTurn(sessionIdInput);
        send({
          type: 'error',
          code: 'SESSION_BUSY',
          error: '该会话正在生成中，请等它结束后再发送',
          busyMs: holder ? Date.now() - holder.startedAt : null,
          stage: holder?.stage || '',
        });
        finished = true;
        return res.end();
      }
      activeSessionKey = sessionIdInput;
    }

    // 心跳只在真的开跑这一轮之后起（上面那条 busy 短路不需要它，也不该背一个 interval）。
    // 出口统一在 finally 里 clearInterval —— 中间那些 return res.end() 全在 try 里，
    // 漏一个就等于给进程留一个一直在写的定时器。
    heartbeat = setInterval(() => {
      try { res.write(': keep-alive\n\n'); } catch {}
    }, SSE_HEARTBEAT_MS);

    // 客户端断开（关页面 / 工具层放弃等待后本机中止了那一跳 / peer 对端断开）。
    //
    // 这里必须**同时**上宽限兜底：只 abort 不给自愈的话，一轮卡在不响应 signal 的
    // await 上（读配置、子进程、取工作区快照）时 finally 永远不执行，闸就被永久
    // 占住。peer 那条链路的 session key 是固定的（in:<from>），一次泄漏等于这台
    // 机器之后所有 ask_peer 都回 SESSION_BUSY —— 用户在对端界面上却看不到任何
    // 正在跑的对话（那条会话不属于任何项目）。
    if (req.socket) {
      req.socket.once('close', () => {
        if (finished) return;
        abortTurn();
        if (activeSessionKey) armSessionAbandon(activeSessionKey, acquiredTurn?.token);
      });
    }

    try {
      // 加载或新建 session
      let session;
      let isNew = false;
      const currentProjectCwd = typeof getCurrentProjectPath === 'function'
        ? getCurrentProjectPath()
        : process.cwd();
      const bodyCwd = String(req.body?.cwd || '').trim();
      if (!isHub && !cloudRelayAsk && bodyCwd && normalizeCwd(bodyCwd) !== normalizeCwd(currentProjectCwd)) {
        send({ type: 'error', error: '当前页面项目与服务端项目不一致，请刷新后重试', code: 'PROJECT_MISMATCH' });
        finished = true;
        return res.end();
      }

      if (sessionIdInput) {
        try {
          session = await readSession(sessionIdInput);
        } catch (err) {
          if (err.statusCode === 404) {
            send({ type: 'error', error: '会话不存在' });
            finished = true;
            return res.end();
          }
          throw err;
        }
        if (peerAsk) {
          // 存量远端会话当时被写成了"hub 的项目"：这里顺手迁成项目中立，否则它在
          // 任何一个项目窗口里都被过滤掉，等于永远打不开。
          //
          // 就地落盘（不等本轮结束）：这一轮后面还可能因为没配模型 / 断网直接收尾，
          // 那些路径不会写 session，迁移就得再等一次成功的轮次 —— 而在此之前它仍然
          // 被项目过滤掉，用户也就没机会让它成功跑一轮。
          if (session.cwd || session.source !== 'peer') {
            session.cwd = '';
            session.source = 'peer';
            await writeSession(session.sessionId, session).catch((err) => {
              logger.warn(`[agent] 远端会话迁移到项目中立失败(本轮继续): ${err?.message || err}`);
            });
          }
        } else if (!isHub && !cloudRelayAsk && session.cwd && normalizeCwd(session.cwd) !== normalizeCwd(currentProjectCwd)) {
          send({ type: 'error', error: '该会话属于其他项目，无法在当前项目中继续', code: 'PROJECT_MISMATCH' });
          finished = true;
          return res.end();
        }
        // 引擎在会话**建立时就锁死**，中途不许换。
        // 为什么：各家 CLI 的续聊标识互不通用（claude --resume / opencode --session /
        // codex exec resume / codebuddy --resume / pi --session 的 id 也互不认），
        // 而且历史消息格式不同
        // （我们存的是 OpenAI chat completions 形状，喂给 claude 没有意义）。允许中途
        // 切换的表现是"看起来切了，上下文却串了"—— 与工作台 taskExecutor.ts 注释里那条
        // "续哪个执行器由上一轮 job.agent 决定"同源。
        const requestedEngine = req.body?.engine === undefined
          ? null
          : normalizeAgentEngine(req.body?.engine);
        const sessionEngine = normalizeAgentEngine(session.engine);
        if (requestedEngine && requestedEngine !== sessionEngine && Array.isArray(session.messages) && session.messages.length > 0) {
          send({
            type: 'error',
            error: `该会话由 ${engineLabel(sessionEngine)} 运行，无法中途切换引擎。请新建会话再选 ${engineLabel(requestedEngine)}。`,
            code: 'ENGINE_LOCKED'
          });
          finished = true;
          return res.end();
        }
        session.engine = sessionEngine;
      } else {
        session = {
          version: 1,
          sessionId: genSessionId(),
          title: '(新会话)',
          // 远端提问单独标 source：列表里能一眼认出"这条不是我在这台机器上开的"，
          // 也是它不归属任何项目的显式标记（cwd 留空）。
          source: peerAsk ? 'peer' : 'web',
          cwd: peerAsk ? '' : (cloudRelayProjectPath || currentProjectCwd),
          // 会话级工作区选择（空 = 不设定，由 Agent 自行查找；见 fileSpace.js）
          fileSpace: '',
          model: '',
          // 引擎：gai（内置，默认）| claude | opencode | codex | codebuddy | pi
          engine: normalizeAgentEngine(req.body?.engine),
          // 外部 CLI 自己的续聊标识（claude session_id / opencode sessionID /
          // codex thread_id / codebuddy session_id / pi 的 session header id）。
          // g ai 用不到，留着空串。
          engineSessionId: '',
          // 外部引擎的会话级模型（hub 模型名，来自 config.models 的 model 字段）。
          // 新建会话时按请求 body.model 落定，续聊沿用同一条。
          engineModel: '',
          createdAt: nowIso(),
          updatedAt: nowIso(),
          messages: []
        };
        isNew = true;
      }

      // 文件空间：请求显式带了 fileSpace 才更新（'' = 清除；缺省沿用会话原值）。
      // 远端提问的会话不属于任何项目，忽略此字段。
      if (hasFileSpaceField && !peerAsk) {
        const resolved = await resolveFileSpace(rawFileSpace);
        if (!resolved.ok) {
          send({ type: 'error', error: resolved.error, code: 'BAD_FILE_SPACE' });
          finished = true;
          return res.end();
        }
        if ((session.fileSpace || '') !== resolved.path) session.fileSpace = resolved.path;
        rememberFileSpace(session.sessionId, resolved.path);
      } else if (!hasFileSpaceField && !peerAsk) {
        // 没带字段：若用户在生成期间通过 PUT 换过空间，以进程内最新值为准
        const live = recallFileSpace(session.sessionId, undefined);
        if (live !== undefined && (session.fileSpace || '') !== live) session.fileSpace = live || '';
      }

      // 本轮占用该会话（finally 里释放）。
      // 已有会话在请求入口就占了（上面那段）；这里只补"新建会话"的情况 ——
      // sessionId 是刚生成的，入口时还不存在，没法提前占。
      if (!acquiredTurn) {
        acquiredTurn = acquireSessionTurn(session.sessionId, {
          abort: abortTurn,
          onAbandon: stopTurnStream,
          stage: 'preparing',
        });
        if (!acquiredTurn) {
          send({ type: 'error', code: 'SESSION_BUSY', error: '该会话正在生成中，请等它结束后再发送' });
          finished = true;
          return res.end();
        }
        activeSessionKey = session.sessionId;
        // 新建会话的闸到这一步才占上：如果客户端在这之前就断了（socket close 已经
        // 触发过 abort），上面那段兜底还挂不上任何 key，这里补一次。
        if (abortController.signal.aborted) {
          armSessionAbandon(session.sessionId, acquiredTurn.token);
        }
      }

      // ── 轮次内检查点落盘 ──────────────────────────────────────
      //
      // 原先整轮只在最后写一次盘，代价是：跑到一半后端重启 / 进程崩掉，这一轮的
      // 内容全丢，磁盘上甚至没有这个会话（左栏随之留下一条点开就 404 的幽灵，
      // 见上面预落盘那段）。用户的原话是"这个不能随时写入么"——能，但不能按
      // 增量写：一轮几千个 token，等于把磁盘当缓冲区用。
      //
      // 折中是按 CHECKPOINT_MS 节流：崩了最多丢这两秒，正常一轮多几十次原子写
      // （一次 100~200KB，SSD 上几毫秒）。想看实时进度请走 SSE，这里只负责"别丢"。
      //
      // 写必须串行：同一份文件两次 rename 交错时，慢的那次会把新内容盖回旧的。
      // 用一个单槽队列：正在写的时候又要求写，就合并进"下一份"（写的时候取的是
      // session 引用，序列化发生在真正落笔那一刻，天然是最新内容）。
      // 积压上限 1 —— 磁盘卡住时不能让队列无限长。
      let persistChain = Promise.resolve();
      let persistBacklog = 0;
      let lastPersistError = null;
      // force=true 用于"这一轮结束了，必须把最终版写下去"：此时不能被合并掉，
      // 否则在写队列正忙时可能只写进去一份更早的快照，最终内容反而丢了。
      flushSession = (opts = {}) => {
        if (!opts.force && persistBacklog >= 1) return persistChain;
        persistBacklog += 1;
        persistChain = persistChain.then(async () => {
          try {
            // 写盘前把「进程内最新 fileSpace」回填：避免生成期间用户在输入框换的空间被旧对象盖回
            const liveSpace = recallFileSpace(session.sessionId, undefined);
            if (liveSpace !== undefined) session.fileSpace = liveSpace || '';
            session.updatedAt = nowIso();
            await writeSession(session.sessionId, session);
            lastPersistError = null;
          } catch (err) {
            // 由下面的定时器统一记一条，避免磁盘异常时每 2 秒刷一行日志
            lastPersistError = err;
          } finally {
            persistBacklog -= 1;
          }
        });
        return persistChain;
      };

      // 脏检查只看"条数 + 末条长度"：工具循环里正文增量只动最后这一条，
      // 每 2 秒算一次这两个数的代价可以忽略，比整份 JSON.stringify 便宜得多。
      let checkpointSig = '';
      checkpointTimer = setInterval(() => {
        if (lastPersistError) {
          logger.warn(`[agent] 检查点落盘失败(本轮继续): ${lastPersistError?.message || lastPersistError}`);
          lastPersistError = null;
        }
        const last = session.messages[session.messages.length - 1];
        const sig = `${session.messages.length}:${typeof last?.content === 'string' ? last.content.length : 0}`;
        if (sig === checkpointSig) return;
        checkpointSig = sig;
        flushSession();
      }, CHECKPOINT_MS);

      // 附件落盘（拿到绝对路径后再把路径交给模型）。落盘失败不该拖垮整轮对话：
      // 拿不到路径最多是模型看不到附件，用户仍能正常对话。
      const attachments = await saveAgentAttachments(rawAttachments, {
        onSkip: (info) => console.warn('[agent] 附件被忽略:', info.name, info.reason)
      }).catch((err) => {
        console.warn('[agent] 附件落盘失败:', err?.message || err);
        return [];
      });

      // 获取模型配置。**只有内置 g ai 需要** —— 外部 CLI 用自己的模型与配置
      // （claude/opencode/codex 各自的 CLI 配置；本机上 Codex 甚至是走本地代理跑
      //  deepseek-v4.1-flash）。为外部引擎要求"先在设置里配模型"是错的：
      // 明明能跑，却先被一道无关的校验拦住。
      const useExternal = isExternalEngine(session.engine);
      // 跨机器 g ai：engine 形如 `peer:<对端 id>` —— 这一轮直接问对端（见 runPeerTurn.js）。
      const usePeer = isPeerEngine(session.engine);
      // 外部 CLI 引擎没有"续跑半轮"这回事：每一轮都是新 spawn 一个进程，会话状态在它自己那边
      //（engineSessionId），服务端手上没有可回灌的中途状态。与其装作能重试、把整段 prompt
      // 再喂一遍（模型会把活重干一次），不如明确告诉用户走"重新发一条"。
      // 跨机器 g ai 同理：对端是一问一答，本机没有"半轮"可续。
      if (resume && (useExternal || usePeer)) {
        send({ type: 'error', error: `${engineLabel(session.engine)} 引擎暂不支持重试上一轮，请重新发送这条消息。`, code: 'ENGINE_NO_RETRY' });
        finished = true;
        return res.end();
      }
      let model = null;
      // 默认模型失败时按配置顺序依次尝试的备用模型（不含默认模型自己）
      let fallbackModels = [];
      let requestBudget = null;
      // 外部引擎这一轮的原始配置（算网关 env 用；读不到就是 null → 保持旧行为）
      let externalRawConfig = null;
      // 派发相关的两个全局设置（ui 段）：这一轮要不要主动派、有没有优先级链。
      // 缺省口径写在这里而不是 loadConfig 里：`raw.ui` 存在但缺这两个键时
      // loadConfig **不会**补默认值（它只在整段 ui 缺失时回 defaultConfig.ui）。
      let dispatchProactive = true;
      let dispatchPriority = [];
      // 跨机器 g ai 不需要本机模型配置（对端用它对端自己的模型）
      if (!useExternal && !usePeer) {
        try {
          if (!configManager) throw new Error('configManager 不可用');
          const rawConfig = await configManager.readRawConfigFile();
          // 不能直读 rawConfig.models：内置免费模型不落盘（见 resolveModels 的注释）
          const models = resolveModels(rawConfig);
          // 候选链与其它 AI 功能同口径：默认模型排第一、其余按配置顺序跟上（最多 3 个）。
          // 这里只决定「试谁、按什么顺序」，真正的轮内切换在 agentChat 的每次 LLM 请求上。
          // 会话级模型（与外部引擎同一口径）：请求带了 model 且能在配置里找到 → 拿它当首选
          // （g ai 允许中途换模型，每轮都可以带）；否则沿用上次落定的 session.engineModel；
          // 都没有 → 默认模型打头。选中的模型之外，默认模型照旧按兜底顺序跟在后面。
          const requestedModel = typeof req.body?.model === 'string' ? req.body.model.trim() : '';
          const pickByModel = (value) => (value
            ? models.find(m => m && String(m.model || '').trim() === value && String(m.baseURL || '').trim()) || null
            : null);
          const pickedModel = pickByModel(requestedModel) || pickByModel(String(session.engineModel || '').trim());
          let chain = buildModelFallbackChain(models);
          if (pickedModel && chain[0] !== pickedModel) {
            chain = [pickedModel, ...chain.filter(m => m !== pickedModel)].slice(0, MAX_FALLBACK_MODELS);
          }
          model = chain[0] || models.find(m => m.isDefault) || models[0];
          fallbackModels = chain.slice(1);
          // 落定这一轮实际用的模型：会话列表/续聊/前端模型片都读 session.engineModel
          session.engineModel = model?.model ? String(model.model) : '';
          // 请求预算：全局配置 aiMaxRequestTokens（缺省/越界由 resolveRequestBudget
          // 兜底夹取），与 CLI `g ai`、设置页保存回执共用同一份解析 —— 别在这里另算。
          requestBudget = resolveRequestBudget(rawConfig.aiMaxRequestTokens);
          // 派发策略：只认布尔，脏值按"开"（这是默认值，见 config.js 的 defaultConfig.ui）
          dispatchProactive = typeof rawConfig?.ui?.agentProactiveDispatch === 'boolean'
            ? rawConfig.ui.agentProactiveDispatch
            : true;
          // 优先级链只用来判断"要不要锁死执行器"；正常交互轮的具体执行器由前端按
          // 可用性算好后随请求体 dispatchExecutor 传上来，无人值守处由服务端解析
          dispatchPriority = normalizeExecutorPriority(rawConfig?.ui?.dispatchExecutorPriority);
        } catch (err) {
          send({ type: 'error', error: '读取 AI 配置失败: ' + err.message });
          finished = true;
          return res.end();
        }
        if (!model) {
          send({ type: 'error', error: '未配置 AI 模型，请先在通用设置中添加模型' });
          finished = true;
          return res.end();
        }
        // 更新 session 的 model 信息
        session.model = `${model.model || ''} (${model.name || ''})`;
      } else {
        // 外部引擎：不落具体模型名（它随 CLI 自己的配置变），只记引擎，便于列表里辨认
        session.model = '';
        // 外部引擎的派活走 MCP（`g mcp call workbench_dispatch`），策略段同样吃
        // ui.agentProactiveDispatch —— 读不到就按默认（开）。不能让它停在默认值上不读配置，
        // 否则用户关掉「主动派活」后外部引擎仍会自己派。
        if (useExternal) {
          try {
            const rawConfig = await configManager?.readRawConfigFile?.();
            externalRawConfig = rawConfig || null;
            if (typeof rawConfig?.ui?.agentProactiveDispatch === 'boolean') {
              dispatchProactive = rawConfig.ui.agentProactiveDispatch;
            }
            // 会话级模型：新建 / 还没跑过的会话用请求里的 model（找不到回落默认），
            // 已有消息的会话沿用 session.engineModel（续聊不换模型）。
            // 「跟随 CLI 自带模型」的哨兵原样保留（resolveExternalSessionModel）——
            // 之后 runExternalTurn 拿它算网关时 resolveExternalModel 返回 null → 不注入 env。
            const canPickModel = isNew
              || !Array.isArray(session.messages)
              || session.messages.length === 0
              || !session.engineModel;
            const requestedModel = canPickModel
              ? (req.body?.model ?? session.engineModel)
              : session.engineModel;
            session.engineModel = resolveExternalSessionModel(rawConfig, requestedModel);
          } catch (err) {
            logger.warn(`[agent] 读取外部引擎网关/模型配置失败，按默认处理: ${err?.message || err}`);
          }
        }
      }

      // 工作目录：会话归属目录（cwd，决定列表过滤 / 项目归属）与「文件空间」分开；
      // 用户为本会话选了文件空间时，工具 / CLI 子进程都以它作为实际工作目录。
      const baseCwd = session.cwd || (typeof getCurrentProjectPath === 'function' ? getCurrentProjectPath() : process.cwd());
      let activeFileSpace = String(session.fileSpace || '').trim();
      if (activeFileSpace) {
        const check = await resolveFileSpace(activeFileSpace);
        if (!check.ok) {
          logger.warn(`[agent/chat] 会话 ${session.sessionId} 的文件空间不可用(${activeFileSpace}): ${check.error}，本轮退回会话工作目录`);
          activeFileSpace = '';
          session.fileSpace = '';
        } else {
          activeFileSpace = check.path;
        }
      }
      const cwd = activeFileSpace || baseCwd;
      // 每轮现拼的文件空间说明（只进请求副本 / prompt 前缀，不落会话历史）
      const fileSpaceBlock = buildFileSpaceBlock({ fileSpace: activeFileSpace, cwd, locale });

      // 常用目录状态块：白名单过滤（只认配置里的最近目录）+ 拼成事实块。
      // 与 /summary 的差别：那里读不到白名单就**拒答**（它的全部意义就是解读这批目录），
      // 这里读不到只是**少一段上下文** —— 用户是在正常聊天，不该因为读不到目录列表而发不出消息。
      let dirStatusBlock = '';
      if (dirStatusItems.length > 0) {
        try {
          const recentDirs = (await configManager?.getRecentDirectories?.()) || [];
          const targets = filterToRecentDirs(dirStatusItems, recentDirs);
          if (targets.length > 0) dirStatusBlock = buildDirStatusBlock(targets, locale, dirSummary);
        } catch (err) {
          logger.warn(`[agent/chat] 常用目录状态注入失败,本轮跳过: ${err?.message || err}`);
        }
      }

      // 编排台左栏此刻选中的项目（界面焦点）。只进**请求副本 / prompt 前缀**，
      // 不落会话历史：焦点是界面当下的状态，落库后用户换了选择，旧焦点会继续误导模型。
      // 空串 = 没有焦点（"全部项目"），两条引擎链路的行为与改造前逐字节一致。
      const workspaceFocusBlock = buildWorkspaceFocusBlock({
        path: workspaceFocus?.path || '',
        name: workspaceFocus?.name || '',
        cwd,
        locale,
      });

      // 用户固定提示词（g ai 默认提示词 + 派发提示词，见 chatPrompts.js）。
      // 在这里解析**一次**、两条引擎链路共用：内置引擎走请求副本（runAgentTurn 的
      // promptSection），外部 CLI 引擎没有副本可注入，只能拼进 prompt 前缀。
      // 两处各解析一次的话，改设置后两条链路生效时机就会分叉。
      // 取不到就当没配 —— 它是锦上添花，不该让用户这条消息发不出去。
      let promptSection = '';
      try {
        promptSection = await resolveChatPromptSection({ cwd, locale });
      } catch (err) {
        logger.warn(`[agent/chat] 取用户固定提示词失败,本轮跳过注入: ${err?.message || err}`);
      }

      // 推 meta
      send({
        type: 'meta',
        sessionId: session.sessionId,
        isNew,
        title: isNew ? autoTitle([{ role: 'user', content: userMessage }]) : session.title
      });

      // 新会话先落一次盘（草稿）。
      //
      // 写盘原先只发生在轮次结束（见下面 writeSession 那段），于是第一轮跑到一半
      // 后端重启 / 进程崩掉时，这条会话在磁盘上从来没存在过 —— 而前端左栏已经按
      // meta 把它显示了（还会因为「点过停止」把它记进 pendingPersistIds 一直保留），
      // 结果就是一条点开必报「会话不存在」的幽灵条目。
      // 2026-11-03 实测：ag-mvzh17c0-kb8ihnqm 在 hub.log 里连刷四次 404。
      // 这里先落一份空壳，最坏情况是"打开只有这条 user 消息"，至少不是一个死链。
      // 失败不拖垮本轮：这一轮照常跑，最坏情况退回原来的行为。
      if (isNew) {
        try {
          session.title = autoTitle([{ role: 'user', content: userMessage }]);
          session.updatedAt = nowIso();
          await writeSession(session.sessionId, session);
        } catch (err) {
          logger.warn(`[agent] 新会话预落盘失败(本轮继续): ${err?.message || err}`);
        }
      }

      // dispatch_task 的注入闸门：**只有右下角 g ai 悬浮面板（AgentView）发起的对话**
      // 才有派发能力（前端在请求体里带 allowDispatch: true）。
      //
      // 为什么不无条件开放：派发是真有副作用的动作 —— 建任务 + 默认立刻起一个本地 CLI
      // 进程。在编辑器面板里聊天时，用户预期的是"回答我"，让模型突然往外派活属于越权；
      // 那个入口的行为保持改造前不变（工具表里有它，但调用会拿到一句明确的 unavailable，
      // 见 tools.js 的 toolDispatchTask）。
      const dispatchTask = req.body?.allowDispatch === true
        ? (payload) => runDispatchTask({
          dispatch: dispatchInstruction,
          payload,
          // 控制台当前的选择：勾选框（要不要带预设提示词）+ 选中的执行器。
          // 用户界面上做过的选择不能因为"这活是 agent 派的"就失效。
          // 但优先级链非空时执行器由链路说了算 —— 前端已按可用性算好，见 forceExecutor。
          defaults: {
            executor: typeof req.body?.dispatchExecutor === 'string' ? req.body.dispatchExecutor : '',
            useDefaultPrompt: req.body?.dispatchUseDefaultPrompt !== false,
            forceExecutor: dispatchPriority.length > 0,
          },
          // 派发成功且真的开跑了 → 盯住它，完成后自动唤醒本会话汇报（dispatchWatch）。
          // 只建不跑的任务不盯：它躺在看板等用户点执行，那是用户自己盯着看的活动。
          onDispatched: (result) => {
            if (!result?.ran || !result?.task?.id) return;
            const registered = dispatchWatch.register({
              taskId: result.task.id,
              sessionId: session.sessionId,
              taskTitle: result.task.title || '',
              projectPath: result.target?.path || '',
            });
            if (registered) {
              logger.info(`[agent] 盯住派发任务 ${result.task.id}，完成后唤醒会话 ${session.sessionId}`);
            }
          },
        })
        : undefined;

      // 派活策略段：只有真有派发能力时才注入。关掉主动派活时注入的是**反向**约束
      // （工具还在工具表里，schema 本身就在邀请它派活 —— 少注入一段等于没约束）。
      const dispatchPolicySection = dispatchTask
        ? buildDispatchPolicySection({ proactive: dispatchProactive, locale })
        : '';

      // 本轮用时记录要对齐到"第几条 user 消息"，这个序号必须在本轮消息入栈**之前**取：
      // 失败轮次会把刚塞进去的 user 消息弹掉，事后按消息数数出来的序号会指向上一条，
      // 把别人跑完的那一轮覆盖掉（见 cli/ai/sessionStore.js 的 recordTurnTiming）。
      const turnIndex = (Array.isArray(session.messages) ? session.messages : [])
        .filter(m => m?.role === 'user').length;
      // 续跑的是**已经数过的那一轮**：那条 user 消息还在会话里，本轮不该另占一个槽
      //（另占的话，这条消息的用时会被写成两份、界面上看到两个数）。
      // recordTurnTiming 按 turnIndex 覆盖，所以重试成功后的用时正好把失败那次盖掉。
      const effectiveTurnIndex = resume ? Math.max(0, turnIndex - 1) : turnIndex;
      // 本轮 token 用量（归一化形状：{ inputTokens, outputTokens, totalTokens, cachedTokens, reasoningTokens }）。
      // 内置引擎 / 外部引擎各自从 runAgentTurn / runExternalTurn 的返回值里取；没有就是 null。
      let turnUsage = null;

      if (useExternal) {
        // 外部 CLI 引擎：CLI 自己跑循环，服务端只做 spawn + 事件翻译。
        // 工作区状态块走 prompt 前缀（见 runExternalTurn 文件头：往项目里写
        // AGENTS.md/CLAUDE.md 会弄脏用户工作区，且各家读取口径实测不一致
        // （claude 只读 CLAUDE.md、codex 只读 AGENTS.md、opencode 两个都不读、
        //   pi 两个都读 —— 见 runExternalTurn 文件头）。
        let promptPrefix = '';
        if (typeof getContextBlock === 'function') {
          try { promptPrefix = await getContextBlock({ locale }); } catch (err) { logger.warn(`[agent] 外部引擎状态块获取失败: ${err?.message || err}`); }
        }
        // 常用目录状态块与内置引擎走同一份字符串（外部引擎没有"请求副本"可注入，
        // 这段前缀只作用在本轮 prompt 上，不会写进项目里的任何文件）
        if (dirStatusBlock) {
          promptPrefix = promptPrefix ? `${dirStatusBlock}\n\n${promptPrefix}` : dirStatusBlock;
        }
        // 编排台选中的项目（界面焦点）：与内置引擎同一份字符串，只是注入通道不同
        if (workspaceFocusBlock) {
          promptPrefix = promptPrefix ? `${workspaceFocusBlock}\n\n${promptPrefix}` : workspaceFocusBlock;
        }
        // 本会话选定的文件空间（或未设定时的指引）：与内置引擎同一份字符串
        if (fileSpaceBlock) {
          promptPrefix = promptPrefix ? `${fileSpaceBlock}\n\n${promptPrefix}` : fileSpaceBlock;
        }
        // 宿主的当前上下文说明（思维导图页的导图格式约定）。外部引擎那边 openFilePath
        // 根本传不进去，所以这类"宿主才知道的约定"只能走前缀。
        if (docNote) {
          promptPrefix = promptPrefix ? `${docNote}\n\n${promptPrefix}` : docNote;
        }
        // 用户固定提示词排在最前：它是每轮都成立的规则，工作区快照是这一刻的现场。
        // 外部引擎那条链路的 system 提示词是 CLI 自己的，进不去 —— 只能靠这个前缀。
        if (promptSection) {
          promptPrefix = promptPrefix ? `${promptSection}\n\n${promptPrefix}` : promptSection;
        }
        // 扩展接入块：外部 CLI 看不到 g ai 的扩展层 —— Skill 清单（只给路径，靠它自己读）、
        // 已配置的 MCP 清单，以及 `g mcp call`（调用 zen 自己的工具，含派发）。
        // 用独立的 buildExternalExtensionSection 而不是 g ai 的 promptSuffix：后者会说
        // "MCP 工具已挂在你的工具列表里"，对外部引擎是假话（详见该模块文件头）。
        try {
          const extensions = await getWebExtensions({ cwd, locale });
          const extensionBlock = buildExternalExtensionSection({
            skills: extensions?.skills || [],
            mcpServers: summarizeMcpServers(extensions),
            locale,
          });
          if (extensionBlock) {
            promptPrefix = promptPrefix ? `${promptPrefix}\n\n${extensionBlock}` : extensionBlock;
          }
        } catch (err) {
          logger.warn(`[agent] 外部引擎扩展接入块生成失败，本轮跳过: ${err?.message || err}`);
        }
        // 派活策略：外部引擎没有 dispatch_task 工具，通过 `g mcp call workbench_dispatch`
        // 调同一个派发实现（dispatchInstruction.js）。不注入的话模型不知道能派/怎么派。
        // 命令里带上本会话 id：派发后任务跑完会通知并唤醒本会话（与 g ai 同闭环）。
        if (dispatchTask) {
          const externalDispatchPolicy = buildDispatchPolicySection({
            proactive: dispatchProactive,
            locale,
            toolCmd: buildExternalDispatchCmd(session.sessionId),
          });
          if (externalDispatchPolicy) {
            promptPrefix = promptPrefix ? `${promptPrefix}\n\n${externalDispatchPolicy}` : externalDispatchPolicy;
          }
        }
        // 图片附件转成文件路径交给 CLI（它们收路径不收 base64）。走同一套落盘校验。
        const imageAttachments = images.map((u, i) => ({ name: `pasted-${i + 1}.png`, dataUrl: u }));
        const imageFiles = imageAttachments.length > 0
          ? await saveAgentAttachments(imageAttachments, {
            onSkip: (info) => console.warn('[agent] 图片附件被忽略:', info.name, info.reason)
          }).catch((err) => {
            console.warn('[agent] 图片附件落盘失败:', err?.message || err);
            return [];
          })
          : [];
        const filePaths = [...attachments.map(a => a.path), ...imageFiles.map(f => f.path)];

        const externalResult = await runExternalTurn({
          session,
          engine: session.engine,
          userMessage,
          cwd,
          promptPrefix,
          filePaths,
          model: session.engineModel || undefined,
          rawConfig: externalRawConfig,
          signal: abortController.signal,
          send,
          onChild: (child) => { activeChild = child; },
        });
        turnUsage = externalResult?.usage ?? null;
      } else if (usePeer) {
        // 跨机器 g ai：这一轮直接问对端机器上的 g ai（见 runPeerTurn.js）
        await runPeerTurn({
          session,
          userMessage,
          signal: abortController.signal,
          send,
        });
      } else {
        // 运行 agent 循环（内置 g ai：服务端跑 LLM + 工具）
        const agentResult = await runAgentTurn({
          session,
          model,
          // 默认模型不可用时的备用候选（按配置顺序，最多 2 个）：模型调用失败且本轮
          // 还没吐出任何内容时，agentChat 会依次换用它们继续这一轮
          fallbackModels,
          userMessage,
          images,
          cwd,
          locale,
          openFilePath,
          docNote,
          attachments,
          dirStatusBlock,
          // 编排台左栏选中的项目（请求副本注入，不落历史）
          workspaceFocusBlock,
          // 本会话选定的文件空间（请求副本注入，不落历史）
          fileSpaceBlock,
          signal: abortController.signal,
          send,
          onChild: (child) => { activeChild = child; },
          askUser: (args, meta = {}) => waitForAgentAnswer({
            sessionId: session.sessionId,
            interactionId: meta.interactionId,
            question: args.question,
            options: Array.isArray(args.options) ? args.options : [],
            allowFreeText: args.allowFreeText !== false,
            multiple: args.multiple === true,
            send,
            signal: abortController.signal,
          }),
          dispatchTask,
          listProjects,
          registerProject,
          taskStatus,
          askPeer,
          listPeers,
          getContextBlock,
          // 每轮请求的上下文预算（解析结果）。agentChat 拿它调 prepareRequestMessages，
          // 与 CLI turn.js 同一条口径。
          requestBudget,
          // 重试上一轮：不再压 user 消息，接着会话现有的尾巴跑
          resume,
          // 用户固定提示词（上面已解析）。显式传 —— 不传的话 runAgentTurn 会自己再读一遍
          // 配置文件，同一轮里读两次同一份配置纯属浪费
          promptSection,
          // 派活策略（只有真有 dispatch 能力时非空）。同样只进请求副本
          dispatchPolicySection
        });
        turnUsage = agentResult?.usage ?? null;
      }

      // 本轮用时：落盘的那份和推给前端的那份**用同一个数**。
      // 让前端自己再算一遍（从它发请求到收到 done）必然与落盘值差出一点，刷新一下
      // （改读文件里的数）就会变，看着像同一轮有两个用时。
      const durationMs = Date.now() - turnStartedAt;
      recordTurnTiming(session, { turnIndex: effectiveTurnIndex, durationMs, usage: turnUsage });
      // 收尾事件：前端拿它给这条回答定格「本轮用时」并写入 token 用量。放在 done / error 之后 ——
      // 中断（点停止、客户端断开）的轮次同样有值时，被停止的那一轮也能看到跑了多久。
      send({ type: 'turn_done', turnIndex: effectiveTurnIndex, durationMs, usage: turnUsage });

      // 更新标题(新会话从第一条 user 消息自动生成)
      if (isNew) {
        session.title = autoTitle(session.messages);
      }

      // 持久化。中止(用户点"停止")的轮次同样要落盘 —— 磁盘上没有这条会话时，
      // 前端停止后立刻刷新列表会把左栏这一条整个吞掉（表现为"一停止任务就没了"）。
      //
      // 例外：被宽限兜底放弃的轮次不落盘。那种情况说明点了停止之后这一轮 3 秒都没
      // 退出（卡在不响应 signal 的 await 上），闸已经被强制放给新一轮了 —— 这里再写
      // 一次只会把新一轮的快照覆盖掉。它也没有读者：前端流早断了，内存里那份 session
      // 对象随本轮结束一起消失。
      if (acquiredTurn?.abandoned) {
        logger.warn(`[agent] 轮次停止超时未退出，已放弃并跳过落盘: ${session.sessionId}`);
      } else {
        // 走同一个串行队列：检查点可能还在写，这里排队等它写完再落最终版，
        // 否则两次 rename 交错会把最终内容盖回旧的。
        await flushSession({ force: true });
        finalPersisted = true;
      }
      enforceRetention().catch(() => {});

      finished = true;
      res.end();
    } catch (err) {
      send({ type: 'error', error: '智能体对话失败: ' + (err?.message || String(err)) });
      finished = true;
      res.end();
    } finally {
      clearInterval(heartbeat);
      if (checkpointTimer) clearInterval(checkpointTimer);
      // 异常 / 中止路径也保住内容：原先 catch 里完全没有 writeSession，
      // 一轮跑到一半出错（模型报错、工具崩、外部 CLI 退出）就等于整轮蒸发。
      // 正常路径已经写过，用 finalPersisted 跳过，避免同一份内容写两遍。
      if (flushSession && !finalPersisted && !acquiredTurn?.abandoned) {
        await flushSession({ force: true });
      }
      // 带 token 释放：闸可能已被宽限兜底放给了新一轮，那一次释放必须无效，
      // 否则会把别人的占用一起删掉（原先是无主 release，正好漏这一下）。
      if (activeSessionKey) releaseSession(activeSessionKey, acquiredTurn?.token);
    }
  });

  // 把生成器交出去:调用方(server/index.js)要在服务启动后预热一次快照,
  // 覆盖"g ui 刚启动"这个时机。预热调用刻意留在**生产入口**而不是这里 ——
  // 单测会调 registerAgentRoutes 四次,预热写在这里等于测试机上 spawn 四轮 gh。
  // 调度器同理:这里只建实例(单测调用不会真的开跑),start() 由生产入口调。
  return { snapshotter: workspaceSnapshotter, scheduler: scheduleScheduler };
}
