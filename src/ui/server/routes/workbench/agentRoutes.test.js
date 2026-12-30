import { test, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, readdirSync, readFileSync, unlinkSync } from 'node:fs';
import { PassThrough } from 'node:stream';
import os from 'node:os';
import path from 'node:path';

// agentSessionStore 的落盘目录在模块加载时由 os.homedir() 求值，必须在 import 之前
// 把 HOME 指到沙箱，否则这个文件会往真实 ~/.zen-gitsync/agent-sessions 里写会话。
const SANDBOX = mkdtempSync(path.join(os.tmpdir(), 'zen-agent-routes-'));
process.env.USERPROFILE = SANDBOX;
process.env.HOME = SANDBOX;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const { registerAgentRoutes, waitForAgentAnswer } = await import('./agentRoutes.js');
// 模型健康表是进程内共享状态：上一条用例失败过的模型会进冷却，影响下一条的备用链顺序。
// 每个用例从干净的表开始，避免用例之间互相污染。
import { resetModelHealth } from '../../../../utils/modelHealth.js';
beforeEach(() => resetModelHealth());

// 工作区状态快照的替身。真实实现会 spawn `gh` / `gitee` / PowerShell 并联网,
// 单测里一律用空壳 —— 否则跑一次对话就在测试机上拉起一串子进程、还连一次网。
// getBlock 回空串 = "这一轮不注入快照",与冷启动时的真实行为一致(见 aiContext/index.js
// 的 getSnapshot:冷启动先回 null,后台再生成)。
const STUB_SNAPSHOTTER = {
  getBlock: async () => '',
  warm: async () => null,
  refreshAll: async () => null,
  refreshSections: async () => ({ dir: '', persistedAt: null, sections: [] }),
  getState: () => ({ dir: '', persistedAt: null, sections: [] }),
  invalidate() {}
};

const event = data => `data: ${JSON.stringify(data)}\n\n`;

// 轮询等待条件成立（SSE 是边跑边写出来的，没有可 await 的句柄）
async function waitUntil(check, timeoutMs = 2000) {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('等待超时');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

// 面板切换 → 定向刷新快照的端点。守两件事：
//   ① sections 原样透传给生成器（前端按"我在看哪一块"决定刷哪几块）
//   ② 不带 body / 不带 sections 时等于"全部"，不是"什么都不刷"
test('ai-context 刷新端点:按板块定向刷新，并把各板块状态回给前端', async () => {
  const calls = [];
  let refreshHandler;
  let stateHandler;
  const FAKE_STATE = { dir: 'D:/snap', persistedAt: '2026-09-28 10:00:00', sections: [{ id: 'git', fresh: true }] };
  const app = {
    get(route, handler) { if (route === '/api/ai-context/state') stateHandler = handler; },
    delete() {},
    put() {},
    post(route, handler) { if (route === '/api/ai-context/refresh') refreshHandler = handler; }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => path.resolve('active-project'),
    configManager: null,
    snapshotter: {
      ...STUB_SNAPSHOTTER,
      refreshSections: async (ids, opts) => { calls.push({ ids, opts }); return FAKE_STATE; },
      getState: () => FAKE_STATE
    }
  });

  let payload;
  const res = { json(v) { payload = v; } };

  await refreshHandler({ body: { sections: ['github'], force: true } }, res);
  assert.deepEqual(calls[0].ids, ['github']);
  assert.equal(calls[0].opts.force, true);
  assert.equal(payload.success, true);
  assert.equal(payload.dir, 'D:/snap');

  // 不带 body：sections 为 undefined = 全部，force 默认 false（尊重各板块 TTL）
  await refreshHandler({}, res);
  assert.equal(calls[1].ids, undefined);
  assert.equal(calls[1].opts.force, false);

  // 只读状态的口：不触发任何取数
  await stateHandler({}, res);
  assert.equal(payload.dir, 'D:/snap');
  assert.equal(calls.length, 2, 'GET /state 不该触发刷新');
});

test('agent respond resolves a pending ask_user question and validates answers', async () => {
  let respondHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/respond') respondHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => path.resolve('active-project'),
    configManager: null,
    snapshotter: STUB_SNAPSHOTTER
  });

  const sent = [];
  const pending = waitForAgentAnswer({
    sessionId: 'session-test',
    interactionId: 'call-test',
    question: 'Pick one',
    options: ['A', 'B'],
    allowFreeText: false,
    send: event => sent.push(event),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(sent, [{ type: 'ask_user', interactionId: 'call-test', question: 'Pick one', options: ['A', 'B'], allowFreeText: false, multiple: false }]);

  let statusCode = 200;
  let responseBody;
  const response = {
    status(code) { statusCode = code; return this; },
    json(body) { responseBody = body; return body; },
  };
  await respondHandler({ body: { sessionId: 'session-test', interactionId: 'call-test', answer: 'C' } }, response);
  assert.equal(statusCode, 400);
  assert.equal(responseBody.success, false);

  statusCode = 200;
  await respondHandler({ body: { sessionId: 'session-test', interactionId: 'call-test', answer: 'B' } }, response);
  assert.equal(statusCode, 200);
  assert.deepEqual(responseBody, { success: true });
  assert.equal(await pending, 'B');

  await respondHandler({ body: { sessionId: 'session-test', interactionId: 'call-test', answer: 'B' } }, response);
  assert.equal(statusCode, 404);
  assert.equal(responseBody.success, false);
});

test('agent respond: 多选提交逐项校验,回给模型的是 JSON 数组字符串', async () => {
  let respondHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/respond') respondHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => path.resolve('active-project'),
    configManager: null,
    snapshotter: STUB_SNAPSHOTTER
  });

  const sent = [];
  const pending = waitForAgentAnswer({
    sessionId: 'session-multi',
    interactionId: 'call-multi',
    question: 'Pick some',
    options: ['A', 'B', 'C'],
    allowFreeText: false,
    multiple: true,
    send: event => sent.push(event),
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(sent[0].multiple, true);

  let statusCode = 200;
  let responseBody;
  const response = {
    status(code) { statusCode = code; return this; },
    json(body) { responseBody = body; return body; },
  };

  // 只要有一项不在选项里就整体拒绝
  await respondHandler({ body: { sessionId: 'session-multi', interactionId: 'call-multi', answer: ['A', 'X'] } }, response);
  assert.equal(statusCode, 400);
  assert.equal(responseBody.success, false);

  await respondHandler({ body: { sessionId: 'session-multi', interactionId: 'call-multi', answer: ['A', 'C'] } }, response);
  assert.deepEqual(responseBody, { success: true });
  assert.equal(await pending, '["A","C"]');
});

