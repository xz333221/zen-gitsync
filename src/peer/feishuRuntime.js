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
// 飞书 peer 通道的**长连接运行时**：本机 g ui 进程里唯一的那条飞书 WebSocket。
//
// 为什么必须单例、且只活在一个进程里：
//   飞书长连接是"集群模式、不支持广播"—— 同一个应用如果同时有多条连接，
//   每条事件只会随机推给其中一条。所以整机只能有一个进程持有这条连接
//   （由持有 peer 端口的 hub/full 角色负责，见 ui/server/utils/peerRuntime.js）。
//   `g mcp` 子进程 / CLI 不能自己再连一条，它们通过本机 g ui 的 relay 接口走这一条。
//
// 为什么不依赖入站端口：
//   连接是本机主动出站到 open.feishu.cn（wss://），NAT/内网后面也能用 ——
//   这正是"不想开端口、不想局限局域网"的解法。
//
// 协议见 feishuProtocol.js：文本消息 = 标记 + 签名 JSON，发送时 @ 目标机器人。
// 接收侧靠事件订阅 im.message.receive_v1（长连接推送），权限需要
// `im:message.group_at_msg.include_bot:readonly`（否则收不到别的机器人 @ 我的事件）。

import { describePlatform, describeShell } from './platform.js';
import {
  readState,
  setSessionId,
  updateFeishu
} from './store.js';
import { createInboundCore, DEFAULT_ASK_TIMEOUT_MS } from './core.js';
import {
  isFeishuUrl,
  feishuOpenIdOf,
  cleanMentionName,
  makeFeishuReqId,
  encodeFeishuPayload,
  decodeFeishuPayload,
  fitFeishuPayload,
  FEISHU_MESSAGE_MARKER
} from './feishuProtocol.js';
import logger from '../ui/server/utils/logger.js';

/** ping 默认等待时间（一次群消息往返：发送 + 对方回 pong） */
export const FEISHU_PING_TIMEOUT_MS = 6000;
/** 连接失败后的重试间隔（网络抖动 / 启动时还没网，不该让用户手动重开） */
const CONNECT_RETRY_MS = 30 * 1000;
/** 出站任务结果在内存里留多久（结束后开始计时），与 HTTP peer 的口径一致 */
const TASK_TTL_MS = 60 * 60 * 1000;
/** 内存里最多留多少个出站任务 */
const MAX_TASKS = 100;
/** 入站 ask 的 reqId 去重表上限（飞书可能重复投递同一条事件） */
const MAX_SEEN_REQ_IDS = 500;

let current = null;

/** 当前进程里的飞书长连接运行时（没启动就是 null）。client.js 用它判断"本进程能否直接用"。 */
export function getFeishuRuntime() {
  return current;
}

/** 由 peerRuntime 在启停时登记/注销（单测也可直接注入）。 */
export function setFeishuRuntime(runtime) {
  current = runtime || null;
  return current;
}

/**
 * 默认的通道工厂：动态 import 飞书 SDK（避免没用飞书的用户也付 30MB 包的启动开销）。
 * 返回的 channel 接口只需要 on/connect/disconnect/send/getConnectionStatus/botIdentity。
 */
async function defaultChannelFactory({ appId, appSecret, chatId }) {
  const mod = await import('@larksuiteoapi/node-sdk');
  const lark = mod.default || mod;
  const { createLarkChannel, LoggerLevel } = lark;
  const quietLogger = {
    error: (...args) => logger.warn?.(...args),
    warn: (...args) => logger.warn?.(...args),
    info: () => {},
    debug: () => {},
    trace: () => {}
  };
  return createLarkChannel({
    appId,
    appSecret,
    // 只处理这个群里 @ 本机器人的消息（群名单把范围圈死，requireMention 挡住普通聊天）
    policy: { requireMention: true, groupAllowlist: [chatId], dmMode: 'disabled' },
    // 我们的正文是签名 JSON，必须整条发出去，不能被 SDK 按 3500 字切成多条
    outbound: { textChunkLimit: 60000 },
    // 需要 raw 里的 sender 信息（机器人 open_id / sender_type）
    includeRawEvent: true,
    loggerLevel: LoggerLevel?.warn ?? 2,
    logger: quietLogger
  });
}

