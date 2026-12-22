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
// 「跨机器 g ai」引擎的一轮：会话的 engine 是 `peer:<对端 id>` 时，这一轮不跑本机模型，
// 而是把这句问题交给那台对端机器上的 g ai（peer 链路，与 g ai 的 ask_peer 工具同一套）。
//
// 为什么只有 content + done 两个事件：对端是一次性回答（HTTP peer / 飞书长连接都是
// 一问一答，不逐 token 回传），这里拿到答案后整段推给前端 —— 前端按普通一轮渲染即可
// （助手气泡照常出现、"本轮用时"照常定格、写盘照常由 agentRoutes 收尾）。
//
// 会话连续性：对端那边按 `in:<本机 node id>` 记一条会话（我们这台问它的每一句都续上），
// 本机这条会话只存对话记录（user / assistant），不参与对端的上下文拼接。

import { askPeerByRef } from '../../../../peer/client.js';

/**
 * @param {object} args
 * @param {object} args.session 会话对象（本函数会往里 push user / assistant 消息）
 * @param {string} args.userMessage 用户这一句
 * @param {AbortSignal} [args.signal] 用户点停止 / 连接断开时中止这一跳
 * @param {(obj:object)=>void} args.send SSE 发送函数
 * @param {number} [args.timeoutMs] 问对端的超时（不传用 peer 链路的默认值）
 * @param {Function} [args.ask] 执行器（单测注入用；默认 askPeerByRef）
 * @returns {Promise<{answer:string}>}
 */
export async function runPeerTurn({ session, userMessage, signal, send, timeoutMs, ask = askPeerByRef } = {}) {
  if (!Array.isArray(session.messages)) session.messages = [];
  session.messages.push({ role: 'user', content: userMessage || ' ' });

  const peerId = String(session.engine || '').replace(/^peer:/, '').trim();
  const result = await ask(peerId, userMessage, {
    signal,
    ...(Number.isFinite(timeoutMs) && timeoutMs > 0 ? { timeoutMs } : {})
  });
  const answer = String(result?.answer || '').trim() || '（对端没有返回内容）';

  send({ type: 'content', delta: answer });
  send({ type: 'done', content: answer });
  session.messages.push({ role: 'assistant', content: answer });
  return { answer };
}
