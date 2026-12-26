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
// 模型中心连接的进程内单例（与 peerRuntime 同一套做法）：
//   · g ui 启动时若 config.json 的 cloudRelay 已绑定设备令牌则自动连；
//   · 设置页绑定 / 解绑 / 改设备名后立即重建连接，不需要重启；
//   · 同一进程重复 apply 先停旧连接再起新连接，避免留下幽灵 WebSocket。
//
// 只有非 project 角色（hub / full）真正持有这条出站长连接：整机只需要一条，
// 项目窗口改设置时由设置路由转发给 hub（见 routes/cloudRelay.js）。

import fsp from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';

import configManager from '../../../config.js';
import { DATA_DIR } from '../../../paths.js';
import { createCloudRelayClient } from '../../../cloudRelay/client.js';
import { createRelayHandlers } from '../../../cloudRelay/handlers.js';
import { agentSessionStore, searchAgentSessions } from '../routes/workbench/agentSessionStore.js';
import { buildProjectEntries, canonicalProjectPath } from '../routes/workbench/projectRegistry.js';
import logger from './logger.js';

export const DEFAULT_CLOUD_RELAY_URL = 'https://ai.flowdash.cn';

let client = null;
let localPort = 0;
let versionGetter = () => '';
let status = {
  state: 'disconnected',
  connected: false,
  error: '',
  reconnectAttempt: 0,
  lastConnectedAt: 0,
};

export function setCloudRelayLocalPort(port) {
  localPort = Number(port) || 0;
}

export function setCloudRelayVersionGetter(fn) {
  if (typeof fn === 'function') versionGetter = fn;
}

export function getCloudRelayStatus() {
  return { ...status };
}

export function isCloudRelayConnected() {
  return status.connected === true;
}

async function readTasks() {
  try {
    const raw = await fsp.readFile(path.join(DATA_DIR, 'tasks.json'), 'utf8');
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed?.tasks) ? parsed.tasks : [];
  } catch {
    return [];
  }
}

async function listRelayProjects() {
  const recentDirs = (await configManager.getRecentDirectories?.().catch(() => [])) || [];
  const tasks = await readTasks();
  const entries = buildProjectEntries({ recentDirs, tasks });

  const latestByKey = new Map();
  const bump = (key, ts) => {
    if (!key || !ts) return;
    const text = String(ts);
    const prev = latestByKey.get(key);
    if (!prev || text > prev) latestByKey.set(key, text);
  };
  try {
    const metas = await agentSessionStore.listMeta();
    for (const meta of metas) {
      if (!meta?.cwd) continue;
      bump(canonicalProjectPath(meta.cwd), meta.updatedAt);
    }
  } catch { /* 会话目录读不到不影响项目清单 */ }
  for (const task of tasks) {
    if (!task?.projectPath) continue;
    bump(canonicalProjectPath(task.projectPath), task.updatedAt || task.createdAt);
  }

  const rows = await Promise.all(entries.map(async (entry, idx) => {
    let lastActiveAt = latestByKey.get(entry.key) || '';
    if (!lastActiveAt) {
      try {
        const st = await fsp.stat(entry.path);
        lastActiveAt = new Date(st.mtimeMs).toISOString();
      } catch {
        lastActiveAt = new Date(0).toISOString();
      }
    }
    return {
      path: entry.path,
      name: entry.name || path.basename(entry.path),
      lastActiveAt,
      _order: idx,
    };
  }));
  rows.sort((a, b) => String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)) || a._order - b._order);
  return rows.map(({ _order, ...row }) => row);
}

function stopCurrentClient() {
  const old = client;
  client = null;
  if (old) {
    try { old.stop(); } catch {}
  }
}

export async function stopCloudRelayRuntime() {
  stopCurrentClient();
  status = {
    state: 'disconnected',
    connected: false,
    error: '',
    reconnectAttempt: 0,
    lastConnectedAt: status.lastConnectedAt || 0,
  };
}

/**
 * 按 config.json 的 cloudRelay 配置起/停连接。
 * @param {{getVersion?: () => string}} [opts]
 */
export async function applyCloudRelayRuntime({ getVersion } = {}) {
  if (typeof getVersion === 'function') versionGetter = getVersion;
  stopCurrentClient();

  const cfg = await configManager.getCloudRelayConfig();
  if (!cfg.deviceToken) {
    status = {
      state: cfg.unbound ? 'unbound' : 'disconnected',
      connected: false,
      error: '',
      reconnectAttempt: 0,
      lastConnectedAt: status.lastConnectedAt || 0,
    };
    return getCloudRelayStatus();
  }

  if (!localPort) {
    status = {
      state: 'disconnected',
      connected: false,
      error: '本机 g ui 服务端口尚未就绪',
      reconnectAttempt: 0,
      lastConnectedAt: status.lastConnectedAt || 0,
    };
    return getCloudRelayStatus();
  }

  const handlers = createRelayHandlers({
    getLocalPort: () => localPort,
    sessionStore: agentSessionStore,
    searchSessions: searchAgentSessions,
    listProjects: listRelayProjects,
  });

  const next = createCloudRelayClient({
    hubUrl: cfg.url || DEFAULT_CLOUD_RELAY_URL,
    token: cfg.deviceToken,
    device: {
      name: cfg.name || os.hostname(),
      platform: process.platform,
      version: versionGetter() || '',
      hostname: os.hostname(),
    },
    handlers,
    onStatus: (st) => {
      if (client !== next) return;
      status = { ...status, ...st };
    },
    logger,
  });
  client = next;
  status = {
    state: 'connecting',
    connected: false,
    error: '',
    reconnectAttempt: 0,
    lastConnectedAt: status.lastConnectedAt || 0,
  };
  next.start();
  return getCloudRelayStatus();
}
