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
// 跨机器提问的**传输无关内核**：校验问题 → 拼跨机器前缀 → 挑一条不忙的会话 → 交给本机 agent。
//
// 为什么单独抽出来：入口有两条 —— HTTP peer 端口（server.js）与飞书长连接
// （feishuRuntime.js）。两边除了"怎么把答案送回去"不同，其余完全一致：
// 同样要拼跨机器前缀、同样要过会话闸、同样要按条数轮换会话。写两遍迟早走偏。

import { getSessionId, setSessionId, clearSessionId } from './store.js';
import { describePlatform, describeShell } from './platform.js';
import { askLocalAgent } from './localAsk.js';
import { isSessionBusy } from '../ui/server/routes/workbench/sessionGate.js';
import { agentSessionStore } from '../ui/server/routes/workbench/agentSessionStore.js';
import logger from '../ui/server/utils/logger.js';

export const MAX_QUESTION_CHARS = 4000;
export const DEFAULT_ASK_TIMEOUT_MS = 10 * 60 * 1000;
/** 提问方自报字段的上限：够放下"Windows 11 (win32/x64)"这类标签，又不会把前缀撑爆。 */
export const FROM_FIELD_MAX = 64;

/**
 * 一条 peer 会话攒到多少条消息就该换代。
 *
 * 会话按 `in:<from>` 一人一条、**永不轮换**，于是跨机器提问会把几个月里互不相关
 * 的事全塞进同一条会话。实测 2026-11-26：890 条（5.84MB，单次请求约 25 万 token）
 * 的那条，一轮部署要跑 417s 以上；提问方的工具守卫等不及就断开，答案回不去。
 *
 * 300 条足够装几十轮工具循环、连续追问不丢上下文；再长就该让模型从干净的
 * 上下文开始 —— 跨机器提问本来就常常是"新的一件事"。
 */
export const PEER_SESSION_MAX_MESSAGES = 300;

/**
 * 「开新会话」指令：`/new`（容忍全角斜杠、大小写）或 `新会话`。
 *
 * 飞书人类指令与 peer 入站共用这一条规则：收到就清掉 `in:<from>` 的会话绑定、
 * 不跑本机 agent，下一问/下一句自然从头开一条新会话（prepareQuestion 里
 * sessionId 为空 → 本机 agent 新建）。用户不用去手改 peers.json，也不必等 300 条自动换代。
 */
export function isSessionResetCommand(text) {
  const t = String(text || '').trim().replace(/／/g, '/').toLowerCase();
  return t === '/new' || t === '新会话';
}

/** 收到「开新会话」指令时原样回给提问方/飞书用户的固定回复。 */
export const SESSION_RESET_REPLY = '已清空这条会话的上下文，下一条消息会开新会话。';

/**
 * 读一条会话的体量。
 *
 * 返回 null 只代表"这条会话**不可能**再用"：文件被删了，或者 id 本身非法
 * （peers.json 被手改坏过）。调用方据此换新会话，而不是拿一个不存在的 id
 * 去问 —— 那样每一问都会回"会话不存在"，且映射永远不会自愈。
 *
 * 其它读失败（Windows 上偶发 EBUSY / EACCES）**不算缺失**：那种时候宁可
 * 按"0 条"继续用旧会话，也不能因为一次瞬时 IO 错误悄悄把上下文清掉。
 */
export async function readSessionStats(sessionId) {
  try {
    const data = await agentSessionStore.read(sessionId);
    return { messages: Array.isArray(data?.messages) ? data.messages.length : 0 };
  } catch (err) {
    if (err?.statusCode === 404 || err?.statusCode === 400 || err?.code === 'ENOENT') return null;
    logger.warn?.(`[peer] 读会话 ${sessionId} 失败，按"仍在"继续: ${err?.message || err}`);
    return { messages: 0, unreadable: true };
  }
}

/** 清洗提问方自报的字段：去换行（防止伪造前缀的多行结构）、限长。 */
export function cleanFromField(value) {
  return String(value || '').replace(/[\r\n\t]+/g, ' ').trim().slice(0, FROM_FIELD_MAX);
}

