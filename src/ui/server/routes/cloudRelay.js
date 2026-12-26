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
// 「模型中心连接」设置面板的后端：绑定 / 解绑 / 状态 / 设备名。
//
// 挂在主服务上（与 peerSettings 同一套本机界面路由）。binding 后的设备令牌只存在
// config.json 顶层 cloudRelay 字段；所有 HTTP 响应都不回显明文令牌。
//
// 整机只有一条出站长连接：hub/full 进程持有；项目窗口改设置时转发给 hub。

import os from 'node:os';
import { asyncRoute, HttpError } from '../utils/asyncRoute.js';
import configManager from '../../../config.js';
import logger from '../utils/logger.js';
import { findHubInstance } from '../utils/instanceQuery.js';
import { ensureSystemCaTrusted } from '../../../cloudRelay/client.js';
import {
  DEFAULT_CLOUD_RELAY_URL,
  getCloudRelayStatus,
  applyCloudRelayRuntime,
  stopCloudRelayRuntime,
} from '../utils/cloudRelayRuntime.js';

export { DEFAULT_CLOUD_RELAY_URL };

/** 把用户填的地址归一成 http(s) 基地址（缺协议补 https，去掉结尾斜杠）。 */
export function normalizeHubUrl(raw) {
  let text = String(raw || '').trim();
  if (!text) text = DEFAULT_CLOUD_RELAY_URL;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    throw new HttpError(400, '网站地址格式不正确');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new HttpError(400, '网站地址只支持 http / https');
  }
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`.replace(/\/+$/, '');
}

async function fetchWithTimeout(fetchFn, url, options = {}, timeoutMs = 15000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  timer.unref?.();
  try {
    return await fetchFn(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

export function registerCloudRelayRoutes({
  app,
  role = 'project',
  runtime = { getCloudRelayStatus, applyCloudRelayRuntime, stopCloudRelayRuntime },
  query = { findHubInstance },
  fetchFn = (...args) => fetch(...args),
  configManagerDep = configManager,
  getVersion = () => '',
  hostnameFn = () => os.hostname(),
  platform = process.platform,
} = {}) {
  const canServe = role !== 'project';

  async function readConfig() {
    try {
      return await configManagerDep.getCloudRelayConfig();
    } catch {
      return configManagerDep.defaultCloudRelayConfig?.() || {
        url: '', deviceId: '', deviceToken: '', name: '', unbound: false,
      };
    }
  }

  function buildView(cfg, rtStatus) {
    const bound = Boolean(cfg?.deviceToken);
    const baseState = bound ? 'connecting' : (cfg?.unbound ? 'unbound' : 'disconnected');
    const state = bound ? (rtStatus?.state || baseState) : baseState;
    const connected = bound && state === 'connected' && rtStatus?.connected !== false;
    return {
      bound,
      url: cfg?.url || DEFAULT_CLOUD_RELAY_URL,
      hubUrl: cfg?.url || DEFAULT_CLOUD_RELAY_URL,
      deviceId: cfg?.deviceId || '',
      name: cfg?.name || hostnameFn(),
      defaultName: hostnameFn(),
      platform,
      state,
      connected,
      connecting: state === 'connecting',
      error: bound ? String(rtStatus?.error || '') : '',
      reconnectAttempt: bound ? (Number(rtStatus?.reconnectAttempt) || 0) : 0,
      lastConnectedAt: bound ? (Number(rtStatus?.lastConnectedAt) || 0) : 0,
      unbound: !bound && cfg?.unbound === true,
    };
  }

  async function localStatus() {
    const cfg = await readConfig();
    const rtStatus = runtime.getCloudRelayStatus?.() || {};
    return buildView(cfg, rtStatus);
  }

  async function forwardToHub(reqPath, { method = 'GET', body } = {}) {
    const hub = await query.findHubInstance().catch(() => null);
    if (!hub?.port) {
      throw new HttpError(400, '当前没有运行中的 hub —— 请先在 hub 实例（默认 5599）里配置模型中心连接');
    }
    let resp;
    try {
      resp = await fetchFn(`http://127.0.0.1:${hub.port}${reqPath}`, {
        method,
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (err) {
      throw new HttpError(400, `通知 hub 失败：${err?.message || err}`);
    }
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.success) {
      const status = resp.status === 404 ? 400 : (resp.status || 400);
      throw new HttpError(status, data?.error || data?.message || `通知 hub 失败：HTTP ${resp.status}`);
    }
    return data;
  }

  app.get('/api/cloud-relay/status', asyncRoute(async (req, res) => {
    if (canServe) {
      const view = await localStatus();
      res.json({ success: true, status: view });
      return;
    }
    try {
      const data = await forwardToHub('/api/cloud-relay/status');
      res.json(data);
    } catch (err) {
      // hub 还没起来时也把本地保存的配置画出来（状态按未连接显示）
      if (err instanceof HttpError && /没有运行中的 hub/.test(String(err.message || ''))) {
        const view = await localStatus();
        res.json({ success: true, status: view });
        return;
      }
      throw err;
    }
  }));

  app.post('/api/cloud-relay/bind', asyncRoute(async (req, res) => {
    const body = req.body || {};
    if (!canServe) {
      const data = await forwardToHub('/api/cloud-relay/bind', { method: 'POST', body });
      res.json(data);
      return;
    }
    const code = String(body.code || '').trim();
    if (!code) throw new HttpError(400, '请填写绑定码');
    const hubUrl = normalizeHubUrl(body.hubUrl ?? body.url ?? '');
    const name = String(body.name || '').trim().slice(0, 100) || hostnameFn();

    ensureSystemCaTrusted();
    let resp;
    try {
      resp = await fetchWithTimeout(fetchFn, `${hubUrl}/api/device/bind`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          code,
          name,
          platform,
          version: String(getVersion?.() || ''),
          hostname: hostnameFn(),
        }),
      }, 15000);
    } catch (err) {
      throw new HttpError(502, `连不上模型中心 ${hubUrl}：${err?.message || err}`);
    }
    const data = await resp.json().catch(() => null);
    if (!resp.ok || !data?.ok || !data?.deviceToken) {
      const message = data?.message || `绑定失败 (HTTP ${resp.status})`;
      throw new HttpError(resp.status === 429 ? 429 : 400, message);
    }
    const deviceId = String(data.deviceId || data.device?.id || '');
    const deviceToken = String(data.deviceToken || '');
    if (!deviceId || !deviceToken) throw new HttpError(502, '模型中心返回不完整（缺少设备 ID / 令牌）');

    await configManagerDep.saveCloudRelayConfig({
      url: hubUrl,
      deviceId,
      deviceToken,
      name,
      unbound: false,
    });
    const rtStatus = await runtime.applyCloudRelayRuntime({ getVersion });
    const cfg = await readConfig();
    logger.info(`[cloud-relay] 已绑定设备 ${deviceId}，连接 ${hubUrl}`);
    res.json({ success: true, status: buildView(cfg, rtStatus) });
  }));

  app.post('/api/cloud-relay/unbind', asyncRoute(async (req, res) => {
    if (!canServe) {
      const data = await forwardToHub('/api/cloud-relay/unbind', { method: 'POST', body: req.body || {} });
      res.json(data);
      return;
    }
    await runtime.stopCloudRelayRuntime?.();
    await configManagerDep.saveCloudRelayConfig({
      deviceId: '',
      deviceToken: '',
      unbound: true,
    });
    const rtStatus = await runtime.applyCloudRelayRuntime({ getVersion });
    const cfg = await readConfig();
    logger.info('[cloud-relay] 已解绑并清除本机设备令牌');
    res.json({ success: true, status: buildView(cfg, rtStatus) });
  }));

  app.post('/api/cloud-relay/name', asyncRoute(async (req, res) => {
    if (!canServe) {
      const data = await forwardToHub('/api/cloud-relay/name', { method: 'POST', body: req.body || {} });
      res.json(data);
      return;
    }
    const name = String(req.body?.name || '').trim().slice(0, 100);
    if (!name) throw new HttpError(400, '设备名不能为空');
    await configManagerDep.saveCloudRelayConfig({ name });
    const cfg = await readConfig();
    let rtStatus;
    if (cfg.deviceToken) {
      rtStatus = await runtime.applyCloudRelayRuntime({ getVersion });
    } else {
      rtStatus = runtime.getCloudRelayStatus?.() || {};
    }
    res.json({ success: true, status: buildView(cfg, rtStatus) });
  }));
}
