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
// 模型中心「设备端」出站 WebSocket 客户端（主动连到 ai-model-hub 的 /ws/device）。
//
// 协议见 ai-model-hub/docs/device-relay-protocol.md：
//   · open 后立刻发 hello；收到 ping 必须**在事件循环里同步**回 pong（不等任何异步任务）
//   · 收到 req 按 method 分发，可发多个 stream，最后必须回 res（id 原样带回）
//   · 断线指数退避重连 1s → 2s → 4s … 上限 30s；握手 401 停止重连并报令牌失效
//
// 关于 401：Node 内置 WebSocket（undici）不暴露升级响应状态码（错误事件只有 TypeError），
// 所以握手失败时用一次原生 http(s) Upgrade 探针读回状态码；只有明确 401/403 才停止重连，
// 网络不可达/超时继续按退避重试。尽量用内置 WebSocket，不新增依赖。

import http from 'node:http';
import https from 'node:https';
import tls from 'node:tls';
import { randomBytes } from 'node:crypto';

// 本机 Node 的 bundled CA 可能还没有系统刚更新的新根证书（实测 2026-12 的
// Let's Encrypt 新根：curl(schannel) 通、Node fetch/WebSocket 报
// UNABLE_TO_GET_ISSUER_CERT_LOCALLY）。Node 24+ 提供系统 CA 读取接口，这里把系统
// 根并入默认 CA；老版本没有这些 API 时静默跳过，不改变原有行为。
let _systemCaMerged = false;
export function ensureSystemCaTrusted() {
  if (_systemCaMerged) return;
  _systemCaMerged = true;
  try {
    if (typeof tls.setDefaultCACertificates === 'function' && typeof tls.getCACertificates === 'function') {
      const bundled = tls.getCACertificates('bundled');
      const system = tls.getCACertificates('system');
      if (Array.isArray(system) && system.length) {
        tls.setDefaultCACertificates([...(Array.isArray(bundled) ? bundled : []), ...system]);
      }
    }
  } catch {
    /* 取系统 CA 失败不影响 bundled CA 正常连接 */
  }
}

export class RelayRequestError extends Error {
  constructor(message, status = 400, code = '') {
    super(String(message || '设备端处理失败'));
    this.name = 'RelayRequestError';
    this.status = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500;
    if (code) this.code = String(code);
  }
}

/** 把用户填的 Hub 地址换算成设备 WebSocket 地址（http → ws，https → wss）。 */
export function buildDeviceWsUrl(hubUrl, token) {
  const raw = String(hubUrl || '').trim();
  if (!raw) throw new Error('缺少模型中心地址');
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
  let parsed;
  try {
    parsed = new URL(withProto);
  } catch {
    throw new Error('模型中心地址格式不正确');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('模型中心地址只支持 http / https');
  }
  const wsUrl = new URL(parsed.toString());
  wsUrl.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  wsUrl.pathname = `${parsed.pathname.replace(/\/+$/, '')}/ws/device`;
  wsUrl.search = '';
  wsUrl.hash = '';
  wsUrl.searchParams.set('token', String(token || ''));
  return wsUrl.toString();
}

/**
 * 原生 HTTP Upgrade 探针：读回 /ws/device 握手响应状态码（101 / 401 / …）。
 * 返回 0 = 网络不可达/超时（调用方按可重试处理）。
 */
export function probeDeviceHandshake(hubUrl, token, { timeoutMs = 3000 } = {}) {
  ensureSystemCaTrusted();
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    const done = (value) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      resolve(value);
    };
    let wsUrl;
    try {
      wsUrl = new URL(buildDeviceWsUrl(hubUrl, token));
    } catch {
      return done(0);
    }
    const isTls = wsUrl.protocol === 'wss:';
    const mod = isTls ? https : http;
    const port = Number(wsUrl.port) || (isTls ? 443 : 80);
    let req;
    try {
      req = mod.request({
        hostname: wsUrl.hostname,
        port,
        path: `${wsUrl.pathname}${wsUrl.search}`,
        method: 'GET',
        headers: {
          Connection: 'Upgrade',
          Upgrade: 'websocket',
          'Sec-WebSocket-Key': randomBytes(16).toString('base64'),
          'Sec-WebSocket-Version': '13',
        },
      }, (res) => {
        res.resume();
        done(res.statusCode || 0);
      });
    } catch {
      return done(0);
    }
    req.on('upgrade', (res, socket) => {
      try { socket.destroy(); } catch {}
      done(res.statusCode || 0);
    });
    req.on('error', () => done(0));
    timer = setTimeout(() => {
      try { req.destroy(); } catch {}
      done(0);
    }, Math.max(1, timeoutMs));
    timer.unref?.();
    try { req.end(); } catch { done(0); }
  });
}