/**
 * 拼跨机器提问的上下文前缀。
 *
 * 对端 agent 默认只会把自己当"本机"——它看不到提问方那边。不写清"这是另一台机器、
 * 对方是什么系统、你自己是什么系统"，模型很容易顺着对方的话把 Windows 当 Linux，
 * 给出 `ls` / `tail` / 单引号路径这种在本机必然报错的命令。
 *
 * 单独抽出来是为了单测能直接断文案，不必起服务。
 *
 * @param {{from?:string, fromName?:string, fromOs?:string}} [opts]
 */
export function buildPeerQuestionPrefix({ from, fromName, fromOs } = {}) {
  const who = cleanFromField(fromName) || cleanFromField(from) || '匿名节点';
  const fromPlatform = cleanFromField(fromOs) || '系统未知';
  const me = describePlatform();
  const shell = describeShell();
  return `〔跨机器提问 · 来自另一台机器「${who}」(${fromPlatform}),不是你本机 · `
    + `你这台是 ${me.label}(${shell}) —— 涉及命令/路径时先按你自己机器的系统来判断,`
    + '对方提的路径或命令不一定适用于你这台机器〕';
}

/**
 * 造一份提问内核（HTTP peer 服务端与飞书长连接运行时共用）。
 *
 * @param {object} opts
 * @param {{id:string,name:string,token:string}} opts.self 本机身份
 * @param {() => number|string} opts.getLocalPort 本机 g ui 端口（环回调用用）
 * @param {(args:object)=>Promise<{answer:string,sessionId:string,ms:number}>} [opts.ask]
 * @param {number} [opts.timeoutMs] 本机 agent 的硬超时；`<= 0` = 不设超时
 *   （飞书人类指令用 0：长任务跑多久都等，不再 600 秒把那一轮掐掉）
 * @param {(key:string)=>Promise<string>} [opts.getSession]
 * @param {(key:string,id:string)=>Promise<void>} [opts.setSession]
 * @param {(sessionId:string)=>Promise<{messages:number}|null>} [opts.getSessionStats]
 * @param {(key:string)=>Promise<void>} [opts.clearSession]
 * @param {(opts:{from:string,fromName?:string,fromOs?:string})=>string} [opts.buildPrefix]
 *   问题前的前缀；默认是「跨机器提问」前缀（飞书人类指令会传自己的前缀）
 */
