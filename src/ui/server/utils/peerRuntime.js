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
// peer 监听的生命周期（进程内单例）。
//
// 为什么要有这一层：设置面板上「允许其他机器提问」是个开关，如果它只在启动时读一次，
// 用户改完还得重启 g ui —— 那这个开关就等于摆设。这里把"读配置 → 起/停监听"收成
// 一个函数，启动时调一次，开关一改再调一次，行为完全一致。
//
// 单例的必要性：同一进程只能绑同一个端口。重复 apply 必须先停旧的再起新的，
// 否则改端口会留下一个"还在旧端口上回答"的幽灵实例。
//
// 飞书长连接也归这里管（同一个持有者：hub/full 角色）：飞书长连接是集群模式、
// 不支持广播，整机只能有一条连接 —— 与"peer 端口整机唯一"是同一套分工。
// 它与 HTTP peer 开关互相独立：不开入站端口也能只用飞书。

import { startPeerServer } from '../../../peer/server.js';
import { createFeishuRuntime, setFeishuRuntime } from '../../../peer/feishuRuntime.js';
import { readState } from '../../../peer/store.js';
import logger from './logger.js';

/** @type {import('node:http').Server|null} */
let handle = null;
/** 本机 g ui 的端口（peer 服务端收到提问后要环回调用它）。 */
let localPort = 0;
/** 当前真的绑在哪个端口上（0 = 没绑）。 */
let boundPort = 0;
/** @type {import('../../../peer/feishuRuntime.js').FeishuPeerRuntime|null} */
let feishuRuntime = null;

/** g ui 真正就绪后由 index.js 注入。 */
export function setPeerLocalPort(port) {
  localPort = Number(port) || 0;
}

/** 当前是否在监听（HTTP peer 端口）。 */
export function isPeerRunning() {
  return !!handle;
}

/** 正在提供服务的 peer 端口（没在听就是 0），用于写进实例注册表。 */
export function getPeerPort() {
  return handle ? boundPort : 0;
}

/** 飞书长连接是否已建立。 */
export function isFeishuPeerRunning() {
  return !!feishuRuntime && feishuRuntime.isRunning();
}

/** 飞书长连接的当前状态（没启动时返回 idle 形状，调用方不用判空）。 */
export function getFeishuPeerStatus() {
  if (feishuRuntime) return feishuRuntime.getStatus();
  return {
    running: false,
    connected: false,
    state: 'idle',
    appId: '',
    chatId: '',
    botOpenId: '',
    botName: '',
    error: '',
    startedAt: 0
  };
}

/** 停掉监听（幂等）：HTTP peer 端口 + 飞书长连接一起停。 */
export async function stopPeerRuntime() {
  const h = handle;
  handle = null;
  boundPort = 0;
  const f = feishuRuntime;
  feishuRuntime = null;
  setFeishuRuntime(null);
  if (h) {
    await new Promise((resolve) => {
      try {
        h.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
  if (f) {
    try {
      await f.stop();
    } catch (err) {
      logger.warn?.(`[peer] 停止飞书长连接失败: ${err?.message || err}`);
    }
  }
}

/**
 * 按当前身份配置应用 peer 监听：HTTP 端口按 self.enabled 起/停，
 * 飞书长连接按 feishu.enabled 起/停（两者独立）。
 *
 * @param {object} self peers.json 里的 self
 * @param {{getVersion?: () => string, feishu?: object}} [opts]
 *   feishu 不传时从 peers.json 读（reload 路径靠这个）
 * @returns {Promise<{running:boolean, port:number|null, feishu:object}>}
 */
export async function applyPeerRuntime(self, { getVersion, feishu } = {}) {
  await stopPeerRuntime();

  let httpError = null;
  let httpResult = { running: false, port: null };
  if (self?.enabled && self.token) {
    if (!localPort) {
      logger.warn('[peer] 本机端口未知，暂时无法开启（主服务还没 listening）');
    } else {
      boundPort = self.port;
      try {
        handle = await startPeerServer({
          self,
          getLocalPort: () => localPort,
          getVersion
        });
        httpResult = { running: true, port: self.port };
      } catch (err) {
        boundPort = 0;
        handle = null;
        httpError = err;
      }
    }
  }

  // 飞书长连接：与 HTTP peer 开关互相独立；配置不完整时直接跳过
  let cfg = feishu;
  if (cfg === undefined) {
    try {
      cfg = (await readState()).feishu;
    } catch {
      cfg = null;
    }
  }
  let feishuStatus = getFeishuPeerStatus();
  if (cfg?.enabled && cfg.appId && cfg.appSecret && cfg.chatId) {
    if (!localPort) {
      logger.warn('[peer] 本机端口未知，暂时无法开启飞书长连接（主服务还没 listening）');
    } else {
      const rt = createFeishuRuntime({
        self,
        getLocalPort: () => localPort,
        getVersion
      });
      feishuRuntime = rt;
      setFeishuRuntime(rt);
      try {
        feishuStatus = await rt.start(cfg);
      } catch (err) {
        feishuStatus = { ...rt.getStatus(), error: String(err?.message || err) };
        logger.warn?.(`[peer] 飞书长连接启动失败: ${err?.message || err}`);
      }
    }
  }

  if (httpError) throw httpError;
  return { ...httpResult, feishu: feishuStatus };
}
