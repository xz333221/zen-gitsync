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
// 「派发任务完成 → 自动唤醒派发它的那条 g ai 会话」。
//
// 背景见 agentRoutes.js 里 dispatch_task 的老文案："跑完会有任务完成提示" ——
// 那条提示只是给**用户**的 UI toast，模型自己一轮结束就"睡着"了：既没有查询
// 工具，也没有任何回调能把"任务跑完了"注回会话。于是每条派发任务的收尾都
// 变成模型对用户说"跑完后提示我一声，我来触发"，人被当成了轮询器。
//
// 这块补齐闭环的三件事：
//   1. register()：派发成功时记下 taskId → 来源会话（agentRoutes 的
//      runDispatchTask onDispatched 回调里调）；
//   2. handleJobUpdate()：job 进终态（taskRunner publish 的 'job:update'，
//      由 agentRoutes 订阅 jobStore 的 bus 转发进来）→ 弹掉监听，往来源会话
//      注入一条系统通知 user 消息并跑完整一轮 runAgentTurn —— 模型读到结果、
//      向用户汇报、继续答应过的后续动作；
//   3. 会话闸被占（用户正在那聊 / 别的轮次在跑）→ 按固定间隔重试，别跟用户抢。
//      反过来，唤醒轮**占着闸**时用户发消息可以抢占它（对话路由 busy 路径看到
//      WAKE_TURN_STAGE 就掐断汇报轮接着跑）—— 汇报轮无人观看，用户优先。
//
// 设计约束：
//   - 一条任务只唤醒一次：注册即消费（终态到达就弹掉监听）。用户之后手动重跑
//     同一条任务，属于用户自己盯着看的活动，不该再往会话里塞通知。
//   - **但这一轮自己跑挂了要补跑**（2026-12-11）：上游抖一下 / 空回复，原来就永久
//     沉默，用户只看到卡片"执行成功"、会话里没有汇报。补跑最多 MAX_WAKE_RETRIES 次，
//     且靠会话里那条 `taskId=` 认路 —— 已有通知就 resume 续跑，绝不重复注入。
//   - 监听表是**内存态**：g ui 重启期间跑完的任务不会补唤醒（重启后 hydrateJobs
//     会把 running 降级成 error，那一刻会话闸/模型都未必可用，宁缺勿滥）。
//   - 唤醒轮跑 runAgentTurn 的方式与 scheduler.executeTask 同一套（共享闸、
//     无人值守 askUser、落盘会话），不走 HTTP —— 它没有 SSE 观众，前端靠
//     sessions_changed 的目录事件静默重拉看到新消息。**没有观众就不能只 send**：
//     异常收尾要写进会话（runAgentTurn 的 unattended 分支），否则历史永远悬空。

import { logger as defaultLogger, nowIso } from './shared.js';
import { recordTurnTiming } from '../../../../cli/ai/sessionStore.js';

/** 唤醒轮的硬上限：无人值守必须有兜底，比 scheduler 的 60 分钟短 —— 汇报不该比干活久 */
export const WAKE_TURN_MAX_MS = 15 * 60_000;
/** 会话被占时的重试间隔与次数：30s × 40 ≈ 20 分钟 */
export const DEFAULT_RETRY_DELAY_MS = 30_000;
export const DEFAULT_MAX_RETRIES = 40;

/**
 * 唤醒轮自己跑失败后，最多再补跑几次。
 *
 * 以前是「注册即消费」——一次失败就永远沉默，用户看到任务卡片写着"执行成功"，
 * 会话里却没有任何汇报，也不知道为什么（2026-12-11 用户报的就是这个）。
 * 只补一次：失败多半是上游抖一下，再拖下去用户早就自己接着问了。
 */
export const MAX_WAKE_RETRIES = 1;

/**
 * 这些失败值得补跑：请求失败 / 空回复 / 输出被截断都是上游抖动，重跑一次通常就有了。
 * `aborted` 不补（可能是用户自己点了停止或撞上 15 分钟上限，再跑一轮等于不听劝阻），
 * `max-iterations` 也不补（继续跑还是同一个死循环）。
 */
