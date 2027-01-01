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
// 外部 CLI 引擎的「模型中心网关」接入。
//
// 模型中心（ai-model-hub）提供了 Anthropic Messages 兼容层（POST /v1/messages），
// 所以给 claude CLI 注入一组 ANTHROPIC_* 环境变量，它就会跳过 OAuth 登录、把请求打到
// 模型中心，并跑任意一个已同步进 config.models 的模型。
// dsh（DeepSeek Harness）同理：llm-deepseek 适配器走同一套 Messages 协议，注入
// DEEPSEEK_BASE_URL / DEEPSEEK_API_KEY 即可（模型名另由 launcher 的 --patch 指定）。
// opencode / codebuddy / pi / codex 走模型中心的 OpenAI 兼容面 /v1：
//   - opencode：OPENCODE_CONFIG_CONTENT 注入自定义 provider + 模型目录（声明 attachment）
//   - codebuddy：CODEBUDDY_BASE_URL / CODEBUDDY_API_KEY + --model
//   - pi：launcher 在隔离的 agent 目录写 models.json + --provider/--model
//   - codex：-c 覆盖 model_provider + /v1/responses（hub 侧提供 Responses 兼容层）
//
// 三条硬约束：
//   1. **不写用户的 ~/.claude 配置**（与 executorModels.js 同一条红线）——
//      只在 spawn 时叠加 env，退出即恢复。
//   2. **密钥不进日志/错误/新文件**：apiKey 只出现在返回给 spawn 的 env 对象里。
//   3. **网关不可用时保持旧行为**：只看 modelHub.url && modelHub.apiKey，
//      **不看 modelHub.enabled**（enabled 是"模型中心同步"开关，与网关可用性无关）。
//      没有 url/apiKey 时返回空 env，claude 仍走自己的登录态。
//
// 直连优先（2027-01-01）：
//   选了哪个模型，就打哪个模型自己的厂商地址。config.models 每条都带 baseURL + apiKey，
//   对说 OpenAI 兼容面的引擎（opencode / codebuddy / pi）直接用它们，**不再绕模型中心**；
//   只有模型条目缺 baseURL 或 apiKey 时才回落 modelHub 网关。
//   背景：派发设置里模型留空 = 跟默认模型，但旧实现里「默认模型」只决定 --model 名字，
//   URL 永远是 modelHub.url（ai.flowdash.cn），于是默认模型也照样打模型中心，
//   撞上那边通配证书换根（ISRG Root YR）就整队 502 起不来。
//   claude / dsh（Anthropic Messages 协议）、codex（/v1/responses）不在此列 ——
//   厂商一般不提供这两种兼容面，只能继续走模型中心的中转层。
//
// 扩展点：其它引擎（opencode/codex/codebuddy/...）接模型中心时，在
// EXTERNAL_ENGINE_ENV_BUILDERS 里加一个 builder 即可 —— 调用方已经统一走
// buildExternalEngineEnv / applyExternalEngineEnv，不需要再改 spawn 链路。

import { resolveModels } from '../../../../config.js';

/** 在模型中心注册的自定义 provider id（各 CLI 的模型引用都写成 hub/<model>）。 */
export const HUB_PROVIDER_ID = 'hub';

/**
 * 「跟随 CLI 自带模型」的哨兵值：外部 CLI 本来就有自己的模型配置（登录态 / config 文件），
 * 用户在模型下拉里显式选这一项时**不注入**模型中心网关，让 CLI 跑它自己的模型。
 * 与前端 AgentView.vue 的 FOLLOW_OWN_MODEL 同一字面量，改动要同步。
 */
export const FOLLOW_OWN_MODEL = '__cli_own__';

/** 模型中心网关是否可用：只看 url 与 apiKey（不看 enabled，理由见文件头）。 */
export function isModelHubAvailable(rawConfig) {
  const hub = rawConfig?.modelHub;
  if (!hub || typeof hub !== 'object') return false;
  const url = typeof hub.url === 'string' ? hub.url.trim() : '';
  const apiKey = typeof hub.apiKey === 'string' ? hub.apiKey.trim() : '';
  return Boolean(url && apiKey);
}

