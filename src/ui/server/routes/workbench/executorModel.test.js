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
// 派发模型优先级（任务显式指定 > 执行器在派发设置里配的模型 > 跟随 CLI 自带模型）的纯函数测试。
// 守的口径：非法 / 不存在的模型名一律忽略回落，不抛错；配置读不出来也不抛错。
// 「没配 = FOLLOW_OWN_MODEL」：执行时不注入模型中心网关，CLI 用自己登录态（CodeBuddy 走积分）。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveExecutorModel } from './executorModel.js';
import { FOLLOW_OWN_MODEL } from './executorGateway.js';

const MODELS = [
  { id: 'm1', name: 'Model One', model: 'gpt-one', baseURL: 'https://a.example/v1', apiKey: 'k1' },
  { id: 'm2', name: 'Model Two', model: 'gpt-two', baseURL: 'https://b.example/v1', apiKey: 'k2' },
  { id: 'm3', name: 'Model Three', model: 'gpt-three', baseURL: 'https://c.example/v1', apiKey: 'k3' },
];

/** 假 configManager：同时提供 readRawConfigFile / loadConfig */
function makeConfigManager(cfg, overrides = {}) {
  return {
    readRawConfigFile: async () => cfg,
    loadConfig: async () => cfg,
    ...overrides,
  };
}

test('显式指定 > 执行器配置：两者都合法时用显式指定的那个', async () => {
  const cfg = { models: MODELS, ui: { dispatchExecutorModels: { opencode: 'gpt-two' } } };
  const res = await resolveExecutorModel({
    explicit: 'gpt-one',
    executor: 'opencode',
    configManager: makeConfigManager(cfg),
  });
  assert.deepEqual(res, { model: 'gpt-one', source: 'explicit' });
});

test('未显式指定：按本次执行器 id 取派发设置里配的模型', async () => {
  const cfg = {
    models: MODELS,
    ui: { dispatchExecutorModels: { opencode: 'gpt-two', claude: 'gpt-three' } },
  };
  const opencode = await resolveExecutorModel({ executor: 'opencode', configManager: makeConfigManager(cfg) });
  assert.deepEqual(opencode, { model: 'gpt-two', source: 'executor' });

  const claude = await resolveExecutorModel({ executor: 'claude', configManager: makeConfigManager(cfg) });
  assert.deepEqual(claude, { model: 'gpt-three', source: 'executor' });
});

test('显式值非法：忽略并回落到该执行器配置的模型', async () => {
  const cfg = { models: MODELS, ui: { dispatchExecutorModels: { opencode: 'gpt-two' } } };
  const res = await resolveExecutorModel({
    explicit: 'not-configured',
    executor: 'opencode',
    configManager: makeConfigManager(cfg),
  });
  assert.deepEqual(res, { model: 'gpt-two', source: 'executor' });
});

test('执行器没配 / 配了空串 / 配的模型名不存在：回落到默认模型（空串），不报错', async () => {
  for (const map of [
    undefined,
    {},
    { opencode: '' },
    { opencode: '   ' },
    { opencode: 'not-configured' },
    { opencode: 123 },
    { opencode: null },
  ]) {
    const cfg = { models: MODELS, ui: { dispatchExecutorModels: map } };
    const res = await resolveExecutorModel({ executor: 'opencode', configManager: makeConfigManager(cfg) });
    assert.deepEqual(res, { model: FOLLOW_OWN_MODEL, source: 'default' }, `map=${JSON.stringify(map)}`);
  }
});

test('配置里的脏值在解析时被归一化：只认字符串值、键值去空白', async () => {
  const cfg = {
    models: MODELS,
    ui: {
      dispatchExecutorModels: {
        ' opencode ': '  gpt-two  ',
        claude: ['gpt-one'],
        codex: { model: 'gpt-one' },
      },
    },
  };
  assert.deepEqual(
    await resolveExecutorModel({ executor: 'opencode', configManager: makeConfigManager(cfg) }),
    { model: 'gpt-two', source: 'executor' },
  );
  // 非字符串值丢弃 → 回落默认
  assert.deepEqual(
    await resolveExecutorModel({ executor: 'claude', configManager: makeConfigManager(cfg) }),
    { model: FOLLOW_OWN_MODEL, source: 'default' },
  );
  assert.deepEqual(
    await resolveExecutorModel({ executor: 'codex', configManager: makeConfigManager(cfg) }),
    { model: FOLLOW_OWN_MODEL, source: 'default' },
  );
});

