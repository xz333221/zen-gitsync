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
// 飞书 peer 通道的回归测试：协议层（签名/编码/截断）+ 长连接运行时
// （用内存里的"假飞书群"模拟两条机器人互相 @，不需要真的连飞书）。
//
// 为什么要这套假群：真实长连接需要企业自建应用与公网访问 open.feishu.cn，
// 单测不能依赖它。但 ping / ask / task / cancel / 验签失败 这些分支必须真的跑一遍，
// 否则只能等线上联调才发现协议对不上（比如签名键顺序、@ 对象、取消语义）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 沙箱 HOME：store.js 的 PEERS_FILE 在模块加载时求值，必须先改 env 再动态 import
const sandboxHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-peer-feishu-'));
process.env.USERPROFILE = sandboxHome;
process.env.HOME = sandboxHome;
await fs.mkdir(path.join(sandboxHome, '.zen-gitsync'), { recursive: true });

const {
  isFeishuUrl,
  feishuOpenIdOf,
  buildFeishuUrl,
  cleanMentionName,
  encodeFeishuPayload,
  decodeFeishuPayload,
  fitFeishuPayload,
  FEISHU_MAX_ENCODED_CHARS
} = await import('./feishuProtocol.js');
const {
  FeishuPeerRuntime,
  fetchFeishuBotInfo,
  setFeishuRuntime,
  fetchFeishuChatHistory,
  fetchFeishuImageResource,
  saveFeishuImageToFile,
  extractFeishuItemImageKeys,
  extractFeishuIncomingImageKeys,
  formatFeishuGroupContext,
  extractFeishuMessageText,
  findFeishuAnswerImageRefs,
  resolveFeishuAnswerImages
} = await import('./feishuRuntime.js');
const { writeState, readState, ensureSelf, updateFeishu } = await import('./store.js');
const { PEERS_FILE } = await import('../paths.js');
const { registerPeerSettingsRoutes } = await import('../ui/server/routes/peerSettings.js');
const { askPeer, fetchPeerInfo, submitPeerTask, fetchPeerTask } = await import('./client.js');

assert.ok(PEERS_FILE.startsWith(sandboxHome), `沙箱未生效：${PEERS_FILE}`);

const CHAT_ID = 'oc_test_chat_0001';

// ── 协议层 ──────────────────────────────────────────────────────────────────

test('飞书地址识别：feishu://<机器人 open_id>', () => {
  assert.equal(isFeishuUrl('feishu://ou_abc'), true);
  assert.equal(isFeishuUrl('http://192.168.1.2:5600'), false);
  assert.equal(feishuOpenIdOf('feishu://ou_abc/'), 'ou_abc');
  assert.equal(feishuOpenIdOf('http://x'), '');
  assert.equal(buildFeishuUrl(' ou_abc '), 'feishu://ou_abc');
  assert.equal(buildFeishuUrl(''), '');
});

test('签名编码：roundtrip 成功，改一个字节/换密钥/无标记都解不出来', () => {
  const secret = 's'.repeat(64);
  const text = encodeFeishuPayload({ kind: 'ask', reqId: 'r1', question: '你好' }, secret);
  const decoded = decodeFeishuPayload(text, secret);
  assert.equal(decoded.kind, 'ask');
  assert.equal(decoded.question, '你好');
  assert.equal(decoded.v, 1);
  assert.ok(decoded.sig);

  // 改 payload 不重签 → 验签失败
  const tampered = text.replace('你好', '改了');
  assert.equal(decodeFeishuPayload(tampered, secret), null);
  // 换密钥 → 验签失败
  assert.equal(decodeFeishuPayload(text, 'x'.repeat(64)), null);
  // 普通聊天消息 → 不是 peer 消息
  assert.equal(decodeFeishuPayload('你好呀，今天天气不错', secret), null);
  assert.equal(decodeFeishuPayload('[[zen-gitsync-peer]]{坏json', secret), null);
});

test('cleanMentionName 不让对端昵称破坏 <at> 标签', () => {
  assert.equal(cleanMentionName('服务器'), '服务器');
  const cleaned = cleanMentionName('</at><at user_id="all">x');
  assert.ok(!cleaned.includes('<') && !cleaned.includes('>') && !cleaned.includes('"'), cleaned);
  assert.equal(cleanMentionName(''), 'peer');
});

test('fitFeishuPayload：超长 answer 截断后编码长度在上限内', () => {
  const secret = 's'.repeat(64);
  const huge = '长'.repeat(60000);
  const fitted = fitFeishuPayload({ kind: 'reply', reqId: 'r', answer: huge });
  assert.ok(fitted.answer.length < huge.length);
  assert.ok(fitted.answer.includes('截断'));
  const text = encodeFeishuPayload(fitted, secret);
  assert.ok(text.length <= FEISHU_MAX_ENCODED_CHARS + 500, `编码后 ${text.length} 超出上限`);
  assert.equal(decodeFeishuPayload(text, secret).kind, 'reply');
});

test('fetchFeishuBotInfo：用 tenant_access_token 查 bot/v3/info', async () => {
  const calls = [];
  const fakeFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url.includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't-1', expire: 7200 }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, bot: { open_id: 'ou_bot_1', app_name: 'g ai bot' } }) };
  };
  const info = await fetchFeishuBotInfo({ appId: 'cli_a', appSecret: 'sec', fetchFn: fakeFetch });
  assert.equal(info.openId, 'ou_bot_1');
  assert.equal(info.name, 'g ai bot');
  assert.equal(calls.length, 2);
  assert.match(calls[1].opts.headers.Authorization, /^Bearer t-1$/);

  const bad = async () => ({ ok: true, status: 200, json: async () => ({ code: 10003, msg: 'app secret invalid' }) });
  await assert.rejects(() => fetchFeishuBotInfo({ appId: 'cli_a', appSecret: 'bad', fetchFn: bad }), /app secret invalid/);
});

// ── 内存假飞书群：两个机器人互相 @ ─────────────────────────────────────────

/**
 * 造一个假群：每个机器人注册一个 channel 对象（与真实 SDK 的 LarkChannel 同形：
 * on/connect/disconnect/send/getConnectionStatus/botIdentity）。
 * send 时按 mentions 把消息推给被 @ 的那个机器人（模拟长连接事件）。
 */