/**
 * 直接调飞书 HTTP API 查本机机器人身份（不建长连接）。
 * 给 CLI `g peer feishu test` / 配置校验用；`fetchFn` 可注入便于单测。
 */
export async function fetchFeishuBotInfo({ appId, appSecret, fetchFn = (...args) => fetch(...args) } = {}) {
  const id = String(appId || '').trim();
  const secret = String(appSecret || '').trim();
  if (!id || !secret) throw new Error('缺少 appId 或 appSecret');
  let tokenRes;
  try {
    tokenRes = await fetchFn('https://open.feishu.cn/open-apis/auth/v3/tenant_access_token/internal', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app_id: id, app_secret: secret })
    });
  } catch (err) {
    throw new Error(`连不上飞书开放平台：${err?.message || err}`);
  }
  const tokenJson = await tokenRes.json().catch(() => null);
  if (!tokenRes.ok || !tokenJson || tokenJson.code !== 0 || !tokenJson.tenant_access_token) {
    throw new Error(`获取 tenant_access_token 失败：${tokenJson?.msg || `HTTP ${tokenRes.status}`}`);
  }
  const infoRes = await fetchFn('https://open.feishu.cn/open-apis/bot/v3/info', {
    headers: { Authorization: `Bearer ${tokenJson.tenant_access_token}` }
  });
  const infoJson = await infoRes.json().catch(() => null);
  if (!infoRes.ok || !infoJson || (infoJson.code !== undefined && infoJson.code !== 0)) {
    throw new Error(`获取机器人信息失败：${infoJson?.msg || `HTTP ${infoRes.status}`}`);
  }
  const bot = infoJson.bot || infoJson.data?.bot || {};
  return {
    appId: id,
    openId: String(bot.open_id || ''),
    name: String(bot.app_name || ''),
    raw: infoJson
  };
}

export class FeishuPeerRuntime {
  /**
   * @param {object} opts
   * @param {{id:string,name?:string,avatar?:string,token:string}} opts.self 本机身份
   * @param {() => number} [opts.getLocalPort] 本机 g ui 端口（收到提问后环回 /api/agent/chat）
   * @param {() => string} [opts.getVersion]
   * @param {Function} [opts.ask] 注入的执行器（单测用；默认走 askLocalAgent）
   * @param {Function} [opts.channelFactory] 注入的通道工厂（单测用）
   */
  constructor({
    self,
    getLocalPort = () => 0,
    getVersion = () => '',
    ask,
    channelFactory,
    getSession,
    setSession,
    getSessionStats,
    clearSession,
    log = logger
  } = {}) {
    if (!self || !self.token) throw new Error('FeishuPeerRuntime 需要带令牌的本机身份（先 ensureSelf）');
    this.self = self;
    this.getLocalPort = getLocalPort;
    this.getVersion = getVersion;
    this.channelFactory = channelFactory || defaultChannelFactory;
    this.log = log;
    this.core = createInboundCore({
      self,
      getLocalPort,
      ask,
      timeoutMs: DEFAULT_ASK_TIMEOUT_MS,
      getSession,
      setSession,
      getSessionStats,
      clearSession
    });

    this.config = null;
    this.channel = null;
    this.botIdentity = null;
    this.connected = false;
    this.lastError = '';
    this.startedAt = 0;
    this.wanted = false;
    this.connecting = false;
    this.retryTimer = null;

    /** @type {Map<string, object>} reqId → 出站任务（ping / ask） */
    this.tasks = new Map();
    /** 已处理过的入站 ask reqId（防重复投递答两遍） */
    this.seenReqIds = new Set();
    /** 正在跑的入站 ask：reqId → AbortController（对端发 cancel 时中止） */
    this.inflightAsks = new Map();
    /** 上一次给人类回提示的时间（节流用） */
    this.lastHintAt = 0;
  }

