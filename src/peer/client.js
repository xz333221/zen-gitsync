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
// peer 客户端：本机 g ai 去问别的机器（跨机器通信的"出口"）。
//
// 与 server.js 是镜像的两半：
//   server.js —— 别人来问我（入口，固定端口，令牌校验）
//   client.js —— 我去问别人（出口，读 peers.json 里的地址与令牌）
//
// 这一层不做自动发现：局域网里没有可信的发现协议（mDNS 在 Windows 上默认不开，
// 广播包也穿不过 Wi-Fi 隔离），地址必须由用户显式登记 —— 也就意味着**不存在**
// "随便一台机器就能连上来问"的情况，这正是我们要的。

import {
  listPeers,
  readState,
  findPeer,
  getSessionId,
  setSessionId,
  ensureSelf
} from './store.js';
import { describePlatform } from './platform.js';
import { isFeishuUrl } from './feishuProtocol.js';
import { getFeishuRuntime, FEISHU_PING_TIMEOUT_MS } from './feishuRuntime.js';
import { listLiveInstances } from '../mcp/live.js';

const INFO_TIMEOUT_MS = 4000;
const FEISHU_RELAY_PATH = '/api/peer-settings/feishu/relay';
const NO_FEISHU_RUNTIME_HINT = '本机飞书长连接未运行：飞书 peer 由运行中的 g ui 持有（它主动出站连飞书，不需要开端口），'
  + '请先启动 g ui，并在「跨机器」设置里填好飞书配置、开启飞书连接';

// 单次 ask 的默认等待时间。
//
// ⚠️ 这个值（以及工具层允许的 1800s 上限）**超过网络栈能等的时间**：Node 内置 fetch
// 用的 undici 默认 headersTimeout 是 300s，一旦超过，先掐断的是网络栈而不是这里的
// AbortController —— 抛出来是个 TypeError（cause.code=UND_ERR_HEADERS_TIMEOUT），
// 原来和"端口没开"共用一句"连不上"。2026-12-12 的真实事故：对端跑部署超过 5 分钟，
// 调用方被误导去查防火墙，实际对端已经把活干完了。
//
// 所以：超过 300s 的等待**不要指望同步等到**，那类任务走 submit + poll
// （client.submitPeerTask / pollPeerTask，对应 /api/peer/task*）。这里的
// describeCallFailure 保证即使超了，报出来的也是"请求已送达、对端可能仍在跑"。
const ASK_TIMEOUT_MS = 10 * 60 * 1000;

/**
 * 把 fetch 的失败翻译成"到底坏在哪一步"。
 *
 * fetch 把所有网络层失败都包成同一个 TypeError（message 恒为 "fetch failed"），
 * 真正的原因在 `err.cause.code` 里。不分青红皂白地说"连不上"，会把排查方向
 * 带去查防火墙，而问题可能是"对端还在跑"或者"对端进程中途退出了"。
 *
 * @param {any} err
 * @param {string} url
 * @param {number} timeoutMs
 */
export function describeCallFailure(err, url, timeoutMs) {
  const code = err?.cause?.code || err?.code || '';
  const secs = Math.round(timeoutMs / 1000);
  switch (code) {
    case 'ECONNREFUSED':
      return `连不上 ${url}（端口没开：对端 g ui 没起 peer 服务，或地址/端口写错）`;
    case 'ENOTFOUND':
    case 'EAI_AGAIN':
      return `解析不了 ${url} 的主机名（地址写错，或对端已下线）`;
    case 'UND_ERR_CONNECT_TIMEOUT':
    case 'ETIMEDOUT':
      return `连 ${url} 超时（${secs}s 内没建立连接，检查网络与防火墙）`;
    case 'UND_ERR_HEADERS_TIMEOUT':
    case 'UND_ERR_BODY_TIMEOUT':
      // 关键区别：请求已经送达，对端只是还没答完 —— 不能当成"没连上"
      return `对端 ${url} 已接收请求，但 ${secs}s 内没有返回完整响应（任务可能仍在执行，也可能已卡住）；不要据此认定它没做`;
    case 'ECONNRESET':
    case 'UND_ERR_SOCKET':
      return `与 ${url} 的连接中途断开（对端进程退出或重启；任务可能已经执行过）`;
    default:
      return `连不上 ${url}（对方 g ui 没开 peer 端口、防火墙拦了，或地址写错）`;
  }
}

