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
// 跨机器 peer 的服务端：**一个独立端口、一张极短的路由表**。
//
// 为什么不复用主服务的端口：
//   主服务是"没有认证层，能打进来就是全权限"（api/exec、api/terminal、api/fs/write
//   都在同一张表上），而 peer 端口必须能在局域网/公网上被别的机器访问。把整张
//   /api 挂到 0.0.0.0 等于把 RCE 对外开放；这里只挂 3 个只读/受限接口，
//   即使令牌泄露，攻击面也只有"问它一句话"。
//   主服务仍然只听 127.0.0.1（见 ui/server/index.js 的 Origin 守卫那一段）。
//
// 鉴权：Authorization: Bearer <本机令牌>，常量时间比较（store.tokenEquals）。
// 失败一律 401，且**不区分**"没带令牌"和"令牌错"，避免探测。

import http from 'node:http';
import express from 'express';

import { tokenEquals, getSessionId, setSessionId, clearSessionId, maskToken } from './store.js';
import { describePlatform, describeShell } from './platform.js';
import {
  createInboundCore,
  DEFAULT_ASK_TIMEOUT_MS,
  buildPeerQuestionPrefix,
  PEER_SESSION_MAX_MESSAGES
} from './core.js';
import logger from '../ui/server/utils/logger.js';

export { buildPeerQuestionPrefix, PEER_SESSION_MAX_MESSAGES };

/** 异步任务结果在内存里留多久（结束后开始计时）。过期的任务查不到，但不会拖住内存。 */
const TASK_TTL_MS = 60 * 60 * 1000;
/** 内存里最多留多少个任务；超了淘汰最老的（先淘汰已结束的） */
const MAX_TASKS = 50;
const STARTED_AT = new Date().toISOString();

/**
 * 造 peer 的 express app（不含 listen，方便单测直接 supertest/裸 http 打）。
 *
 * @param {object} opts
 * @param {{id:string,name:string,avatar:string,token:string}} opts.self 本机身份
 * @param {() => number|string} opts.getLocalPort 返回本机 g ui 端口（环回调用用）
 * @param {(args:object)=>Promise<{answer:string,sessionId:string,ms:number}>} [opts.ask]
 *   真正执行提问的函数；默认走 askLocalAgent（单测可替换）
 * @param {number} [opts.timeoutMs]
 * @param {() => string} [opts.getVersion]
 * @param {(key:string)=>Promise<string>} [opts.getSession] 会话读取（单测注入内存版）
 * @param {(key:string,id:string)=>Promise<void>} [opts.setSession] 会话写回
 * @param {(sessionId:string)=>Promise<{messages:number}|null>} [opts.getSessionStats]
 *   读会话体量；返回 null 表示"这条会话已经不在了"。单测注入内存版。
 * @param {(key:string)=>Promise<void>} [opts.clearSession] 清掉某个键的绑定（换代用）
 */
