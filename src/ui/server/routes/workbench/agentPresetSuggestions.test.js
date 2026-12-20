import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// agentSessionStore 在模块加载时按 homedir 求会话目录：测试里指到沙箱，别碰真实会话
const SANDBOX = mkdtempSync(path.join(os.tmpdir(), 'zen-agent-suggestions-'));
process.env.USERPROFILE = SANDBOX;
process.env.HOME = SANDBOX;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const {
  buildSuggestionsPrompt,
  validateSuggestions,
  collectRecentConversationFacts,
  registerAgentPresetSuggestionRoutes,
} = await import('./agentPresetSuggestions.js');

const WORKSPACES = [
  { path: 'D:\\ws\\zen-gitsync', name: 'zen-gitsync', iconUrl: '/api/workbench/project-icon?path=x' },
  { path: 'D:\\ws\\blog', name: 'blog', iconUrl: null },
];

test('buildSuggestionsPrompt 带上最近对话与可用文件空间，并要求输出带 workspace 的 JSON', () => {
  const zh = buildSuggestionsPrompt({
    conversations: [{ title: '修登录页', updatedAt: '2026-12-20T01:00:00Z', fileSpace: 'D:\\ws\\blog', lastUser: '首页白屏', lastAssistant: '准备复测' }],
    workspaces: WORKSPACES,
    locale: 'zh',
  });
  assert.match(zh, /修登录页/);
  assert.match(zh, /首页白屏/);
  assert.match(zh, /zen-gitsync —— D:\\ws\\zen-gitsync/);
  assert.match(zh, /"workspace"/);
  assert.match(zh, /绝不编造路径/);

  const en = buildSuggestionsPrompt({ conversations: [], workspaces: WORKSPACES, locale: 'en' });
  assert.match(en, /Available file spaces/);
  assert.match(en, /exact path from the available list/);
});

test('validateSuggestions：按路径 / 名字命中候选，丢掉无效工作空间、空条目与重复建议', () => {
  const raw = {
    suggestions: [
      { label: '继续修登录', prompt: '修登录页白屏', workspace: 'd:/ws/zen-gitsync/' },
      { label: '按名字命中', prompt: '给博客补测试', workspace: 'blog' },
      { label: '编造的目录', prompt: '不该出现', workspace: 'D:\\ws\\not-exist' },
      { label: '重复建议', prompt: '修登录页白屏', workspace: 'D:\\ws\\zen-gitsync' },
      { label: '', prompt: '空标题被丢', workspace: 'D:\\ws\\zen-gitsync' },
      { label: '没有空间', prompt: '缺 workspace 被丢' },
    ],
  };
  const out = validateSuggestions(raw, WORKSPACES, 'zh');
  assert.equal(out.length, 2);
  assert.deepEqual(out[0], {
    id: 'ai-1',
    label: '继续修登录',
    prompt: '修登录页白屏',
    fileSpace: {
      value: 'D:\\ws\\zen-gitsync',
      label: 'zen-gitsync',
      title: 'D:\\ws\\zen-gitsync',
      icon: '/api/workbench/project-icon?path=x',
    },
  });
  assert.equal(out[1].fileSpace.value, 'D:\\ws\\blog');
  assert.equal('icon' in out[1].fileSpace, false);
});

test('validateSuggestions：接受裸数组；全无有效工作空间时返回空数组', () => {
  const out = validateSuggestions([{ label: 'A', prompt: 'do A', workspace: 'D:\\ws\\blog' }], WORKSPACES, 'zh');
  assert.equal(out.length, 1);
  assert.equal(out[0].label, 'A');
  assert.deepEqual(validateSuggestions({ suggestions: [{ label: 'A', prompt: 'x', workspace: 'nope' }] }, WORKSPACES), []);
  assert.deepEqual(validateSuggestions(null, WORKSPACES), []);
});

test('collectRecentConversationFacts：跳过 peer、按时间倒序，提取最后一条用户与助手文本', async () => {
  const metas = [
    { sessionId: 's1', title: '旧会话', source: 'web', updatedAt: '2026-12-19T00:00:00Z', messageCount: 2 },
    { sessionId: 's2', title: '新会话', source: 'web', updatedAt: '2026-12-20T00:00:00Z', messageCount: 3, fileSpace: 'D:\\ws\\blog' },
    { sessionId: 's3', title: '远端', source: 'peer', updatedAt: '2026-12-21T00:00:00Z', messageCount: 4 },
  ];
  const sessions = {
    s1: { messages: [{ role: 'user', content: '旧问题' }, { role: 'assistant', content: '旧回答' }] },
    s2: {
      messages: [
        { role: 'user', content: '先说第一句' },
        { role: 'assistant', content: [{ type: 'text', text: '中间回答' }] },
        { role: 'user', content: [{ type: 'text', text: '最新问题\n换行' }] },
        { role: 'assistant', content: '最新回答' },
      ],
    },
  };
  const facts = await collectRecentConversationFacts(metas, { readSession: async (id) => sessions[id] });
  assert.equal(facts.length, 2);
  assert.equal(facts[0].title, '新会话');
  assert.equal(facts[0].lastUser, '最新问题 换行');
  assert.equal(facts[0].lastAssistant, '最新回答');
  assert.equal(facts[0].fileSpace, 'D:\\ws\\blog');
  assert.equal(facts[1].title, '旧会话');
  assert.equal(facts[1].lastAssistant, '旧回答');
});

test('POST /api/agent/preset-suggestions：注入候选与模型结果，返回带 fileSpace 的建议', async () => {
  let handler
  const app = {
    post(route, _mw, fn) { if (route === '/api/agent/preset-suggestions') handler = fn; },
  };
  registerAgentPresetSuggestionRoutes({
    app,
    configManager: {},
    getCurrentProjectPath: () => 'D:\\ws\\zen-gitsync',
    deps: {
      listMeta: async () => [
        { sessionId: 's1', title: '最近聊登录页', source: 'web', updatedAt: '2026-12-20T01:00:00Z', messageCount: 2 },
      ],
      readSession: async () => ({
        messages: [{ role: 'user', content: '首页白屏了' }, { role: 'assistant', content: '先看控制台报错' }],
      }),
      workspaces: WORKSPACES,
      chain: [{ baseURL: 'http://model.local/v1', model: 'fake-model', name: 'Fake', apiKey: '' }],
      callLlmJson: async () => ({
        suggestions: [
          { label: '复测登录页', prompt: '修完再复测登录页白屏', workspace: 'D:\\ws\\zen-gitsync' },
          { label: '胡编', prompt: '不该出现', workspace: 'E:\\nope' },
        ],
      }),
    },
  });

  let payload
  const res = {
    setHeader() {},
    status() { return this; },
    json(v) { payload = v; return v; },
  };
  await handler({ body: { locale: 'zh' }, headers: {} }, res);
  assert.equal(payload.success, true);
  assert.equal(payload.suggestions.length, 1);
  assert.equal(payload.suggestions[0].fileSpace.value, 'D:\\ws\\zen-gitsync');
});
