// 外部 CLI 引擎接模型中心网关的纯函数单测（见 executorGateway.js）。
import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  isModelHubAvailable,
  resolveExternalModel,
  resolveExternalSessionModel,
  FOLLOW_OWN_MODEL,
  nodeSupportsUseSystemCa,
  appendNodeOption,
  buildExternalEngineEnv,
  buildExternalEngineGateway,
  buildOpencodeHubConfig,
  resolveHubBaseUrl,
  resolveHubApiBase,
  resolveDirectModelEndpoint,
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

test('resolveExternalModel:「跟随 CLI 自带模型」哨兵 → null，不回落默认模型', () => {
  assert.equal(resolveExternalModel(RAW_CONFIG, FOLLOW_OWN_MODEL), null);
  assert.equal(resolveExternalModel(RAW_CONFIG, { model: FOLLOW_OWN_MODEL }), null);
  assert.equal(resolveExternalModel(RAW_CONFIG, `  ${FOLLOW_OWN_MODEL}  `), null);
});

test('resolveExternalSessionModel:哨兵原样落定，其余走命中 / 默认 / 空串', () => {
  assert.equal(resolveExternalSessionModel(RAW_CONFIG, FOLLOW_OWN_MODEL), FOLLOW_OWN_MODEL);
  assert.equal(resolveExternalSessionModel(RAW_CONFIG, ` ${FOLLOW_OWN_MODEL} `), FOLLOW_OWN_MODEL);
  assert.equal(resolveExternalSessionModel(RAW_CONFIG, 'alpha-model'), 'alpha-model');
  assert.equal(resolveExternalSessionModel(RAW_CONFIG, 'no-such'), 'beta-model');
  assert.equal(resolveExternalSessionModel(RAW_CONFIG, ''), 'beta-model');
  assert.equal(resolveExternalSessionModel({ models: [], modelsSeeded: true }, 'x'), '');
});

test('buildExternalEngineGateway:选「跟随 CLI 自带模型」→ null（不注入任何 env / 启动参数）', () => {
  for (const engine of ['claude', 'dsh', 'opencode', 'codebuddy', 'codex', 'pi']) {
    assert.equal(
      buildExternalEngineGateway({ engine, rawConfig: RAW_CONFIG, model: FOLLOW_OWN_MODEL }),
      null,
      `${engine} 选跟随自带时不应该生成网关描述`,
    );
    assert.deepEqual(
      buildExternalEngineEnv({ engine, rawConfig: RAW_CONFIG, model: FOLLOW_OWN_MODEL }),
      {},
    );
  }
});

test('buildExternalEngineEnv:无网关 / 未接入的引擎 → 空对象', () => {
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
    engine: 'qoder',
    rawConfig: RAW_CONFIG,
    model: 'alpha-model',
  }), {});
  assert.deepEqual(buildExternalEngineEnv({ engine: 'claude', rawConfig: null }), {});
});

test('resolveHubBaseUrl / resolveHubApiBase：优先 localUrl，OpenAI 面补 /v1', () => {
  const withLocal = {
    modelHub: { url: 'https://hub.example', localUrl: 'http://127.0.0.1:8790/', apiKey: 'ak' },
  };
  assert.equal(resolveHubBaseUrl(withLocal), 'http://127.0.0.1:8790');
  assert.equal(resolveHubApiBase(withLocal), 'http://127.0.0.1:8790/v1');
  assert.equal(resolveHubBaseUrl(RAW_CONFIG), 'https://hub.example');
  assert.equal(resolveHubApiBase(RAW_CONFIG), 'https://hub.example/v1');

  const env = buildExternalEngineEnv({ engine: 'claude', rawConfig: withLocal, model: 'alpha-model' });
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:8790');
});

test('buildExternalEngineGateway：opencode 注入带附件能力的自定义 provider 配置', () => {
  const gateway = buildExternalEngineGateway({
    engine: 'opencode',
    rawConfig: {
      modelHub: { url: 'https://hub.example', localUrl: 'http://127.0.0.1:8790', apiKey: 'ak_test' },
      models: [{ name: 'Alpha', model: 'alpha-model' }],
    },
    model: 'alpha-model',
  });
  assert.equal(gateway.model, 'alpha-model');
  assert.equal(gateway.apiBase, 'http://127.0.0.1:8790/v1');
  const cfg = JSON.parse(gateway.env.OPENCODE_CONFIG_CONTENT);
  const model = cfg.provider.hub.models['alpha-model'];
  assert.equal(model.attachment, true);
  assert.deepEqual(model.modalities.input, ['text', 'image']);
  assert.equal(cfg.provider.hub.options.baseURL, 'http://127.0.0.1:8790/v1');
  assert.equal(cfg.model, 'hub/alpha-model');
  assert.deepEqual(buildOpencodeHubConfig({ apiBase: 'x', apiKey: 'k', modelName: 'm' }).model, 'hub/m');
});

