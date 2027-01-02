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
import express from 'express';
import logger from '../utils/logger.js'
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';

import { registerGitDiffRoutes } from './git/diff.js';
import { registerAiDiffSummaryRoutes } from './git/aiDiffSummary.js';
import { createDiffHelpers } from './git/diffUtils.js';
import { registerGitStashRoutes } from './git/stash.js';
import { registerGitTagRoutes } from './git/tags.js';
import { registerGitRemoteRoutes, __testables as remoteTestables } from './git/remotes.js';
import { registerGitCloneRoutes } from './git/clone.js';
import {
  assertGitRef,
  assertGitHash,
  assertGitPath,
  assertGitPathArg,
  assertGitRemoteUrl,
  assertGitConfigKey,
  assertGitConfigValue
} from '../utils/gitArgs.js';
import {
  describeGitProcessFailure,
  GIT_NOT_FOUND
} from '../utils/gitExitCode.js';

// 推送前确认 remote 配置存在:没有 remote 时 git push 只会报 "origin does not appear..."
// 并以 500 冒出去,前端网络层会把 5xx 误判成"本地服务断开"。这里提前拦成 400 NO_REMOTE。
// remoteName 为空表示调用方不限定 remote(裸 push 走上游),只要求仓库里至少有一个 remote。
async function listRemoteNames(execGitCommand) {
  const res = await execGitCommand(['remote'], { ignoreError: true, log: false });
  // PATH 里没有 git.exe:ignoreError 会把 ENOENT 包在 res.error 里返回,
  // 必须重新抛出,让外层走 GIT_NOT_FOUND,不能误报成 NO_REMOTE。
  if (res?.error?.code === 'ENOENT') throw res.error;
  return String(res?.stdout || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function findMissingRemote(execGitCommand, remoteName) {
  const names = await listRemoteNames(execGitCommand);
  if (names.length === 0) return '当前仓库还没有配置远程仓库，请先添加远程仓库';
  if (remoteName && !names.includes(remoteName)) {
    return `当前仓库没有配置远程仓库 ${remoteName}，请先添加远程仓库`;
  }
  return '';
}

// /api/git/push-with-upstream 的 remote 解析：
//   - 显式传入 → 校验存在（缺失仍 NO_REMOTE）
//   - 缺省 → 有 origin 用 origin；否则唯一远程就用它；多远程且无 origin → 400 AMBIGUOUS_REMOTE
// 返回 { remote } 或 { status, payload }。
async function resolveUpstreamRemote(execGitCommand, requestedRemote) {
  const names = await listRemoteNames(execGitCommand);
  if (names.length === 0) {
    return { status: 400, payload: noRemotePayload('当前仓库还没有配置远程仓库，请先添加远程仓库') };
  }
  const hasExplicit = requestedRemote !== undefined && requestedRemote !== null
    && String(requestedRemote).trim() !== '';
  if (hasExplicit) {
    const safeRemote = assertGitRef(requestedRemote, '远程仓库名');
    if (!names.includes(safeRemote)) {
      return {
        status: 400,
        payload: noRemotePayload(`当前仓库没有配置远程仓库 ${safeRemote}，请先添加远程仓库`)
      };
    }
    return { remote: safeRemote };
  }
  if (names.includes('origin')) return { remote: 'origin' };
  if (names.length === 1) return { remote: names[0] };
  return {
    status: 400,
    payload: {
      success: false,
      error: `当前仓库配置了多个远程仓库且没有名为 origin 的远程，请明确指定远程仓库。可用远程：${names.join('、')}`,
      errorCode: 'AMBIGUOUS_REMOTE',
      remotes: names
    }
  };
}

function noRemotePayload(message) {
  return { success: false, error: message, errorCode: 'NO_REMOTE' };
}

// 按精确路径执行的 git 命令统一走这里：GIT_LITERAL_PATHSPECS=1 关闭 pathspec 通配，
// 否则 [id].ts 会被当成字符类匹配 i.ts / d.ts 等文件。仅作用于本次子进程 env。
function execGitLiteral(execGitCommand, args, options = {}) {
  return execGitCommand(args, {
    ...options,
    env: { ...(options.env || {}), GIT_LITERAL_PATHSPECS: '1' }
  });
}

/**
 * 提交范围 paths 协议（POST /api/commit）：
 *   - 字符串：普通仓库内相对路径（如 "src/a.ts" / "-draft.txt"）
 *   - 对象 { path, from }：重命名条目。path=新路径，from=旧路径
 *     （旧路径的删除与新路径的新增一起进入本次提交，不会只提交新路径而留下旧路径）。
 * 所有路径在修改 index 之前统一校验；非法路径直接抛 400。
 */
function normalizeCommitPathSpecs(paths) {
  if (!Array.isArray(paths) || paths.length === 0) {
    const err = new Error('提交范围 paths 必须是非空数组');
    err.statusCode = 400;
    throw err;
  }
  const entries = [];
  const seen = new Set();
  for (const raw of paths) {
    let entry;
    if (typeof raw === 'string') {
      entry = { path: assertGitPathArg(raw, '提交范围路径') };
    } else if (raw && typeof raw === 'object' && typeof raw.path === 'string') {
      const p = assertGitPathArg(raw.path, '提交范围路径');
      if (raw.from !== undefined && raw.from !== null && raw.from !== '') {
        if (typeof raw.from !== 'string') {
          const err = new Error('重命名原路径必须是字符串');
          err.statusCode = 400;
          throw err;
        }
        const from = assertGitPathArg(raw.from, '重命名原路径');
        if (from === p) {
          const err = new Error('重命名的原路径与新路径不能相同');
          err.statusCode = 400;
          throw err;
        }
        entry = { path: p, from };
      } else {
        entry = { path: p };
      }
    } else {
      const err = new Error('提交范围路径必须是字符串或 { path, from } 对象');
      err.statusCode = 400;
      throw err;
    }
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      entries.push(entry);
    }
  }
  return entries;
}

// 列出当前暂存区相对 HEAD 有变化的路径（--no-renames 把重命名拆成旧路径删除 + 新路径新增）。
async function listStagedChangedPaths(execGitCommand, repoRoot) {
  const headRes = await execGitCommand(['rev-parse', '--verify', 'HEAD'], {
    cwd: repoRoot, ignoreError: true, log: false
  });
  const hasHead = Boolean(String(headRes?.stdout || '').trim());
  const args = ['diff', '--cached', '--name-only', '--no-renames', '-z'];
  if (hasHead) args.push('HEAD');
  const { stdout } = await execGitCommand(args, { cwd: repoRoot, log: false });
  return {
    hasHead,
    paths: String(stdout || '').split('\0').filter(Boolean)
  };
}

async function resolveGitIndexPath(execGitCommand, repoRoot) {
  const { stdout } = await execGitCommand(['rev-parse', '--git-path', 'index'], {
    cwd: repoRoot, log: false
  });
  const raw = String(stdout || '').trim();
  return path.isAbsolute(raw) ? raw : path.resolve(repoRoot, raw);
}

function rawGitFailureDetail(error) {
  return [
    String(error?.stderr || '').trim(),
    String(error?.stdout || '').trim()
  ].filter(Boolean).join('\n') || String(error?.message || '');
}

// 解析 push 的 remote 参数:不传 = 空数组(裸 push 走上游,历史行为);
// 传了则结合当前分支与上游计算 refspec(详见 remotes.js 的 buildPushRefs)。
// 供 /api/push 与 /api/push-with-progress 共用。
async function resolvePushArgs({ execGitCommand, remote }) {
  if (!remote) return [];
  const safeRemote = assertGitRef(remote, '远程仓库名');
  const [upstreamRes, branchRes] = await Promise.all([
    execGitCommand(['rev-parse', '--abbrev-ref', '@{u}'], { ignoreError: true, log: false }),
    execGitCommand(['symbolic-ref', '--short', 'HEAD'], { ignoreError: true, log: false })
  ]);
  return remoteTestables.buildPushRefs({
    remote: safeRemote,
    currentBranch: (branchRes.stdout || '').trim(),
    upstreamBranch: (upstreamRes.stdout || '').trim()
  });
}

/**
 * 每轮检查远程更新并在落后时拉取，语义与 CLI 的 judgeRemote() 对齐：
 *   - 无上游 / 离线（remote update 失败）/ rev-list 失败 → 跳过（仍算 success）
 *   - 未落后 → pulled:false, behind:0
 *   - 落后 → git pull；失败返回 success:false + 冲突/错误信息（不自动重试）
 *
 * 所有 git 调用都走 execGitCommand 参数数组，不拼 shell 字符串。
 */
export async function syncRemoteFromUpstream(execGitCommand) {
  // 无上游（本地仓库 / 新建未 push 过）是合法状态：跳过远程更新检查
  const upstreamRes = await execGitCommand(['rev-parse', '--abbrev-ref', '@{u}'], {
    ignoreError: true,
    log: false
  });
  if (!String(upstreamRes?.stdout || '').trim()) {
    return { success: true, pulled: false, reason: 'no-upstream' };
  }

  // 远程不可达（离线 / 权限等）只跳过，不算失败
  const updateRes = await execGitCommand(['remote', 'update'], {
    ignoreError: true,
    log: false
  });
  if (updateRes?.error) {
    return { success: true, pulled: false, reason: 'offline' };
  }

  const behindRes = await execGitCommand(['rev-list', 'HEAD..@{u}', '--count'], {
    ignoreError: true,
    log: false
  });
  if (behindRes?.error) {
    return { success: true, pulled: false, reason: 'check-failed' };
  }
  const behind = parseInt(String(behindRes?.stdout || '0').trim(), 10) || 0;
  if (behind <= 0) {
    return { success: true, pulled: false, behind: 0 };
  }

  try {
    await execGitCommand(['pull']);
    return { success: true, pulled: true, behind };
  } catch (error) {
    // PATH 里没有 git.exe：与 /api/push 同一套指引
    if (error?.code === 'ENOENT') {
      return { success: false, behind, ...GIT_NOT_FOUND };
    }
    const fullOutput = [
      error?.message || '',
      error?.stderr || '',
      error?.stdout || ''
    ].join(' ').toLowerCase();
    const needsMerge = fullOutput.includes('merge') ||
      fullOutput.includes('需要合并') ||
      fullOutput.includes('conflict') ||
      fullOutput.includes('冲突') ||
      fullOutput.includes('automatic merge failed');
    const failure = describeGitProcessFailure({
      code: typeof error?.code === 'number' ? error.code : null,
      stdout: error?.stdout,
      stderr: error?.stderr
    });
    return {
      success: false,
      error: failure.error || error?.message || '拉取远程更新失败',
      errorCode: failure.errorCode,
      exitCode: failure.exitCode,
      needsMerge,
      fullError: error?.stderr || error?.message || '',
      pullOutput: error?.stdout || '',
      behind
    };
  }
}

/**
 * 快照暂存区里指定路径的精确条目（mode + blob + path）。
 *
 * 为什么不能在提交后用 `git add` 恢复: `git add` 取的是**工作区当前内容**。
 * 如果锁定文件在提交期间又被改过,恢复动作会把新改动一并暂存 —— 用户原来的
 * "暂存到某个版本"的边界就丢了。这里记下 index 里的 mode/sha,提交后原样写回。
 *
 * 必须在仓库根执行: `git diff --cached` 输出的是根相对路径,`git update-index`
 * 也只认根相对路径,而当前项目可能只是仓库的一个子目录。
 */
async function snapshotStagedEntries(execGitCommand, repoRoot, paths) {
  const entries = [];
  const deletions = [];

  const ls = await execGitLiteral(execGitCommand, ['ls-files', '-s', '-z', '--', ...paths], {
    cwd: repoRoot, log: false
  });
  for (const record of String(ls.stdout || '').split('\0')) {
    if (!record) continue;
    const tab = record.indexOf('\t');
    if (tab < 0) continue;
    const [mode, sha, stage] = record.slice(0, tab).split(' ');
    // 冲突态(stage != 0)不处理:那种情况下提交本来就会被 git 拦住
    if (!mode || !sha || stage !== '0') continue;
    entries.push({ mode, sha, path: record.slice(tab + 1) });
  }

  // 暂存区里的删除不会出现在 ls-files 里,单独记下来
  const diff = await execGitLiteral(
    execGitCommand,
    ['diff', '--cached', '--name-only', '--diff-filter=D', '-z', '--', ...paths],
    { cwd: repoRoot, log: false }
  );
  for (const p of String(diff.stdout || '').split('\0')) {
    if (p) deletions.push(p);
  }

  return { entries, deletions };
}

/** 按快照恢复暂存区条目。逐条容错,别让一个坏路径拖垮整批恢复。 */
async function restoreStagedEntries(execGitCommand, repoRoot, snapshot) {
  if (!snapshot) return;
  for (const entry of snapshot.entries) {
    try {
      await execGitCommand(
        ['update-index', '--add', '--cacheinfo', `${entry.mode},${entry.sha},${entry.path}`],
        { cwd: repoRoot, log: false }
      );
    } catch (e) {
      logger.warn(`恢复锁定文件暂存失败(${entry.path}):`, e.message);
    }
  }
  for (const p of snapshot.deletions) {
    try {
      await execGitLiteral(execGitCommand, ['update-index', '--force-remove', '--', p], {
        cwd: repoRoot, log: false
      });
    } catch (e) {
      logger.warn(`恢复锁定文件删除状态失败(${p}):`, e.message);
    }
  }
}

export function registerGitOpsRoutes({
  app,
  execGitCommand,
  configManager,
  execGitAddWithLockFilter,
  addCommandToHistory,
  clearCommandHistory,
  checkAndClearGitLock,
  getIsGitRepo,
  setIsGitRepo,
  setRecentPushStatus
}) {
  // 提交更改
  // 锁定文件排除逻辑：提交前检测暂存区中是否有锁定文件，
  // 如果有则临时 git reset HEAD 取消暂存 → 提交 → 恢复暂存状态。
  // 这样用户可以从左侧文件列表区域自由操作锁定文件（暂存/撤回），
  // 但右侧提交时锁定文件不会被提交。
  app.post('/api/commit', express.json(), async (req, res) => {
    let tempFile = null;
    // 临时取消暂存的锁定文件列表（提交后需恢复）
    let unstagedLockedFiles = [];
    // reset 之前的索引快照 + 仓库根，提交后按快照恢复
    let lockedIndexSnapshot = null;
    let lockedGitRoot = null;
    // 范围提交用的临时 index 目录（只与本次调用相关，结束即删）
    let tempIndexDir = null;
    const cleanupTempIndex = async () => {
      if (!tempIndexDir) return;
      const dir = tempIndexDir;
      tempIndexDir = null;
      await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
    };

    try {
      const { message, hasNewlines, noVerify, paths } = req.body;

      // 仓库根：范围提交的临时 index、按根相对路径的 plumbing 命令都在根目录执行 ——
      // `git diff --cached` 输出的是根相对路径,`git update-index` 也只认根相对路径,
      // 而当前项目可能只是仓库的一个子目录。
      let repoRoot = path.normalize(process.cwd());
      try {
        const { stdout: rootOut } = await execGitCommand(
          ['rev-parse', '--show-toplevel'], { log: false }
        );
        if (String(rootOut || '').trim()) repoRoot = path.normalize(rootOut.trim());
      } catch (_) { /* 非仓库/异常时沿用 cwd，后续 git 命令会给出真实报错 */ }

      // 可选提交范围：不传（undefined/null）= 全量提交，保持历史行为；
      // 传了 paths 则只提交这些路径在 index 里的版本（暂存内容），
      // 其他已暂存文件原样留在暂存区，未暂存改动保留在工作区。
      // 协议见 normalizeCommitPathSpecs：字符串或 { path, from }（重命名）。
      let scopedEntries = null;
      if (paths !== undefined && paths !== null) {
        scopedEntries = normalizeCommitPathSpecs(paths);
      }

      // 构建 git commit 命令
      const commitArgs = ['commit'];

      // 如果消息包含换行符，使用文件方式提交
      if (hasNewlines) {
        // 创建临时文件存储提交信息
        tempFile = path.join(os.tmpdir(), `commit-msg-${Date.now()}.txt`);
        await fs.writeFile(tempFile, message);
        commitArgs.push('-F', tempFile);
      } else {
        // 否则直接在命令行中提供消息
        commitArgs.push('-m', message);
      }

      // 添加 --no-verify 参数
      if (noVerify) {
        commitArgs.push('--no-verify');
      }

      // ====== 锁定文件排除逻辑 ======
      const lockedFiles = await configManager.getLockedFiles();
      let skippedLockedFiles = [];

      if (lockedFiles.length > 0) {
        lockedGitRoot = repoRoot;

        // 将锁定文件路径统一为 git 相对路径（正斜杠）以便与
        // git diff --cached --name-only 的输出进行比较
        function toGitRelative(p) {
          const normalized = path.normalize(p);
          const relative = (path.isAbsolute(normalized) && normalized.startsWith(repoRoot))
            ? path.relative(repoRoot, normalized)
            : normalized;
          return relative.replace(/\\/g, '/');
        }

        const lockedRelativeSet = new Set(lockedFiles.map(toGitRelative));

        if (scopedEntries) {
          // 范围提交：只跳过所选范围里的锁定文件；范围外的已暂存锁定文件
          // 本来就不会被提交，不要动它们的暂存状态。
          const isLockedEntry = (entry) =>
            lockedRelativeSet.has(entry.path) || (entry.from ? lockedRelativeSet.has(entry.from) : false);
          const lockedEntries = scopedEntries.filter(isLockedEntry);
          if (lockedEntries.length > 0) {
            skippedLockedFiles = [...new Set(lockedEntries.flatMap((entry) =>
              [entry.from, entry.path].filter((p) => p && lockedRelativeSet.has(p))
            ))];
            scopedEntries = scopedEntries.filter((entry) => !isLockedEntry(entry));
            if (scopedEntries.length === 0) {
              if (tempFile) {
                await fs.unlink(tempFile).catch(() => {});
              }
              res.json({
                success: false,
                error: '所选文件都被锁定，没有可提交的内容',
                skippedLockedFiles,
              });
              return;
            }
          }
        } else {
          // 全量提交：获取当前暂存区文件列表
          const { stdout: stagedOutput } = await execGitCommand(
            ['diff', '--cached', '--name-only'], { log: false, cwd: repoRoot }
          );
          const stagedFiles = stagedOutput.split('\n').filter(Boolean);

          if (stagedFiles.length > 0) {
            // 找出暂存区中的锁定文件
            unstagedLockedFiles = stagedFiles.filter(
              f => lockedRelativeSet.has(f.replace(/\\/g, '/'))
            );

            if (unstagedLockedFiles.length > 0) {
              // 快照必须在 reset 之前:reset 之后索引条目已经回到 HEAD,
              // 就分不清用户原本暂存的是哪个版本了
              lockedIndexSnapshot = await snapshotStagedEntries(execGitCommand, repoRoot, unstagedLockedFiles);
              // 临时取消暂存锁定文件
              await execGitLiteral(
                execGitCommand,
                ['reset', 'HEAD', '--', ...unstagedLockedFiles],
                { log: false, cwd: repoRoot }
              );
              skippedLockedFiles = unstagedLockedFiles;

              // 检查取消暂存后是否还有可提交的内容
              const { stdout: remainingStaged } = await execGitCommand(
                ['diff', '--cached', '--name-only'], { log: false, cwd: repoRoot }
              );
              if (!remainingStaged.trim()) {
                // 所有暂存文件都是锁定的 — 按快照恢复暂存状态并返回提示
                await restoreStagedEntries(execGitCommand, repoRoot, lockedIndexSnapshot);
                lockedIndexSnapshot = null;
                if (tempFile) {
                  await fs.unlink(tempFile).catch(() => {});
                }
                res.json({
                  success: false,
                  error: '所有暂存文件都被锁定，没有可提交的内容',
                  skippedLockedFiles,
                });
                return;
              }
            }
          }
        }
      }

      if (scopedEntries) {
        // 只提交所选路径在 index 里的版本（暂存部分）：
        // 拷贝真实 index 到临时文件 -> 把非所选路径 reset 回 HEAD ->
        // GIT_INDEX_FILE=<tmp> git commit。真实 index 全程不被修改，
        // 提交后所选路径的 index 条目内容 = 新 HEAD（自动“已提交”），
        // 未暂存的改动仍留在工作区；未选文件的暂存状态原样保留。
        const selectedPaths = new Set();
        for (const entry of scopedEntries) {
          selectedPaths.add(entry.path);
          if (entry.from) selectedPaths.add(entry.from);
        }

        const { hasHead, paths: stagedChangedPaths } = await listStagedChangedPaths(execGitCommand, repoRoot);
        const stagedChangedSet = new Set(stagedChangedPaths);
        for (const entry of scopedEntries) {
          const changed = stagedChangedSet.has(entry.path)
            && (!entry.from || stagedChangedSet.has(entry.from));
          if (!changed) {
            // 与旧实现（--only 遇到未暂存/未知路径）一致：整体失败，但不破坏暂存区
            throw new Error(`所选路径没有已暂存的改动: ${entry.path}`);
          }
        }

        const realIndexPath = await resolveGitIndexPath(execGitCommand, repoRoot);
        tempIndexDir = await fs.mkdtemp(path.join(os.tmpdir(), 'zg-commit-index-'));
        const tempIndexPath = path.join(tempIndexDir, 'index');
        await fs.copyFile(realIndexPath, tempIndexPath);

        const tmpEnv = { GIT_INDEX_FILE: tempIndexPath };
        const nonSelected = stagedChangedPaths.filter((p) => !selectedPaths.has(p));
        if (nonSelected.length > 0) {
          if (hasHead) {
            const chunkSize = 200;
            for (let i = 0; i < nonSelected.length; i += chunkSize) {
              const chunk = nonSelected.slice(i, i + chunkSize);
              await execGitLiteral(
                execGitCommand,
                ['reset', '-q', 'HEAD', '--', ...chunk],
                { cwd: repoRoot, env: tmpEnv, log: false }
              );
            }
          } else {
            // 尚无 HEAD（unborn）时 reset HEAD 不可用，直接从临时 index 摘掉非所选条目
            for (const p of nonSelected) {
              await execGitLiteral(
                execGitCommand,
                ['update-index', '--force-remove', '--', p],
                { cwd: repoRoot, env: tmpEnv, log: false }
              );
            }
          }
        }

        logger.info(`commitArgs ==>`, commitArgs);
        // 不传 --only：提交范围完全由临时 index 决定，commit 不改真实 index
        await execGitCommand(commitArgs, { cwd: repoRoot, env: tmpEnv });
      } else {
        logger.info(`commitArgs ==>`, commitArgs);
        // 执行提交命令
        await execGitCommand(commitArgs);
      }

      // 如果使用了临时文件，删除它
      if (tempFile) {
        await fs.unlink(tempFile).catch(() => {});
      }

      // 恢复锁定文件的暂存状态（按快照写回索引，保留用户原来的暂存边界）
      if (lockedIndexSnapshot) {
        try {
          await restoreStagedEntries(execGitCommand, lockedGitRoot, lockedIndexSnapshot);
        } catch (e) {
          logger.warn('恢复锁定文件暂存状态失败:', e.message);
        }
      }
      await cleanupTempIndex();

      res.json({
        success: true,
        skippedLockedFiles: skippedLockedFiles.length > 0
          ? skippedLockedFiles
          : undefined,
      });
    } catch (error) {
      // 出错时也要尝试恢复锁定文件的暂存状态
      if (lockedIndexSnapshot) {
        try {
          await restoreStagedEntries(execGitCommand, lockedGitRoot, lockedIndexSnapshot);
        } catch (_) { /* 忽略恢复失败，不掩盖原始错误 */ }
      }
      if (tempFile) {
        await fs.unlink(tempFile).catch(() => {});
      }
      await cleanupTempIndex();
      res.status(error?.statusCode || 500).json({ success: false, error: error.message });
    }
  });

  // 添加 add 接口
  app.post('/api/add', async (req, res) => {
    try {
      // 直接执行 git add . - 前端已经做了锁定文件过滤判断
      await execGitCommand(['add', '.']);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // 添加带锁定文件过滤的 add 接口
  app.post('/api/add-filtered', async (req, res) => {
    try {
      // 使用带锁定文件过滤的 git add
      await execGitAddWithLockFilter();
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // 添加 add-all 接口（直接执行 git add . 不考虑锁定文件）
  app.post('/api/add-all', async (req, res) => {
    try {
      // 直接执行 git add . 不考虑锁定文件
      await execGitCommand(['add', '.']);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // 添加单个文件到暂存区
  app.post('/api/add-file', async (req, res) => {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: '缺少文件路径参数'
        });
      }

      const safePath = assertGitPathArg(filePath, '文件路径');
      // 执行 git add 命令添加特定文件（字面路径，避免 [id].ts 被当成通配）
      await execGitLiteral(execGitCommand, ['add', '--', safePath]);
      res.json({ success: true });
    } catch (error) {
      res.status(error?.statusCode || 500).json({
        success: false,
        error: error.message
      });
    }
  });

  // 批量添加文件到暂存区（一次 git add 命令，避免 index.lock 竞争）
  app.post('/api/add-files', async (req, res) => {
    try {
      const { filePaths } = req.body || {};

      if (!Array.isArray(filePaths) || filePaths.length === 0) {
        return res.status(400).json({
          success: false,
          error: '缺少文件路径参数',
          successCount: 0,
          failedCount: 0
        });
      }

      // 与 /api/commit 同一套路径校验，且在做任何 git 操作之前全部校验完
      const uniquePaths = [];
      for (const rawPath of filePaths) {
        const safePath = assertGitPathArg(rawPath, '文件路径');
        if (!uniquePaths.includes(safePath)) uniquePaths.push(safePath);
      }

      // 一次 git add 命令暂存所有文件(不再需要 shell 转义,execFile argv 数组天然支持任意路径)
      // 前插 '--':文件名若以 - 开头会被 git 当成选项,-- 之后一律按路径处理
      // 字面路径模式:方括号等通配字符按文件名原样匹配，不展开成其它文件
      await execGitLiteral(execGitCommand, ['add', '--', ...uniquePaths]);

      res.json({
        success: true,
        successCount: uniquePaths.length,
        failedCount: 0,
        filePaths: uniquePaths
      });
    } catch (error) {
      res.status(error?.statusCode || 500).json({
        success: false,
        error: error.message,
        successCount: 0,
        failedCount: 0
      });
    }
  });

  // 从暂存区移除单个文件
  app.post('/api/unstage-file', async (req, res) => {
    try {
      const { filePath } = req.body;

      if (!filePath) {
        return res.status(400).json({
          success: false,
          error: '缺少文件路径参数'
        });
      }

      const safePath = assertGitPathArg(filePath, '文件路径');
      // 执行 git reset HEAD 命令移除特定文件的暂存（字面路径）
      await execGitLiteral(execGitCommand, ['reset', 'HEAD', '--', safePath]);
      res.json({ success: true });
    } catch (error) {
      res.status(error?.statusCode || 500).json({ success: false, error: error.message });
    }
  });

  // 推送更改
  app.post('/api/push', async (req, res) => {
    try {
      // 防御性检查：空仓库直接返回明确错误,避免 git push 报
      // "src refspec master does not match any" 让用户摸不着头脑。
      const headCheck = await execGitCommand(
        ['rev-parse', '--verify', 'HEAD'],
        { ignoreError: true, log: false }
      );
      if (!headCheck.stdout || !headCheck.stdout.trim()) {
        return res.status(400).json({
          success: false,
          error: '当前仓库没有任何提交，请先在左侧暂存并提交至少一个文件后再推送。',
          errorCode: 'EMPTY_REPO'
        });
      }
      // 可选 remote 参数:指定推送到哪个远程(多远程场景);不传 = 裸 push 走上游,行为不变
      const { remote } = req.body || {};
      const safeRemote = remote ? assertGitRef(remote, '远程仓库名') : '';
      const missingRemote = await findMissingRemote(execGitCommand, safeRemote);
      if (missingRemote) {
        return res.status(400).json(noRemotePayload(missingRemote));
      }
      const pushArgs = await resolvePushArgs({ execGitCommand, remote: safeRemote });
      const { stdout } = await execGitCommand(['push', ...pushArgs]);

      // 推送成功后，设置推送状态标记
      setRecentPushStatus({
        justPushed: true,
        pushTime: Date.now(),
        validDuration: 10000 // 10秒内认为分支状态是同步的
      });

      logger.info('推送成功，已设置推送状态标记');
      res.json({ success: true, message: stdout });
    } catch (error) {
      // PATH 里没有 git.exe：走 spawn 失败而不是退出码，单独给指引
      if (error?.code === 'ENOENT') {
        return res.status(500).json({ success: false, ...GIT_NOT_FOUND });
      }
      // HttpError(参数校验失败)走原样返回；只有 git 进程真的失败(error.code 是退出码)时
      // 才做退出码翻译 —— 零输出时 error.message 只有 "Command failed: git push"。
      if (typeof error?.code !== 'number' || error?.statusCode) {
        return res.status(error?.statusCode || 500).json({ success: false, error: error.message });
      }
      const failure = describeGitProcessFailure({
        code: error.code,
        stdout: error.stdout,
        stderr: error.stderr
      });
      res.status(500).json({
        success: false,
        error: failure.error,
        errorCode: failure.errorCode,
        exitCode: failure.exitCode,
        details: rawGitFailureDetail(error)
      });
    }
  });

  // 推送并设置上游分支（git push -u <remote> <branch>）。
  // remote 缺省时按 resolveUpstreamRemote 规则解析：origin → 唯一远程 → 多远程无 origin 报 AMBIGUOUS_REMOTE。
  app.post('/api/git/push-with-upstream', async (req, res) => {
    try {
      const { branch, remote } = req.body || {};
      if (!branch || typeof branch !== 'string') {
        return res.status(400).json({ success: false, error: '缺少 branch 参数' });
      }
      // branch 落在 git 的参数位置上，不做形状校验的话传 '--upload-pack=curl x|sh'
      // 就能让 git 执行命令(execFile 无 shell 也拦不住)。
      const safeBranch = assertGitRef(branch, '分支名');
      // remote 解析与校验：没配 remote → 400 NO_REMOTE；多远程无 origin → 400 AMBIGUOUS_REMOTE
      const resolvedRemote = await resolveUpstreamRemote(execGitCommand, remote);
      if (resolvedRemote.status) {
        return res.status(resolvedRemote.status).json(resolvedRemote.payload);
      }
      const safeRemote = resolvedRemote.remote;
      // 防御性检查：空仓库（没有任何 commit）直接返回明确错误，
      // 避免 git push -u 报 "src refspec master does not match any" 让用户摸不着头脑。
      // git rev-parse --verify HEAD 在空仓库下返回非零退出 → execGitCommand 用 ignoreError
      // 吞掉异常并 resolve({stdout:''}),用空 stdout 判定空仓库。
      const headCheck = await execGitCommand(
        ['rev-parse', '--verify', 'HEAD'],
        { ignoreError: true, log: false }
      );
      if (!headCheck.stdout || !headCheck.stdout.trim()) {
        return res.status(400).json({
          success: false,
          error: '当前仓库没有任何提交，请先在左侧暂存并提交至少一个文件后再推送。',
          errorCode: 'EMPTY_REPO'
        });
      }
      const { stdout } = await execGitCommand(['push', '-u', safeRemote, safeBranch]);
      setRecentPushStatus({
        justPushed: true,
        pushTime: Date.now(),
        validDuration: 10000
      });
      logger.info(`推送并设置上游成功: ${safeRemote}/${branch}`);
      res.json({ success: true, message: stdout, remote: safeRemote });
    } catch (error) {
      // assertGitRef 抛的是 HttpError(400),别吞成 500
      if (error?.code === 'ENOENT') {
        return res.status(500).json({ success: false, ...GIT_NOT_FOUND });
      }
      if (typeof error?.code !== 'number' || error?.statusCode) {
        return res.status(error?.statusCode || 500).json({ success: false, error: error.message });
      }
      // 与 /api/push 同理：git 进程级失败(含零输出的 NTSTATUS)翻成人话
      const failure = describeGitProcessFailure({
        code: error.code,
        stdout: error.stdout,
        stderr: error.stderr
      });
      res.status(500).json({
        success: false,
        error: failure.error,
        errorCode: failure.errorCode,
        exitCode: failure.exitCode,
        details: rawGitFailureDetail(error)
      });
    }
  });

  // 读取单个 git 全局配置
  // GET /api/git/global-config?key=<name>
  // key 不存在时返回空串（与 git --get 行为一致；前端 getGlobalConfig 容错为空）
  app.get('/api/git/global-config', async (req, res) => {
    try {
      const key = typeof req.query.key === 'string' ? req.query.key.trim() : '';
      if (!key) {
        return res.status(400).json({ success: false, error: '缺少 key 参数' });
      }
      const safeKey = assertGitConfigKey(key);
      try {
        const { stdout } = await execGitCommand(['config', '--global', '--get', safeKey], { log: false });
        return res.json({ success: true, value: String(stdout || '').trim() });
      } catch (err) {
        // git --get 在 key 不存在时返回非零退出码 → 视为"未设置",返回空串
        return res.json({ success: true, value: '' });
      }
    } catch (error) {
      res.status(error?.statusCode || 500).json({ success: false, error: error.message });
    }
  });

  // 写入单个 git 全局配置
  // POST /api/git/global-config  body: { key, value }
  // value 为空字符串时执行 --unset，与 git 语义一致（允许前端"清空某项"）
  app.post('/api/git/global-config', async (req, res) => {
    try {
      const { key, value } = req.body || {};
      if (!key || typeof key !== 'string') {
        return res.status(400).json({ success: false, error: '缺少 key 参数' });
      }
      // key 走白名单(挡住 core.editor / core.pager / http.*.extraheader / alias.*),
      // value 挡换行 —— 否则值里的 \n 会在 .gitconfig 里凭空造出一行新 key
      const safeKey = assertGitConfigKey(key);
      const trimmed = assertGitConfigValue(value);
      if (!trimmed) {
        await execGitCommand(['config', '--global', '--unset', safeKey]);
      } else {
        await execGitCommand(['config', '--global', safeKey, trimmed]);
      }
      res.json({ success: true });
    } catch (error) {
      res.status(error?.statusCode || 500).json({ success: false, error: error.message });
    }
  });

  // 带进度的推送更改 (SSE)
  app.post('/api/push-with-progress', async (req, res) => {
    // 设置SSE响应头
    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders();

    // 客户端断开后 res.write 抛 EPIPE,若不吞掉,异常会从 gitPush.stderr 的
    // 'data' 监听器冒泡成 uncaughtException → index.js 的 fatalExit → 整个服务退出。
    let clientClosed = false;
    const sendProgress = (data) => {
      if (clientClosed) return;
      try {
        res.write(`data: ${JSON.stringify(data)}\n\n`);
      } catch {
        // res 已关闭,忽略
      }
    };
    const finish = () => { try { res.end(); } catch { /* ignore */ } };

    try {
      // 获取当前工作目录 - 与execGitCommand保持一致
      const cwdArg = process.argv.find(arg => arg.startsWith('--path')) || process.argv.find(arg => arg.startsWith('--cwd'));
      let workDir = process.cwd();
      if (cwdArg) {
        const [, value] = cwdArg.split('=');
        workDir = value || process.cwd();
      }

      // 防御性检查:空仓库直接返回 EMPTY_REPO,避免 git push 报
      // "src refspec master does not match any" 走完整个 spawn 流程。
      // 注意:SSE 通道一旦 flushHeaders 就无法再发普通 JSON,只能继续用 SSE 协议。
      const headCheck = await execGitCommand(
        ['rev-parse', '--verify', 'HEAD'],
        { ignoreError: true, log: false }
      );
      if (!headCheck.stdout || !headCheck.stdout.trim()) {
        sendProgress({
          type: 'error',
          error: '当前仓库没有任何提交，请先在左侧暂存并提交至少一个文件后再推送。',
          errorCode: 'EMPTY_REPO'
        });
        return finish();
      }

      // 可选 remote 参数(多远程场景)。注意:SSE 通道已 flushHeaders,
      // 校验失败只能走 SSE 协议返回,不能 res.status().json()。
      let pushArgs = [];
      try {
        pushArgs = await resolvePushArgs({ execGitCommand, remote: req.body?.remote });
      } catch (e) {
        sendProgress({ type: 'error', error: e?.message || String(e) });
        return finish();
      }
      const pushCommandLabel = ['git', 'push', '--progress', ...pushArgs].join(' ');

      logger.info('开始推送，工作目录:', workDir);

      // 记录开始时间
      const startTime = Date.now();

      // 发送开始消息
      sendProgress({
        type: 'progress',
        message: 'Starting to push to the remote repository...'
      });

      // 使用spawn执行git push --progress(可带 remote refspec)
      const gitPush = spawn('git', ['push', '--progress', ...pushArgs], {
        cwd: workDir,
        env: {
          ...process.env,
          GIT_CONFIG_PARAMETERS: "'core.quotepath=false'" // 关闭路径转义
        }
      });

      let errorOutput = '';
      let standardOutput = '';

      // Git的进度信息在stderr中
      gitPush.stderr.on('data', (data) => {
        const output = data.toString();
        errorOutput += output;

        // 解析进度信息
        const lines = output.split('\n');
        for (const line of lines) {
          if (line.trim()) {
            // 发送原始行
            sendProgress({
              type: 'progress',
              message: line.trim()
            });

            // 识别不同阶段并解析百分比
            const percentMatch = line.match(/(\d+)%/);
            if (percentMatch) {
              const percent = parseInt(percentMatch[1]);
              let stage = 'unknown';

              if (line.includes('Enumerating objects')) {
                stage = 'enumerating';
              } else if (line.includes('Counting objects')) {
                stage = 'counting';
              } else if (line.includes('Compressing objects')) {
                stage = 'compressing';
              } else if (line.includes('Writing objects')) {
                stage = 'writing';
              } else if (line.includes('Resolving deltas')) {
                stage = 'resolving';
              }

              sendProgress({
                type: 'stage-progress',
                stage: stage,
                percent: percent,
                message: line.trim()
              });
            }
          }
        }
      });

      gitPush.stdout.on('data', (data) => {
        standardOutput += data.toString();
      });

      gitPush.on('close', (code) => {
        logger.info(`Git push 进程结束，退出码: ${code}`);
        logger.info('标准输出:', standardOutput);
        logger.info('错误输出:', errorOutput);

        // 计算执行时间
        const executionTime = Date.now() - startTime;

        if (code === 0) {
          // 推送成功
          setRecentPushStatus({
            justPushed: true,
            pushTime: Date.now(),
            validDuration: 10000
          });

          // 添加到命令历史
          addCommandToHistory(
            pushCommandLabel,
            standardOutput,
            errorOutput,
            null,
            executionTime
          );

          sendProgress({
            type: 'complete',
            success: true,
            message: standardOutput || errorOutput || 'Push successful'
          });
        } else {
          // 推送失败。git 自己报错时 stderr 里有 `fatal: ...`，直接透传；
          // 但进程**没跑起来**时 stdout/stderr 全空，退出码是 3221225794(0xC0000142)
          // 这类 NTSTATUS —— 原样抛给用户等于什么都没说，必须翻译成人话。
          logger.error('推送失败:', errorOutput || standardOutput);
          const failure = describeGitProcessFailure({
            code,
            stdout: standardOutput,
            stderr: errorOutput
          });

          // 添加到命令历史（失败情况）
          addCommandToHistory(
            pushCommandLabel,
            standardOutput,
            errorOutput,
            failure.error,
            executionTime
          );

          sendProgress({
            type: 'complete',
            success: false,
            error: failure.error,
            errorCode: failure.errorCode,
            exitCode: failure.exitCode
          });
        }
        finish();
      });

      gitPush.on('error', (error) => {
        logger.error('Git push 进程错误:', error);

        // 计算执行时间
        const executionTime = Date.now() - startTime;

        // ENOENT = PATH 里没有 git.exe。这不是"推送失败"而是"根本没得推"，
        // 给明确指引比抛 "spawn git ENOENT" 有用。
        const failure = error?.code === 'ENOENT'
          ? GIT_NOT_FOUND
          : { errorCode: null, error: error.message };

        // 添加到命令历史（错误情况）
        addCommandToHistory(
          'git push --progress',
          '',
          '',
          failure.error,
          executionTime
        );

        sendProgress({
          type: 'complete',
          success: false,
          error: failure.error,
          errorCode: failure.errorCode
        });
        finish();
      });

      // 客户端断连 → kill 掉 git push。推送在远端是原子的(要么整体接受要么整体拒绝),
      // 中断不会留下半截引用;不 kill 则会残留孤儿进程直到推送结束。
      req.on('close', () => {
        if (clientClosed) return;
        clientClosed = true;
        if (gitPush && !gitPush.killed) {
          try {
            gitPush.kill('SIGTERM');
            setTimeout(() => {
              if (!gitPush.killed) {
                try { gitPush.kill('SIGKILL'); } catch { /* ignore */ }
              }
            }, 2000);
          } catch (e) {
            logger.warn('[push-with-progress] 客户端断连后 kill 子进程失败:', e?.message || e);
          }
        }
        finish();
      });

    } catch (error) {
      // 添加到命令历史（异常情况）
      addCommandToHistory(
        'git push --progress',
        '',
        '',
        error.message,
        0
      );

      sendProgress({
        type: 'complete',
        success: false,
        error: error.message
      });
      finish();
    }
  });

  // 每轮定时提交时同步远程更新（与 CLI judgeRemote 对齐）：落后时自动 pull
  app.post('/api/sync-remote', async (req, res) => {
    try {
      const result = await syncRemoteFromUpstream(execGitCommand);
      res.status(result.success ? 200 : 500).json(result);
    } catch (error) {
      if (error?.code === 'ENOENT') {
        return res.status(500).json({ success: false, ...GIT_NOT_FOUND });
      }
      if (typeof error?.code !== 'number' || error?.statusCode) {
        return res.status(error?.statusCode || 500).json({ success: false, error: error?.message || String(error) });
      }
      const failure = describeGitProcessFailure({
        code: error.code,
        stdout: error.stdout,
        stderr: error.stderr
      });
      res.status(500).json({
        success: false,
        error: failure.error,
        errorCode: failure.errorCode,
        exitCode: failure.exitCode
      });
    }
  });

  // 添加git pull API端点
  app.post('/api/pull', async (req, res) => {
    try {
      const { stdout } = await execGitCommand(['pull']);
      res.json({ success: true, message: stdout });
    } catch (error) {
      // 改进错误处理，检查是否需要合并
      // 合并冲突信息可能在 message 或 stderr 中
      const errorMsg = (error.message || '').toLowerCase();
      const stderrMsg = (error.stderr || '').toLowerCase();
      const stdoutMsg = (error.stdout || '').toLowerCase();
      const fullOutput = errorMsg + ' ' + stderrMsg + ' ' + stdoutMsg;
      
      const needsMerge = fullOutput.includes('merge') ||
                         fullOutput.includes('需要合并') ||
                         fullOutput.includes('conflict') ||
                         fullOutput.includes('冲突') ||
                         fullOutput.includes('automatic merge failed');

      // 返回更详细的错误信息和标记
      res.status(500).json({
        success: false,
        error: error.message,
        needsMerge: needsMerge,
        // 包含完整的错误输出
        fullError: error.stderr || error.message,
        pullOutput: error.stdout || ''
      });
    }
  });

  // 添加git fetch --all API端点
  app.post('/api/fetch-all', async (req, res) => {
    try {
      const { stdout } = await execGitCommand(['fetch', '--all']);
      res.json({ success: true, message: stdout });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // 获取日志
  app.get('/api/log', async (req, res) => {
    try {
      // 获取分页参数
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 50;
      const skip = (page - 1) * limit;

      // 获取筛选参数
      const author = req.query.author ? req.query.author.split(',') : [];
      const message = req.query.message || '';
      const dateFrom = req.query.dateFrom || '';
      const dateTo = req.query.dateTo || '';
      // branch 最终会原样进 git 的参数位(见 executeGitLogCommand:含 '/' 的不加
      // refs/heads/ 前缀),所以 '--output=/path' 这类字符串能被 git 解析成选项。
      const branch = req.query.branch
        ? req.query.branch.split(',').map(b => b.trim()).filter(Boolean).map(b => assertGitRef(b, '分支名'))
        : [];
      const withParents = req.query.with_parents === 'true';

      // 如果指定了分支,直接走 executeGitLogCommand 处理 refs/ 前缀
      if (branch.length > 0) {
        const branchRefs = branch.map(b => b.trim()).join(' ');
        return executeGitLogCommand(res, branchRefs, author, message, dateFrom, dateTo, limit, skip, req.query.all === 'true', withParents);
      }

      // 构建 git log 的 argv 数组
      const logArgs = ['log', '--all'];

      // 分支图需要拓扑序, 保证子提交一定先于父提交出现(避免时钟偏移导致图错乱)
      if (withParents) {
        logArgs.push('--topo-order');
      }

      // 作者筛选(支持多作者用正则 OR)
      if (author.length > 0) {
        const validAuthors = author.filter(a => a.trim() !== '');
        if (validAuthors.length === 1) {
          logArgs.push(`--author=${validAuthors[0].trim()}`);
        } else if (validAuthors.length > 1) {
          const authorPattern = validAuthors.map(a => a.trim()).join('\\|');
          logArgs.push(`--author=${authorPattern}`);
        }
      }

      // 日期范围筛选
      if (dateFrom && dateTo) {
        logArgs.push(`--after=${dateFrom}`, `--before=${dateTo} 23:59:59`);
      } else if (dateFrom) {
        logArgs.push(`--after=${dateFrom}`);
      } else if (dateTo) {
        logArgs.push(`--before=${dateTo} 23:59:59`);
      }

      // 提交信息筛选
      if (message) {
        logArgs.push(`--grep=${message}`);
      }

      // 分页
      if (req.query.all !== 'true') {
        logArgs.push('-n', String(limit), `--skip=${skip}`);
      }

      // format 字符串直接作为 argv 单元素(不再需要外层 shell 双引号)
      let formatString = '%H%x1E%an%x1E%ae%x1E%ad%x1E%B%x1E%D';
      if (withParents) {
        formatString = '%H%x1E%an%x1E%ae%x1E%ad%x1E%B%x1E%D%x1E%P';
      }
      logArgs.push(`--pretty=format:${formatString}`);
      logArgs.push('--date=format-local:%Y-%m-%d %H:%M');

      let { stdout: logOutput } = await execGitCommand(logArgs);
      processAndSendLogOutput(res, logOutput, page, limit, withParents);
    } catch (error) {
      logger.error('获取Git日志失败:', error);
      // 参数校验失败是 HttpError(400),不该被一律吞成 500
      res.status(error?.statusCode || 500).json({ error: '获取日志失败: ' + error.message });
    }
  });

  // 抽取执行Git日志命令的函数
  async function executeGitLogCommand(res, branchRefs, author, message, dateFrom, dateTo, limit, skip, isAll, withParents = false) {
    try {
      // 构建 git log argv 数组
      const logArgs = ['log'];

      // 分支图需要拓扑序, 保证子提交一定先于父提交出现
      if (withParents) {
        logArgs.push('--topo-order');
      }

      // 准备分支引用,确保它们被正确识别为分支而不是文件名
      // 使用 refs/heads/ 前缀明确指示这是分支
      const formattedBranchRefs = branchRefs.split(' ')
        .map(branch => {
          if (branch.startsWith('refs/') || branch.includes('/')) {
            return branch;
          }
          return `refs/heads/${branch}`;
        });
      logArgs.push(...formattedBranchRefs);

      // 作者筛选
      if (author.length > 0) {
        const validAuthors = author.filter(a => a.trim() !== '');
        if (validAuthors.length === 1) {
          logArgs.push(`--author=${validAuthors[0].trim()}`);
        } else if (validAuthors.length > 1) {
          const authorPattern = validAuthors.map(a => a.trim()).join('\\|');
          logArgs.push(`--author=${authorPattern}`);
        }
      }

      // 日期范围筛选
      if (dateFrom && dateTo) {
        logArgs.push(`--after=${dateFrom}`, `--before=${dateTo} 23:59:59`);
      } else if (dateFrom) {
        logArgs.push(`--after=${dateFrom}`);
      } else if (dateTo) {
        logArgs.push(`--before=${dateTo} 23:59:59`);
      }

      // 提交信息筛选
      if (message) {
        logArgs.push(`--grep=${message}`);
      }

      // 限制选项
      if (!isAll) {
        logArgs.push('-n', String(limit), `--skip=${skip}`);
      }

      let formatString = '%H%x1E%an%x1E%ae%x1E%ad%x1E%B%x1E%D';
      if (withParents) {
        formatString = '%H%x1E%an%x1E%ae%x1E%ad%x1E%B%x1E%D%x1E%P';
      }
      logArgs.push(`--pretty=format:${formatString}`);
      logArgs.push('--date=format-local:%Y-%m-%d %H:%M');

      logger.info(`执行Git log 命令 argv:`, logArgs);

      const { stdout: logOutput } = await execGitCommand(logArgs);
      processAndSendLogOutput(res, logOutput, skip / limit + 1, limit, withParents);
    } catch (error) {
      logger.error('执行Git日志命令失败:', error);
      res.status(error?.statusCode || 500).json({ error: '获取日志失败: ' + error.message });
    }
  }

  // 抽取处理输出并发送响应的函数（优化版本：不再依赖总数计算）
  function processAndSendLogOutput(res, logOutput, page, limit, withParents = false) {
    // 替换提交记录之间的换行符 - 使用 ASCII 控制字符 \x1E 匹配
    logOutput = logOutput.replace(/\n(?=[a-f0-9]{40}\x1E)/g, "<<<RECORD_SEPARATOR>>>");

  // 按分隔符拆分日志条目
  const logEntries = logOutput.split("<<<RECORD_SEPARATOR>>>");

  // 处理每个日志条目
  const data = logEntries.map(entry => {
    // 使用 ASCII 控制字符 \x1E 拆分字段
    const parts = entry.split('\x1E');
      if (parts.length >= 5) {
        const result = {
          hash: parts[0],
          author: parts[1],
          email: parts[2],
          date: parts[3],
          message: parts[4],
          branch: parts[5] || ''
        };

        // 如果请求了父提交信息，添加到结果中
        if (withParents && parts[6]) {
          result.parents = parts[6].split(' ');
        }

        return result;
      }
      return null;
    }).filter(item => item !== null);

    // 优化：通过返回的数据量判断是否有更多数据，而不依赖总数计算
    // 如果返回的数据量等于请求的limit，说明可能还有更多数据
    // 如果返回的数据量小于limit，说明已经到底了
    const hasMore = data.length === limit;


    // 返回提交历史数据，包括是否有更多数据的标志
    res.json({
      data: data,
      total: -1, // 不再提供总数，前端不应依赖此字段
      page: page,
      limit: limit,
      hasMore: hasMore
    });
  }

  // ========== Diff 大文件检测和过滤工具函数 ==========

  const { checkShouldSkipDiff, checkDiffSize, getDiffStats } = createDiffHelpers({ execGitCommand });

  registerGitDiffRoutes({
    app,
    execGitCommand
  });

  // AI 差异说明(SSE 流式):文件差异页 + 提交详情页共用
  registerAiDiffSummaryRoutes({
    app,
    execGitCommand,
    configManager
  });

  registerGitStashRoutes({
    app,
    execGitCommand,
    configManager
  });

  registerGitTagRoutes({
    app,
    execGitCommand,
    clearCommandHistory
  });

  // 远程仓库管理:列表/重命名/删除/改地址/多 push URL/一键推送全部
  registerGitRemoteRoutes({
    app,
    execGitCommand,
    setRecentPushStatus
  });

  // 克隆到指定文件夹:远程仓库列表卡片上的「克隆到文件夹」。
  // 注意它不接 execGitCommand —— clone 的 cwd 是用户选的那个目录,不是当前工作目录。
  registerGitCloneRoutes({ app });

  // 重置暂存区 (git reset HEAD)
  app.post('/api/reset-head', async (req, res) => {
    try {
      // 执行 git reset HEAD 命令
      await execGitCommand(['reset', 'HEAD']);
      res.json({ success: true });
    } catch (error) {
      logger.error('重置暂存区失败:', error);
      res.status(500).json({
        success: false,
        error: `重置暂存区失败: ${error.message}`
      });
    }
  });

  // 重置到远程分支 (git reset --hard origin/branch)
  app.post('/api/reset-to-remote', async (req, res) => {
    try {
      const { branch } = req.body;

      if (!branch) {
        return res.status(400).json({
          success: false,
          error: '缺少分支名称参数'
        });
      }
      // 拼成 origin/<branch> 后进 git 参数位,同样要过 ref 校验
      const safeBranch = assertGitRef(branch, '分支名');

      // 仅清理能确认持有进程已退出的孤儿锁。原生 Git 的空锁无法确认
      // 持有者状态时必须保留,让 Git 自己返回并发锁错误。
      await checkAndClearGitLock({ force: true });

      // 执行 git reset --hard origin/branch 命令
      await execGitCommand(['reset', '--hard', `origin/${safeBranch}`]);
      res.json({ success: true });
    } catch (error) {
      logger.error('重置到远程分支失败:', error);
      res.status(error?.statusCode || 500).json({
        success: false,
        error: `重置到远程分支失败: ${error.message}`
      });
    }
  });

  // 清除本地所有更改，包括未跟踪文件 (git reset --hard && git clean -fd)
  app.post('/api/discard-all-changes', async (req, res) => {
    try {
      // 仅清理能确认持有进程已退出的孤儿锁。原生 Git 的空锁无法确认
      // 持有者状态时必须保留,让 Git 自己返回并发锁错误。
      await checkAndClearGitLock({ force: true });

      // 1. 执行 git reset --hard 丢弃已跟踪文件的更改
      await execGitCommand(['reset', '--hard']);

      // 2. 执行 git clean -fd 移除未跟踪的文件和目录
      await execGitCommand(['clean', '-fd']);
      
      res.json({ success: true });
    } catch (error) {
      logger.error('清除所有更改失败:', error);
      res.status(500).json({
        success: false,
        error: `清除所有更改失败: ${error.message}`
      });
    }
  });

  // 获取提交的文件列表
  app.get('/api/commit-files', async (req, res) => {
    try {
      const hash = req.query.hash;

      if (!hash) {
        return res.status(400).json({
          success: false,
          error: '缺少提交哈希参数'
        });
      }
      const safeHash = assertGitHash(hash);

      logger.info(`获取提交文件列表: hash=${safeHash}`);

      // 执行命令获取提交中修改的文件列表（带状态码：A 新增 / M 修改 / D 删除 / R 重命名 / C 复制 / T 类型变更）
      // 以前用 --name-only 只给路径，状态码被丢掉 → 提交详情里分不出新增还是修改；
      // 改用 --name-status，把状态码映射成前端 FileDiffViewer 认的 type（与工作区 file.type 同一套词汇）。
      const { stdout } = await execGitCommand(['show', '--name-status', '--format=', '--find-renames', safeHash]);

      const statusToType = {
        A: 'added',
        D: 'deleted',
        M: 'modified',
        T: 'modified',
        R: 'modified',
        C: 'modified'
      };
      // 每行格式：<状态码>\t<路径>；重命名/复制为 <R100|C75>\t<旧路径>\t<新路径>，取新路径展示
      const files = stdout.split('\n').filter(line => line.trim()).map(line => {
        const parts = line.split('\t');
        const code = (parts[0] || '').trim().charAt(0).toUpperCase();
        const filePath = (code === 'R' || code === 'C') ? parts[2] : parts.slice(1).join('\t');
        return { path: filePath || '', type: statusToType[code] || 'modified' };
      }).filter(file => file.path);
      logger.info(`找到${files.length}个文件:`, files.map(file => `${file.type} ${file.path}`));

      res.json({
        success: true,
        files
      });
    } catch (error) {
      logger.error('获取提交文件列表失败:', error);
      res.status(error?.statusCode || 500).json({
        success: false,
        error: `获取提交文件列表失败: ${error.message}`
      });
    }
  });

  // 获取提交中特定文件的差异
  app.get('/api/commit-file-diff', async (req, res) => {
    try {
      const hash = req.query.hash;
      const filePath = req.query.file;

      if (!hash || !filePath) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数'
        });
      }

      // hash 落在 `--` 之前,会被 git 当 rev 解析;以 - 开头就变成选项了
      // (git show 有 --output=,能写任意文件)。filePath 虽有 -- 保护,
      // 但仍要挡住绝对路径与 .. 上跳。
      const safeHash = assertGitHash(hash);
      const safePath = assertGitPath(String(filePath).replace(/^\/+/, ''));

      logger.info(`获取提交文件差异: hash=${safeHash}, file=${safePath}`);

      const diffCommandArgs = ['show', safeHash, '--', safePath];

      // 使用优化的检查函数(argv 直传,避免命令字符串被引号拆错)
      const skipCheck = await checkShouldSkipDiff(safePath, diffCommandArgs);
      if (skipCheck.shouldSkip) {
        return res.json({
          success: true,
          diff: skipCheck.reason,
          isLargeFile: true,
          stats: skipCheck.stats
        });
      }

      // 执行命令获取文件差异（字面路径，避免 [id] 这类文件名被通配）
      const { stdout } = await execGitLiteral(execGitCommand, diffCommandArgs);

      logger.info(`获取到差异内容，长度: ${stdout.length}`);

      // 检查实际diff大小
      const sizeCheck = checkDiffSize(stdout, 500);
      if (sizeCheck) {
        return res.json({
          success: true,
          ...sizeCheck
        });
      }

      // 统计增加和删除行数
      const stats = getDiffStats(stdout);

      res.json({
        success: true,
        diff: stdout,
        stats
      });
    } catch (error) {
      logger.error('获取提交文件差异失败:', error);
      res.status(error?.statusCode || 500).json({
        success: false,
        error: `获取提交文件差异失败: ${error.message}`
      });
    }
  });

  app.get('/api/commit-file-content', async (req, res) => {
    try {
      const hash = req.query.hash;
      const filePath = req.query.file;
      const version = req.query.version;

      if (!hash || !filePath) {
        return res.status(400).json({
          success: false,
          error: '缺少必要参数'
        });
      }

      // hash 与 filePath 都要先过校验:spec 是 `<rev>:<path>` 复合形式,
      // 任一环节带 - 开头都会被 git 当选项。hash 只接受十六进制(^ 由下面自己拼,
      // 不交给外部传入),filePath 只接受仓库内的相对路径。
      const safeHash = assertGitHash(hash);
      // git 的 <rev>:<path> 里 /src/foo.ts 与 src/foo.ts 等价(都相对仓库根),
      // 去掉前导 / 再校验,避免正常路径被误拒
      const safePath = assertGitPath(String(filePath).replace(/^\/+/, ''));

      const isOld = String(version || 'new') === 'old';
      const targetHash = isOld ? `${safeHash}^` : `${safeHash}`;

      const skipExtensions = /\.(min\.js|umd\.cjs|bundle\.js|dist\.js|prod\.js|map|wasm|exe|dll|so|dylib|bin|zip|tar|gz|rar|7z|jar|war|ear|pdf|doc|docx|xls|xlsx|ppt|pptx|jpg|jpeg|png|gif|bmp|ico|mp3|mp4|avi|mov|wmv|flv|webm|mkv|ttf|woff|woff2|eot|otf)$/i;
      if (skipExtensions.test(String(filePath))) {
        return res.json({
          success: true,
          isBinary: true,
          content: '⚠️ 检测到二进制/编译产物文件，不支持以文本形式显示完整内容。\n\n提示：建议使用专业工具或命令行查看。'
        });
      }

      const spec = `${targetHash}:${safePath}`;

      let sizeBytes = 0;
      try {
        const { stdout: sizeOut } = await execGitCommand(['cat-file', '-s', spec], { log: false });
        sizeBytes = parseInt(String(sizeOut).trim(), 10) || 0;
      } catch (e) {
        return res.json({
          success: true,
          notFound: true,
          content: isOld
            ? '该文件在该提交的上一个版本中不存在（可能是新增文件）。'
            : '该文件在该提交版本中不存在（可能是删除文件或重命名）。'
        });
      }

      const maxBytes = 1024 * 1024;
      if (sizeBytes > maxBytes) {
        return res.json({
          success: true,
          isLargeFile: true,
          size: sizeBytes,
          content: `⚠️ 文件内容过大 (${(sizeBytes / 1024).toFixed(1)} KB)，已跳过显示以避免浏览器卡顿。\n\n提示：建议使用命令行或编辑器打开查看。`
        });
      }

      try {
        const { stdout } = await execGitCommand(['show', spec], { log: false });
        res.json({
          success: true,
          content: stdout ?? ''
        });
      } catch (error) {
        res.status(error?.statusCode || 500).json({
          success: false,
          error: `获取文件内容失败: ${error.message}`
        });
      }
    } catch (error) {
      // assertGitHash / assertGitPath 抛的是 HttpError(400),别吞成 500
      res.status(error?.statusCode || 500).json({
        success: false,
        error: error.message
      });
    }
  });

  // 撤销某个提交 (revert)
  app.post('/api/revert-commit', async (req, res) => {
    try {
      const { hash } = req.body;

      if (!hash) {
        return res.status(400).json({
          success: false,
          error: '缺少提交哈希参数'
        });
      }

      const safeHash = assertGitHash(hash);
      logger.info(`执行撤销提交操作: hash=${safeHash}`);

      // 执行git revert命令
      await execGitCommand(['revert', '--no-edit', safeHash]);

      res.json({
        success: true,
        message: `已成功撤销提交 ${safeHash}`
      });
    } catch (error) {
      logger.error('撤销提交失败:', error);
      // 校验失败是 HttpError(400),不该被一律吞成 500
      res.status(error?.statusCode || 500).json({
        success: false,
        error: `撤销提交失败: ${error.message}`
      });
    }
  });

  // Cherry-pick某个提交
  app.post('/api/cherry-pick-commit', async (req, res) => {
    try {
      const { hash } = req.body;

      if (!hash) {
        return res.status(400).json({
          success: false,
          error: '缺少提交哈希参数'
        });
      }

      const safeHash = assertGitHash(hash);
      logger.info(`执行Cherry-pick操作: hash=${safeHash}`);

      // 执行git cherry-pick命令
      await execGitCommand(['cherry-pick', safeHash]);

      res.json({
        success: true,
        message: `已成功Cherry-pick提交 ${safeHash}`
      });
    } catch (error) {
      logger.error('Cherry-pick提交失败:', error);
      res.status(error?.statusCode || 500).json({
        success: false,
        error: `Cherry-pick提交失败: ${error.message}`
      });
    }
  });

  // 重置到指定提交(hard)
  app.post('/api/reset-to-commit', async (req, res) => {
    try {
      const { hash } = req.body;

      if (!hash) {
        return res.status(400).json({
          success: false,
          error: '缺少提交哈希参数'
        });
      }

      const safeHash = assertGitHash(hash);
      logger.info(`执行重置到指定提交操作: hash=${safeHash}`);

      // 执行git reset --hard命令
      await execGitCommand(['reset', '--hard', safeHash]);

      res.json({
        success: true,
        message: `已成功重置到提交 ${safeHash}`
      });
    } catch (error) {
      logger.error('重置到指定提交失败:', error);
      res.status(error?.statusCode || 500).json({
        success: false,
        error: `重置到指定提交失败: ${error.message}`
      });
    }
  });

  // 获取提交完整 diff（用于复制提交内容）
  app.get('/api/commit-diff-full', async (req, res) => {
    try {
      const hash = req.query.hash;
      if (!hash) {
        return res.status(400).json({ success: false, error: '缺少提交哈希参数' });
      }
      const safeHash = assertGitHash(hash);
      const { stdout } = await execGitCommand(['show', safeHash]);
      // 限制最大 200KB 防止内容过大
      const MAX = 200 * 1024;
      const content = stdout.length > MAX ? stdout.slice(0, MAX) + '\n\n[内容过大，已截断]' : stdout;
      res.json({ success: true, content });
    } catch (error) {
      res.status(error?.statusCode || 500).json({ success: false, error: `获取提交内容失败: ${error.message}` });
    }
  });

  // 添加清理Git锁定文件的接口
  app.post('/api/remove-lock', async (req, res) => {
    try {
      // 统一走带并发保护的锁检查。原生 Git 的 index.lock 通常为空,
      // 无法确认是否仍被其他工具使用时绝不能直接 unlink。
      const cleaned = await checkAndClearGitLock({ force: false });
      res.json({
        success: cleaned,
        message: cleaned
          ? '已清理确认失效的锁定文件'
          : '未自动删除锁定文件：无法确认没有其他 Git 操作正在运行'
      });
    } catch (error) {
      logger.error('清理锁定文件失败:', error)
      res.status(500).json({
        success: false,
        error: `清理锁定文件失败: ${error.message}`
      })
    }
  })

  // 清除Git用户配置
  app.post('/api/clear-user-config', async (req, res) => {
    try {
      // 检查全局配置是否存在，如果存在才删除
      try {
        const { stdout: userName } = await execGitCommand(['config', '--global', 'user.name']);
        if (userName.trim()) {
          await execGitCommand(['config', '--global', '--unset', 'user.name']);
        }
      } catch (error) {
        logger.info('全局用户名配置检查失败，可能不存在:', error.message);
        // 忽略错误继续执行
      }

      try {
        const { stdout: userEmail } = await execGitCommand(['config', '--global', 'user.email']);
        if (userEmail.trim()) {
          await execGitCommand(['config', '--global', '--unset', 'user.email']);
        }
      } catch (error) {
        logger.info('全局邮箱配置检查失败，可能不存在:', error.message);
        // 忽略错误继续执行
      }

      res.json({ success: true, message: '已清除全局Git用户配置' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: `清除全局Git用户配置失败: ${error.message}`
      });
    }
  });

  // 恢复Git用户配置
  app.post('/api/restore-user-config', async (req, res) => {
    try {
      const { name, email } = req.body;
      if (!name || !email) {
        return res.status(400).json({
          success: false,
          error: '需要提供用户名和邮箱'
        });
      }

      await execGitCommand(['config', '--global', 'user.name', name]);
      await execGitCommand(['config', '--global', 'user.email', email]);
      res.json({ success: true, message: '已更新全局Git用户配置' });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: `更新全局Git用户配置失败: ${error.message}`
      });
    }
  });

  // 初始化Git仓库
  app.post('/api/git-init', async (req, res) => {
    try {
      const { stdout } = await execGitCommand(['init']);
      // git init 成功后立即同步服务端 isGitRepo 标志。
      // 否则该标志仍是启动时检测的 false,后续 /api/add-remote 等以
      // getIsGitRepo() 做门禁的接口会误报"当前目录不是Git仓库"。
      if (typeof setIsGitRepo === 'function') {
        setIsGitRepo(true);
      }
      res.json({ success: true, output: stdout.trim() });
    } catch (error) {
      logger.error('git init 失败:', error);
      res.json({ success: false, error: error.message || 'git init 失败' });
    }
  });

  // 添加远程仓库的API
  app.post('/api/add-remote', express.json(), async (req, res) => {
    try {
      if (!getIsGitRepo()) {
        return res.json({ success: false, error: '当前目录不是Git仓库' });
      }
      const { name = 'origin', url } = req.body;
      if (!url || !url.trim()) {
        return res.json({ success: false, error: '远程仓库地址不能为空' });
      }
      const safeName = assertGitRef(name, '远程仓库名');
      const safeUrl = assertGitRemoteUrl(url);
      await execGitCommand(['remote', 'add', safeName, safeUrl]);
      res.json({ success: true });
    } catch (error) {
      logger.error('添加远程仓库失败:', error);
      res.status(error?.statusCode || 200).json({ success: false, error: error.message || '添加远程仓库失败' });
    }
  });

  // 初始化/添加远程后自动关联远程分支
  // 场景:全新目录"初始化并添加远程"后,远程已有提交时自动 fetch 并把本地
  // (unborn) 分支检出到远程默认分支并建立跟踪,省去手动 checkout。
  // 只在本地没有任何提交(unborn HEAD)时执行检出;
  // 本地已有提交时绝不移动分支指针(避免静默丢弃本地历史)。
  app.post('/api/attach-remote-branch', async (req, res) => {
    try {
      if (!getIsGitRepo()) {
        return res.json({ success: false, error: '当前目录不是Git仓库' });
      }

      // 1. 本地已有提交 → 不动分支,交给"设置上游并推送"流程
      try {
        await execGitCommand(['rev-parse', '--verify', 'HEAD']);
        return res.json({ success: true, attached: false, hasLocalCommits: true });
      } catch { /* unborn HEAD,继续 */ }

      // 2. 探测远程默认分支(空仓库 ls-remote 无输出)
      const { stdout: symrefOut } = await execGitCommand(
        ['ls-remote', '--symref', 'origin', 'HEAD'],
        { ignoreError: true }
      );
      const m = (symrefOut || '').match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD/m);
      if (!m) {
        // 远程为空(或无法解析) → 前端走"提交后一键推送建上游"
        return res.json({ success: true, attached: false, empty: true });
      }
      const remoteDefault = assertGitRef(m[1], '远程默认分支');

      // 3. fetch 远程
      await execGitCommand(['fetch', 'origin']);

      // 4. 检出到远程默认分支。若未跟踪文件与远程文件冲突,git 会拒绝,
      //    错误原样透传给前端提示(不覆盖用户文件)。
      await execGitCommand(['checkout', '-B', remoteDefault, `origin/${remoteDefault}`]);
      await execGitCommand(['branch', '--set-upstream-to', `origin/${remoteDefault}`, remoteDefault]);

      res.json({ success: true, attached: true, branch: remoteDefault });
    } catch (error) {
      logger.error('关联远程分支失败:', error);
      res.json({ success: false, error: error.message || '关联远程分支失败' });
    }
  });

  // 获取远程仓库URL的API
  app.get('/api/remote-url', async (req, res) => {
    try {
      // 检查当前目录是否是Git仓库
      if (!getIsGitRepo()) {
        return res.json({ success: false, error: '当前目录不是Git仓库' });
      }

      // 执行git命令获取远程仓库URL
      const { stdout } = await execGitCommand(['config', '--get', 'remote.origin.url']);

      // 返回远程仓库URL
      res.json({
        success: true,
        url: stdout.trim()
      });
    } catch (error) {
      logger.error('获取远程仓库URL失败:', error);
      res.json({
        success: false,
        error: error.message || '获取远程仓库URL失败'
      });
    }
  });

  // 获取所有作者列表
  app.get('/api/authors', async (req, res) => {
    try {
      // 使用git命令获取所有提交者，不依赖Unix命令
      const { stdout } = await execGitCommand(['log', '--format=%an']);

      // 将结果按行分割并过滤空行
      const lines = stdout.split('\n').filter(author => author.trim() !== '');

      // 手动去重，不依赖Unix的uniq命令
      const uniqueAuthors = Array.from(new Set(lines)).sort();

      // 控制台输出一下搜索示例，方便调试
      if (uniqueAuthors.length > 1) {
        const searchExample = uniqueAuthors.slice(0, 2).join('|');
        logger.info(`多作者搜索示例: git log --author="${searchExample}"`);
      }

      res.json({
        success: true,
        authors: uniqueAuthors
      });
    } catch (error) {
      logger.error('获取作者列表失败:', error);
      res.status(500).json({
        success: false,
        error: '获取作者列表失败: ' + error.message
      });
    }
  });
}
