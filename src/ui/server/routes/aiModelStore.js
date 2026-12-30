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
// ai-model-form 的 SavedModelList 组件（设置 → AI 模型配置的模型列表 UI）
// 的后端适配层。
//
// 为什么需要这一层：
//   包的 SavedModelList 通过 /api/ai-model/models/* 读写「已保存模型」。包自带中间件
//   把那批模型放在进程内存 Map 里（重启即丢），而本仓库的模型真相源是
//   ~/.zen-gitsync/config.json 的 models[]（CLI `g ai` / 各 AI 路由都从这里取）。
//   所以这组路由挂在包中间件**之前**，接管模型 CRUD / 导入导出 / 连通性测试 / 额度：
//     · 列表读 resolveModels(raw)（含内置默认模型），写回落 raw.models 并写盘；
//     · 额度和连通性测试复用包的 queryModelQuota + 本仓库的 buildAiChatRequest；
//     · 「按接口地址拉模型清单」「服务商预设」交给包中间件；拉清单时若前端没带
//       x-api-key（编辑已有模型号 Key 留空），先按 endpoint 注入配置里存的 Key 再放行。
//
// 组件要求模型 id 是 number（它用 Number(id) 整理状态表），而 config.json 里的 id 是
// 字符串（model-xxx）。这里对字符串 id 做稳定哈希得到数字 id：删除/重排别的模型时
// 数字 id 不变，组件按 id 记的连通状态就不会错位。
// ─────────────────────────────────────────────────────────────

import express from 'express';
import { queryModelQuota } from 'ai-model-form';
import config from '../../../config.js';
import {
  resolveModels,
  normalizeModelHubConfig,
  normalizeModelHubUrl,
  DEFAULT_MODEL_HUB_URL,
} from '../../../config.js';
import { buildAiChatRequest } from '../../../utils/aiEndpoint.js';
import { normalizeModelTemperature, sanitizeModelsTemperature } from '../../../utils/modelTemperature.js';
import { ensureSystemCaTrusted } from '../../../cloudRelay/client.js';
import logger from '../utils/logger.js';

const TEST_TIMEOUT_MS = 30000;
const HUB_SYNC_TIMEOUT_MS = 20000;

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function maskApiKey(apiKey) {
  const key = text(apiKey);
  if (!key) return '';
  if (key.length <= 10) return '****';
  return `${key.slice(0, 6)}****${key.slice(-4)}`;
}

