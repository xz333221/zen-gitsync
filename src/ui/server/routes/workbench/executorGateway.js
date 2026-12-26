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
//
// 三条硬约束：
//   1. **不写用户的 ~/.claude 配置**（与 executorModels.js 同一条红线）——
//      只在 spawn 时叠加 env，退出即恢复。
//   2. **密钥不进日志/错误/新文件**：apiKey 只出现在返回给 spawn 的 env 对象里。
//   3. **网关不可用时保持旧行为**：只看 modelHub.url && modelHub.apiKey，
//      **不看 modelHub.enabled**（enabled 是"模型中心同步"开关，与网关可用性无关）。
//      没有 url/apiKey 时返回空 env，claude 仍走自己的登录态。
//
// 扩展点：其它引擎（opencode/codex/codebuddy/...）接模型中心时，在
// EXTERNAL_ENGINE_ENV_BUILDERS 里加一个 builder 即可 —— 调用方已经统一走
// buildExternalEngineEnv / applyExternalEngineEnv，不需要再改 spawn 链路。

import { resolveModels } from '../../../../config.js';

/** 模型中心网关是否可用：只看 url 与 apiKey（不看 enabled，理由见文件头）。 */
export function isModelHubAvailable(rawConfig) {
  const hub = rawConfig?.modelHub;
  if (!hub || typeof hub !== 'object') return false;
  const url = typeof hub.url === 'string' ? hub.url.trim() : '';
  const apiKey = typeof hub.apiKey === 'string' ? hub.apiKey.trim() : '';
  return Boolean(url && apiKey);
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
 *
 * @param {object} rawConfig 原始配置（含 models / modelsSeeded）
 * @param {string|object} [requestedModel] hub 模型名（model 字段）或模型对象
 * @returns {object|null}
 */
export function resolveExternalModel(rawConfig, requestedModel) {
  const models = resolveModels(rawConfig).filter((m) => m && typeof m === 'object');
  if (models.length === 0) return null;

  let key = '';
  if (typeof requestedModel === 'string') {
    key = requestedModel.trim();
  } else if (requestedModel && typeof requestedModel === 'object') {
    key = String(requestedModel.model || requestedModel.name || requestedModel.hubId || '').trim();
  }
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
  claude({ hub, modelName }) {
    const baseUrl = String(hub.url || '').trim();
    const apiKey = String(hub.apiKey || '').trim();
    if (!baseUrl || !apiKey || !modelName) return {};
    return {
      ANTHROPIC_BASE_URL: baseUrl,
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
  dsh({ hub, modelName }) {
    const baseUrl = String(hub.url || '').trim();
    const apiKey = String(hub.apiKey || '').trim();
    if (!baseUrl || !apiKey || !modelName) return {};
    const env = {
      DEEPSEEK_BASE_URL: baseUrl,
      DEEPSEEK_API_KEY: apiKey,
    };
    if (nodeSupportsUseSystemCa()) {
      env.NODE_OPTIONS = appendNodeOption(process.env.NODE_OPTIONS, '--use-system-ca');
    }
    return env;
  },
  // 其它引擎（opencode / codex / codebuddy / pi / ...）暂原样不动，返回空对象；
  // 后续接入时在对应引擎的 builder 里返回它自己的环境变量即可。
};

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
  const builder = Object.prototype.hasOwnProperty.call(EXTERNAL_ENGINE_ENV_BUILDERS, engine)
    ? EXTERNAL_ENGINE_ENV_BUILDERS[engine]
    : null;
  if (!builder) return {};
  if (!isModelHubAvailable(rawConfig)) return {};
  const resolved = resolveExternalModel(rawConfig, model);
  const modelName = typeof resolved?.model === 'string' ? resolved.model.trim() : '';
  if (!modelName) return {};
  return builder({ hub: rawConfig.modelHub, modelName });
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
