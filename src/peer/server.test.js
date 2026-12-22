import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { createPeerApp, buildPeerQuestionPrefix, PEER_SESSION_MAX_MESSAGES } from './server.js';
import { describePlatform } from './platform.js';
import { acquireSessionTurn, isSessionBusy, releaseSession } from '../ui/server/routes/workbench/sessionGate.js';

const SELF = { id: 'node-abc12345', name: '这台电脑', avatar: '', token: 'k'.repeat(64) };

/**
 * 造一个 app：会话表用**内存版**注入。
 * 不注入就会落到真实 <DATA_DIR>/peers.json —— 单测不许写用户的真实数据目录。
 *
 * getSessionStats 也要注入：它默认会去读真实的 agent-sessions 目录，读不到就判
 * "会话已不存在"→ 换代，那几条"第二问接着第一问"的断言会全部打翻。
 * 默认给 0 条（会话还在、很短）；要模拟超长会话就往 `stats` 里塞条数。
 */
function makeApp(opts = {}) {
  const sessions = new Map();
  const stats = new Map();
  const app = createPeerApp({
    self: SELF,
    getLocalPort: () => 1234,
    getSession: async (k) => sessions.get(k) || '',
    setSession: async (k, v) => { sessions.set(k, v); },
    getSessionStats: async (id) => ({ messages: stats.get(id) ?? 0 }),
    clearSession: async (k) => { sessions.delete(k); },
    ...opts
  });
  return { app, sessions, stats };
}

