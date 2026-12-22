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
// 「跨机器」设置面板的后端：本机身份 + 对端清单的读写与探活。
//
// 挂在**主服务**上（127.0.0.1 + Origin 守卫），不是 peer 端口 —— peer 端口是给
// 别的机器用的（要令牌），这组接口是给本机界面用的（不需要令牌，也拿不到对方机器的
// 东西）。两套路由同名会混淆，所以这里统一用 /api/peer-settings 前缀。
//
// 一个必须记住的事实：**peer 端口整机唯一**。一台机器可以同时开好几个 g ui
// （项目窗口随用随开），但 5600 只能有一个进程 listen。所以这里定了一条分工：
//
//   · hub / full 角色 —— 自己监听，持有端口
//   · project 角色   —— 永不监听；改开关时把"重新读配置"转发给 hub
//
// 状态一律以"端口上有没有人在服务"为准（本进程 handle ∪ 注册表里的 peerPort 持有者），
// 不能只看自己进程 —— 否则项目窗口会显示"开关开着却已停止"，而 5600 其实是好的。

import { asyncRoute, HttpError } from '../utils/asyncRoute.js';
import logger from '../utils/logger.js';
import {
  ensureSelf,
  readState,
  updateSelf,
  updateFeishu,
  upsertPeer,
  removePeer,
  rotateSelfToken,
  PEER_DEFAULT_PORT
} from '../../../peer/store.js';
import { fetchPeerInfo } from '../../../peer/client.js';
import { isFeishuUrl } from '../../../peer/feishuProtocol.js';
import { getFeishuRuntime, FEISHU_PING_TIMEOUT_MS } from '../../../peer/feishuRuntime.js';
import {
  applyPeerRuntime,
  isPeerRunning,
  getPeerPort,
  getFeishuPeerStatus
} from '../utils/peerRuntime.js';
import { findPeerOwner, findHubInstance } from '../utils/instanceQuery.js';

const PROBE_TIMEOUT_MS = 2500;
const FEISHU_PROBE_TIMEOUT_MS = FEISHU_PING_TIMEOUT_MS;

/** 对端在线探测：失败不抛，只标记 offline（面板要能一眼看出"连不上"）。 */
async function probe(peer) {
  try {
    const timeoutMs = isFeishuUrl(peer?.url) ? FEISHU_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS;
    const info = await fetchPeerInfo(peer, { timeoutMs });
    return {
      online: true,
      remoteName: info.name || '',
      remoteAvatar: info.avatar || '',
      version: info.version || '',
      remoteId: info.id || '',
      // 对端自报的系统（老版本对端没有这两个字段 → null / ''，界面显示"系统未知"）
      os: info.os || null,
      shell: info.shell || ''
    };
  } catch (err) {
    return { online: false, error: String(err?.message || err) };
  }
}