/**
 * 打一个 peer 接口，统一超时与错误文案。
 *
 * `signal`（可选）是**上游的取消通道**：本机这一轮被停止 / 工具层放弃等待时，
 * 必须把这一跳一起掐断。只做"本地不等了"是不够的 —— 对端会继续跑完那一轮，
 * 它的会话闸一直占着（peer 进来固定用 `in:<from>` 这个 key），后续提问全撞
 * SESSION_BUSY。断开连接后由对端自行中止，见 server.js 的 res close 监听。
 *
 * @param {string} url
 * @param {{method?:string, token:string, body?:object, timeoutMs?:number, signal?:AbortSignal}} opts
 */
async function callPeer(url, { method = 'GET', token, body, timeoutMs = INFO_TIMEOUT_MS, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onUpstreamAbort = () => { try { controller.abort(); } catch {} };
  if (signal?.aborted) onUpstreamAbort();
  else signal?.addEventListener?.('abort', onUpstreamAbort, { once: true });
  try {
    const res = await fetch(url, {
      method,
      headers: {
        Authorization: `Bearer ${token || ''}`,
        ...(body ? { 'Content-Type': 'application/json' } : {})
      },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller.signal
    });
    const text = await res.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch { data = null; }

    if (res.status === 401) throw new Error('令牌无效（对端 peers.json 里的 token 与本机不匹配）');
    if (!res.ok || !data || data.ok === false) {
      throw new Error(data?.error || `对端返回 ${res.status}`);
    }
    return data;
  } catch (err) {
    if (err?.name === 'AbortError') {
      // 两种 abort 要分开：上游取消不是"超时"，否则日志/回喂都会被误导成网络问题
      if (signal?.aborted) throw new Error('提问已取消（本机这一轮已结束或工具层放弃等待）');
      throw new Error(`连 ${url} 超时（${Math.round(timeoutMs / 1000)}s）`);
    }
    if (err instanceof TypeError) {
      // 一律说"连不上"会把"对端还在跑"和"端口没开"混成一件事，见 describeCallFailure
      throw new Error(describeCallFailure(err, url, timeoutMs));
    }
    throw err;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onUpstreamAbort);
  }
}

// ── 飞书通道：本进程直连 / 转发给持有长连接的 g ui ─────────────────────────
//
// 飞书长连接是"集群模式"：同一个应用多条连接时，事件只会随机推给其中一条。
// 所以整机只有持有 peer 端口的 hub/full 进程（见 peerRuntime.js）连飞书；
// `g mcp` 子进程、CLI 这些独立进程不能自己再连，必须通过本机 g ui 的 relay 接口。

/** 只把对端条目里 relay 需要的字段送过去（不泄露无关信息）。 */
function slimPeer(peer) {
  return {
    id: peer?.id || '',
    name: peer?.name || '',
    url: peer?.url || '',
    token: peer?.token || ''
  };
}

/** 当前进程里正在运行的飞书长连接运行时（g ui 服务端进程内才有）。 */
function localFeishuRuntime() {
  const rt = getFeishuRuntime();
  return rt && rt.isRunning() ? rt : null;
}

function instanceScore(inst) {
  let score = 0;
  if (inst?.role === 'hub') score += 100;
  if (Number(inst?.peerPort) > 0) score += 50;
  return score;
}

