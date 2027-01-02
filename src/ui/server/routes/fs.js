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
import chalk from 'chalk';
import fs from 'fs/promises';
import { createReadStream } from 'fs';
import path from 'path';
import open from 'open';
import os from 'os';
import { spawn, exec, execSync } from 'child_process';
import { ensureWithinCwd, normalizeProjectPath } from '../utils/pathGuard.js';
import { asyncRoute, HttpError } from '../utils/asyncRoute.js';
import { probeDirectoryGitStates, normalizeDirKey } from '../utils/directoryGitState.js';
import { fetchDirectoryRemotes } from '../utils/directoryFetch.js';
// 「最近目录」卡片上的图标 = 左栏项目列表画的那一枚，探测实现只有一份（workbench/projectIcon.js）。
// canonicalProjectPath 同样复用 projectRegistry 那份 —— 图标地址里的 path 参数要跟
// /api/workbench/project-icon 的白名单逐字对齐，两边各写一份归一化迟早对不上。
import { resolveProjectIcons, projectIconUrl, getProjectIcon } from './workbench/projectIcon.js';
import { canonicalProjectPath } from './workbench/projectRegistry.js';
import { invalidateCurrentProjectKey, invalidateRawConfigCache } from '../../../config.js';
import { invalidateCwdCache } from '../../../utils/index.js';
import { registerOpenProjectGuiRoutes } from './openProjectGui.js';

// ─────────────────────────────────────────────────────────────────────────────
// /api/change_directory 路径白名单(SEC-PATH-2)
//
// 防止 chdir 到任意绝对路径(尤其 / 或 C:\\)后,下游 fs / git 操作都
// 跟着跨出项目。
// 规则:
//   1. 必须是字符串
//   2. 必须是绝对路径或相对 process.cwd() 能解析的
//   3. 解析后必须是已存在的目录
//   4. 不能包含 NUL / 控制字符 / 路径穿越 token("..")越过祖先之外
//
// 注意:即便合法,也最好在 chdir 后立即 invalidateCurrentProjectKey 与
// config 缓存,详见 fs.js 后续代码。
// ─────────────────────────────────────────────────────────────────────────────
const FORBIDDEN_PATH_PATTERNS = /[\x00-\x1f]/

function validateChangeDirectoryPath(input) {
  if (!input || typeof input !== 'string') {
    return { ok: false, error: '目录路径必须是非空字符串' };
  }
  const trimmed = input.trim();
  if (!trimmed) {
    return { ok: false, error: '目录路径不能为空' };
  }
  if (FORBIDDEN_PATH_PATTERNS.test(trimmed)) {
    return { ok: false, error: '目录路径包含非法控制字符' };
  }
  // 不允许长度过长的路径(防止 DoS / 解析爆炸)
  if (trimmed.length > 4096) {
    return { ok: false, error: '目录路径过长' };
  }
  const resolved = path.resolve(trimmed);
  // 阻止 chdir 到根目录之外但仍是合理目录的边界场景:
  // 这里采用宽松策略 — 只要 resolved 是已存在的目录即可(无法 100% 阻止
  // chdir 到任意位置,这是产品要求:GUI 内的"切换项目"功能需要允许切到
  // 任意用户目录)。安全护栏放在下游 fs/git 操作上(safePathInProject)。
  return { ok: true, resolved };
}

// 把 absolute path 准备好传给 spawn/exec,内部不再做字符串拼接,
// Windows 走 cmd /c start "" ... argv 模式;Linux 走 sh -c 但 argument 已被
// shQuote.js 转义
// 注意:历史上 /api/open_terminal 的 xterm 分支漏了转义,用的是 JSON.stringify
// (双引号内 $() 仍会展开),已在下方改用 shQuote —— 这里的注释当时是不成立的。
import { shQuote, psEscape } from '../utils/shellQuote.js';
import { convertOfficeToPdf, isOfficeFile } from '../utils/officePreview.js';

