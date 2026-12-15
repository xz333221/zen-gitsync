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
// llmClient.callLlmJson 的回归测试。
//
// 钉住三条线上真踩过的坑：
//   1) 推理模型的 max_tokens 是「思考 + 正文」共用的：2000 被思考吃光时 HTTP 200、
//      finish_reason=length、content 为空 —— 必须加预算重试一次，而不是直接报「内容为空」；
//   2) 重试一次还截断就收手，并把 finish_reason / max_tokens 写进错误，别再盲重试；
//   3) fetch 的裸 "fetch failed" 必须带上 cause（超时/连不上/证书…），超时要能和取消区分，
//      否则上层 fallback 会把超时当成用户取消、不再换下一个模型。

import { test } from 'node:test';
import assert from 'node:assert/strict';

import { callLlmJson, nextRetryBudget, describeFetchError, EMPTY_RETRY_MIN_TOKENS } from './llmClient.js';

const MODEL = { baseURL: 'https://example.invalid/v1', model: 'demo-model', apiKey: 'sk-test' };

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
}

/** 临时替换 globalThis.fetch，回调结束后还原 */
async function withFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = impl;
  try {
    return await fn();
  } finally {
    globalThis.fetch = original;
  }
}

test('nextRetryBudget: 至少给到 8000，按原预算翻倍，且不超过上限', () => {
  assert.equal(nextRetryBudget(2000), EMPTY_RETRY_MIN_TOKENS);
  assert.equal(nextRetryBudget(undefined), EMPTY_RETRY_MIN_TOKENS);
  assert.equal(nextRetryBudget(4000), 8000);
  assert.equal(nextRetryBudget(5000), 10000);
  assert.equal(nextRetryBudget(20000), 16000);
});

test('callLlmJson: 正常返回 JSON 对象，只发一次请求', async () => {
  const calls = [];
  await withFetch(async (url, init) => {
    calls.push({ url, body: JSON.parse(init.body) });
    return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"ok":true}' } }] });
  }, async () => {
    const out = await callLlmJson(MODEL, 'hi', { maxTokens: 800 });
    assert.deepEqual(out, { ok: true });
    assert.equal(calls.length, 1);
    assert.equal(calls[0].body.max_tokens, 800);
    assert.equal(calls[0].url, 'https://example.invalid/v1/chat/completions');
  });
});

test('callLlmJson: 思考耗尽预算（finish_reason=length 且正文为空）→ 加预算重试一次并成功', async () => {
  const budgets = [];
  await withFetch(async (_url, init) => {
    const body = JSON.parse(init.body);
    budgets.push(body.max_tokens);
    if (budgets.length === 1) {
      return jsonResponse({
        choices: [{
          finish_reason: 'length',
          message: { content: '', reasoning_content: '想了很久很久……' },
        }],
      });
    }
    return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"suggestions":[]}' } }] });
  }, async () => {
    const out = await callLlmJson(MODEL, 'hi', { maxTokens: 2000 });
    assert.deepEqual(out, { suggestions: [] });
    assert.deepEqual(budgets, [2000, 8000]);
  });
});

test('callLlmJson: 重试后仍被截断 → 收手并报出 finish_reason 与 max_tokens', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return jsonResponse({
      choices: [{ finish_reason: 'length', message: { content: '   ', reasoning_content: '...' } }],
    });
  }, async () => {
    await assert.rejects(
      () => callLlmJson(MODEL, 'hi', { maxTokens: 2000 }),
      (err) => {
        assert.equal(err.code, 'LLM_EMPTY_TRUNCATED');
        assert.match(err.message, /finish_reason=length/);
        assert.match(err.message, /max_tokens=8000/);
        return true;
      },
    );
    assert.equal(calls, 2, '只重试一次，不能无限加预算');
  });
});

test('callLlmJson: 没被截断的空正文（finish_reason=stop）不重试，保持原错误文案', async () => {
  let calls = 0;
  await withFetch(async () => {
    calls += 1;
    return jsonResponse({ choices: [{ finish_reason: 'stop', message: { content: '' } }] });
  }, async () => {
    await assert.rejects(() => callLlmJson(MODEL, 'hi', { maxTokens: 2000 }), /LLM 返回内容为空/);
    assert.equal(calls, 1);
  });
});

test('describeFetchError: 保留 fetch failed，同时带出 cause 的 message 与 code', () => {
  const raw = new TypeError('fetch failed');
  raw.cause = Object.assign(new Error('Connect Timeout Error (attempted address: apihub.example:443)'), {
    code: 'UND_ERR_CONNECT_TIMEOUT',
  });
  const wrapped = describeFetchError(raw);
  assert.match(wrapped.message, /^fetch failed:/);
  assert.match(wrapped.message, /Connect Timeout Error/);
  assert.match(wrapped.message, /UND_ERR_CONNECT_TIMEOUT/);
  assert.equal(wrapped.code, 'UND_ERR_CONNECT_TIMEOUT');
  assert.equal(wrapped.cause, raw);

  // 已经是具体错误（如 node-fetch 的 "request to ... failed, reason: ..."）原样返回
  const specific = new Error('request to https://x failed, reason: ECONNREFUSED');
  assert.equal(describeFetchError(specific), specific);
});

test('callLlmJson: fetch 抛 fetch failed 时错误里能看到真实原因；超时转成 LLM_TIMEOUT', async () => {
  await withFetch(async () => {
    const err = new TypeError('fetch failed');
    err.cause = Object.assign(new Error('getaddrinfo ENOTFOUND example.invalid'), { code: 'ENOTFOUND' });
    throw err;
  }, async () => {
    await assert.rejects(
      () => callLlmJson(MODEL, 'hi', { maxTokens: 100 }),
      (err) => /fetch failed/.test(err.message) && /ENOTFOUND/.test(err.message) && err.code === 'ENOTFOUND',
    );
  });

  await withFetch((_url, init) => new Promise((_resolve, reject) => {
    init.signal.addEventListener('abort', () => {
      const err = new Error('This operation was aborted');
      err.name = 'AbortError';
      reject(err);
    });
  }), async () => {
    await assert.rejects(
      () => callLlmJson(MODEL, 'hi', { timeoutMs: 20 }),
      (err) => err.code === 'LLM_TIMEOUT' && /LLM 请求超时/.test(err.message),
    );
  });
});