test('agent chat rejects a cwd that differs from the active server project', async () => {
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  const activeCwd = path.resolve('active-project');
  const otherCwd = path.resolve('other-project');
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: null,
    snapshotter: STUB_SNAPSHOTTER
  });

  let output = '';
  const req = {
    body: { userMessage: 'hello', cwd: otherCwd },
    headers: {},
    socket: { once() {} }
  };
  const res = {
    set() {},
    flushHeaders() {},
    write(chunk) { output += chunk; },
    end() {}
  };

  await chatHandler(req, res);
  assert.match(output, /PROJECT_MISMATCH/);
  assert.match(output, /项目不一致/);
});

// hub（跨机器常驻节点）没有「当前项目」：会话列表展示全量，点开别的项目的会话也要能续聊。
// 工具链的工作目录仍取会话自己的 cwd，续聊不能把会话的项目归属改写到 hub 目录。
test('hub 角色允许续聊其他项目的会话；项目窗口仍按 PROJECT_MISMATCH 拒绝', async () => {
  const activeCwd = path.resolve('active-project');
  const otherCwd = path.resolve('other-project');
  const sessionId = 'ag-hubtest-abc123';
  const dir = path.join(SANDBOX, '.zen-gitsync', 'agent-sessions');
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, `${sessionId}.json`), JSON.stringify({
    version: 1, sessionId, title: '别的项目的会话', source: 'web', cwd: otherCwd,
    fileSpace: '', model: '', engine: 'gai',
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    messages: []
  }));

  const mount = (role) => {
    let chatHandler;
    const app = {
      get() {}, delete() {}, put() {},
      post(route, handler) { if (route === '/api/agent/chat') chatHandler = handler; }
    };
    registerAgentRoutes({
      app,
      role,
      getCurrentProjectPath: () => activeCwd,
      configManager: {
        readRawConfigFile: async () => ({
          models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }]
        })
      },
      snapshotter: STUB_SNAPSHOTTER
    });
    return chatHandler;
  };

  const run = async (handler) => {
    let output = '';
    const req = { body: { userMessage: '继续聊', sessionId, cwd: activeCwd }, headers: {}, socket: { once() {} } };
    const res = { set() {}, flushHeaders() {}, write(c) { output += c; }, end() {} };
    const originalFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(new ReadableStream({
      start(stream) {
        const bytes = new TextEncoder();
        stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: '接着跑' } }] })));
        stream.enqueue(bytes.encode('data: [DONE]\n\n'));
        stream.close();
      }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    try {
      await handler(req, res);
    } finally {
      globalThis.fetch = originalFetch;
    }
    return output;
  };

  // project 角色（既有行为）：属于别的项目的会话照样被拦
  const denied = await run(mount('project'));
  assert.match(denied, /PROJECT_MISMATCH/);

  // hub：放行，并沿用会话自己的 cwd
  try {
    const allowed = await run(mount('hub'));
    assert.doesNotMatch(allowed, /PROJECT_MISMATCH/);
    assert.match(allowed, /接着跑/);
    const saved = JSON.parse(readFileSync(path.join(dir, `${sessionId}.json`), 'utf-8'));
    assert.equal(saved.cwd, otherCwd, '续聊不得改写会话的项目归属');
  } finally {
    // 同文件的「停止后会话仍要落盘」按文件总数断言 1 条，这条造的会话要收走
    try { unlinkSync(path.join(dir, `${sessionId}.json`)); } catch {}
  }
});

// 回归：用户点"停止"（客户端断开连接 → 服务端 abort）后，这条会话仍要落盘。
// 之前中止分支直接 res.end()，磁盘上没有会话文件，前端停止后立刻刷新列表
// 就把左栏这一条整个吞掉了 —— 用户看到的是"一停止任务就没了"。
test('停止(客户端断开)后会话仍要落盘，并带上自动标题与已流出的正文', async () => {
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  // 模型流：吐一段正文后挂住（模拟"停在生成中"）。真 fetch 在 signal abort 时会打断
  // body 读取，桩里照做才能真的走到中止分支
  const hanging = init => new Response(new ReadableStream({
    start(stream) {
      const bytes = new TextEncoder();
      stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: '已经写了一半' } }] })));
      init?.signal?.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError')));
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => hanging(init);

  let onSocketClose;
  let output = '';
  let ended = false;
  const req = {
    body: { userMessage: '请列出当前项目的目录结构', cwd: activeCwd },
    headers: {},
    socket: { once(_evt, cb) { onSocketClose = cb; } }
  };
  const res = {
    set() {},
    flushHeaders() {},
    write(chunk) { output += chunk; },
    end() { ended = true; }
  };

  try {
    const route = chatHandler(req, res);
    await waitUntil(() => output.includes('"type":"content"'));
    onSocketClose();
    await route;
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.equal(ended, true, '中止后也要正常收尾');
  const dir = path.join(SANDBOX, '.zen-gitsync', 'agent-sessions');
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.equal(files.length, 1, '被停止的会话必须落盘，否则左栏这一条会消失');
  const saved = JSON.parse(readFileSync(path.join(dir, files[0]), 'utf-8'));
  assert.equal(saved.title, '请列出当前项目的目录结构');
  const last = saved.messages[saved.messages.length - 1];
  assert.equal(last.role, 'assistant');
  assert.equal(last.content, '已经写了一半');
  // 被停止的轮次同样要留下用时 —— 用户点"停止"的那一刻，正是他最想知道
  // "这一轮到底跑了多久"的时候（正常轮次的对照见下一个用例）
  assert.deepEqual(saved.turnTimings.map(t => t.turnIndex), [0]);
  assert.ok(saved.turnTimings[0].durationMs >= 0);
  assert.match(saved.turnTimings[0].finishedAt, /^\d{4}-\d{2}-\d{2}T/);
  assert.match(output, /"type":"turn_done"/, '收尾要补一条 turn_done，前端靠它给这一轮定格用时');
});