export function createPeerApp({
  self,
  getLocalPort,
  ask,
  timeoutMs = DEFAULT_ASK_TIMEOUT_MS,
  getVersion = () => '',
  getSession = getSessionId,
  setSession = setSessionId,
  getSessionStats,
  clearSession = clearSessionId
} = {}) {
  if (!self || !self.token) throw new Error('createPeerApp 需要带令牌的本机身份（先 ensureSelf）');

  const app = express();
  app.disable('x-powered-by');
  app.use(express.json({ limit: '1mb' }));

  // 令牌校验：所有 /api/peer/* 都要过
  app.use('/api/peer', (req, res, next) => {
    const header = String(req.headers.authorization || '');
    const given = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!given || !tokenEquals(given, self.token)) {
      // 不回显令牌、不提示"差几位"—— 只给一个统一的结果
      return res.status(401).json({ ok: false, error: '令牌无效' });
    }
    next();
  });

  /**
   * GET /api/peer/info — 我是谁、能不能问。
   *
   * 刻意**不返回**项目清单 / 文件路径 / 任务数：这一层只负责"让对端知道有个谁在线"，
   * 项目清单让对端 agent 用自己的 list_projects 现场回答（能问的就不复制）。
   */
  app.get('/api/peer/info', (req, res) => {
    res.json({
      ok: true,
      id: self.id,
      name: self.name,
      avatar: self.avatar || '',
      version: getVersion(),
      // 系统信息**只能由这台机器自报**：对端没法从网络里读出来，猜就是错的来源。
      // 新增字段只增不改 —— 老版本对端不认识它们，但继续靠上面那些字段工作。
      os: describePlatform(),
      shell: describeShell(),
      // ask = 同步（跟着连接走）；task = 异步（接单即回，结果靠轮询）。
      // 两者共用同一套会话闸，对端据此知道自己能提供哪些用法。
      capabilities: ['ask', 'task'],
      startedAt: STARTED_AT
    });
  });

  // ── 共用：问题预处理 / 跑一轮 ────────────────────────────────────────────
  //
  // ask（同步，跟着连接走）与 task（异步，不跟连接走）除了"谁来等结果"不同，
  // 其余完全一致：同样要拼跨机器前缀、同样要挑一条不忙的会话。抽出来的内核
  // 在 core.js —— 飞书长连接入口（feishuRuntime.js）用的是同一份。
  const { prepareQuestion, runQuestion } = createInboundCore({
    self,
    getLocalPort,
    ask,
    timeoutMs,
    getSession,
    setSession,
    getSessionStats,
    clearSession
  });

  // ── 异步任务：接单即可，结果靠轮询 ──────────────────────────────────────
  //
  // 为什么需要它：同步 ask 把"任务要跑多久"绑在"一个 HTTP 连接能挂多久"上。
  // 网络栈等不了那么久 —— Node 内置 fetch 的 undici headersTimeout 是 300s，
  // 超过就先掐断连接，而真实任务（构建、部署、批量扫描）动辄几分钟到几十分钟。
  // 2026-12-12 的事故就是对端把部署跑完了，调用方只收到一句"连不上"。
  //
  // 这里把两件事解耦：POST 只负责接单并立刻返回 taskId；任务在后台跑，**不绑
  // res 的生命周期**（调用方断开 ≠ 这件事不做了）；GET 负责随时取结果。
  const tasks = new Map();
  let taskSeq = 0;

  /** 过期清理 + 容量上限。任务只活在内存里，重启即清算，够用且不落盘。 */
  function sweepTasks() {
    const now = Date.now();
    for (const [id, t] of tasks) {
      if (t.finishedAt && now - t.finishedAt > TASK_TTL_MS) tasks.delete(id);
    }
    while (tasks.size > MAX_TASKS) {
      const oldest = tasks.keys().next().value;
      tasks.delete(oldest);
    }
  }

  app.post('/api/peer/task', async (req, res) => {
    let prep;
    try {
      prep = await prepareQuestion(req.body);
    } catch (err) {
      return res.status(err.status || 400).json({ ok: false, error: err.message });
    }

    const id = `task-${Date.now().toString(36)}-${++taskSeq}`;
    const task = {
      id,
      status: 'running',
      from: prep.from,
      questionPreview: prep.questionForAgent.slice(0, 200),
      startedAt: Date.now(),
      finishedAt: null,
      answer: '',
      error: '',
      sessionId: ''
    };
    tasks.set(id, task);
    sweepTasks();

    // 先回执，再跑：调用方拿到 taskId 后可以立刻去做别的，也可以断开
    res.json({ ok: true, taskId: id, status: 'running', startedAt: task.startedAt });

    // 故意不传 signal：这一单已经接下了，提问方断开不代表任务作废
    runQuestion(prep, undefined)
      .then((result) => {
        task.status = 'done';
        task.answer = result?.answer || '';
        task.sessionId = result?.sessionId || '';
      })
      .catch((err) => {
        task.status = 'error';
        task.error = String(err?.message || err);
      })
      .finally(() => {
        task.finishedAt = Date.now();
      });
  });

  app.get('/api/peer/task/:id', (req, res) => {
    const task = tasks.get(String(req.params?.id || ''));
    if (!task) return res.status(404).json({ ok: false, error: '任务不存在或已过期' });

    const base = {
      ok: true,
      taskId: task.id,
      status: task.status,
      from: task.from,
      question: task.questionPreview,
      startedAt: task.startedAt,
      elapsedMs: (task.finishedAt || Date.now()) - task.startedAt
    };
    if (task.status === 'running') return res.json(base);
    if (task.status === 'error') return res.json({ ...base, finishedAt: task.finishedAt, error: task.error });
    return res.json({ ...base, finishedAt: task.finishedAt, answer: task.answer, sessionId: task.sessionId });
  });

  /**
   * POST /api/peer/ask — 让本机 g ai 回答一个问题。
   *
   * body: { question: string, from?: string /* 提问方节点 id *\/
   *         fromOs?: string /* 提问方自报的系统 label，如 "Ubuntu 22.04 (linux/x64)" *\/
   *         fromName?: string /* 提问方昵称 *\/ }
   * 返回: { ok, answer, sessionId, ms }
   *
   * fromOs / fromName 都是**可选**的：老版本提问方不会带，这时前缀里写"系统未知"。
   * 两者只用于拼上下文前缀，不参与鉴权、不参与会话 key（key 仍只看 from）。
   *
   * 会话连续性：每个提问方在**本机**占一个会话（key = `in:<from>`），这样 A 问
   * 第二句时 B 还记得第一句，但 A 和 C 的上下文不会串。这条会话不会永久续下去：
   * 还在生成中 / 已被删 / 超过 PEER_SESSION_MAX_MESSAGES 条，都会换一条新的。
   */
  app.post('/api/peer/ask', async (req, res) => {
    let prep;
    try {
      prep = await prepareQuestion(req.body);
    } catch (err) {
      return res.status(err.status || 400).json({ ok: false, error: err.message });
    }

    // 提问方断开 = 这一轮没人要了：必须把本机那一轮一起掐掉。
    //
    // 场景（2026-11-09 实测）：本机工具层 ask_peer 到点后只是"本地不等了"，
    // 跨机器那一跳还在跑；对端把这一轮跑到底，会话闸一直占着 `in:<from>` 这个固定 key，
    // 于是后续每一次提问都在 1~2 秒内回 SESSION_BUSY —— 而对端用户在界面上看不到
    // 任何正在跑的对话（peer 会话不属于任何项目）。
    //
    // 靠"连接断开"这条语义即可，不必新增取消接口：fetch 被 abort → 连接关掉 →
    // 这里 abort → 环回 /api/agent/chat 的 socket close → 那一轮中止并释放闸。
    const controller = new AbortController();
    const onCallerGone = () => {
      if (res.writableEnded) return;
      try { controller.abort(); } catch {}
    };
    res.once('close', onCallerGone);

    try {
      const result = await runQuestion(prep, controller.signal);
      res.json({
        ok: true,
        answer: result?.answer || '',
        sessionId: result?.sessionId || '',
        ms: result?.ms || 0
      });
    } catch (err) {
      logger.warn?.(`[peer] 提问处理失败: ${err?.message || err}`);
      // 提问方已经走了：502 谁都收不到，写下去只会在日志里多一条噪声
      if (!res.writableEnded && !res.destroyed) {
        res.status(502).json({ ok: false, error: String(err?.message || err) });
      }
    } finally {
      res.removeListener('close', onCallerGone);
    }
  });

  // 其余任何路径：404，且不回 express 的默认 HTML（别暴露技术栈）
  app.use((req, res) => {
    res.status(404).json({ ok: false, error: 'not found' });
  });

  return app;
}