/**
 * 唤醒轮被用户消息抢占后，最多重新排几次队。
 *
 * 抢占意味着这一轮的**通知与回复都没落盘**（runWakeTurn 直接跳过最终写），而用户
 * 往往正是发了句"做完了吗"把它顶掉的 —— 就这样丢掉，他永远等不到答复。
 * 重新排队 = 等用户那一轮结束（放闸事件）再汇报一次；只给 2 次，免得用户明摆着
 * 不想看汇报、每轮都被强行塞一条。
 */
export const MAX_PREEMPT_REQUEUE = 2;

const RETRYABLE_WAKE_FAILURES = new Set(['request', 'empty', 'truncated', 'threw']);

/**
 * 唤醒轮在会话闸上的 stage 标记。对话路由看到这个 stage 就知道占闸的是
 * 无人观看的后台汇报轮 —— 用户此时发消息应当**抢占**（掐断汇报轮接着跑），
 * 而不是回一句"该会话正在生成中"让人干等十几分钟（见 agentRoutes 的 busy 路径）。
 */
export const WAKE_TURN_STAGE = 'wake-report';

/** 唤醒轮的检查点落盘间隔：与 agentRoutes 轮内检查点同一节奏 */
export const WAKE_CHECKPOINT_MS = 2000;

const JOB_STATUS_LABELS = {
  done: '执行成功',
  error: '执行出错',
  cancelled: '已被用户取消',
};

/** 毫秒 → 「x分y秒」；不足一分钟只给秒。给唤醒通知里那句"用时"用（秒数先取整再拆，避免浮点小数尾巴） */
export function formatDurationMs(ms) {
  const total = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  if (total < 60) return `${total}秒`;
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return seconds ? `${minutes}分${seconds}秒` : `${minutes}分`;
}

/**
 * 拼给模型看的唤醒通知（role:'user' 进会话）。
 *
 * 三段缺一不可：发生了什么（任务、状态、用时）、证据（错误信息 / 输出结尾）、
 * 该干什么（汇报、继续后续动作、别重复派发）。少了第三段，模型要么只回一句
 * "好的"，要么把同一件事再派一遍。
 *
 * 输出只给**结尾**：执行输出大头是工具流水，开头几乎一定是环境探测；模型要的
 * "结果长什么样"在最尾部。纯函数，单测覆盖。
 */
export function buildWakeMessage(entry, job, { outputTailChars = 1500 } = {}) {
  const status = String(job?.status || '');
  const label = JOB_STATUS_LABELS[status] || `状态 ${status || '未知'}`;
  const title = String(entry?.taskTitle || job?.taskTitle || '').trim() || '未命名任务';
  const lines = [];

  let head = `【系统通知】你派发的任务「${title}」（taskId=${entry?.taskId || ''}）已执行结束：${label}`;
  const start = Date.parse(job?.startedAt || '');
  const end = Date.parse(job?.endedAt || '');
  if (Number.isFinite(start) && Number.isFinite(end) && end > start) {
    head += `，用时 ${formatDurationMs(end - start)}`;
  }
  lines.push(`${head}。`);

  if (status === 'error' && job?.error) {
    lines.push(`错误信息：${String(job.error).slice(0, 500)}`);
  }
  if (status === 'cancelled') {
    lines.push('这条任务是被用户手动取消的 —— 不要自动重跑，先向用户确认要不要换一种做法。');
  }
  const output = String(job?.output || '').trim();
  if (output) {
    lines.push(`执行输出结尾（截取）：\n${output.slice(-outputTailChars)}`);
  }
  lines.push(
    '请检查上面的结果并向用户简要汇报（结果、关键产出或失败原因）。'
    + '不要为同一件事重复派发任务；如果之前答应过用户后续步骤（验证 / 提交 / 部署等），继续把它们做完；'
    + '需要查其它任务的进度可以用 task_status 工具。'
  );
  return lines.join('\n');
}

