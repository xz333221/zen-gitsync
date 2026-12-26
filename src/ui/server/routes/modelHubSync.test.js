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
// 模型中心同步（/api/ai-model/hub-sync*）的接口测试：
// 成功同步新增/更新/删除 hub 旧条目/保留本地模型/不覆盖本地默认、
// 无本地默认时采用 hub 的 isDefault、401 / 格式错误 / 网络失败不破坏模型列表、
// 设置读取脱敏与保存（url 规范化、空 apiKey 表示不改、enabled=true 自动同步）。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import express from 'express'
import { createAiModelConfigRouter } from './aiModelStore.js'

function makeConfigManager(initial) {
  let raw = structuredClone(initial)
  return {
    get raw() { return raw },
    async readRawConfigFile() { return structuredClone(raw) },
    async writeRawConfigFile(obj) { raw = structuredClone(obj) },
  }
}

async function startHub(handler) {
  const requests = []
  const server = http.createServer((req, res) => {
    requests.push({ url: req.url, method: req.method, auth: req.headers.authorization || '' })
    handler(req, res)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return { server, base, requests }
}

function jsonHub(payload, status = 200) {
  return (_req, res) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(payload))
  }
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

async function postJson(url, body) {
  const res = await fetch(url, {
    method: 'POST',
    headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

test('同步成功：新增/更新保留 id/删除 hub 旧条目/保留本地/不覆盖本地默认', async () => {
  const hubModels = [
    {
      hub_id: 'h1', name: 'New Name', endpoint: 'https://hub.example/v1',
      model: 'gpt-old', apiKey: 'sk-updated', isDefault: true, enabled: true,
    },
    {
      hub_id: 'h3', name: 'New Model', endpoint: 'https://hub.example/v1/',
      model: 'gpt-new', apiKey: 'sk-new', accessKeyId: 'ak', secretAccessKey: 'sk', isDefault: false, enabled: true,
    },
  ]
  const hub = await startHub(jsonHub({ object: 'list', models: hubModels }))
  const configManager = makeConfigManager({
    models: [
      { id: 'local-1', name: 'Local', baseURL: 'https://local.example/v1', model: 'local-a', apiKey: 'sk-local', isDefault: true },
      { id: 'hub-keep', name: 'Old Name', baseURL: 'https://hub.example/v1', model: 'gpt-old', apiKey: 'sk-old', source: 'hub', hubId: 'h1' },
      { id: 'hub-drop', name: 'Drop', baseURL: 'https://hub.example/v1', model: 'gpt-drop', apiKey: 'sk-drop', source: 'hub', hubId: 'h2' },
    ],
    modelHub: { enabled: true, url: `${hub.base}/`, apiKey: 'ak_test_key', lastSyncAt: '', lastSyncResult: '' },
  })
  const { server, base } = await startApp(configManager)
  try {
    const first = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(first.status, 200)
    assert.equal(first.body.ok, true)
    assert.equal(first.body.synced, 2)
    assert.equal(first.body.removed, 1)
    assert.equal(first.body.keptLocal, 1)
    assert.equal(hub.requests.at(-1).url, '/v1/sync/models')
    assert.equal(hub.requests.at(-1).auth, 'Bearer ak_test_key')

    const models = configManager.raw.models
    assert.equal(models.length, 3)
    const local = models.find(m => m.id === 'local-1')
    assert.equal(local.apiKey, 'sk-local')
    assert.equal(local.isDefault, true)
    assert.equal(local.source, undefined)

    const updated = models.find(m => m.id === 'hub-keep')
    assert.ok(updated, '匹配 endpoint+model 时必须保留原 id')
    assert.equal(updated.name, 'New Name')
    assert.equal(updated.apiKey, 'sk-updated')
    assert.equal(updated.source, 'hub')
    assert.equal(updated.hubId, 'h1')
    assert.equal(updated.isDefault, false, '不得用 hub 的 isDefault 覆盖本地默认')

    assert.equal(models.find(m => m.id === 'hub-drop'), undefined)
    const added = models.find(m => m.model === 'gpt-new')
    assert.ok(added)
    assert.equal(added.baseURL, 'https://hub.example/v1')
    assert.equal(added.apiKey, 'sk-new')
    assert.equal(added.accessKeyId, 'ak')
    assert.equal(added.secretAccessKey, 'sk')
    assert.equal(added.source, 'hub')
    assert.equal(added.hubId, 'h3')
    assert.equal(added.isDefault, false)
    assert.match(added.id, /^model-hub-/)

    assert.equal(configManager.raw.models.filter(m => m.isDefault).length, 1)
    assert.equal(configManager.raw.modelHub.url, hub.base, '保存的地址应已去掉尾斜杠')
    assert.match(configManager.raw.modelHub.lastSyncAt, /^\d{4}-\d{2}-\d{2}T/)
    assert.match(configManager.raw.modelHub.lastSyncResult, /同步成功/)

    // 重复同步：id 稳定、不再删除
    const second = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(second.body.ok, true)
    assert.equal(second.body.removed, 0)
    assert.equal(second.body.synced, 2)
    assert.equal(configManager.raw.models.find(m => m.model === 'gpt-new').id, added.id)
  } finally {
    server.close()
    hub.server.close()
  }
})

test('本地没有任何默认模型时采用 hub 的 isDefault', async () => {
  const hub = await startHub(jsonHub({
    object: 'list',
    models: [
      { hub_id: 'h1', name: 'A', endpoint: 'https://hub.example/v1', model: 'a', apiKey: 'ka', isDefault: false },
      { hub_id: 'h2', name: 'B', endpoint: 'https://hub.example/v1', model: 'b', apiKey: 'kb', isDefault: true },
    ],
  }))
  const configManager = makeConfigManager({
    models: [
      { id: 'local-1', name: 'Local', baseURL: 'https://local.example/v1', model: 'local-a', apiKey: 'sk-local', isDefault: false },
    ],
    modelHub: { enabled: true, url: hub.base, apiKey: 'ak_test_key', lastSyncAt: '', lastSyncResult: '' },
  })
  const { server, base } = await startApp(configManager)
  try {
    const res = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(res.body.ok, true)
    const models = configManager.raw.models
    assert.equal(models.find(m => m.id === 'local-1').isDefault, false)
    assert.equal(models.find(m => m.model === 'a').isDefault, false)
    assert.equal(models.find(m => m.model === 'b').isDefault, true)
  } finally {
    server.close()
    hub.server.close()
  }
})

test('401：给出可读错误、不改模型列表、记录 lastSyncResult', async () => {
  const hub = await startHub(jsonHub({ message: 'invalid key' }, 401))
  const initialModels = [
    { id: 'local-1', name: 'Local', baseURL: 'https://local.example/v1', model: 'local-a', apiKey: 'sk-local', isDefault: true },
  ]
  const configManager = makeConfigManager({
    models: initialModels,
    modelHub: { enabled: true, url: hub.base, apiKey: 'ak_bad', lastSyncAt: '', lastSyncResult: '' },
  })
  const { server, base } = await startApp(configManager)
  try {
    const res = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(res.status, 200)
    assert.equal(res.body.ok, false)
    assert.match(res.body.message, /401/)
    assert.deepEqual(configManager.raw.models, initialModels)
    assert.match(configManager.raw.modelHub.lastSyncResult, /401/)
    assert.ok(configManager.raw.modelHub.lastSyncAt)
  } finally {
    server.close()
    hub.server.close()
  }
})

test('返回格式不对：不改模型列表并记录错误', async () => {
  const hub = await startHub(jsonHub({ object: 'list', models: 'not-an-array' }))
  const initialModels = [
    { id: 'local-1', name: 'Local', baseURL: 'https://local.example/v1', model: 'local-a', apiKey: 'sk-local', isDefault: true },
  ]
  const configManager = makeConfigManager({
    models: initialModels,
    modelHub: { enabled: true, url: hub.base, apiKey: 'ak_test_key', lastSyncAt: '', lastSyncResult: '' },
  })
  const { server, base } = await startApp(configManager)
  try {
    const res = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(res.body.ok, false)
    assert.match(res.body.message, /格式/)
    assert.deepEqual(configManager.raw.models, initialModels)
    assert.match(configManager.raw.modelHub.lastSyncResult, /格式/)
  } finally {
    server.close()
    hub.server.close()
  }
})

test('网络失败：给出可读错误、不改模型列表、记录 lastSyncResult', async () => {
  const dead = await startHub(jsonHub({}))
  const deadUrl = dead.base
  await new Promise(resolve => dead.server.close(resolve))
  const initialModels = [
    { id: 'local-1', name: 'Local', baseURL: 'https://local.example/v1', model: 'local-a', apiKey: 'sk-local', isDefault: true },
  ]
  const configManager = makeConfigManager({
    models: initialModels,
    modelHub: { enabled: true, url: deadUrl, apiKey: 'ak_test_key', lastSyncAt: '', lastSyncResult: '' },
  })
  const { server, base } = await startApp(configManager)
  try {
    const res = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(res.body.ok, false)
    assert.match(res.body.message, /连接模型中心失败|连接模型中心超时/)
    assert.deepEqual(configManager.raw.models, initialModels)
    assert.match(configManager.raw.modelHub.lastSyncResult, /连接模型中心/)
    assert.ok(configManager.raw.modelHub.lastSyncAt)
  } finally {
    server.close()
  }
})

test('设置接口：url 规范化、脱敏读取、空 apiKey 不改、enabled=true 自动同步', async () => {
  const hub = await startHub(jsonHub({
    object: 'list',
    models: [{ hub_id: 'h1', name: 'A', endpoint: 'https://hub.example/v1', model: 'a', apiKey: 'ka', isDefault: true }],
  }))
  const configManager = makeConfigManager({
    models: [],
    modelsSeeded: true,
    modelHub: { enabled: false, url: 'https://ai.flowdash.cn', apiKey: 'ak_existing_secret', lastSyncAt: '', lastSyncResult: '' },
  })
  const { server, base } = await startApp(configManager)
  try {
    // url 缺协议补 https://、去尾斜杠；apiKey 留空保持原值；关闭时不自动同步
    const saved = await postJson(`${base}/api/ai-model/hub-sync`, {
      enabled: false, url: 'ai.flowdash.cn/foo/', apiKey: '',
    })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.ok, true)
    assert.equal(saved.body.modelHub.url, 'https://ai.flowdash.cn/foo')
    assert.equal(saved.body.modelHub.hasApiKey, true)
    assert.equal(saved.body.modelHub.apiKey, '')
    assert.equal(saved.body.sync, null)
    assert.equal(configManager.raw.modelHub.apiKey, 'ak_existing_secret', '空 apiKey 不得清掉已保存的密钥')
    assert.equal(configManager.raw.modelHub.enabled, false)

    // GET 当前设置：不回明文密钥
    const got = await (await fetch(`${base}/api/ai-model/hub-sync`)).json()
    assert.equal(got.ok, true)
    assert.equal(got.modelHub.apiKey, '')
    assert.equal(got.modelHub.hasApiKey, true)
    assert.equal(got.modelHub.apiKeyMasked, 'ak_exi****cret')
    assert.equal(got.modelHub.enabled, false)

    // 非法地址 400
    const bad = await postJson(`${base}/api/ai-model/hub-sync`, { url: 'ftp://x.example' })
    assert.equal(bad.status, 400)
    assert.equal(bad.body.ok, false)

    // 保存并开启自动同步
    const enabled = await postJson(`${base}/api/ai-model/hub-sync`, {
      enabled: true, url: hub.base,
    })
    assert.equal(enabled.body.ok, true)
    assert.equal(enabled.body.modelHub.enabled, true)
    assert.equal(enabled.body.sync?.ok, true)
    assert.equal(enabled.body.sync?.synced, 1)
    assert.equal(configManager.raw.models.length, 1)
    assert.equal(configManager.raw.models[0].hubId, 'h1')
    assert.equal(configManager.raw.models[0].isDefault, true, '本地没有任何模型时应采用 hub 默认')

    // 直接 POST /run 也能手动执行
    const run = await postJson(`${base}/api/ai-model/hub-sync/run`)
    assert.equal(run.body.ok, true)
    assert.equal(run.body.synced, 1)
    assert.equal(run.body.modelHub.enabled, true)
  } finally {
    server.close()
    hub.server.close()
  }
})