/** 向一个本机 g ui 实例发 relay 请求（支持上游取消：连接一断，对端那一轮也跟着中止）。 */
async function relayFetch(baseUrl, body, { timeoutMs = 10000, signal } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  const onAbort = () => { try { controller.abort(); } catch {} };
  if (signal?.aborted) onAbort();
  else signal?.addEventListener?.('abort', onAbort, { once: true });
  try {
    const res = await fetch(new URL(FEISHU_RELAY_PATH, baseUrl), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
      signal: controller.signal
    });
    const text = await res.text();
    let payload = null;
    try { payload = text.trim() ? JSON.parse(text) : null; } catch { payload = null; }
    return { ok: res.ok, status: res.status, payload, error: '' };
  } catch (err) {
    const abortedByCaller = signal?.aborted === true;
    const reason = abortedByCaller
      ? '提问已取消（本机这一轮已结束或工具层放弃等待）'
      : err?.name === 'AbortError'
        ? `请求本机 g ui 超时（${Math.round(timeoutMs / 1000)}s）`
        : String(err?.message || err);
    return { ok: false, status: 0, payload: null, error: reason, abortedByCaller };
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener?.('abort', onAbort);
  }
}

/** 找不到本机运行中的 g ui 时的错误文案。 */
async function relayToLiveInstance(body, opts = {}) {
  const instances = await listLiveInstances();
  if (!instances.length) throw new Error(NO_FEISHU_RUNTIME_HINT);
  const ordered = [...instances].sort((a, b) => instanceScore(b) - instanceScore(a));
  let lastErr = '';
  for (const inst of ordered) {
    const res = await relayFetch(inst.url, body, opts);
    if (res.abortedByCaller) throw new Error('提问已取消（本机这一轮已结束或工具层放弃等待）');
    if (res.ok && res.payload?.success !== false) return res.payload || {};
    const msg = res.payload?.error || res.error || `HTTP ${res.status}`;
    lastErr = msg;
    // 业务错误（如对端验签失败 / 任务不存在）直接抛；只有"这个实例没在服务"才换下一个试
    if (res.status === 400 && res.payload?.error) throw new Error(msg);
  }
  throw new Error(lastErr || NO_FEISHU_RUNTIME_HINT);
}

/** 飞书通道探活（发 ping 等 pong）。 */
async function fetchFeishuPeerInfo(peer, { timeoutMs = FEISHU_PING_TIMEOUT_MS, signal } = {}) {
  const wait = Math.max(Number(timeoutMs) || 0, FEISHU_PING_TIMEOUT_MS);
  const rt = localFeishuRuntime();
  if (rt) return rt.pingPeer(peer, { timeoutMs: wait, signal });
  const data = await relayToLiveInstance(
    { action: 'ping', peer: slimPeer(peer), timeoutMs: wait },
    { timeoutMs: wait + 4000, signal }
  );
  if (!data?.info) throw new Error(data?.error || '对端没有返回身份信息');
  return data.info;
}

/**
 * 取对端的身份信息（同时兼作"在不在线"的探活）。
 * @param {{url:string, token:string}} peer
 * @param {{timeoutMs?:number}} [opts]
 */
export async function fetchPeerInfo(peer, { timeoutMs = INFO_TIMEOUT_MS } = {}) {
  if (isFeishuUrl(peer?.url)) return fetchFeishuPeerInfo(peer, { timeoutMs });
  return callPeer(`${peer.url}/api/peer/info`, { token: peer.token, timeoutMs });
}

/**
 * 向对端提问，拿回它的回答。
 *
 * @param {object} peer peers.json 里的一条
 * @param {object} self 本机身份（把 id 带过去，对端据此保持会话连续性）
 * @param {string} question
 * @param {{timeoutMs?:number, signal?:AbortSignal}} [opts]
 *        signal：上游取消（本轮被停止 / 工具层放弃等待），会掐断这一跳并让对端中止
 * @returns {Promise<{answer:string, sessionId:string, ms:number}>}
 */