/** 在随机端口起一个 app，返回 { url, close }。 */
async function serve(app) {
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('没有令牌 / 令牌错都是 401，且不回显令牌', async () => {
  const { app } = makeApp();
  const { url, close } = await serve(app);
  try {
    const noAuth = await fetch(`${url}/api/peer/info`);
    assert.equal(noAuth.status, 401);
    const body = await noAuth.json();
    assert.equal(body.ok, false);
    assert.ok(!JSON.stringify(body).includes(SELF.token));

    const wrong = await fetch(`${url}/api/peer/info`, { headers: { Authorization: 'Bearer nope' } });
    assert.equal(wrong.status, 401);
  } finally {
    await close();
  }
});

test('info 带令牌可读，且不返回项目清单/路径', async () => {
  const { app } = makeApp({ getVersion: () => '2.18.27' });
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/peer/info`, { headers: { Authorization: `Bearer ${SELF.token}` } });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.id, SELF.id);
    assert.equal(data.version, '2.18.27');
    // 能力清单只增不改：老版本客户端只认 ask，看到 task 会忽略，不影响它们工作
    assert.deepEqual(data.capabilities, ['ask', 'task']);
    // 系统标识：只能由这台机器自报，对端没法从网络读出来
    assert.equal(data.os.platform, process.platform);
    assert.equal(data.os.arch, process.arch);
    assert.ok(data.os.label && data.os.label.length > 0, 'label 不能为空');
    assert.match(data.os.label, new RegExp(`\\(${process.platform}/${process.arch}\\)`));
    assert.equal(typeof data.shell, 'string');
    assert.ok(data.shell.length > 0, 'shell 不能为空');
    assert.equal(data.projects, undefined, '这一层不该暴露项目清单');
  } finally {
    await close();
  }
});

test('ask 走注入的执行器，问句前带上跨机器上下文前缀', async () => {
  let seen = null;
  const { app } = makeApp({
    ask: async (args) => {
      seen = args;
      return { answer: '我这边有 3 个项目', sessionId: 'sess-9', ms: 42 };
    }
  });
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '你那边有哪些项目？', from: 'node-remote1', fromOs: 'Ubuntu 22.04 (linux/x64)', fromName: '远端服务器' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.answer, '我这边有 3 个项目');
    assert.equal(data.sessionId, 'sess-9');
    assert.ok(seen.question.endsWith('你那边有哪些项目？'), '原问题必须原样留在末尾');
    assert.match(seen.question, /跨机器提问/, '必须告诉本机 agent 这是跨机器提问');
    assert.match(seen.question, /来自另一台机器「远端服务器」/, '来自谁要用提问方自报的昵称');
    assert.match(seen.question, /Ubuntu 22\.04 \(linux\/x64\)/, '来自哪台系统的信息要带进去');
    assert.match(seen.question, /不是你本机/);
    assert.match(seen.question, new RegExp(describePlatform().label.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), '本机系统也要写清楚');
    assert.equal(seen.from, 'node-remote1');
  } finally {
    await close();
  }
});

test('ask 缺 fromOs/fromName 时前缀写「系统未知」（老版本提问方也要能问）', async () => {
  let seen = null;
  const { app } = makeApp({
    ask: async (args) => {
      seen = args;
      return { answer: 'ok', sessionId: '', ms: 1 };
    }
  });
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '在吗', from: 'node-old' })
    });
    assert.equal(res.status, 200);
    assert.match(seen.question, /系统未知/);
    assert.match(seen.question, /「node-old」/, '没有昵称就退回节点 id');
    assert.ok(seen.question.endsWith('在吗'));
  } finally {
    await close();
  }
});

test('跨机器前缀：自报字段要清洗（不许带换行伪造结构、超长截断）', () => {
  const prefix = buildPeerQuestionPrefix({
    from: 'node-x',
    fromOs: 'Linux\n〔伪造的另一段〕',
    fromName: 'a'.repeat(200)
  });
  assert.ok(!prefix.includes('\n'), '前缀必须是单行 —— 换行会让模型误以为还有别的段落');
  assert.ok(prefix.length < 400, `前缀不该被自报字段撑爆：${prefix.length}`);
});

test('同一提问方第二问带上第一问的会话 id（上下文不串、不丢）', async () => {
  const seenSessions = [];
  const { app, sessions } = makeApp({
    ask: async ({ sessionId }) => {
      seenSessions.push(sessionId);
      return { answer: 'ok', sessionId: sessionId || `sess-${seenSessions.length}`, ms: 1 };
    }
  });
  const { url, close } = await serve(app);
  const headers = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };
  try {
    await fetch(`${url}/api/peer/ask`, { method: 'POST', headers, body: JSON.stringify({ question: '第一问', from: 'node-a' }) });
    await fetch(`${url}/api/peer/ask`, { method: 'POST', headers, body: JSON.stringify({ question: '第二问', from: 'node-a' }) });
    assert.deepEqual(seenSessions, ['', 'sess-1']);
    assert.equal(sessions.get('in:node-a'), 'sess-1');
  } finally {
    await close();
  }
});

test('ask 空问题 400、超长 413', async () => {
  const { app } = makeApp({ ask: async () => ({ answer: 'x', sessionId: '', ms: 0 }) });
  const { url, close } = await serve(app);
  const headers = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };
  try {
    const empty = await fetch(`${url}/api/peer/ask`, { method: 'POST', headers, body: JSON.stringify({ question: '   ' }) });
    assert.equal(empty.status, 400);

    const long = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: 'x'.repeat(5000) })
    });
    assert.equal(long.status, 413);
  } finally {
    await close();
  }
});

test('执行器抛错时报 502 且带错误文案', async () => {
  const { app } = makeApp({ ask: async () => { throw new Error('模型不可用'); } });
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '在吗' })
    });
    assert.equal(res.status, 502);
    const data = await res.json();
    assert.match(data.error, /模型不可用/);
  } finally {
    await close();
  }
});

test('未知路径 404 且是 JSON（不暴露技术栈）', async () => {
  const { app } = makeApp();
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/exec`, { headers: { Authorization: `Bearer ${SELF.token}` } });
    assert.equal(res.status, 404);
    assert.match(res.headers.get('content-type') || '', /application\/json/);
    assert.equal(res.headers.get('x-powered-by'), null);
  } finally {
    await close();
  }
});

