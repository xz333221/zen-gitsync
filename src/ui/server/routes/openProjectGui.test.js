// openProjectGui.js 单元测试
// 全部依赖注入替身：不真 spawn 任何 g ui / taskkill 进程、不联网、不碰真实配置。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { registerOpenProjectGuiRoutes, createOpenProjectGuiHandler } from './openProjectGui.js';
import { HttpError } from '../utils/asyncRoute.js';

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'zen-open-gui-test-'));
const REPO_A = path.join(TMP_ROOT, 'repo-a');
const REPO_B = path.join(TMP_ROOT, 'repo-b');
fs.mkdirSync(REPO_A);
fs.mkdirSync(REPO_B);
const FAKE_FILE = path.join(TMP_ROOT, 'not-a-dir.txt');
fs.writeFileSync(FAKE_FILE, 'hi');

after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true });
});

function makeApp() {
  const handlers = {};
  const app = {
    post(p, ...hs) { handlers[`POST ${p}`] = hs.at(-1); },
  };
  return { app, handlers };
}

async function invoke(handler, body = {}) {
  let statusCode = 200;
  let payload;
  const req = { body, method: 'POST', path: '/api/open-project-gui' };
  const res = {
    status(code) { statusCode = code; return this; },
    json(data) { payload = data; return this; },
  };
  let nextErr = null;
  await handler(req, res, (err) => { nextErr = err; });
  if (nextErr) {
    // 与 asyncRoute 外层等价，便于断言抛出 HttpError 的场景
    throw nextErr;
  }
  return { statusCode, payload };
}

function fakeChild(pid = 4321, autoEmitExit = false) {
  const listeners = {};
  return {
    pid,
    unrefCalled: false,
    unref() { this.unrefCalled = true; },
    on(ev, fn) { (listeners[ev] ||= []).push(fn); return this; },
    once(ev, fn) { (listeners[ev] ||= []).push(fn); return this; },
    emit(ev, arg) { for (const fn of listeners[ev] || []) fn(arg); },
    autoEmitExit,
  };
}

function fakeNet(port = 45678) {
  let listenArgs = null;
  const closed = [];
  return {
    port,
    closed,
    get listenArgs() { return listenArgs; },
    createServer() {
      return {
        once() {},
        listen(p, host, cb) { listenArgs = [p, host]; cb(); },
        address() { return { address: '127.0.0.1', port }; },
        close(cb) { closed.push(true); cb(); },
      };
    },
  };
}

function registerWith(deps) {
  const { app, handlers } = makeApp();
  registerOpenProjectGuiRoutes({ app, ...deps });
  return handlers['POST /api/open-project-gui'];
}

// ① 非目录 / 非法 path → 400 失败，且不 spawn
test('非目录或不存在的路径返回 400，不调用 spawn', async (t) => {
  const spawnCalls = [];
  const deps = {
    spawnImpl: (...args) => { spawnCalls.push(args); return fakeChild(); },
    fetchImpl: async () => ({ ok: true }),
    netImpl: fakeNet(),
    env: { PORT: '5599', KEEP_ME: '1' },
  };

  for (const body of [{}, { path: '' }, { path: '   ' }, { path: 123 }, { path: null }]) {
    const handler = createOpenProjectGuiHandler(deps);
    const r = await invoke(handler, body);
    assert.equal(r.statusCode, 400);
    assert.equal(r.payload.success, false);
    assert.equal(r.payload.error, '目录不存在或不是目录');
  }

  for (const badPath of [path.join(TMP_ROOT, 'does-not-exist-xyz'), FAKE_FILE]) {
    const r = await invoke(registerWith(deps), { path: badPath });
    assert.equal(r.statusCode, 400);
    assert.equal(r.payload.success, false);
    assert.equal(r.payload.error, '目录不存在或不是目录');
  }

  assert.equal(spawnCalls.length, 0, '目录校验失败时不应 spawn 任何子进程');
});

// ②③ 成功路径：spawn 参数、cwd、windowsHide、detached、env 无 PORT；健康检查通过后返回正确 url
test('启动参数正确且 env 剥离 PORT，健康检查通过后返回 url 与 port', async () => {
  const spawnCalls = [];
  const fetchUrls = [];
  const child = fakeChild(23456);
  const netImpl = fakeNet(45678);
  const handler = registerWith({
    spawnImpl: (cmd, args, opts) => { spawnCalls.push({ cmd, args, opts }); return child; },
    fetchImpl: async (url) => { fetchUrls.push(url); return { ok: true }; },
    netImpl,
    env: { PORT: '5599', PATH: process.env.PATH || '' },
    intervalMs: 5,
    totalTimeoutMs: 2000,
  });

  const r = await invoke(handler, { path: REPO_A });

  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0].cmd, process.execPath);
  const { args, opts } = spawnCalls[0];
  assert.ok(args[0].endsWith(`gitCommit.js`), `argv[0] 应是 gitCommit.js，实际 ${args[0]}`);
  assert.ok(args.includes('ui'));
  assert.ok(args.includes('--role=project'));
  assert.ok(args.includes('--port=45678'));
  assert.equal(opts.cwd, path.resolve(REPO_A));
  assert.equal(opts.detached, true);
  assert.equal(opts.windowsHide, true);
  assert.equal(opts.stdio, 'ignore');
  assert.equal('PORT' in opts.env, false, '子进程 env 不应包含 PORT');
  assert.equal(opts.env.PATH, process.env.PATH || '');
  assert.equal(child.unrefCalled, true);
  assert.deepEqual(netImpl.listenArgs, [0, '127.0.0.1']);
  assert.equal(netImpl.closed.length, 1);

  assert.equal(r.statusCode, 200);
  assert.deepEqual(r.payload, { success: true, url: 'http://127.0.0.1:45678', port: 45678 });
  assert.ok(fetchUrls.every((u) => u === 'http://127.0.0.1:45678/api/health'));
});

