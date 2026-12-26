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

// dsh 执行器（DeepSeek Harness，2026-12-24 接入）的回归测试。
//
// 钉住的口径（来自本机 0.1.5-rc.2 实测 + 官方 0.3.x headless README）：
//   1. 白名单 / 归一化里有 dsh（config.js 与 taskRunner 两份清单一致）
//   2. --version 解析 semver，只有 >=0.3.0 才带 --json / --permission-mode /
//      --approval-policy / --session-id；两代都靠 `-` 从 stdin 读 prompt
//   3. Windows dsh.cmd shim 解析成 node + @deepseek-ai/dsh/lib/bin.js，避开 spawn .cmd
//   4. 环境继承 DEEPSEEK_API_KEY，但空串要删掉（否则遮蔽 <cwd>/.env 后备）
//   5. NDJSON 事件：session.sessionId 落 claudeSessionId；text / thinking 分流；
//      final.text 与 text 重复必须忽略；tool_call / tool_result 按 callId 关联；
//      error 落 agentError；脏输入不抛错
//
// 隔离策略同 taskRunner.mcode.test.js。

import { test } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { mkdtempSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '../../../../..');

const sandbox = mkdtempSync(path.join(os.tmpdir(), 'zen-taskrunner-dsh-test-'));
process.env.USERPROFILE = sandbox;
process.env.HOME = sandbox;
delete process.env.HOMEDRIVE;
delete process.env.HOMEPATH;

const {
  parseDshVersion,
  dshSupportsJson,
  parseDshLauncherCmd,
  detectDshJsonSupport,
  buildDshArgs,
  buildDshEnv,
  buildDshModelPatchYaml,
  writeDshModelPatchFile,
  createDshEventHandler,
  normalizeTaskExecutor,
  TASK_EXECUTORS,
} = await import(
  pathToFileURL(path.join(projectRoot, 'src/ui/server/routes/workbench/taskRunner.js')).href
);

function makeSink() {
  const sink = { output: [], thinking: [] };
  sink.appendOutput = (t) => { if (t) sink.output.push(t); };
  sink.appendThinking = (t) => { if (t) sink.thinking.push(t); };
  return sink;
}

function makeTrackerSpy() {
  const records = [];
  return { records, record: (r) => records.push(r), flush: () => {} };
}

test('normalizeTaskExecutor：dsh 在白名单里，非法值回落 claude', () => {
  assert.deepEqual(TASK_EXECUTORS, ['claude', 'opencode', 'codex', 'codebuddy', 'pi', 'codearts', 'qoder', 'mcode', 'dsh']);
  assert.equal(normalizeTaskExecutor('dsh'), 'dsh');
  assert.equal(normalizeTaskExecutor(' DSH '), 'dsh');
  assert.equal(normalizeTaskExecutor(undefined), 'claude');
  assert.equal(normalizeTaskExecutor('deepseek'), 'claude');
});

test('parseDshVersion / dshSupportsJson：0.1.x 纯文本，0.3+ NDJSON', () => {
  assert.deepEqual(parseDshVersion('0.1.5-rc.2\n'), { major: 0, minor: 1, patch: 5 });
  assert.deepEqual(parseDshVersion('0.3.0-rc.1'), { major: 0, minor: 3, patch: 0 });
  assert.equal(parseDshVersion('not-a-version'), null);
  assert.equal(dshSupportsJson(parseDshVersion('0.1.5-rc.2')), false);
  assert.equal(dshSupportsJson(parseDshVersion('0.2.1-rc.5')), false);
  assert.equal(dshSupportsJson(parseDshVersion('0.3.0-rc.1')), true);
  assert.equal(dshSupportsJson(null), false);
});

