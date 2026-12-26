// 外部 CLI 引擎接模型中心网关的纯函数单测（见 executorGateway.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isModelHubAvailable,
  resolveExternalModel,
  buildExternalEngineEnv,
  applyExternalEngineEnv,
} from './executorGateway.js';

const RAW_CONFIG = {
  modelHub: { enabled: false, url: 'https://hub.example', apiKey: 'ak_test' },
  models: [
    { id: 'm-a', name: 'Alpha', model: 'alpha-model', hubId: '1', isDefault: false },
    { id: 'm-b', name: 'Beta', model: 'beta-model', hubId: '2', isDefault: true },
  ],
};

test('resolveExternalModel:按 model / name / hubId / 对象匹配', () => {
  assert.equal(resolveExternalModel(RAW_CONFIG, 'alpha-model').model, 'alpha-model');
  assert.equal(resolveExternalModel(RAW_CONFIG, 'Alpha').model, 'alpha-model');
  assert.equal(resolveExternalModel(RAW_CONFIG, '2').model, 'beta-model');
  assert.equal(resolveExternalModel(RAW_CONFIG, { model: 'alpha-model' }).model, 'alpha-model');
  assert.equal(resolveExternalModel(RAW_CONFIG, '  alpha-model  ').model, 'alpha-model');
});

test('resolveExternalModel:找不到回落 isDefault，再回落第一条', () => {
  assert.equal(resolveExternalModel(RAW_CONFIG, 'no-such-model').model, 'beta-model');
  assert.equal(resolveExternalModel(RAW_CONFIG, '').model, 'beta-model');

  const noDefault = {
    models: [
      { name: 'One', model: 'one' },
      { name: 'Two', model: 'two' },
    ],
  };
  assert.equal(resolveExternalModel(noDefault, 'missing').model, 'one');
});

test('resolveExternalModel:模型列表为空 / 内置默认模型口径', () => {
  assert.equal(resolveExternalModel({ models: [], modelsSeeded: true }, 'x'), null);
  // 磁盘配置没有 models 键时走 resolveModels 的内置免费模型
  const builtin = resolveExternalModel({}, 'whatever');
  assert.ok(builtin && typeof builtin.model === 'string' && builtin.model.length > 0);
});

test('isModelHubAvailable:只看 url && apiKey，不看 enabled', () => {
  assert.equal(isModelHubAvailable(RAW_CONFIG), true);
  assert.equal(isModelHubAvailable({ modelHub: { enabled: true, url: 'https://hub', apiKey: '' } }), false);
  assert.equal(isModelHubAvailable({ modelHub: { enabled: true, url: '', apiKey: 'ak' } }), false);
  assert.equal(isModelHubAvailable({}), false);
});

test('buildExternalEngineEnv:claude + 网关可用 → 注入完整 ANTHROPIC_* 组', () => {
  const env = buildExternalEngineEnv({ engine: 'claude', rawConfig: RAW_CONFIG, model: 'alpha-model' });
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://hub.example');
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ak_test');
  assert.equal(env.ANTHROPIC_MODEL, 'alpha-model');
  assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'alpha-model');
  assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, 'alpha-model');
  assert.equal(env.ANTHROPIC_DEFAULT_OPUS_MODEL, 'alpha-model');
  assert.equal(env.ANTHROPIC_DEFAULT_HAIKU_MODEL, 'alpha-model');
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1');
});

test('buildExternalEngineEnv:未指定模型时回落默认模型', () => {
  const env = buildExternalEngineEnv({ engine: 'claude', rawConfig: RAW_CONFIG });
  assert.equal(env.ANTHROPIC_MODEL, 'beta-model');
});

test('buildExternalEngineEnv:无网关 / 非 claude 引擎 → 空对象', () => {
  assert.deepEqual(buildExternalEngineEnv({
    engine: 'claude',
    rawConfig: { ...RAW_CONFIG, modelHub: { enabled: false, url: 'https://hub.example', apiKey: '' } },
    model: 'alpha-model',
  }), {});
  assert.deepEqual(buildExternalEngineEnv({
    engine: 'claude',
    rawConfig: { ...RAW_CONFIG, modelHub: { enabled: true, url: '', apiKey: 'ak' } },
    model: 'alpha-model',
  }), {});
  assert.deepEqual(buildExternalEngineEnv({
    engine: 'opencode',
    rawConfig: RAW_CONFIG,
    model: 'alpha-model',
  }), {});
  assert.deepEqual(buildExternalEngineEnv({ engine: 'claude', rawConfig: null }), {});
});

test('applyExternalEngineEnv:注入 token 时删掉继承的 ANTHROPIC_API_KEY，且不修改原对象', () => {
  const base = { PATH: '/bin', ANTHROPIC_API_KEY: 'old-key', ANTHROPIC_MODEL: 'old-model' };
  const overlay = buildExternalEngineEnv({ engine: 'claude', rawConfig: RAW_CONFIG, model: 'alpha-model' });
  const env = applyExternalEngineEnv(base, overlay);
  assert.equal('ANTHROPIC_API_KEY' in env, false);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'ak_test');
  assert.equal(env.ANTHROPIC_MODEL, 'alpha-model');
  assert.equal(env.PATH, '/bin');
  assert.equal(base.ANTHROPIC_API_KEY, 'old-key', '原环境对象不能被就地改掉');

  // 没有注入 token（未接网关）时保留原环境
  const untouched = applyExternalEngineEnv(base, {});
  assert.equal(untouched.ANTHROPIC_API_KEY, 'old-key');
});