// ④a 子进程提前退出 → 失败 + 触发清理（绝不调用真 taskkill）
test('子进程提前退出时清理子进程并返回失败', async () => {
  const spawnedChildren = [];
  const killCalls = [];
  const handler = registerWith({
    spawnImpl: (cmd, args, opts) => {
      const c = fakeChild(34567);
      spawnedChildren.push({ cmd, args, opts, child: c });
      // 模拟子进程刚起来就崩溃退出
      queueMicrotask(() => c.emit('exit', 1));
      return c;
    },
    killTreeImpl: (child) => { killCalls.push(child.pid); },
    fetchImpl: async () => ({ ok: false }),
    netImpl: fakeNet(45680),
    env: { PORT: '5599' },
    intervalMs: 10,
    totalTimeoutMs: 2000,
  });

  const r = await invoke(handler, { path: REPO_A });
  assert.equal(spawnedChildren.length, 1, '清理不能额外调 spawn');
  assert.equal(spawnedChildren[0].cmd, process.execPath, '只 spawn 了 node，而非 taskkill/cmd');
  assert.equal(r.statusCode, 504);
  assert.equal(r.payload.success, false);
  assert.equal(r.payload.error, '项目窗口启动超时，请稍后重试');
  assert.deepEqual(killCalls, [34567]);
});

// ④b 健康检查一直不通（超时）→ 失败 + 触发清理
test('健康检查总超时返回失败并清理子进程', async () => {
  const killCalls = [];
  const fetchUrls = [];
  const handler = registerWith({
    spawnImpl: () => fakeChild(45678),
    killTreeImpl: (child) => { killCalls.push(child.pid); },
    fetchImpl: async (url) => { fetchUrls.push(url); throw new Error('ECONNREFUSED'); },
    netImpl: fakeNet(45681),
    env: {},
    intervalMs: 20,
    requestTimeoutMs: 30,
    totalTimeoutMs: 100,
  });

  const r = await invoke(handler, { path: REPO_B });
  assert.equal(r.statusCode, 504);
  assert.deepEqual(r.payload, { success: false, error: '项目窗口启动超时，请稍后重试' });
  assert.deepEqual(killCalls, [45678]);
  assert.ok(fetchUrls.length >= 1);
});

// ④c 默认 killTree 走注入的 spawnImpl（win32 taskkill 参数安全），不经 shell
test('Windows 默认清理使用 taskkill argv 且走注入的 spawn', async () => {
  const calls = [];
  const handler = registerWith({
    platform: 'win32',
    spawnImpl: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return fakeChild(9999);
    },
    fetchImpl: async () => ({ ok: false }),
    netImpl: fakeNet(45682),
    env: {},
    intervalMs: 5,
    totalTimeoutMs: 30,
  });

  const r = await invoke(handler, { path: REPO_A });
  assert.equal(r.statusCode, 504);
  assert.equal(calls.length, 2);
  assert.equal(calls[0].cmd, process.execPath);
  assert.equal(calls[1].cmd, 'taskkill');
  assert.deepEqual(calls[1].args, ['/PID', '9999', '/T', '/F']);
  assert.equal(calls[1].opts.windowsHide, true);
  assert.equal(calls[1].opts.shell, undefined);
});

// ⑤ 同一目录并发请求只 spawn 一次，两者拿到同一个 url
test('同一目录并发调用复用同一个进行中的启动任务，只 spawn 一次', async () => {
  let spawnCount = 0;
  let releaseFetch;
  const fetchGate = new Promise((resolve) => { releaseFetch = resolve; });
  const handler = registerWith({
    spawnImpl: () => { spawnCount += 1; return fakeChild(1111); },
    fetchImpl: async () => { await fetchGate; return { ok: true }; },
    netImpl: fakeNet(45679),
    env: { PORT: '5599' },
    intervalMs: 5,
    totalTimeoutMs: 2000,
  });

  const p1 = invoke(handler, { path: REPO_A });
  const p2 = invoke(handler, { path: `${REPO_A}${path.sep}` });
  // 给并发请求时间进入 handler 并发起 fetch
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(spawnCount, 1);
  releaseFetch();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1.statusCode, 200);
  assert.equal(r2.statusCode, 200);
  assert.deepEqual(r1.payload, { success: true, url: 'http://127.0.0.1:45679', port: 45679 });
  assert.deepEqual(r2.payload, r1.payload);
  assert.equal(spawnCount, 1);

  // 任务完成后再次打开同一目录 → 允许重新探测/启动（in-flight 已释放）
  const r3 = await invoke(handler, { path: REPO_A });
  assert.equal(r3.statusCode, 200);
  assert.equal(spawnCount, 2);
});
