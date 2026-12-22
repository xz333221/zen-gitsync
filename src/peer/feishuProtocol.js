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
// 飞书 peer 通道的**协议层**（纯函数，不依赖飞书 SDK / 网络 / 文件）。
//
// 为什么单独一层：
//   · 长连接运行时（feishuRuntime.js）要动态 import 30MB 的飞书 SDK，而
//     client.js / store.js / CLI 只需要判断"这个地址是不是飞书"与拼签名，
//     不该被 SDK 拖慢启动；
//   · 签名/编码可以脱离真实飞书做单测 —— 只有真的把这条协议测住，
//     才不会出现"本机发出去、对端永远验签失败"这种只能靠线上联调才发现的问题。
//
// 协议形态：一条**文本消息**发到约定的群里，正文 = 固定标记 + 签名后的 JSON。
// 两个机器人都在群里，发送时 @ 目标机器人（飞书才会把事件推给它）；
// 签名密钥就是现有 peers.json 里的对端令牌 —— 不把令牌明文写进聊天记录。

import { createHmac, timingSafeEqual, randomBytes } from 'node:crypto';

/** 对端地址的 scheme：`feishu://<对方机器人的 open_id>` */
export const FEISHU_URL_PREFIX = 'feishu://';
/** 消息正文里的标记：不是以它开头的消息一律当普通群聊消息忽略 */
export const FEISHU_MESSAGE_MARKER = '[[zen-gitsync-peer]]';

/**
 * 编码后正文的长度上限（字符数）。
 *
 * 飞书文本消息上限是 150KB（字节），中文按 UTF-8 3 字节算 —— 45k 字符最多 ~135KB，
 * 留出 JSON 转义与 @ 标签的余量。超过就截断 answer（见 fitFeishuPayload）。
 */
export const FEISHU_MAX_ENCODED_CHARS = 45000;
/** 单条答案最多带多少字符（截断后再看编码长度） */
export const FEISHU_MAX_ANSWER_CHARS = 20000;

export function isFeishuUrl(url) {
  return String(url || '').trim().toLowerCase().startsWith(FEISHU_URL_PREFIX);
}

/** 从 `feishu://ou_xxx` 取出对端机器人的 open_id；不是飞书地址返回空串。 */
export function feishuOpenIdOf(url) {
  if (!isFeishuUrl(url)) return '';
  return String(url).trim().slice(FEISHU_URL_PREFIX.length).replace(/\/+$/, '').trim();
}

/** 拼飞书对端地址。 */
export function buildFeishuUrl(openId) {
  const id = String(openId || '').trim().replace(/\/+$/, '');
  return id ? `${FEISHU_URL_PREFIX}${id}` : '';
}

/**
 * 清洗 @ 标签里的显示名：去掉会破坏 `<at ...>name</at>` 结构的字符，限长。
 * 名字只是显示文本，拿不到就写 peer —— 不能让对端自报的昵称把标签顶坏。
 */
export function cleanMentionName(name) {
  const clean = String(name || '').replace(/[<>&"\r\n\t]+/g, ' ').trim().slice(0, 40);
  return clean || 'peer';
}

/** 稳定的 JSON 序列化（对象键排序）—— 两端必须算出同一个签名。 */
function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/** HMAC-SHA256 签名（密钥 = 对端令牌）。 */
export function signFeishuPayload(payload, secret) {
  return createHmac('sha256', String(secret || '')).update(canonicalJson(payload)).digest('hex');
}

/** 常量时间验签：签名覆盖除 `sig` 外的全部字段。 */
export function verifyFeishuPayload(payload, secret) {
  if (!payload || typeof payload !== 'object') return false;
  const { sig, ...rest } = payload;
  if (typeof sig !== 'string' || !sig) return false;
  const expected = signFeishuPayload(rest, secret);
  const givenBuf = Buffer.from(sig, 'hex');
  const expectedBuf = Buffer.from(expected, 'hex');
  if (givenBuf.length !== expectedBuf.length) return false;
  return timingSafeEqual(givenBuf, expectedBuf);
}

/** 一次请求的关联 id（ping / ask / reply 全靠它对上号）。 */
export function makeFeishuReqId(prefix = 'req') {
  return `${prefix}-${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
}

/** 把 payload 编码成可直接发进群的文本：标记 + 签名后的 JSON。 */
export function encodeFeishuPayload(payload, secret) {
  const body = { ...payload, v: 1, ts: Date.now() };
  const full = { ...body, sig: signFeishuPayload(body, secret) };
  return `${FEISHU_MESSAGE_MARKER}${JSON.stringify(full)}`;
}

/**
 * 从收到的消息正文里解出 payload 并验签。
 * 不是 peer 消息 / JSON 坏 / 验签失败 → 返回 null（调用方一律忽略）。
 */
export function decodeFeishuPayload(text, secret) {
  const raw = String(text || '');
  const idx = raw.indexOf(FEISHU_MESSAGE_MARKER);
  if (idx < 0) return null;
  const json = raw.slice(idx + FEISHU_MESSAGE_MARKER.length).trim();
  let payload;
  try {
    payload = JSON.parse(json);
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (!verifyFeishuPayload(payload, secret)) return null;
  return payload;
}

/**
 * 控制编码后的正文长度，保证一条文本消息发得出去（飞书上限 150KB）。
 * 超长时截断 answer（问句本身在入口已限 4000 字，不需要动）。
 */
export function fitFeishuPayload(payload) {
  const next = { ...payload };
  if (typeof next.question === 'string' && next.question.length > 4000) {
    next.question = next.question.slice(0, 4000);
  }
  if (typeof next.answer === 'string') {
    const suffix = '\n…（答案过长，已截断）';
    if (next.answer.length > FEISHU_MAX_ANSWER_CHARS) {
      next.answer = next.answer.slice(0, FEISHU_MAX_ANSWER_CHARS) + suffix;
    }
    let guard = 0;
    while (JSON.stringify(next).length > FEISHU_MAX_ENCODED_CHARS && next.answer.length > 500 && guard < 20) {
      next.answer = next.answer.slice(0, Math.floor(next.answer.length * 0.7)) + suffix;
      guard += 1;
    }
  }
  return next;
}