  isRunning() {
    return !!this.channel;
  }

  getStatus() {
    const conn = this.channel?.getConnectionStatus?.();
    return {
      running: !!this.channel,
      connected: !!this.channel && this.connected,
      state: conn?.state || (this.channel ? (this.connected ? 'connected' : 'connecting') : 'idle'),
      appId: this.config?.appId || '',
      chatId: this.config?.chatId || '',
      botOpenId: this.botIdentity?.openId || this.config?.botOpenId || '',
      botName: this.botIdentity?.name || this.config?.botName || '',
      error: this.lastError || '',
      startedAt: this.startedAt || 0
    };
  }

  /**
   * 启动（或重启）长连接。
   * @param {{appId:string,appSecret:string,chatId:string,botOpenId?:string,botName?:string}} config
   */
  async start(config) {
    await this.stop();
    this.config = {
      appId: String(config?.appId || '').trim(),
      appSecret: String(config?.appSecret || '').trim(),
      chatId: String(config?.chatId || '').trim(),
      botOpenId: String(config?.botOpenId || '').trim(),
      botName: String(config?.botName || '').trim()
    };
    if (!this.config.appId || !this.config.appSecret || !this.config.chatId) {
      this.lastError = '飞书配置不完整（需要 App ID / App Secret / 群 Chat ID）';
      return this.getStatus();
    }
    this.wanted = true;
    this.startedAt = Date.now();
    await this.connectOnce();
    return this.getStatus();
  }

  /** 停掉长连接、中止在跑的对端提问、清空任务表（幂等）。 */
  async stop() {
    this.wanted = false;
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    const channel = this.channel;
    this.channel = null;
    this.connected = false;
    this.botIdentity = null;
    for (const ctrl of this.inflightAsks.values()) {
      try { ctrl.abort(); } catch {}
    }
    this.inflightAsks.clear();
    for (const task of this.tasks.values()) {
      for (const w of [...task.waiters]) w.reject(new Error('飞书长连接已停止'));
      task.waiters.clear();
    }
    this.tasks.clear();
    this.seenReqIds.clear();
    if (channel) {
      try { await channel.disconnect?.(); } catch {}
    }
  }

  async connectOnce() {
    if (this.connecting || !this.wanted || !this.config) return;
    this.connecting = true;
    this.lastError = '';
    let channel = null;
    try {
      channel = await this.channelFactory({
        appId: this.config.appId,
        appSecret: this.config.appSecret,
        chatId: this.config.chatId
      });
      // ⚠️ 飞书长连接要求事件处理 3 秒内返回，否则会重推；真正跑 agent 的那一轮
      // 放在 handleIncoming 内部后台执行，这里**同步返回**（不 await）。
      channel.on('message', (msg) => {
        void this.handleIncoming(msg).catch((err) => {
          this.log.warn?.(`[peer-feishu] 处理消息失败: ${err?.message || err}`);
        });
      });
      channel.on('error', (err) => {
        this.lastError = String(err?.message || err);
        this.log.warn?.(`[peer-feishu] ${this.lastError}`);
      });
      channel.on('reconnecting', () => { this.connected = false; });
      channel.on('reconnected', () => { this.connected = true; this.lastError = ''; });
      await channel.connect();
      if (!this.wanted) {
        try { await channel.disconnect?.(); } catch {}
        return;
      }
      this.channel = channel;
      this.connected = true;
      this.botIdentity = channel.botIdentity || null;
      const botOpenId = String(this.botIdentity?.openId || '');
      const botName = String(this.botIdentity?.name || '');
      if (botOpenId && (botOpenId !== this.config.botOpenId || botName !== this.config.botName)) {
        this.config.botOpenId = botOpenId;
        this.config.botName = botName;
        await updateFeishu({ botOpenId, botName }).catch(() => {});
      }
      this.log.info?.(`[peer-feishu] 长连接已连接（app=${this.config.appId} chat=${this.config.chatId} bot=${botOpenId || '?'}）`);
    } catch (err) {
      this.lastError = String(err?.message || err);
      this.connected = false;
      if (channel) {
        try { await channel.disconnect?.(); } catch {}
      }
      this.log.warn?.(`[peer-feishu] 连接失败: ${this.lastError}（${Math.round(CONNECT_RETRY_MS / 1000)}s 后重试）`);
      this.scheduleRetry();
    } finally {
      this.connecting = false;
    }
  }

