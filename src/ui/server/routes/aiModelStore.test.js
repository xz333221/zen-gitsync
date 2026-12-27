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
// SavedModelList 后端适配层（aiModelStore.js）的接口测试：
// 列表脱敏、编辑留空保 Key、连通性测试取回存储 Key、复制/设默认/删除提升默认、
// 导出含明文 Key、导入去重与默认覆盖、额度透传。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { createAiModelConfigRouter } from './aiModelStore.js'

function makeConfigManager(models) {
  // 空列表要带 modelsSeeded=true：否则 resolveModels 会回落内置默认模型（与真实配置一致）
  let raw = { models: structuredClone(models), ...(models.length === 0 ? { modelsSeeded: true } : {}) }
  return {
    get raw() { return raw },
    async readRawConfigFile() { return structuredClone(raw) },
    async writeRawConfigFile(obj) { raw = structuredClone(obj) },
  }
}

async function startUpstream() {
  const seenAuth = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', (c) => { body += c })
    req.on('end', () => {
      seenAuth.push(req.headers.authorization || '')
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
    })
  })
  server.listen(0)
  await once(server, 'listening')
  return { server, port: server.address().port, seenAuth }
}

async function startApp(configManager) {
  const app = express()
  app.use(express.json())
  app.use('/api', createAiModelConfigRouter({ configManager }))
  const server = app.listen(0)
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return { server, base }
}

test('列表脱敏 + 编辑留空保 Key + 测试取回存储 Key', async () => {
  const upstream = await startUpstream()
  const configManager = makeConfigManager([
    {
      id: 'm-a', name: 'Model A', baseURL: `http://127.0.0.1:${upstream.port}/v1`,
      model: 'a', apiKey: 'sk-1234567890abcdef', isDefault: true,
    },
  ])
  const { server, base } = await startApp(configManager)
  try {
    const list = await (await fetch(`${base}/api/ai-model/models/saved`)).json()
    assert.equal(list.models.length, 1)
    const m = list.models[0]
    assert.equal(typeof m.id, 'number')
    assert.equal(m.apiKeyMasked, 'sk-123****cdef')
    assert.equal(m.displayName, 'Model A')
    assert.equal(m.isDefault, true)

    // 编辑：apiKey 留空不覆盖；改显示名生效
    const put = await fetch(`${base}/api/ai-model/models/${m.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: `http://127.0.0.1:${upstream.port}/v1`, modelName: 'a', displayName: 'Renamed', apiKey: '' }),
    })
    assert.equal(put.status, 200)
    assert.equal(configManager.raw.models[0].name, 'Renamed')
    assert.equal(configManager.raw.models[0].apiKey, 'sk-1234567890abcdef')

    // 测试已保存模型：用配置里存的 Key 打通本地假上游
    const testRes = await (await fetch(`${base}/api/ai-model/models/${m.id}/test`, { method: 'POST' })).json()
    assert.equal(testRes.ok, true)
    assert.equal(typeof testRes.latencyMs, 'number')
    assert.ok(testRes.latencyMs >= 0)
    assert.equal(upstream.seenAuth.at(-1), 'Bearer sk-1234567890abcdef')
  } finally {
    server.close(); upstream.server.close()
  }
})