test('parseDshLauncherCmd：从 npm 的 dsh.cmd 解出 node + lib/bin.js', () => {
  const dir = path.join(sandbox, 'npm-shim');
  const cli = path.join(dir, 'node_modules', '@deepseek-ai', 'dsh', 'lib', 'bin.js');
  fs.mkdirSync(path.dirname(cli), { recursive: true });
  fs.writeFileSync(cli, '// stub\n');
  const shim = path.join(dir, 'dsh.cmd');
  fs.writeFileSync(shim, [
    '@ECHO off',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@deepseek-ai\\dsh\\lib\\bin.js" %*',
  ].join('\r\n'));

  const parsed = parseDshLauncherCmd(shim);
  assert.ok(parsed);
  assert.equal(parsed.prefixArgs[0], cli);
  assert.ok(/(?:^|[\\/])node(?:\.exe)?$/i.test(parsed.exe));
});

test('parseDshLauncherCmd：解不出时返回 null（不瞎猜路径）', () => {
  assert.equal(parseDshLauncherCmd(path.join(sandbox, 'no-such.cmd')), null);
  const bogus = path.join(sandbox, 'bogus.cmd');
  fs.writeFileSync(bogus, '@ECHO off\r\n"node" "other.js" %*\r\n');
  assert.equal(parseDshLauncherCmd(bogus), null);
});

test('detectDshJsonSupport：必须带 prefixArgs 探测 dsh 版本，不能探成 node 版本', async () => {
  // [回归] 漏拼 prefixArgs 时会跑成 `node --version` → v22.23.4 → 误判成 0.3+
  const makeVersionScript = (name, ver) => {
    const file = path.join(sandbox, name);
    fs.writeFileSync(file, `console.log('${ver}');\n`);
    return file;
  };
  const oldScript = makeVersionScript('dsh-old.cjs', '0.1.5-rc.2');
  const newScript = makeVersionScript('dsh-new.cjs', '0.3.0-rc.1');
  assert.equal(await detectDshJsonSupport(process.execPath, [oldScript]), false);
  assert.equal(await detectDshJsonSupport(process.execPath, [newScript]), true);
});

test('buildDshArgs：0.3+ 带 --json + 权限档 + 可选 --session-id，stdin 走 `-`', () => {
  assert.deepEqual(buildDshArgs('', true), [
    '--profile', 'headless',
    '--json',
    '--permission-mode', 'danger-full-access',
    '--approval-policy', 'never',
    '-',
  ]);
  assert.deepEqual(buildDshArgs('session-abc', true), [
    '--profile', 'headless',
    '--json',
    '--permission-mode', 'danger-full-access',
    '--approval-policy', 'never',
    '--session-id', 'session-abc',
    '-',
  ]);
});

test('buildDshArgs：0.1.x 不带任何未知参数，只留 profile 与 stdin `-`', () => {
  assert.deepEqual(buildDshArgs('session-abc', false), ['--profile', 'headless', '-']);
  assert.ok(!buildDshArgs('', false).includes('--json'));
});

