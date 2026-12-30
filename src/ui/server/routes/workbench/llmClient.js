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
// OpenAI 兼容 LLM 客户端封装。
// 拆分自原 routes/workbench.js 454-635 行。
//
// 两个核心 API：
//   - callLlmJson(model, prompt, opts)         非流式，强制 json_object 返回
//   - callLlmStream(model, input, onDelta, opts)  SSE 流式，回调推送 thinking/content delta
// 配套：
//   - callLlmJsonWithRetry  自动重试一次
//   - cloneMsgContent       深拷贝消息 content（避免外部 mutation 污染请求）

import { stripThinkingBlocks, extractFirstJsonObject } from './jsonParse.js';
import { buildAiChatRequest, describeAiHttpError } from '../../../../utils/aiEndpoint.js';
import { resolveRequestTemperature } from '../../../../utils/modelTemperature.js';

/**
 * 推理模型的 `max_tokens` 是「思考 + 正文」**共用**的（见 callLlmStream 的注释）：
 * 预算给小了，思考把额度写满 → HTTP 200、`finish_reason='length'`、`content` 为空
 * （实测默认模型 deepseek-v4.1-flash 在「AI 启动建议」这份 prompt 上：
 * max_tokens=2000 时 reasoning_tokens=2000、正文 0 字节；加到 4000 就正常返回 JSON）。
 * 所以 callLlmJson 碰到「被截断 + 正文为空」时加预算重试一次。
 */
export const EMPTY_RETRY_MIN_TOKENS = 8000;
/** 重试预算上限：再截断就认命，别把一个失败请求滚成无底洞 */
export const EMPTY_RETRY_MAX_TOKENS = 16000;

/** 被截断且正文为空时，下一次重试给多少预算（翻倍，且不低于 8000、不高于上限） */
export function nextRetryBudget(current) {
  const base = Number.isFinite(current) && current > 0 ? current : 0;
  return Math.min(Math.max(base * 2, EMPTY_RETRY_MIN_TOKENS), EMPTY_RETRY_MAX_TOKENS);
}

/**
 * 把 fetch 的 `TypeError: fetch failed` 拆开：真正的原因藏在 err.cause 里
 * （ConnectTimeoutError / ENOTFOUND / CERT_* …）。不拆的话界面上只有一句
 * "fetch failed"，完全看不出是域名连不上、证书不对还是被限流。
 */
export function describeFetchError(err) {
  const message = String(err?.message || '');
  if (!/fetch failed/i.test(message)) return err;
  const cause = err?.cause;
  const causeCode = cause && typeof cause === 'object' ? cause.code : '';
  const code = causeCode || (err && typeof err === 'object' ? err.code : '') || '';
  const causeMsg = cause && typeof cause === 'object' && cause.message ? String(cause.message) : '';
  const detail = [
    causeMsg,
    code && !causeMsg.includes(String(code)) ? String(code) : '',
  ].filter(Boolean).join(' / ');
  const wrapped = new Error(detail ? `${message}: ${detail}` : message);
  wrapped.cause = err;
  if (code) wrapped.code = code;
  return wrapped;
}

