import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  normalizeFileSpaceString,
  resolveFileSpace,
  displayNameFromPath,
  buildFileSpaceBlock,
  rememberFileSpace,
  recallFileSpace,
  forgetFileSpace,
} from './fileSpace.js';

test('normalizeFileSpaceString 去换行、trim 并截断', () => {
  assert.equal(normalizeFileSpaceString('  D:\\ws\\proj\n  '), 'D:\\ws\\proj');
  assert.equal(normalizeFileSpaceString(null), '');
  assert.equal(normalizeFileSpaceString('a'.repeat(700)).length, 512);
});

test('displayNameFromPath 取路径末段（忽略尾部分隔符）', () => {
  assert.equal(displayNameFromPath('D:\\ws\\zen-gitsync\\'), 'zen-gitsync');
  assert.equal(displayNameFromPath('/home/u/blog'), 'blog');
  assert.equal(displayNameFromPath(''), '');
});

test('resolveFileSpace：空串合法表示不设定；相对路径 / 不存在 / 非目录均拒绝', async () => {
  assert.deepEqual(await resolveFileSpace(''), { ok: true, path: '' });
  assert.deepEqual(await resolveFileSpace(null), { ok: true, path: '' });

  const rel = await resolveFileSpace('relative/dir');
  assert.equal(rel.ok, false);
  assert.match(rel.error, /绝对路径/);

  const missing = await resolveFileSpace(path.join(os.tmpdir(), `no-such-dir-${Date.now()}`));
  assert.equal(missing.ok, false);
  assert.match(missing.error, /不存在/);

  const dir = mkdtempSync(path.join(os.tmpdir(), 'zen-file-space-'));
  const ok = await resolveFileSpace(dir);
  assert.equal(ok.ok, true);
  assert.equal(ok.path, path.resolve(dir));

  const file = path.join(dir, 'a.txt');
  writeFileSync(file, 'x');
  const notDir = await resolveFileSpace(file);
  assert.equal(notDir.ok, false);
  assert.match(notDir.error, /不是目录/);
});

test('进程内镜像：remember / recall（含清除为 ""）/ forget', () => {
  assert.equal(recallFileSpace('s1', 'fallback'), 'fallback');
  rememberFileSpace('s1', 'D:\\ws\\blog');
  assert.equal(recallFileSpace('s1', 'fallback'), 'D:\\ws\\blog');
  // 清除也是合法的"最新值"，不能被 fallback 顶掉
  rememberFileSpace('s1', '');
  assert.equal(recallFileSpace('s1', 'fallback'), '');
  forgetFileSpace('s1');
  assert.equal(recallFileSpace('s1', 'fallback'), 'fallback');
  rememberFileSpace('', 'D:\\ws\\x'); // 空 id 忽略
  assert.equal(recallFileSpace('', 'fallback'), 'fallback');
});

test('buildFileSpaceBlock：已设定时带名称/路径/优先级；未设定时带当前目录与 list_projects 指引', () => {
  const setZh = buildFileSpaceBlock({ fileSpace: 'D:\\ws\\zen-gitsync', cwd: 'C:\\Users\\xuze', locale: 'zh' });
  assert.match(setZh, /文件空间（用户为本会话选定）/);
  assert.match(setZh, /名称：zen-gitsync/);
  assert.match(setZh, /路径：D:\\ws\\zen-gitsync/);
  assert.match(setZh, /优先于系统提示/);

  const setEn = buildFileSpaceBlock({ fileSpace: 'D:\\ws\\zen-gitsync', cwd: 'C:\\Users\\xuze', locale: 'en-US' });
  assert.match(setEn, /File space \(selected by the user/);
  assert.match(setEn, /D:\\ws\\zen-gitsync/);

  const unsetZh = buildFileSpaceBlock({ fileSpace: '', cwd: 'C:\\Users\\xuze', locale: 'zh' });
  assert.match(unsetZh, /没有为本会话显式指定文件空间/);
  assert.match(unsetZh, /C:\\Users\\xuze/);
  assert.match(unsetZh, /list_projects/);

  const unsetEn = buildFileSpaceBlock({ fileSpace: '', cwd: '/repo/a', locale: 'en' });
  assert.match(unsetEn, /No file space is explicitly selected/);
  assert.match(unsetEn, /list_projects/);
});