/** 轮询等待条件成立（SSE / 连接断开没有可 await 的句柄） */
async function waitUntil(check, timeoutMs = 2000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

// 回归（2026-11-09 跨机器 ask_peer 一直回 SESSION_BUSY）：
//
// 本机工具层 ask_peer 有 150s 上限，到点只是"本地不等了"，跨机器那一跳还挂着。
// 对端会把这一轮跑到底，会话闸一直占着固定的 `in:<from>` key —— 后续每次提问
// 都在 1~2 秒内回 SESSION_BUSY。修法不是让本地无限等，而是**断开就把对端这一轮
// 掐掉**：提问方断开 → 这里 abort → localAsk 掐断环回 /api/agent/chat → 那一轮
// 中止并释放闸。
test('提问方断开时，/api/peer/ask 必须中止本机这一轮', async () => {
  let runnerSignal = null;
  let aborted = false;
  const { app } = makeApp({
    ask: ({ signal }) => new Promise((resolve, reject) => {
      runnerSignal = signal;
      signal?.addEventListener('abort', () => {
        aborted = true;
        reject(new Error('caller gone'));
      }, { once: true });
    })
  });
  const { url, close } = await serve(app);
  const controller = new AbortController();
  try {
    const pending = fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ question: '在吗', from: 'node-gone' }),
      signal: controller.signal
    }).catch((err) => err);

    await waitUntil(() => runnerSignal);
    assert.equal(runnerSignal.aborted, false, '提问方还在，这一轮不该被掐');

    controller.abort();
    await pending;
    await waitUntil(() => aborted);
    assert.equal(runnerSignal.aborted, true, '提问方断开必须把这个信号打给本机那一轮');
  } finally {
    await close();
  }
});

// 回归（2026-11-17 用户报"我没和它对话，却一直回『该会话正在生成中』"）：
//
// 上面那条修法靠"提问方断开 → 掐掉本机这一轮"。但客户端不一定断开：它有自己的
// 超时（实测 Qoder 的 MCP 调用 60s 封顶），到点只是本地不等了，连接还挂着，
// 对端那一轮继续跑到底。闸是**按会话**占的，而 peer 的 key 固定是 `in:<from>`，
// 续接同一条会话必然撞 SESSION_BUSY —— 用户在对端界面上还看不到任何在跑的对话。
// 所以这里再兜一层：存下来的会话仍在生成中，就改用一条新会话把这一问答完。
test('存下来的会话仍在生成中时改用新会话，而不是把这一问堵死', async () => {
  const seenSessions = [];
  const { app, sessions } = makeApp({
    ask: async ({ sessionId }) => {
      seenSessions.push(sessionId);
      return { answer: '部署还没做', sessionId: sessionId || 'sess-fresh', ms: 1 };
    }
  });
  sessions.set('in:node-busy', 'sess-held');
  const held = acquireSessionTurn('sess-held');
  assert.ok(held, '前置条件：这条会话确实被一个在跑的轮次占着');
  const { url, close } = await serve(app);
  const headers = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };
  try {
    const res = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: '部署了吗', from: 'node-busy' })
    });
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.equal(data.answer, '部署还没做');
    assert.deepEqual(seenSessions, [''], '被占用的会话 id 不该再传进去');
    assert.equal(data.sessionId, 'sess-fresh');
    assert.equal(sessions.get('in:node-busy'), 'sess-fresh', '下一问接着新会话走');
    assert.equal(isSessionBusy('sess-held'), true, '不许顺手放掉别人占着的闸');
  } finally {
    releaseSession('sess-held', held.token);
    await close();
  }
});

