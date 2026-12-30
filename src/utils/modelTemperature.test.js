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
// src/utils/modelTemperature.js 单元测试。
// 钉住 2026-12-30 用户定的口径：
//   1) temperature 可填可不填，没填 → 请求不传；
//   2) 填了就是那个值（夹在 0~2）；
//   3) kimi-k3.2-flash 不允许改，只能是 1（配了别的值也按 1 发，保存时强制写 1）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_TEMPERATURE,
  TEMPERATURE_LOCKED_MODEL,
  isTemperatureLockedModel,
  normalizeModelTemperature,
  resolveRequestTemperature,
  sanitizeModelsTemperature,
} from './modelTemperature.js'

const m = (over = {}) => ({ id: 'a', name: 'A', model: 'plain-model', baseURL: 'https://a.test/v1', ...over })
const kimi = (over = {}) => m({ id: 'k', name: 'kimi-k3.2-flash', model: TEMPERATURE_LOCKED_MODEL, ...over })

test('normalizeModelTemperature: 没填 / 无效 → null（不传）；数字夹到 0~2', () => {
  assert.equal(normalizeModelTemperature(undefined), null)
  assert.equal(normalizeModelTemperature(null), null)
  assert.equal(normalizeModelTemperature(''), null)
  assert.equal(normalizeModelTemperature('abc'), null)
  assert.equal(normalizeModelTemperature(NaN), null)
  assert.equal(normalizeModelTemperature(0), 0)
  assert.equal(normalizeModelTemperature('0.7'), 0.7)
  assert.equal(normalizeModelTemperature(5), 2)
  assert.equal(normalizeModelTemperature(-1), 0)
})

test('resolveRequestTemperature: 默认不传（undefined）；填了才发那个值', () => {
  assert.equal(resolveRequestTemperature(m()), undefined, '没配置 → 请求体里不带 temperature')
  assert.equal(resolveRequestTemperature(m({ temperature: 0.3 })), 0.3)
  assert.equal(resolveRequestTemperature(m({ temperature: 1 })), 1)
  assert.equal(resolveRequestTemperature(m({ temperature: '' })), undefined, '空串按没填处理')
})

test('kimi-k3.2-flash 锁死 1：不配置也发 1，配了别的值仍发 1', () => {
  assert.equal(isTemperatureLockedModel(kimi()), true)
  assert.equal(isTemperatureLockedModel('KIMI-K3.2-FLASH'), true, '大小写不敏感')
  assert.equal(isTemperatureLockedModel(m()), false)

  assert.equal(resolveRequestTemperature(kimi()), 1)
  assert.equal(resolveRequestTemperature(kimi({ temperature: 0.5 })), 1, '不允许改成 1 以外的值')
  assert.equal(DEFAULT_TEMPERATURE, 1)
})

test('sanitizeModelsTemperature: kimi 强制写 1；有效数字保留；无效/没填就删掉字段', () => {
  const models = [
    m({ id: 'none' }),
    m({ id: 'bad', temperature: 'abc' }),
    m({ id: 'ok', temperature: 0.6 }),
    m({ id: 'big', temperature: 9 }),
    m({ id: 'empty', temperature: '' }),
    kimi({ id: 'k1' }),
    kimi({ id: 'k2', temperature: 0.2 }),
  ]
  const out = sanitizeModelsTemperature(models)
  const byId = Object.fromEntries(out.map(x => [x.id, x]))
  assert.equal('temperature' in byId.none, false)
  assert.equal('temperature' in byId.bad, false)
  assert.equal(byId.ok.temperature, 0.6)
  assert.equal(byId.big.temperature, 2)
  assert.equal('temperature' in byId.empty, false)
  assert.equal(byId.k1.temperature, 1, 'kimi 不配置也写成 1')
  assert.equal(byId.k2.temperature, 1, 'kimi 配置了别的值也强制写 1')
  // 不改入参
  assert.equal('temperature' in models[0], false)
  assert.equal(models[5].temperature, undefined)
})

test('sanitizeModelsTemperature: 非数组/脏条目不炸', () => {
  assert.deepEqual(sanitizeModelsTemperature(null), [])
  const out = sanitizeModelsTemperature([null, 'x', m({ id: 'y' })])
  assert.equal(out.length, 3)
  assert.equal(out[0], null)
  assert.equal(out[1], 'x')
})