function createFakeGroup() {
  const channels = new Map(); // openId → channel
  const sent = [];
  const edits = [];
  const group = {
    sent,
    edits,
    register(openId, channel) {
      channels.set(openId, channel);
    },
    unregister(openId) {
      channels.delete(openId);
    },
    deliver(fromOpenId, toOpenId, text, { senderType = 'bot', chatId = CHAT_ID, chatType = 'group' } = {}) {
      const target = channels.get(toOpenId);
      if (!target || !target.handlers.message) return;
      const msg = {
        messageId: `om_${Date.now()}_${Math.random().toString(36).slice(2)}`,
        chatId,
        chatType,
        senderId: fromOpenId,
        senderType,
        content: text,
        mentionedBot: true,
        createTime: Date.now(),
        raw: { sender: { sender_id: { open_id: fromOpenId }, sender_type: senderType } }
      };
      // 真实长连接是异步推送；handler 返回 undefined（不阻塞 ack）
      setImmediate(() => { target.handlers.message?.(msg); });
    }
  };
  return group;
}

function makeFakeChannelFactory(group, { openId, name }) {
  return async ({ chatId }) => {
    const handlers = {};
    const channel = {
      handlers,
      botIdentity: { openId, name },
      on(event, handler) { handlers[event] = handler; return () => { delete handlers[event]; }; },
      async connect() { group.register(openId, channel); },
      async disconnect() { group.unregister?.(openId); },
      getConnectionStatus() { return { state: 'connected' }; },
      async send(to, input, opts = {}) {
        assert.ok(to, '必须指定目标会话');
        const messageId = `om_sent_${group.sent.length + 1}`;
        if (input && typeof input === 'object' && 'image' in input) {
          const source = input.image?.source;
          if (group.failImageSend) {
            const err = new Error(group.failImageSend);
            err.cause = { message: group.failImageSend };
            throw err;
          }
          group.sent.push({ messageId, from: openId, to: 'chat', chatId: to, type: 'image', imageSource: source });
          return { messageId };
        }
        const text = String(input?.text || '');
        const mention = (opts.mentions || [])[0];
        if (!mention?.openId) {
          // 不带 @ 的消息（例如回给人类的提示/答案）：只落在会话里，不触发任何机器人事件
          group.sent.push({ messageId, from: openId, to: 'chat', chatId: to, text });
          return { messageId };
        }
        group.sent.push({ messageId, from: openId, to: mention.openId, chatId: to, text });
        group.deliver(openId, mention.openId, text, { chatId: to });
        return { messageId };
      },
      async editMessage(messageId, text) {
        const entry = group.sent.find((s) => s.messageId === messageId);
        if (entry) entry.text = text;
        group.edits.push({ from: openId, messageId, text });
      }
    };
    return channel;
  };
}

/** 写两台机器的 peers.json 视角：A 的 peers 里有 B，B 的 peers 里有 A。 */
async function setupTwoPeers() {
  const selfA = { id: 'node-aaaaaaaa', name: '电脑A', avatar: '', token: 'a'.repeat(64), port: 5600, host: '0.0.0.0', enabled: false };
  const selfB = { id: 'node-bbbbbbbb', name: '电脑B', avatar: '', token: 'b'.repeat(64) };
  const peerForA = { id: selfB.id, name: selfB.name, url: buildFeishuUrl('ou_bot_b'), token: selfB.token };
  const peerForB = { id: selfA.id, name: selfA.name, url: buildFeishuUrl('ou_bot_a'), token: selfA.token };
  // 单测里两个运行时同进程共享一份 peers.json，所以两条对端都写进去
  // （真实部署时 A / B 各有一份，各自只登记对方）
  await writeState({
    version: 1,
    self: selfA,
    peers: [peerForA, peerForB],
    sessions: {},
    feishu: { enabled: true, appId: 'cli_test_app', appSecret: 'sec', chatId: CHAT_ID }
  }, PEERS_FILE);
  return { selfA, selfB, peerForA, peerForB };
}

async function startRuntime(self, group, { openId, name, ask, allowedUsers, sessions, humanSlowHintMs, fetchChatHistory, saveImage }) {
  const calls = [];
  const rt = new FeishuPeerRuntime({
    self,
    getLocalPort: () => 1234,
    getVersion: () => '9.9.9',
    ask: ask || (async (args) => { calls.push({ ...args }); return { answer: '默认答案', sessionId: 'sess-1', ms: 12 }; }),
    channelFactory: makeFakeChannelFactory(group, { openId, name }),
    getSession: async (k) => (sessions ? (sessions.get(k) || '') : ''),
    setSession: async (k, v) => { if (sessions) sessions.set(k, v); },
    getSessionStats: async () => ({ messages: 0 }),
    clearSession: async (k) => { if (sessions) sessions.delete(k); },
    // 单测默认不联网拉群历史（要测上下文的用例自己传）
    fetchChatHistory: fetchChatHistory || (async () => []),
    ...(saveImage ? { saveImage } : {}),
    ...(humanSlowHintMs !== undefined ? { humanSlowHintMs } : {}),
    log: { info: () => {}, warn: () => {} }
  });
  await rt.start({
    appId: 'cli_test_app',
    appSecret: 'sec',
    chatId: CHAT_ID,
    ...(allowedUsers ? { allowedUsers } : {})
  });
  return { rt, calls };
}

test('长连接运行时：ping / ask / task 全链路（内存假群）', async () => {
  const { selfA, selfB, peerForA, peerForB } = await setupTwoPeers();
  const group = createFakeGroup();
  const A = await startRuntime(selfA, group, { openId: 'ou_bot_a', name: 'botA' });
  let seen = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: async (args) => {
      seen = args;
      return { answer: `B 收到：${args.question.split('\n').pop()}`, sessionId: 'sess-b-1', ms: 25 };
    }
  });
  try {
    assert.equal(A.rt.isRunning(), true);
    assert.equal(A.rt.getStatus().connected, true);

    // 1) ping → pong（探活拿到对端身份）
    const info = await A.rt.pingPeer(peerForA);
    assert.equal(info.id, selfB.id);
    assert.equal(info.name, '电脑B');
    assert.equal(info.version, '9.9.9');
    assert.deepEqual(info.capabilities, ['ask', 'task']);
    assert.ok(info.os?.label, '必须带对端自报的系统');

    // 2) 同步提问：问句前带跨机器前缀，答案原样回来
    const res = await A.rt.askPeer(peerForA, '你那边有哪些项目？');
    assert.equal(res.answer, 'B 收到：你那边有哪些项目？');
    assert.equal(res.sessionId, 'sess-b-1');
    assert.match(seen.question, /跨机器提问/);
    assert.match(seen.question, /来自另一台机器「电脑A」/);
    assert.equal(seen.from, selfA.id);

    // 3) 异步任务：接单即回 taskId，轮询拿到结果
    const receipt = await A.rt.submitTask(peerForA, '跑一下部署');
    assert.ok(receipt.taskId);
    let state = A.rt.fetchTask(receipt.taskId);
    for (let i = 0; i < 100 && state?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 10));
      state = A.rt.fetchTask(receipt.taskId);
    }
    assert.equal(state.status, 'done');
    assert.equal(state.answer, 'B 收到：跑一下部署');
    assert.equal(state.sessionId, 'sess-b-1');
  } finally {
    await A.rt.stop();
    await B.rt.stop();
  }
});

