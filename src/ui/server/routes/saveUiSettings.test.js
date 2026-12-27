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
// POST /api/config/save-ui-settings 对 ui.dispatchExecutorModels 的写入契约：
//   - 只保留字符串值（空串保留 = 跟随默认），非字符串丢弃，键值 trim
//   - 整体替换该键（不是浅合并旧条目），但不动 ui 段别的键
//   - 传坏值（数组 / 字符串 / 对象里全是非字符串）→ 落成 {}
//   - 没传这个键 → 保留磁盘上已有内容（旧客户端不带它时不能顺带清掉）

import { test } from 'node:test'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import express from 'express'
import { registerConfigRoutes } from './config.js'

function makeConfigManager(initial) {
  let raw = structuredClone(initial)
  return {
    get raw() { return raw },
    async readRawConfigFile() { return structuredClone(raw) },
    async writeRawConfigFile(obj) { raw = structuredClone(obj) },
    async loadConfig() { return structuredClone(raw) },
  }
}

async function startApp(configManager) {
  const app = express()
  registerConfigRoutes({
    app,
    configManager,
    execGitCommand: async () => '',
    getCurrentProjectPath: () => process.cwd(),
  })
  // 路由里的 asyncRoute 依赖全局 errorHandler，测试里补一个兜底中间件
  app.use((err, _req, res, _next) => {
    res.status(err?.statusCode || 500).json({ success: false, error: err?.message || String(err) })
  })
  const server = app.listen(0)
  await once(server, 'listening')
  const base = `http://127.0.0.1:${server.address().port}`
  return { server, base }
}

async function postUi(base, body) {
  const res = await fetch(`${base}/api/config/save-ui-settings`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
  return { status: res.status, body: await res.json().catch(() => null) }
}

test('save-ui-settings: dispatchExecutorModels 只留字符串值、整体替换、不动其它 ui 键', async () => {
  const cm = makeConfigManager({
    projects: {},
    ui: {
      fileListViewMode: 'tree',
      dispatchExecutorPriority: ['claude'],
      dispatchExecutorModels: { codex: 'old-model', pi: 'keep-me-until-replaced' },
    },
  })
  const { server, base } = await startApp(cm)
  try {
    const res = await postUi(base, {
      dispatchExecutorModels: {
        ' claude ': '  model-a  ',
        opencode: '',
        codex: 42,
        pi: null,
        qoder: { model: 'x' },
        '': 'model-b',
      },
    })
    assert.equal(res.status, 200)
    assert.equal(res.body.success, true)

    assert.deepEqual(cm.raw.ui.dispatchExecutorModels, { claude: 'model-a', opencode: '' })
    // 其它 ui 键不受影响
    assert.equal(cm.raw.ui.fileListViewMode, 'tree')
    assert.deepEqual(cm.raw.ui.dispatchExecutorPriority, ['claude'])
  } finally {
    server.close()
  }
})

test('save-ui-settings: 不传 dispatchExecutorModels 时保留旧值；坏值落成 {}', async () => {
  const cm = makeConfigManager({
    projects: {},
    ui: { dispatchExecutorModels: { claude: 'model-a' } },
  })
  const { server, base } = await startApp(cm)
  try {
    // 旧客户端只存别的键：不能顺带清掉执行器模型
    let res = await postUi(base, { fileListViewMode: 'list' })
    assert.equal(res.status, 200)
    assert.deepEqual(cm.raw.ui.dispatchExecutorModels, { claude: 'model-a' })
    assert.equal(cm.raw.ui.fileListViewMode, 'list')

    // 传数组 / 字符串 / 空对象 → 都是干净的 {}
    for (const bad of [['claude'], 'claude', { claude: 1, opencode: false }]) {
      res = await postUi(base, { dispatchExecutorModels: bad })
      assert.equal(res.status, 200)
      assert.deepEqual(cm.raw.ui.dispatchExecutorModels, {}, `bad=${JSON.stringify(bad)}`)
    }

    // 清空（空对象）也是合法值
    cm.raw.ui.dispatchExecutorModels = { claude: 'model-a' }
    res = await postUi(base, { dispatchExecutorModels: {} })
    assert.equal(res.status, 200)
    assert.deepEqual(cm.raw.ui.dispatchExecutorModels, {})
  } finally {
    server.close()
  }
})

test('save-ui-settings: 原配置没有 ui 段 / 该键不是对象时也能正常落盘', async () => {
  const cm = makeConfigManager({ projects: {}, ui: { dispatchExecutorModels: 'broken' } })
  const { server, base } = await startApp(cm)
  try {
    const res = await postUi(base, { dispatchExecutorModels: { opencode: 'gpt-two' } })
    assert.equal(res.status, 200)
    assert.deepEqual(cm.raw.ui.dispatchExecutorModels, { opencode: 'gpt-two' })
  } finally {
    server.close()
  }

  const cm2 = makeConfigManager({ projects: {} })
  const app2 = await startApp(cm2)
  try {
    const res = await postUi(app2.base, { dispatchExecutorModels: { claude: 'model-a' } })
    assert.equal(res.status, 200)
    assert.deepEqual(cm2.raw.ui.dispatchExecutorModels, { claude: 'model-a' })
  } finally {
    app2.server.close()
  }
})
