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
// /api/status_porcelain 回归：必须用 -z（NUL 分隔）输出，重命名才能拿到独立旧路径。
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { registerStatusRoutes } from './status.js'

test('/api/status_porcelain 使用 porcelain -z 并原样返回 NUL 分隔状态', async () => {
  const handlers = new Map()
  const app = {
    get(p, ...fns) { handlers.set(`GET ${p}`, fns[fns.length - 1]) }
  }
  const calls = []
  const porcelain = 'R  new.txt\0old.txt\0'
  registerStatusRoutes({
    app,
    getCommandHistory: () => [],
    execGitCommand: async (args) => {
      calls.push(args)
      if (args[0] === 'status') return { stdout: porcelain }
      if (args[0] === 'rev-parse') {
        const err = Object.assign(new Error('no MERGE_HEAD'), { code: 128 })
        return { stdout: '', stderr: '', error: err }
      }
      throw new Error(`unexpected git args: ${args.join(' ')}`)
    }
  })

  let payload = null
  const res = {
    statusCode: 200,
    status(c) { this.statusCode = c; return this },
    json(p) { payload = p; return this }
  }
  await handlers.get('GET /api/status_porcelain')({}, res)

  const statusArgs = calls.find((a) => a[0] === 'status')
  assert.ok(statusArgs.includes('-z'), `status 应带 -z: ${statusArgs.join(' ')}`)
  assert.equal(payload.status, porcelain)
})