/**
 * 模型中心对外的根地址：优先 modelHub.localUrl（本机回环 http://127.0.0.1:8790），
 * 否则用公网 modelHub.url。本机用回环有两个原因：
 *   1. codebuddy / codex 等自带的 CA 清单可能不认新根证书，走 https 会报
 *      unable to get local issuer certificate；
 *   2. 同一台机器上少绕一圈公网转发。回环只对外部 CLI 注入的 env/argv 生效，
 *      不改变 g ai 内置链路读的 modelHub.url。
 */
export function resolveHubBaseUrl(rawConfig) {
  const hub = rawConfig?.modelHub;
  if (!hub || typeof hub !== 'object') return '';
  const localUrl = typeof hub.localUrl === 'string' ? hub.localUrl.trim() : '';
  const url = typeof hub.url === 'string' ? hub.url.trim() : '';
  return (localUrl || url).replace(/\/+$/, '');
}

/** OpenAI 风格客户端（opencode / codebuddy / pi / codex）要带 /v1 的 baseURL。 */
export function resolveHubApiBase(rawConfig) {
  const base = resolveHubBaseUrl(rawConfig);
  if (!base) return '';
  return /\/v1$/i.test(base) ? base : `${base}/v1`;
}

/**
 * 说 OpenAI chat/completions 的引擎：模型条目自带 baseURL + apiKey 时直连厂商。
 * claude / dsh 要 Anthropic Messages 协议、codex 要 /v1/responses —— 厂商一般不提供
 * 这两种兼容面，只能继续走模型中心；qoder / codearts / mcode 没接网关，不在表里。
 */
export const DIRECT_OPENAI_ENGINES = Object.freeze(['opencode', 'codebuddy', 'pi']);

/**
 * 模型条目自带的厂商接入信息（直连用）：baseURL 与 apiKey 都在才算「可直连」。
 * baseURL 是厂商的 OpenAI 兼容根地址（如 https://api.minimaxi.com/v1），原样用、不再补 /v1 ——
 * 各家路径后缀不统一（/v1、/v3、/compatible-mode/v1…），乱补必坏。
 *
 * @param {object|null} model config.models 里的模型条目
 * @returns {{ apiBase: string, apiKey: string } | null}
 */
export function resolveDirectModelEndpoint(model) {
  if (!model || typeof model !== 'object') return null;
  const base = typeof model.baseURL === 'string' ? model.baseURL.trim().replace(/\/+$/, '') : '';
  const key = typeof model.apiKey === 'string' ? model.apiKey.trim() : '';
  if (!base || !key) return null;
  return { apiBase: base, apiKey: key };
}

function pickDefaultModel(models) {
  return models.find((m) => m && m.isDefault) || models[0] || null;
}

/**
 * 在 config.models 里按 model / name / hubId 找一条模型。
 *
 * 找不到回落 isDefault，再回落第一条；一条都没有时返回 null。
 * 模型列表走 config.js 的 resolveModels（内置免费模型只在 defaultConfig 里，
 * 磁盘上的 config.json 可能根本没有 models 键），不另造一份口径。
 * 显式要求「跟随 CLI 自带模型」（FOLLOW_OWN_MODEL）时返回 null —— 不回落默认模型。
 *
 * @param {object} rawConfig 原始配置（含 models / modelsSeeded）
 * @param {string|object} [requestedModel] hub 模型名（model 字段）或模型对象
 * @returns {object|null}
 */