/** 字符串 id → 稳定的 32 位正整数（FNV-1a）。config.json 的 id 是字符串，组件要 number。 */
function hashId(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

function stringIdOf(model, index) {
  return text(model?.id) || `${text(model?.baseURL)}|${text(model?.model)}|${index}`;
}

/** 为当前模型列表生成「数字 id ↔ 下标」映射；碰撞时顺延，保证同一列表内唯一。 */
function buildIdIndex(models) {
  const used = new Set();
  const byNumeric = new Map();
  const numericIds = [];
  models.forEach((m, idx) => {
    let numeric = hashId(stringIdOf(m, idx));
    while (used.has(numeric)) numeric = (numeric + 1) >>> 0 || 1;
    used.add(numeric);
    byNumeric.set(numeric, idx);
    numericIds.push(numeric);
  });
  return { byNumeric, numericIds };
}

function modelLabelOf(model) {
  return text(model?.name) || text(model?.model) || '未命名模型';
}

/** 对外脱敏视图：与包中间件 publicModel 同形（明文 Key / AK / SK 永不下发）。 */
function publicModel(model, numericId) {
  const apiKey = text(model?.apiKey);
  return {
    id: numericId,
    endpoint: text(model?.baseURL),
    modelName: text(model?.model),
    displayName: text(model?.name) || text(model?.model),
    apiKeyMasked: maskApiKey(apiKey),
    hasAkSk: Boolean(text(model?.accessKeyId) && text(model?.secretAccessKey)),
    isDefault: Boolean(model?.isDefault),
  };
}

function listPublic(models) {
  const { numericIds } = buildIdIndex(models);
  return models.map((m, idx) => publicModel(m, numericIds[idx]));
}

function newStringId(displayName, models) {
  const slug = (text(displayName) || 'model')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 24) || 'model';
  const existing = new Set(models.map(m => text(m?.id)));
  const base = `model-${slug}-${Date.now().toString(36)}`;
  let id = base;
  let n = 2;
  while (existing.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  return id;
}

function validateEndpoint(endpoint) {
  try {
    const u = new URL(endpoint);
    if (!['http:', 'https:'].includes(u.protocol)) return false;
    return true;
  } catch {
    return false;
  }
}

/** 对外的模型中心同步设置视图：明文 apiKey 永不下发（与模型列表同一口径）。 */
function hubSettingsView(cfg) {
  const hub = normalizeModelHubConfig(cfg);
  return {
    enabled: hub.enabled,
    url: hub.url,
    apiKey: '',
    apiKeyMasked: maskApiKey(hub.apiKey),
    hasApiKey: Boolean(text(hub.apiKey)),
    lastSyncAt: hub.lastSyncAt,
    lastSyncResult: hub.lastSyncResult,
    defaultUrl: DEFAULT_MODEL_HUB_URL,
  };
}

/** 由 endpoint+model 生成稳定 id（重复同步同一模型 id 不变，避免组件状态错位）。 */
function stableHubModelId(endpoint, model, usedIds) {
  const key = `${endpoint}\u0000${model}`;
  const base = `model-hub-${hashId(key).toString(36)}`;
  let id = base;
  let n = 2;
  while (usedIds.has(id)) {
    id = `${base}-${n}`;
    n += 1;
  }
  usedIds.add(id);
  return id;
}

function hubRecordFromItem(item, endpoint, modelName, id, isDefault, existing = null) {
  const record = {
    id,
    name: text(item?.name) || modelName,
    baseURL: endpoint,
    model: modelName,
    apiKey: typeof item?.apiKey === 'string' ? item.apiKey : '',
    isDefault: Boolean(isDefault),
    source: 'hub',
    hubId: text(item?.hub_id) || text(item?.hubId) || `${endpoint}|${modelName}`,
  };
  if (text(item?.accessKeyId)) record.accessKeyId = text(item.accessKeyId);
  if (text(item?.secretAccessKey)) record.secretAccessKey = text(item.secretAccessKey);
  // 模型中心不下发 temperature：合并时保留本地已配的值（用户手动设过的不能被同步抹掉）。
  // kimi-k3.2-flash 由 sanitizeModelsTemperature 统一强制成 1（这里照原样带过去即可）。
  const previousTemperature = normalizeModelTemperature(existing?.temperature);
  if (previousTemperature !== null) record.temperature = previousTemperature;
  return record;
}

/**
 * 把模型中心返回的 models[] 合并进当前模型列表（纯函数，方便测试/复用）。
 *   · 按 endpoint+model 匹配已有条目：保留原 id，更新内容并打标 source:'hub' + hubId
 *   · 上一次 source==='hub' 但这次没拉到的条目删除
 *   · 非 hub 来源的本地模型原样保留
 *   · hub 的 isDefault 只在本地当前没有任何默认模型时采用，不覆盖用户已有默认
 */
function mergeHubModels(currentModels, hubItems) {
  const current = Array.isArray(currentModels) ? currentModels : [];
  const existingDefault = current.some(m => m?.isDefault === true);
  const usedIds = new Set(current.map(m => text(m?.id)).filter(Boolean));

  const hubMap = new Map();
  const errors = [];
  let invalidSkipped = 0;
  for (const item of hubItems) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) {
      invalidSkipped += 1;
      errors.push('跳过格式不正确的模型条目');
      continue;
    }
    const endpoint = text(item.endpoint || item.baseURL).replace(/\/+$/, '');
    const modelName = text(item.model || item.modelName);
    if (!endpoint || !modelName || !validateEndpoint(endpoint)) {
      invalidSkipped += 1;
      errors.push(`跳过无效模型条目: ${modelName || text(item.name) || '(未命名)'}`);
      continue;
    }
    hubMap.set(`${endpoint}\u0000${modelName}`, { item, endpoint, modelName });
  }

  const next = [];
  let synced = 0;
  let removed = 0;
  let keptLocal = 0;
  let adoptedDefault = existingDefault;
  const matchedKeys = new Set();

  const mergeExisting = (existing, key, entry) => {
    matchedKeys.add(key);
    const id = text(existing?.id) || stableHubModelId(entry.endpoint, entry.modelName, usedIds);
    usedIds.add(id);
    const wantDefault = existingDefault
      ? existing?.isDefault === true
      : (!adoptedDefault && entry.item?.isDefault === true);
    if (wantDefault && !existingDefault) adoptedDefault = true;
    next.push(hubRecordFromItem(entry.item, entry.endpoint, entry.modelName, id, wantDefault, existing));
    synced += 1;
  };

  for (const m of current) {
    const endpoint = text(m?.baseURL).replace(/\/+$/, '');
    const modelName = text(m?.model);
    const key = `${endpoint}\u0000${modelName}`;
    const entry = hubMap.get(key);
    if (m?.source === 'hub') {
      if (!entry || matchedKeys.has(key)) {
        removed += 1;
        continue;
      }
      mergeExisting(m, key, entry);
    } else if (entry && !matchedKeys.has(key)) {
      // 本地模型与 hub 条目同 endpoint+model：hub 接管该槽位但保留原 id
      mergeExisting(m, key, entry);
    } else {
      next.push({ ...m });
      keptLocal += 1;
    }
  }

  for (const [key, entry] of hubMap) {
    if (matchedKeys.has(key)) continue;
    matchedKeys.add(key);
    const id = stableHubModelId(entry.endpoint, entry.modelName, usedIds);
    const wantDefault = !existingDefault && !adoptedDefault && entry.item?.isDefault === true;
    if (wantDefault) adoptedDefault = true;
    next.push(hubRecordFromItem(entry.item, entry.endpoint, entry.modelName, id, wantDefault));
    synced += 1;
  }

  // 原本的默认模型可能刚好是被删掉的 hub 条目：落到 hub 首选/第一条，保证列表有默认
  if (next.length > 0 && !next.some(m => m?.isDefault === true)) {
    const preferred = next.find((m) => {
      const entry = hubMap.get(`${text(m?.baseURL)}\u0000${text(m?.model)}`);
      return entry?.item?.isDefault === true;
    }) || next.find(m => m?.source === 'hub') || next[0];
    preferred.isDefault = true;
  }

  return { next, synced, removed, keptLocal, errors, invalidSkipped };
}

