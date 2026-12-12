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
// peer 客户端（我去问别人）的回归测试。
//
// 重点是 listPeerStatus —— 它是 g ai 里 ask_peer 工具的"我能问谁"数据源。
// 2026-11-01 的真实故障：它拿 store.listPeers() 的**脱敏**清单（不含令牌）去探活，
// 请求头里 Bearer 是空的 → 对端一律 401 → 每台都显示离线；而设置面板用的是
// 含令牌的完整条目，同一条对端显示在线。用户看到的就是"同一个对端，两个界面两种结论"。
//
// 所以这里起一个**真的** peer 服务（createPeerApp + 随机端口）来测，而不是 mock fetch：
// 只有真走一遍鉴权，才守得住"探活必须带令牌"这条。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

// ⚠️ 这里**不能**静态 import ./server.js：它经 store.js → paths.js，而 paths.js 在
// 模块加载时就把 DATA_DIR 定死了。静态 import 会先于下面的 env 赋值执行，
// 沙箱直接失效（文件末尾那条断言当场就会炸）。所以 server 也走动态 import。
const sandboxHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-peer-client-'));
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
await fs.mkdir(path.join(sandboxHome, '.zen-gitsync'), { recursive: true });

const { createPeerApp } = await import('./server.js');
const { listPeerStatus, askPeer, describeCallFailure, runPeerTaskByRef } = await import('./client.js');
const { writeState } = await import('./store.js');
const { PEERS_FILE } = await import('../paths.js');

assert.ok(
  PEERS_FILE.startsWith(sandboxHome),
  `沙箱未生效：PEERS_FILE=${PEERS_FILE}（不是 ${sandboxHome} 之下），拒绝继续跑`
);

const REMOTE = { id: 'node-remote01', name: '远端服务器', avatar: '', token: 'r'.repeat(64) };