export function resolveExternalModel(rawConfig, requestedModel) {
  let key = '';
  if (typeof requestedModel === 'string') {
    key = requestedModel.trim();
  } else if (requestedModel && typeof requestedModel === 'object') {
    key = String(requestedModel.model || requestedModel.name || requestedModel.hubId || '').trim();
  }
  // 用户显式选了「跟随 CLI 自带模型」：不给模型（调用方 buildExternalEngineGateway 随之返回
  // null → 不注入任何 env），CLI 走自己的登录态 / 配置。必须在回落默认模型之前判断。
  if (key === FOLLOW_OWN_MODEL) return null;

  const models = resolveModels(rawConfig).filter((m) => m && typeof m === 'object');
  if (models.length === 0) return null;

  if (key) {
    const hit = models.find((m) => (
      (typeof m.model === 'string' && m.model.trim() === key)
      || (typeof m.name === 'string' && m.name.trim() === key)
      || (m.hubId !== undefined && m.hubId !== null && String(m.hubId).trim() === key)
      || (typeof m.id === 'string' && m.id.trim() === key)
    ));
    if (hit) return hit;
  }
  return pickDefaultModel(models);
}

/**
 * Node 版本是否支持 `--use-system-ca`（Node 22.15 起支持；npm 上 dsh 的 engines
 * 要求 ^24.22.3 || >=26.13.1，但这里只按实际运行 dsh 的 node 能力判断）。
 *
 * @param {string} [version] 默认 process.versions.node
 * @returns {boolean}
 */
export function nodeSupportsUseSystemCa(version = process.versions.node) {
  const m = String(version || '').match(/^(\d+)\.(\d+)\./);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  return major > 22 || (major === 22 && minor >= 15);
}

/**
 * 把选项追加到已有的 NODE_OPTIONS 末尾；已经有该选项时不重复追加。
 * 用户环境里的其它 NODE_OPTIONS 必须原样保留，不能粗暴覆盖。
 *
 * @param {string|undefined} current
 * @param {string} option 例：'--use-system-ca'
 * @returns {string}
 */
export function appendNodeOption(current, option) {
  const opt = String(option || '').trim();
  const cur = typeof current === 'string' ? current.trim() : '';
  if (!opt) return cur;
  const parts = cur ? cur.split(/\s+/) : [];
  if (parts.includes(opt)) return cur;
  return cur ? `${cur} ${opt}` : opt;
}

/**
 * 引擎 → env builder 映射表。
 * builder 拿 `{ hub, modelName }`，返回要叠加到 spawn env 上的键值。
 * 接新引擎只在这里加一项（并同步补单测）。
 */