test('buildExternalEngineGateway：codebuddy / codex / pi 各自的 env', () => {
  const cb = buildExternalEngineGateway({ engine: 'codebuddy', rawConfig: RAW_CONFIG, model: 'alpha-model' });
  assert.equal(cb.env.CODEBUDDY_BASE_URL, 'https://hub.example/v1');
  assert.equal(cb.env.CODEBUDDY_API_KEY, 'ak_test');
  assert.equal(cb.env.CODEBUDDY_MODEL, undefined);

  const codex = buildExternalEngineGateway({ engine: 'codex', rawConfig: RAW_CONFIG, model: 'alpha-model' });
  assert.equal(codex.env.ZEN_GITSYNC_HUB_API_KEY, 'ak_test');
  assert.equal(codex.apiBase, 'https://hub.example/v1');

  const pi = buildExternalEngineGateway({ engine: 'pi', rawConfig: RAW_CONFIG, model: 'alpha-model' });
  assert.deepEqual(pi.env, {});
  assert.equal(pi.model, 'alpha-model');
  assert.equal(pi.apiBase, 'https://hub.example/v1');

  assert.equal(buildExternalEngineGateway({ engine: 'qoder', rawConfig: RAW_CONFIG, model: 'alpha-model' }), null);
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

test('buildExternalEngineEnv:dsh + 网关可用 → DEEPSEEK_BASE_URL / DEEPSEEK_API_KEY / NODE_OPTIONS', () => {
  const prevNodeOptions = process.env.NODE_OPTIONS;
  try {
    delete process.env.NODE_OPTIONS;
    const env = buildExternalEngineEnv({ engine: 'dsh', rawConfig: RAW_CONFIG, model: 'alpha-model' });
    assert.equal(env.DEEPSEEK_BASE_URL, 'https://hub.example');
    assert.equal(env.DEEPSEEK_API_KEY, 'ak_test');
    assert.ok(env.NODE_OPTIONS.includes('--use-system-ca'));
    // 模型名不进 env，由 launcher 写 --patch
    assert.equal(env.DEEPSEEK_MODEL, undefined);

    // 已有 NODE_OPTIONS：追加而不覆盖
    process.env.NODE_OPTIONS = '--max-old-space-size=4096';
    const appended = buildExternalEngineEnv({ engine: 'dsh', rawConfig: RAW_CONFIG });
    assert.equal(appended.DEEPSEEK_API_KEY, 'ak_test');
    assert.equal(appended.NODE_OPTIONS, '--max-old-space-size=4096 --use-system-ca');

    // 已含 --use-system-ca：不重复加
    process.env.NODE_OPTIONS = '--use-system-ca --max-old-space-size=4096';
    assert.equal(
      buildExternalEngineEnv({ engine: 'dsh', rawConfig: RAW_CONFIG }).NODE_OPTIONS,
      '--use-system-ca --max-old-space-size=4096',
    );
  } finally {
    if (prevNodeOptions === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = prevNodeOptions;
  }
});

test('buildExternalEngineEnv:dsh 无网关 → 空对象（保持 dsh 自己的配置）', () => {
  assert.deepEqual(buildExternalEngineEnv({
    engine: 'dsh',
    rawConfig: { modelHub: { enabled: true, url: 'https://hub.example', apiKey: '' }, models: [{ model: 'alpha-model' }] },
    model: 'alpha-model',
  }), {});
  assert.deepEqual(buildExternalEngineEnv({
    engine: 'dsh',
    rawConfig: { modelHub: { url: '', apiKey: 'ak' }, models: [{ model: 'alpha-model' }] },
  }), {});
});

test('buildExternalEngineGateway:模型条目自带 baseURL+apiKey → OpenAI 面引擎直连厂商，不绕模型中心', () => {
  // 「下拉不选 = 跟默认模型」：默认模型自己的 baseURL/apiKey 就该被用上
  const cfg = {
    modelHub: { enabled: false, url: 'https://ai.flowdash.cn', apiKey: 'ak_test' },
    models: [
      { name: 'Alpha', model: 'alpha-model' },
      { name: 'VendorDefault', model: 'vendor-model', baseURL: 'https://api.vendor.example/v1/', apiKey: 'vk_1', isDefault: true },
    ],
  };

  // codebuddy：缺模型 → 默认模型 → 直连厂商（baseURL 尾部斜杠归一）
  const cb = buildExternalEngineGateway({ engine: 'codebuddy', rawConfig: cfg });
  assert.equal(cb.via, 'direct');
  assert.equal(cb.model, 'vendor-model');
  assert.equal(cb.apiBase, 'https://api.vendor.example/v1');
  assert.equal(cb.apiKey, 'vk_1');
  assert.equal(cb.env.CODEBUDDY_BASE_URL, 'https://api.vendor.example/v1');
  assert.equal(cb.env.CODEBUDDY_API_KEY, 'vk_1');

  // opencode：自定义 provider 的 baseURL 也是厂商地址
  const oc = buildExternalEngineGateway({ engine: 'opencode', rawConfig: cfg, model: 'VendorDefault' });
  assert.equal(oc.via, 'direct');
  const ocCfg = JSON.parse(oc.env.OPENCODE_CONFIG_CONTENT);
  assert.equal(ocCfg.provider.hub.options.baseURL, 'https://api.vendor.example/v1');
  assert.equal(ocCfg.provider.hub.options.apiKey, 'vk_1');

  // pi：apiBase 交给 launcher 写 models.json
  const pi = buildExternalEngineGateway({ engine: 'pi', rawConfig: cfg, model: 'vendor-model' });
  assert.equal(pi.via, 'direct');
  assert.equal(pi.apiBase, 'https://api.vendor.example/v1');
  assert.equal(pi.apiKey, 'vk_1');

  // 模型条目缺 baseURL / apiKey → 回落模型中心
  const fallback = buildExternalEngineGateway({ engine: 'codebuddy', rawConfig: cfg, model: 'alpha-model' });
  assert.equal(fallback.via, 'hub');
  assert.equal(fallback.env.CODEBUDDY_BASE_URL, 'https://ai.flowdash.cn/v1');
  assert.equal(fallback.env.CODEBUDDY_API_KEY, 'ak_test');
  const noKey = buildExternalEngineGateway({
    engine: 'codebuddy',
    rawConfig: { ...cfg, models: [{ model: 'x', baseURL: 'https://api.vendor.example/v1' }] },
    model: 'x',
  });
  assert.equal(noKey.via, 'hub');
});

test('buildExternalEngineGateway:claude / codex 即使模型自带厂商地址也仍走模型中心（协议面不同）', () => {
  const cfg = {
    modelHub: { url: 'https://hub.example', apiKey: 'ak_test' },
    models: [{ model: 'vendor-model', baseURL: 'https://api.vendor.example/v1', apiKey: 'vk_1', isDefault: true }],
  };
  const claude = buildExternalEngineGateway({ engine: 'claude', rawConfig: cfg });
  assert.equal(claude.via, 'hub');
  assert.equal(claude.env.ANTHROPIC_BASE_URL, 'https://hub.example');
  assert.equal(claude.env.ANTHROPIC_AUTH_TOKEN, 'ak_test');

  const codex = buildExternalEngineGateway({ engine: 'codex', rawConfig: cfg });
  assert.equal(codex.via, 'hub');
  assert.equal(codex.apiBase, 'https://hub.example/v1');
});

test('resolveDirectModelEndpoint:baseURL 与 apiKey 都在才算可直连，路径后缀不补 /v1', () => {
  assert.equal(resolveDirectModelEndpoint({ baseURL: 'https://a/v2/x', apiKey: 'k' }).apiBase, 'https://a/v2/x');
  assert.equal(resolveDirectModelEndpoint({ baseURL: ' https://a/v3/ ', apiKey: ' k ' }).apiBase, 'https://a/v3');
  assert.equal(resolveDirectModelEndpoint({ baseURL: 'https://a/v1' }), null);
  assert.equal(resolveDirectModelEndpoint({ apiKey: 'k' }), null);
  assert.equal(resolveDirectModelEndpoint({ baseURL: '   ', apiKey: 'k' }), null);
  assert.equal(resolveDirectModelEndpoint(null), null);
});

test('nodeSupportsUseSystemCa / appendNodeOption', () => {
  assert.equal(nodeSupportsUseSystemCa('22.14.9'), false);
  assert.equal(nodeSupportsUseSystemCa('22.15.0'), true);
  assert.equal(nodeSupportsUseSystemCa('20.19.0'), false);
  assert.equal(nodeSupportsUseSystemCa('24.22.3'), true);
  assert.equal(nodeSupportsUseSystemCa('25.8.0'), true);
  assert.equal(nodeSupportsUseSystemCa(''), false);

  assert.equal(appendNodeOption('', '--use-system-ca'), '--use-system-ca');
  assert.equal(appendNodeOption(undefined, '--use-system-ca'), '--use-system-ca');
  assert.equal(appendNodeOption('--foo', '--use-system-ca'), '--foo --use-system-ca');
  assert.equal(appendNodeOption('--use-system-ca --foo', '--use-system-ca'), '--use-system-ca --foo');
});