test('复制不抢默认；设默认；删除默认时提升剩余第一个', async () => {
  const configManager = makeConfigManager([
    { id: 'm-a', name: 'A', baseURL: 'https://a.example/v1', model: 'a', apiKey: 'ka', isDefault: true },
    { id: 'm-b', name: 'B', baseURL: 'https://b.example/v1', model: 'b', apiKey: 'kb', isDefault: false },
  ])
  const { server, base } = await startApp(configManager)
  try {
    const list = await (await fetch(`${base}/api/ai-model/models/saved`)).json()
    const a = list.models.find(x => x.displayName === 'A')
    const b = list.models.find(x => x.displayName === 'B')

    const copy = await (await fetch(`${base}/api/ai-model/models/${a.id}/copy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayName: 'A 副本' }),
    })).json()
    assert.ok(copy.id)
    assert.equal(configManager.raw.models.length, 3)
    assert.equal(configManager.raw.models.filter(x => x.isDefault).length, 1)
    assert.equal(configManager.raw.models.find(x => x.id === 'm-a').isDefault, true)

    await fetch(`${base}/api/ai-model/models/${b.id}/default`, { method: 'POST' })
    assert.equal(configManager.raw.models.find(x => x.id === 'm-b').isDefault, true)
    assert.equal(configManager.raw.models.find(x => x.id === 'm-a').isDefault, false)

    const del = await (await fetch(`${base}/api/ai-model/models/${b.id}`, { method: 'DELETE' })).json()
    assert.ok(del.defaultId)
    assert.equal(configManager.raw.models.filter(x => x.isDefault).length, 1)
    assert.equal(configManager.raw.models.filter(x => x.isDefault)[0].id, 'm-a')
  } finally {
    server.close()
  }
})

test('导出含明文 Key；导入去重并尊重 isDefault；额度接口透传 supported', async () => {
  const configManager = makeConfigManager([
    { id: 'm-a', name: 'A', baseURL: 'https://a.example/v1', model: 'a', apiKey: 'ka', isDefault: true },
  ])
  const { server, base } = await startApp(configManager)
  try {
    const exp = await (await fetch(`${base}/api/ai-model/models/export`)).json()
    assert.equal(exp.version, 1)
    assert.equal(exp.models[0].apiKey, 'ka')
    assert.equal(exp.models[0].endpoint, 'https://a.example/v1')

    const imp = await (await fetch(`${base}/api/ai-model/models/import`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        models: [
          { endpoint: 'https://a.example/v1', modelName: 'a', displayName: 'A', apiKey: 'ka' }, // 重复
          { endpoint: 'https://c.example/v1', modelName: 'c', displayName: 'C', apiKey: 'kc', isDefault: true },
          { endpoint: 'not-a-url', modelName: 'x' }, // 非法
        ],
      }),
    })).json()
    assert.equal(imp.imported, 1)
    assert.equal(imp.skipped, 2)
    assert.equal(configManager.raw.models.length, 2)
    assert.equal(configManager.raw.models.find(x => x.name === 'C').isDefault, true)
    assert.equal(configManager.raw.models.find(x => x.name === 'A').isDefault, false)

    const list = await (await fetch(`${base}/api/ai-model/models/saved`)).json()
    const a = list.models.find(x => x.displayName === 'A')
    const quota = await (await fetch(`${base}/api/ai-model/models/${a.id}/quota`)).json()
    assert.equal(quota.ok, true)
    assert.equal(quota.supported, false)
  } finally {
    server.close()
  }
})

test('重排顺序：持久化 models[] 顺序，id 非法/缺失时拒绝且不改配置', async () => {
  const configManager = makeConfigManager([
    { id: 'm-a', name: 'A', baseURL: 'https://a.example/v1', model: 'a', apiKey: 'ka', isDefault: true },
    { id: 'm-b', name: 'B', baseURL: 'https://b.example/v1', model: 'b', apiKey: 'kb', isDefault: false },
    { id: 'm-c', name: 'C', baseURL: 'https://c.example/v1', model: 'c', apiKey: 'kc', isDefault: false },
  ])
  const { server, base } = await startApp(configManager)
  try {
    const list = await (await fetch(`${base}/api/ai-model/models/saved`)).json()
    const ids = list.models.map(m => m.id)
    const [a, b, c] = ids

    const ok = await fetch(`${base}/api/ai-model/models/reorder`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: [c, a, b] }),
    })
    assert.equal(ok.status, 200)
    assert.deepEqual(configManager.raw.models.map(m => m.id), ['m-c', 'm-a', 'm-b'])
    assert.equal(configManager.raw.models.find(m => m.id === 'm-a').isDefault, true)

    for (const badIds of [[a, b], [a, b, 999999], [a, a, b], ['x', b, c]]) {
      const bad = await fetch(`${base}/api/ai-model/models/reorder`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ids: badIds }),
      })
      assert.equal(bad.status, 400)
    }
    assert.deepEqual(configManager.raw.models.map(m => m.id), ['m-c', 'm-a', 'm-b'], '非法请求不能改动顺序')
  } finally {
    server.close()
  }
})

test('拉模型清单（编辑态没带 Key）：按 endpoint 注入已存 Key；新填的 Key 不覆盖', async () => {
  const configManager = makeConfigManager([
    { id: 'm-a', name: 'A', baseURL: 'http://127.0.0.1:9/v1/', model: 'a', apiKey: 'sk-stored-123', isDefault: false },
    { id: 'm-b', name: 'B', baseURL: 'http://127.0.0.1:9/v1', model: 'b', apiKey: 'sk-stored-456', isDefault: true },
  ])
  const seen = []
  const app = express()
  app.use('/api', createAiModelConfigRouter({ configManager }))
  // 模拟包中间件的 GET /models（只观察收到的 x-api-key）
  app.get('/api/ai-model/models', (req, res) => {
    seen.push({ key: req.headers['x-api-key'] || '', endpoint: req.query.endpoint })
    res.json({ models: [], source: 'live' })
  })
  const server = app.listen(0)
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  try {
    // 编辑态：组件不带 x-api-key，配置里 endpoint 带/不带尾斜杠都要匹配；多条同 endpoint 优先默认
    await fetch(`${base}/api/ai-model/models?endpoint=${encodeURIComponent('http://127.0.0.1:9/v1')}`)
    assert.equal(seen.at(-1).key, 'sk-stored-456')

    // 表单里新填了 Key：原样保留，不用配置里的旧 Key
    await fetch(`${base}/api/ai-model/models?endpoint=${encodeURIComponent('http://127.0.0.1:9/v1')}`, {
      headers: { 'x-api-key': 'sk-new-typed' },
    })
    assert.equal(seen.at(-1).key, 'sk-new-typed')

    // 没存过的 endpoint：不注入
    await fetch(`${base}/api/ai-model/models?endpoint=${encodeURIComponent('http://127.0.0.1:9/other')}`)
    assert.equal(seen.at(-1).key, '')
  } finally {
    server.close()
  }
})

test('复用已保存供应商凭据：按 endpoint 取回明文 Key，优先默认模型', async () => {
  const ep1 = 'https://api.example.com/v1'
  const ep2 = 'https://other.example.com/v1'
  const configManager = makeConfigManager([
    { id: 'm-1', name: 'A', baseURL: `${ep1}/`, model: 'model-a', apiKey: 'sk-old', isDefault: false },
    { id: 'm-2', name: 'B', baseURL: ep1, model: 'model-b', apiKey: 'sk-default', isDefault: true },
    { id: 'm-3', name: 'C', baseURL: ep2, model: 'model-c', apiKey: 'sk-other', isDefault: false },
  ])
  const { server, base } = await startApp(configManager)
  try {
    const hit = await fetch(`${base}/api/ai-model/provider-credential?endpoint=${encodeURIComponent(ep1)}`)
    assert.equal(hit.status, 200)
    const body = await hit.json()
    assert.equal(body.apiKey, 'sk-default')
    assert.equal(body.endpoint, ep1)

    const miss = await fetch(`${base}/api/ai-model/provider-credential?endpoint=${encodeURIComponent('https://none.example/v1')}`)
    assert.equal(miss.status, 404)

    const bad = await fetch(`${base}/api/ai-model/provider-credential`)
    assert.equal(bad.status, 400)
  } finally {
    server.close()
  }
})

test('新增校验 + 空列表第一条自动成为默认', async () => {
  const configManager = makeConfigManager([])
  const { server, base } = await startApp(configManager)
  try {
    const bad = await fetch(`${base}/api/ai-model/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'ftp://x', modelName: 'x' }),
    })
    assert.equal(bad.status, 400)

    const created = await (await fetch(`${base}/api/ai-model/models`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ endpoint: 'https://n.example/v1', modelName: 'n', displayName: 'N', apiKey: 'kn' }),
    })).json()
    assert.ok(created.id)
    assert.equal(created.model.isDefault, true)
    assert.equal(configManager.raw.models[0].isDefault, true)
    assert.equal(configManager.raw.models[0].apiKey, 'kn')
  } finally {
    server.close()
  }
})

