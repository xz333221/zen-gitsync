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

// askLocalAgent 的超时语义：timeoutMs <= 0 = 不设硬超时（飞书人类指令走这条）。
//
// 2026-12-22 用户报「手机上收到处理失败：超时 600 秒」—— 升级+部署这类长任务跑过
// 10 分钟就被硬超时掐掉。飞书那边改成 timeoutMs=0 后台跑，这里守住：
//   · timeoutMs > 0 仍然是硬超时（peer 的 600 秒口径不变）
//   · timeoutMs = 0 绝不设 timer（不是"0 毫秒超时"），跑多久都等
//   · 上游 signal 取消仍然有效（用户断开/中止时要能掐掉）

import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';

import { askLocalAgent } from './localAsk.js';

/** 起一个假的 /api/agent/chat：延迟 delayMs 后回一段 SSE（done 带完整正文） */
async function startFakeChat({ delayMs = 0, answer = 'hi' } = {}) {
  const server = http.createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/api/agent/chat') {
      res.statusCode = 404;
      res.end('not found');
      return;
    }
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);
      setTimeout(() => {
        if (res.writableEnded || res.destroyed) return;
        send({ type: 'meta', sessionId: 'sess-local-1' });
        send({ type: 'content', delta: answer });
        send({ type: 'done', content: answer });
        res.end();
      }, delayMs);
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    port,
    close: () => new Promise((resolve) => {
      try { server.closeAllConnections?.(); } catch {}
      server.close(resolve);
    })
  };
}

test('askLocalAgent：timeoutMs > 0 仍是硬超时（到点报「本机智能体超时」）', async () => {
  const srv = await startFakeChat({ delayMs: 300 });
  try {
    await assert.rejects(
      () => askLocalAgent({ port: srv.port, question: '慢问题', timeoutMs: 60 }),
      /本机智能体超时/
    );
  } finally {
    await srv.close();
  }
});

test('askLocalAgent：timeoutMs = 0 表示不设超时（不是 0 毫秒超时），慢回答照样等到', async () => {
  const srv = await startFakeChat({ delayMs: 200, answer: '慢慢做完了' });
  try {
    const res = await askLocalAgent({ port: srv.port, question: '慢问题', timeoutMs: 0 });
    assert.equal(res.answer, '慢慢做完了');
    assert.equal(res.sessionId, 'sess-local-1');
  } finally {
    await srv.close();
  }
});

test('askLocalAgent：timeoutMs = 0 时上游 signal 取消仍然生效', async () => {
  const srv = await startFakeChat({ delayMs: 300 });
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 50);
  try {
    await assert.rejects(
      () => askLocalAgent({ port: srv.port, question: '慢问题', timeoutMs: 0, signal: controller.signal }),
      /提问方已断开/
    );
  } finally {
    await srv.close();
  }
});
