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
import logger from './utils/logger.js'
import { createServer } from 'http';
import { fileURLToPath } from 'url';
import path from 'path';
import { execGitCommand, getCommandHistory, addCommandToHistory, clearCommandHistory, registerSocketIO, execGitAddWithLockFilter, checkAndClearGitLock } from '../../utils/index.js';
import open from 'open';
import config from '../../config.js';
import chalk from 'chalk';
import fs from 'fs/promises';
import fsSync from 'fs';
import os from 'os';
import { Server } from 'socket.io';
import { spawn, exec } from 'child_process';
import iconv from 'iconv-lite';
import { createRequestLogger } from './middleware/requestLogger.js';
import { migrateDataDir } from '../../dataDirMigration.js';
import { createErrorHandler } from './middleware/errorHandler.js';
import { registerUiSocketHandlers } from './socket/registerUiSocketHandlers.js';
import { ensureSelf } from '../../peer/store.js';
import { setPeerLocalPort, applyPeerRuntime, stopPeerRuntime, getPeerPort } from './utils/peerRuntime.js';
import { setCloudRelayLocalPort, setCloudRelayVersionGetter, applyCloudRelayRuntime, stopCloudRelayRuntime } from './utils/cloudRelayRuntime.js';
import { registerExecRoutes } from './routes/exec.js';
import { registerTerminalRoutes } from './routes/terminal.js';
import { registerProcessRoutes } from './routes/process.js';
import { registerStatusRoutes } from './routes/status.js';
import { registerBranchStatusRoutes } from './routes/branchStatus.js';
import { registerConfigRoutes } from './routes/config.js';
import { registerGitRoutes } from './routes/git.js';
import { registerFsRoutes } from './routes/fs.js';
import { registerRecentDirectoriesSummaryRoutes } from './routes/recentDirectoriesAiSummary.js';
import { registerNpmRoutes } from './routes/npm.js';
import { registerProjectStartupAiRoutes } from './routes/projectStartupAi.js';
import { registerFileOpenRoutes } from './routes/fileOpen.js';
import { registerLocalReposRoutes } from './routes/localRepos.js';
import { registerExplorerContextMenuRoutes } from './routes/explorerContextMenu.js';
import { registerRemoteReposRoutes } from './routes/remoteRepos.js';
import { registerWorkbenchRoutes } from './routes/workbench.js';
import { registerGitOpsRoutes } from './routes/gitOps.js';
import { registerCodeRoutes } from './routes/code.js';
import { registerCodeAnalysisRoutes } from './routes/codeAnalysis.js';
import { registerInstancesRoutes } from './routes/instances.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerMonitorRoutes } from './routes/monitor.js';
import { registerMindmapRoutes } from './routes/mindmap.js';
import { registerMemoryRoutes } from './routes/memory.js';
import { registerMcpInstallRoutes } from './routes/mcpInstall.js';
import { registerPeerSettingsRoutes } from './routes/peerSettings.js';
import { registerCloudRelayRoutes } from './routes/cloudRelay.js';
import { registerAgentRoutes } from './routes/workbench/agentRoutes.js';
// 流式事件统一走 socket.io（替代前端 4 条常驻 SSE，避开 HTTP/1.1 六连接上限）
import { attachUiEventBridge } from './socket/uiEventBridge.js';
import { createWorkspaceSnapshotter } from './routes/aiContext/wiring.js';
// jobStore 只借两个读函数:让 MCP 能用**本进程内存**里的 job 表(完整输出),
// 而不是退回去读 live-jobs 的截尾快照或 parse 37MB 的 jobs.json。
import { mergedJobs, refreshJobsFromDisk } from './routes/workbench/jobStore.js';
// MCP 服务端（Streamable HTTP）：把本工具的各板块数据暴露给外部 Agent。
// 与 `g mcp`（stdio 入口）共用同一套工具定义与同一个协议内核，见 src/mcp/。
import { createMcpRouter } from '../../mcp/http.js';
import { createInstanceRegistry, getRegistryPath } from './utils/instanceRegistry.js';
import { notifyShutdown } from './utils/instanceShutdown.js';
import { createSavePortToFile } from './utils/createSavePortToFile.js';
import { createOriginGuard, createOriginCheckerFromEnv } from './middleware/originGuard.js';
import { startServerOnAvailablePort } from './utils/startServerOnAvailablePort.js';
import { resolveStartPort } from './utils/randomStartPort.js';
import { perfMark } from './utils/perfMark.js';
import { normalizeProjectPath } from './utils/pathGuard.js';
import { ensureHubRunning, HUB_DEFAULT_PORT } from './utils/ensureHub.js';
import { createFilePickerMiddleware } from 'local-file-picker';
import { createAiModelMiddleware } from 'ai-model-form';
import { registerAiModelConfigRoutes } from './routes/aiModelStore.js';

// peer 握手时报给对端的版本号（只用来在 CLI/工具输出里区分"对面是谁"）。
// 从模块自身位置往上找 package.json，不受 cwd 影响 —— 与 utils/aiEndpoint.js 同一手法。
const PKG_VERSION = (() => {
  try {
    return JSON.parse(fsSync.readFileSync(new URL('../../../package.json', import.meta.url), 'utf8')).version || '';
  } catch {
    return '';
  }
})();

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const configManager = config; // 确保 configManager 可用
// 存储正在运行的进程（用于停止功能）
const runningProcesses = new Map(); // key: processId, value: { childProcess, command, startTime }
let processIdCounter = 0;

const terminalSessions = new Map(); // key: terminalSessionId, value: { id, command, workingDirectory, pid, createdAt, lastStartedAt }
let terminalSessionIdCounter = 0;

/**
 * 终止并等待单个子进程退出
 * @param {import('child_process').ChildProcess} child
 * @param {number} timeoutMs 等待 SIGTERM 生效的最大时间,超时后发 SIGKILL
 * @returns {Promise<void>}
 */
function killChildProcess(child, timeoutMs = 3000) {
  return new Promise((resolve) => {
    if (!child || (child.exitCode !== null && child.exitCode !== undefined)) {
      return resolve();
    }
    let done = false;
    // 先声明再赋值:child.kill 同步抛错时 finish() 会立刻执行,
    // 若 timer 还是后声明的 const,clearTimeout(timer) 会踩 TDZ 抛 ReferenceError。
    let timer = null;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.removeListener('exit', finish);
      resolve();
    };
    child.once('exit', finish);
    try {
      // SIGTERM 优雅退出,被 Node 在 Windows 上转 TerminateProcess
      child.kill('SIGTERM');
    } catch (_) {
      finish();
      return;
    }
    // 超时未退就 SIGKILL 强杀
    timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch (_) {}
      // 给 SIGKILL 200ms 兜底,再不退也不等了
      setTimeout(finish, 200);
    }, timeoutMs);
  });
}