// 回归（2026-11-09 跨机器 ask_peer 一直回 SESSION_BUSY）：
//
// 一轮卡在**不响应 abort** 的 await 上时（peer 提问那一跳、子进程、读配置…），
// 客户端断开以前只调 abortController.abort()，finally 就永远不会执行 —— 会话闸
// 被永久占住。peer 对端固定复用 `in:<from>` 这个会话，于是那台机器的后续每次
// 提问都在 1~2 秒内回 SESSION_BUSY，而在对端界面上看不到任何正在跑的对话。
//
// 断言分两段：断开后闸必须在宽限期内自愈放掉；紧接着同一会话的下一次请求
// 必须真的能跑（不能出现 SESSION_BUSY）。
test('客户端断开后闸必须自愈：卡死的轮次不能让同一会话永久 SESSION_BUSY', async () => {
  const { isSessionBusy } = await import('./sessionGate.js');
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  // 第一轮：fetch 挂住不返回，而且**故意不接 signal** —— 模拟"卡在不响应中止的
  // await 上"。这正是 finally 跑不到的形态（用例结束前再把它放掉，别留悬空 Promise）。
  // 之后几轮：正常吐一句话收尾（第二轮必须真的能跑起来）。
  let call = 0;
  let releaseStuck = null;
  const reply = text => new Response(new ReadableStream({
    start(stream) {
      const bytes = new TextEncoder();
      stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: text } }] })));
      stream.enqueue(bytes.encode('data: [DONE]\n\n'));
      stream.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    call += 1;
    if (call === 1) {
      return new Promise((resolve) => { releaseStuck = () => resolve(reply('迟到的回答')); });
    }
    return reply('第二轮的回答');
  };

  const framesOf = text => text.split('\n')
    .filter(l => l.trim().startsWith('data:'))
    .map(l => { try { return JSON.parse(l.trim().slice(5)) } catch { return null } })
    .filter(Boolean);

  const send = async (body) => {
    let output = '';
    let onClose;
    const req = {
      body: { cwd: activeCwd, ...body },
      headers: {},
      socket: { once(_evt, cb) { onClose = cb; } }
    };
    const res = {
      set() {},
      flushHeaders() {},
      write(c) { output += c; },
      end() {}
    };
    const route = chatHandler(req, res);
    return { route, get output() { return output; }, close: () => onClose?.() };
  };

  try {
    const first = await send({ userMessage: '跨机器问一句' });
    await waitUntil(() => first.output.includes('"type":"meta"'));
    const sessionId = framesOf(first.output).find(e => e.type === 'meta')?.sessionId;
    assert.ok(sessionId, '第一轮应推过 meta（这说明闸已经占上了）');
    assert.equal(isSessionBusy(sessionId), true);

    // 客户端断开（工具层 150s 放弃等待 / 对端连接被掐断，都是这一条）
    first.close();
    await waitUntil(() => !isSessionBusy(sessionId), 6000);
    assert.equal(isSessionBusy(sessionId), false, '断开后闸必须在宽限期内强制放掉，否则会话永久堵死');

    // 紧接着同一会话再来一次：必须真的能跑，不能回 SESSION_BUSY
    const second = await send({ userMessage: '再问一句', sessionId });
    await second.route;
    assert.ok(!second.output.includes('SESSION_BUSY'), `第二轮不该撞闸：${second.output.slice(0, 300)}`);
    assert.match(second.output, /"type":"done"/, '第二轮应当真的跑完一轮');
  } finally {
    releaseStuck?.();  // 让那个卡死的第一轮真正退出，别把悬空 Promise 留给测试进程
    globalThis.fetch = originalFetch;
  }
});