export function createInboundCore({
  self,
  getLocalPort,
  ask,
  timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  getSession = getSessionId,
  setSession = setSessionId,
  getSessionStats = readSessionStats,
  clearSession = clearSessionId,
  buildPrefix = buildPeerQuestionPrefix
} = {}) {
  if (!self || !self.token) throw new Error('createInboundCore 需要带令牌的本机身份（先 ensureSelf）');

  /** 校验 + 拼前缀 + 选会话。抛出的 Error 带 status，交给调用方转成 HTTP 码。 */
  async function prepareQuestion(body) {
    const question = String(body?.question || '').trim();
    const from = String(body?.from || '').trim() || 'unknown';
    // 附在问题后面的上下文（可选；如飞书群聊最近消息）—— 不参与校验/会话判断。
    // 可以是字符串，也可以是异步函数：函数只在「本次会开新会话」时才调用，
    // 已有会话续聊时连拉群历史这一步都省掉（见下方 sessionId 判定后的注释）。
    const contextSource = body?.context;
    if (!question) {
      const err = new Error('question 不能为空');
      err.status = 400;
      throw err;
    }
    if (question.length > MAX_QUESTION_CHARS) {
      const err = new Error(`问题过长（上限 ${MAX_QUESTION_CHARS} 字）`);
      err.status = 413;
      throw err;
    }

    // 前缀放在问题之前交给本机 agent：它默认只把自己当"本机"，不告诉它这是跨机器
    // 提问、双方各是什么系统，模型就会按错误的那套命令写法回答（详见函数注释）。
    const prefix = buildPrefix({
      from,
      fromName: body?.fromName,
      fromOs: body?.fromOs
    });

    const sessionKey = `in:${from}`;

    // 「/new」或「新会话」：只清掉这条绑定的会话，不跑本机 agent（下一问即开新会话）。
    // 放在选会话之前：不管旧会话是忙、被删还是超长，这一问都只做「清绑定 + 回执」。
    if (isSessionResetCommand(question)) {
      await clearSession(sessionKey).catch(() => {});
      logger.info?.(`[peer] 收到开新会话指令，已清掉 ${sessionKey} 的会话绑定（from=${from}）`);
      return { from, questionForAgent: question, sessionKey, sessionId: '', cannedAnswer: SESSION_RESET_REPLY };
    }

    let sessionId = await getSession(sessionKey).catch(() => '');

    // 已经绑定的会话为什么不能接着用 —— 三种情况，处理各不同：
    //
    // ① busy：这条会话还在生成中。闸是**按会话**占的，带着这个 id 进去必然撞
    //    SESSION_BUSY，而这一问的调用方可能早就放弃等待了（客户端有自己的超时，
    //    到点只是本地不等，跨机器这一跳还在跑）。对端用户在界面上看不到任何在跑的
    //    对话 —— peer 会话不属于任何项目 —— 于是表现为"我没和它说话，它却一直忙"。
    //    这里改用一条新会话：宁可这一问丢掉上下文，也不能让一个固定 key 把之后
    //    每一问都堵死。**先不清映射**：那一轮还在跑，它结束后这条旧绑定仍然有效
    //    （本问若失败，下一问还能续上）。
    //
    // ② missing：会话文件被删了。留着映射的后果是每一问都回"会话不存在"，
    //    而且映射永远不会自愈 —— 只能让用户去手改 peers.json。
    //
    // ③ oversized：会话太长了（见 PEER_SESSION_MAX_MESSAGES）。每条请求都要
    //    把整包历史重新发一遍，几百条之后一轮动辄十几分钟，提问方等不到就断开。
    //    换代比"继续拖"更接近用户想要的：跨机器提问大多是新的独立任务。
    let resetReason = '';
    if (sessionId) {
      if (isSessionBusy(sessionId)) {
        resetReason = 'busy';
      } else {
        const stats = await getSessionStats(sessionId).catch(() => null);
        if (!stats) resetReason = 'missing';
        else if (stats.messages >= PEER_SESSION_MAX_MESSAGES) resetReason = 'oversized';
      }
    }
    if (resetReason) {
      const why = resetReason === 'busy'
        ? '仍在生成中'
        : resetReason === 'missing'
          ? '已不存在'
          : `已有 ${PEER_SESSION_MAX_MESSAGES}+ 条消息`;
      logger.info?.(`[peer] 会话 ${sessionId || '(空)'} ${why}，本问改用新会话（from=${from}）`);
      sessionId = '';
      // busy 那条的绑定要留着（它还在跑）；另外两种已经没救了，清掉才不会再被选中
      if (resetReason !== 'busy') await clearSession(sessionKey).catch(() => {});
    }
    logger.info?.(`[peer] 收到提问 from=${from} len=${question.length}`);

    // 附加上下文只在「新会话的第一问」注入一次。
    // 以前的飞书群聊上下文每条消息都拼进来：同一个会话的会话记录里本来就留着
    // 第一条的上下文与后续对话，再塞一遍只是把几千字重复灌进每一轮请求（用户
    // 2026-12-23 反馈每发一条都有一大段群聊上下文）。新会话（首问 / /new 之后 /
    // 旧会话 busy·丢失·超长换代）才需要重新给一份当下快照。
    let contextText = '';
    if (!sessionId && contextSource) {
      try {
        const raw = typeof contextSource === 'function' ? await contextSource() : contextSource;
        contextText = String(raw || '').trim();
      } catch (err) {
        logger.warn?.(`[peer] 组装附加上下文失败（忽略，不影响提问）: ${err?.message || err}`);
        contextText = '';
      }
    }
    const questionForAgent = contextText
      ? `${prefix}\n${question}\n\n${contextText}`
      : `${prefix}\n${question}`;

    return { from, questionForAgent, sessionKey, sessionId };
  }

  /** 真正跑一轮：交给本机 agent，并把新会话 id 写回映射。 */
  async function runQuestion(prep, signal) {
    // 「开新会话」这类预置回复：不调用本机 agent，直接返回固定答案
    if (prep?.cannedAnswer !== undefined) {
      return { answer: prep.cannedAnswer, sessionId: '', ms: 0 };
    }
    const runner = typeof ask === 'function'
      ? ask
      : (args) => askLocalAgent({ ...args, port: getLocalPort(), timeoutMs });
    const result = await runner({ question: prep.questionForAgent, sessionId: prep.sessionId, from: prep.from, signal });
    if (result?.sessionId && result.sessionId !== prep.sessionId) {
      await setSession(prep.sessionKey, result.sessionId).catch(() => {});
    }
    return result;
  }

  return { prepareQuestion, runQuestion };
}
