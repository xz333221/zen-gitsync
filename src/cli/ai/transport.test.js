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
// src/cli/ai/transport.js 的请求体参数口径测试：
//   · temperature 默认**不传**（交给供应商默认）；
//   · 模型配置里填了 temperature 才传；
//   · kimi-k3.2-flash 锁死 1（不允许改）;
//   · 其它模型如果报「temperature 只认 1」，自动改成 1 重发并记住（运行期兜底）；
//   · 网关不认 stream_options 时去掉重发（原有口径不能被新逻辑打坏）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { streamChatOnce } from './transport.js'

const event = data => `data: ${JSON.stringify(data)}\n\n`
const sse = chunks => new Response(new ReadableStream({
  start(controller) {
    const bytes = new TextEncoder()
    chunks.forEach(chunk => controller.enqueue(bytes.encode(chunk)))
    controller.close()
  },
}), { status: 200, headers: { 'content-type': 'text/event-stream' } })
const okStream = () => sse([event({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }), 'data: [DONE]\n\n'])

const mkModel = (over = {}) => ({ model: 'plain-model', name: '普通模型', baseURL: 'https://plain.example.test/v1', apiKey: 'k', ...over })
const capture = (bodies, respond = null) => async (_url, init) => {
  const body = JSON.parse(init.body)
  bodies.push(body)
  return respond ? respond(body) : okStream()
}

test('temperature 默认不传：请求体里没有 temperature 字段（交给供应商默认）', async () => {
  const bodies = []
  const res = await streamChatOnce({ model: mkModel(), messages: [{ role: 'user', content: 'hi' }], fetchFn: capture(bodies) })
  assert.equal(res.content, 'ok')
  assert.equal(bodies.length, 1)
  assert.equal('temperature' in bodies[0], false, '没配置就不该带 temperature')
})

test('模型配置里填了 temperature：原样发出去', async () => {
  const bodies = []
  await streamChatOnce({
    model: mkModel({ model: 'configured', baseURL: 'https://configured.example.test/v1', temperature: 0.3 }),
    messages: [{ role: 'user', content: 'hi' }],
    fetchFn: capture(bodies),
  })
  assert.equal(bodies[0].temperature, 0.3)
})

test('kimi-k3.2-flash 锁死 1：不配置也发 1，配置成 0.5 也仍然发 1', async () => {
  const bodies = []
  const kimiNoCfg = { model: 'kimi-k3.2-flash', name: 'kimi-k3.2-flash', baseURL: 'https://kimi-a.example.test/api/coding/v3', apiKey: 'k' }
  await streamChatOnce({ model: kimiNoCfg, messages: [{ role: 'user', content: 'hi' }], fetchFn: capture(bodies) })
  assert.equal(bodies[0].temperature, 1, '不配置时 kimi 也应发 1')

  const kimiCfg = { ...kimiNoCfg, baseURL: 'https://kimi-b.example.test/api/coding/v3', temperature: 0.5 }
  await streamChatOnce({ model: kimiCfg, messages: [{ role: 'user', content: 'hi' }], fetchFn: capture(bodies) })
  assert.equal(bodies[1].temperature, 1, '配置了别的值也不能改 kimi 的 1')
})

test('其它模型报「temperature 只认 1」：自动改成 1 重发一次，并记住', async () => {
  const bodies = []
  const respond = (body) => {
    if (body.temperature !== 1) {
      return new Response(JSON.stringify({
        error: { message: '`temperature` only 1 is allowed for this model' },
      }), { status: 400 })
    }
    return okStream()
  }
  const model = mkModel({ model: 'thinking-x', baseURL: 'https://thinking-x.example.test/v1', temperature: 0.3 })
  const res = await streamChatOnce({ model, messages: [{ role: 'user', content: 'hi' }], fetchFn: capture(bodies, respond) })
  assert.equal(res.content, 'ok', '改成 temperature=1 后应正常拿到回复')
  assert.equal(bodies.length, 2, '第一次 400 → 改参数重发一次')
  assert.equal(bodies[0].temperature, 0.3)
  assert.equal(bodies[1].temperature, 1)

  // 同一个模型（url + model 相同）后续请求直接发 1，不再先撞 400
  const res2 = await streamChatOnce({ model, messages: [{ role: 'user', content: 'hi' }], fetchFn: capture(bodies, respond) })
  assert.equal(res2.content, 'ok')
  assert.equal(bodies.length, 3)
  assert.equal(bodies[2].temperature, 1)
})

test('temperature 报错但根本不是「只认 1」的 400：不重发，原样抛错', async () => {
  const bodies = []
  const fetchFn = capture(bodies, () => new Response(JSON.stringify({
    error: { message: 'temperature must be between 0 and 2 (got 0.3)' },
  }), { status: 400 }))
  await assert.rejects(
    () => streamChatOnce({
      model: mkModel({ model: 'range-check', baseURL: 'https://range.example.test/v1', temperature: 0.3 }),
      messages: [{ role: 'user', content: 'hi' }],
      fetchFn,
    }),
    /temperature must be between 0 and 2/
  )
  assert.equal(bodies.length, 1)
})

test('网关不认 stream_options：去掉它重发（原有口径不能被新逻辑打坏）', async () => {
  const bodies = []
  const fetchFn = capture(bodies, (body) => {
    if (body.stream_options) {
      return new Response(JSON.stringify({ error: { message: 'unknown field: stream_options' } }), { status: 400 })
    }
    return okStream()
  })
  const other = mkModel({ model: 'other-model', baseURL: 'https://other.example.test/v1' })
  const res = await streamChatOnce({ model: other, messages: [{ role: 'user', content: 'hi' }], fetchFn })
  assert.equal(res.content, 'ok')
  assert.equal(bodies.length, 2)
  assert.ok(bodies[0].stream_options, '首次带 stream_options')
  assert.equal(bodies[1].stream_options, undefined, '重发时去掉 stream_options')
  assert.equal('temperature' in bodies[1], false, '不相关的参数不该被塞进来')
})