// 回归（2026-11-26 用户报："派发的任务完成之后，通知的消息再发消息就没法发了"）：
//
// 任务终态触发的唤醒轮（dispatchWatch）会占着会话闸跑完整一轮（汇报 + 继续答应过
// 的后续动作，上限 15 分钟），期间用户发的每条消息都撞 SESSION_BUSY。现在对话路由
// 撞上唤醒轮（stage = wake-report）时应当**抢占**：掐断无人观看的汇报轮、等闸放
// 回来跑用户这轮 —— 只有占闸的不是唤醒轮时才维持原样回 SESSION_BUSY。
test('用户消息抢占唤醒轮：撞上后台汇报轮不回 SESSION_BUSY，掐断后接着跑', async () => {
  const { WAKE_TURN_STAGE } = await import('./dispatchWatch.js');
  const { acquireSessionTurn, releaseSession, isSessionBusy } = await import('./sessionGate.js');
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  const reply = text => new Response(new ReadableStream({
    start(stream) {
      const bytes = new TextEncoder();
      stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: text } }] })));
      stream.enqueue(bytes.encode('data: [DONE]\n\n'));
      stream.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => reply('本轮的回答');

  const framesOf = text => text.split('\n')
    .filter(l => l.trim().startsWith('data:'))
    .map(l => { try { return JSON.parse(l.trim().slice(5)) } catch { return null } })
    .filter(Boolean);

  const send = async (body) => {
    let output = '';
    let onClose;
    const req = {
      body: { cwd: activeCwd, ...body },
      headers: {},
      socket: { once(_evt, cb) { onClose = cb; } }
    };
    const res = {
      set() {},
      flushHeaders() {},
      write(c) { output += c; },
      end() {}
    };
    const route = chatHandler(req, res);
    return { route, get output() { return output; }, close: () => onClose?.() };
  };

  try {
    // 先正常跑一轮拿到会话 id
    const first = await send({ userMessage: '帮我派个活' });
    await first.route;
    const sessionId = framesOf(first.output).find(e => e.type === 'meta')?.sessionId;
    assert.ok(sessionId, '第一轮应推过 meta');

    // 模拟唤醒轮占闸：stage = wake-report，abort 时像真唤醒轮一样自己退出放闸
    let wakeAborted = false;
    const wakeTurn = acquireSessionTurn(sessionId, {
      stage: WAKE_TURN_STAGE,
      abort: () => {
        wakeAborted = true;
        releaseSession(sessionId, wakeTurn.token);
      }
    });
    assert.ok(wakeTurn);
    assert.equal(isSessionBusy(sessionId), true);

    // 用户此刻发消息：应当抢占唤醒轮（掐断它）并真的跑起来
    const second = await send({ userMessage: '任务结果里那个报错怎么回事', sessionId });
    await second.route;
    assert.equal(wakeAborted, true, '用户的消息应当掐断后台汇报轮');
    assert.ok(!second.output.includes('SESSION_BUSY'), `抢占后不该再回 busy：${second.output.slice(0, 300)}`);
    assert.match(second.output, /"type":"done"/, '用户这轮应当真的跑完');

    // 对照组：占闸的不是唤醒轮（普通轮次）→ 维持原样回 SESSION_BUSY，且不掐它
    const holderTurn = acquireSessionTurn(sessionId, { stage: 'preparing' });
    const third = await send({ userMessage: '再来一句', sessionId });
    await third.route;
    assert.ok(third.output.includes('SESSION_BUSY'), '非唤醒轮占闸时维持 busy 语义');
    assert.equal(isSessionBusy(sessionId), true, '普通轮次不该被抢占掐掉');
    releaseSession(sessionId, holderTurn.token);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 每轮用时（session.turnTimings + SSE 的 turn_done）。
// 这两份必须是**同一个数**：前端自己再算一遍，刷新后从会话文件读出来就会变，
// 同一轮看着像有两个用时。序号按"第几条 user 消息"往后走，供前端对齐到对应气泡。
test('每轮用时：turn_done 推给前端，并与落盘的 turnTimings 是同一个数', async () => {
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  const reply = (text, usage) => new Response(new ReadableStream({
    start(stream) {
      const bytes = new TextEncoder();
      stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: text } }] })));
      if (usage) stream.enqueue(bytes.encode(event({ usage })));
      stream.enqueue(bytes.encode('data: [DONE]\n\n'));
      stream.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  const runChat = async (body) => {
    let output = '';
    const req = { body: { cwd: activeCwd, ...body }, headers: {}, socket: { once() {} } };
    const res = { set() {}, flushHeaders() {}, write: c => { output += c }, end() {} };
    await chatHandler(req, res);
    return output.split('\n').filter(l => l.trim().startsWith('data:'))
      .map(l => { try { return JSON.parse(l.trim().slice(5)) } catch { return null } })
      .filter(Boolean);
  };

  const originalFetch = globalThis.fetch;
  try {
    globalThis.fetch = async () => reply('第一轮的回答', { prompt_tokens: 1000, completion_tokens: 200, total_tokens: 1200, prompt_tokens_details: { cached_tokens: 50 } });
    const first = await runChat({ userMessage: '第一轮' });
    const sessionId = first.find(e => e.type === 'meta').sessionId;
    const firstDone = first.find(e => e.type === 'turn_done');
    assert.ok(firstDone, '正常跑完也要推 turn_done');
    assert.equal(firstDone.turnIndex, 0);
    assert.deepEqual(firstDone.usage, { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedTokens: 50, reasoningTokens: null });

    // 同一会话的第二轮：序号往后走（前端靠它把用时对到对应的那条气泡上）
    globalThis.fetch = async () => reply('第二轮的回答');
    const second = await runChat({ userMessage: '第二轮', sessionId });
    const secondDone = second.find(e => e.type === 'turn_done');
    assert.equal(secondDone.turnIndex, 1);

    const dir = path.join(SANDBOX, '.zen-gitsync', 'agent-sessions');
    const saved = JSON.parse(readFileSync(path.join(dir, `${sessionId}.json`), 'utf-8'));
    assert.deepEqual(saved.turnTimings.map(t => t.turnIndex), [0, 1], '两轮各记一条');
    assert.equal(saved.turnTimings[0].durationMs, firstDone.durationMs, '推给前端的数必须就是落盘的那个数');
    assert.equal(saved.turnTimings[1].durationMs, secondDone.durationMs);
    assert.deepEqual(saved.turnTimings[0].usage, { inputTokens: 1000, outputTokens: 200, totalTokens: 1200, cachedTokens: 50 }, '本轮 usage 同时落盘（只留有值字段）');
    assert.equal('usage' in saved.turnTimings[1], false, '没有 usage 的轮次不写该字段');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// 回归（2026-11-02 用户报"发完消息什么都没了"）：磁盘上的 config.json 里**没有
// models 这个键** —— 内置的免费默认模型只在 defaultConfig 里，从不落盘（见 config.js
// 的 resolveModels）。这条路以前直读 rawConfig.models → 候选链为空 → 秒回一条
// "未配置 AI 模型"。而设置页读的是 loadConfig（已过 resolveModels），界面上明明
// 显示着 agnes-3.0-flash，发出去却被拒。这里钉住"没有这个键 = 用内置默认"。
test('配置里没有 models 键（全新安装）时走内置默认模型，不报未配置模型', async () => {
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    // 与真实磁盘上的形状一致：新装的 config.json 只有 recentDirectories / ui，没有 models
    configManager: { readRawConfigFile: async () => ({ recentDirectories: [], ui: {} }) },
    snapshotter: STUB_SNAPSHOTTER
  });

  let requestedUrl = '';
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    requestedUrl = String(url);
    return new Response(new ReadableStream({
      start(stream) {
        const bytes = new TextEncoder();
        stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: '内置模型的回答' } }] })));
        stream.enqueue(bytes.encode('data: [DONE]\n\n'));
        stream.close();
      }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let output = '';
  try {
    const req = { body: { userMessage: '你好', cwd: activeCwd }, headers: {}, socket: { once() {} } };
    const res = { set() {}, flushHeaders() {}, write(c) { output += c; }, end() {} };
    await chatHandler(req, res);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.doesNotMatch(output, /未配置 AI 模型/, '内置默认模型不该被当成"没配模型"');
  assert.doesNotMatch(output, /"type":"error"/);
  assert.match(output, /内置模型的回答/);
  assert.match(requestedUrl, /agnes-ai\.com/, '发的就是内置那条通道');
  // 跑成功 → 会话落盘，前端刷新列表才找得到它（否则那一轮会从界面上消失）
  const dir = path.join(SANDBOX, '.zen-gitsync', 'agent-sessions');
  const files = readdirSync(dir).filter(f => f.endsWith('.json'));
  assert.ok(files.length >= 1, '成功的一轮必须落盘');
});