export async function askPeer(peer, self, question, { timeoutMs = ASK_TIMEOUT_MS, signal } = {}) {
  if (isFeishuUrl(peer?.url)) {
    const rt = localFeishuRuntime();
    let result;
    if (rt) {
      result = await rt.askPeer(peer, question, { timeoutMs, signal });
    } else {
      const data = await relayToLiveInstance(
        { action: 'ask', peer: slimPeer(peer), question, timeoutMs },
        { timeoutMs: timeoutMs + 5000, signal }
      );
      result = {
        answer: data?.answer || '',
        sessionId: data?.sessionId || '',
        ms: Number(data?.ms) || 0
      };
    }
    if (peer.id && result.sessionId) {
      await setSessionId(`out:${peer.id}`, result.sessionId).catch(() => {});
    }
    return result;
  }
  const data = await callPeer(`${peer.url}/api/peer/ask`, {
    method: 'POST',
    token: peer.token,
    // fromOs / fromName 让对端 agent 知道"这一问来自另一台什么系统的机器"。
    // 老版本对端会忽略它们（express 只读 question/from），不影响提问。
    body: {
      question,
      from: self?.id || '',
      fromOs: describePlatform().label,
      fromName: self?.name || ''
    },
    timeoutMs,
    signal
  });
  if (peer.id && data.sessionId) {
    await setSessionId(`out:${peer.id}`, data.sessionId).catch(() => {});
  }
  return data;
}

/**
 * 工具层用的"我都有哪些对端"—— 附带一次快速探活。
 *
 * 为什么把探活放在这里而不是常驻心跳：对端可能十天半个月不开机，常驻心跳只会
 * 白烧请求；工具调用是低频的，届时有几台就探几台（并发，2s 级超时）。
 *
 * ⚠️ **必须用 readState() 的完整条目，不能用 listPeers()**：后者是**脱敏视图**
 * （只给 id/name/url/hasToken，按设计不含令牌明文，见 store.listPeers 的测试）。
 * 拿它去探活，请求头里的 `Authorization: Bearer ` 是空的 → 对端一律回 401 →
 * 每一台都被判成离线。2026-11-01 用户就是这么撞上的：设置面板点「测试」显示在线，
 * 同一条对端在 g ai 里问「你和谁连着」却报离线（AI 走的正是这个函数）。
 * 脱敏是**对外输出**的规矩，不是内部读数据的方式 —— 这里返回值里仍然只给
 * online / label，令牌一个字节都不出去。
 *
 * 顺带把失败原因放进 `error`：只报"离线"会让用户去查网络，而真实原因常常是
 * 令牌不匹配（对端重生成过令牌）或地址写错，两者该被区分开。
 *
 * `os` / `shell` 是**对端自报**的（来自它的 /api/peer/info）。老版本对端没有这两个
 * 字段 → os 为 null（表示"不知道对方是什么系统"，不是"对方没有系统"），shell 为 ''。
 *
 * @param {{probe?:boolean}} [opts]
 * @returns {Promise<Array<{id:string,name:string,url:string,online:boolean,label?:string,os?:object|null,shell?:string,error?:string}>>}
 */
export async function listPeerStatus({ probe = true } = {}) {
  const { peers } = await readState();
  if (!peers.length) return [];
  return Promise.all(peers.map(async (p) => {
    if (!probe) {
      return { id: p.id, name: p.name, url: p.url, hasToken: !!p.token, online: false, os: null, shell: '' };
    }
    try {
      const info = await fetchPeerInfo(p, { timeoutMs: 2000 });
      return {
        id: info.id || p.id,
        name: info.name || p.name,
        url: p.url,
        online: true,
        label: info.version || '',
        os: info.os || null,
        shell: info.shell || ''
      };
    } catch (err) {
      return { id: p.id, name: p.name, url: p.url, online: false, os: null, shell: '', error: String(err?.message || err) };
    }
  }));
}

/**
 * 按 id 或昵称提问（工具层入口）。
 *
 * @param {string} ref 对端 id 或昵称；空 = 只有一台对端时自动选它
 * @param {string} question
 * @param {{timeoutMs?:number, signal?:AbortSignal}} [opts] 透传给 askPeer（见上面的取消说明）
 */