/**
 * 建一个派发监听器。依赖全部注入（与 scheduler.createScheduler 同一做法），
 * 本模块不 import jobStore / sessionGate —— 那两条边由装配层（agentRoutes）接。
 *
 * @param {object} deps
 * @param {(id: string) => Promise<object|null>} deps.readSession     agentSessionStore.read
 * @param {(id: string, session: object) => Promise<void>} deps.writeSession
 * @param {(id: string, options?: object) => object|null} deps.acquireTurn  sessionGate.acquireSessionTurn（null = 被占）；
 *        唤醒轮会传入 { abort, onAbandon, stage } —— abort 是 /api/agent/abort 与用户
 *        消息抢占掐断这一轮的通道，onAbandon 是宽限兜底强制放闸的标志，stage 见 WAKE_TURN_STAGE。
 * @param {(id: string, token?: object) => boolean} deps.releaseTurn  sessionGate.releaseSession
 * @param {Function} deps.runTurn                                     runAgentTurn（测试注入替身）
 * @param {Function} [deps.runExternalTurn]  外部 CLI 引擎的回合执行器（runExternalTurn）。会话 engine 是外部 CLI 时用它代替 runTurn
 * @param {(engine: string) => boolean} [deps.isExternalEngine]  判会话引擎是否外部 CLI（claude/codex/opencode/...）
 * @param {() => Promise<object|null>} [deps.readRawConfig]  读取原始配置（外部引擎唤醒轮算网关 env / 解析模型用）
 * @param {() => Promise<{model:string,name:string,...}>} deps.resolveTurnModel
 * @param {(entry: object) => object|Promise<object>} [deps.buildTurnExtras]
 *        唤醒轮的附加注入（listProjects / dispatchTask / taskStatus / 上下文快照…），
 *        原样展开进 runAgentTurn 的参数。entry 里带 sessionId，链式派发要往**本会话**回挂监听。
 * @param {Function} [deps.findLatestTerminalJob]  注册时补查：派发后任务瞬间终态（spawn 秒败）
 *        时终态事件会抢在 register 前面，靠这个兜住。返回该任务最新的终态 job 或 null。
 * @param {(listener: (sessionId: string) => void) => (() => void)} [deps.subscribeReleases]
 *        sessionGate.onSessionReleased。有它就不靠 30s 轮询抢闸：会话一放闸立刻接上。
 *        没有（老测试 / 未接线）时退化成纯轮询，行为与之前一致。
 * @param {number} [deps.checkpointMs]  唤醒轮的检查点落盘间隔（0 = 关掉；测试用）
 * @param {object} [deps.logger]
 * @param {number} [deps.retryDelayMs] [deps.maxRetries]
 */
