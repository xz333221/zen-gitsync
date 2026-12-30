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
// src/utils/modelHealth.js 单元测试。
// 钉住的口径（2026-12-30 用户报「切换应优先找能用的模型」）：
//   1) key 过期 / 余额不足 / 超时 / 限流 这些失败会让模型进冷却；
//   2) 参数错（temperature 只认 1）不算模型不可用，不记冷却；
//   3) 排序：不在冷却的在前、冷却中的排最后；最近成功过的更靠前；其余保持原顺序
//   4) 成功一次就清掉失败记录；冷却到期自动失效
import { test, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import {
  MODEL_COOLDOWN_MS,
  classifyModelError,
  isModelCoolingDown,
  modelHealthKey,
  orderCandidatesByHealth,
  recordModelFailure,
  recordModelSuccess,
  resetModelHealth,
} from './modelHealth.js'

const M = (id, extra = {}) => ({ id, name: id, model: `${id}-model`, baseURL: `https://${id}.test/v1`, apiKey: 'k', ...extra })
const httpErr = (status, message) => Object.assign(new Error(`HTTP ${status}: ${message}`), { status })

beforeEach(() => resetModelHealth())

test('modelHealthKey: 规范化 baseURL（去尾斜杠 / 小写）+ 小写模型名', () => {
  assert.equal(modelHealthKey(M('a')), modelHealthKey({ baseURL: 'https://A.TEST/v1/', model: 'A-MODEL' }))
  assert.equal(modelHealthKey({ model: 'x' }), '', '缺 baseURL 拿不到键')
  assert.equal(modelHealthKey(null), '')
})

test('classifyModelError: 常见失败各归各类', () => {
  assert.equal(classifyModelError(httpErr(401, 'This API key has expired. Create a new API key in OpenCode console')), 'auth')
  assert.equal(classifyModelError(httpErr(403, 'Forbidden')), 'auth')
  assert.equal(classifyModelError(Object.assign(new Error('额不足'), { status: 402 })), 'billing')
  assert.equal(classifyModelError(new Error('fetch failed: Connect Timeout Error / UND_ERR_CONNECT_TIMEOUT')), 'network')
  assert.equal(classifyModelError(httpErr(429, '已达到 Token Plan 用量上限')), 'quota')
  assert.equal(classifyModelError(httpErr(404, 'model not found')), 'missing')
  assert.equal(classifyModelError(httpErr(400, '`temperature` only 1 is allowed for this model')), 'param')
  assert.equal(classifyModelError(new Error('something odd')), 'other')
})

test('recordModelFailure: 失败进冷却，到期自动失效；成功一次清掉失败记录', () => {
  const a = M('a')
  const t0 = 1_000_000
  recordModelFailure(a, httpErr(401, 'invalid api key'), t0)
  assert.equal(isModelCoolingDown(a, t0 + 1), true)
  assert.equal(isModelCoolingDown(a, t0 + MODEL_COOLDOWN_MS.auth + 1), false, 'auth 冷却到期后恢复')

  recordModelFailure(a, httpErr(401, 'invalid api key'), t0)
  recordModelSuccess(a, t0 + 10)
  assert.equal(isModelCoolingDown(a, t0 + 20), false, '成功一次就清掉失败记录')
})

test('recordModelFailure: 参数错（temperature 只认 1）不记冷却', () => {
  const kimi = M('kimi')
  const kind = recordModelFailure(kimi, httpErr(400, '`temperature` only 1 is allowed for this model'), 1000)
  assert.equal(kind, 'param')
  assert.equal(isModelCoolingDown(kimi, 1001), false)
})

test('orderCandidatesByHealth: 冷却中的排最后，其余保持原顺序（稳定）', () => {
  const a = M('a'); const b = M('b'); const c = M('c'); const d = M('d')
  const now = 5_000_000
  recordModelFailure(b, httpErr(401, 'This API key has expired'), now)
  recordModelFailure(c, new Error('fetch failed: Connect Timeout Error'), now)
  const ordered = orderCandidatesByHealth([a, b, c, d], now + 1)
  assert.deepEqual(ordered.map(m => m.id), ['a', 'd', 'b', 'c'])
})

test('orderCandidatesByHealth: 最近成功过的排在不冷却的前面', () => {
  const a = M('a'); const b = M('b'); const c = M('c')
  const now = 9_000_000
  recordModelSuccess(c, now - 100)
  recordModelSuccess(a, now - 50)
  const ordered = orderCandidatesByHealth([a, b, c], now)
  assert.deepEqual(ordered.map(m => m.id), ['a', 'c', 'b'])
})

test('orderCandidatesByHealth: 空表 / 非数组不炸', () => {
  assert.deepEqual(orderCandidatesByHealth(null), [])
  assert.deepEqual(orderCandidatesByHealth([]), [])
})