export async function askPeerByRef(ref, question, opts = {}) {
  const self = (await ensureSelf()).self;
  const key = String(ref || '').trim();

  let peer = key ? await findPeer(key) : null;
  if (!peer && !key) {
    const all = await listPeers();
    if (all.length === 1) {
      peer = await findPeer(all[0].url);
    } else if (all.length > 1) {
      throw new Error(`有多台对端，请指定 peer：${all.map((p) => p.name).join(' / ')}`);
    }
  }
  if (!peer) {
    const all = await listPeers();
    throw new Error(all.length
      ? `没有名为「${key}」的对端。现有：${all.map((p) => p.name).join(' / ')}`
      : '还没有登记任何对端。在**对端机器**上开 `g peer on`，拿到它的地址和令牌后，在这台机器上执行 `g peer add <昵称> <地址> --token <令牌>`。');
  }
  if (!peer.url || !peer.token) throw new Error(`对端「${peer.name}」缺少地址或令牌，请重新 \`g peer add\``);

  // 顺手取一次对端身份里的系统信息（工具层要把它投影给模型看）。**失败一律忽略**：
  // 这一跳纯属锦上添花，绝不能因为"info 探不到"就让真正的提问失败 —— 提问本身
  // 有它自己的错误语义（见 callPeer），别在这里混入第二种失败原因。
  const infoTimeout = isFeishuUrl(peer.url) ? FEISHU_PING_TIMEOUT_MS : 2000;
  const peerInfo = await fetchPeerInfo(peer, { timeoutMs: infoTimeout }).catch(() => null);

  const result = await askPeer(peer, self, question, opts);
  return { peer, peerInfo, ...result };
}

/** 取与某个对端的上一次会话 id（调试/CLI 用）。 */
export async function lastSessionIdOf(peerId) {
  return getSessionId(`out:${peerId}`);
}

// ── 异步任务（提交 + 轮询）─────────────────────────────────────────────────
//
// 同步 askPeer 的问题：调用方要一直挂着连接等结果，而连接等不了那么久
// （undici 的 headersTimeout 是 300s）。构建、部署这类几分钟起步的活，
// 走同步只会得到"对端可能还在跑"这种半截结论。
// 异步任务把两件事拆开：submit 只接单，结果用同一个 taskId 反复查。

/** 轮询间隔：够快地看到状态变化，又不至于把对端问烦 */
export const TASK_POLL_INTERVAL_MS = 3000;

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new Error('提问已取消'));
      return;
    }
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('提问已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener?.('abort', onAbort, { once: true });
  });
}

/**
 * 把一个问题提交给对端，立刻拿回 taskId（不等它做完）。
 *
 * @param {object} peer peers.json 里的一条
 * @param {object} self 本机身份
 * @param {string} question
 */
export async function submitPeerTask(peer, self, question) {
  if (isFeishuUrl(peer?.url)) {
    const rt = localFeishuRuntime();
    if (rt) return rt.submitTask(peer, question);
    const data = await relayToLiveInstance(
      { action: 'task_submit', peer: slimPeer(peer), question },
      { timeoutMs: 15000 }
    );
    return {
      ok: true,
      taskId: data?.taskId || '',
      status: data?.status || 'running',
      startedAt: Number(data?.startedAt) || Date.now()
    };
  }
  const data = await callPeer(`${peer.url}/api/peer/task`, {
    method: 'POST',
    token: peer.token,
    body: {
      question,
      from: self?.id || '',
      fromOs: describePlatform().label,
      fromName: self?.name || ''
    },
    // 只是接单：这一步不该等，等久了说明对端根本没在正常响应
    timeoutMs: INFO_TIMEOUT_MS
  });
  // 注意：不要把 taskId 写进 sessions 映射 —— 那是 agent 会话 id 的位置，
  // 混进来会让"与某对端的上一次会话"返回一个查不到的任务号。
  return data;
}

/** 查一次任务状态。status 可能是 running / done / error。 */
export async function fetchPeerTask(peer, taskId) {
  if (isFeishuUrl(peer?.url)) {
    const rt = localFeishuRuntime();
    if (rt) {
      const state = rt.fetchTask(taskId);
      if (!state) throw new Error('任务不存在或已过期');
      return state;
    }
    const data = await relayToLiveInstance({ action: 'task_status', taskId }, { timeoutMs: 10000 });
    if (!data?.task) throw new Error(data?.error || '任务不存在或已过期');
    return data.task;
  }
  return callPeer(`${peer.url}/api/peer/task/${encodeURIComponent(taskId)}`, {
    token: peer.token,
    timeoutMs: INFO_TIMEOUT_MS
  });
}

