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
// ─────────────────────────────────────────────────────────────
// 模型的 temperature 请求参数（2026-12-30 用户定）
//
// 口径：
//   1) 可填可不填：config.json 的模型条目上可带 `temperature`（数字）；
//      没填 = **不传** temperature 字段，由供应商用自己的默认值（和 dsh / Codex / Claude Code 一致）；
//   2) 填了就是用户要的那个值（夹在 0~2）；
//   3) 例外：kimi-k3.2-flash 只接受 temperature=1（火山方舟 coding 端点，思考模型），
//      这个模型不允许改 —— 无论配置里写没写、写多少，发请求时一律 1，设置页也锁死显示 1。
//
// 为什么要抽出来：之前 transport.js 里写死 `temperature: 0.3`，结果所有模型都带 0.3，
// kimi-k3.2-flash 每次都 400（"`temperature` only 1 is allowed for this model"），
// 然后一路兜底到备用模型。现在统一由这里决定「这个模型这次要不要带 temperature、带多少」。
// ─────────────────────────────────────────────────────────────

/** 只接受 temperature=1、不允许改的模型（按 model 字段，不区分大小写） */
export const TEMPERATURE_LOCKED_MODEL = 'kimi-k3.2-flash';

/** 「传 temperature」打开时的默认值 */
export const DEFAULT_TEMPERATURE = 1;

/** 允许的区间：OpenAI / 多数兼容网关是 0~2 */
export const TEMPERATURE_MIN = 0;
export const TEMPERATURE_MAX = 2;

function modelNameOf(model) {
  if (typeof model === 'string') return model;
  return typeof model?.model === 'string' ? model.model : '';
}

/**
 * 这个模型的 temperature 是否被锁死（只接受 1、不许改）。
 * @param {string | { model?: string } | null | undefined} model 模型对象或 model 字段本身
 * @returns {boolean}
 */
export function isTemperatureLockedModel(model) {
  return modelNameOf(model).trim().toLowerCase() === TEMPERATURE_LOCKED_MODEL;
}

/**
 * 把配置里写的 temperature 规范成：number（有效，已夹到 0~2）| null（= 不传）。
 * 空串 / null / undefined / 非数字 / NaN 一律按「不填」处理。
 * @param {unknown} value
 * @returns {number | null}
 */
export function normalizeModelTemperature(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  return Math.min(TEMPERATURE_MAX, Math.max(TEMPERATURE_MIN, n));
}

/**
 * 这次请求实际要不要带 temperature、带多少。
 *   · 锁死模型（kimi-k3.2-flash）→ 恒为 1；
 *   · 配置填了有效数字 → 发那个值；
 *   · 没填 → undefined（**请求体里不要带 temperature 字段**）。
 * @param {{ model?: string, temperature?: unknown } | null | undefined} model
 * @returns {number | undefined}
 */
export function resolveRequestTemperature(model) {
  if (isTemperatureLockedModel(model)) return DEFAULT_TEMPERATURE;
  const t = normalizeModelTemperature(model?.temperature);
  return t === null ? undefined : t;
}

/**
 * 保存模型配置时把每条模型的 temperature 落成规范值：
 *   · 锁死模型 → 强制写成 1；
 *   · 有效数字 → 保留（夹到 0~2）；
 *   · 没填 / 无效 → 删掉这个字段（= 不传）。
 * 返回新数组（不改入参）。
 * @template T
 * @param {T[]} models
 * @returns {T[]}
 */
export function sanitizeModelsTemperature(models) {
  const list = Array.isArray(models) ? models : [];
  return list.map((m) => {
    if (!m || typeof m !== 'object') return m;
    const next = { ...m };
    if (isTemperatureLockedModel(next)) {
      next.temperature = DEFAULT_TEMPERATURE;
      return next;
    }
    const t = normalizeModelTemperature(next.temperature);
    if (t === null) delete next.temperature;
    else next.temperature = t;
    return next;
  });
}

export default {
  TEMPERATURE_LOCKED_MODEL,
  DEFAULT_TEMPERATURE,
  TEMPERATURE_MIN,
  TEMPERATURE_MAX,
  isTemperatureLockedModel,
  normalizeModelTemperature,
  resolveRequestTemperature,
  sanitizeModelsTemperature,
};