/**
 * 并行终止 runningProcesses 内所有子进程,总等待时间不超过 timeoutMs。
 * 防止 SIGINT/SIGTERM 关闭 server 时,正在跑的 claude/npm/git 子进程变孤儿。
 *
 * 注意:返回值是"尝试终止的进程数",不等于"已实际退出数"。内部用
 * Promise.race 卡总时长,timeoutMs 到了就返回,此时可能仍有子进程
 * 处于 SIGTERM → exit 的过渡中(尤其 Windows 上 TerminateProcess 是
 * 异步的)。调用方日志应使用"已尝试终止"措辞,避免排查孤儿进程时被误导。
 *
 * @param {number} timeoutMs
 * @returns {Promise<number>} 被尝试终止的进程数(entries.length)
 */
async function drainRunningProcesses(timeoutMs = 5000) {
  const entries = Array.from(runningProcesses.entries());
  if (entries.length === 0) return 0;
  // 先并行发 SIGTERM,再并行等;整批用 Promise.race 卡最大时长
  const killPromises = entries.map(([, info]) => killChildProcess(info.childProcess, timeoutMs).catch(() => {}));
  await Promise.race([
    Promise.all(killPromises),
    new Promise((r) => setTimeout(r, timeoutMs))
  ]);
  return entries.length;
}

// 全局错误处理 — 幂等,只允许进入 fatalExit 一次
let _fatalExitInProgress = false;

/**
 * 注册 process.on('uncaughtException') / unhandledRejection 处理器
 *
 * 触发时的清理链路(防止留下孤儿子进程 / 假死 registry / 端口文件残留):
 *   1) drainRunningProcesses(3s) — 并行 SIGTERM 杀掉所有 claude/npm/git 子进程
 *   2) instanceRegistry.unregister — 把自己从实例表里摘掉
 *   3) setTimeout 250ms 退 — 给 logger/console 一点时间把日志刷盘
 *
 * @param {Object} opts
 * @param {ReturnType<typeof createInstanceRegistry>} opts.instanceRegistry
 */
function setupGlobalErrorHandlers({ instanceRegistry }) {
  // 幂等:多个错误同时触发时只走一次清理,避免清理动作自身再次触发 fatalExit
  const fatalExit = async (reason, err) => {
    if (_fatalExitInProgress) return;
    _fatalExitInProgress = true;
    try {
      logger.error(`[FATAL] ${reason}: ${err?.message || err}`);
      if (err?.stack) logger.error(err.stack);
    } catch (_) { /* logger 自身炸了,放弃 */ }
    // 1) 杀光所有子进程
    try {
      const killed = await drainRunningProcesses(3000);
      if (killed > 0) logger.warn(`[FATAL] 已尝试终止 ${killed} 个运行中的子进程`);
    } catch (_) {}
    // 2) 反注册实例
    if (instanceRegistry) {
      try { await instanceRegistry.unregister(process.pid); } catch (_) {}
    }
    // 3) 给 OS 250ms 刷盘日志,然后非 0 退出
    setTimeout(() => process.exit(1), 250);
  };

  process.on('uncaughtException', (err, origin) => {
    // 同步处理路径:直接调 fatalExit,内部 await 会进入 microtask
    fatalExit(`uncaughtException (${origin || 'uncaught'})`, err);
  });
  process.on('unhandledRejection', (reason) => {
    fatalExit('unhandledRejection', reason instanceof Error ? reason : new Error(String(reason)));
  });
}

// 分支状态缓存
let branchStatusCache = {
  currentBranch: null,
  upstreamBranch: null,
  lastUpdate: 0,
  cacheTimeout: 5000 // 5秒缓存
};

// 推送状态标记 - 用于优化推送后的分支状态查询
let recentPushStatus = {
  justPushed: false,
  pushTime: 0,
  validDuration: 10000 // 推送后10秒内认为分支状态是同步的
};