export function registerFsRoutes({
  app,
  execGitCommand,
  configManager,
  io,
  getCurrentProjectPath,
  setCurrentProjectPath,
  getProjectRoomId,
  setProjectRoomId,
  setIsGitRepo
}) {
  // 单次 Git 状态探测的路径数上限(最近目录一般十几个,这里是防御性上限)
  const MAX_GIT_PROBE_PATHS = 100;
  // ── 解析并校验 user 输入路径在当前项目 cwd 内（防 ../ 父目录逃逸、startsWith 假阳性、Windows 大小写）──
  const safePathInProject = async (userPath) => {
    const cwd = getCurrentProjectPath() || process.cwd()
    return ensureWithinCwd(userPath, cwd)
  }

  // 新增获取当前工作目录接口
  //
  // 顶栏目录选择器上那枚「当前项目图标」的数据源：与左栏项目行、常用目录卡片
  // 用**同一个**探测实现（workbench/projectIcon.js，带 5 分钟 TTL 缓存），
  // 地址里的 path 归一成 canonicalProjectPath —— 与 /api/workbench/project-icon
  // 的白名单逐字对齐。非 Git 目录也可能是某个前端项目（照样有 favicon），所以这一项
  // 在两个分支上都给；探不到就是 null，前端退回文件夹图标。
  const currentIconUrl = async (directory) => {
    try {
      return projectIconUrl(canonicalProjectPath(directory), await getProjectIcon(directory));
    } catch (e) {
      logger.warn('[current_directory] 探测当前目录图标失败，退回文件夹图标:', e?.message || e);
      return null;
    }
  }

  app.get('/api/current_directory', asyncRoute(async (req, res) => {
    try {
      const directory = process.cwd();
      const iconUrl = await currentIconUrl(directory);

      // 检查当前目录是否是Git仓库(探测命令本身静默:非仓库的报错是预期路径,
      // 不用再往控制台打两个报错框)
      try {
        await execGitCommand(['rev-parse', '--is-inside-work-tree'], { log: false });
        // 用实时检测结果回写服务端 isGitRepo 标志,自愈启动后目录状态
        // 发生变化(如外部终端里 git init)导致的 stale false。
        setIsGitRepo(true);
      } catch (error) {
        setIsGitRepo(false);
        // 2026-12-31：非 Git 目录以前回 400，浏览器网络面板/控制台每条 400 都打一行红字
        // （hub 形态进程 cwd 通常不是仓库，打开 g ui 就必现）。但「不是仓库」是
        // **正常的业务答案**，不是请求失败 —— 客户端所有消费者（App / gitStore /
        // GitStatus / CommandConsole / 各 verify 脚本）都只读 body 里的 isGitRepo，
        // 没人靠状态码判分支。改成 200 + isGitRepo:false；error 字段保留，兼容旧读法。
        return res.json({
          error: '当前目录不是一个Git仓库',
          directory,
          isGitRepo: false,
          iconUrl
        });
      }

      res.json({
        directory,
        isGitRepo: true,
        iconUrl
      });
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
    }));

  // 新增切换工作目录接口
  app.post('/api/change_directory', asyncRoute(async (req, res) => {
    try {
      const { path: reqPath } = req.body;

      if (!reqPath) {
        throw new HttpError(400, '目录路径不能为空');
      }

      // SEC-PATH-2 防御:路径白名单 + 长度限制 + 控制字符拦截
      const validation = validateChangeDirectoryPath(reqPath);
      if (!validation.ok) {
        throw new HttpError(400, validation.error);
      }
      const safeReqPath = validation.resolved;

      try {
        // 解析后再次确认是已存在的目录,防止 race 期间目录被删
        try {
          const stat = await fs.stat(safeReqPath);
          if (!stat.isDirectory()) {
            throw new HttpError(400, '目标路径不是目录');
          }
        } catch (e) {
          if (e instanceof HttpError) throw e;
          throw new HttpError(400, `目标目录不存在: ${safeReqPath}`);
        }

        process.chdir(safeReqPath);
        // chdir 后立即失效项目键 + 原始 config 缓存,防止下一次 loadConfig /
        // saveConfig 还命中旧 cwd 容器写到错误项目下。
        // 同时清掉 utils/index.js 里 getCwd() 的 cwd 缓存,避免后续 execGitCommand
        // 仍按 process.argv / 启动期 cwd 跑子命令,导致切到非 git 目录后
        // /api/current_directory 等接口的 rev-parse 误判为 git 仓库。
        invalidateCurrentProjectKey();
        invalidateRawConfigCache();
        invalidateCwdCache();
        const newDirectory = normalizeProjectPath(process.cwd());
      
        // 更新当前项目路径和房间ID
        const oldProjectPath = getCurrentProjectPath();
        const newProjectPath = newDirectory;
        const newProjectRoomId = `project:${newProjectPath.replace(/[\\/:*?"<>|\s]/g, '_')}`;
      
        console.log(chalk.yellow(`项目路径切换: ${oldProjectPath} -> ${newProjectPath}`));
        console.log(chalk.yellow(`房间ID更新: ${getProjectRoomId()} -> ${newProjectRoomId}`));
      
        // 检查新目录是否是Git仓库(同样静默,失败由下方降级逻辑处理)
        try {
          await execGitCommand(['rev-parse', '--is-inside-work-tree'], { log: false });
      
          // 更新全局变量
          setCurrentProjectPath(newProjectPath);
          setProjectRoomId(newProjectRoomId);
          setIsGitRepo(true);
      
          // 确保切换后立即初始化该项目的配置条目
          try {
            const currentCfg = await configManager.loadConfig();
            await configManager.saveConfig(currentCfg);
            // 将新目录加入最近目录
            await configManager.saveRecentDirectory(newDirectory);
          } catch (e) {
            logger.warn('初始化项目配置失败:', e?.message || e);
          }
      
          // 通知所有旧房间的客户端项目已切换
          io.to(getProjectRoomId()).emit('project_changed', {
            oldProjectPath: getCurrentProjectPath(),
            newProjectPath: newProjectPath,
            newProjectRoomId: newProjectRoomId
          });
      
          res.json({
            success: true,
            directory: newDirectory,
            isGitRepo: true,
            iconUrl: await currentIconUrl(newDirectory),
            projectRoomId: newProjectRoomId
          });
        } catch (error) {
          // 不是Git仓库，停止监控
      
          // 更新全局变量
          setCurrentProjectPath(newProjectPath);
          setProjectRoomId(newProjectRoomId);
          setIsGitRepo(false);
      
          // 通知所有旧房间的客户端项目已切换
          io.to(getProjectRoomId()).emit('project_changed', {
            oldProjectPath: getCurrentProjectPath(),
            newProjectPath: newProjectPath,
            newProjectRoomId: newProjectRoomId
          });
      
          // 即使不是Git仓库也初始化当前目录配置（使用CWD作为项目键）
          try {
            const currentCfg = await configManager.loadConfig();
            await configManager.saveConfig(currentCfg);
            // 将新目录加入最近目录
            await configManager.saveRecentDirectory(newDirectory);
          } catch (e) {
            logger.warn('非Git目录初始化项目配置失败:', e?.message || e);
          }
      
          res.json({
            success: true,
            directory: newDirectory,
            isGitRepo: false,
            iconUrl: await currentIconUrl(newDirectory),
            warning: '新目录不是一个Git仓库',
            projectRoomId: newProjectRoomId
          });
        }
      } catch (error) {
        if (error instanceof HttpError) {
          return res.status(error.status).json({ success: false, error: error.message });
        }
        res.status(400).json({
          success: false,
          error: `切换到目录 "${safeReqPath}" 失败: ${error.message}`
        });
      }
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
    }));

  // 获取目录内容（用于浏览目录）
  app.get('/api/browse_directory', asyncRoute(async (req, res) => {
    try {
      // 获取要浏览的目录路径，如果没有提供，则使用当前目录
      const directoryPath = req.query.path || process.cwd();
      
      try {
        // 读取目录内容
        const items = await fs.readdir(directoryPath, { withFileTypes: true });
      
        // 分离文件夹和文件
        const directories = [];
        const files = [];
      
        for (const item of items) {
          const fullPath = path.join(directoryPath, item.name);
          if (item.isDirectory()) {
            directories.push({
              name: item.name,
              path: fullPath,
              type: 'directory'
            });
          } else if (item.isFile()) {
            files.push({
              name: item.name,
              path: fullPath,
              type: 'file'
            });
          }
        }
      
        // 优先显示目录，然后是文件，都按字母排序
        directories.sort((a, b) => a.name.localeCompare(b.name));
        files.sort((a, b) => a.name.localeCompare(b.name));
      
        // 获取父目录路径
        const parentPath = path.dirname(directoryPath);
      
        res.json({
          success: true,
          currentPath: directoryPath,
          parentPath: parentPath !== directoryPath ? parentPath : null,
          items: [...directories, ...files]
        });
      } catch (error) {
        res.status(400).json({
          success: false,
          error: `无法读取目录 "${directoryPath}": ${error.message}`
        });
      }
    } catch (error) {
      res.status(500).json({ error: error.message });
    }
    }));

  // POST接口版本的浏览目录功能
  app.post('/api/browse_directory', asyncRoute(async (req, res) => {
    try {
      // 获取要浏览的目录路径，如果没有提供，则使用当前目录
      const directoryPath = req.body.currentPath || process.cwd();
      
      try {
        // 读取目录内容
        const items = await fs.readdir(directoryPath, { withFileTypes: true });
      
        // 分离文件夹和文件
        const directories = [];
      
        for (const item of items) {
          const fullPath = path.join(directoryPath, item.name);
          if (item.isDirectory()) {
            directories.push({
              name: item.name,
              path: fullPath,
              type: 'directory'
            });
          }
        }
      
        // 只返回目录，不返回文件
        directories.sort((a, b) => a.name.localeCompare(b.name));
      
        // 获取父目录路径
        const parentPath = path.dirname(directoryPath);
      
        // 返回选择的目录路径
        res.json({
          success: true,
          path: directoryPath,
          parentPath: parentPath !== directoryPath ? parentPath : null,
          items: directories
        });
      } catch (error) {
        res.status(400).json({
          success: false,
          error: `无法读取目录 "${directoryPath}": ${error.message}`
        });
      }
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
    }));

  // 一次性取回"根目录 + 已展开子目录"的整棵可见子树，供前端静默刷新文件树。
  //
  // 为什么不复用 GET /api/browse_directory 逐目录并发请求：树展开得越深，请求数越多
  // （多级展开会有十几个到几十个），一轮刷新要等最慢的那个；中途还会出现"部分目录
  // 已刷新、部分没刷"的中间态。这里一次往返把已展开的部分整棵读回来，前端按 path
  // 对账（内容没变就完全不碰 DOM），所以刷新是静默的。
  //
  // 请求体：{ path: 根目录绝对路径, expand?: string[] 已展开目录的绝对路径 }
  // 响应：{ success, items: [...] }，只有 expand 里列出的目录才带 children
  //       —— 展开态由前端提供，后端不猜，避免把整盘目录读爆。
  const MAX_TREE_EXPAND_DIRS = 200;

  app.post('/api/browse_directory_tree', express.json(), asyncRoute(async (req, res) => {
    const rawRoot = req.body?.path;
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      res.status(400).json({ success: false, error: '缺少 path 参数' });
      return;
    }
    const rootPath = path.resolve(rawRoot);

    // 只接受根目录之下的路径：既挡越权（前端传个 C:\Windows 进来），
    // 也顺手挡掉路径拼错。Windows 下比较要忽略大小写。
    const normalize = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const normRoot = normalize(rootPath);
    const rootPrefix = normRoot.endsWith(path.sep) ? normRoot : normRoot + path.sep;
    const expandSet = new Set();
    const rawExpand = Array.isArray(req.body?.expand) ? req.body.expand : [];
    for (const p of rawExpand.slice(0, MAX_TREE_EXPAND_DIRS)) {
      if (typeof p !== 'string' || !p.trim()) continue;
      const resolved = path.resolve(p);
      const normResolved = normalize(resolved);
      if (normResolved === normRoot || normResolved.startsWith(rootPrefix)) {
        expandSet.add(resolved);
      }
    }

    // 读一层目录，排序口径与 GET /api/browse_directory 保持一致（目录在前，各自按名排）。
    async function readDirEntries(dirPath) {
      const entries = await fs.readdir(dirPath, { withFileTypes: true });
      const directories = [];
      const files = [];
      for (const item of entries) {
        const fullPath = path.join(dirPath, item.name);
        if (item.isDirectory()) {
          directories.push({ name: item.name, path: fullPath, type: 'directory' });
        } else if (item.isFile()) {
          files.push({ name: item.name, path: fullPath, type: 'file' });
        }
      }
      directories.sort((a, b) => a.name.localeCompare(b.name));
      files.sort((a, b) => a.name.localeCompare(b.name));
      return [...directories, ...files];
    }

    try {
      // 根目录读不到就老实报错，让前端保留旧树 —— 不能返回空树，
      // 否则一次瞬时 IO 失败会把用户已展开的整棵树清空。
      const rootEntries = await readDirEntries(rootPath);
      const contents = new Map([[rootPath, rootEntries]]);

      // 逐层（BFS）并行读取：frontier 是"已经拿到内容、还要继续往下读"的目录。
      let frontier = [rootPath];
      while (frontier.length > 0) {
        await Promise.all(frontier.map(async (dir) => {
          try {
            contents.set(dir, await readDirEntries(dir));
          } catch {
            // 单个子目录读失败（权限 / 刚被删掉）—— 退化成空目录，不让整次刷新失败。
            // 轮询刷新是后台行为，不该因为一个坏目录把用户已展开的树整个清掉。
            contents.set(dir, []);
          }
        }));
        const next = [];
        for (const dir of frontier) {
          for (const item of contents.get(dir)) {
            if (item.type === 'directory' && expandSet.has(item.path) && !contents.has(item.path)) {
              next.push(item.path);
            }
          }
        }
        frontier = next;
      }

      const build = (dir) => contents.get(dir).map((item) => (
        item.type === 'directory' && contents.has(item.path)
          ? { ...item, children: build(item.path) }
          : item
      ));

      res.json({ success: true, currentPath: rootPath, items: build(rootPath) });
    } catch (error) {
      res.status(400).json({
        success: false,
        error: `无法读取目录 "${rootPath}": ${error.message}`
      });
    }
    }));

  // ── 文件内容搜索（资源管理器搜索框的「内容匹配」）────────────────────────
  //
  // 不依赖 ripgrep / git grep：
  //   - 本应用会在 30+ 个项目之间切换，其中不少目录不是 git 仓库，`git grep` 直接不可用；
  //   - rg 不是 Node 自带能力，多一个外部依赖就多一类"换台机器就不工作"。
  // 纯 fs 遍历的代价靠边界控制：跳过重目录、跳过 >2MB 与含 NUL 的二进制文件，
  // 最多扫 2 万个文件 / 命中 100 个文件 / 10 秒。前端输入停顿后才发请求，并用
  // AbortController 取消上一轮 —— 快速连打不会在服务端堆一串遍历。
  const CONTENT_SEARCH_IGNORED_DIRS = new Set([
    '.git', '.hg', '.svn', 'node_modules', 'bower_components',
    'dist', 'build', 'out', 'target', 'vendor', 'coverage',
    '.next', '.nuxt', '.svelte-kit', '.turbo', '.parcel-cache', '.cache',
    '__pycache__', '.venv', 'venv', '.pytest_cache', '.mypy_cache',
  ]);
  const CONTENT_SEARCH_MAX_FILE_BYTES = 2 * 1024 * 1024;
  const CONTENT_SEARCH_MAX_HIT_FILES = 100;
  const CONTENT_SEARCH_MAX_LINES_PER_FILE = 3;
  const CONTENT_SEARCH_MAX_SCAN_FILES = 20000;
  const CONTENT_SEARCH_TIME_BUDGET_MS = 10000;
  const CONTENT_SEARCH_CONCURRENCY = 8;

  // 二进制判定：前 8KB 出现 NUL 就当二进制。UTF-16 文本也会命中，但那类文件
  // 逐行匹配本来就会输出一堆乱码，跳过比"搜出垃圾"更符合预期。
  const looksBinary = (buf) => {
    const limit = Math.min(buf.length, 8000);
    for (let i = 0; i < limit; i += 1) {
      if (buf[i] === 0) return true;
    }
    return false;
  };

  // 预览片段：以命中词为中心截一段（行首缩进对扫读没帮助，顺手去掉）。
  const buildSnippet = (line, queryLower) => {
    const MAX_LEN = 200;
    const idx = line.toLowerCase().indexOf(queryLower);
    if (line.length <= MAX_LEN) return line.trim();
    const start = Math.max(0, idx - Math.floor((MAX_LEN - queryLower.length) / 2));
    const end = Math.min(line.length, start + MAX_LEN);
    return `${start > 0 ? '…' : ''}${line.slice(start, end).trim()}${end < line.length ? '…' : ''}`;
  };

  app.post('/api/search_content', express.json(), asyncRoute(async (req, res) => {
    const rawRoot = req.body?.path;
    const rawQuery = req.body?.query;
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      res.status(400).json({ success: false, error: '缺少 path 参数' });
      return;
    }
    if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
      res.status(400).json({ success: false, error: '缺少 query 参数' });
      return;
    }
    // 关键词会被逐行 toLowerCase 比较，长度上限是必须的（防止一个 1MB 的串拖垮整轮）
    const query = rawQuery.trim().slice(0, 120);
    const queryLower = query.toLowerCase();

    const guard = await safePathInProject(rawRoot);
    if (!guard) {
      res.status(403).json({ success: false, error: '禁止搜索工作目录以外的路径' });
      return;
    }
    const rootPath = guard.safePath;

    const startedAt = Date.now();
    const deadline = startedAt + CONTENT_SEARCH_TIME_BUDGET_MS;
    let scannedFiles = 0;
    let stopped = false;
    let truncated = false;
    let totalMatches = 0;
    const files = [];

    // 用户还在打字 → 前端 AbortController 会掐掉上一轮请求。
    // 连接一断就把遍历停掉，否则快速改关键词会在服务端叠好几轮全量扫描。
    // 用 res 的 close（req 的 close 在请求体读完时就会触发，等于一开始就停）。
    res.on('close', () => {
      stopped = true;
    });

    const searchOneFile = async (absPath) => {
      if (stopped) return;
      if (scannedFiles >= CONTENT_SEARCH_MAX_SCAN_FILES || Date.now() > deadline) {
        truncated = true;
        stopped = true;
        return;
      }
      scannedFiles += 1;
      let stat;
      try {
        stat = await fs.stat(absPath);
      } catch {
        return;
      }
      if (!stat.isFile() || stat.size === 0 || stat.size > CONTENT_SEARCH_MAX_FILE_BYTES) return;

      let buf;
      try {
        buf = await fs.readFile(absPath);
      } catch {
        return;
      }
      if (looksBinary(buf)) return;

      const text = buf.toString('utf8');
      // 先整篇粗筛，命中再逐行拆 —— 大仓库里绝大多数文件都停在这一次 indexOf
      if (!text.toLowerCase().includes(queryLower)) return;

      const matchedLines = [];
      let matchCount = 0;
      const lines = text.split(/\r?\n/);
      for (let i = 0; i < lines.length; i += 1) {
        const lower = lines[i].toLowerCase();
        let from = lower.indexOf(queryLower);
        if (from === -1) continue;
        while (from !== -1) {
          matchCount += 1;
          from = lower.indexOf(queryLower, from + queryLower.length);
        }
        if (matchedLines.length < CONTENT_SEARCH_MAX_LINES_PER_FILE) {
          matchedLines.push({ line: i + 1, text: buildSnippet(lines[i], queryLower) });
        }
      }
      if (matchCount === 0) return;

      const relPath = path.relative(rootPath, absPath).split(path.sep).join('/');
      const dir = path.posix.dirname(relPath);
      totalMatches += matchCount;
      files.push({
        path: absPath,
        relPath,
        name: path.basename(absPath),
        dir: dir === '.' ? '' : dir,
        total: matchCount,
        matches: matchedLines,
      });
      if (files.length >= CONTENT_SEARCH_MAX_HIT_FILES) {
        truncated = true;
        stopped = true;
      }
    };

    // 有界并发池：一次读 8 个文件，stopped 之后其余 worker 立刻空转退出
    const runFilePool = async (fileList) => {
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(CONTENT_SEARCH_CONCURRENCY, fileList.length) },
        async () => {
          while (!stopped && cursor < fileList.length) {
            const file = fileList[cursor];
            cursor += 1;
            await searchOneFile(file);
          }
        }
      );
      await Promise.all(workers);
    };

    // BFS：按目录层级推进，浅层文件先有结果；每层读完就把这层的文件丢进并发池。
    try {
      const dirQueue = [rootPath];
      while (dirQueue.length > 0 && !stopped) {
        const batch = dirQueue.splice(0, CONTENT_SEARCH_CONCURRENCY);
        const listings = await Promise.all(
          batch.map((dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => []))
        );
        const fileList = [];
        for (let i = 0; i < listings.length; i += 1) {
          for (const entry of listings[i]) {
            // 符号链接不跟：可能指回祖先目录，直接把遍历变成死循环
            if (entry.isSymbolicLink()) continue;
            const fullPath = path.join(batch[i], entry.name);
            if (entry.isDirectory()) {
              if (CONTENT_SEARCH_IGNORED_DIRS.has(entry.name)) continue;
              dirQueue.push(fullPath);
            } else if (entry.isFile()) {
              fileList.push(fullPath);
            }
          }
        }
        await runFilePool(fileList);
      }
    } catch (error) {
      res.status(500).json({ success: false, error: `搜索失败: ${error.message}` });
      return;
    }

    res.json({
      success: true,
      query,
      files,
      totalFiles: files.length,
      totalMatches,
      scannedFiles,
      truncated,
      elapsedMs: Date.now() - startedAt,
    });
  }));

  // ── 文件名 / 文件夹名搜索（资源管理器搜索框的全库名称匹配）──────────────
  //
  // 为什么要有这一条：树是**懒加载**的（前端只拿"根 + 已展开目录"），本地过滤
  // 因此只覆盖用户手动展开过的那几层。搜 "skills" 时第 3 层那个没展开过的文件夹
  // 根本不在内存里，名字永远匹配不到 —— 只能靠内容匹配偶然撞见。
  // 名称搜索不需要读文件内容，只 readdir，比内容搜索便宜一个量级，所以允许在
  // 同一份关键词下单独跑一轮全盘遍历（两层遍历互不依赖，各管自己的截断）。
  const NAME_SEARCH_MAX_SCAN_DIRS = 20000;
  const NAME_SEARCH_MAX_HIT_DIRS = 100;
  const NAME_SEARCH_MAX_HIT_FILES = 200;
  const NAME_SEARCH_TIME_BUDGET_MS = 8000;
  const NAME_SEARCH_DIR_BATCH = 16;

  app.post('/api/search_names', express.json(), asyncRoute(async (req, res) => {
    const rawRoot = req.body?.path;
    const rawQuery = req.body?.query;
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      res.status(400).json({ success: false, error: '缺少 path 参数' });
      return;
    }
    if (typeof rawQuery !== 'string' || !rawQuery.trim()) {
      res.status(400).json({ success: false, error: '缺少 query 参数' });
      return;
    }
    const query = rawQuery.trim().slice(0, 120);
    const queryLower = query.toLowerCase();

    const guard = await safePathInProject(rawRoot);
    if (!guard) {
      res.status(403).json({ success: false, error: '禁止搜索工作目录以外的路径' });
      return;
    }
    const rootPath = guard.safePath;

    const startedAt = Date.now();
    const deadline = startedAt + NAME_SEARCH_TIME_BUDGET_MS;
    let scannedDirs = 0;
    let stopped = false;
    let truncated = false;
    const dirs = [];
    const files = [];

    res.on('close', () => {
      stopped = true;
    });

    const toHit = (absPath, type) => {
      const relPath = path.relative(rootPath, absPath).split(path.sep).join('/');
      const dir = path.posix.dirname(relPath);
      return {
        path: absPath,
        relPath,
        name: path.basename(absPath),
        dir: dir === '.' ? '' : dir,
        type,
      };
    };

    try {
      // BFS：浅层先出结果。只 readdir，不 stat、不读文件。
      const dirQueue = [rootPath];
      while (dirQueue.length > 0 && !stopped) {
        if (scannedDirs >= NAME_SEARCH_MAX_SCAN_DIRS || Date.now() > deadline) {
          truncated = true;
          break;
        }
        const batch = dirQueue.splice(0, NAME_SEARCH_DIR_BATCH);
        const listings = await Promise.all(
          batch.map((dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => []))
        );
        scannedDirs += batch.length;
        for (let i = 0; i < listings.length; i += 1) {
          for (const entry of listings[i]) {
            // 符号链接不跟：可能指回祖先目录，直接把遍历变成死循环
            if (entry.isSymbolicLink()) continue;
            const fullPath = path.join(batch[i], entry.name);
            const hit = entry.name.toLowerCase().includes(queryLower);
            if (entry.isDirectory()) {
              if (CONTENT_SEARCH_IGNORED_DIRS.has(entry.name)) continue;
              dirQueue.push(fullPath);
              if (hit && dirs.length < NAME_SEARCH_MAX_HIT_DIRS) dirs.push(toHit(fullPath, 'directory'));
            } else if (entry.isFile() && hit && files.length < NAME_SEARCH_MAX_HIT_FILES) {
              files.push(toHit(fullPath, 'file'));
            }
          }
        }
        // 两类都到上限就没必要再扫了
        if (dirs.length >= NAME_SEARCH_MAX_HIT_DIRS && files.length >= NAME_SEARCH_MAX_HIT_FILES) {
          truncated = true;
          break;
        }
      }
    } catch (error) {
      res.status(500).json({ success: false, error: `搜索失败: ${error.message}` });
      return;
    }

    res.json({
      success: true,
      query,
      dirs,
      files,
      scannedDirs,
      truncated,
      elapsedMs: Date.now() - startedAt,
    });
  }));

  // ── 最近修改的文件（文件空间左栏底部的「最近修改」）─────────────────────
  //
  // 用户诉求：同步盘里的笔记常常是在**别的电脑**上改的，文件树按名字排序看不出
  // 谁新谁旧。这里按磁盘 mtime 倒序 —— 明确不是"这个应用打开过哪些文件"，
  // 后者是另一套数据（本应用从不记录打开历史，也不需要记录）。
  //
  // 遍历代价靠边界控制（和上面的内容搜索同一套判据）：跳过隐藏目录 / 依赖目录 /
  // 软链接，最多扫 2 万个文件、8 秒兜底；结果按根目录缓存 12 秒 ——
  // 面板展开、60s 树轮询、点刷新会连着问同一件事。
  const RECENT_FILES_MAX_SCAN = 20000;
  const RECENT_FILES_MAX_DIRS = 3000;
  const RECENT_FILES_TIME_BUDGET_MS = 8000;
  const RECENT_FILES_STAT_CONCURRENCY = 24;
  const RECENT_FILES_CACHE_TTL_MS = 12000;
  const RECENT_FILES_LIMIT_DEFAULT = 20;
  const RECENT_FILES_LIMIT_MAX = 50;
  const RECENT_FILES_DIR_BATCH = 16;
  const recentFilesCache = new Map();

  // 遍历 + stat。返回按 mtime 倒序的全量表（路由层再按 limit 切），
  // 这样同一份缓存能服务不同的 limit，不必因为前端改条数就重扫一遍。
  async function collectRecentFiles(rootPath, deadline) {
    const files = [];
    const dirQueue = [rootPath];
    let scannedFiles = 0;
    let scannedDirs = 0;
    let truncated = false;

    while (dirQueue.length > 0) {
      if (Date.now() > deadline) { truncated = true; break; }
      const batch = dirQueue.splice(0, RECENT_FILES_DIR_BATCH);
      const listings = await Promise.all(
        batch.map((dir) => fs.readdir(dir, { withFileTypes: true }).catch(() => []))
      );

      const pending = [];
      for (let i = 0; i < listings.length; i += 1) {
        for (const entry of listings[i]) {
          // 符号链接不跟：可能指回祖先目录，直接把遍历变成死循环
          if (entry.isSymbolicLink()) continue;
          const fullPath = path.join(batch[i], entry.name);
          if (entry.isDirectory()) {
            // 隐藏目录（.git / .obsidian / .venv ...）与依赖/构建产物目录都不是"笔记"
            if (entry.name.startsWith('.') || CONTENT_SEARCH_IGNORED_DIRS.has(entry.name)) continue;
            if (scannedDirs >= RECENT_FILES_MAX_DIRS) { truncated = true; break; }
            scannedDirs += 1;
            dirQueue.push(fullPath);
          } else if (entry.isFile()) {
            // 隐藏文件同理：.gitignore / .DS_Store 这类会把"最近修改"榜单挤满
            if (entry.name.startsWith('.')) continue;
            if (scannedFiles >= RECENT_FILES_MAX_SCAN) { truncated = true; break; }
            scannedFiles += 1;
            pending.push(fullPath);
          }
        }
        if (truncated) break;
      }

      // 有界并发 stat：一次 24 个，避免 2 万个文件串行把请求拖成 10 秒
      let cursor = 0;
      const workers = Array.from(
        { length: Math.min(RECENT_FILES_STAT_CONCURRENCY, pending.length) },
        async () => {
          while (cursor < pending.length && Date.now() <= deadline) {
            const filePath = pending[cursor];
            cursor += 1;
            try {
              const stat = await fs.stat(filePath);
              if (stat.isFile()) {
                // mtimeMs 是浮点（NTFS 精度更高），取整即可 —— 前端只拿它排时间文案
                files.push({ path: filePath, name: path.basename(filePath), mtimeMs: Math.round(stat.mtimeMs) });
              }
            } catch {
              // 刚被删 / 无权限：跳过这只文件，不影响整张榜
            }
          }
        }
      );
      await Promise.all(workers);
      if (truncated) break;
    }

    files.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return { files, truncated, scannedFiles };
  }

  app.get('/api/recent_files', asyncRoute(async (req, res) => {
    const rawRoot = req.query.path;
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) {
      res.status(400).json({ success: false, error: '缺少 path 参数' });
      return;
    }
    const guard = await safePathInProject(rawRoot);
    if (!guard) {
      res.status(403).json({ success: false, error: '禁止读取工作目录以外的路径' });
      return;
    }
    const rootPath = guard.safePath;
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.min(RECENT_FILES_LIMIT_MAX, Math.max(1, Math.floor(rawLimit)))
      : RECENT_FILES_LIMIT_DEFAULT;

    const cacheKey = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath;
    // refresh=1：用户手点刷新 / 探针刚造完文件时必须看盘上最新状态，不能吃 12s 缓存
    const force = req.query.refresh === '1' || req.query.refresh === 'true';
    const cached = recentFilesCache.get(cacheKey);
    const now = Date.now();
    let entry = !force && cached && now - cached.at < RECENT_FILES_CACHE_TTL_MS ? cached : null;
    if (!entry) {
      const startedAt = now;
      const collected = await collectRecentFiles(rootPath, startedAt + RECENT_FILES_TIME_BUDGET_MS);
      entry = { at: Date.now(), ...collected, elapsedMs: Date.now() - startedAt };
      recentFilesCache.set(cacheKey, entry);
    }

    const items = entry.files.slice(0, limit).map((file) => {
      const relPath = path.relative(rootPath, file.path).split(path.sep).join('/');
      const dir = path.posix.dirname(relPath);
      return { ...file, relPath, dir: dir === '.' ? '' : dir };
    });

    res.json({
      success: true,
      root: rootPath,
      items,
      truncated: entry.truncated,
      scannedFiles: entry.scannedFiles,
      elapsedMs: entry.elapsedMs,
    });
  }));

  // 获取最近访问的目录列表
  //
  // 每条带一个 `iconUrl`（项目自己的 favicon，见 workbench/projectIcon.js）——
  // 与左栏项目列表画的是同一枚图。**跟着列表一起给**而不是另开一个批量接口：
  // 图标是纯 fs 探测（有 5 分钟 TTL 缓存，32 个目录一轮约 100ms），不像 git-state
  // 那样要起进程，没必要为它多一次往返；而且卡片首屏就有图标，不会先闪一排文件夹图标。
  app.get('/api/recent_directories', asyncRoute(async (req, res) => {
    try {
      // 尝试从配置中获取最近的目录
      const recentDirs = await configManager.getRecentDirectories();
      // 并行检查每个目录是否存在
      const checked = await Promise.all(
        (recentDirs || []).map(async (dir) => {
          let exists = false;
          try {
            await fs.access(dir);
            exists = true;
          } catch {
            exists = false;
          }
          return { path: dir, exists };
        })
      );
      // 只探存在的目录：目录都没了，里面也不可能有图标（findProjectIcon 会直接返回 null，
      // 这一句只是省掉那次 stat）
      const probePaths = checked.filter(d => d.exists).map(d => d.path);
      let icons = new Map();
      try {
        icons = await resolveProjectIcons(probePaths);
      } catch (err) {
        // 图标是锦上添花：探不出来不该让整份最近目录挂掉（卡片退回文件夹图标）
        logger.warn('[recent] 探测目录图标失败，卡片退回文件夹图标:', err?.message || err);
      }
      res.json({
        success: true,
        directories: checked.map(d => ({
          ...d,
          // 地址里的 path 必须是**归一后的 key**（/api/workbench/project-icon 按它做白名单校验）
          iconUrl: d.exists ? projectIconUrl(canonicalProjectPath(d.path), icons.get(d.path) || null) : null,
        }))
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
    }));

  // 批量探测"最近目录"的 Git 状态(是不是仓库 / 有没有未提交改动)
  //
  // 列表卡片用它标 Git 徽标。安全上只接受**配置里的最近目录**:否则等于给前端开了
  // 一个"任意路径 git 探测"的口子,可以拿来判断磁盘上任意目录存在与否以及仓库状态。
  // body.paths 可选:不传就探测全部最近目录(面板场景),传了就只探这些。
  app.post('/api/recent_directories/git-state', asyncRoute(async (req, res) => {
    const recentDirs = (await configManager.getRecentDirectories()) || [];
    const allowed = new Set(recentDirs.map(normalizeDirKey));

    const requested = Array.isArray(req.body?.paths) ? req.body.paths : recentDirs;
    const targets = [];
    for (const p of requested.slice(0, MAX_GIT_PROBE_PATHS)) {
      if (typeof p !== 'string' || !p.trim()) continue;
      if (!allowed.has(normalizeDirKey(p))) continue; // 不在最近目录白名单里 → 忽略
      targets.push(p);
    }

    const results = await probeDirectoryGitStates(targets);
    res.json({ success: true, results });
  }));

  // 对**单个**「最近目录」执行 git fetch，让卡片上的「领先/落后」从
  // "上次 fetch 时的快照"回到真实状态。
  //
  // 为什么是单目录接口，而不是一个"一次刷新全部"的批量接口：
  //   十几个仓库并发联网既慢又容易撞凭据提示；拆成一个个请求后，每个请求的
  //   耗时被单目录超时箍住（不会出现一挂两分钟、还看不到进度的大请求），
  //   刷新顺序与并发由调用方（列表组件）决定，还能每完成一个就地更新那张卡片。
  //   服务端因此不需要任何调度逻辑，也不会被一个慢仓库拖住其他仓库。
  //
  // 安全口径与上面的 git-state 完全一致：只接受**配置里的最近目录**。
  // 否则这个接口就是一个"对磁盘上任意仓库发起网络请求"的口子。
  app.post('/api/recent_directories/fetch', asyncRoute(async (req, res) => {
    const recentDirs = (await configManager.getRecentDirectories()) || [];
    const allowed = new Map(recentDirs.map(d => [normalizeDirKey(d), d]));

    const requested = typeof req.body?.path === 'string' ? req.body.path.trim() : '';
    if (!requested) throw new HttpError(400, '缺少 path 参数');
    const target = allowed.get(normalizeDirKey(requested));
    if (!target) throw new HttpError(403, '该目录不在最近项目列表中');

    const result = await fetchDirectoryRemotes(target);
    // fetch 动了本地 remote-tracking 引用 → 顺手重探一次状态回给前端：
    // 省掉一次往返，且 useCache:false 保证读到的是 fetch 之后的值
    // （否则会拿到 15s TTL 里那份 fetch 之前的快照，等于白刷）。
    let state = null;
    if (result.status === 'ok') {
      const probed = await probeDirectoryGitStates([target], { useCache: false });
      state = probed[target] || null;
    }
    if (result.status === 'ok') {
      // 成功是默认预期,逐条打会把「最近目录批量刷新」刷成几十行流水账;
      // 要排查时开 DEBUG=1 仍能逐条看到
      logger.debug(`[recent_directories/fetch] ok ${target}`);
    } else {
      logger.info(`[recent_directories/fetch] ${result.status}${result.reason ? `(${result.reason})` : ''} ${target}`);
    }

    // success 表示"这次请求处理完了"，fetch 本身的结果在 status 里 ——
    // 跳过（非仓库/无 remote）不是接口错误，前端要按三态分别计数。
    res.json({ success: true, path: target, ...result, state });
  }));

  // 在资源管理器/访达中打开当前目录
  app.post('/api/open_directory', asyncRoute(async (req, res) => {
    try {
      // 获取要打开的目录路径，如果没有提供，则使用当前目录
      const directoryPath = req.body.path || process.cwd();
      
      try {
        // 检查目录是否存在
        await fs.access(directoryPath);
      
        // 使用open模块打开目录，自动处理不同操作系统
        await open(directoryPath, { wait: false });
      
        res.json({
          success: true,
          message: '已在文件管理器中打开目录'
        });
      } catch (error) {
        res.status(400).json({
          success: false,
          error: `无法打开目录 "${directoryPath}": ${error.message}`
        });
      }
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
    }));

  // 在终端中打开当前目录
  app.post('/api/open_terminal', asyncRoute(async (req, res) => {
    try {
      // SEC-INJ-4 防御:先 path.resolve 规范化,后续所有 spawn 走 argv 数组
      const directoryPath = path.resolve(String(req.body.path || process.cwd()));

      try {
        // 检查目录是否存在
        await fs.access(directoryPath);

        // 根据不同操作系统打开终端
        const platform = os.platform();
        let command;
        let args;

        switch (platform) {
          case 'win32':
            // Windows: cmd /c start "" /D path cmd,所有参数走数组传入,
            // 不拼字符串 - 避免 directoryPath 含双引号 / 反斜杠被二次解释
            command = 'cmd';
            args = ['/c', 'start', '', '/D', directoryPath, 'cmd'];
            break;
          case 'darwin':
            // macOS: 使用 Terminal.app
            command = 'open';
            args = ['-a', 'Terminal', directoryPath];
            break;
          case 'linux': {
            // Linux: 尝试使用常见的终端模拟器 - argv 数组模式
            // xterm 分支会把路径拼进 bash -c 的字符串,必须用 shQuote(单引号包裹,
            // 单引号内 shell 不做任何展开)。原先这里用 JSON.stringify(双引号),
            // 而 bash 在双引号内仍会展开 $(...) / `...` / ${...},等于没防住。
            const terminals = [
              { cmd: 'gnome-terminal', args: ['--working-directory', directoryPath] },
              { cmd: 'konsole', args: ['--workdir', directoryPath] },
              { cmd: 'xterm', args: ['-e', 'bash', '-c', `cd ${shQuote(directoryPath)} && exec $SHELL`] },
            ];

            // 用 spawn 探测命令存在(不走 shell)
            let terminalFound = null;
            for (const terminal of terminals) {
              try {
                const probe = await new Promise((resolve) => {
                  const p = spawn('sh', ['-c', `command -v ${terminal.cmd}`], { stdio: 'ignore' });
                  p.on('exit', (code) => resolve(code === 0));
                  p.on('error', () => resolve(false));
                });
                if (probe) {
                  terminalFound = terminal;
                  break;
                }
              } catch (e) {
                continue;
              }
            }

            if (!terminalFound) {
              return res.status(400).json({
                success: false,
                error: '未找到可用的终端模拟器'
              });
            }
            command = terminalFound.cmd;
            args = terminalFound.args;
            break;
          }
          default:
            return res.status(400).json({
              success: false,
              error: `不支持的操作系统: ${platform}`
            });
        }

        // 执行命令打开终端
        spawn(command, args, {
          detached: true,
          stdio: 'ignore'
        }).unref();

        res.json({
          success: true,
          message: '已在终端中打开目录'
        });
      } catch (error) {
        res.status(400).json({
          success: false,
          error: `无法打开终端 "${directoryPath}": ${error.message}`
        });
      }
    } catch (error) {
      res.status(500).json({
        success: false,
        error: error.message
      });
    }
    }));

  // 新开 cmd 标签并在目标路径执行 g ui(SEC-INJ-4 修复)
  app.post('/api/open-new-tab-gui', asyncRoute(async (req, res) => {
    try {
      const directoryPath = path.resolve(String(req.body.path || process.cwd()));

      try {
        await fs.access(directoryPath);

        const platform = os.platform();

        // 新开的标签页是独立实例，不应继承父进程的 PORT 环境变量。
        // 否则子进程会从父进程的固定端口开始顺序扫描，逐个碰撞已占用端口。
        // 剥离 PORT 后，子进程走 resolveStartPort() 的随机端口策略。
        const childEnv = { ...process.env };
        delete childEnv.PORT;

        if (platform === 'win32') {
          // Windows: 用 argv 数组启动 start "" /D path cmd /k g ui,
          // directoryPath 通过数组传入 - Node 自动按 Windows CreateProcess
          // 要求转义,无需手写 replace
          spawn('cmd', ['/c', 'start', '', '/D', directoryPath, 'cmd', '/k', 'g', 'ui'], {
            detached: true,
            stdio: 'ignore',
            windowsHide: false,
            env: childEnv,
          }).unref();
        } else if (platform === 'darwin') {
          spawn('open', ['-a', 'Terminal', directoryPath], {
            detached: true,
            stdio: 'ignore',
            env: childEnv,
          }).unref();
        } else {
          // Linux fallback: gnome-terminal 直接接 --working-directory,
          // 内部命令(g ui; exec bash)作为 bash 的独立 argv 元素
          spawn('gnome-terminal', [
            '--working-directory', directoryPath,
            '--', 'bash', '-c', 'g ui; exec bash',
          ], {
            detached: true,
            stdio: 'ignore',
            env: childEnv,
          }).unref();
        }

        res.json({ success: true });
      } catch (error) {
        // 注意别把 ${error.message} 写成字符串字面量 —— 之前这里多包了一层引号，
        // 用户看到的就是"无法打开: ${error.message}"这种原文
        res.status(400).json({ success: false, error: `无法在 "${directoryPath}" 中启动 g ui: ${error.message}` });
      }
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
    }));

  // 后台静默启动目标目录的 Git 面板（无 cmd 黑窗），就绪后返回 url 给前端新开标签页。
  // 放在 registerFsRoutes 内：hub 角色不经过 projectOnly 过滤，可直接调用。
  registerOpenProjectGuiRoutes({ app });


  // ========== 文件锁定相关 API ==========

  // 获取锁定文件列表
  app.get('/api/locked-files', asyncRoute(async (req, res) => {
    try {
      const lockedFiles = await configManager.getLockedFiles();
      res.json({ success: true, lockedFiles });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
    }));

  // 锁定文件
  app.post('/api/lock-file', asyncRoute(async (req, res) => {
    try {
      const { filePath } = req.body;
      if (!filePath) {
        throw new HttpError(400, '缺少文件路径参数');
      }
      
      const result = await configManager.lockFile(filePath);
      res.json({ success: true, locked: result });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
    }));

  // 解锁文件
  app.post('/api/unlock-file', asyncRoute(async (req, res) => {
    try {
      const { filePath } = req.body;
      if (!filePath) {
        throw new HttpError(400, '缺少文件路径参数');
      }
      
      const result = await configManager.unlockFile(filePath);
      res.json({ success: true, unlocked: result });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
    }));

  // 检查文件是否锁定
  app.post('/api/check-file-lock', asyncRoute(async (req, res) => {
    try {
      const { filePath } = req.body;
      if (!filePath) {
        throw new HttpError(400, '缺少文件路径参数');
      }
      
      const isLocked = await configManager.isFileLocked(filePath);
      res.json({ success: true, isLocked });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
    }));

  // ── 编辑器：读取文件内容 ────────────────────────────────────────
  app.get('/api/editor/file', asyncRoute(async (req, res) => {
    try {
      const filePath = req.query.path;
      if (!filePath) throw new HttpError(400, '缺少 path 参数');
      const safe = await safePathInProject(filePath);
      if (!safe) throw new HttpError(403, '禁止访问工作目录以外的文件');
      const resolved = safe.safePath;
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) throw new HttpError(400, '目标不是文件');
      // meta=1：只回答"盘上这份还是不是客户端手上那份"，不回正文。
      // 文件空间在窗口重新聚焦 / 切标签 / 切回本视图时用它做一次廉价比对 ——
      // 一个 stat 就够，不必每个来回都重读整个文件（大文件尤其明显）。
      if (req.query.meta === '1') {
        return res.json({ success: true, mtimeMs: stat.mtimeMs, size: stat.size });
      }
      // 超过 2MB 不读取
      if (stat.size > 2 * 1024 * 1024) {
        return res.json({ success: false, error: '文件过大（> 2 MB），暂不支持在线编辑' });
      }
      const content = await fs.readFile(resolved, 'utf-8');
      // mtimeMs 随正文一起给：客户端拿它当"我手上这份对应盘上哪个版本"的基线
      res.json({ success: true, content, mtimeMs: stat.mtimeMs });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
    }));

  // ── 编辑器：读取原始文件（图片预览 / 音视频播放）────────────────────────
  // 图片走"整份读进内存"（最大 20 MB）；音视频必须走流 + Range：
  //   - <audio>/<video> 拖进度条时浏览器发 `Range: bytes=N-`，回不了 206 就没法 seek；
  //   - 一首无损 / 一段视频动辄上百 MB，整份读进内存既慢又容易被 20 MB 上限拒掉
  //     （以前点 mp3 会掉进"文件过大，暂不支持在线编辑"就是这条上限的连带）。
  app.get('/api/editor/raw', asyncRoute(async (req, res) => {
    try {
      const filePath = req.query.path;
      if (!filePath) return res.status(400).end();
      const safe = await safePathInProject(filePath);
      if (!safe) return res.status(403).end();
      const resolved = safe.safePath;
      const stat = await fs.stat(resolved);
      if (!stat.isFile()) return res.status(400).end();
      const ext = path.extname(resolved).toLowerCase().slice(1);
      const mimeMap = {
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg',
        gif: 'image/gif', webp: 'image/webp', ico: 'image/x-icon',
        svg: 'image/svg+xml', bmp: 'image/bmp', tiff: 'image/tiff',
        // 音视频：MIME 必须给对，否则浏览器把它当 octet-stream 直接不播
        mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
        m4a: 'audio/mp4', aac: 'audio/aac', flac: 'audio/flac', opus: 'audio/opus',
        weba: 'audio/webm',
        mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', ogv: 'video/ogg',
        mov: 'video/quicktime', mkv: 'video/x-matroska', avi: 'video/x-msvideo',
      };
      const mime = mimeMap[ext] || 'application/octet-stream';
      const isMedia = mime.startsWith('audio/') || mime.startsWith('video/');

      if (!isMedia) {
        if (stat.size > 20 * 1024 * 1024) return res.status(413).end();
        const content = await fs.readFile(resolved);
        res.setHeader('Content-Type', mime);
        res.setHeader('Cache-Control', 'no-store');
        res.send(content);
        return;
      }

      const size = stat.size;
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('Accept-Ranges', 'bytes');

      // 只接受单段 `bytes=a-b` / `bytes=a-` / `bytes=-n`；多段（逗号）按整份返回，
      // 浏览器对音视频只会发单段，没必要为多段写 multipart。
      const rangeHeader = String(req.headers.range || '').trim();
      const m = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
      let start = 0;
      let end = size - 1;
      let partial = false;
      if (m && (m[1] !== '' || m[2] !== '')) {
        if (m[1] === '') {
          // 后缀区间：最后 n 字节
          const len = Math.min(Number(m[2]) || 0, size);
          start = size - len;
        } else {
          start = Number(m[1]);
          if (m[2] !== '') end = Math.min(Number(m[2]), size - 1);
        }
        if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= size) {
          res.status(416);
          res.setHeader('Content-Range', `bytes */${size}`);
          return res.end();
        }
        partial = true;
      }

      const length = end - start + 1;
      res.status(partial ? 206 : 200);
      res.setHeader('Content-Length', String(length));
      if (partial) res.setHeader('Content-Range', `bytes ${start}-${end}/${size}`);
      // 空文件：没有可读区间，直接收尾（createReadStream(start>end) 会抛）
      if (length <= 0) return res.end();
      const stream = createReadStream(resolved, { start, end });
      stream.on('error', () => res.destroy());
      stream.pipe(res);
    } catch (error) {
      res.status(500).end();
    }
    }));

  // ── Office 文件预览：工作区文件或 Git 版本统一转换为 PDF ───────────────
  // 预览接口直接返回 PDF，前端可用 iframe/PDF.js 展示；不把 Office ZIP/XML
  // 当作 UTF-8 文本读取，避免二进制损坏。Git revision 仅接受常见安全格式。
  app.get('/api/office/preview', asyncRoute(async (req, res) => {
    const filePath = String(req.query.file || '');
    const source = String(req.query.source || 'worktree');
    const rev = String(req.query.rev || '');
    const side = String(req.query.side || 'new');
    if (!filePath) throw new HttpError(400, '缺少 file 参数');
    if (!['worktree', 'git'].includes(source)) throw new HttpError(400, '非法的 Office 预览来源');
    if (!isOfficeFile(filePath)) throw new HttpError(415, '当前文件不是支持的 Office 类型');

    const safe = await safePathInProject(filePath);
    if (!safe) throw new HttpError(403, '禁止访问工作目录以外的文件');
    const relPath = path.relative(getCurrentProjectPath() || process.cwd(), safe.safePath).replace(/\\/g, '/');
    let buffer;
    let cacheKey;
    if (source === 'git') {
      if (!/^[0-9a-f]{7,64}$/i.test(rev) || !['old', 'new'].includes(side)) {
        throw new HttpError(400, '非法的 Git 版本参数');
      }
      const target = side === 'old' ? `${rev}^` : rev;
      const spec = `${target}:${relPath}`;
      const result = await execGitCommand(['show', spec], { encoding: 'buffer', log: false, maxBuffer: 60 * 1024 * 1024 });
      buffer = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '');
      cacheKey = `git:${target}:${relPath}`;
    } else {
      const stat = await fs.stat(safe.safePath);
      if (!stat.isFile()) throw new HttpError(400, '目标不是文件');
      if (stat.size > 50 * 1024 * 1024) throw new HttpError(413, 'Office 文件过大（最大 50 MB）');
      buffer = await fs.readFile(safe.safePath);
      cacheKey = `worktree:${safe.safePath}:${stat.size}:${stat.mtimeMs}`;
    }

    const result = await convertOfficeToPdf({ buffer, filePath, cacheKey });
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `inline; filename="${path.basename(filePath)}.pdf"`);
    res.setHeader('Cache-Control', 'no-store');
    res.send(result.buffer);
  }));

  // ── Office 原始二进制：供 vue-office 在浏览器内解析 ─────────────────────
  app.get('/api/office/raw', asyncRoute(async (req, res) => {
    const filePath = String(req.query.file || '');
    const source = String(req.query.source || 'worktree');
    const rev = String(req.query.rev || '');
    const side = String(req.query.side || 'new');
    if (!filePath) throw new HttpError(400, '缺少 file 参数');
    if (!['worktree', 'git'].includes(source)) throw new HttpError(400, '非法的 Office 文件来源');
    if (!isOfficeFile(filePath)) throw new HttpError(415, '当前文件不是支持的 Office 类型');

    const safe = await safePathInProject(filePath);
    if (!safe) throw new HttpError(403, '禁止访问工作目录以外的文件');
    let content;
    if (source === 'git') {
      if (!/^[0-9a-f]{7,64}$/i.test(rev) || !['old', 'new'].includes(side)) {
        throw new HttpError(400, '非法的 Git 版本参数');
      }
      const target = side === 'old' ? `${rev}^` : rev;
      const relPath = path.relative(getCurrentProjectPath() || process.cwd(), safe.safePath).replace(/\\/g, '/');
      const result = await execGitCommand(['show', `${target}:${relPath}`], {
        encoding: 'buffer', log: false, maxBuffer: 60 * 1024 * 1024,
      });
      content = Buffer.isBuffer(result.stdout) ? result.stdout : Buffer.from(result.stdout || '');
    } else {
      const stat = await fs.stat(safe.safePath);
      if (!stat.isFile()) throw new HttpError(400, '目标不是文件');
      if (stat.size > 50 * 1024 * 1024) throw new HttpError(413, 'Office 文件过大（最大 50 MB）');
      content = await fs.readFile(safe.safePath);
    }
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', content.length);
    res.setHeader('Cache-Control', 'no-store');
    res.send(content);
  }));

  // ── 编辑器：写入文件内容 ────────────────────────────────────────
  app.put('/api/editor/file', express.json(), async (req, res) => {
    try {
      const { path: filePath, content } = req.body;
      if (!filePath || content === undefined) {
        throw new HttpError(400, '缺少 path 或 content 参数');
      }
      const safe = await safePathInProject(filePath);
      if (!safe) throw new HttpError(403, '禁止写入工作目录以外的文件');
      await fs.writeFile(safe.safePath, content, 'utf-8');
      // 回写后的 mtime 一并返回：客户端据此推进自己那份比对基线。
      // 不给的话，下一次聚焦同步会把"自己刚保存的这一笔"误判成外部改动而重载一遍。
      const after = await fs.stat(safe.safePath);
      res.json({ success: true, mtimeMs: after.mtimeMs });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：新建文件 ───────────────────────────────────────────
  app.post('/api/editor/file', express.json(), async (req, res) => {
    try {
      const { path: filePath } = req.body;
      if (!filePath) throw new HttpError(400, '缺少 path 参数');
      const safe = await safePathInProject(filePath);
      if (!safe) throw new HttpError(403, '禁止在工作目录以外创建文件');
      const resolved = safe.safePath;
      // 如果已存在则拒绝
      try {
        await fs.access(resolved);
        throw new HttpError(409, '文件已存在');
      } catch { /* 不存在，继续 */ }
      await fs.mkdir(path.dirname(resolved), { recursive: true });
      await fs.writeFile(resolved, '', 'utf-8');
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：新建文件夹 ─────────────────────────────────────────
  app.post('/api/editor/directory', express.json(), async (req, res) => {
    try {
      const { path: dirPath } = req.body;
      if (!dirPath) throw new HttpError(400, '缺少 path 参数');
      const safe = await safePathInProject(dirPath);
      if (!safe) throw new HttpError(403, '禁止在工作目录以外创建目录');
      const resolved = safe.safePath;
      try {
        await fs.access(resolved);
        throw new HttpError(409, '目录已存在');
      } catch { /* 不存在，继续 */ }
      await fs.mkdir(resolved, { recursive: true });
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：删除文件或文件夹 ───────────────────────────────────
  app.delete('/api/editor/entry', express.json(), async (req, res) => {
    try {
      const filePath = req.query.path;
      if (!filePath) throw new HttpError(400, '缺少 path 参数');
      const safe = await safePathInProject(filePath);
      if (!safe) throw new HttpError(403, '禁止删除工作目录以外的内容');
      const resolved = safe.safePath;
      const stat = await fs.stat(resolved);
      if (stat.isDirectory()) {
        await fs.rm(resolved, { recursive: true, force: true });
      } else {
        await fs.unlink(resolved);
      }
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：重命名文件或文件夹 ────────────────────────────────
  app.put('/api/editor/rename', express.json(), async (req, res) => {
    try {
      const { oldPath, newPath } = req.body;
      if (!oldPath || !newPath) throw new HttpError(400, '缺少参数');
      const safeOld = await safePathInProject(oldPath)
      const safeNew = await safePathInProject(newPath)
      if (!safeOld || !safeNew) throw new HttpError(403, '禁止操作工作目录以外的内容');
      try {
        await fs.access(safeNew.safePath);
        throw new HttpError(409, '目标名称已存在');
      } catch { /* 不存在，继续 */ }
      await fs.rename(safeOld.safePath, safeNew.safePath);
      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：在系统文件管理器中打开 / 选中 ───────────────────
  // 行为：
  //   - 目录：直接用系统文件管理器打开
  //   - 文件：Windows / macOS 上在文件管理器中选中该文件；Linux 无标准接口，退化为打开所在目录
  app.post('/api/editor/reveal', express.json(), async (req, res) => {
    try {
      const targetPath = req.body?.path;
      if (!targetPath) throw new HttpError(400, '缺少 path 参数');

      const safe = await safePathInProject(targetPath);
      if (!safe) throw new HttpError(403, '禁止访问工作目录以外的内容');
      const resolved = safe.safePath;

      try {
        await fs.access(resolved);
      } catch {
        throw new HttpError(404, '目标不存在');
      }

      const stat = await fs.stat(resolved);
      const isDirectory = stat.isDirectory();

      const platform = process.platform;
      if (isDirectory) {
        await open(resolved, { wait: false });
      } else if (platform === 'win32') {
        // Windows: explorer.exe /select,<path>(逗号分隔,无双引号)
        // resolved 已通过 safePathInProject 校验,argv 数组传入防二次解释
        spawn('explorer.exe', ['/select,', resolved], { detached: true, stdio: 'ignore' }).unref();
      } else if (platform === 'darwin') {
        // macOS: open -R "<path>" 在 Finder 中选中
        spawn('open', ['-R', resolved], { detached: true, stdio: 'ignore' }).unref();
      } else {
        // Linux / 其它: 没有统一标准，打开所在目录
        await open(path.dirname(resolved), { wait: false });
      }

      res.json({ success: true });
    } catch (error) {
      res.status(500).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：用 VSCode 打开文件/目录 ─────────────────────────
  // 行为：spawn `code` / `code.cmd` (argv 数组,无 shell 解释)
  // - Windows: VSCode 安装时会把 bin 目录加到 PATH,bin/code.cmd 直接 spawn 即可
  // - macOS / Linux: 直接 spawn `code`(CLI command)
  // 找不到 code 时返回 503 + 明确提示,而不是静默成功
  app.post('/api/editor/open-in-vscode', express.json(), async (req, res) => {
    try {
      const targetPath = req.body?.path;
      if (!targetPath) throw new HttpError(400, '缺少 path 参数');

      const safe = await safePathInProject(targetPath);
      if (!safe) throw new HttpError(403, '禁止访问工作目录以外的内容');
      const resolved = safe.safePath;

      try {
        await fs.access(resolved);
      } catch {
        throw new HttpError(404, '目标不存在');
      }

      const isWin = process.platform === 'win32';
      const candidates = isWin ? ['code.cmd', 'code'] : ['code'];
      let cli = null;
      for (const cmd of candidates) {
        try {
          const probe = isWin ? `where ${cmd}` : `which ${cmd}`;
          execSync(probe, { stdio: ['ignore', 'pipe', 'ignore'] });
          cli = cmd;
          break;
        } catch {
          // 找不到,试下一个候选
        }
      }
      if (!cli) {
        throw new HttpError(503, '未检测到 VSCode CLI (PATH 中找不到 code),请确认已安装 VSCode 并启用 "将 code 添加到 PATH"');
      }

      // Windows 上 spawn .cmd / .bat 必须 shell: true(Node 18+ 限制),否则 EINVAL
      // 路径已通过 safePathInProject 校验,argv 数组不会被再次 shell 展开
      const spawnOpts = { detached: true, stdio: 'ignore' };
      if (isWin) spawnOpts.shell = true;
      const child = spawn(cli, [resolved], spawnOpts);
      child.on('error', () => { /* 静默:已通过 PATH 探测,理论不会出错 */ });
      child.unref();

      res.json({ success: true });
    } catch (error) {
      const status = error?.status || 500;
      res.status(status).json({ success: false, error: error.message });
    }
  });

  // ── 编辑器：用系统浏览器打开文件(HTML)──────────────────────
  // 和上面的 VSCode 路线分工不同:HTML 的诉求是"看渲染结果",必须落到浏览器。
  // 不能图省事用 open(resolved) 走系统默认程序 —— .html 的默认关联完全可能
  // 是编辑器(装过 VSCode / 各种 IDE 后很常见),那样右键"用浏览器打开"就名不
  // 副实,还难排查。
  //
  // open 的 app: 'browser' 会先用 default-browser 解析系统默认浏览器(Windows
  // 读注册表 UserChoice、macOS 走 LaunchServices、Linux 走 xdg),再用它打开:
  //   - 命中 chrome / edge / firefox / brave 之一 → 直接在默认浏览器里开
  //   - 默认浏览器不在 open 的已知清单里        → open 抛错,退化为系统默认程序,
  //     至少不会静默失败(比"报错但什么都没发生"体验好)
  // 传文件路径而不是 http URL:file:// 下同目录的相对资源(样式 / 图片)能正常解析,
  // 不需要把整个工作目录再挂一个静态服务出去。
  app.post('/api/editor/open-in-browser', express.json(), async (req, res) => {
    try {
      const targetPath = req.body?.path;
      if (!targetPath) throw new HttpError(400, '缺少 path 参数');

      const safe = await safePathInProject(targetPath);
      if (!safe) throw new HttpError(403, '禁止访问工作目录以外的内容');
      const resolved = safe.safePath;

      try {
        await fs.access(resolved);
      } catch {
        throw new HttpError(404, '目标不存在');
      }
      const stat = await fs.stat(resolved);
      if (stat.isDirectory()) throw new HttpError(400, '只能对文件用浏览器打开');

      try {
        await open(resolved, { app: 'browser', wait: false });
      } catch {
        await open(resolved, { wait: false });
      }

      res.json({ success: true });
    } catch (error) {
      const status = error?.status || 500;
      res.status(status).json({ success: false, error: error.message });
    }
  });
}
