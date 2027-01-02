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

// POST /api/open-project-gui
// 在本机后台以 project 角色启动目标目录的 Git 面板（无 cmd 黑窗），就绪后把 url 返回给前端开新标签页。
// 独立成模块并支持依赖注入（spawn / fetch / net / fs / killTree 等），单测不真起进程、不联网。
// 注意：挂载在 registerFsRoutes 内（hub 角色不经过 projectOnly 过滤），hub 窗口里也能直接调用。

import { spawn as nodeSpawn } from 'child_process';
import nodeNet from 'node:net';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import logger from '../utils/logger.js';
import { asyncRoute } from '../utils/asyncRoute.js';

const DEFAULT_CLI_ENTRY = fileURLToPath(new URL('../../../gitCommit.js', import.meta.url));
const MAX_PATH_LENGTH = 4096;
const TIMEOUT_ERROR = '项目窗口启动超时，请稍后重试';
const INVALID_DIR_ERROR = '目录不存在或不是目录';

function defaultKillTree(child, { platform, spawnImpl }) {
  const pid = child && Number.isInteger(child.pid) && child.pid > 0 ? child.pid : null;
  if (!pid) return;
  if (platform === 'win32') {
    try {
      const killer = spawnImpl('taskkill', ['/PID', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      if (killer && typeof killer.on === 'function') killer.on('error', () => {});
      if (killer && typeof killer.unref === 'function') killer.unref();
    } catch {
      // 子进程可能已经退出，忽略清理失败
    }
    return;
  }
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try { process.kill(pid, 'SIGKILL'); } catch { /* 已退出 */ }
  }
}

async function findFreePort(netImpl) {
  return new Promise((resolve, reject) => {
    const server = netImpl.createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      const port = addr && typeof addr === 'object' ? addr.port : null;
      server.close((closeErr) => {
        if (closeErr) reject(closeErr);
        else if (!port) reject(new Error('未能分配到空闲端口'));
        else resolve(port);
      });
    });
  });
}

async function probeHealth(fetchImpl, port, requestTimeoutMs) {
  const controller = new AbortController();
  let timer;
  const timeout = new Promise((resolve) => {
    timer = setTimeout(() => {
      try { controller.abort(); } catch { /* noop */ }
      resolve(null);
    }, requestTimeoutMs);
    if (typeof timer.unref === 'function') timer.unref();
  });
  try {
    const resp = await Promise.race([
      Promise.resolve()
        .then(() => fetchImpl(`http://127.0.0.1:${port}/api/health`, { signal: controller.signal }))
        .catch(() => null),
      timeout,
    ]);
    return !!(resp && resp.ok);
  } finally {
    clearTimeout(timer);
  }
}

export function createOpenProjectGuiHandler(deps = {}) {
  const spawnImpl = deps.spawnImpl || nodeSpawn;
  const fetchImpl = deps.fetchImpl || ((url, init) => globalThis.fetch(url, init));
  const netImpl = deps.netImpl || nodeNet;
  const fsImpl = deps.fsImpl || fs;
  const statImpl = deps.statImpl || ((p) => fsImpl.stat(p));
  const killTreeImpl = deps.killTreeImpl || defaultKillTree;
  const sleepImpl = deps.sleepImpl || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  const execPath = deps.execPath || process.execPath;
  const cliEntry = deps.cliEntry || DEFAULT_CLI_ENTRY;
  const baseEnv = deps.env || process.env;
  const platform = deps.platform || process.platform;
  const totalTimeoutMs = deps.totalTimeoutMs || 12000;
  const intervalMs = deps.intervalMs || 300;
  const requestTimeoutMs = deps.requestTimeoutMs || 1000;

  // 同一 targetDir 的并发请求共用同一个启动 Promise，避免同时拉起多个实例抢端口/占内存。
  const inflight = new Map();

  async function launch(targetDir) {
    try {
      const cliStat = await statImpl(cliEntry).catch(() => null);
      if (!cliStat || (typeof cliStat.isFile === 'function' && !cliStat.isFile())) {
        logger.error(`[open-project-gui] CLI 入口不存在: ${cliEntry}`);
        return { status: 500, body: { success: false, error: '项目 Git 面板启动入口不存在' } };
      }

      const port = await findFreePort(netImpl);
      // 子进程是独立实例，不能继承父进程的 PORT，否则又会被拉回同一个端口。
      const { PORT: _ignorePort, ...restEnv } = baseEnv || {};

      let child;
      try {
        child = spawnImpl(execPath, [cliEntry, 'ui', '--role=project', `--port=${port}`], {
          cwd: targetDir,
          env: restEnv,
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
      } catch (error) {
        logger.error(`[open-project-gui] spawn 失败: ${error?.message || error}`);
        return { status: 500, body: { success: false, error: TIMEOUT_ERROR } };
      }

      if (child && typeof child.on === 'function') child.on('error', () => {});
      if (child && typeof child.unref === 'function') child.unref();

      let exited = false;
      if (child && typeof child.once === 'function') child.once('exit', () => { exited = true; });
      else if (child && typeof child.on === 'function') child.on('exit', () => { exited = true; });

      const deadline = Date.now() + totalTimeoutMs;
      while (Date.now() < deadline && !exited) {
        const ok = await probeHealth(fetchImpl, port, requestTimeoutMs);
        if (ok && !exited) {
          return {
            status: 200,
            body: { success: true, url: `http://127.0.0.1:${port}`, port },
          };
        }
        if (exited) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) break;
        await sleepImpl(Math.min(intervalMs, remaining));
      }

      await Promise.resolve(killTreeImpl(child, { platform, spawnImpl })).catch(() => {});
      return { status: 504, body: { success: false, error: TIMEOUT_ERROR } };
    } catch (error) {
      logger.error(`[open-project-gui] 启动失败: ${error?.message || error}`);
      return { status: 500, body: { success: false, error: TIMEOUT_ERROR } };
    }
  }

  return asyncRoute(async (req, res) => {
    const rawPath = req?.body?.path;
    if (typeof rawPath !== 'string' || !rawPath.trim() || rawPath.length > MAX_PATH_LENGTH || rawPath.includes('\0')) {
      return res.status(400).json({ success: false, error: INVALID_DIR_ERROR });
    }

    const targetDir = path.resolve(rawPath.trim());
    const st = await statImpl(targetDir).catch(() => null);
    if (!st || !st.isDirectory()) {
      return res.status(400).json({ success: false, error: INVALID_DIR_ERROR });
    }

    let task = inflight.get(targetDir);
    if (!task) {
      task = launch(targetDir);
      inflight.set(targetDir, task);
    }
    try {
      const result = await task;
      return res.status(result.status).json(result.body);
    } finally {
      if (inflight.get(targetDir) === task) inflight.delete(targetDir);
    }
  });
}

export function registerOpenProjectGuiRoutes({ app, ...deps }) {
  app.post('/api/open-project-gui', createOpenProjectGuiHandler(deps));
}