  scheduleRetry() {
    if (this.retryTimer || !this.wanted) return;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.connectOnce();
    }, CONNECT_RETRY_MS);
    this.retryTimer.unref?.();
  }

  requireChannel() {
    if (!this.channel) {
      throw new Error('本机飞书长连接未运行：请先在「跨机器」设置里填好飞书配置并开启，且保持 g ui 运行');
    }
    return this.channel;
  }

  sweepTasks() {
    const now = Date.now();
    for (const [id, t] of this.tasks) {
      if (t.finishedAt && now - t.finishedAt > TASK_TTL_MS) this.tasks.delete(id);
    }
    while (this.tasks.size > MAX_TASKS) {
      const oldest = this.tasks.keys().next().value;
      this.tasks.delete(oldest);
    }
  }

  rememberReqId(reqId) {
    this.seenReqIds.add(reqId);
    while (this.seenReqIds.size > MAX_SEEN_REQ_IDS) {
      const first = this.seenReqIds.values().next().value;
      this.seenReqIds.delete(first);
    }
  }

  /** 发一条带 @ 的文本消息到约定的群（签名密钥由调用方决定：问对方用对方令牌，答对方用本机令牌）。 */
  async sendPayload({ toOpenId, toName, payload, secret }) {
    const channel = this.requireChannel();
    const openId = String(toOpenId || '').trim();
    if (!openId) throw new Error('缺少对端机器人 open_id');
    const fitted = fitFeishuPayload(payload);
    const text = encodeFeishuPayload(fitted, secret);
    await channel.send(this.config.chatId, { text }, {
      mentions: [{ openId, name: cleanMentionName(toName) }]
    });
  }

  /**
   * 建一条出站请求（ping / ask）并立刻发出去；返回任务条目。
   * 回复由 handleIncoming 收到后写回这个条目。
   */
  async sendRequest(kind, peer, fields, secret) {
    const openId = feishuOpenIdOf(peer?.url) || String(peer?.openId || '');
    if (!openId) throw new Error(`对端「${peer?.name || peer?.url || '?'}」地址不是 feishu://<机器人 open_id>`);
    const reqId = makeFeishuReqId(kind === 'ping' ? 'ping' : 'req');
    const entry = {
      id: reqId,
      kind,
      peerId: String(peer?.id || ''),
      peerOpenId: openId,
      status: 'running',
      startedAt: Date.now(),
      finishedAt: null,
      answer: '',
      error: '',
      sessionId: '',
      ms: 0,
      info: null,
      waiters: new Set()
    };
    this.tasks.set(reqId, entry);
    this.sweepTasks();
    try {
      await this.sendPayload({
        toOpenId: openId,
        toName: peer?.name || '',
        secret,
        payload: {
          kind,
          reqId,
          from: this.self.id,
          fromName: this.self.name || '',
          fromOs: describePlatform().label,
          to: entry.peerId || '',
          ...fields
        }
      });
    } catch (err) {
      this.tasks.delete(reqId);
      throw new Error(`飞书发送失败：${err?.message || err}`);
    }
    return entry;
  }

  /** 等一个出站任务结束（带超时与上游取消）。 */
  waitForTask(entry, { timeoutMs = DEFAULT_ASK_TIMEOUT_MS, signal } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener?.('abort', onAbort);
        entry.waiters.delete(waiter);
      };
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(value);
      };
      const waiter = {
        resolve: (v) => finish(resolve, v),
        reject: (e) => finish(reject, e)
      };
      const onAbort = () => finish(reject, new Error('提问已取消（本机这一轮已结束或工具层放弃等待）'));
      const timer = setTimeout(() => {
        finish(reject, new Error(`等待对端飞书回复超时（${Math.round(timeoutMs / 1000)}s）`));
      }, timeoutMs);
      timer.unref?.();
      entry.waiters.add(waiter);
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener?.('abort', onAbort, { once: true });
      if (entry.status === 'done') finish(resolve, entry);
      else if (entry.status === 'error') finish(reject, new Error(entry.error || '对端返回错误'));
    });
  }

  completeTask(entry, { ok, answer, error, sessionId, ms, info } = {}) {
    if (entry.status !== 'running') return;
    entry.status = ok ? 'done' : 'error';
    entry.finishedAt = Date.now();
    if (answer !== undefined) entry.answer = String(answer || '');
    if (error !== undefined) entry.error = String(error || '');
    if (sessionId !== undefined) entry.sessionId = String(sessionId || '');
    if (ms !== undefined) entry.ms = Number(ms) || 0;
    if (info !== undefined) entry.info = info;
    const waiters = [...entry.waiters];
    entry.waiters.clear();
    for (const w of waiters) {
      if (ok) w.resolve(entry);
      else w.reject(new Error(entry.error || '对端返回错误'));
    }
  }

  /**
   * 收消息（来自飞书长连接事件）。
   *
   * 要求：必须在 3 秒内返回（飞书否则重推）→ 这里只做解析/验签/登记，
   * 真正跑 agent 的 answerAsk 用 `void` 丢到后台。
   */
  async handleIncoming(msg) {
    const cfg = this.config;
    if (!cfg || !msg) return;
    if (String(msg.chatId || '') !== cfg.chatId) return;
    if (msg.mentionedBot === false) return;
    const content = String(msg.content || '');
    const senderOpenId = String(msg.senderId || msg.raw?.sender?.sender_id?.open_id || '').trim();
    if (!senderOpenId) return;
    const botOpenId = this.botIdentity?.openId || cfg.botOpenId || '';
    if (botOpenId && senderOpenId === botOpenId) return;
    if (!content.includes(FEISHU_MESSAGE_MARKER)) {
      // 普通 @ 消息（人类在群里 @ 机器人）：peer 通道不处理，但回一句提示 ——
      // 否则用户看到的是"完全没反应"，分不清是通道没通还是协议不匹配。
      await this.replyHumanHint(msg, senderOpenId);
      return;
    }

    // 先按本机令牌验签（对方问我们 / 通知取消 / ping 用）；失败再按已登记对端的令牌验（reply / pong）
    let payload = decodeFeishuPayload(content, this.self.token);
    let verifiedBy = payload ? 'self' : '';
    let peer = null;
    if (!payload) {
      peer = await this.findPeerByOpenId(senderOpenId);
      if (!peer) return;
      payload = decodeFeishuPayload(content, peer.token);
      if (!payload) {
        this.log.warn?.(`[peer-feishu] 收到验签失败的消息（来自 ${senderOpenId}），已忽略`);
        return;
      }
      verifiedBy = 'peer';
    }

    const kind = String(payload.kind || '');
    const reqId = String(payload.reqId || '');

    if (kind === 'cancel') {
      const ctrl = this.inflightAsks.get(reqId);
      if (ctrl) {
        try { ctrl.abort(); } catch {}
      }
      return;
    }

    if (kind === 'reply' || kind === 'pong') {
      if (!peer) peer = await this.findPeerByOpenId(senderOpenId);
      if (!peer) return;
      const entry = this.tasks.get(reqId);
      if (!entry) return;
      if (entry.kind === 'ping' && kind !== 'pong') return;
      if (entry.kind === 'ask' && kind !== 'reply') return;
      if (entry.peerId && payload.from && String(payload.from) !== entry.peerId) return;
      if (kind === 'pong') {
        this.completeTask(entry, { ok: true, info: payload.info || {} });
      } else {
        this.completeTask(entry, {
          ok: !payload.error,
          answer: payload.answer || '',
          error: payload.error || '',
          sessionId: payload.sessionId || '',
          ms: Number(payload.ms) || 0
        });
      }
      return;
    }

    if (kind === 'ping' || kind === 'ask') {
      // 问我们的消息必须是用**本机令牌**签的（等价于 HTTP peer 的 Bearer 校验）
      if (verifiedBy !== 'self') return;
      if (payload.to && String(payload.to) !== this.self.id) return;
      const peerName = peer?.name || payload.fromName || '';
      if (kind === 'ping') {
        try {
          await this.sendPayload({
            toOpenId: senderOpenId,
            toName: peerName,
            secret: this.self.token,
            payload: {
              kind: 'pong',
              reqId,
              from: this.self.id,
              fromName: this.self.name || '',
              to: payload.from || '',
              info: {
                id: this.self.id,
                name: this.self.name || '',
                avatar: this.self.avatar || '',
                version: this.getVersion(),
                os: describePlatform(),
                shell: describeShell(),
                capabilities: ['ask', 'task']
              }
            }
          });
        } catch (err) {
          this.log.warn?.(`[peer-feishu] 回 pong 失败: ${err?.message || err}`);
        }
        return;
      }

      if (!reqId) return;
      if (this.seenReqIds.has(reqId) || this.inflightAsks.has(reqId)) return;
      this.rememberReqId(reqId);
      const controller = new AbortController();
      this.inflightAsks.set(reqId, controller);
      void this.answerAsk({ payload, senderOpenId, peerName, controller }).catch((err) => {
        this.log.warn?.(`[peer-feishu] 处理提问失败（req=${reqId}）: ${err?.message || err}`);
      });
    }
  }

  async answerAsk({ payload, senderOpenId, peerName, controller }) {
    const reqId = String(payload.reqId || '');
    let reply;
    try {
      const prep = await this.core.prepareQuestion({
        question: payload.question,
        from: payload.from,
        fromName: payload.fromName,
        fromOs: payload.fromOs
      });
      const result = await this.core.runQuestion(prep, controller.signal);
      reply = { ok: true, answer: result?.answer || '', sessionId: result?.sessionId || '', ms: result?.ms || 0 };
    } catch (err) {
      reply = { ok: false, error: String(err?.message || err) };
    }
    this.inflightAsks.delete(reqId);
    if (!this.channel || controller.signal.aborted) return;
    try {
      await this.sendPayload({
        toOpenId: senderOpenId,
        toName: peerName,
        secret: this.self.token,
        payload: {
          kind: 'reply',
          reqId,
          from: this.self.id,
          fromName: this.self.name || '',
          to: payload.from || '',
          answer: reply.ok ? reply.answer : '',
          sessionId: reply.ok ? reply.sessionId : '',
          ms: reply.ok ? reply.ms : 0,
          ...(reply.ok ? {} : { error: reply.error })
        }
      });
    } catch (err) {
      this.log.warn?.(`[peer-feishu] 回答案失败（req=${reqId}）: ${err?.message || err}`);
    }
  }

  /**
   * 人类在群里 @ 机器人发了普通消息（不是带签名标记的 peer 消息）时回一句提示。
   * 只回 `sender_type === 'user'` 的消息（机器人发的一律忽略，避免 bot 互相刷屏）；
   * 5 秒内只回一次，防止连发刷屏。
   */
  async replyHumanHint(msg, senderOpenId) {
    const senderType = String(msg.raw?.sender?.sender_type || msg.senderType || '').toLowerCase();
    if (senderType !== 'user') {
      this.log.debug?.(`[peer-feishu] 忽略非 peer 消息（sender_type=${senderType || '未知'}）`);
      return;
    }
    if (!this.channel) return;
    const now = Date.now();
    if (now - (this.lastHintAt || 0) < 5000) return;
    this.lastHintAt = now;
    const text = '我是 g ai 的跨机器 peer 机器人：只处理另一台机器上的 g ai 发来的带签名 peer 消息，普通聊天不会回复。'
      + '配对与使用见 g ui「跨机器 → 飞书连接」，或命令行 `g peer feishu help`。';
    try {
      await this.channel.send(this.config.chatId, { text });
      this.log.info?.(`[peer-feishu] 收到普通 @ 消息（from=${senderOpenId}），已回提示`);
    } catch (err) {
      this.log.warn?.(`[peer-feishu] 回提示失败: ${err?.message || err}`);
    }
  }

  async findPeerByOpenId(openId) {
    const key = String(openId || '').trim();
    if (!key) return null;
    try {
      const { peers } = await readState();
      return peers.find((p) => isFeishuUrl(p.url) && feishuOpenIdOf(p.url) === key) || null;
    } catch {
      return null;
    }
  }

  /** 探活：发 ping 等 pong，返回与 HTTP /api/peer/info 同形的信息。 */
  async pingPeer(peer, { timeoutMs = FEISHU_PING_TIMEOUT_MS, signal } = {}) {
    const entry = await this.sendRequest('ping', peer, {}, peer.token);
    await this.waitForTask(entry, { timeoutMs, signal });
    const info = entry.info || {};
    return {
      ok: true,
      id: info.id || peer.id || '',
      name: info.name || peer.name || '',
      avatar: info.avatar || '',
      version: info.version || '',
      os: info.os || null,
      shell: info.shell || '',
      capabilities: Array.isArray(info.capabilities) ? info.capabilities : ['ask', 'task']
    };
  }

  /** 同步提问：发 ask 消息，等 reply。超时/取消时通知对端中止（best-effort）。 */
  async askPeer(peer, question, { timeoutMs = DEFAULT_ASK_TIMEOUT_MS, signal } = {}) {
    const entry = await this.sendRequest('ask', peer, { question }, peer.token);
    try {
      await this.waitForTask(entry, { timeoutMs, signal });
    } catch (err) {
      // 对端可能还在跑这一轮 —— 发一条 cancel 让它中止并释放会话闸，避免它一直占着 `in:<from>`
      try {
        await this.sendPayload({
          toOpenId: entry.peerOpenId,
          toName: peer?.name || '',
          secret: peer.token,
          payload: {
            kind: 'cancel',
            reqId: entry.id,
            from: this.self.id,
            fromName: this.self.name || '',
            to: entry.peerId || ''
          }
        });
      } catch { /* best-effort */ }
      this.tasks.delete(entry.id);
      throw err;
    }
    if (entry.peerId && entry.sessionId) {
      await setSessionId(`out:${entry.peerId}`, entry.sessionId).catch(() => {});
    }
    return {
      answer: entry.answer,
      sessionId: entry.sessionId,
      ms: entry.ms || (entry.finishedAt ? entry.finishedAt - entry.startedAt : 0)
    };
  }

  /** 提交异步任务：发 ask 后立刻返回 taskId（= reqId），结果靠 fetchTask 轮询。 */
  async submitTask(peer, question) {
    const entry = await this.sendRequest('ask', peer, { question }, peer.token);
    return { ok: true, taskId: entry.id, status: 'running', startedAt: entry.startedAt };
  }

  /** 查任务状态（与 HTTP /api/peer/task/:id 同形）。查不到返回 null。 */
  fetchTask(taskId) {
    const entry = this.tasks.get(String(taskId || ''));
    if (!entry) return null;
    const base = {
      ok: true,
      taskId: entry.id,
      status: entry.status,
      from: this.self.id,
      startedAt: entry.startedAt,
      elapsedMs: (entry.finishedAt || Date.now()) - entry.startedAt
    };
    if (entry.status === 'running') return base;
    if (entry.status === 'error') return { ...base, finishedAt: entry.finishedAt, error: entry.error };
    return { ...base, finishedAt: entry.finishedAt, answer: entry.answer, sessionId: entry.sessionId };
  }
}

/** 造一个飞书长连接运行时（不自动登记为进程单例 —— 由 peerRuntime 负责）。 */
export function createFeishuRuntime(opts) {
  return new FeishuPeerRuntime(opts);
}