/**
 * 反复查同一个 taskId 直到它结束。
 *
 * 超时**不等于任务没做** —— 对端可能还在跑，这一点必须写进错误里，
 * 否则又回到"报错说没做成、其实做完了"的老问题上（2026-12-12 的教训）。
 *
 * @param {object} peer
 * @param {string} taskId
 * @param {{timeoutMs?:number, intervalMs?:number, signal?:AbortSignal, onTick?:(s:object)=>void}} [opts]
 */
export async function waitPeerTask(peer, taskId, {
  timeoutMs = 30 * 60 * 1000,
  intervalMs = TASK_POLL_INTERVAL_MS,
  signal,
  onTick
} = {}) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const state = await fetchPeerTask(peer, taskId);
    onTick?.(state);
    if (state?.status === 'done') return state;
    if (state?.status === 'error') throw new Error(`对端任务失败：${state.error || '未知错误'}`);

    if (Date.now() >= deadline) {
      const err = new Error(
        `任务 ${taskId} 在 ${Math.round(timeoutMs / 1000)}s 内没有结束（对端可能仍在执行，`
        + '别重复提交，拿同一个 taskId 再查）'
      );
      err.taskId = taskId;
      err.pending = true;
      throw err;
    }
    await sleep(Math.min(intervalMs, Math.max(200, deadline - Date.now())), signal);
  }
}

/**
 * 按 id 或昵称提交异步任务（工具层入口）。
 *
 * @param {string} ref 对端 id 或昵称；空 = 只有一台对端时自动选它
 * @param {string} question
 * @param {{timeoutMs?:number, intervalMs?:number, signal?:AbortSignal, onTick?:Function}} [opts]
 */
export async function runPeerTaskByRef(ref, question, opts = {}) {
  const peer = await resolvePeerRef(ref);
  const self = (await ensureSelf()).self;
  const receipt = await submitPeerTask(peer, self, question);
  if (!receipt?.taskId) throw new Error('对端没有返回 taskId（对端版本可能不支持异步任务，改用 peer_ask）');
  const state = await waitPeerTask(peer, receipt.taskId, opts);
  return { peer, taskId: receipt.taskId, ...state };
}

/** 单独提交（不等待），给"先提交、稍后再查"的用法。 */
export async function submitPeerTaskByRef(ref, question) {
  const peer = await resolvePeerRef(ref);
  const self = (await ensureSelf()).self;
  const receipt = await submitPeerTask(peer, self, question);
  return { peer, ...receipt };
}

/** 按 id/昵称查一次任务状态（工具层入口）。 */
export async function peerTaskByRef(ref, taskId) {
  const peer = await resolvePeerRef(ref);
  return { peer, ...(await fetchPeerTask(peer, taskId)) };
}

/** ref（id 或昵称，空 = 唯一那台）→ peers.json 里的完整条目（含令牌）。 */
async function resolvePeerRef(ref) {
  const key = String(ref || '').trim();
  let peer = key ? await findPeer(key) : null;
  if (!peer && !key) {
    const all = await listPeers();
    if (all.length === 1) {
      peer = await findPeer(all[0].url);
    } else if (all.length > 1) {
      throw new Error(`有多台对端，请指定 peer：${all.map((p) => p.name).join(' / ')}`);
    }
  }
  if (!peer) {
    const all = await listPeers();
    throw new Error(all.length
      ? `没有名为「${key}」的对端。现有：${all.map((p) => p.name).join(' / ')}`
      : '还没有登记任何对端。在**对端机器**上开 `g peer on`，拿到它的地址和令牌后，在这台机器上执行 `g peer add <昵称> <地址> --token <令牌>`。');
  }
  if (!peer.url || !peer.token) throw new Error(`对端「${peer.name}」缺少地址或令牌，请重新 \`g peer add\``);
  return peer;
}