export function createDispatchWatch({
  readSession,
  writeSession,
  acquireTurn,
  releaseTurn,
  runTurn,
  runExternalTurn,
  isExternalEngine,
  readRawConfig,
  resolveTurnModel,
  buildTurnExtras,
  logger = defaultLogger,
  retryDelayMs = DEFAULT_RETRY_DELAY_MS,
  maxRetries = DEFAULT_MAX_RETRIES,
  findLatestTerminalJob,
  subscribeReleases,
  checkpointMs = WAKE_CHECKPOINT_MS,
} = {}) {
  /** taskId -> { taskId, sessionId, taskTitle, projectPath } */
  const watched = new Map();
  /**
   * taskId -> { entry, job, claim }：正在等闸的唤醒请求。
   *
   * 为什么要有它（2026-12-11）：主 Agent 会话常连着跑十几分钟一轮，唤醒轮靠 30s
   * 轮询抢闸，日志里实测 5 次「会话持续被占用，放弃唤醒」—— 任务卡片写着已完成，
   * 会话里既没通知也没汇报。现在登记在这里，谁放闸就由释放事件立刻接上；
   * claim 是互斥凭据：事件触发的新调用会顶掉还在 sleep 的轮询循环，避免两者都去抢。
   */
  const pending = new Map();
  const delay = (ms) => new Promise(resolve => setTimeout(resolve, ms));

  function register(entry = {}) {
    const taskId = String(entry.taskId || '').trim();
    const sessionId = String(entry.sessionId || '').trim();
    if (!taskId || !sessionId) return false;
    if (watched.has(taskId)) return false;
    watched.set(taskId, {
      taskId,
      sessionId,
      taskTitle: String(entry.taskTitle || ''),
      projectPath: String(entry.projectPath || ''),
    });
    // 派发后任务可能瞬间终态（spawn 失败、执行器秒退），终态事件抢在注册前面 ——
    // 注册完补查一次，别把这种最快的"完成"漏成永不汇报。
    if (typeof findLatestTerminalJob === 'function') {
      const existing = findLatestTerminalJob(taskId);
      if (existing) {
        handleJobUpdate(existing).catch(err => {
          logger.warn(`[dispatch-watch] 注册补查唤醒失败(taskId=${taskId}): ${err?.message || err}`);
        });
      }
    }
    return true;
  }

  function isWatched(taskId) {
    return watched.has(String(taskId || '').trim());
  }

  function watchedCount() {
    return watched.size;
  }

  /**
   * job 终态入口。返回值给单测断言：{ handled, woken?, reason?, error? }。
   * 只消费自己认识的 taskId；终态判定由调用方（bus 订阅处）负责。
   *
   * @param {object} job 终态 job
   * @param {object} [opts]
   * @param {number} [opts.retry]  补跑序号（0 = 首次）。补跑时 entry 从 opts.entry 进来，
   *        因为首次已经把它从 watched 里摘掉了 —— 补跑不能重新注册，否则用户手动重跑
   *        同一条任务时会多收一条通知。
   * @param {object} [opts.entry]  首次摘下来的监听条目
   * @param {object} [opts.claim]  内部用：释放事件触发的接手凭据（见 pending）
   * @param {number} [opts.preemptCount]  内部用：这一条已经被抢占过几次（见 MAX_PREEMPT_REQUEUE）
   */
  async function handleJobUpdate(job, { retry = 0, entry: presetEntry = null, claim: incomingClaim = null, preemptCount = 0 } = {}) {
    const taskId = String(job?.taskId || '').trim();
    const entry = presetEntry || watched.get(taskId);
    if (!entry) return { handled: false };
    // 注册即消费：首次进来就摘掉监听，用户之后手动重跑同一条任务不该再塞通知。
    // 补跑走 presetEntry，不再依赖这张表。
    if (!presetEntry) watched.delete(taskId);

    // 同一 taskId 只留一个等待者：释放事件触发的新调用带着新 claim 进来，会把还在
    // sleep 的轮询循环顶掉（它在下一圈发现 claim 变了就退场），不会两者同时抢闸。
    const claim = incomingClaim || { token: Symbol('wake'), since: Date.now() };
    pending.set(taskId, { entry, job, claim });
    const queuedAt = Date.now();
    let loggedQueue = false;

    try {
      for (let attempt = 0; ; attempt++) {
        if (pending.get(taskId)?.claim !== claim) {
          return { handled: true, woken: false, reason: 'taken-over' };
        }
        // 唤醒轮也要能被掐断（2026-11-26）：abort 通道接 AbortController —— 没有它
        // /api/agent/abort 对这一轮是空操作，用户消息抢占（对话路由 busy 路径）也没法
        // 把它让开，只能干等整轮跑完。onAbandon 是"宽限兜底强制放闸"的标志：那之后
        // 会话已归用户轮次所有，这一轮的任何落盘都必须停（再写就是覆盖别人的消息）。
        const abortController = new AbortController();
        let preempted = false;
        const token = acquireTurn(entry.sessionId, {
          abort: () => { try { abortController.abort(); } catch { /* 已 aborted */ } },
          onAbandon: () => { preempted = true; },
          stage: WAKE_TURN_STAGE,
        });
        if (token) {
          pending.delete(taskId);
          let result = null;
          try {
            result = await runWakeTurn(entry, job, { abortController, wasPreempted: () => preempted });
          } catch (err) {
            logger.warn(`[dispatch-watch] 唤醒会话失败(${entry.sessionId}, taskId=${taskId}): ${err?.message || err}`);
            result = { failed: 'threw', error: String(err?.message || err) };
          } finally {
            // releaseSession 校验的是 turn.token（数字），不是 acquireTurn 返回的 turn 对象：
            // 传对象会静默返回 false，闸永久泄漏。第一条唤醒跑完后会话一直显示「生成中」，
            // 后续任务的唤醒只能排队到 20 分钟后放弃（2026-12-21 用户报：派两个任务只收到一条通知）。
            releaseTurn(entry.sessionId, token?.token);
          }
          // 被抢占：这一轮的通知与回复都没落盘（用户消息那一轮从更早的快照接管了会话）。
          // 不能就这么算"唤醒过" —— 用户常常正是发了句"做完了吗"把它顶掉的，
          // 于是任务卡片写着完成、他什么也收不到。重新排队，等那一轮放闸再汇报；
          // 次数有上限（见 MAX_PREEMPT_REQUEUE），免得强行刷屏。
          if (result?.preempted) {
            if (preemptCount < MAX_PREEMPT_REQUEUE) {
              pending.set(taskId, { entry, job, claim: { token: Symbol('requeue'), since: Date.now(), preemptCount: preemptCount + 1 } });
              logger.info?.(`[dispatch-watch] 唤醒轮被用户消息抢占，重新排队等待放闸`
                + `(${entry.sessionId}, taskId=${taskId}, ${preemptCount + 1}/${MAX_PREEMPT_REQUEUE})`);
              return { handled: true, woken: true, preempted: true, requeued: true };
            }
            logger.warn(`[dispatch-watch] 唤醒轮连续 ${preemptCount} 次被抢占，放弃汇报(taskId=${taskId})`);
            return { handled: true, woken: true, preempted: true };
          }
          if (!result?.failed) {
            logger.info?.(`[dispatch-watch] 已唤醒并汇报(${entry.sessionId}, taskId=${taskId})`);
            return { handled: true, woken: true };
          }
          if (!RETRYABLE_WAKE_FAILURES.has(result.failed) || retry >= MAX_WAKE_RETRIES) {
            logger.warn(`[dispatch-watch] 唤醒轮没有收尾(${result.failed}, taskId=${taskId})，`
              + `补跑次数已用尽(${retry}/${MAX_WAKE_RETRIES})`);
            // reason 保持旧口径（threw = 抛错，对外仍是 'error'），别再让调用方跟着变
            return {
              handled: true,
              woken: false,
              reason: result.failed === 'threw' ? 'error' : result.failed,
              error: result.error || '',
            };
          }
          // 补跑：会话里已经有这次的通知（检查点可能已落盘），下一次会按 resume 续跑，
          // 不会重复注入「任务完成」。等一会儿再跑，避开刚失败的那个网关窗口。
          logger.warn(`[dispatch-watch] 唤醒轮没有收尾(${result.failed}, taskId=${taskId})，`
            + `${Math.round(retryDelayMs / 1000)}s 后补跑(${retry + 1}/${MAX_WAKE_RETRIES})`);
          await delay(retryDelayMs);
          return handleJobUpdate(job, { retry: retry + 1, entry });
        }
        // 抢不到闸。以前这里只有一行"放弃唤醒"，用户什么都不知道；至少先把排队记下来，
        // 有释放事件时立刻接上（没有接线时继续按 retryDelayMs 轮询兜底）。
        if (!loggedQueue) {
          loggedQueue = true;
          logger.info?.(`[dispatch-watch] 会话正在生成中，唤醒排队(${entry.sessionId}, taskId=${taskId})`
            + `${typeof subscribeReleases === 'function' ? '，等放闸事件' : '，轮询重试'}`);
        }
        if (attempt >= maxRetries) {
          pending.delete(taskId);
          logger.warn(`[dispatch-watch] 会话持续被占用 ${Math.round((Date.now() - queuedAt) / 60_000)} 分钟，`
            + `放弃唤醒(${entry.sessionId}, taskId=${taskId})`);
          return { handled: true, woken: false, reason: 'busy' };
        }
        await delay(retryDelayMs);
      }
    } finally {
      if (pending.get(taskId)?.claim === claim) pending.delete(taskId);
    }
  }

  // 会话一放闸就立刻接手排队中的唤醒，不必等到下一个 retryDelayMs 刻度。
  // 释放发生在别人轮次的 finally 里，用 setTimeout 让开这一拍 —— 否则会在释放方
  // 还没收完尾（SSE / 落盘）时就往回抢同一份会话快照。
  if (typeof subscribeReleases === 'function') {
    subscribeReleases((sessionId) => {
      for (const [taskId, item] of pending) {
        if (item.entry.sessionId !== sessionId) continue;
        pending.delete(taskId);
        setTimeout(() => {
          handleJobUpdate(item.job, {
            entry: item.entry,
            retry: 0,
            preemptCount: Number(item.claim?.preemptCount) || 0,
          }).catch(err => logger.warn(`[dispatch-watch] 放闸后接手失败(taskId=${taskId}): ${err?.message || err}`));
        }, 0);
      }
    });
  }

  /**
   * 跑唤醒那一轮。与 scheduler.executeTask 的编排同构：读会话 → 拿默认模型 →
   * 注入通知消息 → runTurn → 记用时 → 落盘。闸的占用在 handleJobUpdate 里做。
   *
   * 轮内检查点落盘（checkpointMs 节流 + 脏检查）：唤醒轮没有 SSE 观众，前端靠
   * sessions_changed 的目录事件重拉会话 —— 不检查点的话，通知消息与汇报要等
   * 整轮（可能十几分钟）跑完才一次性出现，用户的观感就是"回复凭空蹦出来"。
   * 被抢占（闸被用户轮次收走）后必须停写，最终落盘也跳过。
   */
  async function runWakeTurn(entry, job, { abortController, wasPreempted } = {}) {
    const session = await readSession(entry.sessionId);
    if (!session) throw new Error('来源会话不存在（已被删除？）');
    if (!Array.isArray(session.messages)) session.messages = [];

    // 轮次序号在本轮消息入栈之前取（与 agentRoutes / scheduler 同一口径）
    const turnIndex = session.messages.filter(m => m?.role === 'user').length;

    // 补跑时不能重复注入「任务完成」：首次的检查点可能已经把那条通知写下去了，
    // 这里按 taskId 认一下，认到就走 resume（接着现有的尾巴跑，不重压 user 消息）。
    const alreadyNotified = session.messages.some(m => m?.role === 'user'
      && typeof m.content === 'string' && m.content.includes(`taskId=${entry.taskId}`));

    // 外部 CLI 引擎的会话：唤醒走它自己的 CLI（--resume 等续聊），不能跑内置 g ai 循环
    // （那会把 g ai 的循环跑进外部会话、还误要求配 g ai 模型）。模型信息也不覆盖。
    const external = typeof isExternalEngine === 'function'
      && isExternalEngine(session.engine)
      && typeof runExternalTurn === 'function';
    let model = null;
    if (!external) {
      model = await resolveTurnModel();
      session.model = `${model.model || ''} (${model.name || ''})`;
    }

    const timeoutId = setTimeout(() => {
      try { abortController.abort(); } catch { /* 已 aborted */ }
    }, WAKE_TURN_MAX_MS);
    const startedAt = Date.now();
    let checkpointSig = '';
    const checkpointTimer = checkpointMs > 0 ? setInterval(() => {
      if (typeof wasPreempted === 'function' && wasPreempted()) return;
      const last = session.messages[session.messages.length - 1];
      const sig = `${session.messages.length}:${typeof last?.content === 'string' ? last.content.length : 0}`;
      if (sig === checkpointSig) return;
      checkpointSig = sig;
      writeSession(session.sessionId, session).catch(err => {
        logger.warn(`[dispatch-watch] 检查点落盘失败(本轮继续): ${err?.message || err}`);
      });
    }, checkpointMs) : null;
    let result = null;
    try {
      if (external) {
        // 外部 CLI 引擎：没有 SSE 观众，错误靠 send('error') 事件收集；启动失败 / 协议报错
        // runExternalTurn 不会抛而是 send error 后返回，这里翻成可补跑的 failed 状态。
        let turnError = '';
        let rawConfig = null;
        if (typeof readRawConfig === 'function') {
          try { rawConfig = await readRawConfig(); } catch { rawConfig = null; }
        }
        const extResult = await runExternalTurn({
          session,
          engine: session.engine,
          // 外部引擎靠自己的续聊 id 续上下文；补跑时只发一句短的继续指令，不重复贴通知
          userMessage: alreadyNotified
            ? '（续上一条任务完成通知）请继续汇报刚才那个任务的执行结果。'
            : buildWakeMessage(entry, job),
          cwd: session.cwd || entry.projectPath || '',
          // 与普通对话同一口径：沿用会话级模型，网关可用时注入 ANTHROPIC_* env
          model: session.engineModel || undefined,
          rawConfig,
          signal: abortController.signal,
          send: (ev) => {
            if (ev && ev.type === 'error') {
              turnError = String(ev.error || 'error');
              logger.warn(`[dispatch-watch] 唤醒轮报错(${entry.sessionId}, taskId=${entry.taskId}): ${ev.error}`);
            }
          },
          onChild: () => {},
        });
        result = extResult?.aborted
          ? { failed: 'aborted' }
          : (turnError ? { failed: 'request', error: turnError } : null);
      } else {
        const extras = typeof buildTurnExtras === 'function'
          ? (await buildTurnExtras(entry) || {})
          : {};
        result = await runTurn({
          session,
          model,
          userMessage: alreadyNotified ? '' : buildWakeMessage(entry, job),
          resume: alreadyNotified,
          cwd: session.cwd || entry.projectPath || '',
          locale: 'zh',
          signal: abortController.signal,
          // 没有人看这条 SSE：send 原先是个空函数，runAgentTurn 的 error / done 全被
          // 丢进黑洞（失败时连一行日志都不剩）。至少把错误接到日志上，便于定因。
          send: (ev) => {
            if (ev && ev.type === 'error') {
              logger.warn(`[dispatch-watch] 唤醒轮报错(${entry.sessionId}, taskId=${entry.taskId}): ${ev.error}`);
            }
          },
          onChild: () => {},
          // 无人值守：唤醒轮没有 SSE 观众在等回答，ask_user 挂起只会白等满 15 分钟
          askUser: async () => '（这是任务完成通知触发的自动汇报，当前没有人在实时回答。）'
            + '请基于已有信息自行判断并继续；如果这一步必须由人决定，跳过它，'
            + '并在最终答复里说明需要用户确认什么。',
          // 让它把这轮的异常收尾写进历史（见 agentChat.js 各出口的 unattended 分支）
          unattended: true,
          ...extras,
        });
      }
    } catch (err) {
      // 抛错（工具执行异常、依赖装配失败…）也要留痕并落盘：否则外层只会记一行日志，
      // 会话历史仍旧停在半截工具卡上 —— 补跑时也才有"上一轮走到哪"可续。
      if (!(typeof wasPreempted === 'function' && wasPreempted())) {
        session.messages.push({
          role: 'assistant',
          content: `[本轮中断] 这一轮抛出异常：${String(err?.message || err).slice(0, 300)}。`
            + '上面的工具结果已经留在会话里，稍后会自动补跑。'
        });
        try {
          recordTurnTiming(session, { turnIndex, durationMs: Date.now() - startedAt });
          session.updatedAt = nowIso();
          await writeSession(session.sessionId, session);
        } catch (writeErr) {
          logger.warn(`[dispatch-watch] 异常收尾落盘失败(${entry.sessionId}): ${writeErr?.message || writeErr}`);
        }
      }
      throw err;
    } finally {
      clearTimeout(timeoutId);
      if (checkpointTimer) clearInterval(checkpointTimer);
    }
    // 被抢占：会话已归用户轮次，落盘（含最终版）全部跳过 —— 检查点已把当时的
    // 进度写下去了，剩下的部分本来就该随用户那轮的上下文走。
    if (typeof wasPreempted === 'function' && wasPreempted()) {
      logger.warn(`[dispatch-watch] 唤醒轮被用户消息抢占，放弃最终落盘(${entry.sessionId})`);
      return { preempted: true };
    }
    recordTurnTiming(session, { turnIndex, durationMs: Date.now() - startedAt });
    session.updatedAt = nowIso();
    await writeSession(session.sessionId, session);
    return result || null;
  }

  return { register, handleJobUpdate, isWatched, watchedCount };
}