test('ui 段不是对象 / 缺失时按默认模型处理，不抛错', async () => {
  for (const cfg of [
    { models: MODELS },
    { models: MODELS, ui: null },
    { models: MODELS, ui: 'broken' },
    { models: MODELS, ui: [] },
    { models: MODELS, ui: { dispatchExecutorModels: 'broken' } },
  ]) {
    const res = await resolveExecutorModel({ executor: 'opencode', configManager: makeConfigManager(cfg) });
    assert.deepEqual(res, { model: FOLLOW_OWN_MODEL, source: 'default' });
  }
});

test('显式 / 执行器都为空：不读配置直接回落默认模型', async () => {
  let read = 0;
  const cm = makeConfigManager({ models: MODELS }, {
    readRawConfigFile: async () => { read++; return { models: MODELS }; },
    loadConfig: async () => { read++; return { models: MODELS }; },
  });
  assert.deepEqual(await resolveExecutorModel({ configManager: cm }), { model: FOLLOW_OWN_MODEL, source: 'default' });
  assert.deepEqual(await resolveExecutorModel({ explicit: '  ', executor: '  ', configManager: cm }), { model: FOLLOW_OWN_MODEL, source: 'default' });
  assert.equal(read, 0, '没有可用的 explicit / executor 时不该白读一次配置');
});

test('读取配置的来源：优先 readRawConfigFile；没有就退 loadConfig；都炸了回落默认不抛错', async () => {
  const raw = { models: MODELS, ui: { dispatchExecutorModels: { opencode: 'gpt-two' } } };

  // 只有 loadConfig
  const onlyLoad = { loadConfig: async () => raw };
  assert.deepEqual(
    await resolveExecutorModel({ executor: 'opencode', configManager: onlyLoad }),
    { model: 'gpt-two', source: 'executor' },
  );

  // readRawConfigFile 抛错 → 退到 loadConfig
  const rawThrows = {
    readRawConfigFile: async () => { throw new Error('raw 炸了'); },
    loadConfig: async () => raw,
  };
  assert.deepEqual(
    await resolveExecutorModel({ executor: 'opencode', configManager: rawThrows }),
    { model: 'gpt-two', source: 'executor' },
  );

  // 两者都抛错
  const bothThrow = {
    readRawConfigFile: async () => { throw new Error('raw 炸了'); },
    loadConfig: async () => { throw new Error('load 炸了'); },
  };
  assert.deepEqual(
    await resolveExecutorModel({ explicit: 'gpt-one', executor: 'opencode', configManager: bothThrow }),
    { model: FOLLOW_OWN_MODEL, source: 'default' },
  );

  // 没有 configManager / 空对象
  assert.deepEqual(await resolveExecutorModel({ explicit: 'gpt-one', executor: 'opencode', configManager: null }), { model: FOLLOW_OWN_MODEL, source: 'default' });
  assert.deepEqual(await resolveExecutorModel({ explicit: 'gpt-one', executor: 'opencode', configManager: {} }), { model: FOLLOW_OWN_MODEL, source: 'default' });
});

test('内置默认模型也算合法：没配 models 时显式写 agnes-3.0-flash 能通过校验', async () => {
  const res = await resolveExecutorModel({
    explicit: 'agnes-3.0-flash',
    configManager: makeConfigManager({}),
  });
  assert.deepEqual(res, { model: 'agnes-3.0-flash', source: 'explicit' });
});

test('空白字符的显式值不算有效指定，按执行器配置继续解析', async () => {
  const cfg = { models: MODELS, ui: { dispatchExecutorModels: { opencode: 'gpt-two' } } };
  assert.deepEqual(
    await resolveExecutorModel({ explicit: '   ', executor: 'opencode', configManager: makeConfigManager(cfg) }),
    { model: 'gpt-two', source: 'executor' },
  );
});