// ── dispatch_task 的注入闸门（2026-09-28）────────────────────────────────
// 改由右下角悬浮面板里的 g ai 派活之后，这一条守两件事：
//   ① allowDispatch 的对话里，dispatch_task 真的能建出任务，且工具结果说清了
//      "落到哪个项目 / 有没有跑 / 凭什么这么落点" —— 这三句是模型不重复派发、
//      不把"已建任务"说成"已经跑完"的唯一依据；
//   ② 没开 allowDispatch 的入口（编辑器面板 / CLI）拿到一句明确的
//      unavailable，而不是静默成功或让模型反复重试。
// 派发会写 tasks.json 与 orchestrator.json（HOME 已指向沙箱），所以断言直接读沙箱。
test('dispatch_task：开了 allowDispatch 才注入，且工具结果说清落点与是否执行', async () => {
  const activeCwd = path.resolve('active-project');
  const projDir = mkdtempSync(path.join(SANDBOX, 'proj-dispatch-'));

  let chatHandler;
  // ui 段（派发策略的开关）—— ③ 会把它改成"关掉主动派活"
  let rawUi = {};
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    // 派发器用它读全局默认执行器；这个假配置里没有 loadConfig →
    // resolveExecutor 走 catch 回落 claude（正是要测的那条兜底）
    configManager: {
      readRawConfigFile: async () => ({
        models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }],
        // 派活策略的开关（ui 段）；③ 会把它改成"关掉主动派活"
        ui: rawUi
      })
    },
    getCurrentProjectPath: () => activeCwd,
    snapshotter: STUB_SNAPSHOTTER
  });

  const sse = payload => `data: ${JSON.stringify(payload)}\n\n`;
  const scripted = (chunks) => () => new Response(new ReadableStream({
    start(stream) {
      const bytes = new TextEncoder();
      for (const c of chunks) stream.enqueue(bytes.encode(sse(c)));
      stream.enqueue(bytes.encode('data: [DONE]\n\n'));
      stream.close();
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  const toolCall = args => scripted([{ choices: [{ delta: { tool_calls: [
    { index: 0, id: 'call_dispatch_1', type: 'function', function: { name: 'dispatch_task', arguments: JSON.stringify(args) } }
  ] } }] }]);
  const text = t => scripted([{ choices: [{ delta: { content: t } }] }]);

  let queue = [];
  const seenBodies = [];
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, init) => {
    try { seenBodies.push(JSON.parse(init.body)) } catch { /* 非 JSON 请求体不关心 */ }
    return queue.shift()();
  };

  const runChat = async (body) => {
    let output = '';
    const req = { body: { cwd: activeCwd, ...body }, headers: {}, socket: { once() {} } };
    const res = { set() {}, flushHeaders() {}, write: c => { output += c }, end() {} };
    await chatHandler(req, res);
    return output.split('\n').filter(l => l.trim().startsWith('data:'))
      .map(l => { try { return JSON.parse(l.trim().slice(5)) } catch { return null } })
      .filter(Boolean);
  };

  const dataDir = path.join(SANDBOX, '.zen-gitsync');
  const readTasks = () => {
    try { return JSON.parse(readFileSync(path.join(dataDir, 'tasks.json'), 'utf-8')).tasks || [] } catch { return [] }
  };
  const before = readTasks().length;

  try {
    // ① 控制台：allowDispatch + 显式落点 + auto_run=false（只建不跑，
    //    单测里绝不 spawn 本机真实的 claude）
    queue = [
      toolCall({ text: '给路由层补一组单测', project_path: projDir, auto_run: false }),
      text('已经派给本地执行器了。')
    ];
    const events1 = await runChat({ userMessage: '把补单测这件事派出去', allowDispatch: true, dispatchExecutor: 'codex' });

    const start1 = events1.find(e => e.type === 'tool_call_start' && e.name === 'dispatch_task');
    assert.ok(start1, '开了 allowDispatch 就该看到 dispatch_task 的工具调用');
    const result1 = events1.find(e => e.type === 'tool_result' && e.name === 'dispatch_task');
    assert.match(result1.result, /已派发/);
    assert.match(result1.result, /没有开始执行/);
    assert.match(result1.result, /派发时显式指定了项目/, '落点依据要写给模型看');
    assert.match(result1.result, /taskId=/);

    const tasks = readTasks();
    assert.equal(tasks.length, before + 1);
    const created = tasks[tasks.length - 1];
    assert.equal(created.projectPath, projDir);
    assert.equal(created.desc, '给路由层补一组单测');

    const state = JSON.parse(readFileSync(path.join(dataDir, 'orchestrator.json'), 'utf-8'));
    const record = state.instructions[state.instructions.length - 1];
    assert.equal(record.taskId, created.id);
    assert.equal(record.status, 'created', 'auto_run=false 时只建任务');
    assert.equal(record.targetSource, 'explicit');

    // 派活策略段：开了 allowDispatch 且配置里没关 → 注入的是「主动派」那一版。
    // 这条口径的失效方式是「不报错、只是模型不派」，所以必须钉在请求体上。
    const sys1 = String((seenBodies[0]?.messages || []).find(m => m.role === 'system')?.content || '');
    assert.match(sys1, /允许你把活派给别的执行器/);
    assert.match(sys1, /不要传 `executor`/);

    // ② 同一个端点、不带 allowDispatch：工具仍在那张表里，但注入是关的 →
    //    必须回一句明确的 unavailable，且不得建出任何任务
    queue = [
      toolCall({ text: '这条不该被派出去', project_path: projDir }),
      text('我没法在这里派发。')
    ];
    const bodyIndex2 = seenBodies.length;
    const events2 = await runChat({ userMessage: '派一条给别的 agent 试试' });
    const body2 = seenBodies[bodyIndex2];
    const result2 = events2.find(e => e.type === 'tool_result' && e.name === 'dispatch_task');
    assert.match(result2.result, /只在 g ui 右下角的 g ai 悬浮面板/);
    assert.equal(readTasks().length, before + 1, '没开闸门的入口不该建任务');
    const sys2 = String((body2?.messages || []).find(m => m.role === 'system')?.content || '');
    assert.doesNotMatch(sys2, /允许你把活派给别的执行器/, '没有派发能力的入口不该收到派活策略');

    // ③ 关掉主动派活 → 注入**反向**约束（工具还在工具表里，少注入一段等于没约束）
    rawUi = { agentProactiveDispatch: false };
    queue = [
      text('这条我自己做。')
    ];
    const bodyIndex3 = seenBodies.length;
    await runChat({ userMessage: '随便聊聊', allowDispatch: true });
    const sys3 = String((seenBodies[bodyIndex3]?.messages || []).find(m => m.role === 'system')?.content || '');
    assert.match(sys3, /不要主动这么做/);
    assert.doesNotMatch(sys3, /允许你把活派给别的执行器/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// ── 正文内嵌图片端点（2026-10-12） ────────────────────────────────────────
//
// 模型"展示一张图"的写法是在正文里贴一条本机路径，而对话流是 markdown 渲染 ——
// 浏览器里那条地址永远是裂图。前端把路径重写成
// GET /api/agent/sessions/:id/image?path=...（utils/localImageSrc.ts 的
// resolveAgentImages），这里守服务端那一半：
//   · 根 = 会话自己的 cwd；没有 cwd 的老会话退回当前项目路径
//   · 后缀白名单 / root 内 / 防穿越（jobImage.js 的纯函数，与任务对话端点同一份）
//   · realpath 双校验、单文件上限、nosniff + CSP 响应头
const { agentSessionStore } = await import('./agentSessionStore.js');

/**
 * 最小 res：PassThrough 是真流（stream.pipe 直接可用），外加路由用到的
 * set / status / json。字节经 'data' 收齐，收尾等 'finish'。
 */
function makeImageRes() {
  const chunks = [];
  const headers = {};
  const res = new PassThrough();
  res.headers = headers;
  res.statusCode = 200;
  res.jsonBody = undefined;
  res.set = (k, v) => { headers[String(k).toLowerCase()] = v; };
  res.status = (code) => { res.statusCode = code; return res; };
  res.json = (v) => { res.jsonBody = v; res.end(); };
  res.on('data', (c) => chunks.push(Buffer.from(c)));
  res.bodyText = () => Buffer.concat(chunks).toString('utf-8');
  return res;
}

const IMAGE_FINISH = (res) => new Promise((resolve) => res.on('finish', resolve));

/** 注册路由并取出图片端点的 handler（fake app 只认这一条） */
function captureImageHandler(projectPath) {
  let handler;
  const app = {
    get(route, h) { if (route === '/api/agent/sessions/:sessionId/image') handler = h; },
    post() {}, put() {}, delete() {}
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => projectPath,
    configManager: null,
    snapshotter: STUB_SNAPSHOTTER
  });
  return handler;
}

const PNG_BYTES = Buffer.from('not-a-real-png-but-ext-is-whitelisted');

test('会话图片端点：按会话 cwd 读盘，响应带 nosniff + CSP', async () => {
  const repo = mkdtempSync(path.join(SANDBOX, 'img-repo-'));
  mkdirSync(path.join(repo, 'docs'), { recursive: true });
  writeFileSync(path.join(repo, 'docs', 'a.png'), PNG_BYTES);

  const sessionId = 'ag-imgtest-0001';
  await agentSessionStore.write(sessionId, { sessionId, cwd: repo, messages: [] });

  const handler = captureImageHandler(path.resolve('active-project'));
  const res = makeImageRes();
  const finished = IMAGE_FINISH(res);
  await handler({ params: { sessionId }, query: { path: 'docs/a.png' } }, res);
  await finished;

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
  assert.equal(res.headers['x-content-type-options'], 'nosniff');
  assert.match(res.headers['content-security-policy'], /sandbox/);
  assert.equal(res.bodyText(), PNG_BYTES.toString('utf-8'));
});

test('会话图片端点：绝对路径也认，但必须落在会话 cwd 内', async () => {
  const repo = mkdtempSync(path.join(SANDBOX, 'img-repo2-'));
  writeFileSync(path.join(repo, 'a.png'), PNG_BYTES);
  const outside = path.join(SANDBOX, 'outside-a.png');
  writeFileSync(outside, PNG_BYTES);

  const sessionId = 'ag-imgtest-0002';
  await agentSessionStore.write(sessionId, { sessionId, cwd: repo, messages: [] });
  const handler = captureImageHandler(path.resolve('active-project'));

  // cwd 内的绝对路径 → 200
  const ok = makeImageRes();
  const okFinished = IMAGE_FINISH(ok);
  await handler({ params: { sessionId }, query: { path: path.join(repo, 'a.png') } }, ok);
  await okFinished;
  assert.equal(ok.statusCode, 200);
  assert.equal(ok.bodyText(), PNG_BYTES.toString('utf-8'));

  // cwd 外的绝对路径 → 403（`..` 穿越与盘符外路径都走这条）
  const bad = makeImageRes();
  const badFinished = IMAGE_FINISH(bad);
  await handler({ params: { sessionId }, query: { path: outside } }, bad);
  await badFinished;
  assert.equal(bad.statusCode, 403);
  assert.match(bad.jsonBody.error, /仓库内/);
});

test('会话图片端点：坏后缀 415、文件不存在 404、会话不存在 404', async () => {
  const repo = mkdtempSync(path.join(SANDBOX, 'img-repo3-'));
  writeFileSync(path.join(repo, 'notes.txt'), 'hello');
  const sessionId = 'ag-imgtest-0003';
  await agentSessionStore.write(sessionId, { sessionId, cwd: repo, messages: [] });
  const handler = captureImageHandler(path.resolve('active-project'));

  const call = async (params, query) => {
    const res = makeImageRes();
    const finished = IMAGE_FINISH(res);
    await handler({ params, query }, res);
    await finished;
    return res;
  };

  const badExt = await call({ sessionId }, { path: 'notes.txt' });
  assert.equal(badExt.statusCode, 415);

  const missing = await call({ sessionId }, { path: 'docs/a.png' });
  assert.equal(missing.statusCode, 404);

  const noSession = await call({ sessionId: 'ag-imgtest-9999' }, { path: 'a.png' });
  assert.equal(noSession.statusCode, 404);
});

test('没有 cwd 的老会话：根退回当前项目路径（与列表可见性的包容口径一致）', async () => {
  const proj = mkdtempSync(path.join(SANDBOX, 'img-proj-'));
  writeFileSync(path.join(proj, 'b.png'), PNG_BYTES);
  const sessionId = 'ag-imgtest-0004';
  await agentSessionStore.write(sessionId, { sessionId, cwd: '', messages: [] });

  const handler = captureImageHandler(proj);
  const res = makeImageRes();
  const finished = IMAGE_FINISH(res);
  await handler({ params: { sessionId }, query: { path: 'b.png' } }, res);
  await finished;

  assert.equal(res.statusCode, 200);
  assert.equal(res.headers['content-type'], 'image/png');
});

// SSE 保活：Firefox 对 text/event-stream 有两条硬脾气，都只有在浏览器里才看得见
// （单测能守住的是"字节有没有按约定写出去"，守不住浏览器行为本身）：
//   ① 收到第一个 body 字节之前，它不把响应交给页面的 fetch —— 只 flush 头会一直卡住，
//      所以"流已建立"这个信号本身就是一条惰性注释；
//   ② 两次字节之间空太久，它会直接掐连接，报 TypeError: Error in input stream
//      （见 enisdenjo/graphql-sse#99；实测 5s 一条能一直活着）。
// 没有心跳时，只要这一轮里有一步超过半分钟不吐字（长命令 / 慢 LLM / MCP），
// 用户看到的就是"这一轮失败 + 重试"，而服务端其实还在正常跑并已落盘。
test('SSE 保活：建流先点亮，开跑后每 5s 一条注释心跳，收尾必须停掉', async (t) => {
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {},
    delete() {},
    put() {},
    post(route, handler) {
      if (route === '/api/agent/chat') chatHandler = handler;
    }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [{ model: 'test', name: 'T', baseURL: 'https://example.invalid/v1', apiKey: 'k', isDefault: true }]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  // 模型吐半句就挂住：这一轮会一直停在"生成中"，正好用来观察空转期间的心跳
  const hanging = init => new Response(new ReadableStream({
    start(stream) {
      stream.enqueue(new TextEncoder().encode(event({ choices: [{ delta: { content: '半句' } }] })));
      init?.signal?.addEventListener('abort', () => stream.error(new DOMException('Aborted', 'AbortError')));
    }
  }), { status: 200, headers: { 'content-type': 'text/event-stream' } });

  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (_url, init) => hanging(init);
  // 只假 setInterval（心跳），setTimeout 保持真身 —— waitUntil 靠它轮询
  t.mock.timers.enable({ apis: ['setInterval'] });

  let output = '';
  let onSocketClose;
  const req = {
    body: { userMessage: '保活用例', cwd: activeCwd },
    headers: {},
    socket: { once(_evt, cb) { onSocketClose = cb; } }
  };
  const res = { set() {}, flushHeaders() {}, write(chunk) { output += chunk; }, end() {} };
  const dataFrames = text => text.split('\n').filter(l => l.trim().startsWith('data:')).length;

  try {
    const route = chatHandler(req, res);
    await waitUntil(() => output.length > 0);
    assert.equal(output.slice(0, 3), ':\n\n', '建流要先补一条惰性注释，否则 Firefox 的 fetch 一直不 resolve');

    await waitUntil(() => output.includes('"type":"content"'));
    const beforeTick = output;
    t.mock.timers.tick(5000);
    assert.match(output.slice(beforeTick.length), /^: keep-alive\n\n/, '空转满一个心跳周期要补一条注释');
    assert.equal(dataFrames(output), dataFrames(beforeTick), '心跳是注释，不该混进任何 data: 事件');

    onSocketClose();          // 客户端断开 → 这一轮收尾
    await route;
    const afterEnd = output;
    t.mock.timers.tick(30000); // 收尾后再空转 30s
    assert.equal(output, afterEnd, '收尾必须 clearInterval，否则每轮都给进程留一个一直在写的定时器');
  } finally {
    globalThis.fetch = originalFetch;
    t.mock.timers.reset();
  }
});

// ── 会话全文检索（2026-12-09） ─────────────────────────────────────────────
//
// 侧栏搜索框原来只在前端对「标题 + 模型名」做 includes，对话正文一个字都搜不到。
// 现在正文在服务端扫（GET /api/agent/sessions/search），这里守三件事：
//   ① 检索范围：标题 + 用户/助手正文；**不含** system 提示与工具输出
//   ② 可见性：与列表同一套项目隔离（无 cwd 的历史/跨机器会话到处可见）
//   ③ 注册顺序：'search' 必须在 '/sessions/:sessionId' 之前，否则会被当成会话 id
const { resetSearchEntryCache } = await import('./agentSessionStore.js');

/** 注册路由、取出检索端点的 handler，并记录 GET 的注册顺序 */
function captureSearchHandler() {
  const routes = [];
  const handlers = new Map();
  const app = {
    get(route, h) { routes.push(route); handlers.set(route, h); },
    post() {}, put() {}, delete() {}
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => path.resolve('active-project'),
    configManager: null,
    snapshotter: STUB_SNAPSHOTTER
  });
  return { handler: handlers.get('/api/agent/sessions/search'), routes };
}

async function runSearch({ q, cwd, limit } = {}) {
  const { handler } = captureSearchHandler();
  let payload;
  const query = { q };
  if (cwd !== undefined) query.cwd = cwd;
  if (limit !== undefined) query.limit = String(limit);
  await handler({ query }, { json(v) { payload = v; } });
  return payload;
}

let searchSeed = 0;
async function seedSession({ title, cwd = '', messages }) {
  searchSeed += 1;
  const id = `ag-search-${String(searchSeed).padStart(4, '0')}`;
  await agentSessionStore.write(id, {
    sessionId: id,
    title,
    cwd,
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: `2026-12-01T00:0${searchSeed % 10}:00.000Z`,
    messages
  });
  return id;
}

test('会话检索：命中助手正文并给出上下文摘要', async () => {
  resetSearchEntryCache();
  const sessionId = await seedSession({
    title: '统计口径',
    cwd: '/proj/search-a',
    messages: [
      { role: 'system', content: '你是 g ai' },
      { role: 'user', content: '这个数对不上' },
      { role: 'assistant', content: '我来查一下统计口径的代码实现。' }
    ]
  });

  const payload = await runSearch({ q: '统计口径', cwd: '/proj/search-a' });
  assert.equal(payload.success, true);
  assert.equal(payload.total, 1);
  assert.equal(payload.hits[0].sessionId, sessionId);
  assert.equal(payload.hits[0].where, 'assistant');
  assert.match(payload.hits[0].snippet, /统计口径/);
  assert.ok(payload.hits[0].count >= 1);
});

test('会话检索：AND 语义 —— 少一个词就不算命中', async () => {
  resetSearchEntryCache();
  await seedSession({
    title: '只有前半句',
    cwd: '/proj/search-b',
    messages: [{ role: 'user', content: 'anthropic 的接口为什么 429' }]
  });

  const both = await runSearch({ q: 'anthropic 429', cwd: '/proj/search-b' });
  assert.equal(both.total, 1);

  const missing = await runSearch({ q: 'anthropic 500', cwd: '/proj/search-b' });
  assert.equal(missing.total, 0, '第二个词没出现过，不该命中');
});

test('会话检索：不搜 system 提示与工具输出（工具输出占体积 88%，算了就是全命中）', async () => {
  resetSearchEntryCache();
  await seedSession({
    title: '工具输出不该被搜到',
    cwd: '/proj/search-c',
    messages: [
      { role: 'system', content: 'UNIQUE_SYSTEM_TOKEN 项目提示词' },
      { role: 'user', content: '看看日志' },
      { role: 'tool', tool_call_id: 'c1', name: 'bash', content: 'UNIQUE_TOOL_TOKEN 一大段命令输出' },
      { role: 'assistant', content: '日志里是 502' }
    ]
  });

  assert.equal((await runSearch({ q: 'UNIQUE_SYSTEM_TOKEN', cwd: '/proj/search-c' })).total, 0);
  assert.equal((await runSearch({ q: 'UNIQUE_TOOL_TOKEN', cwd: '/proj/search-c' })).total, 0);
  assert.equal((await runSearch({ q: '502', cwd: '/proj/search-c' })).total, 1);
});

test('会话检索：项目隔离口径与列表一致（无 cwd 的会话到处可见）', async () => {
  resetSearchEntryCache();
  const inA = await seedSession({
    title: 'A 项目', cwd: '/proj/search-scope-a',
    messages: [{ role: 'user', content: 'SCOPE_TOKEN 在 A 项目' }]
  });
  const inB = await seedSession({
    title: 'B 项目', cwd: '/proj/search-scope-b',
    messages: [{ role: 'user', content: 'SCOPE_TOKEN 在 B 项目' }]
  });
  const orphan = await seedSession({
    title: '跨机器提问', cwd: '',
    messages: [{ role: 'user', content: 'SCOPE_TOKEN 来自另一台机器' }]
  });

  const a = await runSearch({ q: 'SCOPE_TOKEN', cwd: '/proj/search-scope-a' });
  assert.deepEqual(a.hits.map(h => h.sessionId).sort(), [inA, orphan].sort(), 'A 项目应看到自己 + 无 cwd 的会话');

  const b = await runSearch({ q: 'SCOPE_TOKEN', cwd: '/proj/search-scope-b' });
  assert.deepEqual(b.hits.map(h => h.sessionId).sort(), [inB, orphan].sort());

  // 不传 cwd = 不过滤（列表接口在同参数下的行为）
  const all = await runSearch({ q: 'SCOPE_TOKEN' });
  assert.equal(all.total, 3);
});

test('会话检索：空检索串直接回空，limit 生效', async () => {
  resetSearchEntryCache();
  for (let i = 0; i < 3; i += 1) {
    await seedSession({
      title: `批量 ${i}`, cwd: '/proj/search-limit',
      messages: [{ role: 'user', content: `LIMIT_TOKEN ${i}` }]
    });
  }
  const empty = await runSearch({ q: '   ', cwd: '/proj/search-limit' });
  assert.deepEqual(empty.hits, []);
  assert.equal(empty.total, 0);

  const limited = await runSearch({ q: 'LIMIT_TOKEN', cwd: '/proj/search-limit', limit: 2 });
  assert.equal(limited.hits.length, 2);
  assert.equal(limited.total, 3, 'total 是命中总数，不该被 limit 截断');
});

test('会话检索：路由注册在 :sessionId 之前（否则 search 会被当成会话 id）', () => {
  const { routes } = captureSearchHandler();
  const searchAt = routes.indexOf('/api/agent/sessions/search');
  const detailAt = routes.indexOf('/api/agent/sessions/:sessionId');
  assert.ok(searchAt !== -1, '检索端点必须注册');
  assert.ok(detailAt !== -1, '会话详情端点必须注册');
  assert.ok(searchAt < detailAt, 'express 按注册顺序匹配：search 必须在 :sessionId 之前');
});

// 侧栏「正在生成中...」：飞书 / peer / 定时任务在后台环回跑的轮次不在本窗口里，
// 前端原来只认本窗口自己发起的流（2026-12-22 用户问"我这个会话在进行中吗？看不出来"）。
// 会话列表带上服务端闸里的 isGenerating，侧栏就能给这些会话也亮徽标。
test('会话列表带 isGenerating：正在跑的会话（含飞书/peer 后台轮次）标出来', async () => {
  const { acquireSessionTurn, releaseSession } = await import('./sessionGate.js');
  const sid = await seedSession({
    title: '飞书后台在跑',
    cwd: '/proj/busy-flag',
    messages: [{ role: 'user', content: '干活' }]
  });
  const handlers = new Map();
  const app = { get(route, h) { handlers.set(route, h); }, post() {}, put() {}, delete() {} };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => path.resolve('active-project'),
    configManager: null,
    snapshotter: STUB_SNAPSHOTTER
  });
  const listSessions = async () => {
    let payload;
    await handlers.get('/api/agent/sessions')({ query: { cwd: '/proj/busy-flag' } }, { json(v) { payload = v; } });
    return payload.sessions;
  };
  const turn = acquireSessionTurn(sid);
  try {
    const row = (await listSessions()).find(s => s.sessionId === sid);
    assert.ok(row, '刚写的会话应该在列表里');
    assert.equal(row.isGenerating, true, '正在生成的会话必须标出来（飞书/peer 轮次也要）');
    releaseSession(sid, turn.token);
    const after = (await listSessions()).find(s => s.sessionId === sid);
    assert.equal(after.isGenerating, false, '放闸后要标回 false');
  } finally {
    releaseSession(sid, turn.token);
  }
});

// 2026-12-25 用户报「额度用完了没有自动切换模型」：对话页只拿默认模型死磕，429 直接报错。
// 路由要把 config.json 里的候选链交给 agentChat，才能做到默认失败换备用模型继续本轮。
test('agent chat：默认模型额度用完自动换备用模型继续（路由把候选链交给引擎）', async () => {
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {}, delete() {}, put() {},
    post(route, handler) { if (route === '/api/agent/chat') chatHandler = handler; }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [
          { name: '主模型', model: 'primary-model', baseURL: 'https://primary.invalid/v1', apiKey: 'k1', isDefault: true },
          { name: '备用模型', model: 'backup-model', baseURL: 'https://backup.invalid/v1', apiKey: 'k2', isDefault: false }
        ]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  const originalFetch = globalThis.fetch;
  const calledModels = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calledModels.push(body.model);
    if (body.model === 'primary-model') {
      return new Response(JSON.stringify({
        error: { message: '已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056)' }
      }), { status: 429, headers: { 'content-type': 'application/json' } });
    }
    return new Response(new ReadableStream({
      start(stream) {
        const bytes = new TextEncoder();
        stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: '备用模型的回答' } }] })));
        stream.enqueue(bytes.encode(event({ choices: [{ delta: {}, finish_reason: 'stop' }] })));
        stream.enqueue(bytes.encode('data: [DONE]\n\n'));
        stream.close();
      }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let output = '';
  try {
    const req = { body: { userMessage: '你好', cwd: activeCwd }, headers: {}, socket: { once() {} } };
    const res = { set() {}, flushHeaders() {}, write(c) { output += c; }, end() {} };
    await chatHandler(req, res);
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(calledModels, ['primary-model', 'backup-model']);
  assert.match(output, /备用模型的回答/);
  assert.match(output, /"type":"model_switched"/);
  assert.doesNotMatch(output, /"type":"error"/);
});