const showConsole = true;
async function startUIServer(noOpen = false, savePort = false, options = {}) {
  // 运行角色：
  //   project（默认）—— 项目窗口，只挂 Git / 控制台 / 文件空间 三个板块
  //   hub           —— 跨机器的常驻节点，只挂工作台 / 项目管理 / 系统监控 / 思维导图
  //   full          —— 旧行为（7 个板块都在），留一个逃生口，免得谁被这次拆分卡住
  //
  // 为什么项目级和公共级要分进程：项目级路由（exec / terminal / fs / git）**隐式吃
  // process.cwd()**，同一个进程只可能服务一个项目；而公共板块的数据都是整机级的。
  // 分开之后 hub 能长驻一个固定端口，项目窗口随用随开。
  const role = options.role === 'hub' ? 'hub' : (options.role === 'full' ? 'full' : 'project');
  const isHub = role === 'hub';
  const fixedPort = Number.isInteger(options.port) && options.port > 0 ? options.port : null;

  /**
   * 包装注册函数：hub 角色下跳过。
   *
   * 只用在**执行面**那三条（run 命令 / 开终端 / 杀进程）上 —— 它们才是"以
   * process.cwd() 为靶子的动作"，而 hub 没有"当前项目"这个概念。
   *
   * 为什么其余项目级路由照旧注册：整个前端是按"单进程单 cwd"写的，顶栏目录胶囊、
   * 配置分片、分支状态都靠 /api/current_directory + /api/status 这类**读**接口
   * bootstrap；hub 里把它们掐掉只会换来一堆 404，却挡不住任何真正的风险
   * （主服务本来就只听 127.0.0.1）。
   */
  const projectOnly = (register) => (...args) => {
    if (isHub) return;
    register(...args);
  };
  // 数据目录布局迁移:把散在主目录的历史文件收进 ~/.zen-gitsync/(见 src/paths.js)。
  // 必须早于任何数据读写 —— 尤其是下面的实例注册表(它要读 instances/ 目录)。
  // 幂等 + 永不抛错,失败只是"这轮没搬成",下次启动重试。
  const migrationReport = await migrateDataDir();
  if (migrationReport.moved.length || migrationReport.cleaned.length) {
    logger.info(`[dataDirMigration] 搬移 ${migrationReport.moved.length} 项、留档 ${migrationReport.cleaned.length} 项`);
  }

  const app = express();

  // ── 实时接口一律不许缓存 ──────────────────────────────────────────────────
  //
  // 关掉 res.json/res.send 的 ETag：Express 默认是 weak ETag，于是同一个 URL 第二次
  // 请求带上 If-None-Match 时它会回 **304 + 空 body**。浏览器正常情况下会拿缓存副本
  // 合成 200，但只要本地没有副本（清过缓存、DevTools 关了缓存、或中间有安全软件/
  // 代理在转），fetch 拿到的就是 `status: 304` + 0 字节 —— 前端 `res.json()` 直接抛
  // 「Unexpected end of JSON input」，表现成"会话列表出不来"。
  // 实测（2026-11-02，用户另一台机器报障）：GET /api/agent/sessions 带 If-None-Match
  // → 304、响应体 0 字节；无条件请求 → 200、11870 字节。
  //
  // 本地服务省这点带宽没有意义。注意 serve-static 的 etag 是**独立选项**（默认 true），
  // 前端构建产物照常带 ETag —— 那边确实该缓存，不受这行影响。
  app.set('etag', false);

  // 再补一层 Cache-Control：ETag 关掉只解决"我们主动回 304"，挡不住浏览器按启发式
  // 规则自己存一份、或企业代理/杀软网关在中间留副本。静态资源不走 /api，不受影响。
  app.use('/api', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-store');
    next();
  });

  const httpServer = createServer(app);

  // ─────────────────────────────────────────────────────────────────────────────
  // Origin 收紧(Socket.IO + HTTP 共用同一套判定,见 middleware/originGuard.js)
  //
  // 默认 Socket.IO 接受任意 origin,跨域页面也能连上 → CSRF / 跨站攻击面
  // 暴露给恶意页面。这里只允许同源 + 127.0.0.1 / localhost。
  // 用环境变量 ZEN_ALLOWED_ORIGINS 可以追加自定义来源(逗号分隔),
  // CI / 远程调试场景用。
  // ─────────────────────────────────────────────────────────────────────────────
  const isOriginAllowed = createOriginCheckerFromEnv()

  const io = new Server(httpServer, {
    cors: {
      origin: (origin, cb) => {
        if (isOriginAllowed(origin)) return cb(null, true);
        logger.warn(`[Socket.IO] 拒绝跨域 origin: ${origin}`);
        return cb(new Error('Origin not allowed'), false);
      },
      methods: ['GET', 'POST'],
      credentials: false,
    },
  });
  if (showConsole) logger.info(`创建服务成功`)
  perfMark('express app + socket.io 创建完成')

  // 获取当前项目的唯一标识（使用工作目录路径）
  // 需要在切换目录时更新，故使用 let
  let currentProjectPath = normalizeProjectPath(process.cwd());
  let projectRoomId = `project:${currentProjectPath.replace(/[\\/:\s]/g, '_')}`;
  
  console.log(chalk.blue(`项目房间ID: ${projectRoomId}`));
  console.log(chalk.blue(`项目路径: ${currentProjectPath}`));
  
  // 注册Socket.io实例，用于命令历史通知
  registerSocketIO(io);

  // 构建实例注册表（用于跨进程共享"当前运行中的 GUI"信息）
  // 8b725c5c 起改为"每实例一个文件"目录方案:register/heartbeat/unregister
  // 只读写 *自己* 的 <pid>.json,跨进程并发永不互相覆盖。路径用 instanceRegistry
  // 暴露的 getRegistryPath() 统一,避免再次出现"硬编码 .json 路径传给目录方案"
  // 这种错配(8b725c5c 漏改 server/index.js 导致的 ENOTDIR scandir 报错)。
  const instanceRegistry = createInstanceRegistry({
    fs,
    path,
    os,
    registryPath: getRegistryPath()
  });

  // 注册全局错误处理器:任意未捕获异常/拒绝都会触发 fatalExit,
  // 走 drainRunningProcesses + unregister + 延迟 250ms 退出的链路。
  // 在 instanceRegistry 创建之后立即注册,这样后续 route 注册阶段抛出
  // 也能被同一个处理器捕获(否则会无声崩,留下子进程孤儿与 .port 残留)。
  setupGlobalErrorHandlers({ instanceRegistry });

  // 智能体聊天允许携带 base64 图片,该路由单独放宽 JSON body 上限;
  // 必须在全局 express.json() 之前注册(body-parser 解析后会置 req._body,全局中间件自动跳过)
  app.use('/api/agent/chat', express.json({ limit: '50mb' }));

  // 添加全局中间件来解析JSON请求体
  app.use(express.json());

  // 跨站请求守卫:放在 body 解析之后、业务路由之前。
  // 服务没有认证层,恶意页面只要能把请求打进来就是全权限(命令执行 / 写文件 /
  // 打开任意文件)。监听已收敛到 127.0.0.1,剩下的主要入口就是本机浏览器里的
  // 跨站 fetch 与 DNS rebinding,按 Origin 挡这一道成本最低。
  app.use(createOriginGuard());

  // 两个 git 检测并行发起(Windows 上每个 git spawn ~180-200ms,串行要 ~380ms):
  // show-toplevel 供下面"记录最近目录"立即 await;is-inside-work-tree 供路由注册后
  // 的 isGitRepo 判定使用,让它在路由注册期间后台完成,此处不 await。
  // 两个都静默(log:false):非仓库目录下失败是预期路径,下面有各自的降级处理,
  // 不值得为它往启动日志里打报错框。
  const gitToplevelP = execGitCommand(['rev-parse', '--show-toplevel'], { log: false })
    .catch(() => null);
  const gitRepoCheckP = execGitCommand(['rev-parse', '--is-inside-work-tree'], { log: false })
    .then(({ stdout }) => ({ isRepo: stdout.trim() === 'true', failed: false }))
    .catch(() => ({ isRepo: false, failed: true }));

  // 记录最近打开的目录（优先 Git 根目录，其次当前工作目录）
  try {
    let dirPath = process.cwd();
    try {
      const result = await gitToplevelP;
      const root = result?.stdout?.trim();
      if (root) dirPath = root;
    } catch (_) {
      // 非Git仓库或命令失败，使用 CWD 即可
    }
    if (showConsole) logger.info(`记录最近打开目录: ${dirPath}`)
    await configManager.saveRecentDirectory(dirPath);
  } catch (e) {
    console.warn(chalk.yellow(`记录最近目录失败: ${e?.message || e}`));
  }
  
  // 添加请求日志中间件
  app.use(createRequestLogger({ chalk }));

  // 静态文件服务
  app.use(express.static(path.join(__dirname, '../public')));
  perfMark('中间件 + 静态目录挂载完成,开始注册路由')

  // 项目级路由统一在调用点套 projectOnly()：hub 角色下一个都不注册 ——
  // 它们全部以 process.cwd() 为隐含上下文（命令在哪跑、文件在哪改、git 读谁），
  // 与其在 handler 里到处判角色，不如让这些端点根本不存在（攻击面也一并消失）。
  projectOnly(registerExecRoutes)({
    app,
    execGitCommand,
    addCommandToHistory,
    getCurrentProjectPath: () => currentProjectPath,
    // 用 pre-increment 从 1 起,避免首进程拿到 id=0（0 在 `if (processId)` 这类真值检查里会被吞）
    nextProcessId: () => ++processIdCounter,
    runningProcesses
  });

  registerCodeRoutes({
    app
  });

  projectOnly(registerTerminalRoutes)({
    app,
    getCurrentProjectPath: () => currentProjectPath,
    nextTerminalSessionId: () => terminalSessionIdCounter++,
    terminalSessions
  });

  projectOnly(registerProcessRoutes)({
    app,
    runningProcesses,
  });

  // API路由
  // 移除了 /api/status 端点，因为前端只使用 porcelain 格式
  registerStatusRoutes({
    app,
    getCommandHistory,
    execGitCommand
  });
  
  registerBranchStatusRoutes({
    app,
    execGitCommand,
    getIsGitRepo: () => isGitRepo,
    getBranchStatusCache: () => branchStatusCache,
    setBranchStatusCache: (v) => { branchStatusCache = v; },
    getRecentPushStatus: () => recentPushStatus,
    setRecentPushStatus: (v) => {
      recentPushStatus = v;
      // push 成功后分支名缓存也必须失效（上游可能刚建立/改名），
      // 只清 branchStatusCache，保留这次 push 的 recentPushStatus 标记
      if (v?.justPushed) resetBranchStatusCache();
    }
  });

  // 清除分支缓存的函数（在分支切换 / 切换目录 / 推送等改变分支状态的操作后调用）
  function resetBranchStatusCache() {
    // 清除5秒分支状态缓存
    branchStatusCache = {
      currentBranch: null,
      upstreamBranch: null,
      lastUpdate: 0,
      cacheTimeout: 5000
    };
  }

  function clearBranchCache() {
    logger.info('清除分支缓存');
    resetBranchStatusCache();
    // 清除推送状态标记
    recentPushStatus = {
      justPushed: false,
      pushTime: 0,
      validDuration: 10000
    };
  }

  registerGitRoutes({
    app,
    execGitCommand,
    clearBranchCache
  });

  registerFsRoutes({
    app,
    execGitCommand,
    configManager,
    io,
    getCurrentProjectPath: () => currentProjectPath,
    setCurrentProjectPath: (v) => {
      currentProjectPath = v;
      // 切换项目/目录后旧仓库的分支名缓存与推送标记必须失效，否则会串到新仓库
      clearBranchCache();
      // project 切换后清掉 _lastBroadcastedPorcelain 缓存,
      // 否则两个 project 都是 clean 时(porcelain 都是 '')会误判
      // 内容未变 → 漏推新 projectPath
      _lastBroadcastedPorcelain = null;
    },
    getProjectRoomId: () => projectRoomId,
    setProjectRoomId: (v) => { projectRoomId = v; },
    setIsGitRepo: (v) => { isGitRepo = v; }
  });

  // 「最近项目 / 常用目录」的 AI 状态解读(SSE)。与上面的 recent_directories
  // 家族同一份数据源,只是多走一次模型,所以拆成独立模块。
  registerRecentDirectoriesSummaryRoutes({
    app,
    configManager
  });

  registerConfigRoutes({
    app,
    configManager,
    execGitCommand,
    getCurrentProjectPath: () => currentProjectPath
  });

  registerNpmRoutes({
    app,
    getCurrentProjectPath: () => currentProjectPath,
    httpServer,
    stopPeer: () => stopPeerRuntime().catch(() => {}),
    startPeer: (port) => startPeerIfEnabled(port).catch(() => {})
  });

  // 「AI 启动建议」面板(Git 视图左栏,NPM 脚本面板上方):
  // 扫出项目事实交默认模型,换回一份有序、可直接点启动的清单
  registerProjectStartupAiRoutes({
    app,
    configManager,
    getCurrentProjectPath: () => currentProjectPath
  });

  registerFileOpenRoutes({
    app
  });

  // 远程托管平台仓库列表(GitHub / Gitee 两个 Tab 的数据源)
  registerRemoteReposRoutes({ app });

  // 本机 Git 仓库清单 —— 仓库卡片上「已克隆」徽标的判据(全盘扫描 + 落盘缓存)
  registerLocalReposRoutes({ app });

  // 资源管理器右键菜单(设置 → 通用设置 → 系统集成 的按钮,写 HKCU 注册表)
  registerExplorerContextMenuRoutes({ app });

  // 工作区状态快照生成器：**整个进程只建这一个实例**，往下注入给两条链路 ——
  //   · registerWorkbenchRoutes：多项目编排台派发任务时的「运行环境上下文」（读 tasks 板块）
  //   · registerAgentRoutes    ：智能体页对话的注入块（读全部七个板块）
  // 建两个实例就会各自缓存一份：TTL 不同步、刷新翻倍，还会出现"编排台看到的看板"
  // 与"g ai 看到的看板"新旧不一致。所以先在这里建好，再注入下去。
  const aiContextSnapshotter = createWorkspaceSnapshotter({
    configManager,
    getCurrentProjectPath: () => currentProjectPath,
  });

  registerWorkbenchRoutes({
    app,
    getCurrentProjectPath: () => currentProjectPath,
    getProjectRoomId: () => projectRoomId,
    io,
    configManager,
    getAiContextSnapshotter: () => aiContextSnapshotter
  });

  // local-file-picker 中间件，提供 /api/fs/* 文件浏览路由。
  // hub 也必须挂：公共板块里的「远程仓库 → 克隆到文件夹」、项目管理添加项目、
  // 思维导图选目录都用 FilePicker，全走 /api/fs/*；只挂项目窗口会让 hub 里这些
  // 弹窗直接报「接口不存在: GET /api/fs/list」（2026-12-21 实测）。
  // 安全面不变：主服务仅监听 127.0.0.1，且前面已有 createOriginGuard。
  // 全局文件搜索（配置项 fileSearch）：autoIndex 让后台线程自动增量建索引（~/.file-picker-index.db），
  // 文件选择器全局搜索与 g ai 的 find_files 都查这份索引。indexRoots 未配置（空数组）时
  // 不传该键，让 local-file-picker 沿用自带的默认根目录策略（与 0.2.4 的缺省行为兼容）。
  {
    let fileSearchConfig = { autoIndex: true, indexRoots: [] };
    try {
      const loaded = await configManager.loadConfig();
      if (loaded?.fileSearch && typeof loaded.fileSearch === 'object') {
        fileSearchConfig = {
          autoIndex: loaded.fileSearch.autoIndex !== false,
          indexRoots: Array.isArray(loaded.fileSearch.indexRoots) ? loaded.fileSearch.indexRoots : [],
        };
      }
    } catch (err) {
      logger.warn?.(`[fileSearch] 读取配置失败，使用默认值: ${err?.message || err}`);
    }
    const filePickerOptions = { autoIndex: fileSearchConfig.autoIndex };
    if (fileSearchConfig.indexRoots.length > 0) {
      filePickerOptions.indexRoots = fileSearchConfig.indexRoots;
    }
    app.use('/api', createFilePickerMiddleware(filePickerOptions));
  }

  // ai-model-form 中间件：提供 /api/ai-model/* 路由（模型列表/服务商预设/测试）
  // 挂载顺序：先挂 config.json 适配层（SavedModelList 的模型 CRUD / 导入导出 / 额度），
  // 它只接管 /ai-model/models/* 与 /ai-model/test，其余路径 next() 给下面的包中间件。
  // 原因见 routes/aiModelStore.js 文件头：包中间件把已保存模型放内存，重启即丢，
  // 本仓库的真相源是 config.json 的 models[]。
  registerAiModelConfigRoutes({ app, configManager });
  app.use('/api', createAiModelMiddleware());

  registerCodeAnalysisRoutes({ app, configManager, getCurrentProjectPath: () => currentProjectPath });

  // 实例注册表 API：列出当前所有运行中的 GUI
  registerInstancesRoutes({
    app,
    registry: instanceRegistry,
    getCurrentInstanceId: () => process.pid
  });

  // 运行角色 + 版本：前端据此决定挂哪几个板块（hub 只挂公共的 4 个）。
  //
  // 为什么新开一个端点而不是塞进 /api/config：config 是**用户配置**，角色是**这次的
  // 启动参数**，两者生命周期不同；而且 config 会被设置面板整体回写，混进去容易误存。
  app.get('/api/app-role', (req, res) => {
    res.json({ success: true, role, version: PKG_VERSION });
  });

  // 健康探针：前端在「疑似服务端已退出」的确认窗口内轮询(带 pid，用于识别热重启)
  registerHealthRoutes({ app });

  // gitOps 里提交成功会改变领先/落后状态：提交后立刻清掉分支缓存与 push 快捷标记，
  // 否则推送后马上再提交，10 秒内仍会被"刚推送=已同步"的旧标记掩盖。
  const execGitOpsCommand = async (args, ...rest) => {
    const result = await execGitCommand(args, ...rest);
    if (Array.isArray(args) && args[0] === 'commit') clearBranchCache();
    return result;
  };

  registerGitOpsRoutes({
    app,
    execGitCommand: execGitOpsCommand,
    configManager,
    execGitAddWithLockFilter,
    addCommandToHistory,
    clearCommandHistory,
    checkAndClearGitLock,
    getIsGitRepo: () => isGitRepo,
    setIsGitRepo: (v) => { isGitRepo = v; },
    setRecentPushStatus: (v) => {
      recentPushStatus = v;
      // push 成功后分支名缓存也必须失效（上游可能刚建立/改名），
      // 只清 branchStatusCache，保留这次 push 的 recentPushStatus 标记
      if (v?.justPushed) resetBranchStatusCache();
    }
  });

  // 系统监控：CPU / 内存 / 端口占用 + kill 进程
  // 传 configManager 是为了端口表能顺带标出「这个端口属于哪个项目」（见 utils/localSiteMap.js）
  registerMonitorRoutes({ app, configManager });

  // 思维导图：.mindmap.json 文件的列/读/写/建/删/重命名
  registerMindmapRoutes({ app });

  // 记忆库：跨轮经验的浏览 / 读正文 / 删条目（设置 → 记忆库面板）
  registerMemoryRoutes({ app });

  // 智能体：Web 端 AI 编码助手（含工具调用 + 会话持久化）
  // 快照生成器在上面已经建好（要走同一个实例），这里注入进去复用。
  const { scheduler: scheduleScheduler } = registerAgentRoutes({
    app,
    getCurrentProjectPath: () => currentProjectPath,
    configManager,
    snapshotter: aiContextSnapshotter,
    role
  });

  // 定时任务调度器：注册阶段只建实例（单测调 registerAgentRoutes 不会真的开跑），
  // 启动动作留在生产入口 —— 与快照预热同一约定。start 后的首个 tick 就会处理
  // 「g ui 不在时错过」的任务（错过补偿），所以这里必须无条件启动。
  scheduleScheduler.start();

  // 流式事件（任务 / 定时任务 / 会话目录）统一推到 socket.io 一条连接上。
  // 前端不再各自开 EventSource —— 4 条常驻 SSE 会把浏览器同源 6 个 HTTP 连接
  // 占满，普通 fetch（例如「跨机器」设置面板）要排队到刷新为止（见 uiEventBridge.js）。
  attachUiEventBridge({ io, scheduler: scheduleScheduler });

  /**
   * MCP 服务端（Streamable HTTP）：`POST /api/mcp` 一条 JSON-RPC。
   *
   * 为什么同一个能力有两个入口：stdio 那份（`g mcp`）是给"外部 Agent 主动拉起来"用的，
   * 它跑在独立进程里、看不到本进程内存；挂在这一份上的则在 g ui 内部，上下文更完整。
   * 两者共用 src/mcp/tools 里同一套 handler —— 不存在"哪边支持哪些工具"的分叉。
   *
   * cwd 用函数取：g ui 支持运行时切换当前项目（界面切换 / `--path=`），
   * 捕获一个启动时字符串会让它永远停在最初那个目录。
   */
  app.use('/api/mcp', createMcpRouter({
    getCwd: () => currentProjectPath,
    /**
     * 本进程内存里的 job 表(内存 ∪ 别的实例的 live ∪ 磁盘,内存优先)。
     *
     * 为什么值得:这是**唯一**能拿到"正在跑的任务的完整输出"的地方 ——
     * live-jobs 落盘的是截尾快照(output 尾 32KB),jobs.json 只在终态写。
     * 顺带让 workbench_* 那几个工具不用再 parse 一份 37MB 的 jobs.json。
     *
     * refreshJobsFromDisk() 必须先跑:mergedJobs 是同步的,读的是两个预填缓存
     * (mtime 短路 + live 目录签名),不刷新就可能拿到空表或过期表。
     */
    getLiveJobs: async () => {
      await refreshJobsFromDisk();
      return Array.from(mergedJobs({ includeLive: true }).values())
        // 剥掉 child:那是 ChildProcess 句柄,不可序列化(JSON.stringify 会成环)
        .map(({ child, ...rest }) => rest);
    },
    onLog: (level, message) => {
      if (level === 'error' || level === 'warn') logger.warn?.(`[mcp] ${message}`);
    },
  }));

  // 「添加 zen-gitsync MCP」：顶栏编辑器按钮右键菜单的一键登记。安装逻辑与 CLI 的
  // `g mcp install` 共用 src/mcp/install.js（白名单目标 + 合并式写入 + .bak 备份），
  // 这里只是它的 HTTP 门面。
  registerMcpInstallRoutes({ app });

  // 「跨机器」设置面板（本机身份 + 对端清单）。两个角色都要挂：hub 也得能配对。
  // 注意与 peer 端口的 /api/peer/* 区分：那套是给别的机器用的（带令牌），
  // 这套只给本机界面用（127.0.0.1 + Origin 守卫）。
  registerPeerSettingsRoutes({ app, role });

  // 「模型中心连接」设置面板：绑定 / 解绑 / 状态（整机一条出站 WebSocket，由 hub 持有）
  registerCloudRelayRoutes({ app, role, getVersion: () => PKG_VERSION });

  perfMark('全部 API 路由注册完成')

  // hub 少了执行面三条路由（exec / terminal / process），但前端有些组件是**常驻挂载**的
  // （控制台面板就是 KeepAlive 里不带 v-if 的那个），它们启动时照旧轮询
  // /api/terminal-sessions/status —— 命中 Express 默认 404（HTML），前端 res.json()
  // 直接抛 "Unexpected token '<'" 并在界面上弹红条。
  // 这里把 hub 下**未命中的 /api** 统一成 JSON：调用方只会读到"接口不存在"，不再误报。
  if (isHub) {
    app.use('/api', (req, res) => {
      res.status(404).json({ success: false, error: `接口不存在: ${req.method} ${req.originalUrl}` });
    });
  }

  // 全局错误处理中间件：必须放在所有 register*Routes 之后注册，
  // 作为最后一道兜底捕获 asyncRoute 之外抛出的异常（headersSent 走 express 默认关闭）。
  // 与 asyncRoute 共享同一套错误响应格式 {success:false, error}。
  app.use(createErrorHandler());

  registerUiSocketHandlers({
    io,
    getProjectRoomId: () => projectRoomId,
    getCurrentProjectPath: () => currentProjectPath,
    getAndBroadcastStatus,
    getCommandHistory,
    clearCommandHistory,
    addCommandToHistory,
    runningProcesses,
    nextProcessId: () => ++processIdCounter,
    spawn,
    exec,
    path,
    iconv
  });
  
  // 获取并广播Git状态 (优化版本 - 只获取porcelain格式)
  // 去重:50ms 内的多次调用合并为一次 git status + 一次广播。
  // 触发场景:页面刷新风暴(打开 GUI 后浏览器自动重连 3-5 次),
  //           或前端多 tab 同时连接。N 个客户端连进来 = N 次 git status 子进程,
  //           每次 ~30-80ms,合并后只跑 1 次。
  let _statusBroadcastPending = false;
  let _lastBroadcastedPorcelain = null;
  async function getAndBroadcastStatus() {
    if (_statusBroadcastPending) return;
    _statusBroadcastPending = true;
    // 用 setImmediate 让同一 tick 内的多次调用合并(更短的等待)
    setImmediate(async () => {
      _statusBroadcastPending = false;
      try {
        // 如果不是Git仓库，发送特殊状态
        if (!isGitRepo) {
          io.to(projectRoomId).emit('git_status_update', {
            isGitRepo: false,
            porcelain: '',
            timestamp: new Date().toISOString(),
            projectPath: currentProjectPath
          });
          return;
        }

        // 只获取porcelain格式状态（-z：NUL 分隔，重命名有独立旧路径字段），不再获取完整的git status
        const { stdout: porcelainOutput } = await execGitCommand(['status', '--porcelain=v1', '-z', '--untracked-files=all']);

        // 内容未变就不广播 — 防止每次前端 reconnect 都推一份完全一样的字符串
        // 跨项目切换时 isGitRepo/projectPath 会变,这里只按内容去重
        if (porcelainOutput === _lastBroadcastedPorcelain) {
          return;
        }
        _lastBroadcastedPorcelain = porcelainOutput;

        // 广播到当前项目房间的所有客户端
        io.to(projectRoomId).emit('git_status_update', {
          isGitRepo: true,
          porcelain: porcelainOutput,
          timestamp: new Date().toISOString(),
          projectPath: currentProjectPath
        });

        logger.info(`已广播Git状态更新到房间: ${projectRoomId}`);
      } catch (error) {
        logger.error('获取或广播Git状态失败:', error);
      }
    });
  }
  
  // 检查当前目录是否是Git仓库(检测进程已在上面与 show-toplevel 并行发起,
  // 路由注册期间已在后台跑完,这里 await 只是取结果,接近 0ms)
  let isGitRepo = false;
  const gitRepoCheck = await gitRepoCheckP;
  isGitRepo = gitRepoCheck.isRepo;
  if (gitRepoCheck.failed) {
    console.log(chalk.yellow('======================================'));
    console.log(chalk.yellow(`  提示: 当前目录不是Git仓库`));
    console.log(chalk.yellow(`  目录: ${process.cwd()}`));
    console.log(chalk.yellow('======================================'));
  }
  perfMark(`Git 仓库检测完成 (isGitRepo=${isGitRepo})`)

  // 启动服务器
  // 端口策略（2026-12-24 起可在 设置 → 通用设置 → 启动端口 配置）：
  //   sequential（默认）：从 startupPortMin 起在 [min, max]（含两端）顺序找第一个空闲端口，
  //                       重启端口稳定，避免浏览器通知授权因 origin 变化反复弹窗；
  //   random：在范围内随机挑起点，再顺序扫描 EADDRINUSE。
  // 优先级：hub 的 --port 固定端口 > 环境变量 PORT > config.json 配置 > 默认 sequential 4000-6000。
  //
  // hub 用 --port 显式钉死一个端口（maxTries=1）：它要长期被别的进程/脚本按固定
  // 地址访问，悄悄顺延等于把地址改掉，比启动失败更难查。
  const hasEnvPort = (() => {
    const p = Number(process.env.PORT);
    return Number.isInteger(p) && p > 0 && p < 65536;
  })();
  let portConfigInput = {};
  if (!fixedPort && !hasEnvPort) {
    try {
      const rawConfig = await config.readRawConfigFile();
      portConfigInput = config.resolveStartupPortConfig(rawConfig);
    } catch (e) {
      // 配置文件损坏/读不到不阻断启动：按默认 sequential 4000-6000 走
      console.warn(chalk.yellow(`[端口] 读取启动端口配置失败，使用默认策略: ${e?.message || e}`));
    }
  }
  const portStrategy = fixedPort
    ? { startPort: fixedPort, source: 'fixed', mode: 'fixed', min: fixedPort, max: fixedPort }
    : resolveStartPort(portConfigInput);
  if (portStrategy.source === 'fixed') {
    console.log(chalk.cyan(`[端口] hub 固定端口 ${portStrategy.startPort}（被占用则直接失败，不顺延）`));
  } else if (portStrategy.source === 'env') {
    console.log(chalk.cyan(`[端口] 使用环境变量 PORT=${portStrategy.startPort}`));
  } else if (portStrategy.source === 'random') {
    console.log(chalk.cyan(`[端口] 随机起点 ${portStrategy.startPort}（范围 ${portStrategy.min}-${portStrategy.max}，遇到占用会顺延）`));
  } else {
    console.log(chalk.cyan(`[端口] 顺序起点 ${portStrategy.startPort}（范围 ${portStrategy.min}-${portStrategy.max}，遇到占用会顺延）`));
  }

  // 创建一个函数来保存端口号到文件和环境变量
  // 使用闭包保存端口状态，防止多次写入相同端口
  const savePortToFile = createSavePortToFile({ savePort, fs, path });
  // 使用变量标记回调是否已执行，防止多次触发
  const callbackExecutedRef = { value: false };

  // 用 'listening' 事件做注册触发：startServerOnAvailablePort 的 await
  // 在端口重试场景下不一定按时返回，但 'listening' 事件只在服务器真正绑定端口时触发
  let registerDone = false;

  // 跨机器 peer：**独立端口**、独立监听，由 peers.json 的 self.enabled 决定开关。
  //
  // 为什么不挂在主服务上：主服务没有认证层（能打进来就是全权限），它的安全边界
  // 靠"只听 127.0.0.1 + Origin 守卫"。peer 端口要能被局域网访问，所以必须是另一张
  // 极短的路由表（/api/peer/info、/api/peer/ask），带令牌校验，见 src/peer/server.js。
  //
  // 起停统一走 peerRuntime：设置面板里那个开关改完会立刻调同一个函数，
  // 不需要重启 g ui。端口失败不静默 —— 对端配的就是这个固定端口，顺延等于换地址。
  async function startPeerIfEnabled(currentPort) {
    // peer 端口是**整机唯一**的。项目窗口数量不限（一台机器可以开好几个），
    // 谁都去 listen 的话只有第一个能绑上，其余全部 EADDRINUSE，而且设置面板会
    // 出现"开关开着却显示已停止"的假象（那个状态读的是本进程的 handle）。
    // 所以定一条规矩：只有 hub（以及旧的 full）负责提供 peer 服务，项目窗口一律不绑。
    if (role === 'project') return;
    setPeerLocalPort(currentPort);
    try {
      const state = await ensureSelf();
      const result = await applyPeerRuntime(state.self, { getVersion: () => PKG_VERSION });
      if (result.running) {
        console.log(chalk.green(`[peer] 跨机器提问已开启：${state.self.host}:${state.self.port}（节点 ${state.self.id}「${state.self.name}」）`));
      }
    } catch (e) {
      console.error(chalk.red(`[peer] 启动失败：${e?.message || e}`));
      console.error(chalk.yellow('[peer] 主服务不受影响；改端口或关掉占用它的进程后，在设置里重新打开即可。'));
    }
  }

  // 模型中心设备长连接：整机一条，同样只由非 project 角色（hub/full）持有。
  // 已绑定（config.json 有 cloudRelay.deviceToken）时启动后自动连，拨号失败在后台退避重试。
  async function startCloudRelayIfBound(currentPort) {
    setCloudRelayLocalPort(currentPort);
    setCloudRelayVersionGetter(() => PKG_VERSION);
    if (role === 'project') return;
    try {
      const st = await applyCloudRelayRuntime({ getVersion: () => PKG_VERSION });
      if (st.state === 'connecting' || st.state === 'connected') {
        console.log(chalk.gray('[cloud-relay] 已按配置连接模型中心…'));
      }
    } catch (e) {
      console.warn(chalk.yellow(`[cloud-relay] 启动连接失败（不影响主服务）: ${e?.message || e}`));
    }
  }

  httpServer.once('listening', async () => {
    if (registerDone) return;
    registerDone = true;
    const addr = httpServer.address();
    perfMark(`backend 真正就绪 (listening, port=${addr && addr.port})`)

    // **顺序有意义**：先起 peer 监听，再注册实例。
    // 注册条目里要写 peerPort（utils/instanceQuery.js 靠它回答"谁在听 5600"），
    // 反过来的话首笔注册写进去的永远是 0，只能等 5 秒一次的心跳补正 ——
    // 而用户"打开设置 → 一看已停止"的那个瞬间，正好落在这 5 秒里。
    // 两者都自带 try/catch（peer 起不来只记日志、注册失败只警告），串行不会互相拖垮。
    await startPeerIfEnabled(addr && addr.port).catch((e) => {
      console.warn(chalk.yellow(`[peer] 启动异常: ${e?.message || e}`));
    });
    await startCloudRelayIfBound(addr && addr.port);
    await registerCurrentInstance().catch((e) => {
      console.warn(chalk.yellow(`[instanceRegistry] 启动注册流程失败: ${e?.message || e}`));
    });
    httpServer.once('close', () => {
      stopPeerRuntime().catch(() => {});
      stopCloudRelayRuntime().catch(() => {});
    });

    // 项目窗口顺手保证 hub 在跑：公共 4 个板块只在 hub 进程里，没有它这套拆分
    // 就等于"每次都得先记得手动开 hub"。已有活着的 hub 就复用，不重复拉进程。
    // 失败只警告 —— hub 起不来不该连累当前这个项目窗口。
    if (role === 'project') {
      ensureHubRunning({ port: HUB_DEFAULT_PORT })
        .then((r) => {
          console.log(chalk.gray(`[hub] ${r.reused ? `复用已在运行的 hub (pid ${r.pid})` : '已拉起后台 hub'} → http://127.0.0.1:${r.port}`));
        })
        .catch((e) => {
          console.warn(chalk.yellow(`[hub] 自动启动失败（不影响当前窗口）: ${e?.message || e}`));
        });
    }

    // 预热「工作区状态快照」（g ai 的上下文）—— 这就是"g ui 刚启动"那个时机。
    //
    // 三个刻意的选择:
    //   · 放在 listening 之后而不是注册路由时:那会儿服务还没真的可用,而且启动路径
    //     上多几次 netstat / gh 子进程会拖慢开浏览器。
    //   · 再延 2 秒:启动瞬间前端要并发拉一堆接口,别跟它们抢 IO 与网络。
    //   · 不 await、失败只记日志:warm() 内部已经吞掉异常,预热失败不该影响服务可用性,
    //     大不了用户第一次打开智能体页时快照是空的(那一轮注入块里仍有实时查询方法)。
    setTimeout(() => {
      aiContextSnapshotter?.warm?.();
    }, 2000).unref?.();
  });

  // 尝试在可用端口上启动服务器（不等待；listen 事件会驱动后续逻辑）
  startServerOnAvailablePort({
    httpServer,
    startPort: portStrategy.startPort,
    chalk,
    open,
    noOpen,
    isGitRepo,
    savePortToFile,
    fsSync,
    // 配置了端口范围时只在范围内依次尝试（含上界）；固定端口 / hub 只试 1 次；
    // 环境变量 PORT 保持原有行为（最多顺延 100 个）。
    maxTries: fixedPort
      ? 1
      : (portStrategy.source === 'env' ? 100 : portStrategy.max - portStrategy.startPort + 1),
    callbackExecutedRef
  }).catch((e) => {
    logger.error('启动服务器失败:', e);
  });

  // 把所有注册/心跳/watch 逻辑封装到独立函数，由 listening 事件触发
  async function registerCurrentInstance() {
    const addr = httpServer.address();
    const currentPort = addr && addr.port;
    if (!currentPort) {
      console.warn(chalk.yellow('[instanceRegistry] 无法获取当前端口，跳过注册'));
      return;
    }

    let projectName = '';
    try {
      projectName = await instanceRegistry._resolveProjectName(currentProjectPath);
      await instanceRegistry.register({
        pid: process.pid,
        port: currentPort,
        projectPath: currentProjectPath,
        projectName,
        hostname: os.hostname(),
        role,
        peerPort: getPeerPort()
      });
      console.log(chalk.green(`[instanceRegistry] 已注册 pid=${process.pid} port=${currentPort} name=${projectName}`));
    } catch (e) {
      console.warn(chalk.yellow(`[instanceRegistry] 注册失败: ${e?.message || e}`));
      return;
    }

    // 5 秒心跳。必须带上完整注册信息：多实例同时启动时 register 的
    // read-modify-write 存在跨进程竞态，本实例的条目可能被后来者整表覆盖掉。
    // 带全信息后，心跳发现条目缺失会把自己补回注册表（自愈，见 instanceRegistry.heartbeat）。
    const heartbeatTimer = setInterval(() => {
      instanceRegistry.heartbeat(process.pid, {
        port: currentPort,
        projectPath: currentProjectPath,
        projectName,
        hostname: os.hostname(),
        role,
        peerPort: getPeerPort()
      })
        .catch((e) => console.warn(chalk.yellow(`[instanceRegistry] 心跳失败: ${e?.message || e}`)));
    }, 5000);

    // 监听注册表文件变化：任何进程写入都会触发，向本进程的所有客户端广播
    // fs.watch 在 Windows 上偶有不可靠，Socket.IO 推送 + 前端轮询（15s）兜底
    const stopWatcher = instanceRegistry.watch(async (fresh) => {
      try {
        io.emit('instances_changed', { instances: fresh });
      } catch (e) {
        console.warn(chalk.yellow(`[instanceRegistry] 广播失败: ${e?.message || e}`));
      }
    }, fsSync.watch);

    // 优雅退出：SIGINT/SIGTERM 触发 drain 子进程 + unregister + 清心跳
    // 幂等保护：连按 Ctrl+C 或 SIGINT+SIGTERM 同来时只走一次清理，
    // 避免重复 drain(3s)、重复 unregister、排多个 setTimeout(exit)。
    // 与上方 _fatalExitInProgress 同思路，但作用域在本次 startUIServer 调用内。
    let _shuttingDown = false;
    const shutdown = async (signal) => {
      if (_shuttingDown) return;
      _shuttingDown = true;
      console.log(chalk.gray(`[shutdown] 收到 ${signal}，开始清理…`));
      // 0) 先广播给所有 UI 标签页(在 drain 之前):让页面立刻进入「确认窗口」，
      //    而不是等 15s 轮询失败才发现。emit 同步写入 socket 发送缓冲，
      //    后续 drain(最长 3s) + 100ms exit 延时足够把包刷出去。
      notifyShutdown(io, { pid: process.pid, signal });
      // 1) 先并行 SIGTERM 所有正在跑的子进程(限时 3s),防止 claude/npm/git 变孤儿。
      //    注意:返回值是"尝试终止数"而非"实际终止数" — drain 内部用
      //    Promise.race 卡总时长,3s 到了就返回,可能仍有进程在 SIGTERM 退出中。
      try {
        const killed = await drainRunningProcesses(3000);
        if (killed > 0) console.log(chalk.gray(`[shutdown] 已尝试终止 ${killed} 个子进程(实际终止情况以 exit 事件为准)`));
      } catch (_) {}
      // 2) 清心跳 + 反注册实例
      try { clearInterval(heartbeatTimer); } catch (_) {}
      try { await instanceRegistry.unregister(process.pid); } catch (_) {}
      try { await stopCloudRelayRuntime(); } catch (_) {}
      // 2a) 关掉智能体对话加载的 MCP 连接（stdio 子进程 + HTTP 会话）。
      //     它们不在 runningProcesses 里（走的是 cli/cleanup.js 的 trackChild），
      //     上面的 drain 兜不到 —— 不关的话 Ctrl+C 后会留下一堆 npx 孤儿子进程。
      //     动态 import：模块只在用过扩展层的进程里才需要，别进静态 import 图。
      try {
        const { closeWebExtensions } = await import('./routes/workbench/agentExtensions.js');
        await closeWebExtensions();
      } catch (_) {}
      // 2b) 清掉自己那份「运行中 job」广播文件（live-jobs/<pid>.json）。
      //     不清也不会留下幽灵「进行中」——别的实例读的时候发现 owner pid 没了会跳过并
      //     顺手删掉，这里只是让 Ctrl+C 这种常见路径当场干净。动态 import：模块早就在
      //     路由注册时加载过了，这里只是拿它的函数，不会往入口的静态 import 图里加东西。
      try {
        const { clearOwnLiveJobsFile } = await import('./routes/workbench/jobStore.js');
        await clearOwnLiveJobsFile();
      } catch (_) {}
      console.log(chalk.gray(`[shutdown] 收到 ${signal}，已清理本实例`));
      // 3) 给 OS 100ms 刷盘日志
      setTimeout(() => process.exit(0), 100);
    };
    process.on('SIGINT', () => { shutdown('SIGINT'); });
    process.on('SIGTERM', () => { shutdown('SIGTERM'); });
    // 'exit' 是同步钩子，无法 await：仅关闭 watcher；kill -9 走心跳超时
    process.on('exit', () => {
      try { stopWatcher && stopWatcher(); } catch (_) {}
    });
  }

 }

 export default startUIServer;