/**
 * 连通性探测。口径与包里的 testModelConnection 保持一致（429 限流/额度、400 按错误码
 * 区分「探活参数被拒」和「模型不可用」、401/403/404 给可读提示）。
 *
 * 外层统一补 latencyMs：ai-model-form 的「已连接」标签会把它显示成 `xxxms` / `x.xs`
 * （成功与失败分支都读），本适配层先于包中间件接管 /ai-model/models/:id/test，
 * 不返回这个字段的话界面上就只剩「已连接」、延迟位一直空着（2026-12-25 实测）。
 */
async function probeModel(options) {
  const started = Date.now();
  const result = await probeModelOnce(options);
  return { ...result, latencyMs: Date.now() - started };
}

/** 模型连通性指纹：endpoint / model / key 任一变更后，旧的测试结果立即作废。 */
function modelFingerprint(model) {
  return hashId(`${text(model?.baseURL)}\u0000${text(model?.model)}\u0000${text(model?.apiKey)}`);
}

function rememberProbe(model, result) {
  return {
    ok: Boolean(result?.ok),
    latencyMs: Number.isFinite(result?.latencyMs) ? result.latencyMs : null,
    message: typeof result?.message === 'string' ? result.message : '',
    testedAt: Date.now(),
    fingerprint: modelFingerprint(model),
  };
}

function publicProbeStatus(hit) {
  if (!hit) return null;
  return { ok: hit.ok, latencyMs: hit.latencyMs, message: hit.message, testedAt: hit.testedAt };
}

