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
// 进程内「模型健康度」表
//
// 背景（2026-12-30 用户报）：g ai 对话主模型失败后，备用候选是按配置顺序挨个撞的
// —— 先撞一个连接超时的，再撞一个 key 已经过期的，每次都白等一轮才轮得到能用的。
// 备用链应该「优先去找能用的」：刚确认不可用的模型（过期 key、余额不足、限流、超时…）
// 进冷却期，排到候选链最后；冷却期内尽量不占候选名额。冷却结束仍会再试。
//
// 口径：
//   · key = 规范化 baseURL + '\0' + 小写 model（同一个端点 + 同一个模型才算同一个模型）
//   · 失败按错误类型给不同冷却时长；`param`（参数错，如 temperature 只认 1）不是模型的
//     问题，不记冷却（改对参数重发就能好）
//   · 成功一次就清掉该模型的失败记录，并记下最近成功时刻（排序时「最近成功过的」靠前）
//   · 纯内存，进程重启即清空；不落盘、不读 config
// ─────────────────────────────────────────────────────────────

/** 各失败类型的冷却时长（毫秒） */
export const MODEL_COOLDOWN_MS = {
  auth: 30 * 60_000,     // 401/403：key 过期 / 无效，短期内不会自己好
  billing: 30 * 60_000,  // 402：余额不足 / 要充值
  missing: 30 * 60_000,  // 404：模型名不对 / 端点下没有这个模型
  quota: 5 * 60_000,     // 429：额度用完 / 限流，等一会儿可能恢复
  network: 2 * 60_000,   // 超时 / 连接失败
  other: 60_000,         // 其它未知错误
  param: 0,              // 请求参数问题，不算模型不可用
};

/** 失败记录：key -> { until, kind, message, at } */
const failures = new Map();
/** 最近一次成功时刻：key -> 时间戳 */
const lastSuccessAt = new Map();

/**
 * 模型在健康表里的键；缺 baseURL 或 model 返回空串（拿不到键就跳过，不影响调用）。
 * @param {{ baseURL?: string, model?: string } | null | undefined} model
 * @returns {string}
 */
export function modelHealthKey(model) {
  const base = String(model?.baseURL || '').trim().replace(/\/+$/, '').toLowerCase();
  const name = String(model?.model || '').trim().toLowerCase();
  if (!base || !name) return '';
  return `${base}\u0000${name}`;
}

/**
 * 把一次调用失败归类。判定顺序按「越具体越先」——401 的文案里也可能带 quota 字样，
 * 所以先认鉴权再看额度。
 * @param {any} err
 * @returns {'auth'|'billing'|'missing'|'quota'|'param'|'network'|'other'}
 */
export function classifyModelError(err) {
  if (!err) return 'other';
  const rawStatus = typeof err === 'object' ? (err.status ?? err.statusCode) : undefined;
  const status = Number(rawStatus);
  const msg = String(err?.message || err || '');

  if (status === 401 || status === 403
    || /api[\s_-]?key.{0,24}(expired|invalid|revoked)|invalid[\s_-]?api[\s_-]?key|unauthorized|authentication (failed|error)|鉴权失败|令牌已过期/i.test(msg)) {
    return 'auth';
  }
  if (status === 402
    || /insufficient[_\s-]?(balance|credit|funds)|first_recharge_required|billingReason|余额不足|请充值|欠费/i.test(msg)) {
    return 'billing';
  }
  if (status === 404 || /model[_\s-]?not[_\s-]?found|no such model|does not exist/i.test(msg)) {
    return 'missing';
  }
  if (status === 429
    || /rate[_\s-]?limit|too many requests|quota|额度|配额|用量上限|积分不足|购买积分|plan[_\s-]?(usage|quota)/i.test(msg)) {
    return 'quota';
  }
  if (status === 400 || status === 422
    || /temperature.{0,24}only\s*1|invalid.{0,16}(param|request)|bad request|参数(错误|不合法)/i.test(msg)) {
    return 'param';
  }
  if (status === 408 || (status >= 500 && status < 600)
    || /timeout|timed out|fetch failed|ECONNREFUSED|ECONNRESET|ENOTFOUND|EAI_AGAIN|UND_ERR|socket hang up|connect timeout/i.test(msg)) {
    return 'network';
  }
  return 'other';
}

/**
 * 记一次成功：清掉失败记录、刷新最近成功时刻。
 * @param {object} model
 * @param {number} [now]
 */
export function recordModelSuccess(model, now = Date.now()) {
  const key = modelHealthKey(model);
  if (!key) return;
  failures.delete(key);
  lastSuccessAt.set(key, now);
}

/**
 * 记一次失败：按错误类型让这个模型进冷却。
 * `param` 类失败只返回类型、不记冷却（模型本身没坏，是请求参数的问题）。
 * @param {object} model
 * @param {any} err
 * @param {number} [now]
 * @returns {string} 归类结果
 */
export function recordModelFailure(model, err, now = Date.now()) {
  const key = modelHealthKey(model);
  const kind = classifyModelError(err);
  if (!key) return kind;
  if (kind === 'param') return kind;
  const ms = Number.isFinite(MODEL_COOLDOWN_MS[kind]) ? MODEL_COOLDOWN_MS[kind] : MODEL_COOLDOWN_MS.other;
  if (!(ms > 0)) return kind;
  failures.set(key, {
    until: now + ms,
    kind,
    message: String(err?.message || err || '').slice(0, 300),
    at: now,
  });
  return kind;
}

function isKeyCoolingDown(key, now) {
  if (!key) return false;
  const f = failures.get(key);
  if (!f) return false;
  if (f.until <= now) {
    failures.delete(key);
    return false;
  }
  return true;
}

/**
 * 模型此刻是否在冷却期（刚失败过、还没到重试的时候）。
 * @param {object} model
 * @param {number} [now]
 */
export function isModelCoolingDown(model, now = Date.now()) {
  return isKeyCoolingDown(modelHealthKey(model), now);
}

/**
 * 按健康度给候选排序（稳定）：不在冷却的在前，冷却中的在后；
 * 不冷却的里面「最近成功过的」更靠前，其余保持原顺序。
 * @template T
 * @param {T[]} candidates
 * @param {number} [now]
 * @returns {T[]}
 */
export function orderCandidatesByHealth(candidates, now = Date.now()) {
  const list = Array.isArray(candidates) ? candidates : [];
  const entries = list.map((m, index) => ({ m, index, key: modelHealthKey(m) }));
  entries.sort((a, b) => {
    const ca = isKeyCoolingDown(a.key, now);
    const cb = isKeyCoolingDown(b.key, now);
    if (ca !== cb) return ca ? 1 : -1;
    const oa = a.key ? (lastSuccessAt.get(a.key) || 0) : 0;
    const ob = b.key ? (lastSuccessAt.get(b.key) || 0) : 0;
    if (oa !== ob) return ob - oa;
    return a.index - b.index;
  });
  return entries.map(e => e.m);
}

/**
 * 清空健康表。给测试用（每个断言尽量从干净状态开始）。
 * @param {number} [now]
 */
export function resetModelHealth() {
  failures.clear();
  lastSuccessAt.clear();
}

export default {
  MODEL_COOLDOWN_MS,
  modelHealthKey,
  classifyModelError,
  recordModelSuccess,
  recordModelFailure,
  isModelCoolingDown,
  orderCandidatesByHealth,
  resetModelHealth,
};