test('buildDshEnv：继承密钥，但删掉空串 DEEPSEEK_API_KEY（避免遮蔽 .env）', () => {
  const prev = process.env.DEEPSEEK_API_KEY;
  try {
    process.env.DEEPSEEK_API_KEY = '';
    const env = buildDshEnv();
    assert.equal('DEEPSEEK_API_KEY' in env, false);
    assert.equal(env.LANG, 'zh_CN.UTF-8');

    process.env.DEEPSEEK_API_KEY = 'sk-test';
    assert.equal(buildDshEnv().DEEPSEEK_API_KEY, 'sk-test');
  } finally {
    if (prev === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prev;
  }
});

test('buildDshEnv：叠加网关 overlay，覆盖 DEEPSEEK_BASE_URL / key', () => {
  const prevKey = process.env.DEEPSEEK_API_KEY;
  const prevBase = process.env.DEEPSEEK_BASE_URL;
  try {
    process.env.DEEPSEEK_API_KEY = 'sk-old';
    process.env.DEEPSEEK_BASE_URL = 'https://old.example';
    const env = buildDshEnv({
      DEEPSEEK_BASE_URL: 'https://hub.example',
      DEEPSEEK_API_KEY: 'ak_hub',
      NODE_OPTIONS: '--use-system-ca',
    });
    assert.equal(env.DEEPSEEK_BASE_URL, 'https://hub.example');
    assert.equal(env.DEEPSEEK_API_KEY, 'ak_hub');
    assert.equal(env.NODE_OPTIONS, '--use-system-ca');
    assert.equal(env.LANG, 'zh_CN.UTF-8');
    assert.equal(process.env.DEEPSEEK_API_KEY, 'sk-old', '不能改父进程环境');

    // overlay 给空串 key 时仍按老口径删掉
    const empty = buildDshEnv({ DEEPSEEK_API_KEY: '' });
    assert.equal('DEEPSEEK_API_KEY' in empty, false);
  } finally {
    if (prevKey === undefined) delete process.env.DEEPSEEK_API_KEY;
    else process.env.DEEPSEEK_API_KEY = prevKey;
    if (prevBase === undefined) delete process.env.DEEPSEEK_BASE_URL;
    else process.env.DEEPSEEK_BASE_URL = prevBase;
  }
});

test('buildDshArgs：0.3+ 有 patch 文件时在 `-` 之前追加 --patch <file>；0.1.x 忽略', () => {
  const withPatch = buildDshArgs('', true, 'C:/tmp/model.yml');
  assert.deepEqual(withPatch, [
    '--profile', 'headless',
    '--patch', 'C:/tmp/model.yml',
    '--json',
    '--permission-mode', 'danger-full-access',
    '--approval-policy', 'never',
    '-',
  ]);
  assert.deepEqual(buildDshArgs('s1', false, 'C:/tmp/model.yml'), ['--profile', 'headless', '-']);
  assert.ok(!buildDshArgs('', true, null).includes('--patch'));
});

test('buildDshModelPatchYaml / writeDshModelPatchFile：覆盖模型与网关 baseURL，缓存去重且无 BOM', () => {
  const yaml = buildDshModelPatchYaml('deepseek-v4-1-flash-261214');
  assert.equal(yaml, [
    '- id: agent-default-model',
    '  config:',
    '    provider: deepseek-official',
    '    model: "deepseek-v4-1-flash-261214"',
    '',
  ].join('\n'));

  // 有网关地址时追加 llm-deepseek 整份 config（用户 profile 里写死的 baseURL 会压过 env）
  const full = buildDshModelPatchYaml('m1', 'https://hub.example');
  assert.match(full, /- id: llm-deepseek/);
  assert.match(full, /baseURL: "https:\/\/hub\.example"/);
  assert.match(full, /apiKeyEnv: DEEPSEEK_API_KEY/);
  assert.match(full, /- id: "m1"/);
  // 目录条目必须声明 text+image：不写 inputModalities 时 dsh 默认只有 text，
  // read_image 会直接抛 MODEL_DOES_NOT_SUPPORT_IMAGES（能看图的模型也看不了）
  assert.match(full, /inputModalities: \["text", "image"\]/);
  assert.match(full, /- id: agent-default-model/);

  const file1 = writeDshModelPatchFile('deepseek-v4-1-flash-261214');
  assert.ok(file1 && fs.existsSync(file1));
  assert.ok(file1.startsWith(os.tmpdir()));
  const buf = fs.readFileSync(file1);
  assert.notEqual(buf[0], 0xef, '不能有 UTF-8 BOM');
  assert.equal(buf.toString('utf8'), yaml);
  assert.equal(writeDshModelPatchFile('deepseek-v4-1-flash-261214'), file1, '同模型复用同一文件');

  const file2 = writeDshModelPatchFile('deepseek-v4-1-flash-261214', 'https://hub.example');
  assert.notEqual(file2, file1, 'baseURL 不同用不同 overlay');
  assert.match(fs.readFileSync(file2, 'utf8'), /llm-deepseek/);
  assert.equal(writeDshModelPatchFile(''), null);
});

test('dsh 事件：session.sessionId 落 claudeSessionId，后续不顶替', () => {
  const job = {};
  const handle = createDshEventHandler(job, () => {}, () => {}, makeTrackerSpy());
  handle({ type: 'session', sessionId: 'session-1', cwd: 'D:\\repo' });
  handle({ type: 'session', sessionId: 'session-2' });
  assert.equal(job.claudeSessionId, 'session-1');
});

test('dsh 事件：text / thinking 分流，final.text 忽略（避免正文翻倍）', () => {
  const job = {};
  const sink = makeSink();
  const handle = createDshEventHandler(job, sink.appendOutput, sink.appendThinking, makeTrackerSpy());

  handle({ type: 'status', phase: 'turn_start', turn: 1 });
  handle({ type: 'thinking', text: '先想想' });
  handle({ type: 'text', text: '第一部分' });
  handle({ type: 'text', text: '第二部分' });
  handle({ type: 'final', text: '第一部分第二部分' });
  handle({ type: 'future.event', whatever: true });
  handle(null);
  handle('not-an-object');

  assert.deepEqual(sink.output, ['第一部分', '第二部分']);
  assert.deepEqual(sink.thinking, ['先想想']);
});

test('dsh 事件：tool_call / tool_result 按 callId 关联（0.3.x 真实字段）', () => {
  const job = {};
  const tracker = makeTrackerSpy();
  const handle = createDshEventHandler(job, () => {}, () => {}, tracker);

  handle({ type: 'tool_call', callId: 'c1', tool: 'Bash', input: { command: 'ls' } });
  handle({ type: 'tool_result', callId: 'c1', status: 'completed', result: 'a.txt\nb.txt' });
  handle({ type: 'tool_call', callId: 'c2', tool: 'Edit', input: '{"path":"a.txt"}' });
  handle({ type: 'tool_result', callId: 'c2', status: 'error', result: '', error: 'denied' });

  assert.deepEqual(tracker.records[0], { id: 'c1', name: 'Bash', input: { command: 'ls' }, status: 'running' });
  assert.equal(tracker.records[1].status, 'done');
  assert.match(String(tracker.records[1].output), /a\.txt/);
  assert.equal(tracker.records[2].status, 'running');
  assert.equal(tracker.records[3].status, 'error');
  assert.match(String(tracker.records[3].error), /denied/);
});

test('dsh 事件：0.3.x 失败藏在 status(turn_end).reason / final.reason 里（不发 error 事件）', () => {
  const reason = {
    kind: 'error',
    error: { code: 'MISSING_CREDENTIAL', message: 'no API key for provider route' },
  };
  const job = {};
  const sink = makeSink();
  const handle = createDshEventHandler(job, sink.appendOutput, sink.appendThinking, makeTrackerSpy());
  handle({ type: 'status', phase: 'turn_end', turn: 1, reason });
  handle({ type: 'final', sessionId: 'session-1', reason, text: '' });
  assert.equal(job.agentError, 'MISSING_CREDENTIAL: no API key for provider route');

  const job2 = {};
  const handle2 = createDshEventHandler(job2, () => {}, () => {}, makeTrackerSpy());
  handle2({ type: 'final', sessionId: 'session-2', reason: { kind: 'error', error: { code: 'ABORTED' } }, text: '' });
  assert.equal(job2.agentError, 'ABORTED');

  const job3 = {};
  const handle3 = createDshEventHandler(job3, () => {}, () => {}, makeTrackerSpy());
  handle3({ type: 'status', phase: 'turn_end', turn: 1, reason: { kind: 'completed' } });
  handle3({ type: 'final', sessionId: 'session-3', reason: { kind: 'completed' }, text: 'ok' });
  assert.equal(job3.agentError, undefined);
  assert.deepEqual(sink.output, [], 'final.text 与逐块 text 重复，不当正文');
});

test('dsh 事件：error 落 agentError（兼容旧版，只记第一条）', () => {
  const job = {};
  const handle = createDshEventHandler(job, () => {}, () => {}, makeTrackerSpy());
  handle({ type: 'error', message: 'MISSING_CREDENTIAL: no API key' });
  handle({ type: 'error', message: '第二条不顶替' });
  assert.equal(job.agentError, 'MISSING_CREDENTIAL: no API key');
});