export function registerPeerSettingsRoutes({
  app,
  role = 'project',
  // 注入口（与 explorerContextMenu 的 execFileFn 同一套做法）：
  //   runtime —— 单测替换掉，避免真的 bind 一个 0.0.0.0 端口；
  //   query   —— 同上，避免读这台机器真实的实例注册表；
  //   fetchFn —— 转发给 hub 的那一次请求，单测直接给假响应。
  runtime = { applyPeerRuntime, isPeerRunning, getPeerPort },
  query = { findPeerOwner, findHubInstance },
  fetchFn = (...args) => fetch(...args)
} = {}) {
  /** 本角色是否有资格自己监听 peer 端口。 */
  const canServe = role !== 'project';

  /** 端口上到底有没有人在服务（含"另一个进程在服务"这种情况）。 */
  async function isServing(port) {
    if (runtime.isPeerRunning()) return true;
    const owner = await query.findPeerOwner(port);
    return !!owner && owner.pid !== process.pid;
  }

  /**
   * 让配置生效。
   * hub/full：就地重起监听；project：转发给 hub（自己不抢端口）。
   * 返回里带 `feishu` 状态（applyPeerRuntime 会顺带按配置起/停飞书长连接）。
   */
  async function applyConfig(self) {
    if (canServe) {
      const applied = await runtime.applyPeerRuntime(self);
      return {
        running: runtime.isPeerRunning(),
        port: runtime.getPeerPort(),
        warning: '',
        feishu: applied?.feishu
      };
    }
    const hub = await query.findHubInstance();
    if (!hub) {
      return { running: false, port: 0, warning: '当前没有运行中的 hub —— 跨机器服务由 hub 提供，先把 hub 起起来', feishu: undefined };
    }
    try {
      const res = await fetchFn(`http://127.0.0.1:${hub.port}/api/peer-settings/reload`, { method: 'POST' });
      const data = await res.json().catch(() => null);
      if (!res.ok || !data?.success) {
        // 状态码必须露出来：hub 是旧版本时这条路由根本不存在，用户只看到
        // 「not found」会以为是网络问题；写成 HTTP 404 才看得出是版本不一致。
        throw new Error(`HTTP ${res.status}${data?.error ? `：${data.error}` : ''}`);
      }
      return { running: data.running === true, port: data.port || 0, warning: '', feishu: data.feishu };
    } catch (err) {
      throw new HttpError(400, `通知 hub 失败：${err?.message || err}`);
    }
  }

  /** 飞书配置的对外视图（**不回显 appSecret 明文**，只给 hasSecret）。 */
  function feishuView(state, status) {
    const cfg = state?.feishu || {};
    return {
      enabled: cfg.enabled === true,
      appId: cfg.appId || '',
      chatId: cfg.chatId || '',
      botOpenId: cfg.botOpenId || status?.botOpenId || '',
      botName: cfg.botName || status?.botName || '',
      allowedUsers: Array.isArray(cfg.allowedUsers) ? cfg.allowedUsers : [],
      hasSecret: !!cfg.appSecret,
      status: status || getFeishuPeerStatus()
    };
  }

  /** 读飞书配置 + 当前连接状态；项目窗口自己没持有长连接时去问 hub。 */
  async function readFeishuInfo(state, appliedStatus) {
    let status = appliedStatus || getFeishuPeerStatus();
    if (!canServe && !status?.running) {
      const hub = await query.findHubInstance().catch(() => null);
      if (hub?.port) {
        try {
          const res = await fetchFn(`http://127.0.0.1:${hub.port}/api/peer-settings/feishu/relay`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'status' })
          });
          const data = await res.json().catch(() => null);
          if (data?.success && data.status) status = data.status;
        } catch { /* 拿不到就按未运行显示 */ }
      }
    }
    return feishuView(state, status);
  }

  /** 从 relay 请求体里取对端条目（只认这几个字段）。 */
  function peerFromRelayBody(raw) {
    const url = String(raw?.url || '').trim();
    const token = String(raw?.token || '').trim();
    if (!url || !isFeishuUrl(url)) throw new HttpError(400, 'relay 只接受 feishu:// 地址的对端');
    if (!token) throw new HttpError(400, '对端缺少令牌');
    return {
      id: String(raw?.id || '').trim(),
      name: String(raw?.name || '').trim(),
      url,
      token
    };
  }

  /**
   * GET /api/peer-settings
   * 本机身份 + 对端清单（附带一次并发探活）。
   *
   * `?probe=0`：只返回配置本身、**不探活**。给设置面板首屏用 ——
   * 探活单台超时 2.5s，一台离线的对端就能把整个响应拖到 3s，期间面板只能显示
   * 默认值（已停止 / 昵称空 / 令牌—），看着像配置丢了。面板先用 probe=0 把身份
   * 画出来，再后台补一次带探活的请求刷新在线状态。
   */
  app.get('/api/peer-settings', asyncRoute(async (req, res) => {
    const state = await ensureSelf();
    const peers = state.peers || [];
    const withProbe = String(req.query?.probe ?? '') !== '0';
    const probed = withProbe
      ? await Promise.all(peers.map(async (p) => ({ ...p, ...(await probe(p)) })))
      : peers.map((p) => ({ ...p, online: false, version: '', os: null, shell: '', error: '' }));

    // 昵称**以对方自报为准**（对方在它自己的设置里改了就跟着变）。
    // 变了顺手落盘：否则对方改名后、下次它离线时又显示回旧名字。
    const rows = await Promise.all(probed.map(async (p) => {
      const remoteName = p.online ? String(p.remoteName || '').trim() : '';
      if (remoteName && remoteName !== p.name) {
        await upsertPeer({ id: p.id, name: remoteName, url: p.url, token: p.token }).catch(() => {});
      }
      return {
        id: p.id,
        name: remoteName || p.name,
        avatar: p.online ? String(p.remoteAvatar || '') : '',
        url: p.url,
        online: p.online,
        version: p.version || '',
        os: p.online ? (p.os || null) : null,
        shell: p.online ? (p.shell || '') : '',
        error: p.error || ''
      };
    }));

    res.json({
      success: true,
      running: await isServing(state.self.port),
      self: state.self,
      peers: rows,
      feishu: await readFeishuInfo(state)
    });
  }));

  /** POST /api/peer-settings/self —— 改昵称 / 头像 / 端口 / 开关。 */
  app.post('/api/peer-settings/self', asyncRoute(async (req, res) => {
    const body = req.body || {};
    if (body.port !== undefined) {
      const port = Number(body.port);
      if (!Number.isInteger(port) || port <= 0 || port > 65535) {
        throw new HttpError(400, '端口必须是 1-65535 的整数');
      }
    }
    const state = await updateSelf({
      name: typeof body.name === 'string' ? body.name : undefined,
      // 上传的头像在客户端已裁成 256×256 并转成 data URL（约 10~30KB），所以这里放宽到 400KB。
      // 超过这个量级基本是误传原图 —— 前端已经拒绝过 8MB 以上的源文件。
      avatar: typeof body.avatar === 'string' ? body.avatar.slice(0, 400_000) : undefined,
      port: body.port !== undefined ? Number(body.port) : undefined,
      enabled: typeof body.enabled === 'boolean' ? body.enabled : undefined
    });

    let applied;
    try {
      applied = await applyConfig(state.self);
    } catch (err) {
      // 起不来就别假装开着：回滚开关，把真实原因交给用户
      if (state.self.enabled) await updateSelf({ enabled: false });
      throw new HttpError(400, `peer 端口 ${state.self.port} 起不来：${err?.message || err}`);
    }

    res.json({ success: true, running: applied.running, warning: applied.warning, self: state.self });
  }));

  /** POST /api/peer-settings/token —— 重新生成令牌（旧的立即失效）。 */
  app.post('/api/peer-settings/token', asyncRoute(async (req, res) => {
    const state = await rotateSelfToken();
    logger.info('[peer-settings] 令牌已重置');
    // 必须重启监听：运行中的实例持有的是**旧令牌**的闭包，不换就不生效
    let applied = { running: false, warning: '' };
    try {
      applied = await applyConfig(state.self);
    } catch (err) {
      logger.warn(`[peer-settings] 令牌已换但监听未重启: ${err?.message || err}`);
    }
    res.json({ success: true, running: applied.running, warning: applied.warning, self: state.self });
  }));

  /**
   * POST /api/peer-settings/reload —— 让持有 peer 端口的进程重新读一遍 peers.json。
   *
   * 存在的理由：项目窗口改开关时不自己绑端口，而是打这个接口让 hub 去做。
   * 只有 hub/full 会真的处理，别的角色收到就忽略（避免"转发链"打转）。
   */
  app.post('/api/peer-settings/reload', asyncRoute(async (req, res) => {
    if (!canServe) {
      res.json({
        success: true,
        running: await isServing(runtime.getPeerPort() || PEER_DEFAULT_PORT),
        port: runtime.getPeerPort(),
        feishu: getFeishuPeerStatus()
      });
      return;
    }
    const state = await ensureSelf();
    const applied = await runtime.applyPeerRuntime(state.self);
    res.json({
      success: true,
      running: runtime.isPeerRunning(),
      port: runtime.getPeerPort(),
      feishu: applied?.feishu || getFeishuPeerStatus()
    });
  }));

  /**
   * POST /api/peer-settings/feishu —— 保存飞书通道配置并立即生效（重启长连接）。
   *
   * 长连接由本机主动出站建立，不需要开任何入站端口。appSecret 留空 = 不改旧值。
   */
  app.post('/api/peer-settings/feishu', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const before = await ensureSelf();
    const prev = before.feishu || {};
    const appId = body.appId !== undefined ? String(body.appId || '').trim() : (prev.appId || '');
    const chatId = body.chatId !== undefined ? String(body.chatId || '').trim() : (prev.chatId || '');
    const secretIn = typeof body.appSecret === 'string' ? body.appSecret.trim() : '';
    const hasSecret = !!secretIn || !!prev.appSecret;
    const enabled = typeof body.enabled === 'boolean' ? body.enabled : prev.enabled === true;

    if (appId && !appId.startsWith('cli_')) {
      throw new HttpError(400, 'App ID 应以 cli_ 开头（飞书开放平台 → 凭证与基础信息）');
    }
    if (chatId && !chatId.startsWith('oc_')) {
      throw new HttpError(400, '群 Chat ID 应以 oc_ 开头（飞书群设置页可复制）');
    }
    if (enabled && (!appId || !chatId || !hasSecret)) {
      throw new HttpError(400, '开启飞书连接需要填齐 App ID、App Secret 与群 Chat ID');
    }
    // 允许发指令的用户名单：数组或逗号/空白分隔的字符串；不传 = 不动旧值
    let allowedUsers;
    if (body.allowedUsers !== undefined) {
      const list = Array.isArray(body.allowedUsers)
        ? body.allowedUsers
        : String(body.allowedUsers || '').split(/[,\s]+/);
      allowedUsers = [...new Set(list.map((v) => String(v || '').trim()).filter(Boolean))].slice(0, 50);
      const bad = allowedUsers.find((v) => !v.startsWith('ou_'));
      if (bad) throw new HttpError(400, `用户 open_id 应以 ou_ 开头：${bad}`);
    }

    const state = await updateFeishu({
      enabled,
      appId,
      appSecret: secretIn,
      chatId,
      ...(allowedUsers !== undefined ? { allowedUsers } : {})
    });
    let applied = { running: false, port: 0, warning: '', feishu: undefined };
    try {
      applied = await applyConfig(state.self);
    } catch (err) {
      // hub 角色：applyPeerRuntime 只会在 HTTP peer 端口绑不上时抛错（飞书长连接自己
      // 的连接失败会体现在 feishu.status.error 里，不抛）—— 那是另一件事，别把飞书配置回滚掉，
      // 把 HTTP 的错误作为 warning 带回去即可。
      if (canServe) {
        applied = { running: false, port: 0, warning: String(err?.message || err), feishu: getFeishuPeerStatus() };
      } else if (err instanceof HttpError) {
        throw err;
      } else {
        throw new HttpError(400, `通知 hub 失败：${err?.message || err}`);
      }
    }
    const latest = await ensureSelf();
    res.json({
      success: true,
      running: applied.running,
      warning: applied.warning,
      feishu: await readFeishuInfo(latest, applied.feishu)
    });
  }));

  /**
   * POST /api/peer-settings/feishu/relay —— 本机其他进程（`g mcp` 子进程 / CLI）
   * 借用 g ui 持有的那条飞书长连接（发 ping / ask / 任务 / 查状态）。
   *
   * 为什么必须走这一条：飞书长连接是集群模式，同一个应用同时有多条连接时事件
   * 只会随机推给其中一条 —— 整机只能由 hub/full 的 g ui 连一条，其他进程不能自己连。
   */
  app.post('/api/peer-settings/feishu/relay', asyncRoute(async (req, res) => {
    const body = req.body || {};
    const action = String(body.action || '');
    const localRuntime = getFeishuRuntime();
    const hasLocal = !!localRuntime && localRuntime.isRunning();

    // 项目窗口不持有长连接：原样转发给 hub（带上取消通道）
    if (!hasLocal && !canServe) {
      const hub = await query.findHubInstance().catch(() => null);
      if (!hub?.port) throw new HttpError(400, '飞书长连接未运行：当前没有运行中的 hub');
      const controller = new AbortController();
      const waitMs = Math.max(Number(body.timeoutMs) || 0, 0);
      const timer = setTimeout(() => controller.abort(), waitMs + 8000);
      timer.unref?.();
      const onGone = () => {
        if (res.writableEnded) return;
        try { controller.abort(); } catch {}
      };
      res.once?.('close', onGone);
      try {
        const hubRes = await fetchFn(`http://127.0.0.1:${hub.port}/api/peer-settings/feishu/relay`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
          signal: controller.signal
        });
        const data = await hubRes.json().catch(() => null);
        if (!hubRes.ok || !data?.success) {
          throw new HttpError(hubRes.status === 404 ? 400 : (hubRes.status || 400), data?.error || `通知 hub 失败：HTTP ${hubRes.status}`);
        }
        if (!res.writableEnded) res.json(data);
      } catch (err) {
        if (err instanceof HttpError) throw err;
        throw new HttpError(400, `通知 hub 失败：${err?.message || err}`);
      } finally {
        clearTimeout(timer);
        res.removeListener?.('close', onGone);
      }
      return;
    }

    if (!hasLocal) {
      throw new HttpError(400, '飞书长连接未运行：请先在「跨机器」设置里填好飞书配置并开启');
    }

    switch (action) {
      case 'status': {
        res.json({ success: true, status: localRuntime.getStatus() });
        return;
      }
      case 'ping': {
        const peer = peerFromRelayBody(body.peer);
        const info = await localRuntime.pingPeer(peer, { timeoutMs: Number(body.timeoutMs) || FEISHU_PROBE_TIMEOUT_MS });
        res.json({ success: true, info });
        return;
      }
      case 'ask': {
        const peer = peerFromRelayBody(body.peer);
        const question = String(body.question || '').trim();
        if (!question) throw new HttpError(400, 'question 不能为空');
        const timeoutMs = Number(body.timeoutMs) || 10 * 60 * 1000;
        const controller = new AbortController();
        const onGone = () => {
          if (res.writableEnded) return;
          try { controller.abort(); } catch {}
        };
        res.once?.('close', onGone);
        try {
          const result = await localRuntime.askPeer(peer, question, { timeoutMs, signal: controller.signal });
          if (!res.writableEnded) {
            res.json({ success: true, answer: result.answer, sessionId: result.sessionId, ms: result.ms });
          }
        } catch (err) {
          if (!res.writableEnded && !res.destroyed) throw new HttpError(400, String(err?.message || err));
        } finally {
          res.removeListener?.('close', onGone);
        }
        return;
      }
      case 'task_submit': {
        const peer = peerFromRelayBody(body.peer);
        const question = String(body.question || '').trim();
        if (!question) throw new HttpError(400, 'question 不能为空');
        const receipt = await localRuntime.submitTask(peer, question);
        res.json({ success: true, taskId: receipt.taskId, status: receipt.status, startedAt: receipt.startedAt });
        return;
      }
      case 'task_status': {
        const task = localRuntime.fetchTask(String(body.taskId || ''));
        if (!task) throw new HttpError(404, '任务不存在或已过期');
        res.json({ success: true, task });
        return;
      }
      default:
        throw new HttpError(400, `未知 action：${action || '(空)'}`);
    }
  }));

  /**
   * POST /api/peer-settings/peers —— 添加（或覆盖）一台对端。
   * 先真连一次：连不上/令牌错当场报错，别让用户以为加好了。
   * 地址支持两种：http://host:5600（局域网/公网直连）与 feishu://<对方机器人 open_id>（飞书长连接）。
   */
  app.post('/api/peer-settings/peers', asyncRoute(async (req, res) => {
    const rawUrl = String(req.body?.url || '').trim();
    const token = String(req.body?.token || '').trim();
    if (!rawUrl) throw new HttpError(400, '请填对端地址');
    if (!token) throw new HttpError(400, '请填对端令牌');

    const feishu = isFeishuUrl(rawUrl);
    const url = (feishu || rawUrl.startsWith('http') ? rawUrl : `http://${rawUrl}`).replace(/\/+$/, '');
    let info;
    try {
      info = await fetchPeerInfo({ url, token }, { timeoutMs: feishu ? FEISHU_PROBE_TIMEOUT_MS : 5000 });
    } catch (err) {
      throw new HttpError(400, `连不上对端：${err?.message || err}`);
    }
    // 昵称由**对方**决定（它在自己的设置里写什么就叫什么），本机只在对方没设时退回地址。
    // 这里允许显式传 name，是给将来"本地备注"留的口子；界面不再问用户填。
    const name = String(req.body?.name || '').trim() || String(info.name || '').trim() || url;
    const state = await upsertPeer({ id: info.id || '', name, url, token });
    res.json({
      success: true,
      peer: { id: info.id || '', name, url, online: true, version: info.version || '', os: info.os || null },
      count: state.peers.length
    });
  }));

  /** DELETE /api/peer-settings/peers/:ref —— 移除（ref 可以是 id 或昵称）。 */
  app.delete('/api/peer-settings/peers/:ref', asyncRoute(async (req, res) => {
    const { removed, peer } = await removePeer(decodeURIComponent(req.params.ref));
    if (!removed) throw new HttpError(404, '没有这台对端');
    res.json({ success: true, peer: { id: peer.id, name: peer.name } });
  }));

  /** POST /api/peer-settings/peers/:ref/test —— 单独重测一台。 */
  app.post('/api/peer-settings/peers/:ref/test', asyncRoute(async (req, res) => {
    const ref = decodeURIComponent(req.params.ref).toLowerCase();
    const state = await readState();
    const peer = (state.peers || []).find((p) => p.id.toLowerCase() === ref || p.name.toLowerCase() === ref || p.url.toLowerCase() === ref);
    if (!peer) throw new HttpError(404, '没有这台对端');
    const result = await probe(peer);
    res.json({ success: true, ...result });
  }));

  /**
   * GET /api/agent-identity —— 这个 g ai 叫什么、长什么样。
   *
   * 单独一条极小的接口，是因为它要用在**每个**对话容器和悬浮 dock 上：让它们都去调
   * /api/peer-settings 会连带做一遍对端探活（每台 2.5s 超时），代价完全没必要。
   * 也不返回令牌 —— 界面只需要名字和头像。
   */
  app.get('/api/agent-identity', asyncRoute(async (req, res) => {
    const state = await ensureSelf();
    res.json({
      success: true,
      name: state.self.name || '',
      avatar: state.self.avatar || ''
    });
  }));

  /** GET /api/peer-settings/defaults —— 面板第一次打开时给默认值（端口号）。 */
  app.get('/api/peer-settings/defaults', (req, res) => {
    res.json({ success: true, port: PEER_DEFAULT_PORT });
  });
}