test('连通性状态缓存：按字符串 id 测试/取回，数字 id 兼容，模型配置变更后作废', async () => {
  const upstream = await startUpstream()
  const configManager = makeConfigManager([
    {
      id: 'model-a', name: 'Model A', baseURL: `http://127.0.0.1:${upstream.port}/v1`,
      model: 'a', apiKey: 'sk-1234567890abcdef', isDefault: true,
    },
  ])
  const { server, base } = await startApp(configManager)
  try {
    const before = await (await fetch(`${base}/api/ai-model/models/status`)).json()
    assert.deepEqual(before.statuses, {})

    // 对话页模型下拉按 config.json 字符串 id 触发测试（不再是包中间件要求的数字 id）
    const tested = await (await fetch(`${base}/api/ai-model/models/model-a/test`, { method: 'POST' })).json()
    assert.equal(tested.ok, true)
    assert.equal(typeof tested.latencyMs, 'number')
    assert.equal(typeof tested.id, 'number')
    assert.equal(upstream.seenAuth.at(-1), 'Bearer sk-1234567890abcdef')

    const after = await (await fetch(`${base}/api/ai-model/models/status`)).json()
    assert.equal(after.ok, true)
    assert.equal(after.statuses['model-a'].ok, true)
    assert.equal(after.statuses['model-a'].latencyMs, tested.latencyMs)
    assert.equal(typeof after.statuses['model-a'].testedAt, 'number')
    assert.equal(after.statuses['model-a'].fingerprint, undefined, '指纹只用于内部作废，不下发')

    // 包中间件用的数字 id 仍可测试并刷新同一条缓存
    const byNumeric = await (await fetch(`${base}/api/ai-model/models/${tested.id}/test`, { method: 'POST' })).json()
    assert.equal(byNumeric.ok, true)
    assert.equal((await (await fetch(`${base}/api/ai-model/models/status`)).json()).statuses['model-a'].ok, true)

    // 改 endpoint / model / key 后旧结果作废，避免展示错模型的状态
    configManager.raw.models[0].model = 'a-2'
    const stale = await (await fetch(`${base}/api/ai-model/models/status`)).json()
    assert.deepEqual(stale.statuses, {})

    const missing = await fetch(`${base}/api/ai-model/models/nope/test`, { method: 'POST' })
    assert.equal(missing.status, 404)
  } finally {
    server.close(); upstream.server.close()
  }
})