function getWebSocketImpl() {
  if (typeof globalThis.WebSocket === 'function') return globalThis.WebSocket;
  return null;
}

function dataToText(data) {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (data instanceof ArrayBuffer) return Buffer.from(data).toString('utf8');
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength).toString('utf8');
  return '';
}

export class CloudRelayClient {
  constructor({
    hubUrl,
    token,
    device = {},
    handlers = {},
    onStatus,
    WebSocketImpl,
    reconnectBaseMs = 1000,
    reconnectMaxMs = 30000,
    probeHandshake = probeDeviceHandshake,
    logger,
  } = {}) {
    this.hubUrl = String(hubUrl || '');
    this.token = String(token || '');
    this.device = {
      name: String(device.name || ''),
      platform: String(device.platform || ''),
      version: String(device.version || ''),
      hostname: String(device.hostname || ''),
    };
    this.handlers = handlers || {};
    this.onStatus = typeof onStatus === 'function' ? onStatus : null;
    this.WebSocketImpl = WebSocketImpl || getWebSocketImpl();
    this.reconnectBaseMs = Math.max(1, Number(reconnectBaseMs) || 1000);
    this.reconnectMaxMs = Math.max(this.reconnectBaseMs, Number(reconnectMaxMs) || 30000);
    this.probeHandshake = probeHandshake;
    this.logger = logger;
    this.stopped = true;
    this.ws = null;
    this._attempt = 0;
    this._timer = null;
    this._connSeq = 0;
    this._connAbort = null;
    this._inFlight = new Set();
    this.status = {
      state: 'disconnected',
      connected: false,
      error: '',
      reconnectAttempt: 0,
      lastConnectedAt: 0,
    };
  }

  getStatus() {
    return { ...this.status };
  }

  _setStatus(patch) {
    this.status = { ...this.status, ...patch };
    try { this.onStatus?.({ ...this.status }); } catch {}
  }

  start() {
    if (!this.stopped) return;
    this.stopped = false;
    if (!this.WebSocketImpl) {
      this._setStatus({ state: 'disconnected', connected: false, error: '当前 Node 版本不支持内置 WebSocket' });
      return;
    }
    this._connect();
  }

  stop() {
    this.stopped = true;
    this._connSeq += 1;
    if (this._timer) {
      clearTimeout(this._timer);
      this._timer = null;
    }
    try { this._connAbort?.abort(); } catch {}
    this._connAbort = null;
    this._inFlight.clear();
    const ws = this.ws;
    this.ws = null;
    if (ws) {
      try { ws.close(1000, 'client stop'); } catch {}
    }
    this._setStatus({ state: 'disconnected', connected: false });
  }

  /** 测试与运行期共用：立即尝试一次连接（重连由内部定时器驱动）。 */
  _connect() {
    if (this.stopped) return;
    let wsUrl;
    try {
      wsUrl = buildDeviceWsUrl(this.hubUrl, this.token);
    } catch (err) {
      this._setStatus({ state: 'disconnected', connected: false, error: String(err?.message || err) });
      return;
    }
    ensureSystemCaTrusted();
    const seq = ++this._connSeq;
    const connAbort = new AbortController();
    this._connAbort = connAbort;
    this._setStatus({
      state: 'connecting',
      connected: false,
      error: '',
      reconnectAttempt: this._attempt,
    });

    let ws;
    try {
      ws = new this.WebSocketImpl(wsUrl);
    } catch (err) {
      this._handleConnectFailure(seq, String(err?.message || err));
      return;
    }
    let opened = false;
    let lastError = '';
    let sawError = false;

    const sendRaw = (obj) => {
      try {
        if (ws.readyState === 1) ws.send(JSON.stringify(obj));
        return true;
      } catch {
        return false;
      }
    };

    const onOpen = () => {
      if (this.stopped || seq !== this._connSeq) return;
      opened = true;
      this.ws = ws;
      this._attempt = 0;
      this._setStatus({
        state: 'connected',
        connected: true,
        error: '',
        reconnectAttempt: 0,
        lastConnectedAt: Date.now(),
      });
      sendRaw({
        type: 'hello',
        device: { ...this.device, protocolVersion: 1 },
      });
    };

    const onMessage = (eventOrData) => {
      if (this.stopped || seq !== this._connSeq) return;
      const raw = eventOrData && typeof eventOrData === 'object' && 'data' in eventOrData
        ? eventOrData.data
        : eventOrData;
      const text = dataToText(raw);
      if (!text) return;
      let msg;
      try { msg = JSON.parse(text); } catch { return; }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ping') {
        // 心跳必须在事件循环里直接回，不能等任何异步处理（流式聊天期间也一样）
        sendRaw({ type: 'pong' });
        return;
      }
      if (msg.type === 'pong') return;
      if (msg.type === 'req') {
        void this._handleReq(ws, msg, connAbort.signal);
      }
    };