async function probeModelOnce({ endpoint, modelName, apiKey, timeoutMs = TEST_TIMEOUT_MS }) {
  let req;
  try {
    req = buildAiChatRequest({ baseURL: endpoint, model: modelName, apiKey });
  } catch (err) {
    return { ok: false, message: err?.message || String(err) };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(req.url, {
      method: 'POST',
      headers: req.headers,
      body: JSON.stringify({
        model: modelName,
        messages: [{ role: 'user', content: 'hi' }],
        max_tokens: 1,
        stream: false,
      }),
      signal: controller.signal,
    });
    const raw = await res.text().catch(() => '');
    let err = {};
    try {
      const parsed = raw ? JSON.parse(raw) : {};
      if (parsed && typeof parsed.error === 'object' && parsed.error) err = parsed.error;
      else if (parsed && typeof parsed.error === 'string') err = { message: parsed.error };
      else err = parsed || {};
    } catch { /* 非 JSON 错误体：下面按状态码兜底 */ }
    const detail = typeof err?.message === 'string' ? err.message : '';
    const code = typeof err?.code === 'string' ? err.code : '';

    if (res.ok) return { ok: true, message: '连接成功', status: res.status };
    if (res.status === 429) {
      return { ok: false, message: `接口限流或额度不足 (429)${detail ? `：${detail}` : ''}` };
    }
    if (res.status === 400) {
      const blob = `${code} ${detail}`;
      if (/unsupported[_\s-]?model|must be called via|is not supported on this endpoint/i.test(blob)) {
        return { ok: false, message: `模型 "${modelName}" 在该接口不可用 (400)${detail ? `：${detail}` : ''}` };
      }
      if (/rate.?limit|quota|throttl|too many|overload|busy|concurrenc/i.test(blob)) {
        return { ok: false, message: `接口限流或额度不足 (400)${detail ? `：${detail}` : ''}` };
      }
      return { ok: true, message: '连接成功', status: 400 };
    }
    if (res.status === 401) return { ok: false, message: 'API Key 无效或未授权 (401)' };
    if (res.status === 403) {
      return { ok: false, message: `无访问权限 (403)${detail ? `：${detail}` : ''}` };
    }
    if (res.status === 404) {
      return { ok: false, message: `模型 "${modelName}" 不存在 (404)` };
    }
    return { ok: false, message: `服务器返回错误: ${res.status}${detail ? `：${detail}` : ''}` };
  } catch (err) {
    if (err?.name === 'AbortError') {
      return { ok: false, message: `连接超时 (>${Math.round(timeoutMs / 1000)}s)` };
    }
    return { ok: false, message: `连接失败: ${err?.message || err}` };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * 创建 SavedModelList 的配置存储路由（挂载在 /api 下、包中间件之前）。
 * @param {{ configManager?: object }} [options]
 */
export function createAiModelConfigRouter({ configManager = config } = {}) {
  const router = express.Router();
  /** 最近一次连通性测试结果：按 config.json 字符串模型 id 缓存，供对话页模型下拉复用 */
  const probeStatus = new Map();

  /** 读原始配置 + 当前生效模型列表（内置默认模型不落盘，必须走 resolveModels） */
  async function loadModels() {
    const raw = await configManager.readRawConfigFile();
    return { raw, models: resolveModels(raw) };
  }

  /** 按数字 id（包中间件口径）或字符串 id（config.json 口径）定位模型 */
  function resolveModelRef(models, rawId) {
    const { byNumeric, numericIds } = buildIdIndex(models);
    const raw = text(rawId);
    let idx = byNumeric.get(Number(raw));
    if (idx === undefined) idx = models.findIndex((m, i) => stringIdOf(m, i) === raw);
    if (idx === undefined || idx < 0) return null;
    return { model: models[idx], numericId: numericIds[idx], stringId: stringIdOf(models[idx], idx) };
  }

  /** 写回模型列表；默认模型切换补一行日志，方便事后追溯"谁把默认换了" */
  async function saveModels(raw, nextModels, prevModels) {
    const prevDefault = prevModels.find(m => m?.isDefault) || null;
    // temperature 在这里统一收口：kimi-k3.2-flash 强制写成 1；有效数字保留（夹到 0~2）；
    // 没填 / 无效就删掉字段（= 请求时不带 temperature，交给供应商默认）。
    // 所有写入口（新增 / 编辑 / 复制 / 排序 / 设默认 / 删除 / 模型中心同步）都经过这里。
    raw.models = sanitizeModelsTemperature(nextModels);
    if (nextModels.length === 0) raw.modelsSeeded = true;
    await configManager.writeRawConfigFile(raw);
    const nextDefault = nextModels.find(m => m?.isDefault) || null;
    if ((prevDefault?.id || '') !== (nextDefault?.id || '')) {
      logger.info(
        `[config] 默认模型: ${prevDefault ? modelLabelOf(prevDefault) : '（未设置）'}`
        + ` → ${nextDefault ? modelLabelOf(nextDefault) : '（未设置）'}`
      );
    }
  }

  const wrap = (fn) => (req, res, next) => {
    Promise.resolve(fn(req, res, next)).catch((err) => {
      logger.warn(`[ai-model-store] ${req.method} ${req.originalUrl} 失败: ${err?.message || err}`);
      if (!res.headersSent) res.status(500).json({ ok: false, message: err?.message || String(err) });
    });
  };

  // GET /ai-model/models?endpoint=：编辑已有模型时表单只有脱敏 Key（apiKey 留空），
  // 组件不会带 x-api-key，包中间件就没有 Key 去拉上游 /models，只回内置兜底清单
  // （MiniMax 只剩 minimax-m2.7 一条，用户看到就是"模型列表没获取到"）。
  // 这里在未带请求头 Key 时按 endpoint 找回配置里存的 Key 注入给包中间件；用户填了
  // 新 Key 则保留原请求头不改。其余 provider 预设请求（未匹配到已存模型）照旧 next()。
  router.get('/ai-model/models', wrap(async (req, res, next) => {
    if (text(req.headers['x-api-key'])) return next();
    const endpoint = text(req.query?.endpoint).replace(/\/+$/, '');
    if (!endpoint) return next();
    const { models } = await loadModels();
    const matches = models.filter(
      m => text(m?.baseURL).replace(/\/+$/, '') === endpoint && text(m?.apiKey)
    );
    if (!matches.length) return next();
    const hit = matches.find(m => m?.isDefault) || matches[0];
    req.headers['x-api-key'] = text(hit.apiKey);
    next();
  }));

  // 模型列表（脱敏）
  router.get('/ai-model/models/saved', wrap(async (_req, res) => {
    const { models } = await loadModels();
    res.json({ models: listPublic(models) });
  }));

  // 最近一次连通性检测结果（按 config.json 字符串模型 id 索引）。
  // SavedModelList 的检测结果只留在页面内存里，对话页模型下拉打开时从这里取，
  // 未检测/已过期的再按需补测；模型配置改过则视为过期。
  router.get('/ai-model/models/status', wrap(async (_req, res) => {
    const { models } = await loadModels();
    const statuses = {};
    models.forEach((m, idx) => {
      const id = stringIdOf(m, idx);
      const hit = probeStatus.get(id);
      if (!hit || hit.fingerprint !== modelFingerprint(m)) return;
      statuses[id] = publicProbeStatus(hit);
    });
    res.json({ ok: true, statuses });
  }));

  // 复用已保存供应商的凭据：按 endpoint 取回该供应商当前保存的 API Key。
  // 列表只给脱敏 Key，添加同供应商的另一个模型时需要明文 Key 才能保存/测试；
  // 同 endpoint 有多个 Key 时优先取默认模型那条，否则取最后一条。
  router.get('/ai-model/provider-credential', wrap(async (req, res) => {
    const endpoint = text(req.query?.endpoint).replace(/\/+$/, '');
    if (!endpoint) return res.status(400).json({ message: '缺少必填参数: endpoint' });
    const { models } = await loadModels();
    const matches = models.filter(
      m => text(m?.baseURL).replace(/\/+$/, '') === endpoint && text(m?.apiKey)
    );
    if (!matches.length) return res.status(404).json({ message: '该供应商暂无已保存的凭据' });
    const hit = matches.find(m => m?.isDefault) || matches[matches.length - 1];
    res.json({
      endpoint: text(hit.baseURL),
      apiKey: text(hit.apiKey),
      accessKeyId: text(hit.accessKeyId),
      secretAccessKey: text(hit.secretAccessKey),
    });
  }));

  // 导出（含明文 Key，仅本机接口；与包中间件 export 同形）
  router.get('/ai-model/models/export', wrap(async (_req, res) => {
    const { models } = await loadModels();
    res.json({
      version: 1,
      exportedAt: new Date().toISOString(),
      models: models.map(m => ({
        endpoint: text(m?.baseURL),
        modelName: text(m?.model),
        displayName: text(m?.name) || text(m?.model),
        apiKey: text(m?.apiKey),
        ...(text(m?.accessKeyId)
          ? { accessKeyId: text(m.accessKeyId), secretAccessKey: text(m.secretAccessKey) }
          : {}),
        isDefault: Boolean(m?.isDefault),
      })),
    });
  }));

  // 导入：按 endpoint + modelName + apiKey 去重；文件里标记 isDefault 的成为默认
  router.post('/ai-model/models/import', express.json(), wrap(async (req, res) => {
    const body = req.body;
    const list = Array.isArray(body) ? body : (Array.isArray(body?.models) ? body.models : null);
    if (!list) return res.status(400).json({ message: '导入数据格式不正确：缺少 models 数组' });

    const { raw, models } = await loadModels();
    const next = models.slice();
    const seen = new Set(next.map(m => `${text(m?.baseURL)}\u0000${text(m?.model)}\u0000${text(m?.apiKey)}`));
    let imported = 0;
    let skipped = 0;
    let madeDefault = false;

    for (const item of list) {
      if (!item || typeof item !== 'object') { skipped += 1; continue; }
      const endpoint = text(item.endpoint);
      const modelName = text(item.modelName);
      if (!endpoint || !modelName || !validateEndpoint(endpoint)) { skipped += 1; continue; }
      const apiKey = typeof item.apiKey === 'string' ? item.apiKey : '';
      const dedupeKey = `${endpoint}\u0000${modelName}\u0000${apiKey}`;
      if (seen.has(dedupeKey)) { skipped += 1; continue; }
      seen.add(dedupeKey);

      const displayName = text(item.displayName) || modelName;
      const record = {
        id: newStringId(displayName, next),
        name: displayName,
        baseURL: endpoint,
        model: modelName,
        apiKey,
        isDefault: next.length === 0,
      };
      if (text(item.accessKeyId)) record.accessKeyId = text(item.accessKeyId);
      if (text(item.secretAccessKey)) record.secretAccessKey = text(item.secretAccessKey);
      next.push(record);
      imported += 1;
      if (item.isDefault === true && !madeDefault) {
        for (const m of next) m.isDefault = m === record;
        madeDefault = true;
      }
    }

    if (imported > 0) await saveModels(raw, next, models);
    const { numericIds } = buildIdIndex(next);
    const defaultModel = next.find(m => m?.isDefault);
    const defaultIdx = defaultModel ? next.indexOf(defaultModel) : -1;
    res.json({
      imported,
      skipped,
      defaultId: defaultIdx >= 0 ? numericIds[defaultIdx] : null,
      models: next.map((m, idx) => publicModel(m, numericIds[idx])),
    });
  }));

  // 新增模型
  router.post('/ai-model/models', express.json(), wrap(async (req, res) => {
    const { endpoint, modelName, displayName, apiKey, accessKeyId, secretAccessKey } = req.body || {};
    const ep = text(endpoint);
    const mn = text(modelName);
    if (!ep || !mn) return res.status(400).json({ message: '缺少必填参数: endpoint 或 modelName' });
    if (!validateEndpoint(ep)) return res.status(400).json({ message: '接口地址格式不正确' });

    const { raw, models } = await loadModels();
    const name = text(displayName) || mn;
    const record = {
      id: newStringId(name, models),
      name,
      baseURL: ep,
      model: mn,
      apiKey: typeof apiKey === 'string' ? apiKey : '',
      isDefault: models.length === 0,
    };
    if (text(accessKeyId)) record.accessKeyId = text(accessKeyId);
    if (text(secretAccessKey)) record.secretAccessKey = text(secretAccessKey);

    const next = [...models, record];
    await saveModels(raw, next, models);
    const { numericIds } = buildIdIndex(next);
    res.status(201).json({
      id: numericIds[numericIds.length - 1],
      message: '保存成功',
      model: publicModel(record, numericIds[numericIds.length - 1]),
    });
  }));

  // 连通性测试（新增/编辑表单里那个「测试连接」）
  // 带明文 Key 的请求直接放给包中间件（它支持同域多协议族，如 OpenCode/Command Code）；
  // 编辑旧模型且 Key 留空时，包中间件的内存清单里找不到这条，这里按数字 id 从
  // config.json 取回存储的 Key 补进 body 再交给它。
  router.post('/ai-model/test', wrap(async (req, res, next) => {
    const body = req.body || {};
    const explicitKey = typeof body.apiKey === 'string' && body.apiKey.trim().length > 0;
    if (explicitKey || body.id == null) return next();
    const { models } = await loadModels();
    const idx = buildIdIndex(models).byNumeric.get(Number(body.id));
    if (idx === undefined) return next();
    req.body.apiKey = text(models[idx]?.apiKey);
    return next();
  }));

  // 保存优先级顺序（SavedModelList 拖动排序）：ids 是当前全部模型数字 id 的完整排列。
  // config.json 的 models[] 顺序就是优先级顺序，自动切换时按数组顺序取第一个可用模型。
  router.post('/ai-model/models/reorder', express.json(), wrap(async (req, res) => {
    const rawIds = req.body?.ids;
    if (!Array.isArray(rawIds)) return res.status(400).json({ message: '缺少必填参数: ids' });
    const ids = rawIds.map((v) => Number(v));
    if (ids.some((n) => !Number.isInteger(n))) return res.status(400).json({ message: 'ids 必须是数字数组' });

    const { raw, models } = await loadModels();
    const { byNumeric } = buildIdIndex(models);
    const seen = new Set();
    const next = [];
    for (const id of ids) {
      const idx = byNumeric.get(id);
      if (idx === undefined || seen.has(idx)) {
        return res.status(400).json({ message: '模型列表已变化，请刷新后重试' });
      }
      seen.add(idx);
      next.push(models[idx]);
    }
    if (next.length !== models.length) {
      return res.status(400).json({ message: '模型列表已变化，请刷新后重试' });
    }
    await saveModels(raw, next, models);
    res.json({ ok: true, message: '排序已保存' });
  }));

  // 设默认
  router.post('/ai-model/models/:id/default', wrap(async (req, res) => {
    const { raw, models } = await loadModels();
    const idx = buildIdIndex(models).byNumeric.get(Number(req.params.id));
    if (idx === undefined) return res.status(404).json({ message: '模型不存在' });
    const next = models.map((m, i) => ({ ...m, isDefault: i === idx }));
    await saveModels(raw, next, models);
    res.json({ id: Number(req.params.id), message: '已设为默认模型' });
  }));

  // 复制一份配置（不抢默认）
  router.post('/ai-model/models/:id/copy', express.json(), wrap(async (req, res) => {
    const { raw, models } = await loadModels();
    const idx = buildIdIndex(models).byNumeric.get(Number(req.params.id));
    if (idx === undefined) return res.status(404).json({ message: '模型不存在' });
    const source = models[idx];
    const bodyName = typeof req.body?.displayName === 'string' ? req.body.displayName.trim() : '';
    const displayName = bodyName || `${modelLabelOf(source)} 副本`;
    const clone = {
      ...source,
      id: newStringId(displayName, models),
      name: displayName,
      isDefault: false,
    };
    const next = [...models, clone];
    await saveModels(raw, next, models);
    const { numericIds } = buildIdIndex(next);
    const newNumericId = numericIds[numericIds.length - 1];
    res.status(201).json({
      id: newNumericId,
      message: '复制成功',
      model: publicModel(clone, newNumericId),
    });
  }));

  // 已保存模型连通性测试（同时接受数字 id 与 config.json 字符串 id）
  router.post('/ai-model/models/:id/test', wrap(async (req, res) => {
    const { models } = await loadModels();
    const ref = resolveModelRef(models, req.params.id);
    if (!ref) return res.status(404).json({ ok: false, message: '模型不存在' });
    const result = await probeModel({
      endpoint: text(ref.model?.baseURL),
      modelName: text(ref.model?.model),
      apiKey: text(ref.model?.apiKey),
    });
    probeStatus.set(ref.stringId, rememberProbe(ref.model, result));
    res.json({ id: ref.numericId, ...result });
  }));

  // 额度 / 余额（复用包的 queryModelQuota，支持 DeepSeek/OpenRouter/Moonshot/智谱/MiniMax/Kimi/OpenCode/火山套餐）
  router.get('/ai-model/models/:id/quota', wrap(async (req, res) => {
    const { models } = await loadModels();
    const idx = buildIdIndex(models).byNumeric.get(Number(req.params.id));
    if (idx === undefined) return res.status(404).json({ ok: false, message: '模型不存在' });
    const m = models[idx];
    const record = {
      endpoint: text(m?.baseURL),
      apiKey: text(m?.apiKey),
      accessKeyId: text(m?.accessKeyId),
      secretAccessKey: text(m?.secretAccessKey),
    };
    const result = await queryModelQuota(record);
    res.json(result);
  }));

  // 编辑模型（API Key / AK / SK 留空保持原值）
  router.put('/ai-model/models/:id', express.json(), wrap(async (req, res) => {
    const { raw, models } = await loadModels();
    const numericId = Number(req.params.id);
    const idx = buildIdIndex(models).byNumeric.get(numericId);
    if (idx === undefined) return res.status(404).json({ message: '模型不存在' });

    const body = req.body || {};
    const next = models.map((m, i) => ({ ...m }));
    const target = next[idx];
    if (body.endpoint !== undefined) {
      const ep = text(body.endpoint);
      if (!ep) return res.status(400).json({ message: '缺少必填参数: endpoint' });
      if (!validateEndpoint(ep)) return res.status(400).json({ message: '接口地址格式不正确' });
      target.baseURL = ep;
    }
    if (body.modelName !== undefined) {
      const mn = text(body.modelName);
      if (!mn) return res.status(400).json({ message: '缺少必填参数: modelName' });
      target.model = mn;
    }
    if (body.displayName !== undefined) {
      target.name = text(body.displayName) || text(target.model);
    }
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) target.apiKey = body.apiKey;
    if (typeof body.accessKeyId === 'string' && body.accessKeyId.trim()) target.accessKeyId = body.accessKeyId.trim();
    if (typeof body.secretAccessKey === 'string' && body.secretAccessKey.trim()) target.secretAccessKey = body.secretAccessKey.trim();

    await saveModels(raw, next, models);
    res.json({ id: numericId, message: '更新成功', model: publicModel(target, numericId) });
  }));

  // 删除模型；删的是默认则把剩余第一个提升为默认
  router.delete('/ai-model/models/:id', wrap(async (req, res) => {
    const { raw, models } = await loadModels();
    const numericId = Number(req.params.id);
    const idx = buildIdIndex(models).byNumeric.get(numericId);
    if (idx === undefined) return res.status(404).json({ message: '模型不存在' });

    const wasDefault = Boolean(models[idx]?.isDefault);
    const next = models.filter((_, i) => i !== idx).map(m => ({ ...m }));
    if (wasDefault && next.length > 0) next[0].isDefault = true;
    await saveModels(raw, next, models);

    let defaultId = null;
    if (next.length > 0) {
      const { numericIds } = buildIdIndex(next);
      const defIdx = next.findIndex(m => m?.isDefault);
      if (defIdx >= 0) defaultId = numericIds[defIdx];
    }
    res.json({ message: '删除成功', defaultId });
  }));

  // ── 模型中心同步：从用户的模型中心拉取已启用的模型并合并进 config.json 的 models[] ──
  // 串行化：同步是「读 raw → 合并 → 写 raw」，两个请求并发会互相覆盖对方刚写入的模型，
  // 用队列保证同一进程内一次只跑一个同步（写盘本身另有 config.js 的串行队列 + 原子写兜底）。
  let hubSyncChain = Promise.resolve();
  function withHubSyncLock(fn) {
    const run = () => fn();
    const p = hubSyncChain.then(run, run);
    hubSyncChain = p.then(() => {}, () => {});
    return p;
  }

  async function runHubSync() {
    const raw = await configManager.readRawConfigFile();
    const hub = normalizeModelHubConfig(raw?.modelHub);
    const startedAt = new Date().toISOString();

    const fail = async (message) => {
      raw.modelHub = { ...hub, lastSyncAt: startedAt, lastSyncResult: message };
      await configManager.writeRawConfigFile(raw);
      return {
        ok: false,
        message,
        lastSyncAt: startedAt,
        lastSyncResult: message,
      };
    };

    if (!hub.apiKey) return fail('未配置模型中心访问密钥，请先填写并保存');
    // 转发机上的泛域名证书链路不全（只发了叶证书），Node 自带 CA 会报
    // UNABLE_TO_GET_ISSUER_CERT_LOCALLY —— 和 cloudRelay 一样先把系统根并入默认 CA，
    // 否则默认地址 https://ai.flowdash.cn 在这里必失败（2026-12-26 实测）。
    ensureSystemCaTrusted();
    const baseUrl = normalizeModelHubUrl(hub.url) || DEFAULT_MODEL_HUB_URL;
    const syncUrl = `${baseUrl}/v1/sync/models`;

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), HUB_SYNC_TIMEOUT_MS);
    timer.unref?.();
    let resp;
    let bodyText = '';
    try {
      resp = await fetch(syncUrl, {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${hub.apiKey}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      bodyText = await resp.text().catch(() => '');
    } catch (err) {
      const message = err?.name === 'AbortError'
        ? `连接模型中心超时 (>${Math.round(HUB_SYNC_TIMEOUT_MS / 1000)}s)`
        : `连接模型中心失败：${err?.message || err}`;
      return fail(message);
    } finally {
      clearTimeout(timer);
    }

    if (resp.status === 401) return fail('模型中心访问密钥无效或已过期 (401)');
    if (resp.status === 403) return fail('模型中心拒绝访问：密钥无权读取模型 (403)');
    if (!resp.ok) {
      let detail = '';
      try {
        const parsed = bodyText ? JSON.parse(bodyText) : null;
        detail = text(parsed?.message) || text(parsed?.error);
      } catch { /* 非 JSON 错误体 */ }
      return fail(`模型中心返回错误：HTTP ${resp.status}${detail ? `：${detail}` : ''}`);
    }

    let data;
    try {
      data = JSON.parse(bodyText);
    } catch {
      return fail('模型中心返回格式不正确：响应不是有效 JSON');
    }
    if (!data || !Array.isArray(data.models)) {
      return fail('模型中心返回格式不正确：缺少 models 数组');
    }

    const { next, synced, removed, keptLocal, errors, invalidSkipped } = mergeHubModels(resolveModels(raw), data.models);
    const resultMessage = `同步成功：拉取 ${synced} 个，移除 ${removed} 个，保留本地 ${keptLocal} 个`
      + (invalidSkipped > 0 ? `，跳过无效 ${invalidSkipped} 个` : '');

    // temperature 统一在此收口（kimi-k3.2-flash 强制写成 1；无效值删掉）
    raw.models = sanitizeModelsTemperature(next);
    if (next.length === 0) raw.modelsSeeded = true;
    raw.modelHub = { ...hub, lastSyncAt: startedAt, lastSyncResult: resultMessage };
    await configManager.writeRawConfigFile(raw);

    return {
      ok: true,
      synced,
      removed,
      keptLocal,
      ...(errors.length ? { errors } : {}),
      message: resultMessage,
      lastSyncAt: startedAt,
      lastSyncResult: resultMessage,
    };
  }

  function runHubSyncLocked() {
    return withHubSyncLock(runHubSync);
  }

  // 读取当前模型中心同步设置（apiKey 只回脱敏与 hasApiKey，不回明文）
  router.get('/ai-model/hub-sync', wrap(async (_req, res) => {
    const raw = await configManager.readRawConfigFile();
    res.json({ ok: true, modelHub: hubSettingsView(raw?.modelHub) });
  }));

  // 保存模型中心同步设置；enabled=true 时保存后自动执行一次同步
  router.post('/ai-model/hub-sync', express.json(), wrap(async (req, res) => {
    const body = req.body || {};
    const raw = await configManager.readRawConfigFile();
    const current = normalizeModelHubConfig(raw?.modelHub);
    const patch = { ...current };

    if (body.enabled !== undefined) {
      if (typeof body.enabled !== 'boolean') {
        return res.status(400).json({ ok: false, message: 'enabled 必须是布尔值' });
      }
      patch.enabled = body.enabled;
    }
    if (body.url !== undefined) {
      if (typeof body.url !== 'string') {
        return res.status(400).json({ ok: false, message: '模型中心地址格式不正确' });
      }
      const normalizedUrl = normalizeModelHubUrl(body.url);
      if (!normalizedUrl) {
        return res.status(400).json({ ok: false, message: '模型中心地址格式不正确' });
      }
      patch.url = normalizedUrl;
    }
    // 访问密钥留空表示不修改（与模型编辑里 API Key 留空保持原值同一口径）
    if (typeof body.apiKey === 'string' && body.apiKey.trim()) {
      patch.apiKey = body.apiKey.trim();
    }

    const nextHub = normalizeModelHubConfig(patch);
    raw.modelHub = nextHub;
    await configManager.writeRawConfigFile(raw);

    const sync = nextHub.enabled ? await runHubSyncLocked() : null;
    const latestRaw = await configManager.readRawConfigFile();
    res.json({
      ok: true,
      modelHub: hubSettingsView(latestRaw?.modelHub),
      sync,
    });
  }));

  // 手动执行一次同步（不要求先打开开关）
  router.post('/ai-model/hub-sync/run', wrap(async (_req, res) => {
    const result = await runHubSyncLocked();
    const latestRaw = await configManager.readRawConfigFile();
    res.json({
      ...result,
      modelHub: hubSettingsView(latestRaw?.modelHub),
    });
  }));

  return router;
}

/**
 * 注册到 app：挂在 /api 下，必须在 createAiModelMiddleware() 之前注册，
 * 这样 /api/ai-model/models/* 的模型存储请求先由本路由处理，其余路径 next() 给包中间件。
 */
export function registerAiModelConfigRoutes({ app, configManager = config }) {
  app.use('/api', createAiModelConfigRouter({ configManager }));
}

export default registerAiModelConfigRoutes;