test('agent chat：g ai 会话级模型 —— 请求里带 model 就优先用它，失败后仍按默认模型兜底', async () => {
  const activeCwd = path.resolve('active-project');
  let chatHandler;
  const app = {
    get() {}, delete() {}, put() {},
    post(route, handler) { if (route === '/api/agent/chat') chatHandler = handler; }
  };
  registerAgentRoutes({
    app,
    getCurrentProjectPath: () => activeCwd,
    configManager: {
      readRawConfigFile: async () => ({
        models: [
          { name: '主模型', model: 'primary-model', baseURL: 'https://primary.invalid/v1', apiKey: 'k1', isDefault: true },
          { name: '备用模型', model: 'backup-model', baseURL: 'https://backup.invalid/v1', apiKey: 'k2', isDefault: false },
          { name: '第三模型', model: 'third-model', baseURL: 'https://third.invalid/v1', apiKey: 'k3', isDefault: false }
        ]
      })
    },
    snapshotter: STUB_SNAPSHOTTER
  });

  const originalFetch = globalThis.fetch;
  const calledModels = [];
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    calledModels.push(body.model);
    if (body.model === 'backup-model') {
      return new Response(JSON.stringify({
        error: { message: '已达到 Token Plan 用量上限：请升级 Token Plan 套餐或购买积分补充用量。(2056)' }
      }), { status: 429, headers: { 'content-type': 'application/json' } });
    }
    return new Response(new ReadableStream({
      start(stream) {
        const bytes = new TextEncoder();
        stream.enqueue(bytes.encode(event({ choices: [{ delta: { content: '主模型的回答' } }] })));
        stream.enqueue(bytes.encode(event({ choices: [{ delta: {}, finish_reason: 'stop' }] })));
        stream.enqueue(bytes.encode('data: [DONE]\n\n'));
        stream.close();
      }
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  let output = '';
  try {
    const req = { body: { userMessage: '你好', cwd: activeCwd, model: 'backup-model' }, headers: {}, socket: { once() {} } };
    const res = { set() {}, flushHeaders() {}, write(c) { output += c; }, end() {} };
    await chatHandler(req, res);
  } finally {
    globalThis.fetch = originalFetch;
  }

  // 选中的模型打头；它失败后按默认优先的兜底顺序换到主模型
  assert.deepEqual(calledModels, ['backup-model', 'primary-model']);
  assert.match(output, /主模型的回答/);
  assert.doesNotMatch(output, /"type":"error"/);
});