    const onError = (event) => {
      if (this.stopped || seq !== this._connSeq) return;
      sawError = true;
      const err = event?.error || event?.message || '';
      lastError = String(err?.message || err || '');
    };

    const onClose = () => {
      if (seq !== this._connSeq) return;
      this.ws = null;
      if (this._connAbort === connAbort) this._connAbort = null;
      try { connAbort.abort(); } catch {}
      this._inFlight.clear();
      if (this.stopped) return;
      if (opened) {
        this._scheduleReconnect(lastError || '');
        return;
      }
      void this._handleConnectFailure(seq, lastError || (sawError ? '连接失败' : ''));
    };

    const add = (type, fn) => {
      if (typeof ws.addEventListener === 'function') ws.addEventListener(type, fn);
      else if (typeof ws.on === 'function') ws.on(type, fn);
    };
    add('open', onOpen);
    add('message', onMessage);
    add('error', onError);
    add('close', onClose);
  }

  async _handleConnectFailure(seq, errorMessage) {
    if (this.stopped || seq !== this._connSeq) return;
    this._setStatus({ state: 'disconnected', connected: false, error: errorMessage || '' });
    let probeStatus = 0;
    try {
      probeStatus = await this.probeHandshake(this.hubUrl, this.token, { timeoutMs: 3000 });
    } catch {
      probeStatus = 0;
    }
    if (this.stopped || seq !== this._connSeq) return;
    if (probeStatus === 401 || probeStatus === 403) {
      this._setStatus({
        state: 'auth_failed',
        connected: false,
        error: '设备令牌无效或已解绑，请在设置里重新绑定',
      });
      return;
    }
    this._scheduleReconnect(errorMessage || '');
  }

  _scheduleReconnect(errorMessage = '') {
    if (this.stopped) return;
    if (this._timer) return;
    const attempt = this._attempt;
    const delay = Math.min(this.reconnectMaxMs, this.reconnectBaseMs * (2 ** Math.min(attempt, 20)));
    this._attempt = attempt + 1;
    this._setStatus({
      state: 'disconnected',
      connected: false,
      reconnectAttempt: this._attempt,
      error: errorMessage || (this.status.error || ''),
    });
    this._timer = setTimeout(() => {
      this._timer = null;
      if (!this.stopped) this._connect();
    }, delay);
    this._timer.unref?.();
  }

  async _handleReq(ws, msg, signal) {
    const id = msg.id;
    const method = String(msg.method || '');
    const params = msg.params && typeof msg.params === 'object' ? msg.params : {};
    const entry = { id };
    this._inFlight.add(entry);
    const isCurrent = () => this.ws === ws && ws.readyState === 1 && this._inFlight.has(entry);
    const sendJson = (obj) => {
      if (this.ws !== ws) return false;
      if (ws.readyState !== 1) return false;
      try { ws.send(JSON.stringify(obj)); return true; } catch { return false; }
    };
    const sendStream = (event) => {
      if (!isCurrent()) return;
      sendJson({ type: 'stream', id, event });
    };
    try {
      if (Object.prototype.hasOwnProperty.call(this.handlers, method) && typeof this.handlers[method] === 'function') {
        const data = await this.handlers[method](params, { id, sendStream, signal });
        if (!isCurrent()) return;
        sendJson({ type: 'res', id, ok: true, data: data === undefined ? null : data });
      } else {
        if (!isCurrent()) return;
        sendJson({
          type: 'res',
          id,
          ok: false,
          error: { message: `未知方法: ${method}`, status: 400, code: 'unknown_method' },
        });
      }
    } catch (err) {
      if (!isCurrent()) return;
      const status = Number.isInteger(err?.status) && err.status >= 400 && err.status <= 599 ? err.status : 500;
      const error = { message: String(err?.message || err || '设备端处理失败'), status };
      if (err?.code) error.code = String(err.code);
      sendJson({ type: 'res', id, ok: false, error });
    } finally {
      this._inFlight.delete(entry);
    }
  }
}

export function createCloudRelayClient(options) {
  return new CloudRelayClient(options);
}
