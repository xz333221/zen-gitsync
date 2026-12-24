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
// resolveStartPort 的契约测试：
// 默认 sequential（端口稳定，避免浏览器通知授权因随机端口反复申请），random 仍可选。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolveStartPort } from './randomStartPort.js';

function withoutEnvPort(fn) {
  const saved = process.env.PORT;
  delete process.env.PORT;
  try {
    return fn();
  } finally {
    if (saved === undefined) delete process.env.PORT;
    else process.env.PORT = saved;
  }
}

test('resolveStartPort: 默认 sequential 4000-6000（含两端）', () => {
  withoutEnvPort(() => {
    const r = resolveStartPort();
    assert.equal(r.startPort, 4000);
    assert.equal(r.source, 'sequential');
    assert.equal(r.mode, 'sequential');
    assert.equal(r.min, 4000);
    assert.equal(r.max, 6000);
  });
});

test('resolveStartPort: sequential 使用自定义范围下界，单端口范围也支持', () => {
  withoutEnvPort(() => {
    const r = resolveStartPort({ mode: 'sequential', min: 5100, max: 5105 });
    assert.equal(r.startPort, 5100);
    assert.equal(r.source, 'sequential');
    assert.equal(r.min, 5100);
    assert.equal(r.max, 5105);

    const single = resolveStartPort({ mode: 'sequential', min: 5100, max: 5100 });
    assert.equal(single.startPort, 5100);
    assert.equal(single.min, 5100);
    assert.equal(single.max, 5100);
  });
});

test('resolveStartPort: random 在 [min, max] 闭区间内取值', () => {
  withoutEnvPort(() => {
    const realRandom = Math.random;
    try {
      Math.random = () => 0;
      assert.equal(resolveStartPort({ mode: 'random', min: 4100, max: 4102 }).startPort, 4100);
      assert.equal(resolveStartPort({ mode: 'random', min: 4100, max: 4102 }).source, 'random');
      Math.random = () => 0.999999;
      assert.equal(resolveStartPort({ mode: 'random', min: 4100, max: 4102 }).startPort, 4102);
    } finally {
      Math.random = realRandom;
    }
    for (let i = 0; i < 50; i++) {
      const r = resolveStartPort({ mode: 'random', min: 4100, max: 4102 });
      assert.ok(Number.isInteger(r.startPort) && r.startPort >= 4100 && r.startPort <= 4102);
    }
  });
});

test('resolveStartPort: 非法范围回退默认，未知 mode 按 sequential', () => {
  withoutEnvPort(() => {
    const badRange = resolveStartPort({ mode: 'sequential', min: 5000, max: 4000 });
    assert.equal(badRange.startPort, 4000);
    assert.equal(badRange.min, 4000);
    assert.equal(badRange.max, 6000);

    const outOfRange = resolveStartPort({ mode: 'sequential', min: 70000, max: 80000 });
    assert.equal(outOfRange.startPort, 4000);

    const unknownMode = resolveStartPort({ mode: 'weird', min: 5100, max: 5110 });
    assert.equal(unknownMode.source, 'sequential');
    assert.equal(unknownMode.startPort, 5100);
  });
});

test('resolveStartPort: 环境变量 PORT 优先于配置', () => {
  const saved = process.env.PORT;
  process.env.PORT = '5545';
  try {
    const r = resolveStartPort({ mode: 'random', min: 4000, max: 6000 });
    assert.equal(r.startPort, 5545);
    assert.equal(r.source, 'env');
  } finally {
    if (saved === undefined) delete process.env.PORT;
    else process.env.PORT = saved;
  }
});