/** 起一个真的 peer 服务（只挂 /api/peer/*），返回地址与关闭函数。 */
async function serveRemote() {
  const app = createPeerApp({
    self: REMOTE,
    getLocalPort: () => 1234,
    getVersion: () => '9.9.9'
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

/** 写一条对端到沙箱 peers.json。 */
async function registerPeer({ url, token, name = '远端服务器', id = REMOTE.id }) {
  await writeState({
    version: 1,
    self: null,
    peers: [{ id, name, url, token }],
    sessions: {}
  }, PEERS_FILE);
}

// ── 核心回归 ────────────────────────────────────────────────────────────────

test('listPeerStatus：令牌正确时判在线（回归：曾因拿脱敏清单探活而永远离线）', async () => {
  const remote = await serveRemote();
  try {
    await registerPeer({ url: remote.url, token: REMOTE.token });

    const [p] = await listPeerStatus({ probe: true });
    assert.equal(p.online, true, '带令牌探活必须成功');
    assert.equal(p.name, REMOTE.name, '昵称以对端自报为准');
    assert.equal(p.id, REMOTE.id);
    assert.equal(p.label, '9.9.9');
    // os / shell 是**对端自报**的（来自它的 /api/peer/info）
    assert.equal(p.os.platform, process.platform);
    assert.equal(p.os.arch, process.arch);
    assert.ok(p.os.label, 'label 不能为空');
    assert.equal(typeof p.shell, 'string');
    assert.equal(p.error, undefined);
  } finally {
    await remote.close();
  }
});

test('listPeerStatus：令牌不对时离线，并把「令牌无效」这个原因带出来', async () => {
  const remote = await serveRemote();
  try {
    await registerPeer({ url: remote.url, token: 'x'.repeat(64) });

    const [p] = await listPeerStatus({ probe: true });
    assert.equal(p.online, false);
    assert.equal(p.os, null, '不知道对方是什么系统就是 null，别造一个假的');
    assert.equal(p.shell, '');
    assert.match(p.error, /令牌无效/, '不能只报"离线"——真实原因是鉴权失败');
  } finally {
    await remote.close();
  }
});

test('listPeerStatus：没登记任何对端时返回空数组', async () => {
  await writeState({ version: 1, self: null, peers: [], sessions: {} }, PEERS_FILE);
  assert.deepEqual(await listPeerStatus({ probe: true }), []);
});

test('listPeerStatus：连不上时离线，原因里带地址（区别对待"没开机"与"鉴权失败"）', async () => {
  // 先起再关，拿到一个肯定没人听的端口
  const remote = await serveRemote();
  const url = remote.url;
  await remote.close();
  await registerPeer({ url, token: REMOTE.token });

  const [p] = await listPeerStatus({ probe: true });
  assert.equal(p.online, false);
  assert.match(p.error, /连不上|超时/);
});

test('listPeerStatus：probe=false 时不发请求（给"我只想要清单"的调用方）', async () => {
  await registerPeer({ url: 'http://127.0.0.1:1', token: REMOTE.token });
  const [p] = await listPeerStatus({ probe: false });
  assert.equal(p.online, false);
  assert.equal(p.hasToken, true);
  assert.equal(p.os, null, '没探活就没有对端自报的系统');
  assert.equal(p.shell, '');
});

// ── 令牌不外泄 ──────────────────────────────────────────────────────────────

test('listPeerStatus 的返回值里不许出现令牌明文', async () => {
  const remote = await serveRemote();
  try {
    await registerPeer({ url: remote.url, token: REMOTE.token });
    for (const row of [await listPeerStatus({ probe: true }), await listPeerStatus({ probe: false })]) {
      assert.ok(!JSON.stringify(row).includes(REMOTE.token), '脱敏是对外输出的规矩，内部读数据不等于可以外泄');
    }
  } finally {
    await remote.close();
  }
});

// 系统标识：提问时必须把自己的系统一起发过去，对端 agent 才知道这一问来自哪种机器。
test('askPeer 发出的 body 带 fromOs / fromName（对端据此判断命令写法）', async () => {
  let body = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, answer: '收到', sessionId: '', ms: 1 }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await askPeer({ id: 'node-x', url, token: REMOTE.token }, { id: 'me', name: '本机' }, '在吗');
    assert.equal(body.question, '在吗');
    assert.equal(body.from, 'me');
    assert.equal(body.fromName, '本机');
    assert.match(body.fromOs, /\(/, 'fromOs 要带上系统标签');
    assert.ok(body.fromOs.includes(process.platform), `fromOs 应含平台：${body.fromOs}`);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

/** 轮询等待条件成立 */
async function waitUntil(check, timeoutMs = 2000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// 回归（2026-11-09 跨机器 ask_peer 一直回 SESSION_BUSY）：
//
// 工具层 150s 放弃等待时，跨机器那一跳必须**真的断开**。以前 callPeer 只认自己的
// 超时：本地不等了，请求却还挂着 → 对端继续跑完那一轮 → 它的会话闸一直
// 占着固定的 `in:<from>` key → 后续提问全部 SESSION_BUSY。
test('askPeer：上游 abort 必须掐断这一跳（不能让它挂在对端）', async () => {
  // 一个永不应答的 peer 服务，只记录连接何时被关上
  let disconnected = false;
  const server = http.createServer((req, res) => {
    res.on('close', () => { disconnected = true; });
    // 故意不回任何东西
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://127.0.0.1:${port}`;
  const controller = new AbortController();
  try {
    const pending = askPeer({ id: REMOTE.id, url, token: REMOTE.token }, { id: 'me' }, '在吗', {
      signal: controller.signal
    });
    setTimeout(() => controller.abort(), 50);
    await assert.rejects(pending, /已取消/, '上游取消要说清是取消，不能误报成超时');
    await waitUntil(() => disconnected, 3000);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

// ── 错误归因（2026-12-12 真实事故）────────────────────────────────────────────
//
// 对端跑一个部署任务超过 5 分钟，调用方收到的报错是「连不上，检查防火墙」，
// 而对端其实已经把活干完了 —— 白排查一轮。根因是 fetch 把所有网络层失败都包成
// 同一个 TypeError，而 client 只按 `instanceof TypeError` 归成"连不上"。
// 现在按 err.cause.code 分开，这里逐个钉住，避免以后又合并回去。

test('describeCallFailure：按 cause.code 给出不同结论', () => {
  const fake = (code) => Object.assign(new TypeError('fetch failed'), { cause: { code } });
  const url = 'http://192.168.3.44:5600/api/peer/ask';

  assert.match(describeCallFailure(fake('ECONNREFUSED'), url, 280000), /端口没开/);
  assert.match(describeCallFailure(fake('ENOTFOUND'), url, 280000), /主机名/);

  // 这两类是"请求已送达"，文案里绝不能再出现"连不上"
  const headers = describeCallFailure(fake('UND_ERR_HEADERS_TIMEOUT'), url, 280000);
  assert.match(headers, /已接收请求/);
  assert.match(headers, /不要据此认定它没做/);
  assert.ok(!headers.includes('连不上'), `不该说"连不上"：${headers}`);

  const reset = describeCallFailure(fake('UND_ERR_SOCKET'), url, 280000);
  assert.match(reset, /中途断开/);
  assert.ok(!reset.includes('连不上'), `不该说"连不上"：${reset}`);
});

test('askPeer：端口没开时准确报"端口没开"（回归：曾被说成防火墙拦了）', async () => {
  // 59999 无监听：连接会立刻被拒（ECONNREFUSED），而不是超时
  const url = 'http://127.0.0.1:59999';
  await assert.rejects(
    askPeer({ id: REMOTE.id, url, token: REMOTE.token }, { id: 'me' }, '在吗', { timeoutMs: 5000 }),
    /端口没开/,
    '端口没开要说端口没开，别让用户去查防火墙'
  );
});

test('askPeer：对端中途断开要报"中途断开"，不能报"连不上"', async () => {
  const server = http.createServer((req) => { req.socket.destroy(); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  try {
    await assert.rejects(
      askPeer({ id: REMOTE.id, url, token: REMOTE.token }, { id: 'me' }, '在吗', { timeoutMs: 5000 }),
      (err) => {
        assert.ok(!/连不上/.test(err.message), `中途断开不该说"连不上"：${err.message}`);
        assert.match(err.message, /中途断开|已接收请求/);
        return true;
      }
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

// 异步任务闭环：客户端提交 → 服务端接单 → 客户端轮询 → 拿到答案。
// 这两半是分别测的，这里让它们真的对接一次 —— 协议两端对不上（路径、字段名、
// taskId 写法）在单侧测试里是看不出来的。
test('异步任务闭环：提交、轮询、取回答案', async () => {
  const sessions = new Map();
  const app = createPeerApp({
    self: REMOTE,
    getLocalPort: () => 1234,
    getVersion: () => '9.9.9',
    ask: async () => {
      await new Promise((r) => setTimeout(r, 150));
      return { answer: '部署完成：955 页', sessionId: 'sess-int', ms: 150 };
    },
    getSession: async (k) => sessions.get(k) || '',
    setSession: async (k, v) => { sessions.set(k, v); },
    getSessionStats: async () => ({ messages: 0 }),
    clearSession: async (k) => { sessions.delete(k); }
  });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${server.address().port}`;
  await registerPeer({ url, token: REMOTE.token });
  try {
    const result = await runPeerTaskByRef('远端服务器', '跑一下部署', {
      timeoutMs: 5000,
      intervalMs: 50
    });
    assert.match(result.taskId, /^task-/);
    assert.equal(result.status, 'done');
    assert.equal(result.answer, '部署完成：955 页');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});