/**
 * 在固定端口上起 peer 服务。
 *
 * 端口失败**不自动顺延**：peers 表里其他机器配的就是这个端口，悄悄换一个会让
 * 对端一直连到别人（或连不上）。所以这里把错误原样抛给调用方去提示用户。
 *
 * @param {object} opts
 * @param {object} opts.self 本机身份（含 port/host/token）
 * @param {() => number|string} opts.getLocalPort
 * @param {object} [opts.ask]
 * @param {() => string} [opts.getVersion]
 * @returns {Promise<http.Server>}
 */
export async function startPeerServer({ self, getLocalPort, ask, getVersion }) {
  const app = createPeerApp({ self, getLocalPort, ask, getVersion });
  const server = http.createServer(app);

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      if (err?.code === 'EADDRINUSE') {
        reject(new Error(`peer 端口 ${self.port} 已被占用（固定端口不会自动顺延，请换端口或关掉占用它的进程）`));
      } else if (err?.code === 'EACCES') {
        reject(new Error(`peer 端口 ${self.port} 无权绑定（可能落在 Windows 的保留端口段，换一个端口）`));
      } else {
        reject(err);
      }
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(self.port, self.host || '0.0.0.0');
  });

  logger.info?.(`[peer] 已监听 ${self.host || '0.0.0.0'}:${self.port}（节点 ${self.id}，令牌 ${maskToken(self.token)}）`);
  return server;
}