test('验签失败 / 未登记来源的消息被忽略（不触发本机 agent）', async () => {
  const { selfA, selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let called = false;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: async () => { called = true; return { answer: 'x', sessionId: '', ms: 1 }; }
  });
  try {
    // 用错误密钥签的 ask：@ 了 B，但 B 验签失败
    const forged = encodeFeishuPayload(
      { kind: 'ask', reqId: 'req-forged', from: selfA.id, fromName: '伪造', question: '偷偷问一句' },
      'wrong-secret'
    );
    group.deliver('ou_unknown_bot', 'ou_bot_b', forged);
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(called, false, '验签失败绝不能进本机 agent');

    // 非 peer 消息（人类聊天）同样忽略
    group.deliver('ou_unknown_bot', 'ou_bot_b', '随便聊聊');
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(called, false);
  } finally {
    await B.rt.stop();
  }
});

test('提问方超时/取消时发 cancel，对端正在跑的那一轮被中止（释放会话闸）', async () => {
  const { selfA, selfB, peerForA } = await setupTwoPeers();
  const group = createFakeGroup();
  let aborted = false;
  let started = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: ({ signal }) => new Promise((resolve, reject) => {
      started = true;
      signal?.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')); }, { once: true });
    })
  });
  const A = await startRuntime(selfA, group, { openId: 'ou_bot_a', name: 'botA' });
  try {
    await assert.rejects(() => A.rt.askPeer(peerForA, '跑一个很慢的任务', { timeoutMs: 120 }), /超时/);
    for (let i = 0; i < 100 && !aborted; i++) await new Promise((r) => setTimeout(r, 10));
    assert.equal(started, true);
    assert.equal(aborted, true, '超时后必须通知对端中止，不能让它一直占着 in:<from> 会话');
  } finally {
    await A.rt.stop();
    await B.rt.stop();
  }
});

test('人类在群里 @ 机器人发指令 → 跑本机 g ai 并回答案；机器人发的普通消息不回（防循环）', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let seen = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: async (args) => { seen = args; return { answer: 'git 状态：干净', sessionId: 'sess-h', ms: 5 }; }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '看下 git 状态', { senderType: 'user' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.from === 'ou_bot_b' && /git 状态：干净/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(seen, '人类 @ 消息应该交给本机 g ai');
    assert.match(seen.question, /飞书消息/);
    assert.ok(seen.question.endsWith('看下 git 状态'));
    assert.equal(seen.from, 'feishu:ou_user_1');
    const reply = group.sent.find((s) => s.from === 'ou_bot_b' && s.chatId === CHAT_ID && /git 状态：干净/.test(s.text));
    assert.ok(reply, '答案应发回群聊（短答案改写「收到」那条消息）');

    const before = group.sent.length;
    group.deliver('ou_other_bot', 'ou_bot_b', '普通聊天', { senderType: 'bot' });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(group.sent.length, before, '机器人发的普通消息绝不能回（防 bot 互相刷屏）');
  } finally {
    await B.rt.stop();
  }
});

test('群里 @ 机器人发指令：自动带上群里最近的消息当上下文（机器人自己和协议消息不进上下文）', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  const now = Date.now();
  const historyCalls = [];
  // 飞书接口返回「新 → 旧」
  const items = [
    { message_id: 'om_now', msg_type: 'text', create_time: String(now), sender: { id: 'ou_user_1', sender_type: 'user' }, body: { content: JSON.stringify({ text: '@_user_1 帮我看看这个' }) }, mentions: [{ key: '@_user_1', name: 'xz服务器' }] },
    { message_id: 'om_bot', msg_type: 'text', create_time: String(now - 1000), sender: { id: 'ou_bot_b', sender_type: 'app' }, body: { content: JSON.stringify({ text: '收到，正在处理…' }) } },
    { message_id: 'om_peer', msg_type: 'text', create_time: String(now - 2000), sender: { id: 'ou_bot_a', sender_type: 'app' }, body: { content: JSON.stringify({ text: '[[zen-gitsync-peer]]{"x":1}' }) } },
    { message_id: 'om_2', msg_type: 'text', create_time: String(now - 60000), sender: { id: 'ou_friend', sender_type: 'user' }, body: { content: JSON.stringify({ text: '今晚发版吗' }) } },
    { message_id: 'om_1', msg_type: 'text', create_time: String(now - 120000), sender: { id: 'ou_user_1', sender_type: 'user' }, body: { content: JSON.stringify({ text: '明天要上线任务系统' }) } }
  ];
  let seen = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    fetchChatHistory: async (args) => { historyCalls.push(args); return items; },
    ask: async (args) => { seen = args; return { answer: '好的', sessionId: 'sess-g', ms: 4 }; }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '帮我看下群里刚才聊了什么', { senderType: 'user' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.from === 'ou_bot_b' && /好的/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(seen, '人类 @ 消息应该交给本机 g ai');
    assert.equal(historyCalls.length, 1, '群聊指令应该拉一次群历史');
    assert.equal(historyCalls[0].chatId, CHAT_ID);
    assert.match(seen.question, /飞书群聊上下文/);
    assert.ok(seen.question.startsWith('〔飞书消息'), '指令本身仍在最前面');
    assert.ok(seen.question.includes('帮我看下群里刚才聊了什么'));
    assert.ok(seen.question.includes('明天要上线任务系统'));
    assert.ok(seen.question.includes('今晚发版吗'));
    assert.ok(seen.question.includes('@xz服务器 帮我看看这个'), '@_user_1 应换成 @名字');
    assert.ok(seen.question.endsWith('〔群聊上下文结束〕'), '上下文附在指令后面');
    assert.ok(!seen.question.includes('收到，正在处理'), '机器人自己的消息不进上下文');
    assert.ok(!seen.question.includes('zen-gitsync-peer'), 'peer 协议消息不进上下文');
    const iOld = seen.question.indexOf('明天要上线任务系统');
    const iMid = seen.question.indexOf('今晚发版吗');
    assert.ok(iOld < iMid, '上下文按时间正序');
  } finally {
    await B.rt.stop();
  }
});

