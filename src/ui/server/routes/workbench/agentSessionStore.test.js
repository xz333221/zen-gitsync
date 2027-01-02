import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, mkdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// 落盘目录在模块加载时由 os.homedir() 求值，必须在 import 前把 HOME 指到临时沙箱
const SANDBOX = mkdtempSync(path.join(os.tmpdir(), 'zen-session-store-'));
process.env.USERPROFILE = SANDBOX;
process.env.HOME = SANDBOX;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const store = await import('./agentSessionStore.js');
const { extractInboundBodyTitle, agentSessionStore, AGENT_SESSIONS_DIR_FIXED } = store;

mkdirSync(AGENT_SESSIONS_DIR_FIXED, { recursive: true });

const FEISHU_PREFIX = '〔飞书消息 · 用户正在飞书上给你发指令（可能来自手机），你在这台机器上直接执行/回答；'
  + '回复会原样发回飞书聊天，请尽量简洁、适合手机阅读。〕';
const PEER_PREFIX = '〔跨机器提问 · 来自另一台机器「七彩虹的agent」(Windows 11 (win32/x64)),不是你本机 · 你这台是 macOS〕';

test('extractInboundBodyTitle：取闭合 〕 后的正文并压成单行', () => {
  assert.equal(
    extractInboundBodyTitle(`${FEISHU_PREFIX}\n请回复一句话：现在能收到飞书消息吗`),
    '请回复一句话：现在能收到飞书消息吗'
  );
  assert.equal(
    extractInboundBodyTitle(`${PEER_PREFIX}\n  继续刚才\n  game.flowdash.cn 的发布检查  `),
    '继续刚才 game.flowdash.cn 的发布检查'
  );
});

test('extractInboundBodyTitle：非入站前缀 / 无闭合 〕 / 剥完为空 → 返回空串（不猜）', () => {
  assert.equal(extractInboundBodyTitle('普通标题'), '');
  assert.equal(extractInboundBodyTitle('〔飞书消息 · 用户正在飞书上给你发指令…'), '');
  assert.equal(extractInboundBodyTitle(`${PEER_PREFIX}\n   `), '');
  assert.equal(extractInboundBodyTitle(''), '');
});

test('extractInboundBodyTitle：超长正文截断到 40 字 + …', () => {
  const longText = '长'.repeat(60);
  const got = extractInboundBodyTitle(`${FEISHU_PREFIX}\n${longText}`);
  assert.equal(got, '长'.repeat(40) + '…');
});

test('listMeta：存量被截断的飞书/跨机器标题附带 cleanTitle，原 title 保持不变（前缀与机器名仍可搜/分类）', async () => {
  const feishuTitle = FEISHU_PREFIX.slice(0, 40) + '…';
  const peerTitle = PEER_PREFIX.slice(0, 40) + '…';
  writeFileSync(path.join(AGENT_SESSIONS_DIR_FIXED, 'ag-test-feishu.json'), JSON.stringify({
    sessionId: 'ag-test-feishu',
    title: feishuTitle,
    source: 'peer',
    updatedAt: '2027-01-01T10:00:00.000Z',
    messages: [
      { role: 'user', content: `${FEISHU_PREFIX}\n帮我看下今天的 git 提交` },
      { role: 'assistant', content: '好的' },
    ],
  }));
  writeFileSync(path.join(AGENT_SESSIONS_DIR_FIXED, 'ag-test-peer.json'), JSON.stringify({
    sessionId: 'ag-test-peer',
    title: peerTitle,
    source: 'peer',
    updatedAt: '2027-01-01T09:00:00.000Z',
    messages: [
      { role: 'system', content: '系统提示' },
      { role: 'user', content: [{ type: 'text', text: `${PEER_PREFIX}\n检查下服务器磁盘` }] },
    ],
  }));
  writeFileSync(path.join(AGENT_SESSIONS_DIR_FIXED, 'ag-test-local.json'), JSON.stringify({
    sessionId: 'ag-test-local',
    title: '请列出当前项目的目录结构',
    source: 'web',
    updatedAt: '2027-01-01T08:00:00.000Z',
    messages: [{ role: 'user', content: '请列出当前项目的目录结构' }],
  }));
  // 用户手动重命名过的入站会话：title 不再是系统前缀 → 不强行加 cleanTitle 覆盖用户命名
  writeFileSync(path.join(AGENT_SESSIONS_DIR_FIXED, 'ag-test-renamed.json'), JSON.stringify({
    sessionId: 'ag-test-renamed',
    title: '飞书日常沟通',
    source: 'peer',
    updatedAt: '2027-01-01T07:00:00.000Z',
    messages: [{ role: 'user', content: `${FEISHU_PREFIX}\n帮我看下今天的 git 提交` }],
  }));

  const rows = await agentSessionStore.listMeta();
  const byId = new Map(rows.map(r => [r.sessionId, r]));

  assert.equal(byId.get('ag-test-feishu').title, feishuTitle, '原 title 必须保留，供飞书分类与图标识别');
  assert.equal(byId.get('ag-test-feishu').cleanTitle, '帮我看下今天的 git 提交');

  assert.equal(byId.get('ag-test-peer').title, peerTitle, '原 title 保留机器名，可搜机器名');
  assert.equal(byId.get('ag-test-peer').cleanTitle, '检查下服务器磁盘');

  assert.equal(byId.get('ag-test-local').title, '请列出当前项目的目录结构');
  assert.equal(byId.get('ag-test-local').cleanTitle, undefined);

  assert.equal(byId.get('ag-test-renamed').title, '飞书日常沟通');
  assert.equal(byId.get('ag-test-renamed').cleanTitle, undefined);
});

test('autoTitle 普通本地会话标题行为不变（回归）', () => {
  assert.equal(
    agentSessionStore.autoTitle([{ role: 'user', content: '请列出当前项目的目录结构\n第二行' }]),
    '请列出当前项目的目录结构'
  );
});