// 非流式调用 LLM，要求返回 JSON 对象。
// 失败时抛错；成功时返回已 parse 的对象。
//
// 图片支持：opts.images 是 data URL 数组（如 'data:image/png;base64,...'）。
// 非多模态模型遇到 image_url 会忽略图片块，相当于退化成纯文本，不会报错。
//
// opts.maxTokens / opts.systemPrompt 是 2026-10-01 为静默看门狗补的（此前这个函数
// 既不带 system，也不限制输出长度）。两个都是**可选**：不传就与改前逐字一致，
// 现有调用点（targetResolver / aiContext 摘要 / 提示词生成）不受影响。
//   · maxTokens：推理模型的 max_tokens 是"思考 + 正文"共用的，不设的话就等于把
//     上限交给网关默认值 —— 判定这种"只要一个布尔值"的调用不值得赌那个默认值。
//   · systemPrompt：把判定口径（不可信数据 / 宁可不判）与用户消息分开，
//     免得跟任务正文混在同一段里被当成数据的一部分。
export async function callLlmJson(model, prompt, opts = {}) {
  const { timeoutMs = 60000, images = [], maxTokens, systemPrompt } = opts;
  const { default: fetch } = await import('node-fetch').catch(() => ({ default: globalThis.fetch }));
  const { url, headers } = buildAiChatRequest({
    baseURL: model.baseURL,
    model: model.model,
    apiKey: model.apiKey,
  });

  let userContent;
  if (Array.isArray(images) && images.length > 0) {
    userContent = [
      { type: 'text', text: prompt },
      ...images.map(img => ({ type: 'image_url', image_url: { url: img } }))
    ];
  } else {
    userContent = prompt;
  }

  const messages = [];
  if (systemPrompt) messages.push({ role: 'system', content: String(systemPrompt) });
  messages.push({ role: 'user', content: userContent });

  /** 单次尝试：发请求 + 解析 JSON。失败一律 throw，由外层决定要不要加预算重试 */
  async function attempt(budget) {
    // temperature 走统一的模型配置口径（默认不传；kimi-k3.2-flash 恒为 1）
    const temperature = resolveRequestTemperature(model);
    const payload = {
      model: model.model,
      messages,
      ...(temperature !== undefined ? { temperature } : {}),
      response_format: { type: 'json_object' },
      stream: false,
    };
    // 只在调用方真给了正整数时才写进 body：传 undefined 会序列化成 `"max_tokens": null`，
    // 有的网关把它当 0 处理 → 直接返回空正文
    if (Number.isFinite(budget) && budget > 0) payload.max_tokens = Math.floor(budget);
    const body = JSON.stringify(payload);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      let resp;
      try {
        resp = await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
      } catch (err) {
        // 超时是 controller.abort() 触发的，不是用户取消：转成普通错误，让上层
        // （runWithModelFallback）按一次失败去换下一个模型，而不是当成取消直接收手
        if (controller.signal.aborted) {
          const timeoutErr = new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)}s）`);
          timeoutErr.code = 'LLM_TIMEOUT';
          timeoutErr.cause = err;
          throw timeoutErr;
        }
        throw describeFetchError(err);
      }
      const data = await resp.json().catch(() => ({}));
      if (!resp.ok) throw new Error(data?.error?.message || `HTTP ${resp.status}`);
      const choice = data?.choices?.[0];
      const content = choice?.message?.content || '';
      if (!content.trim()) {
        const finishReason = String(choice?.finish_reason || '');
        if (finishReason === 'length') {
          const budgetNote = Number.isFinite(budget) && budget > 0 ? `，max_tokens=${Math.floor(budget)}` : '';
          const err = new Error(`LLM 输出预算被思考耗尽，正文为空（finish_reason=length${budgetNote}）`);
          err.code = 'LLM_EMPTY_TRUNCATED';
          err.finishReason = finishReason;
          throw err;
        }
        throw new Error('LLM 返回内容为空');
      }
      try {
        const cleaned = stripThinkingBlocks(content);
        return JSON.parse(extractFirstJsonObject(cleaned));
      } catch (err) {
        const snippet = content.length > 500 ? content.slice(0, 500) + '…' : content;
        throw new Error(`LLM 返回非 JSON 或被截断：${err.message}；原始内容片段：${snippet}`);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  try {
    return await attempt(maxTokens);
  } catch (err) {
    // 只有「被截断 + 正文为空」才加预算重试一次（推理模型这次想得多，不是接口坏了）
    if (err?.code !== 'LLM_EMPTY_TRUNCATED') throw err;
    return await attempt(nextRetryBudget(maxTokens));
  }
}

// 自动重试一次的包装。重试间隔 800ms * (i+1)。
export async function callLlmJsonWithRetry(model, prompt, opts = {}, retries = 1) {
  let lastErr;
  for (let i = 0; i <= retries; i++) {
    try {
      return await callLlmJson(model, prompt, opts);
    } catch (err) {
      lastErr = err;
      if (i < retries) {
        await new Promise(r => setTimeout(r, 800 * (i + 1)));
      }
    }
  }
  throw lastErr;
}

// 深拷贝 message content（字符串直接返回，数组浅拷贝每个 part）
export function cloneMsgContent(c) {
  if (typeof c === 'string') return c;
  if (Array.isArray(c)) return c.map(p => ({ ...p }));
  return c;
}

/**
 * 流式调用 OpenAI 兼容 LLM。每收到一个 chunk 调 onDelta 回调。
 * onDelta 接收 { thinking?: string, content?: string }，二选一。
 *   - reasoning_content / reasoning：部分模型（如 deepseek）放在 delta.reasoning_content
 *   - reasoning / reasoning_text：openai o1 风格
 *   - content：普通输出
 * 返回 { content, aborted, finishReason, usage }。
 *
 * finishReason / usage 是 2026-09-30 为进度报告补的：**推理模型的 max_tokens 是
 * "思考 + 正文"共用的**，思考写满预算时正文一个字都没有，返回的却是正常的 HTTP 200。
 * 上层只看到"content 为空"，分不清是"被截断"还是"模型就是不说话" ——
 *   截断（finish_reason='length'）→ 调大预算重试就能拿到；
 *   不吭声（finish_reason='stop'）→ 重试没用。
 * 值直接透传 provider 的原话；不支持 usage 的网关给 null，两个字段都只是"有则更好"。
 *
 * input 支持两种形态(判别 union):
 *   - string: 旧模式，拼成单条 user message，支持 opts.images 多模态
 *   - ChatMsg[]: 新模式(对话拆分)，直接作为 messages 发送；opts.images/systemPrompt 忽略
 *
 * 取消支持：opts.signal 是外部 AbortController.signal，触发后 controller.abort()，
 * 函数返回 { aborted: true }，不抛错——上层决定怎么处理。
 */
export async function callLlmStream(model, input, onDelta, opts = {}) {
  const { maxTokens = 2000, timeoutMs = 600000, signal, images = [], systemPrompt, sessionId } = opts;
  const { default: fetch } = await import('node-fetch').catch(() => ({ default: globalThis.fetch }));
  const { url, headers } = buildAiChatRequest({
    baseURL: model.baseURL,
    model: model.model,
    apiKey: model.apiKey,
    sessionId,
  });

  // 判别 input: string(旧,直接拆分)或 messages 数组(新,对话拆分)
  let messages;
  if (Array.isArray(input)) {
    // messages 模式: 深拷贝避免外部 mutation 污染 LLM 请求
    messages = input.map(m => ({ role: m.role, content: cloneMsgContent(m.content) }));
  } else {
    // 旧模式: string prompt 拼成单条 user message,支持多模态
    const text = String(input || '');
    let userContent;
    if (Array.isArray(images) && images.length > 0) {
      userContent = [
        { type: 'text', text },
        ...images.map(img => ({ type: 'image_url', image_url: { url: img } }))
      ];
    } else {
      userContent = text;
    }
    messages = [];
    if (systemPrompt) messages.push({ role: 'system', content: String(systemPrompt) });
    messages.push({ role: 'user', content: userContent });
  }

  // temperature 走统一的模型配置口径（默认不传；kimi-k3.2-flash 恒为 1）
  const temperature = resolveRequestTemperature(model);
  const body = JSON.stringify({
    model: model.model,
    messages,
    max_tokens: maxTokens,
    ...(temperature !== undefined ? { temperature } : {}),
    // 注意：stream: true 模式下不能同时使用 response_format:{type:'json_object'}，
    // 部分 provider 会在收到两个一起时报错/静默卡住。改在 prompt 里约束 JSON 输出即可。
    stream: true,
  });

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  const onAbort = () => controller.abort();
  if (signal) {
    if (signal.aborted) controller.abort();
    else signal.addEventListener('abort', onAbort);
  }

  let fullContent = '';
  let aborted = false;
  // 结束原因与用量：见函数头。`stop` / `length` 是判"被预算截断"的唯一依据
  let finishReason = '';
  let usage = null;
  try {
    const resp = await fetch(url, { method: 'POST', headers, body, signal: controller.signal });
    if (!resp.ok || !resp.body) {
      const errText = await resp.text().catch(() => '');
      // 抽 error.message，别把整坨 JSON 甩给用户（网关的报错说明都在 message 里）
      throw new Error(describeAiHttpError(errText, resp.status));
    }

    // SSE 格式：每行 "data: {...}"，最后 "data: [DONE]"
    const decoder = new TextDecoder('utf-8');
    let buf = '';
    for await (const chunk of resp.body) {
      buf += decoder.decode(chunk, { stream: true });
      const lines = buf.split('\n');
      buf = lines.pop() ?? '';
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || !trimmed.startsWith('data:')) continue;
        const payload = trimmed.slice(5).trim();
        if (payload === '[DONE]') continue;
        try {
          const evt = JSON.parse(payload);
          const delta = evt.choices?.[0]?.delta || {};
          // thinking 在不同 provider 字段名不同，全部尝试
          const thinkingChunk = delta.reasoning_content
            || delta.reasoning
            || delta.reasoning_text
            || '';
          const contentChunk = delta.content || '';
          if (thinkingChunk) onDelta({ thinking: thinkingChunk });
          if (contentChunk) {
            fullContent += contentChunk;
            onDelta({ content: contentChunk });
          }
          // finish_reason 只在最后一帧出现；usage 多数网关放在最后一帧（有的放在
          // 一个 choices 为空的独立帧里），两处都收 —— 收到哪个算哪个
          const choice = evt.choices?.[0];
          if (choice && choice.finish_reason) finishReason = String(choice.finish_reason);
          if (evt.usage) usage = evt.usage;
        } catch { /* 跳过无法解析的行 */ }
      }
    }
  } catch (err) {
    if (err?.name === 'AbortError' || controller.signal.aborted) {
      aborted = true;
      // 中断不算错误——上层会决定怎么处理
    } else {
      throw err;
    }
  } finally {
    clearTimeout(timer);
    if (signal) signal.removeEventListener('abort', onAbort);
  }
  return { content: fullContent, aborted, finishReason, usage };
}