const EXTERNAL_ENGINE_ENV_BUILDERS = {
  claude({ hubUrl, apiKey, modelName }) {
    if (!hubUrl || !apiKey || !modelName) return {};
    return {
      ANTHROPIC_BASE_URL: hubUrl,
      ANTHROPIC_AUTH_TOKEN: apiKey,
      ANTHROPIC_MODEL: modelName,
      ANTHROPIC_SMALL_FAST_MODEL: modelName,
      // 三个档位都指同一个模型：免得 claude 内部按 claude-* 名字发请求（hub 虽有兜底，设上更稳）
      ANTHROPIC_DEFAULT_SONNET_MODEL: modelName,
      ANTHROPIC_DEFAULT_OPUS_MODEL: modelName,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: modelName,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    };
  },
  // dsh（DeepSeek Harness，@deepseek-ai/dsh）的 llm-deepseek 适配器也是 Anthropic
  // Messages 协议：DEEPSEEK_BASE_URL 覆盖默认 https://api.deepseek.com/anthropic
  // （请求追加 /v1/messages），DEEPSEEK_API_KEY 走 x-api-key。
  //   - headless profile 禁用了凭据存储，只认继承环境 / <cwd>/.env / $DSH_HOME/.env
  //     的 DEEPSEEK_API_KEY，且启动环境优先级最高 → 在 spawn env 里注入即可。
  //   - **模型名不在 env 里**：dsh 的默认模型是 provider=deepseek-official、
  //     model=deepseek-flash，模型中心不认这个名字；选中模型的 m.model 由 launcher
  //     通过 `--patch` overlay 注入（见 taskRunner 的 dsh 段），这里只给网关地址与 key。
  //   - 私有 CA（如 https://ai.flowdash.cn 的私有证书链）Node 默认不信任，会报
  //     UNABLE_TO_GET_ISSUER_CERT_LOCALLY；node >= 22.15 支持 --use-system-ca，
  //     借 NODE_OPTIONS 传给 dsh 进程。只在真的注入网关时追加，且保留用户已有项。
  dsh({ hubUrl, apiKey, modelName }) {
    if (!hubUrl || !apiKey || !modelName) return {};
    const env = {
      DEEPSEEK_BASE_URL: hubUrl,
      DEEPSEEK_API_KEY: apiKey,
    };
    if (nodeSupportsUseSystemCa()) {
      env.NODE_OPTIONS = appendNodeOption(process.env.NODE_OPTIONS, '--use-system-ca');
    }
    return env;
  },
  // opencode：用 OPENCODE_CONFIG_CONTENT 注入一份完整配置（自定义 provider + 模型目录）。
  // 模型条目的 attachment 必须写 true（否则 read 工具会回「当前模型不支持图片输入」），
  // modalities 也声明 text+image，与内置 g ai / dsh 同一口径。
  opencode({ apiBase, apiKey, modelName }) {
    if (!apiBase || !apiKey || !modelName) return {};
    return {
      OPENCODE_CONFIG_CONTENT: JSON.stringify(buildOpencodeHubConfig({ apiBase, apiKey, modelName })),
    };
  },
  // codebuddy：headless 认证支持 CODEBUDDY_BASE_URL + CODEBUDDY_API_KEY；
  // 模型名由 launcher 的 --model 指定（实测支持任意 hub 模型名）。
  codebuddy({ apiBase, apiKey, modelName }) {
    if (!apiBase || !apiKey || !modelName) return {};
    return {
      CODEBUDDY_BASE_URL: apiBase,
      CODEBUDDY_API_KEY: apiKey,
    };
  },
  // codex：provider 配置由 launcher 用 -c 覆盖；这里只把 API key 放进 env，
  // 让 config 里的 env_key 能读到（key 不进命令行，避免出现在进程参数里）。
  codex({ apiKey, modelName }) {
    if (!apiKey || !modelName) return {};
    return { ZEN_GITSYNC_HUB_API_KEY: apiKey };
  },
  // pi：provider 配置来自 launcher 生成的 models.json（agent dir 隔离），env 本身无需追加
  pi({ apiKey, modelName }) {
    if (!apiKey || !modelName) return {};
    return {};
  },
};

/**
 * opencode 的自定义 provider 配置（写进 OPENCODE_CONFIG_CONTENT env，不落盘）。
 * 导出供单测断言模型能力声明（attachment / modalities）。
 */
export function buildOpencodeHubConfig({ apiBase, apiKey, modelName }) {
  const model = String(modelName || '').trim();
  return {
    $schema: 'https://opencode.ai/config.json',
    model: `${HUB_PROVIDER_ID}/${model}`,
    provider: {
      [HUB_PROVIDER_ID]: {
        npm: '@ai-sdk/openai-compatible',
        name: 'AI Model Hub',
        options: { baseURL: String(apiBase || '').trim(), apiKey: String(apiKey || '').trim() },
        models: {
          [model]: {
            name: model,
            attachment: true,
            reasoning: true,
            tool_call: true,
            modalities: { input: ['text', 'image'], output: ['text'] },
            limit: { context: 128000, output: 16384 },
          },
        },
      },
    },
  };
}

/**
 * 构建要叠加到 spawn env 上的对象。
 * 只有已接入的引擎（claude / dsh）且网关可用且解析出模型名时才有内容；否则返回 {}。
 *
 * @param {object} args
 * @param {string} args.engine
 * @param {object} args.rawConfig
 * @param {string|object} [args.model]
 * @returns {Record<string,string>}
 */
export function buildExternalEngineEnv({ engine, rawConfig, model } = {}) {
  const gateway = buildExternalEngineGateway({ engine, rawConfig, model });
  return gateway ? gateway.env : {};
}

/**
 * 外部引擎会话的 session.engineModel 该落成什么（agentRoutes 新建 / 续聊时用）。
 *
 * - 显式「跟随 CLI 自带模型」→ 原样返回哨兵（续聊也保持这一项，不回落默认模型）；
 * - 其余走 resolveExternalModel：命中就落它的 model，找不到 / 列表为空落空串。
 *
 * @param {object} rawConfig 原始配置
 * @param {string|object} [requestedModel] 请求里的 model 或上次的 session.engineModel
 * @returns {string}
 */