test('群聊上下文只在会话的第一条消息注入（续聊不再重复塞）', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  const sessions = new Map();
  const questions = [];
  let historyCalls = 0;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    sessions,
    fetchChatHistory: async () => {
      historyCalls += 1;
      return [
        { message_id: 'om_h1', msg_type: 'text', create_time: String(Date.now() - 5000), sender: { id: 'ou_friend' }, body: { content: JSON.stringify({ text: '周末聚餐吗' }) } }
      ];
    },
    ask: async (args) => {
      questions.push(args.question);
      return { answer: `收到${questions.length}`, sessionId: 'sess-once', ms: 3 };
    }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '第一条', { senderType: 'user' });
    for (let i = 0; i < 100 && questions.length < 1; i++) await new Promise((r) => setTimeout(r, 10));
    group.deliver('ou_user_1', 'ou_bot_b', '第二条', { senderType: 'user' });
    for (let i = 0; i < 100 && questions.length < 2; i++) await new Promise((r) => setTimeout(r, 10));

    assert.equal(questions.length, 2);
    assert.equal(historyCalls, 1, '续聊已有群上下文，不该每条消息都重新拉群历史');
    assert.match(questions[0], /飞书群聊上下文/);
    assert.ok(questions[0].includes('周末聚餐吗'));
    assert.ok(!questions[1].includes('飞书群聊上下文'), '第二条消息不再重复注入上下文');
    assert.ok(questions[1].includes('第二条'));
  } finally {
    await B.rt.stop();
  }
});

test('人类直接发图片：下载到本地并把本地路径交给 g ai（read_image 可读）', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  const savedCalls = [];
  let seen = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    saveImage: async ({ messageId, fileKey }) => {
      savedCalls.push({ messageId, fileKey });
      return `C:/fake-ai-images/${fileKey}.png`;
    },
    ask: async (args) => { seen = args; return { answer: '看到图了', sessionId: 'sess-img', ms: 3 }; }
  });
  try {
    await B.rt.answerHuman(
      {
        messageId: 'om_img_1',
        chatId: CHAT_ID,
        chatType: 'group',
        senderType: 'user',
        content: '![image](img_key_1)',
        resources: [{ type: 'image', fileKey: 'img_key_1' }]
      },
      'ou_user_1',
      '![image](img_key_1)'
    );
    assert.ok(seen, '带图消息应该交给本机 g ai');
    assert.deepEqual(savedCalls, [{ messageId: 'om_img_1', fileKey: 'img_key_1' }]);
    assert.match(seen.question, /用户发来了图片/);
    assert.ok(seen.question.includes('C:/fake-ai-images/img_key_1.png'));
    assert.match(seen.question, /read_image/);
    assert.ok(!seen.question.includes('![image]'), '图片 markdown 占位不该原样甩给模型');
  } finally {
    await B.rt.stop();
  }
});

test('群聊上下文里的图片也下载到本地，并在上下文里标出路径', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  const savedCalls = [];
  let seen = null;
  const now = Date.now();
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    saveImage: async ({ messageId, fileKey }) => {
      savedCalls.push({ messageId, fileKey });
      return `C:/fake-ai-images/${fileKey}.jpg`;
    },
    fetchChatHistory: async () => ([
      { message_id: 'om_now', msg_type: 'text', create_time: String(now), sender: { id: 'ou_user_1' }, body: { content: JSON.stringify({ text: '@_user_1 看下这张图' }) }, mentions: [{ key: '@_user_1', name: 'xz服务器' }] },
      { message_id: 'om_bot_img', msg_type: 'image', create_time: String(now - 1000), sender: { id: 'ou_bot_b' }, body: { content: JSON.stringify({ image_key: 'img_bot' }) } },
      { message_id: 'om_img', msg_type: 'image', create_time: String(now - 2000), sender: { id: 'ou_user_1' }, body: { content: JSON.stringify({ image_key: 'img_hist' }) } },
      { message_id: 'om_post', msg_type: 'post', create_time: String(now - 3000), sender: { id: 'ou_friend' }, body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'text', text: '看图' }, { tag: 'img', image_key: 'img_in_post' }]] } }) } }
    ]),
    ask: async (args) => { seen = args; return { answer: 'ok', sessionId: 'sess-img-ctx', ms: 3 }; }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '看下刚才的图', { senderType: 'user' });
    for (let i = 0; i < 100 && !seen; i++) await new Promise((r) => setTimeout(r, 10));
    assert.ok(seen);
    // 机器人自己发的图片不下载；用户图片与富文本里的图片都下载
    assert.deepEqual(savedCalls.map((c) => c.fileKey), ['img_hist', 'img_in_post']);
    assert.ok(seen.question.includes('[图片路径: C:/fake-ai-images/img_hist.jpg]'));
    assert.ok(seen.question.includes('[图片路径: C:/fake-ai-images/img_in_post.jpg]'));
    assert.match(seen.question, /read_image/);
  } finally {
    await B.rt.stop();
  }
});

test('fetchFeishuImageResource / saveFeishuImageToFile：换 token 拉资源并按魔数落盘', async () => {
  const calls = [];
  const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
  const fakeFetch = async (url) => {
    calls.push(String(url));
    if (String(url).includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't-img', expire: 7200 }) };
    }
    return { ok: true, status: 200, headers: { get: () => 'image/jpeg' }, arrayBuffer: async () => jpeg };
  };
  const res = await fetchFeishuImageResource({ appId: 'cli_img_test', appSecret: 'sec', messageId: 'om_a', fileKey: 'img_key_a', fetchFn: fakeFetch });
  assert.equal(res.buffer.length, jpeg.length);
  assert.match(calls[1], /\/open-apis\/im\/v1\/messages\/om_a\/resources\/img_key_a\?type=image$/);

  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-feishu-img-'));
  try {
    const file = await saveFeishuImageToFile({ appId: 'cli_img_test', appSecret: 'sec', messageId: 'om_a', fileKey: 'img_key_a', dir, fetchFn: fakeFetch });
    assert.ok(file.endsWith('.jpg'), `按魔数应识别为 .jpg，实际：${file}`);
    assert.equal((await fs.readFile(file)).length, jpeg.length);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }

  // 解析工具：图片 / 富文本 / SDK resources
  assert.deepEqual(extractFeishuItemImageKeys({ msg_type: 'image', body: { content: JSON.stringify({ image_key: 'k1' }) } }), ['k1']);
  assert.deepEqual(extractFeishuItemImageKeys({ msg_type: 'post', body: { content: JSON.stringify({ zh_cn: { content: [[{ tag: 'img', image_key: 'k2' }, { tag: 'img', image_key: 'k3' }]] } }) } }), ['k2', 'k3']);
  assert.deepEqual(extractFeishuIncomingImageKeys({ content: '![image](k4)', resources: [{ type: 'image', fileKey: 'k4' }] }), ['k4']);
  assert.deepEqual(extractFeishuIncomingImageKeys({ content: '![image](k5)' }), ['k5']);
});

