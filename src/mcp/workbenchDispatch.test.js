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
// workbench_dispatch 的 model 透传：schema 里有这个字段，handler 里非空才放进 body。
// 隔离：必须在 import 之前把 USERPROFILE/HOME 指到临时沙箱，否则会读本机真实的
// instances/ 并可能把任务派到正在跑的 g ui 里（真建任务）。fetch 也桩掉。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { pathToFileURL } from 'node:url';

const root = path.resolve(import.meta.dirname, '../..');
const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zgs-mcp-dispatch-test-'));
const savedEnv = {
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  HOMEDRIVE: process.env.HOMEDRIVE,
  HOMEPATH: process.env.HOMEPATH,
};
process.env.USERPROFILE = fakeHome;
process.env.HOME = fakeHome;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const { workbenchTools } = await import(pathToFileURL(path.join(root, 'src/mcp/tools/workbench.js')).href);
const { INSTANCES_DIR } = await import(pathToFileURL(path.join(root, 'src/mcp/paths.js')).href);

// 造一个"活着的"假 g ui 实例：心跳新鲜 + 当前进程 pid 存活。
// 不造的话 handler 会走"没有活实例"分支，根本到不了 liveFetch，也就测不到透传。
await fs.mkdir(path.join(fakeHome, '.zen-gitsync'), { recursive: true });
await fs.mkdir(INSTANCES_DIR, { recursive: true });
await fs.writeFile(
  path.join(INSTANCES_DIR, `${process.pid}.json`),
  JSON.stringify({ pid: process.pid, port: 59999, lastHeartbeat: Date.now(), projectPath: fakeHome }),
);

after(async () => {
  for (const k of Object.keys(savedEnv)) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  await fs.rm(fakeHome, { recursive: true, force: true }).catch(() => {});
});

const dispatchTool = workbenchTools.find(t => t.name === 'workbench_dispatch');

test('workbench_dispatch schema 声明 model', () => {
  assert.ok(dispatchTool, '工具表里必须有 workbench_dispatch');
  assert.equal(dispatchTool.inputSchema.properties.model.type, 'string');
});

test('workbench_dispatch 透传 model（有值才带，空白不带）', async () => {
  assert.ok(dispatchTool, '工具表里必须有 workbench_dispatch');
  const origFetch = globalThis.fetch;
  const bodies = [];
  globalThis.fetch = async (url, init) => {
    bodies.push(JSON.parse(String(init?.body || '{}')));
    return {
      ok: true,
      status: 200,
      json: async () => ({ success: true, task: {}, ran: false }),
      text: async () => '{}',
    };
  };
  try {
    // 有 model：body 带上它
    const r1 = await dispatchTool.handler({ text: '用指定模型', model: ' gpt-one ' }, {});
    assert.equal(r1.dispatched, true, `应当走到转发：${JSON.stringify(r1)}`);
    assert.equal(bodies.length, 1);
    assert.equal(bodies[0].text, '用指定模型');
    assert.equal(bodies[0].model, 'gpt-one');

    // 空白 model：不带这个键
    await dispatchTool.handler({ text: '空白模型', model: '   ' }, {});
    assert.equal(bodies.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(bodies[1], 'model'), false);
  } finally {
    globalThis.fetch = origFetch;
  }
});
