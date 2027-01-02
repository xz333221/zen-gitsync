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
// 本机站点反查表单测：全部走临时目录里造的假 nginx 配置，不依赖本机装没装 nginx、
// 也不去碰真实的 nginx 配置。
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import {
  extractServerBlocks,
  parseServerBlock,
  collectConfFiles,
  buildSiteMap,
  enrichPortsWithSites,
} from './localSiteMap.js';

const tmpRoots = [];
async function makeTmp() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'zen-sitemap-'));
  tmpRoots.push(dir);
  return dir;
}

after(async () => {
  for (const d of tmpRoots) {
    await fs.rm(d, { recursive: true, force: true }).catch(() => {});
  }
});

const MAIN_CONF = `
worker_processes 1;
events { worker_connections 1024; }
http {
  include       mime.types;
  include       sites/*.conf;
}
`;

const SITE_TODO = `
# todo.flowdash.cn —— 待办
server {
    listen 80;
    server_name todo.flowdash.cn;
    location /api/ {
        proxy_pass http://127.0.0.1:3100/api/;
    }
    location / {
        root "C:/workspace/flowdash/todo/dist";
        try_files $uri $uri/ /index.html;
    }
}
`;

const SITE_HOME = `
server {
    listen 80;
    server_name home.flowdash.cn 127.0.0.1 localhost;
    location /a { proxy_pass http://127.0.0.1:6002/; }
    location /b { proxy_pass http://localhost:7001; }
    location /c { proxy_pass http://127.0.0.1:3210/; }
    location = /upload { proxy_pass http://127.0.0.1:6003/upload; }
}
`;

const SITE_BLOG = `
server {
    listen 80;
    server_name blog.flowdash.cn;
    root "C:/workspace/flowdash/blog/web/dist";
    location / {
        proxy_pass http://127.0.0.1:6002/;
    }
}
`;

const SITE_EXTERNAL = `
server {
    listen 80;
    server_name proxy.example.com;
    location / { proxy_pass https://example.org:8443; }
}
`;

test('extractServerBlocks：按花括号配对切出多个 server 块，忽略注释里的假 server', () => {
  const blocks = extractServerBlocks(`
    # server { 注释里的是假块 }
    server {
      listen 80;
      location / { proxy_pass http://127.0.0.1:3100; }
    }
    server { listen 80; server_name b.cn; }
  `);
  assert.equal(blocks.length, 2);
  assert.match(blocks[0], /proxy_pass http:\/\/127\.0\.0\.1:3100/);
  assert.match(blocks[1], /server_name b\.cn/);
});

test('parseServerBlock：提取主域名 / root / 只认本机反代端口', () => {
  const info = parseServerBlock(extractServerBlocks(SITE_HOME)[0]);
  assert.deepEqual(info.ports.sort((a, b) => a - b), [3210, 6002, 6003, 7001]);
  assert.deepEqual(info.names, ['home.flowdash.cn']);
  assert.equal(info.root, '');
  // 外部域名反代不当作本机端口
  const ext = parseServerBlock(extractServerBlocks(SITE_EXTERNAL)[0]);
  assert.deepEqual(ext.ports, []);
});

test('collectConfFiles：include sites/*.conf 展开且不匹配 .conf.bak-* 备份文件', async () => {
  const dir = await makeTmp();
  await fs.mkdir(path.join(dir, 'conf', 'sites'), { recursive: true });
  await fs.writeFile(path.join(dir, 'conf', 'nginx.conf'), MAIN_CONF);
  await fs.writeFile(path.join(dir, 'conf', 'mime.types'), 'types {}');
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'todo.conf'), SITE_TODO);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'todo.conf.bak-authlimit'), SITE_BLOG);
  const files = await collectConfFiles(path.join(dir, 'conf', 'nginx.conf'));
  assert.ok(files.some(f => f.endsWith(path.join('sites', 'todo.conf'))));
  assert.ok(!files.some(f => f.includes('.bak-')));
});

test('buildSiteMap：端口 → 站点候选，同端口多站点都保留', async () => {
  const dir = await makeTmp();
  await fs.mkdir(path.join(dir, 'conf', 'sites'), { recursive: true });
  await fs.writeFile(path.join(dir, 'conf', 'nginx.conf'), MAIN_CONF);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'todo.conf'), SITE_TODO);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'home.conf'), SITE_HOME);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'blog.conf'), SITE_BLOG);
  const map = await buildSiteMap(path.join(dir, 'conf', 'nginx.conf'));
  assert.equal(map.get(3100)[0].site, 'todo.flowdash.cn');
  assert.equal(map.get(7001)[0].site, 'home.flowdash.cn');
  assert.equal(map.get(3210)[0].site, 'home.flowdash.cn');
  assert.equal(map.get(6003)[0].site, 'home.flowdash.cn');
  // 6002 同时被 home 与 blog 反代：两个候选都在，交给 enrich 阶段按项目目录挑
  const names6002 = map.get(6002).map(c => c.site).sort();
  assert.deepEqual(names6002, ['blog.flowdash.cn', 'home.flowdash.cn']);
  assert.equal(map.has(5432), false);
});

test('enrichPortsWithSites：按项目目录优先匹配站点，不认识的端口原样返回', async () => {
  const dir = await makeTmp();
  await fs.mkdir(path.join(dir, 'conf', 'sites'), { recursive: true });
  await fs.writeFile(path.join(dir, 'conf', 'nginx.conf'), MAIN_CONF);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'todo.conf'), SITE_TODO);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'home.conf'), SITE_HOME);
  await fs.writeFile(path.join(dir, 'conf', 'sites', 'blog.conf'), SITE_BLOG);
  const map = await buildSiteMap(path.join(dir, 'conf', 'nginx.conf'));

  const ports = [
    { protocol: 'TCP', localAddress: '0.0.0.0', localPort: 3100, state: 'LISTENING', pid: 1, processName: 'node.exe' },
    { protocol: 'TCP', localAddress: '0.0.0.0', localPort: 7001, state: 'LISTENING', pid: 2, processName: 'node.exe' },
    { protocol: 'TCP', localAddress: '0.0.0.0', localPort: 6002, state: 'LISTENING', pid: 3, processName: 'node.exe' },
    { protocol: 'TCP', localAddress: '127.0.0.1', localPort: 5432, state: 'LISTENING', pid: 4, processName: 'postgres.exe' },
  ];
  const out = enrichPortsWithSites(ports, map, ['C:\\workspace\\flowdash\\todo', 'C:/workspace/flowdash/blog']);
  // todo 的 root 在项目目录下 → project 命中
  assert.equal(out[0].site, 'todo.flowdash.cn');
  assert.equal(out[0].project, 'todo');
  // home 的 root 为空，没有项目命中 → 仍给站点名，project 为空串
  assert.equal(out[1].site, 'home.flowdash.cn');
  assert.equal(out[1].project, '');
  // 6002 两个站点都反代：优先挑 root 能对上项目目录的 blog
  assert.equal(out[2].site, 'blog.flowdash.cn');
  assert.equal(out[2].project, 'blog');
  // 不认识的端口：原对象返回，不新增 site/project
  assert.equal(out[3], ports[3]);
  assert.equal('site' in out[3], false);
});

test('enrichPortsWithSites：没有站点表时全部原样返回', () => {
  const ports = [{ protocol: 'TCP', localPort: 3000 }];
  const out = enrichPortsWithSites(ports, new Map(), ['C:/p']);
  assert.equal(out[0], ports[0]);
});