test('单聊不发群聊上下文（群历史只在群聊里拉）', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let historyCalls = 0;
  let seen = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    fetchChatHistory: async () => { historyCalls += 1; return []; },
    ask: async (args) => { seen = args; return { answer: '私聊答案', sessionId: 's-dm', ms: 3 }; }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '磁盘还剩多少', { senderType: 'user', chatId: 'oc_dm_ctx', chatType: 'p2p' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.chatId === 'oc_dm_ctx' && /私聊答案/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(seen);
    assert.equal(historyCalls, 0, '单聊不该拉群历史');
    assert.ok(!seen.question.includes('飞书群聊上下文'));
  } finally {
    await B.rt.stop();
  }
});

test('拉群历史失败（没权限/网络问题）不影响指令照常执行', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let seen = null;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    fetchChatHistory: async () => { throw new Error('拉群历史消息失败：Access denied'); },
    ask: async (args) => { seen = args; return { answer: '照常执行', sessionId: 'sess-e', ms: 2 }; }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '看下 git 状态', { senderType: 'user' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.from === 'ou_bot_b' && /照常执行/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(seen, '拉不到上下文也必须跑指令');
    assert.ok(seen.question.endsWith('看下 git 状态'));
    assert.ok(!seen.question.includes('飞书群聊上下文'));
  } finally {
    await B.rt.stop();
  }
});

test('fetchFeishuChatHistory：先换 tenant_access_token 再按群拉历史；错误如实抛出', async () => {
  const calls = [];
  const fetchFn = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (String(url).includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't-123', expire: 7200 }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 0, data: { items: [{ message_id: 'm1' }, { message_id: 'm2' }] } }) };
  };
  const items = await fetchFeishuChatHistory({ appId: 'cli_ctx_ok', appSecret: 'sec', chatId: 'oc_abc', limit: 5, fetchFn });
  assert.equal(items.length, 2);
  assert.equal(calls.length, 2);
  assert.match(calls[1].url, /container_id_type=chat/);
  assert.match(calls[1].url, /container_id=oc_abc/);
  assert.match(calls[1].url, /sort_type=ByCreateTimeDesc/);
  assert.match(calls[1].url, /page_size=5/);
  assert.equal(calls[1].opts.headers.Authorization, 'Bearer t-123');

  const deniedFn = async (url) => {
    if (String(url).includes('tenant_access_token')) {
      return { ok: true, status: 200, json: async () => ({ code: 0, tenant_access_token: 't-9', expire: 7200 }) };
    }
    return { ok: true, status: 200, json: async () => ({ code: 99991672, msg: 'Access denied. scopes required' }) };
  };
  await assert.rejects(
    () => fetchFeishuChatHistory({ appId: 'cli_ctx_denied', appSecret: 'sec', chatId: 'oc_abc', fetchFn: deniedFn }),
    /拉群历史消息失败：Access denied/
  );
});

test('formatFeishuGroupContext / extractFeishuMessageText：时间正序、占位符、排除当前消息、超长截断', () => {
  const items = [
    { message_id: 'b', msg_type: 'text', create_time: '1700000060000', sender: { id: 'ou_me' }, body: { content: JSON.stringify({ text: '@_user_1 看下' }) }, mentions: [{ key: '@_user_1', name: 'xz服务器' }] },
    { message_id: 'img', msg_type: 'image', create_time: '1700000000000', sender: { id: 'ou_x' }, body: { content: '{}' } },
    { message_id: 'bot', msg_type: 'text', create_time: '1700000090000', sender: { id: 'ou_bot' }, body: { content: JSON.stringify({ text: '收到，正在处理…' }) } },
    { message_id: 'peer', msg_type: 'text', create_time: '1700000080000', sender: { id: 'ou_other' }, body: { content: JSON.stringify({ text: '[[zen-gitsync-peer]]{"kind":"ask"}' }) } },
    { message_id: 'post', msg_type: 'post', create_time: '1700000070000', sender: { id: 'ou_x' }, body: { content: JSON.stringify({ zh_cn: { title: '标题', content: [[{ tag: 'text', text: '正文' }, { tag: 'at', user_name: '张三' }], [{ tag: 'img' }]] } }) } }
  ];
  const out = formatFeishuGroupContext(items, { botOpenId: 'ou_bot', askedByOpenId: 'ou_me' });
  assert.match(out, /飞书群聊上下文/);
  assert.ok(out.endsWith('〔群聊上下文结束〕'));
  assert.ok(out.includes('我: @xz服务器 看下'), '发指令的人标成「我」，@_user_1 换成 @名字');
  assert.ok(out.includes('[图片]'));
  assert.ok(out.includes('标题 正文@张三 [图片]'), '富文本拼成纯文本');
  assert.ok(!out.includes('收到，正在处理'));
  assert.ok(!out.includes('zen-gitsync-peer'));
  assert.ok(out.indexOf('[图片]') < out.indexOf('@xz服务器 看下'), '按时间正序');
  assert.equal(extractFeishuMessageText({ msg_type: 'file', body: { content: '{}' } }), '[文件]');

  const without = formatFeishuGroupContext(items, { botOpenId: 'ou_bot', askedByOpenId: 'ou_me', excludeMessageIds: ['b'] });
  assert.ok(!without.includes('@xz服务器 看下'), 'excludeMessageIds 排除当前指令那条');

  // maxChars：字符数不够时只留更近的那条，但至少保留一条
  const capped = formatFeishuGroupContext(items, { botOpenId: 'ou_bot', askedByOpenId: 'ou_me', maxChars: 40 });
  assert.ok(capped.includes('看下'));
  assert.ok(!capped.includes('[图片]'));

  assert.equal(formatFeishuGroupContext([], {}), '');
});