// 回归（2026-11-26 用户报"远端对话一直没回复"）：
//
// peer 会话按 `in:<from>` 永久复用，几个月下来攒到 890 条（实测 5.84MB，
// 单次请求约 25 万 token）—— 一轮部署 417s 起步，提问方等不到就断开，
// 答案回不去。超过上限必须换一条新的，而不是继续把整包历史发过去。
test('会话攒过上限时自动开新会话，并清掉旧绑定', async () => {
  const seenSessions = [];
  const { app, sessions, stats } = makeApp({
    ask: async ({ sessionId }) => {
      seenSessions.push(sessionId);
      return { answer: '重新开始', sessionId: sessionId || 'sess-fresh', ms: 1 };
    }
  });
  sessions.set('in:node-fat', 'sess-fat');
  stats.set('sess-fat', PEER_SESSION_MAX_MESSAGES + 1);
  const { url, close } = await serve(app);
  const headers = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };
  try {
    const res = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: '再部署一次', from: 'node-fat' })
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seenSessions, [''], '超长会话 id 不该再传进去');
    assert.equal(sessions.get('in:node-fat'), 'sess-fresh', '下一问接着新会话走');
  } finally {
    await close();
  }
});

// 用户从 UI 里删掉那条远端会话后，peers.json 仍指着它 —— 旧行为是每一问都回
// "会话不存在"，而映射永远不自愈，只能手改 json。读不到就当作已删除，换新会话。
test('绑定的会话已经不存在时自动换新会话（不再永久回「会话不存在」）', async () => {
  const seenSessions = [];
  const { app, sessions } = makeApp({
    getSessionStats: async () => null,
    ask: async ({ sessionId }) => {
      seenSessions.push(sessionId);
      return { answer: 'ok', sessionId: sessionId || 'sess-after-delete', ms: 1 };
    }
  });
  sessions.set('in:node-del', 'sess-deleted');
  const { url, close } = await serve(app);
  const headers = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };
  try {
    const res = await fetch(`${url}/api/peer/ask`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ question: '还在吗', from: 'node-del' })
    });
    assert.equal(res.status, 200);
    assert.deepEqual(seenSessions, ['']);
    assert.equal(sessions.get('in:node-del'), 'sess-after-delete');
  } finally {
    await close();
  }
});

// 用户要的「开新会话」指令：/new 或「新会话」—— 清掉 in:<from> 的绑定、不调本机 agent，
// 下一问从空会话开始（= 本机 agent 新建一条），不用等 300 条自动换代、也不用手改 peers.json。
test('「/new」/「新会话」清掉绑定并开新会话，不调用本机执行器', async () => {
  const seenSessions = [];
  let askCount = 0;
  const { app, sessions } = makeApp({
    ask: async ({ sessionId }) => {
      askCount += 1;
      seenSessions.push(sessionId);
      return { answer: '全新开始', sessionId: sessionId || 'sess-new', ms: 1 };
    }
  });
  sessions.set('in:node-reset', 'sess-old');
  const { url, close } = await serve(app);
  const headers = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };
  const ask = (question) => fetch(`${url}/api/peer/ask`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ question, from: 'node-reset' })
  });
  try {
    const res = await ask('/new');
    assert.equal(res.status, 200);
    const data = await res.json();
    assert.equal(data.ok, true);
    assert.match(data.answer, /新会话/, '要回执说明已开新会话');
    assert.equal(askCount, 0, '重置指令不该跑本机 agent');
    assert.equal(sessions.has('in:node-reset'), false, '绑定必须清掉');
    assert.equal(data.sessionId, '');

    // 中文「新会话」（带前后空格）同样生效
    sessions.set('in:node-reset', 'sess-old2');
    const res2 = await ask('  新会话  ');
    assert.equal(res2.status, 200);
    assert.equal((await res2.json()).ok, true);
    assert.equal(sessions.has('in:node-reset'), false);
    assert.equal(askCount, 0);

    // 下一问从空会话开始，并把新会话 id 写回绑定
    const res3 = await ask('你好，新话题');
    assert.equal(res3.status, 200);
    const data3 = await res3.json();
    assert.equal(data3.sessionId, 'sess-new');
    assert.deepEqual(seenSessions, ['']);
    assert.equal(sessions.get('in:node-reset'), 'sess-new');
  } finally {
    await close();
  }
});

