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
import { asyncRoute, HttpError } from '../utils/asyncRoute.js'

import logger from '../utils/logger.js'

export function registerBranchStatusRoutes({
  app,
  execGitCommand,
  getIsGitRepo,
  getBranchStatusCache,
  setBranchStatusCache,
  getRecentPushStatus,
  setRecentPushStatus
}) {
  // 获取当前分支 - 直接读取，不缓存（git symbolic-ref 极快，<5ms）
  app.get('/api/branch', asyncRoute(async (req, res) => {
      try {
        const { stdout } = await execGitCommand(['symbolic-ref', '--short', 'HEAD']);
        res.json({ branch: stdout.trim() });
      } catch (error) {
        res.status(500).json({ error: error.message });
      }
    }));

  // 获取分支与远程的差异状态（领先/落后提交数）
  app.get('/api/branch-status', asyncRoute(async (req, res) => {
      try {
        const now = Date.now();
        const forceRefresh = req.query.force === 'true';
      
        const recentPushStatus = getRecentPushStatus() || {};
        const branchStatusCache = getBranchStatusCache() || {};

        // 非 git 仓库没有分支状态可言；顺手清掉缓存，避免切走/切回时串用旧仓库的数据
        if (!getIsGitRepo()) {
          setBranchStatusCache({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 });
          return res.json({ hasUpstream: false, ahead: 0, behind: 0 });
        }
      
        // push 后10秒内直接返回同步状态。
        // force=true 必须绕过这个快捷返回（推送后紧接着又提交时，这里会谎报 ahead=0）。
        // 上游分支只认缓存里真实存在的名字，绝不猜 'origin/main'；缓存没命中就走下面的 git 查询。
        if (!forceRefresh &&
            recentPushStatus.justPushed &&
            (now - recentPushStatus.pushTime) < recentPushStatus.validDuration &&
            branchStatusCache.upstreamBranch) {
          logger.info('检测到最近推送过，直接返回同步状态');
          return res.json({
            hasUpstream: true,
            upstreamBranch: branchStatusCache.upstreamBranch,
            ahead: 0,
            behind: 0
          });
        }
      
        // 5秒缓存分支名，防止短时间内重复执行 git symbolic-ref / git rev-parse
        const branchInfoCacheValid = !forceRefresh &&
                                     branchStatusCache.currentBranch &&
                                     branchStatusCache.upstreamBranch &&
                                     (now - branchStatusCache.lastUpdate) < branchStatusCache.cacheTimeout;
      
        let currentBranch, upstreamBranch;
      
        if (branchInfoCacheValid) {
          currentBranch = branchStatusCache.currentBranch;
          upstreamBranch = branchStatusCache.upstreamBranch;
          logger.info(`使用5秒缓存的分支名: ${currentBranch} -> ${upstreamBranch}`);
        } else {
          // 直接读取，不再走5分钟长缓存
          const { stdout: branchOut } = await execGitCommand(['symbolic-ref', '--short', 'HEAD']);
          currentBranch = branchOut.trim();
      
          const { stdout: upstreamOut } = await execGitCommand(
            ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'],
            { ignoreError: true }
          );
          upstreamBranch = upstreamOut.trim() || null;
      
          if (!upstreamBranch) {
            setBranchStatusCache({ currentBranch: null, upstreamBranch: null, lastUpdate: 0, cacheTimeout: 5000 });
            // 已经拿到真实 git 结果，旧的推送快捷标记不再可信
            if (recentPushStatus.justPushed) {
              setRecentPushStatus({ justPushed: false, pushTime: 0, validDuration: recentPushStatus.validDuration || 10000 });
            }
            return res.json({ hasUpstream: false, ahead: 0, behind: 0 });
          }
      
          setBranchStatusCache({ currentBranch, upstreamBranch, lastUpdate: now, cacheTimeout: 5000 });
        }
      
        const { stdout: aheadBehindOutput } = await execGitCommand(
          ['rev-list', '--left-right', '--count', `${currentBranch}...${upstreamBranch}`]
        );
        const [ahead, behind] = aheadBehindOutput.trim().split('\t').map(Number);

        // 真实查询完成后清掉 push 快捷标记：后续不再用"刚推送所以一定同步"的假设掩盖新提交
        if (recentPushStatus.justPushed) {
          setRecentPushStatus({ justPushed: false, pushTime: 0, validDuration: recentPushStatus.validDuration || 10000 });
        }
      
        res.json({ hasUpstream: true, upstreamBranch, ahead, behind });
      } catch (error) {
        logger.error('获取分支状态失败:', error);
        res.status(500).json({ error: error.message });
      }
    }));
}