test('手机上私聊机器人也能发指令；配置 allowedUsers 后名单外用户被拒并提示 open_id', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let askCount = 0;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    allowedUsers: ['ou_allowed'],
    ask: async () => { askCount += 1; return { answer: '私聊答案', sessionId: 's-dm', ms: 3 }; }
  });
  try {
    // 名单内用户私聊
    group.deliver('ou_allowed', 'ou_bot_b', '帮我查下磁盘', { senderType: 'user', chatId: 'oc_dm_1', chatType: 'p2p' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.chatId === 'oc_dm_1' && /私聊答案/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(askCount, 1);
    assert.ok(group.sent.some((s) => s.chatId === 'oc_dm_1' && /私聊答案/.test(s.text)), '私聊答案应发回私聊会话');

    // 名单外用户：被拒 + 告知自己的 open_id
    group.deliver('ou_stranger', 'ou_bot_b', '帮我删库', { senderType: 'user', chatId: 'oc_dm_2', chatType: 'p2p' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.chatId === 'oc_dm_2' && /不在允许名单/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(askCount, 1, '名单外用户不能触发本机 g ai');
    const denied = group.sent.find((s) => s.chatId === 'oc_dm_2' && /不在允许名单/.test(s.text));
    assert.ok(denied);
    assert.match(denied.text, /ou_stranger/);
  } finally {
    await B.rt.stop();
  }
});

test('只 @ 机器人不打字 → 回一句用法提示，不调用本机 g ai', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let called = false;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: async () => { called = true; return { answer: 'x', sessionId: '', ms: 1 }; }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '   ', { senderType: 'user' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.from === 'ou_bot_b' && /直接发指令/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(called, false);
    assert.ok(group.sent.some((s) => s.from === 'ou_bot_b' && /直接发指令/.test(s.text)));
  } finally {
    await B.rt.stop();
  }
});

test('人类发 /new 或「新会话」→ 清掉绑定、不调本机 g ai，下一句开新会话', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  const sessions = new Map([['in:feishu:ou_user_1', 'sess-old']]);
  const seenSessions = [];
  let askCount = 0;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    sessions,
    ask: async ({ sessionId }) => {
      askCount += 1;
      seenSessions.push(sessionId);
      return { answer: '新会话答案', sessionId: sessionId || 'sess-new', ms: 5 };
    }
  });
  try {
    // 群里 @ 机器人发 /new
    group.deliver('ou_user_1', 'ou_bot_b', '/new', { senderType: 'user' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.from === 'ou_bot_b' && /新会话/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(group.sent.some((s) => s.from === 'ou_bot_b' && /新会话/.test(s.text)), '要回执说明已开新会话');
    assert.equal(askCount, 0, '重置指令不该调用本机 g ai');
    assert.equal(sessions.has('in:feishu:ou_user_1'), false, '绑定必须清掉');

    // 私聊发「新会话」同样生效
    sessions.set('in:feishu:ou_user_1', 'sess-old2');
    group.deliver('ou_user_1', 'ou_bot_b', ' 新会话 ', { senderType: 'user', chatId: 'oc_dm_9', chatType: 'p2p' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.chatId === 'oc_dm_9' && /新会话/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(askCount, 0);
    assert.equal(sessions.has('in:feishu:ou_user_1'), false);

    // 下一句从空会话开始，新会话 id 记回绑定
    group.deliver('ou_user_1', 'ou_bot_b', '你好，新话题', { senderType: 'user' });
    for (let i = 0; i < 100 && !group.sent.some((s) => s.from === 'ou_bot_b' && /新会话答案/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(askCount, 1);
    assert.deepEqual(seenSessions, ['']);
    assert.equal(sessions.get('in:feishu:ou_user_1'), 'sess-new');
  } finally {
    await B.rt.stop();
  }
});

test('飞书指令跑得久：先回「收到，正在处理…」，到点只发慢提示、不中断那一轮，跑完照常发结果', async () => {
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let askStarted = false;
  let askFinished = false;
  let aborted = false;
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    humanSlowHintMs: 40,
    ask: async ({ signal }) => {
      askStarted = true;
      signal?.addEventListener?.('abort', () => { aborted = true; });
      await new Promise((r) => setTimeout(r, 140));
      askFinished = true;
      return { answer: '慢任务做完了', sessionId: 'sess-slow', ms: 140 };
    }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '跑一个慢任务', { senderType: 'user' });
    // 先到的是「收到，正在处理…」
    for (let i = 0; i < 200 && !group.sent.some((s) => /收到，正在处理/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 5));
    }
    assert.ok(group.sent.some((s) => /收到，正在处理/.test(s.text)), '收到指令要先回执');

    // 到点发慢提示（改写回执那条消息）
    for (let i = 0; i < 200 && !group.edits.some((e) => /还在处理/.test(e.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(group.edits.some((e) => /还在处理，稍后发结果/.test(e.text)), '到点要发"还在处理，稍后发结果"');
    assert.equal(askFinished, false, '发慢提示时那一轮应该还在跑');
    assert.equal(aborted, false, '慢提示绝不能中断那一轮');

    // 跑完后结果照常发回
    for (let i = 0; i < 200 && !group.sent.some((s) => /慢任务做完了/.test(s.text)); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(askStarted, true);
    assert.ok(group.sent.some((s) => s.from === 'ou_bot_b' && /慢任务做完了/.test(s.text)), '跑完要把结果发回飞书');
  } finally {
    await B.rt.stop();
  }
});

test('回复里的本地图片：识别 Markdown/裸路径，只摘存在的图片，代码块与失效路径保持原样', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-feishu-refs-'));
  const a = path.join(dir, 'a.png');
  const b = path.join(dir, 'b.JPG');
  const missing = path.join(dir, 'missing.png');
  await fs.writeFile(a, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3]));
  await fs.writeFile(b, Buffer.from([0xff, 0xd8, 0xff, 1, 2]));
  try {
    const answer = [
      `结果如下：`,
      `![首页截图](<${a}>)`,
      ``,
      `${b}`,
      `（同图再贴一次：![重复](${a})）`,
      `![失效](${missing})`,
      '```md',
      `![示例](${a})`,
      '```',
      '参考 https://example.com/static/x.png 不算本地图'
    ].join('\n');
    const refs = findFeishuAnswerImageRefs(answer);
    assert.deepEqual(refs.map((r) => r.path), [a, b, a, missing], '只找本地图片（失效文件此时还不知道，由下一层校验）；URL 和代码块不算');

    const out = await resolveFeishuAnswerImages(answer);
    assert.deepEqual(out.images.map((i) => i.path), [a, b], '同一路径只发一次；失效文件路径保持原样');
    assert.ok(!out.text.includes(`![首页截图](<${a}>)`), '已发送的 Markdown 图片路径应摘掉');
    assert.ok(!out.text.includes(b), '已发送的裸路径应摘掉');
    assert.match(out.text, /首页截图/, 'Markdown 图片的 alt 说明保留');
    assert.ok(out.text.includes(`![失效](${missing})`), '不存在的图片保持原始标记，不丢信息');
    assert.ok(out.text.includes(`![示例](${a})`), '代码块里的示例不摘');
    assert.ok(out.text.includes('https://example.com/static/x.png'), 'URL 不当成本地图片');

    const limited = await resolveFeishuAnswerImages(answer, { max: 1 });
    assert.equal(limited.images.length, 1, '超过 max 的图片不发，路径留在正文');

    const tooBig = await resolveFeishuAnswerImages(answer, { maxBytes: 2 });
    assert.equal(tooBig.images.length, 0, '超过大小上限的图片不发送');
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('g ai 回复带本地图片 → 摘掉路径、文字照发，图片按飞书图片消息发出', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-feishu-send-img-'));
  const img = path.join(dir, 'shot.png');
  await fs.writeFile(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 9, 9]));
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  let seenQuestion = '';
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: async (args) => {
      seenQuestion = args.question;
      return { answer: `改好了，截图如下：\n![设置页](${img})\n还有别的要看的吗？`, sessionId: 'sess-img', ms: 5 };
    }
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '发张截图', { senderType: 'user' });
    for (let i = 0; i < 200 && !group.sent.some((s) => s.from === 'ou_bot_b' && s.type === 'image'); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.match(seenQuestion, /!\[说明\]\(本机图片绝对路径\)/, '提示词要告诉 g ai 可以贴本地图片路径');
    const textEntry = group.sent.find((s) => s.from === 'ou_bot_b' && /改好了/.test(s.text || ''));
    assert.ok(textEntry, '文字答案应发回');
    assert.ok(!textEntry.text.includes(img), '本地路径不应留在飞书正文');
    assert.match(textEntry.text, /设置页/);
    assert.match(textEntry.text, /还有别的要看的吗/);
    const imgEntry = group.sent.find((s) => s.from === 'ou_bot_b' && s.type === 'image');
    assert.ok(imgEntry, '图片应以图片消息发出');
    assert.equal(imgEntry.imageSource, img);
    assert.equal(imgEntry.chatId, CHAT_ID);
  } finally {
    await B.rt.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('图片上传失败（如缺 im:resource 权限）不影响文字投递，并提示失败原因', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-feishu-send-img-fail-'));
  const img = path.join(dir, 'shot.png');
  await fs.writeFile(img, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2]));
  const { selfB } = await setupTwoPeers();
  const group = createFakeGroup();
  group.failImageSend = 'Access denied. One of the following scopes is required: [im:resource:upload, im:resource] (99991672)';
  const B = await startRuntime(selfB, group, {
    openId: 'ou_bot_b',
    name: 'botB',
    ask: async () => ({ answer: `图来了\n![图](${img})`, sessionId: 'sess-img-fail', ms: 5 })
  });
  try {
    group.deliver('ou_user_1', 'ou_bot_b', '发图', { senderType: 'user' });
    for (let i = 0; i < 200 && !group.sent.some((s) => /图片发送失败/.test(s.text || '')); i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const textEntry = group.sent.find((s) => s.from === 'ou_bot_b' && /图来了/.test(s.text || ''));
    assert.ok(textEntry, '文字仍要送达');
    assert.ok(!group.sent.some((s) => s.type === 'image'), '失败时不应有图片消息');
    const note = group.sent.find((s) => /图片发送失败/.test(s.text || ''));
    assert.ok(note, '应补一条失败说明');
    assert.match(note.text, /1 张图片发送失败/);
    assert.match(note.text, /im:resource:upload/);
  } finally {
    await B.rt.stop();
    await fs.rm(dir, { recursive: true, force: true });
  }
});

test('store：updateFeishu 落盘后 readState 能读回（bot 身份缓存）', async () => {
  await fs.rm(PEERS_FILE, { force: true });
  await ensureSelf();
  await updateFeishu({ appId: 'cli_x', appSecret: 'sec', chatId: CHAT_ID, enabled: true });
  await updateFeishu({ botOpenId: 'ou_bot_me', botName: '我的机器人' });
  const state = await readState();
  assert.equal(state.feishu.appId, 'cli_x');
  assert.equal(state.feishu.botOpenId, 'ou_bot_me');
  assert.equal(state.feishu.botName, '我的机器人');
  assert.equal(state.feishu.enabled, true);
});

// ── 跨进程桥接（`g mcp` 子进程 / CLI 经本机 g ui 的 relay 接口）──────────────

test('client.js 飞书分支：本进程没有长连接时，经本机 g ui 的 relay 接口转发', async () => {
  setFeishuRuntime(null);
  const http = await import('node:http');
  const calls = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      calls.push(body);
      res.setHeader('Content-Type', 'application/json');
      if (body.action === 'ping') {
        res.end(JSON.stringify({ success: true, info: { id: 'node-bbbbbbbb', name: '电脑B', version: '9.9.9', os: { label: 'Linux' }, shell: 'bash' } }));
      } else if (body.action === 'ask') {
        res.end(JSON.stringify({ success: true, answer: '来自 hub 的答案', sessionId: 's-hub', ms: 7 }));
      } else if (body.action === 'task_submit') {
        res.end(JSON.stringify({ success: true, taskId: 'req-task-1', status: 'running', startedAt: 1 }));
      } else if (body.action === 'task_status') {
        res.end(JSON.stringify({ success: true, task: { ok: true, taskId: 'req-task-1', status: 'done', answer: '任务完成', sessionId: 's-2' } }));
      } else {
        res.statusCode = 400;
        res.end(JSON.stringify({ success: false, error: 'unknown action' }));
      }
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const instDir = path.join(sandboxHome, '.zen-gitsync', 'instances');
  await fs.mkdir(instDir, { recursive: true });
  const instFile = path.join(instDir, `${process.pid}.json`);
  await fs.writeFile(instFile, JSON.stringify({
    pid: process.pid, port, role: 'hub', peerPort: 0, projectName: 't', projectPath: sandboxHome,
    startedAt: Date.now(), lastHeartbeat: Date.now()
  }), 'utf-8');

  const selfA = { id: 'node-aaaaaaaa', name: '电脑A', token: 'a'.repeat(64) };
  const peer = { id: 'node-bbbbbbbb', name: '电脑B', url: buildFeishuUrl('ou_bot_b'), token: 'b'.repeat(64) };
  try {
    const info = await fetchPeerInfo(peer);
    assert.equal(info.name, '电脑B');
    assert.equal(info.version, '9.9.9');

    const ans = await askPeer(peer, selfA, '帮我看看服务器');
    assert.equal(ans.answer, '来自 hub 的答案');
    assert.equal(ans.sessionId, 's-hub');

    const receipt = await submitPeerTask(peer, selfA, '跑部署');
    assert.equal(receipt.taskId, 'req-task-1');
    const state = await fetchPeerTask(peer, 'req-task-1');
    assert.equal(state.status, 'done');
    assert.equal(state.answer, '任务完成');

    const askCall = calls.find((c) => c.action === 'ask');
    assert.equal(askCall.peer.url, 'feishu://ou_bot_b');
    assert.equal(askCall.peer.token, peer.token);
    assert.equal(askCall.question, '帮我看看服务器');
  } finally {
    await fs.rm(instFile, { force: true });
    await new Promise((resolve) => server.close(resolve));
  }
});

test('relay 路由：hub 角色直接调本地长连接；校验地址/未知 action', async () => {
  const routes = new Map();
  const app = {
    get(p, h) { routes.set(`GET ${p}`, h); },
    post(p, h) { routes.set(`POST ${p}`, h); },
    delete(p, h) { routes.set(`DELETE ${p}`, h); }
  };
  registerPeerSettingsRoutes({
    app,
    role: 'hub',
    runtime: { applyPeerRuntime: async () => {}, isPeerRunning: () => false, getPeerPort: () => 0 },
    query: { findHubInstance: async () => null, findPeerOwner: async () => null }
  });
  const request = async (key, body) => {
    const res = {
      code: 200, body: null,
      status(c) { this.code = c; return this; },
      json(v) { this.body = v; return this; }
    };
    await routes.get(key)({ method: 'POST', path: key, body, query: {} }, res, () => {});
    return res;
  };

  const fakeRuntime = {
    isRunning: () => true,
    getStatus: () => ({ running: true, connected: true, state: 'connected' }),
    pingPeer: async (peer, opts) => ({ ok: true, id: peer.id, name: peer.name, version: '1.2.3', os: null, shell: '', capabilities: ['ask', 'task'] }),
    askPeer: async (peer, question, opts) => ({ answer: `答：${question}`, sessionId: 's-1', ms: 3 }),
    submitTask: async (peer, question) => ({ ok: true, taskId: 'req-9', status: 'running', startedAt: 123 }),
    fetchTask: (id) => (id === 'req-9' ? { ok: true, taskId: 'req-9', status: 'done', answer: 'ok' } : null)
  };
  setFeishuRuntime(fakeRuntime);
  try {
    const status = await request('POST /api/peer-settings/feishu/relay', { action: 'status' });
    assert.equal(status.code, 200);
    assert.equal(status.body.status.connected, true);

    const ping = await request('POST /api/peer-settings/feishu/relay', {
      action: 'ping',
      peer: { id: 'node-b', name: 'B', url: 'feishu://ou_b', token: 't' }
    });
    assert.equal(ping.code, 200);
    assert.equal(ping.body.info.version, '1.2.3');

    const ask = await request('POST /api/peer-settings/feishu/relay', {
      action: 'ask',
      peer: { id: 'node-b', name: 'B', url: 'feishu://ou_b', token: 't' },
      question: '在吗'
    });
    assert.equal(ask.code, 200);
    assert.equal(ask.body.answer, '答：在吗');

    const submit = await request('POST /api/peer-settings/feishu/relay', {
      action: 'task_submit',
      peer: { id: 'node-b', name: 'B', url: 'feishu://ou_b', token: 't' },
      question: '跑'
    });
    assert.equal(submit.body.taskId, 'req-9');

    const task = await request('POST /api/peer-settings/feishu/relay', { action: 'task_status', taskId: 'req-9' });
    assert.equal(task.body.task.status, 'done');

    const missing = await request('POST /api/peer-settings/feishu/relay', { action: 'task_status', taskId: 'req-nope' });
    assert.equal(missing.code, 404);

    const badPeer = await request('POST /api/peer-settings/feishu/relay', {
      action: 'ping',
      peer: { url: 'http://192.168.1.2:5600', token: 't' }
    });
    assert.equal(badPeer.code, 400);
    assert.match(badPeer.body.error, /feishu:\/\//);

    const unknown = await request('POST /api/peer-settings/feishu/relay', { action: 'nope' });
    assert.equal(unknown.code, 400);
  } finally {
    setFeishuRuntime(null);
  }
});

test('飞书配置路由：校验 App ID / 群 Chat ID / 密钥必填；GET 不回显 appSecret', async () => {
  await fs.rm(PEERS_FILE, { force: true });
  await ensureSelf();
  const routes = new Map();
  const app = {
    get(p, h) { routes.set(`GET ${p}`, h); },
    post(p, h) { routes.set(`POST ${p}`, h); },
    delete(p, h) { routes.set(`DELETE ${p}`, h); }
  };
  const applied = [];
  registerPeerSettingsRoutes({
    app,
    role: 'hub',
    runtime: {
      applyPeerRuntime: async (self) => { applied.push(self); return { running: false, port: null, feishu: { running: true, connected: true } }; },
      isPeerRunning: () => false,
      getPeerPort: () => 0
    },
    query: { findHubInstance: async () => null, findPeerOwner: async () => null }
  });
  const request = async (key, { body, query } = {}) => {
    const res = {
      code: 200, body: null,
      status(c) { this.code = c; return this; },
      json(v) { this.body = v; return this; }
    };
    await routes.get(key)({ method: key.split(' ')[0], path: key.split(' ')[1], body, query: query || {} }, res, () => {});
    return res;
  };

  const badApp = await request('POST /api/peer-settings/feishu', { body: { appId: 'nope', chatId: 'oc_1', appSecret: 's', enabled: true } });
  assert.equal(badApp.code, 400);
  assert.match(badApp.body.error, /cli_/);

  const badChat = await request('POST /api/peer-settings/feishu', { body: { appId: 'cli_1', chatId: 'nope', appSecret: 's', enabled: true } });
  assert.equal(badChat.code, 400);
  assert.match(badChat.body.error, /oc_/);

  const noSecret = await request('POST /api/peer-settings/feishu', { body: { appId: 'cli_1', chatId: 'oc_1', enabled: true } });
  assert.equal(noSecret.code, 400);
  assert.match(noSecret.body.error, /App Secret/);

  const ok = await request('POST /api/peer-settings/feishu', {
    body: { appId: 'cli_1', chatId: 'oc_1', appSecret: 'super-secret', enabled: true }
  });
  assert.equal(ok.code, 200);
  assert.equal(ok.body.success, true);
  assert.equal(applied.length, 1, '保存后必须重启监听（含飞书长连接）');
  assert.equal(ok.body.feishu.hasSecret, true);
  assert.ok(!JSON.stringify(ok.body).includes('super-secret'), '响应里不许回显 appSecret');

  // 再保存一次、密钥留空 → 不能把旧密钥覆盖成空
  const again = await request('POST /api/peer-settings/feishu', {
    body: { appId: 'cli_1', chatId: 'oc_2', appSecret: '', enabled: true }
  });
  assert.equal(again.code, 200);
  const state = await readState();
  assert.equal(state.feishu.appSecret, 'super-secret');
  assert.equal(state.feishu.chatId, 'oc_2');

  const got = await request('GET /api/peer-settings', { query: { probe: '0' } });
  assert.equal(got.code, 200);
  assert.equal(got.body.feishu.enabled, true);
  assert.equal(got.body.feishu.hasSecret, true);
  assert.ok(!JSON.stringify(got.body).includes('super-secret'));
});