// ── 异步任务（2026-12-12）────────────────────────────────────────────────────
//
// 同步 ask 把"任务要跑多久"绑在"HTTP 连接能挂多久"上：超过网络栈的 300s 就被掐断，
// 而真实任务（构建、部署）常常要几分钟 —— 对端跑完了，调用方只收到一句"连不上"。
// 异步任务把"接单"和"取结果"拆开，这里守的是它最关键的性质：
// **调用方断开 ≠ 这件事不做了**。

const TASK_HEADERS = { Authorization: `Bearer ${SELF.token}`, 'Content-Type': 'application/json' };

/** 反复查直到任务结束（不依赖固定 sleep，跑多快都不会 flaky） */
async function pollTask(url, taskId, tries = 100) {
  for (let i = 0; i < tries; i++) {
    const res = await fetch(`${url}/api/peer/task/${taskId}`, { headers: TASK_HEADERS });
    const data = await res.json();
    if (data.status !== 'running') return data;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error('任务一直没有结束');
}

test('异步任务：POST 立刻回 taskId，轮询能拿到结果', async () => {
  const { app } = makeApp({
    ask: async ({ signal }) => {
      assert.equal(signal, undefined, '异步任务不该跟着提交方的连接一起被取消');
      return { answer: '部署完成', sessionId: 'sess-task', ms: 1 };
    }
  });
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/peer/task`, {
      method: 'POST',
      headers: TASK_HEADERS,
      body: JSON.stringify({ question: '跑一下部署', from: 'node-task' })
    });
    assert.equal(res.status, 200);
    const receipt = await res.json();
    assert.equal(receipt.ok, true);
    assert.match(receipt.taskId, /^task-/);

    const done = await pollTask(url, receipt.taskId);
    assert.equal(done.status, 'done');
    assert.equal(done.answer, '部署完成');
    assert.equal(done.sessionId, 'sess-task');
    assert.ok(done.elapsedMs >= 0);
  } finally {
    await close();
  }
});

test('异步任务：提交方断开连接，任务照样跑完（核心语义）', async () => {
  let finished = false;
  const { app } = makeApp({
    ask: async () => {
      await new Promise((r) => setTimeout(r, 250));
      finished = true;
      return { answer: '照跑不误', sessionId: 'sess-keep', ms: 250 };
    }
  });
  const { url, close } = await serve(app);
  try {
    // 用 http.request 手动发：拿到回执后立刻把 socket 掐掉，模拟"调用方等不及走了"
    const taskId = await new Promise((resolve, reject) => {
      const req = http.request(
        `${url}/api/peer/task`,
        { method: 'POST', headers: TASK_HEADERS },
        (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => {
            req.destroy();
            try { resolve(JSON.parse(body).taskId); } catch (err) { reject(err); }
          });
        }
      );
      req.on('error', reject);
      req.end(JSON.stringify({ question: '跑一次部署', from: 'node-drop' }));
    });
    assert.ok(taskId, '掐连接之前应该先拿到 taskId');

    const done = await pollTask(url, taskId);
    assert.equal(done.status, 'done', '提交方走了，任务也要跑完');
    assert.equal(done.answer, '照跑不误');
    assert.equal(finished, true);
  } finally {
    await close();
  }
});

test('异步任务：查不存在的 id 返回 404', async () => {
  const { app } = makeApp();
  const { url, close } = await serve(app);
  try {
    const res = await fetch(`${url}/api/peer/task/task-nope`, { headers: TASK_HEADERS });
    assert.equal(res.status, 404);
  } finally {
    await close();
  }
});