export function resolveExternalSessionModel(rawConfig, requestedModel) {
  if (typeof requestedModel === 'string' && requestedModel.trim() === FOLLOW_OWN_MODEL) {
    return FOLLOW_OWN_MODEL;
  }
  const resolved = resolveExternalModel(rawConfig, requestedModel);
  return resolved?.model ? String(resolved.model) : '';
}

/**
 * 外部引擎接模型中心所需的完整启动描述。
 *
 * 不只是 env：pi 需要把 hub 地址/key/模型写进隔离目录下的 models.json，codex 需要把
 * base_url 放进 -c 覆盖参数，所以统一返回 { engine, env, model, hubUrl, apiBase,
 * apiKey, provider, via }；via='direct' 表示直连厂商（apiBase/apiKey 来自模型条目本身），
 * via='hub' 表示走模型中心网关。调用方（runExternalTurn / workbench）把它当 launcher
 * 的第 4 个参数传下去。网关不可用 / 引擎尚未接入时返回 null（保持老三参数调用）。
 */
export function buildExternalEngineGateway({ engine, rawConfig, model } = {}) {
  const builder = Object.prototype.hasOwnProperty.call(EXTERNAL_ENGINE_ENV_BUILDERS, engine)
    ? EXTERNAL_ENGINE_ENV_BUILDERS[engine]
    : null;
  if (!builder) return null;
  const resolved = resolveExternalModel(rawConfig, model);
  const modelName = typeof resolved?.model === 'string' ? resolved.model.trim() : '';
  if (!modelName) return null;

  // 直连优先：模型条目自己的 baseURL + apiKey 就在 config.models 里，选中哪个模型
  //（含"没选 → 默认模型"）就打哪个厂商；只有条目缺 baseURL/apiKey 才回落模型中心。
  const direct = DIRECT_OPENAI_ENGINES.includes(engine) ? resolveDirectModelEndpoint(resolved) : null;

  let hubUrl = '';
  let apiBase = '';
  let apiKey = '';
  let via = 'hub';
  if (direct) {
    hubUrl = direct.apiBase;
    apiBase = direct.apiBase;
    apiKey = direct.apiKey;
    via = 'direct';
  } else {
    if (!isModelHubAvailable(rawConfig)) return null;
    hubUrl = resolveHubBaseUrl(rawConfig);
    apiBase = resolveHubApiBase(rawConfig);
    apiKey = String(rawConfig.modelHub.apiKey || '').trim();
    if (!hubUrl || !apiBase || !apiKey) return null;
  }

  const env = builder({ hubUrl, apiBase, apiKey, modelName });
  return {
    engine,
    provider: HUB_PROVIDER_ID,
    via,
    model: modelName,
    hubUrl,
    apiBase,
    apiKey,
    env: env && typeof env === 'object' ? env : {},
  };
}

/**
 * 把网关 env 叠加到继承来的环境上。
 *
 * 子进程环境里必须去掉继承来的 ANTHROPIC_API_KEY —— 它和 ANTHROPIC_AUTH_TOKEN 会打架
 * （claude 看到 API_KEY 时会走 x-api-key 认证，而网关要的是 Bearer）。
 * 只在真的注入了 AUTH_TOKEN 时才删，未接网关时保持旧环境原样。
 *
 * @param {NodeJS.ProcessEnv} baseEnv
 * @param {Record<string,string>} [overlay]
 * @returns {NodeJS.ProcessEnv}
 */
export function applyExternalEngineEnv(baseEnv, overlay) {
  const env = { ...(baseEnv || {}) };
  const add = overlay && typeof overlay === 'object' ? overlay : {};
  for (const [key, value] of Object.entries(add)) {
    if (value === undefined || value === null) continue;
    env[key] = String(value);
  }
  if (add.ANTHROPIC_AUTH_TOKEN) delete env.ANTHROPIC_API_KEY;
  return env;
}
