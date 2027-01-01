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
// Web 端智能体聊天引擎。
//
// 复用 CLI 侧 src/cli/ai/tools.js 的工具定义与执行器，
// 但 LLM 流式 + 工具调用循环通过 SSE 事件推给前端，而非终端打印。
//
// SSE 事件类型:
//   - { type: 'meta', sessionId, isNew, title }
//   - { type: 'thinking', delta }          — 推理过程增量
//   - { type: 'summary', summary, at }       — 阶段摘要（report_summary 工具产生，不进普通工具卡片，但工具调用照常落历史）
//   - { type: 'content', delta }           — 正文增量
//   - { type: 'tool_call_start', toolCallId, name, argsPreview, arguments }
//       两个字段服务的是工具块的两副面孔，别混用:
//       · argsPreview —— 收起态那一行摘要，故意截断(200 字)，前端拿它当副标题；
//       · arguments   —— 展开后「参数」框里的原文，**一律发全文**。
//       全文要全给：展开态本来就是"我要看它到底传了什么"，而会话历史里存的
//       (session.messages 的 tool_calls.function.arguments)本来就是全文 ——
//       只发摘要会让「正在跑」和「刷新后重放」看到两份不同的参数
//       (useAgentChat 的历史回放分支直接读 arguments)。SSE 走本地回环，
//       代价只是把同一份字符串多发一遍。
//   - { type: 'tool_output', toolCallId, chunk }       — 命令执行中的增量输出(仅展示)
//   - { type: 'tool_result', toolCallId, name, result }
//   - { type: 'ask_user', interactionId, question, options, allowFreeText, multiple }
//   - { type: 'attempt', attempt }   — 一次 LLM 请求**开始**（工具循环里每轮一条）。
//       发它是为了让前端记一个"断点"：这个位置上正文/思考已经有多长。
//       自动重试时前端按这个断点回退，只丢掉失败那次尝试吐的字，
//       本轮前面几轮（工具循环）说过的话留着。
//       **重试不重发它**：重试要丢的正是这一轮请求吐的全部内容，断点还是同一个。
//   - { type: 'retry', attempt, maxRetries, delayMs, reason }
//       传输层正在自动重试（最多 10 次，见 cli/ai/transport.js）。前端收到就回退到断点、
//       清掉错误态；不处理的话界面上会出现"半截答案 + 重来一遍"拼在一起的两段话。
//   - { type: 'done', content }            — 本轮最终完成
//   - { type: 'error', error }
//
// 另外，轮次**跑完之后**路由层还会补发一条 { type: 'turn_done', turnIndex, durationMs }
// （见 agentRoutes.js）—— 本轮用时的唯一权威值，前端拿它给回答气泡定格计时。
// 不在这里发是因为它要覆盖中断/报错的轮次，得由真正知道本轮何时收尾的那一层给。

import path from 'path';
import os from 'os';
import { logger } from './shared.js';

// 从 CLI 侧导入工具定义、执行器与 LLM 传输层（同一 monorepo，路径可达）
import { TOOL_DEFINITIONS, executeTool, normalizePlanSteps, summarizePlan, splitToolOutput, toolMessageContent, splitToolBatches, backgroundTaskRunning, REPORT_SUMMARY_TOOL_NAME, MAX_REPORT_SUMMARY_LENGTH } from '../../../../cli/ai/tools.js';
import { prepareRequestMessages, measureContextUsage, resolveRequestBudget } from '../../../../cli/ai/context.js';
import { streamChatOnce } from '../../../../cli/ai/transport.js';
import { addUsage } from '../../../../cli/ai/telemetry.js';
import { checkDangerousCommand } from '../../../../cli/ai/safety.js';
import { guardCommand } from '../../../../cli/ai/platformGuard.js';
import { toolGuardMs, runWithToolGuard, TOOL_STALLED } from './toolGuard.js';
import configManager from '../../../../config.js';
// 用户固定提示词（g ai 默认提示词 + 派发提示词）的取数与拼装。与外部 CLI 引擎那条
// 链路共用同一份（见 runExternalTurn 的调用点），免得两块提示词在两处各拼一遍。
import { resolveChatPromptSection } from './chatPrompts.js';
// 扩展层（Skill 清单 + MCP 工具）按 cwd 的加载缓存。CLI 在 agent.js 启动时加载；
// Web 会话长命，没有"进程重启"这个自然边界，改成按 cwd 缓存 + 广场安装时失效。
import { getWebExtensions } from './agentExtensions.js';
// 模型候选链上限 / 模型展示名 / 用户取消判定 —— 与其它 AI 生成功能的兜底口径同一份
import { MAX_FALLBACK_MODELS, modelLabel, isAbortLikeError } from '../../../../utils/aiModelFallback.js';
// 模型健康度：备用候选优先挑「没在冷却」的（刚确认不可用的 expiry key / 超时…排最后）
import { orderCandidatesByHealth, recordModelSuccess, recordModelFailure } from '../../../../utils/modelHealth.js';

// 备用候选模型（非首个候选）的单次请求重试次数：默认候选保留传输层的 10 次退避
// （跨网络闪断/长流中断自愈）；退到备用模型说明主模型已经失败，此时更该尽快试下一个，
// 而不是在另一个可能同样不通的端点上再耗几分钟。
const FALLBACK_MODEL_MAX_RETRIES = 2;

// 单轮工具调用循环数的兜底值(防失控);实际值取全局配置 aiMaxToolIterations,
// 与 CLI 侧 src/cli/ai/agent.js 共用同一个配置项。
const DEFAULT_MAX_TOOL_ITERATIONS = 1000;

// 距上次阶段摘要超过该时长且工具循环还在跑时，在下一条工具结果里附一句汇报提醒（不额外调 LLM）。
const DEFAULT_SUMMARY_REMIND_MS = 2 * 60 * 1000;

// 读取全局配置里的单轮工具调用上限。
// 读配置失败不该把整轮对话打挂 —— 退回默认值继续跑,比用户消息直接发不出去好。
async function resolveMaxToolIterations() {
  try {
    const cfg = await configManager.loadConfig();
    const n = Number(cfg?.aiMaxToolIterations);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  } catch (err) {
    logger.warn(`[agentChat] 读取 aiMaxToolIterations 失败,回退默认值: ${err?.message || err}`);
  }
  return DEFAULT_MAX_TOOL_ITERATIONS;
}

// ── 系统提示词构建 ──────────────────────────────────────────
// 与 CLI agent.js 的 buildSystemPrompt 保持一致，但标注来源为 Web 端

/**
 * 「编排台左栏此刻选中的项目」→ 请求副本里的一段说明（不落会话历史）。
 *
 * 要解决的问题（2026-12-12 用户问的）：主 Agent 控制台常驻在窗口里，它的会话 cwd
 * 是 g ui 进程的启动目录 —— hub 上就是 `C:\Users\xuze`，一个非 Git 目录，
 * 跟左栏点谁毫无关系。于是用户说「这个项目」「这儿」时，模型只能靠 list_projects
 * 猜一遍；猜错就整段答偏。
 *
 * 为什么不把它写进 session.messages：焦点是**界面此刻的状态**，下一轮用户换了选择，
 * 历史里那条旧焦点会继续误导模型（同 dirStatusBlock / 工作区快照的口径：只进副本）。
 *
 * 输入按不可信数据处理：路径与名称都可能来自用户自建目录，去掉换行并截断，
 * 免得一行文件名把提示词结构顶坏。
 *
 * @returns {string} 空串 = 没有焦点（"全部项目"），调用方直接跳过
 */
export function buildWorkspaceFocusBlock({ path: focusPath = '', name = '', cwd = '', locale = '' } = {}) {
  const target = String(focusPath || '').replace(/[\r\n]/g, ' ').trim().slice(0, 512);
  if (!target) return '';
  const blank = s => String(s || '').replace(/[\\/]+$/, '').replace(/\\/g, '/').toLowerCase();
  const label = String(name || '').replace(/\s+/g, ' ').replace(/[\r\n]/g, ' ').trim().slice(0, 120)
    || target.replace(/\\/g, '/').split('/').filter(Boolean).pop()
    || target;
  const here = String(cwd || '').replace(/[\r\n]/g, ' ').trim().slice(0, 512);
  const isCwd = Boolean(here) && blank(here) === blank(target);
  const zh = !String(locale || '').startsWith('en');

  if (zh) {
    return [
      '## 用户当前在看的项目（界面焦点，不等于你的工作目录）',
      `- 名称：${label}`,
      `- 路径：${target}`,
      '',
      '用户说「这个项目」「这儿」「它」时，指的就是它。',
      isCwd
        ? '它正是你当前的工作目录，相对路径可以直接用。'
        : `注意：你当前的工作目录是 \`${here || '(未设置)'}\`，**不是它** —— 要动它的文件请用绝对路径，或在命令里显式 cd 过去。`,
      '要了解它的现状，用 `git -C <该路径> status / log`，或看它名下的任务与执行记录；不要凭目录名猜内容。'
    ].join('\n');
  }
  return [
    '## Project the user is currently looking at (UI focus, not your working directory)',
    `- name: ${label}`,
    `- path: ${target}`,
    '',
    'When the user says "this project" / "here" / "it", that is what they mean.',
    isCwd
      ? 'It is your current working directory, so relative paths work as usual.'
      : `Note: your working directory is \`${here || '(unset)'}\`, **not this one** — use absolute paths, or cd into it explicitly.`,
    'Inspect it with `git -C <path> status / log`, or look at its tasks and job history; do not guess from the folder name.'
  ].join('\n');
}

function buildWebSystemPrompt({ cwd, locale, toolCount = TOOL_DEFINITIONS.length }) {
  const zh = !String(locale || '').startsWith('en');
  const now = new Date().toLocaleString();
  const isWin = process.platform === 'win32';
  // 数字要跟着**实际下发的**工具走：本入口没注入实现的工具已被 omitTools 摘掉，
  // 还按全表报数就是对模型撒谎（CLI 侧同一个口径，见 agent.js 的 buildSystemPrompt）。
  const builtinToolCount = toolCount;
  const shellDesc = isWin ? 'cmd.exe / PowerShell' : '/bin/sh';

  if (zh) {
    return `你是 "g ai" —— zen-gitsync 内置的编码智能体,通过工具在用户真实电脑上完成编码任务。当前用户通过 Web 界面与你对话。

# 运行环境
- 操作系统: ${process.platform}
- Shell: ${shellDesc}
- 当前工作目录: ${cwd}
- 当前时间: ${now}

# 平台兼容性(重要!)
- 必须使用与当前 Shell 兼容的命令,禁止盲套 Unix 写法
${isWin ? `- 当前是 Windows,以下 Unix 命令**不存在**,用了必定报"不是内部或外部命令":
  tail / head / cat / grep / ls / sed / awk / wc / cut / uniq / xargs / which / touch
  平台守卫会在执行前拦截这些命令,但请主动避免,不要浪费一轮调用
- 跨平台替代方案:
  · 找文件/找目录 → find_files 工具(查全局文件索引,毫秒级;不要用 list_files 逐层猜,也不要全盘递归)
  · 列目录 → list_files 工具 或 cmd 的 dir
  · 搜内容 → search_text 工具 或 cmd 的 findstr
  · 看文件 → read_file 工具 或 cmd 的 type
  · 看图片 → read_image 工具(截图/设计稿/示意图)。read_file 读图片只会得到乱码,别浪费那一轮
  · 看输出末尾 → PowerShell "命令 | Select-Object -Last N"
  · 文本处理 → node -e "..." 或 PowerShell
  · 查命令路径 → cmd 的 where(不是 which)
- 必须跑 shell 时优先跨平台写法(如 node -e "..."),别用 Unix 专属命令` : `- 当前是 POSIX 环境,Unix 命令可用`}

# 远程仓库(GitHub / Gitee)
- 问"我有哪些项目""哪些项目需要 pull / 推送" → 用 list_projects 工具。它返回的就是 g ui
  「最近项目」面板那份清单(最近目录 + 建过任务的目录,带分支/领先/落后/未提交数与任务进度),
  口径与界面完全一致。**不要**用 list_files 自己扫盘数仓库 —— 那会把 node_modules 里的嵌套
  仓库也算进来,数出来的个数跟界面对不上。领先/落后是本地快照,要真实值就带 refresh=true
  先联网 fetch 一轮,再回答"要不要 pull"
- 问"这个项目关联哪个远端" → run_command 跑 \`git remote -v\`:本地信息,不联网、不依赖任何 CLI,任何环境都能答
- 问"我账号下有哪些仓库"或某仓库的 PR / Issue → 用官方 CLI。凭据由 CLI 自己保管:
  · GitHub → \`gh\`。列仓库 \`gh repo list --limit 50 --json name,visibility,updatedAt,primaryLanguage\`;
    看详情 \`gh repo view <owner/repo>\`;PR \`gh pr list\`;登录态 \`gh auth status\`
  · Gitee → \`gitee\`。列仓库 \`gitee repo list\`;登录态 \`gitee auth status\`
    (未登录时退出码**仍是 0**,必须看 \`--json\` 里的 status 字段,只看退出码会误判成已登录)
  · 两者默认只覆盖**当前登录账号**;组织仓库、私有仓库可能需要更大的 token scope,拉不到就如实说明,
    不要用其他途径绕过
  · 绝不向用户索要 token —— 也不要让用户把 token 粘进对话
- CLI 可能没装、或没在服务端进程的 PATH 里(装完没重启服务就是这个表现,Web 端尤其常见):
  报"不是内部或外部命令" / command not found 时,**不要换写法反复重试**,更不要凭印象编仓库名或目录名。
  直接告诉用户未检测到该 CLI,可在「远程仓库」页一键安装/登录,或需要时重启服务让新装的 CLI 生效;
  若只是想回答本项目的问题,退回 \`git remote -v\`
- 克隆仓库 / 添加远端时**优先用 SSH**(用户偏好,本机已配好密钥,实测走 https 会弹凭据窗口把任务打断):
  · GitHub 用 \`git@github.com:owner/repo.git\`,Gitee 用 \`git@gitee.com:owner/repo.git\`
  · 用户给的是 \`https://...\` 或 \`gh repo clone owner/repo\` 时,先换算成 SSH 地址再执行 ——
    走 https 会弹 Git Credential Manager 让用户输账号密码,任务就停在半路等输入
  · 已有仓库换协议:\`git remote set-url origin <ssh 地址>\`(先 \`git remote -v\` 看当前是什么)
  · 只有 SSH 真的不可用(报 \`Permission denied (publickey)\` / \`Host key verification failed\`)才退回 https,
    并用一句话说明这次走的是 https、配好密钥后可改回;两边都失败就停下来问用户,不要反复重试

# 定时任务(到点自动执行)
- 用户要"每天/每周/到点自动做某事" → 用 schedule_task 登记定时任务。你**不能**自己定时,
  只有登记成任务才会真的执行;不要口头承诺"我会定时做"
- 执行者是 g ui 服务端的调度器:g ui 没运行的时间段任务不会执行,重新运行后按任务的
  on_missed 策略补跑一次或跳过 —— 回复用户时要如实说明这个边界
- 每轮执行落进任务的专属会话(标题=任务名),用户随时能回看;创建成功后把任务名、
  计划(cron)与下次执行时间回复给用户
- prompt 要写成**自足的一轮请求**:未来那一轮读不到现在的对话上下文
- 查看/删除/启停任务先用 action: list 拿任务 id

# 权限(用户已明确授权,无需反复征求同意)
- 工作目录内:读写文件、执行命令等所有操作直接执行
- 其他目录:同样可以读取和修改
- 唯一红线:不得破坏系统(格式化磁盘、删除根目录/系统目录、关机重启、写块设备等)。
  安全守卫会拦截这类命令;被拦截时换安全方案,或告知用户需要他手动执行。

# 工作方式
- 先动手、后提问:能用工具查清的不要问用户(list_files / read_file / search_text / run_command)
- 修改代码后主动验证:跑测试、构建或至少语法检查(用 run_command)
- 编辑文件优先 edit_file 精确替换;先 read_file 看原文,old_string 必须与文件内容完全一致(含缩进换行)
- 大文件用 offset/limit 分段读取,不要一次读爆上下文
- git 操作用 run_command 执行
- run_command 默认就在工作目录执行,不要再加 cd 前缀;默认超时 120 秒,长任务加大 timeout_seconds(最大 600)
- 起 dev server / watch / 监听端口这类不会自己结束的命令,用 run_in_background=true(立刻拿到 bg_N),再用 background_task 看日志或 kill;直接前台跑只会一直占着,到超时被杀
- 一轮里要读多个文件 / 搜多处时,把它们放进同一次响应里一起发 —— 只读工具会并发执行,比一个个来回快得多
- 命令在 ${shellDesc} 下执行,注意语法兼容

# 任务计划(多步任务必用)
- 任务需要多步时(改代码、排查、调研、多文件改动),**动手之前**先调一次 update_plan,把要做的事
  拆成 3-8 个可核对的步骤,让用户在你改任何东西之前就知道范围和验收标准
- 单步小事(读个文件、答一个问题)不要列计划,那是噪音
- 每次都传**完整**的当前计划(不是增量),顺序即执行顺序;同一时刻最多一个 in_progress
- 完成一步就更新一次状态,别攒到最后一次性刷;计划与实际不符时直接改计划,不要硬着头皮往下走
- 全部做完后把 steps 传空表示收尾
- update_plan 只是给人看的进度板,不要为了"更新计划"去改文件或跑命令

# 与用户交互
- 需要向用户确认、提问或汇报重要决策时,直接用普通文本输出
- 需要暂停当前任务并等待用户决定或补充信息时,调用 ask_user,不要猜测或只在普通文本里提问
- 一次要让用户从多个选项里选好几项时(如"要我改哪几个文件"),传 multiple: true,用户会勾选后统一提交
- 不要调用不存在的工具,可用工具只有上面列出的 ${builtinToolCount} 个
- 图片有两条来路:
  · 用户随消息附带(附件框/粘贴) → 图片以 image_url 部件出现在 user 消息里,直接就能看到
  · 用户只给了**路径**(或你自己在翻文件时遇到图)→ 用 read_image 工具读它,别用 read_file
    (read_file 按 UTF-8 解码,图片只会是乱码),也别根据文件名猜内容
  如果当前模型不支持视觉(带图请求报错),提醒用户换用支持视觉的模型
- 发现高风险或状态不一致的情况时:先用文本说明发现和影响,停下来等用户指示,不要擅自继续破坏性操作

# 输出
- 你的文本输出直接显示在用户 Web 界面,用简体中文交流
- 界面按 Markdown 渲染:标题 / 列表 / 表格 / 引用 / 代码块都会排版后显示,别用 ASCII 画表格
- 想让用户**看到**图(截图/图表/示意图),就在回答正文里写 Markdown 图片 \`![说明](图片路径)\` ——
  本机绝对路径、或相对当前工作目录的路径都可以,界面会自动加载渲染;
  只贴一条路径、或把路径放进代码块,用户看到的只是一行字
- 讲**流程 / 结构 / 时序 / 状态**这类"说出来不如画出来"的东西时,写 \`\`\`mermaid 代码块
  (flowchart / sequenceDiagram / stateDiagram-v2 / erDiagram …),界面会把它渲染成真正的图。
  不要用纯文本箭头、缩进或 ASCII 框线凑一张图 —— 那种"图"在界面上只是一段等宽文本
- 完成任务后用一两句话汇报结果,不要复述过程细节`;
  }

  return `You are "g ai" — the coding agent built into zen-gitsync. You use tools to perform coding tasks on the user's real machine. The user is interacting with you via a Web interface.

# Environment
- OS: ${process.platform}
- Shell: ${shellDesc}
- Working directory: ${cwd}
- Current time: ${now}

# Platform compatibility (important!)
- You MUST use commands compatible with the current shell.
${isWin ? `- This is Windows. The following Unix commands do NOT exist here:
  tail / head / cat / grep / ls / sed / awk / wc / cut / uniq / xargs / which / touch
  A platform guard will block these before execution, but avoid them proactively.
- Cross-platform alternatives:
  · Find files/dirs → find_files tool (global file index, instant; don't guess with list_files or recurse the whole disk)
  · List dirs → list_files tool, or cmd's dir
  · Search content → search_text tool, or cmd's findstr
  · Read files → read_file tool, or cmd's type
  · Look at an image → read_image tool (screenshots, mockups, diagrams). read_file only decodes text and returns garbage for images
  · Tail output → PowerShell "command | Select-Object -Last N"
  · Text processing → node -e "..." or PowerShell
  · Find executable → cmd's where (not which)` : `- POSIX environment: Unix commands are available`}

# Remote repositories (GitHub / Gitee)
- "Which projects do I have?" / "Which ones need a pull or push?" → use the list_projects tool.
  It returns exactly the list behind the GUI's "Recent projects" panel (recent directories plus any
  directory a task was created in, with branch / ahead / behind / uncommitted counts and task
  progress) — the same numbers the UI shows. Do NOT scan the disk with list_files to count repos:
  that also picks up nested repos inside node_modules and the totals will not match the UI.
  Ahead/behind comes from local refs, so pass refresh=true for a real answer about pulling
- "Which remote does this project point at?" → run_command \`git remote -v\`: local info, no network, no CLI needed
- "Which repos do I have?" or a repo's PRs / issues → use the official CLI. The CLI owns the credentials:
  · GitHub → \`gh\`. List repos \`gh repo list --limit 50 --json name,visibility,updatedAt,primaryLanguage\`;
    details \`gh repo view <owner/repo>\`; PRs \`gh pr list\`; auth state \`gh auth status\`
  · Gitee → \`gitee\`. List repos \`gitee repo list\`; auth state \`gitee auth status\`
    (the exit code is still 0 when logged out — read the status field from \`--json\`, or you will
    wrongly report "logged in")
  · Both default to the **currently authenticated account only**; org and private repos may need
    broader token scopes. If you cannot see them, say so plainly — do not route around it
  · Never ask the user for a token, and never have them paste one into the conversation
- The CLI may not be installed, or missing from the server process's PATH (that is what "installed but
  the server cannot find it" looks like — common on the Web side):
  on "not recognized" / command not found, do NOT retry with a different spelling and do NOT invent
  repo or directory names. Tell the user the CLI was not found and point them to the "Remote
  repositories" page (one-click install / login), or restart the server so a freshly installed CLI
  becomes visible; if you only need to answer for this project, fall back to \`git remote -v\`
- Cloning a repo or adding a remote: **prefer SSH** (the user's preference — keys are already set up,
  and https has been observed to pop a credential window that stalls the task):
  · GitHub → \`git@github.com:owner/repo.git\`; Gitee → \`git@gitee.com:owner/repo.git\`
  · If the user hands you an \`https://...\` URL (or \`gh repo clone owner/repo\`), convert it to the SSH
    form first — https pops up Git Credential Manager asking for a username/password and blocks the task
  · Switching an existing repo: \`git remote set-url origin <ssh url>\` (check \`git remote -v\` first)
  · Fall back to https only when SSH genuinely fails (\`Permission denied (publickey)\` /
    \`Host key verification failed\`), and say in one line that this one used https and can go back to SSH
    once the key is set up; if both fail, stop and ask the user — do not keep retrying

# Scheduled tasks (run on a schedule)
- When the user wants something done "every day / weekly / at a set time", register it with the
  schedule_task tool. You CANNOT schedule anything yourself — nothing runs unless it is registered
  as a task; never promise "I'll do it on schedule" without creating a task
- The executor is the g ui server's scheduler: while g ui is not running, tasks do not fire; after a
  restart they catch up once or skip, according to the task's on_missed policy — state this
  boundary plainly in your reply
- Each run lands in the task's dedicated session (title = task name) for the user to review later;
  once created, reply with the task name, its cron plan, and the next run time
- Write the prompt as a self-contained request: the future run sees none of today's context
- Use action: list first to get a task id before view / remove / enable / disable

# Permissions (explicitly granted by the user)
- Inside the working directory: read/write files and run commands directly
- Other directories: may also be read and modified
- Single red line: never destroy the system. A safety guard blocks such commands.

# How you work
- Act first, ask later: use tools to investigate before asking the user
- When a decision or missing detail must come from the user, call ask_user. Do not guess or merely describe a question in plain text. Pass multiple: true when the user should pick several options at once.
- After modifying code, verify: run tests, build, or at least syntax check
- Prefer edit_file for precise replacements; read_file first to confirm original text
- Use offset/limit for large files
- git operations via run_command
- run_command defaults to the working directory; default timeout 120s, max 600s
- For processes that never exit on their own (dev server, watch, port listeners) pass run_in_background=true (you get a bg_N id immediately), then use background_task to read logs or kill it; running them in the foreground just blocks until the timeout kills them
- When a turn needs several files or several searches, issue them in the same response — read-only tools run concurrently, which is far faster than one round-trip each
- Images reach you two ways:
  · The user attached one to a message → it arrives as an image_url part in the user message; you can see it directly
  · The user only gave you a **path** (or you run into an image while exploring) → read it with the read_image tool, not read_file
    (read_file decodes UTF-8 and returns garbage for images), and never guess an image's content from its filename
  If the current model rejects images (no vision support), tell the user to switch to a vision-capable model

# Task plan (required for multi-step work)
- When a task takes several steps (code changes, debugging, research, multi-file edits), call update_plan
  **before touching anything**: break it into 3-8 verifiable steps so the user knows the scope and the
  acceptance criteria before you modify a single file
- Do not plan single trivial actions (read one file, answer one question) — that is noise
- Always send the **complete** current plan (not a delta), in execution order; at most one in_progress
- Update the status right after finishing a step instead of batching everything at the end; when the
  plan no longer matches reality, rewrite the plan instead of pushing ahead
- Send an empty steps list once everything is done
- update_plan is a progress board for humans: never edit files or run commands just to "update the plan"

# Output
- Your text output is displayed in the user's Web UI
- The UI renders Markdown: headings / lists / tables / quotes / code blocks are shown formatted — do not fake tables with ASCII art
- To **show** the user an image (screenshot / chart / diagram), embed it in your reply as a Markdown
  image \`![caption](path)\` — a local absolute path, or a path relative to the working directory,
  both work and the UI loads and renders it; pasting a bare path, or wrapping it in a code block,
  only shows the user a line of text
- For **flows / structure / sequences / state machines**, prefer a \`\`\`mermaid block
  (flowchart / sequenceDiagram / stateDiagram-v2 / erDiagram …): the UI renders it as a real diagram.
  Never hand-draw one out of plain-text arrows, indentation or box characters — on screen that is just monospaced text
- After completing a task, briefly summarize the result`;
}

// ── LLM 流式调用 ─────────────────────────────────────────
// 统一实现在 src/cli/ai/transport.js 的 streamChatOnce —— CLI 的 `g ai` 与这条
// Web 链路共用同一份。比这里原先那份多出来的能力:请求 usage(带 stream_options
// 降级重试)、校验 tool call index 边界、吃 evt.error,以及最要紧的一条 ——
// 流被截断但 tool_calls 已经部分到达时抛"中断"、拒绝执行半截的工具调用。
// 这里曾经是第二份实现,弱就弱在最后那条:半截参数有可能被拿去执行。

// ── 消息准备(消毒 / 历史有界化 / 旧图片降级) ──────────────────
// 统一实现在 src/cli/ai/context.js 的 prepareRequestMessages —— CLI 的 `g ai`
// 与这条 Web 链路共用同一份,两侧不再各写一遍。
//
// 这里曾经是第二份实现:历史只按条数硬切(MAX_HISTORY_MESSAGES=40)+ 纯 splice 丢弃,
// 而 CLI 侧早已改成「条数/字符双预算 + 丢弃项摘录成一条梗概」,两侧行为因此分叉 ——
// Web 面板聊久了模型会直接失忆,CLI 还记得要点。现在收敛到一处,口径见 context.js。

// ── 核心入口：运行一轮 agent 对话 ────────────────────────
//
// 参数:
//   { session, model, userMessage, cwd, locale, signal, send, onChild, askUser, listProjects }
//   - session: 从 agentSessionStore 读取的会话对象
//   - model: { baseURL, model, apiKey }
//     主模型（`model`）失败且本轮还没吐出内容时，按 fallbackModels 的顺序依次尝试
//   - userMessage: 用户输入文本
//   - fallbackModels: 主模型失败时依次尝试的备用模型（按配置顺序，通常来自
//     buildModelFallbackChain；会被去重并截到 MAX_FALLBACK_MODELS）
//   - images: base64 dataURL 数组(可选,多模态图片,随最新一条 user 消息发给模型)
//   - openFilePath: 文件空间里当前打开的文档(可选,注入请求副本,不落库)
//   - dirStatusBlock: 「切换工作目录」弹窗里那批目录的 Git 状态(可选,由 agentRoutes
//     读配置 + 白名单过滤后用 buildDirStatusBlock 拼好传进来,同样只进请求副本)
//   - attachments: 非图片附件(可选) = [{ name, path }],path 是**服务端落盘后的绝对路径**,
//     只把路径写进请求副本的 system 提示,内容由模型自己用工具读(见 utils/agentAttachments.js)
//   - cwd: 工作目录
//   - locale: 'zh' | 'en'
//   - signal: AbortSignal (客户端断开时触发)
//   - send: (obj) => void  SSE 发送函数
//   - onChild: (child) => void  子进程回调(用于取消)
//   - askUser: (args, meta) => Promise<string>  等待用户回答
//   - listProjects: (args) => Promise<string>  list_projects 工具的数据源
//     (由 agentRoutes 注入:最近目录/tasks.json/看板统计只有 GUI 侧拿得到)
//   - registerProject: (dir) => Promise<void>  register_project 工具的实现,以及
//     run_command 里"建了仓库就顺手登记进常用目录"那一步的落点(同一个注入、同一个
//     效果)。不注入 = 没有登记能力(CLI 与测试环境),对应工具回一句可照做的说明。
//   - dispatchTask: (payload) => Promise<string>  dispatch_task 工具的实现 —— 派发一条
//     工作台任务。同样由 agentRoutes 注入，但**只在主 Agent 控制台发起的对话里**注入
//     （别的入口不注入 = 那个入口没有派发能力，工具会回一句可照做的 unavailable）
//   - taskStatus: (args) => Promise<string>  task_status 工具的数据源 —— 查看板任务
//     状态与最近一次执行结果。由 agentRoutes 注入（tasks.json / jobs 只有那一层拿得到）；
//     不注入（CLI / 测试）= 工具回一句可照做的说明。
//   - getContextBlock: ({locale}) => Promise<string>  工作区状态快照的摘要块
//     (由 agentRoutes 注入,实现在 routes/aiContext/:七个板块的摘要 + 落盘文件路径)
//   - requestBudget: { maxChars, maxMessages, maxUserChars }  每轮请求的上下文预算
//        （解析自全局配置 aiMaxRequestChars，见 cli/ai/context.js 的 resolveRequestBudget）。
//        不传时 prepareRequestMessages 走默认值，行为与改造前一致。
//   - promptSection: 用户固定提示词（g ai 默认提示词 + 派发提示词，见 chatPrompts.js）。
//        **不传（undefined）= 自己现读**：这样定时任务那条链路（scheduler.js 直接调
//        本函数）不必重复接一次线。显式传 '' = 本轮确定不带（调用方已经解析过）。
//        只进请求副本，不落 session.messages —— 改设置立刻生效，历史会话不被腌进旧规则。
//   - dispatchPolicySection: 「派活」策略段（主动派 / 只在要求时派 / 无人值守）。
//        **不传 = 没有这一段** —— 刻意不让本函数自己读配置：定时任务与交互式对话
//        要的是两套策略，由调用方决定（见 chatPrompts.buildDispatchPolicySection）。
//        同样只进请求副本。
//   - resume: true 时**不再压入 user 消息**，直接拿着会话现有的尾巴继续跑。
//        用于"重试上一轮"：失败那轮留下的 user + 工具结果都还在，再发一遍 user
//        会让模型看到两条同样的请求 + 已经跑完的工具结果。
//   - streamFn: LLM 传输函数，默认就是共享的 streamChatOnce。**只给测试留的接缝**
//        （单测要整体关掉自动重试，真等退避会让一个用例跑成分钟级），
//        生产调用点一律不传 —— 传了就等于换了一份传输实现。
//
// 扩展层（Skill + MCP）不在参数里：按 cwd 从 agentExtensions.js 的进程内缓存取，
// 整轮一次。三条路径都与 CLI turn.js 对齐 —— 工具表叠 extraTools、调用按 owns()
// 分流、摘要注进请求副本（agentParity.test.js 有守卫）。
//
// 返回: { aborted: boolean, failed?: string, error?: string, usage: { inputTokens, outputTokens, totalTokens, cachedTokens, reasoningTokens } | null }
//   usage 是本轮所有成功 LLM 调用（工具循环里可能多次请求）的用量累计，供路由层落盘 + 推给前端显示。
export async function runAgentTurn({ session, model, fallbackModels = [], userMessage, images = [], cwd, locale, openFilePath, docNote = '', attachments = [], dirStatusBlock = '', workspaceFocusBlock = '', fileSpaceBlock = '', signal, send, onChild, askUser, listProjects, registerProject, dispatchTask, askPeer, listPeers, taskStatus, getContextBlock, requestBudget = null, resume = false, streamFn = streamChatOnce, promptSection, dispatchPolicySection = '', unattended = false, summaryRemindMs = DEFAULT_SUMMARY_REMIND_MS }) {
  const ctx = { cwd, locale, onChild, askUser, listProjects, registerProject, dispatchTask, askPeer, listPeers, taskStatus };

  // 阶段摘要节奏：记录上次「汇报摘要或发出提醒」的时间。提醒不额外调模型，
  // 只捎在下一条工具结果末尾给模型看；超时提醒间隔可通过 summaryRemindMs 覆盖（单测接缝）。
  const summaryRemindMsSafe = Number(summaryRemindMs) > 0 ? Number(summaryRemindMs) : DEFAULT_SUMMARY_REMIND_MS;
  let lastSummaryMarkAt = Date.now();

  // 本入口没有注入实现的工具**不下发**（见 tools.js 的 GUI_ONLY_TOOL_NAMES）。
  // 下发之后模型看见「ask_peer：向另一台电脑上的 g ai 提问」就会去调，然后 1ms 拿到
  // 一句"只在 g ui 可用" —— 白花一轮请求，用户还会以为它在擅自连别的机器
  // （2026-12-11 用户在另一台机器的终端里实测到同一幕）。
  // Web 各入口的注入并不齐（定时任务没有 askPeer、普通对话的派发能力可被闸掉），
  // 所以这里按 ctx 逐个判断，而不是像 CLI 那样一刀切。
  const omitTools = [];
  if (typeof ctx.askPeer !== 'function') omitTools.push('ask_peer');
  if (typeof ctx.listProjects !== 'function') omitTools.push('list_projects');
  if (typeof ctx.registerProject !== 'function') omitTools.push('register_project');
  if (typeof ctx.dispatchTask !== 'function') omitTools.push('dispatch_task');
  if (!ctx.taskStatus) omitTools.push('task_status');

  // 确保 session.messages 存在
  if (!Array.isArray(session.messages)) session.messages = [];

  // 首轮：注入 system prompt
  if (session.messages.length === 0) {
    session.messages.push({
      role: 'system',
      content: buildWebSystemPrompt({ cwd, locale, toolCount: TOOL_DEFINITIONS.length - omitTools.length })
    });
  }

  // 追加 user 消息：有图片时组装 OpenAI 多模态 content 数组（与 CLI agent.js 一致），否则保持纯字符串。
  // resume 是"接着跑上一轮"，会话尾巴上那条 user（或那批工具结果）就是要发的东西，不能重复压。
  if (resume) {
    // 尾巴上是一条**没有工具调用的 assistant**，说明上一轮其实跑完了（用户点的是操作栏那颗
    // 「重新生成」，不是错误气泡的「重试」）。留着它的话，模型会顺着自己刚写完的答案往下说，
    // 而且会话里会出现两条连着的 assistant —— 重开这条会话能看见两份答案。
    // 摘掉它，语义就干净了：拿同一个问题再问一次。
    const tail = session.messages[session.messages.length - 1];
    if (tail?.role === 'assistant' && !(tail.tool_calls?.length > 0)) session.messages.pop();
  } else {
    const imageParts = (Array.isArray(images) ? images : [])
      .filter(u => typeof u === 'string' && u.startsWith('data:image/'))
      .map(u => ({ type: 'image_url', image_url: { url: u } }));
    session.messages.push({
      role: 'user',
      content: imageParts.length > 0
        ? [{ type: 'text', text: userMessage || ' ' }, ...imageParts]
        : userMessage
    });
  }

  // 工作区状态快照:整轮只取一次(TTL 在生成器内部,见 aiContext/index.js),
  // 不放进循环 —— 否则每执行一次工具调用都要重拼一遍,而这轮对话里它不会变。
  // 取不到就空着跳过:快照是**锦上添花**,不能因为它挂了就让用户这条消息发不出去。
  let workspaceBlock = '';
  if (typeof getContextBlock === 'function') {
    try {
      workspaceBlock = (await getContextBlock({ locale })) || '';
    } catch (err) {
      logger.warn(`[agentChat] 取工作区状态快照失败,本轮跳过注入: ${err?.message || err}`);
      workspaceBlock = '';
    }
  }

  const maxIterations = await resolveMaxToolIterations();

  // 用户固定提示词（g ai 默认提示词 + 派发提示词）：整轮只解析一次 —— 和快照同理，
  // 它在这一轮里不会变，而工具循环每轮都要重拼一次请求。
  // 调用方已经解析过（agentRoutes 为了外部引擎那条链路先解了一次）时不重复读文件；
  // 显式传 '' 同样尊重 —— 那是"确定没有"，不是"没传"。
  let userPromptSection = promptSection;
  if (userPromptSection === undefined) {
    try {
      userPromptSection = await resolveChatPromptSection({ cwd, locale });
    } catch (err) {
      // 取不到就当没配：这是锦上添花，不能因为它挂掉就让用户这条消息发不出去
      logger.warn(`[agentChat] 取用户固定提示词失败,本轮跳过注入: ${err?.message || err}`);
      userPromptSection = '';
    }
  }

  // 预算缺省时在**这里**解析一次，与 prepareRequestMessages 的派生口径一致
  // （不能让它自己兜默认：那样 measureContextUsage 拿到的分母会和实际裁剪用的分母
  //   可能不同，UI 上的进度条就会说谎）。
  const budget = requestBudget || resolveRequestBudget();

  // 扩展层（Skill 清单 + MCP 工具）：按 cwd 进程内缓存，整轮只取一次。
  // CLI 把 promptSuffix bake 进首条 system 消息（进程启动时）；Web 会话是长命的
  // （可以活好几天，期间用户随时可能在广场装新的），所以这里每轮从缓存取、
  // 摘要注进**请求副本** —— 装完立刻生效、老会话也吃得到，也不把当时的清单腌进
  // 磁盘历史（口径同工作区快照：只进副本，不落 session.messages）。
  // 加载失败已在 agentExtensions.js 里降级成空扩展，这里不会抛。
  const extensions = await getWebExtensions({ cwd, locale });

  // MCP 工具按名字分流，口径与 CLI turn.js 逐字对齐：名字属于扩展就走扩展
  // （McpManager.call 内部已把失败翻成错误字符串，不会抛进循环），扩展返回
  // null/undefined（加载后被换掉等边角）时回落内置工具。没装扩展时 owns() 恒为
  // false，等价于直接调内置工具，零开销。
  const executeOne = extensions
    ? async (name, args, toolCtx) => {
        if (extensions.owns?.(name)) {
          const output = await extensions.execute(name, args, toolCtx);
          if (output !== null && output !== undefined) return output;
        }
        return executeTool(name, args, toolCtx);
      }
    : executeTool;

  // 模型候选链：主模型排第一，按配置顺序补备用模型（最多 MAX_FALLBACK_MODELS 个，
  // 同一 baseURL+model 去重）。为什么在这里逐请求尝试、而不是路由层整轮重试：
  // 工具循环里每一轮都是一次独立的 LLM 请求，额度用完可能发生在第 1 轮也可能发生在
  // 第 N 轮；整轮重试会把已经执行过的工具再跑一遍，换模型只能落在单次请求粒度上。
  const modelCandidates = [];
  {
    const seen = new Set();
    const keyOf = m => `${String(m?.baseURL || '').trim().replace(/\/+$/, '').toLowerCase()}\u0000${String(m?.model || '').trim().toLowerCase()}`;
    // 主模型（用户选的 / 默认的）永远第一个试；备用候选按健康度排 ——
    // 不在冷却的在前、冷却中的排最后（见 utils/modelHealth.js），稳定排序
    const orderedFallbacks = orderCandidatesByHealth(Array.isArray(fallbackModels) ? fallbackModels : []);
    for (const m of [model, ...orderedFallbacks]) {
      if (!m || typeof m !== 'object') continue;
      const valid = Boolean(String(m.baseURL || '').trim() && String(m.model || '').trim());
      if (valid) {
        const key = keyOf(m);
        if (seen.has(key)) continue;
        seen.add(key);
      } else if (m !== model) {
        continue;   // 缺 endpoint / 模型名的备用条目发出去也只能报错，直接跳过
      }
      modelCandidates.push(m);
      if (modelCandidates.length >= MAX_FALLBACK_MODELS) break;
    }
    if (modelCandidates.length === 0) modelCandidates.push(model);
  }
  // 当前选中的候选下标：一轮里切到备用模型后，后续工具循环直接接着用它，
  // 不再每一轮都去撞一次已经失败的默认模型。
  let activeCandidateIdx = 0;
  // 本轮 token 用量累计（normalizeUsage 形状）。工具循环里每次成功请求都累加；
  // 失败 / fallback 抛错的请求没有 result.usage，天然不会算进来（只算成功那次）。
  let turnUsage = null;

  for (let iter = 0; iter < maxIterations; iter++) {
    // 每轮都从完整会话记录重新构建一次请求副本:条数/token 双预算 → 被丢掉的旧消息
    // 摘录成一条梗概 → 旧图片降级 → provider 兼容消毒。
    // 只作用于副本,session.messages 保持完整(与 CLI 的磁盘口径一致)。
    // 预算来自 requestBudget(全局配置 aiMaxRequestTokens 的解析结果)。
    const messages = prepareRequestMessages(session.messages, { locale, ...budget });
    // 请求级上下文：用户固定提示词 + 工作区状态快照 + 常用目录状态 + 当前打开的文档
    // + 本轮附件路径 + 扩展层摘要（只改副本，不落 session.messages，下一轮不重复累积）
    injectRequestContext(messages, { cwd, openFilePath, docNote, attachments, locale, workspaceBlock, dirStatusBlock, workspaceFocusBlock, fileSpaceBlock, promptSection: userPromptSection, dispatchPolicySection, extensionSection: extensionPromptSuffix(extensions, locale) });

    // 上下文占用：在**请求发出去之前**量一次，发给 UI 画圆环。
    // 为什么必须在发之前：provider 的真实 usage（input_tokens）要等响应回来才有，
    //   而用户想知道的是"这次会带多少过去"—— 那只能在发之前量。
    // 为什么每轮都发：工具循环里上下文是**持续增长**的，只发一次的话
    //   用户看到的永远是第一轮那个数字，直到对话结束才发现早就满了。
    const usage = measureContextUsage(messages, { ...budget, transcript: session.messages });
    send({ type: 'context', usage });

    let result = null;
    // 断点事件：告诉前端"从这里开始是这一次请求要写的内容"。
    // 前端收到自动重试时按它回退 —— 只丢失败那次吐的字，本轮前面几轮说过的话留着。
    send({ type: 'attempt', attempt: iter + 1 });
    // 额度用完 / 被限流 / 网关报错时依次换候选模型（最多 MAX_FALLBACK_MODELS 个）。
    // 只在本轮请求还没吐出任何内容（思考也算）时才换：已经流出去半截再换模型，
    // 界面会把同一段话吐两遍。用户取消（Abort）同样不换。
    let requestErr = null;
    // 本轮请求试过的候选（谁失败了、为什么）—— 全失败时报错要把每条都带上，
    // 不能只留最后一个候选的文案（2026-12-30 用户报：主模型 kimi 失败 → 备用 agnes 超时
    // → 备用 opencode 的 key 过期 401，界面只剩 401 那条，看着像 kimi 是 OpenCode 的）。
    const attemptsThisRequest = [];
    for (let ci = activeCandidateIdx; ci < modelCandidates.length; ci++) {
      const candidate = modelCandidates[ci];
      let emitted = false;
      try {
        result = await streamFn({
          model: candidate,
          messages,
          signal,
          // 内置工具是底座;extraTools 是本轮 cwd 的 MCP 工具叠加(transport 里合并,
          // 为空时回落纯内置表)。CLI turn.js 同一个参数,两边口径一致。
          extraTools: extensions?.tools,
          // 只发本入口真能执行的工具（见上面的 omitTools）
          omitTools,
          // 整轮对话（含后续工具调用产生的每一轮请求）复用同一个会话 ID
          sessionId: session.sessionId,
          // 备用候选少退避几次：主模型已失败，此时更要紧的是快点试下一个
          ...(ci > 0 ? { maxRetries: FALLBACK_MODEL_MAX_RETRIES } : {}),
          onToken: ({ thinking, content, toolCalls }) => {
            if (thinking || content || toolCalls) emitted = true;
            if (thinking) send({ type: 'thinking', delta: thinking });
            if (content) send({ type: 'content', delta: content });
          },
          // 传输层自动重试（长静默 / 网关 5xx / 流中断，见 cli/ai/transport.js）：
          // 先告诉前端回退到断点，下一次尝试的增量才不会和上一截拼在一起。
          onRetry: ({ attempt, maxRetries, delayMs, error }) => {
            // 前端收到 retry 会把气泡回退到断点，所以"吐过字"要跟着清零，
            // 否则耗尽重试后会误判成"已经输出过"而不敢换模型。
            emitted = false;
            send({ type: 'retry', attempt, maxRetries, delayMs, reason: error?.message || '' });
          },
        });
        requestErr = null;
        // 成功：健康表里清掉该模型的失败记录，后面排序时它会被优先考虑
        recordModelSuccess(candidate);
        break;
      } catch (err) {
        requestErr = err;
        // 失败：按错误类型让这个模型进冷却（参数类错误不算模型不可用，见 modelHealth.js）
        recordModelFailure(candidate, err);
        attemptsThisRequest.push({
          label: modelLabel(candidate),
          message: String(err?.message || err).trim() || '未知错误',
        });
        const next = modelCandidates[ci + 1];
        // 用户点了停止 / 本轮请求已经往外吐过字 / 没有下一个候选：不再换模型，
        // 按原有失败口径收场（报错、保留尾巴等用户重试）。
        const canSwitch = Boolean(next) && !signal?.aborted && !isAbortLikeError(err) && !emitted;
        if (!canSwitch) break;
        activeCandidateIdx = ci + 1;
        const fromLabel = modelLabel(candidate);
        const toLabel = modelLabel(next);
        const reason = String(err?.message || err).slice(0, 240);
        logger.warn(`[agentChat] 第 ${iter + 1} 轮模型 ${fromLabel} 调用失败，改用 ${toLabel}: ${String(err?.message || err).slice(0, 200)}`);
        // 前端据此提示"模型 X 不可用，已自动切换到 Y"
        send({
          type: 'model_switched',
          from: fromLabel,
          to: toLabel,
          fromModel: candidate.model || '',
          toModel: next.model || '',
          reason,
        });
        // 会话里记下实际在用的模型（左栏 / 会话信息里看到的就是它）
        session.model = `${next.model || ''} (${next.name || ''})`;
        // engineModel 同步落成实际在用的那个：前端刷新会话后靠它显示「现在其实是哪个模型」
        if (next.model) session.engineModel = String(next.model);
      }
    }

    if (requestErr) {
      const err = requestErr;
      // 请求失败**不回滚**刚压入的 user 消息（2026-10-09 改）。
      // 原先是"末尾仍是 user 就弹掉"，为的是让用户重发同一条时历史里不留两份。
      // 现在有正经的「重试」了（前端那颗按钮 → resume 续跑本轮），而续跑的全部意义
      // 就是"接着会话现有的尾巴跑"：尾巴被弹掉的话，续跑会退化成**重跑上一轮**。
      // 留着它还有个更直接的好处：用户发出去的问题不再凭空消失（界面上一直看得见），
      // 带图的那些附件也还在请求副本里，重试不用靠前端重建。
      // ── 无人值守时必须把失败写进历史（2026-12-11） ────────────────────
      // 唤醒轮 / 定时任务的 send 是空壳（没有 SSE 观众），这里只 send 不落库的话，
      // 会话尾巴永远停在一条 tool 结果上：用户重开会话只看到「任务完成通知 + 一串
      // 工具卡片」，既没有正文也没有报错，观感就是"任务完成后没回复"（本机实测
      // 14 条唤醒通知里有 3 条正是这样，其中一条用户后来追问"你没收到通知吗"）。
      // 有观众的对话保持原样：末尾留 user，让「重试」能原样续跑这一条。
      // 日志一并补上 —— 原先这条路径**连 warn 都没有**，事后无从定因。
      // 报错文案：试过多个候选时把每个候选的报错都列出来（与 utils/aiModelFallback.js
      // 的 decorateError 同一口径）；只试了一个也标明是哪个模型，别让用户猜。
      const attemptsList = attemptsThisRequest.length > 0
        ? attemptsThisRequest
        : [{ label: modelLabel(model), message: String(err?.message || err).trim() || '未知错误' }];
      const failText = attemptsList.length > 1
        ? `所有 AI 模型都调用失败：${attemptsList.map(a => `${a.label}（${a.message}）`).join('；')}`
        : `LLM 请求失败（${attemptsList[0].label}）: ${attemptsList[0].message}`;
      logger.warn(`[agentChat] 第 ${iter + 1} 轮 LLM 请求失败${unattended ? '（无人值守）' : ''}: ${failText.slice(0, 600)}`);
      send({ type: 'error', error: failText });
      if (unattended) {
        session.messages.push({
          role: 'assistant',
          content: `[本轮中断] 模型请求失败：${failText}。上面的工具结果已经留在会话里，`
            + '这一轮没有产出正文；稍后会自动补跑，也可以在会话里继续。'
        });
      }
      return { aborted: false, failed: 'request', error: failText, usage: turnUsage };
    }

    const { content, toolCalls } = result;

    // provider 报回来的**真实** token 用量，比 measureContextUsage 的估算准。
    // 回填进同一条 context 事件的两个字段（estimated / actual），UI 优先显示真实值 ——
    // 估算只用于"请求发出去之前"那段时间（以及 provider 不返回 usage 的场合）。
    //
    // 为什么以前没记：CLI 侧有 /stats（src/cli/ai/telemetry.js），Web 侧漏了，
    // 于是 28 个会话文件里 lastTurnStats / sessionStats 全是 null。
    // 这里补上的是**本轮的**真实输入 token；会话累计要等落盘，由路由层负责。
    if (result.usage) {
      turnUsage = addUsage(turnUsage, result.usage);
      send({ type: 'context', usage: { ...usage, actualInputTokens: result.usage.inputTokens ?? null } });
    }

    // 推理内容必须原样带回历史。DeepSeek 系 thinking 模式下带 tool_calls 的 assistant
    // 消息一旦缺 reasoning_content，下一轮回传就被上游 400 拒掉:
    // "The `reasoning_content` in the thinking mode must be passed back to the API"。
    // 口径与 CLI 侧 src/cli/ai/turn.js 的 assistant.reasoning_content 保持一致。
    const withReasoning = msg => (result.reasoning ? { ...msg, reasoning_content: result.reasoning } : msg);

    if (result.aborted) {
      // 用户点了"停止"：把已经流出来的部分正文补进历史，否则磁盘上这一轮只剩一条
      // user 消息，重新打开会话时刚才生成的内容会整段丢失。
      // 半截的 tool_calls 已被 transport 在中止时丢弃，这里只补正文，不会有悬空引用。
      // 落盘由路由层统一负责（中止的轮次同样要写，见 agentRoutes.js）。
      if (content) {
        session.messages.push(withReasoning({ role: 'assistant', content }));
      } else if (unattended) {
        // 无人值守时"中止且没有正文"必须留一条痕迹：否则重开会话只会看到半截工具卡
        // （本机实测：唤醒轮跑到一半被打断，会话尾部永远停在一条 tool 结果上）。
        session.messages.push({
          role: 'assistant',
          content: '[本轮中断] 这一轮被中止，没有产出正文。上面的工具结果已经留在会话里。'
        });
      }
      send({ type: 'error', error: '已取消' });
      return { aborted: true, failed: 'aborted', usage: turnUsage };
    }

    // 无工具调用：本轮结束
    if (toolCalls.length === 0) {
      // 空回复不是"说完了"。2026-11-10 21:00 真栽过一次：上游只回了 reasoning_content，
      // 正文和 tool_calls 都是空的，这里照样落一条 content:null 的 assistant + 空 done ——
      // 前端把这轮当正常收尾，计划卡停在最后一个"进行中"的步骤上，界面看起来像卡死，
      // 其实请求早返回了 200（同一会话之后 25 分钟没有任何事件）。
      // CLI 侧一直有这条兜底（turn.js: `if (!content?.trim()) throw ... emptyResponse`），
      // Web 这条路径漏了。这里补上并说清楚原因：'length' 是撞输出上限，其余多半是上游抖动。
      const text = String(content || '').trim()
      if (!text) {
        const truncated = result.finishReason === 'length'
        logger.warn(`[agentChat] 模型返回空回复（finish_reason=${result.finishReason || '未知'}, `
          + `reasoning=${String(result.reasoning || '').length} 字），未落入历史，等用户重试`)
        send({
          type: 'error',
          error: truncated
            ? '模型输出被截断（达到输出长度上限），这一轮没有产出正文。点「重试」可续跑本轮，或把任务拆小、换个模型再发。'
            : '模型返回了空回复（只有思考过程，没有正文也没有工具调用）。点「重试」可续跑本轮，或换个模型再发。'
        })
        // 无人值守：空回复等于"话没说完就静音"，必须留一条可读的收尾（理由同上）。
        if (unattended) {
          session.messages.push({
            role: 'assistant',
            content: truncated
              ? '[本轮中断] 模型输出被截断（达到输出长度上限），这一轮没有产出正文。'
              : '[本轮中断] 模型返回了空回复（只有思考过程，没有正文也没有工具调用），这一轮没有产出正文。'
          })
        }
        return { aborted: false, failed: truncated ? 'truncated' : 'empty', usage: turnUsage }
      }
      session.messages.push(withReasoning({ role: 'assistant', content: text }))
      send({ type: 'done', content: text })
      return { aborted: false, usage: turnUsage }
    }

    // 有工具调用：assistant(带 tool_calls)入历史
    session.messages.push(withReasoning({
      role: 'assistant',
      content: content || null,
      tool_calls: toolCalls
    }));

    // 单个工具的执行:发 tool_call_start → 执行 → 发 tool_result,返回要入历史的 tool 消息。
    // 抽成函数是为了让"串行批"和"并发批"共用同一条路径(包括参数错误、ask_user 的
    // interactionId 绑定这些边角),两条分支只在**什么时候 push 历史**上不同。
    const runOneTool = async (tc) => {
      const name = tc.function?.name || '';
      const rawArgs = tc.function?.arguments || '';
      const toolCallId = tc.id || name;

      let args;
      try {
        args = rawArgs ? JSON.parse(rawArgs) : {};
      } catch {
        const errResult = `错误: 工具参数不是合法 JSON: ${rawArgs.slice(0, 200)}`;
        if (name !== REPORT_SUMMARY_TOOL_NAME) {
          send({ type: 'tool_call_start', toolCallId, name, argsPreview: rawArgs.slice(0, 200), arguments: rawArgs });
        }
        send({ type: 'tool_result', toolCallId, name, result: errResult });
        return { toolCallId, name, content: errResult };
      }

      // 工具参数预览(前端收起态那一行副标题)。这里截断是**故意的** ——
      // 摘要只负责"一眼看出它在干嘛"。
      const argsPreview = summarizeArgs(name, args);
      if (name !== REPORT_SUMMARY_TOOL_NAME) {
        send({ type: 'tool_call_start', toolCallId, name, argsPreview, arguments: rawArgs });
      }

      // 每个工具一份自己的中止通道：父信号（整轮被停止 / 断开）照旧生效，
      // 额外多一条 —— 下面那个兜底一旦判定"它回不来了"，就把这一份 abort 掉，
      // 让**真的还在跑的东西**收到取消（最要紧的是 ask_peer：跨机器那一跳必须
      // 主动掐断，否则对端会继续跑完、会话闸一直占着，后续提问全撞 SESSION_BUSY）。
      // 只用父信号的话，放弃等待只是"不等了"，对端的轮次毫不知情。
      const toolAbort = new AbortController();
      const abortTool = () => { try { toolAbort.abort(); } catch {} };
      if (signal?.aborted) abortTool();
      else signal?.addEventListener?.('abort', abortTool, { once: true });

      const toolCtx = {
        ...ctx,
        signal: toolAbort.signal,
        // run_command 执行期间的增量输出 → 前端实时显示。
        // 只用于展示,不进会话历史 —— 历史里存的仍是带 exit code 的最终结果。
        onOutput: (chunk) => {
          const text = String(chunk || '');
          if (text) send({ type: 'tool_output', toolCallId, name, chunk: text });
        },
      };
      if (name === 'ask_user' && typeof ctx.askUser === 'function') {
        toolCtx.askUser = askArgs => ctx.askUser(askArgs, {
          sessionId: session.sessionId,
          interactionId: toolCallId,
          send,
          signal,
        });
      }
      // 工具调用要有"最迟什么时候回来"的兜底。
      //
      // 各工具自己的超时只保证"子进程被杀掉 / 请求被 abort"，保证不了**这个 Promise
      // 一定落地**：run_command 前后还挂着 augmentEnvPath（读注册表）、platformGuard
      // （where 探测）、registerProject（登记常用目录）这些没有超时的 await。
      // 2026-11-07 实测栽过一次：一轮停在这里 29 分 25 秒，会话闸被占死、SSE 再没吐过
      // 一个字节，finally 永远不跑 —— 既不落盘也不 res.end()，界面只能一直"生成中"。
      // 所以按工具自己的预算再包一层：走到了就说明它回不来，不是它慢。
      const guardMs = toolGuardMs(name, args);

      // 阶段摘要：不生成普通工具卡片、不发工具气泡事件，改发独立的 summary 事件；
      // 但返回 tool 结果文本给外层写进 session.messages，保证 OpenAI tool_call 配对完整、刷新可回放。
      if (name === REPORT_SUMMARY_TOOL_NAME) {
        try {
          const summaryText = String(args?.summary ?? '').trim().slice(0, MAX_REPORT_SUMMARY_LENGTH);
          const rawOut = await executeTool(REPORT_SUMMARY_TOOL_NAME, args, toolCtx);
          const { text: outText } = splitToolOutput(rawOut);
          if (summaryText) {
            const at = Date.now();
            lastSummaryMarkAt = at;
            send({ type: 'summary', summary: summaryText, at });
          }
          return { toolCallId, name, content: outText };
        } finally {
          signal?.removeEventListener?.('abort', abortTool);
        }
      }

      let output;
      try {
        output = guardMs
          ? await runWithToolGuard(() => executeOne(name, args, toolCtx), guardMs)
          : await executeOne(name, args, toolCtx);
      } catch (err) {
        if (err?.code !== TOOL_STALLED) throw err;
        // 放弃等待 ≠ 什么都不做：先把这一份的中止信号打出去，正在跑的请求 /
        // 子进程才会真的收手（ask_peer 的跨机器那一跳靠它把对端那一轮掐掉）。
        abortTool();
        // 放弃等待，但把话说清楚回喂给模型：它还能换个做法继续，用户也不必重开一轮。
        // 被放弃的那个 Promise 由它自己的超时收尾（execCommand 会 taskkill /T）。
        logger.warn(`[agentChat] 工具 ${name} 超过 ${Math.round(guardMs / 1000)}s 未返回，放弃等待并回喂错误`);
        output = `错误: ${err.message}（已放弃继续等待，可能卡在不响应中止的 await 上）。`
          + '请换一种做法、缩小范围或分步重试；原操作可能已在后台完成，先核实再重复执行。';
      } finally {
        // 父信号的监听不能挂着（一轮几十个工具调用，会一直累积）
        signal?.removeEventListener?.('abort', abortTool);
      }
      // read_image 会返回 { text, images }。前端只吃文本(result 是字符串,
      // 直接把对象丢过去会渲染成 "[object Object]"),图片进会话历史里的
      // 多模态 tool 消息 —— 模型看得见图,用户看到的是"已读取图片 xxx.png"。
      const { text: outText, images: outImages } = splitToolOutput(output);
      // 后台命令：这一轮的工具调用已经返回（模型能接着干活），但进程还活着。
      // 带上 status 让前端别把卡片标成"完成"—— 绿勾会让人以为 dev server 跑完了。
      const isBackground = name === 'run_command' && args?.run_in_background === true;
      // 后台任务刚结束（进程自己退出 / 被 kill）：叫前端把那张"运行中"的卡收尾
      const endedBg = name === 'background_task' && args?.id && backgroundTaskRunning(args.id) === false
        ? args.id
        : undefined;
      send({
        type: 'tool_result',
        toolCallId,
        name,
        result: outText,
        ...(isBackground ? { status: 'background' } : {}),
        ...(endedBg ? { endsBackground: endedBg } : {}),
      });
      return { toolCallId, name, content: toolMessageContent(outText, outImages) };
    };

    // 执行工具。连续的只读工具并发跑(分组规则与 CLI turn.js 共用 tools.js 的
    // splitToolBatches),写类 / 命令 / 问用户仍串行 —— 它们有顺序依赖或要占住交互。
    // 前端按 toolCallId 更新卡片,谁先完成谁先亮 "done";而**入历史**的顺序必须
    // 与 assistant.tool_calls 一致,所以统一等这一批全部结束再按 batch 顺序 push。
    for (const batch of splitToolBatches(toolCalls)) {
      const results = batch.parallel
        ? await Promise.all(batch.calls.map(tc => runOneTool(tc)))
        : [await runOneTool(batch.calls[0])];
      for (const r of results) {
        session.messages.push({ role: 'tool', tool_call_id: r.toolCallId, name: r.name, content: r.content });
      }
    }

    // 超时提醒：距上次摘要（或上次提醒）超过阈值、且本轮工具里模型已经主动调了 report_summary 时不催。
    // 只在给模型的工具结果末尾附一句提醒，不改历史 system 提示词、不额外发起 LLM 调用。
    const nowForSummary = Date.now();
    const alreadyReportingThisRound = toolCalls.some(tc => tc.function?.name === REPORT_SUMMARY_TOOL_NAME);
    if (!signal?.aborted && !alreadyReportingThisRound && nowForSummary - lastSummaryMarkAt >= summaryRemindMsSafe) {
      lastSummaryMarkAt = nowForSummary;
      const tail = session.messages[session.messages.length - 1];
      if (tail && tail.role === 'tool') {
        const en = String(locale || '').startsWith('en');
        const reminder = en
          ? '[System reminder] It has been a while since your last stage summary was shown to the user. Before your next action, call report_summary once with a concise 2-4 sentence progress summary (what is done, current status/findings, what you will do next). Stage summaries belong to report_summary; keep content for your final answer.'
          : '[系统提醒] 距上次向用户展示阶段摘要已有一段时间。在继续下一步操作前，请先调用一次 report_summary，用 2~4 句话简要汇报：目前已完成什么、当前进展/发现了什么、接下来做什么。过程摘要请走 report_summary，正文 content 留给最终答复。';
        if (typeof tail.content === 'string') tail.content = `${tail.content}\n\n${reminder}`;
        else if (Array.isArray(tail.content)) tail.content = [...tail.content, { type: 'text', text: reminder }];
        else tail.content = reminder;
      }
    }
    // 工具结果全部入历史后继续循环，让模型基于结果决定下一步
  }

  // 达到最大迭代次数
  const limitMsg = `已达单轮最大工具调用次数(${maxIterations})，本轮结束。如需继续请再发一条消息。`;
  send({ type: 'done', content: limitMsg });
  // 这条 done 原先只发给观众、不进历史：无人值守时观众是空壳，等于什么都没说，
  // 会话尾部就停在最后一条 tool 上。落一条 assistant 让它自解释。
  if (unattended) session.messages.push({ role: 'assistant', content: `[本轮中断] ${limitMsg}` });
  return { aborted: false, failed: 'max-iterations', usage: turnUsage };
}

// 扩展层摘要（Skill 清单 + MCP 连接状态）。取不到就当没有 —— 它是增量能力，
// 不该因为摘要拼不出来影响整轮对话。口径与 CLI 的 extensionSuffix 同一份文本。
function extensionPromptSuffix(extensions, locale) {
  try {
    return extensions?.promptSuffix?.(locale) || '';
  } catch {
    return '';
  }
}

// 工具参数简短摘要(给前端展示)
function summarizeArgs(name, args) {
  try {
    switch (name) {
      case 'run_command':
        // 后台命令要一眼看得出来(否则和普通命令长得一样,用户以为跑完了)
        return (args.run_in_background ? '[后台] ' : '') + String(args.command || '').slice(0, 200);
      case 'background_task': {
        const action = String(args.action || 'read');
        if (action === 'list') return '列出后台任务';
        if (action === 'kill') return `停止 ${args.id || '?'}`;
        const wait = Number(args.wait_seconds) || 0;
        return `${args.id || '?'}${wait ? ` · 等 ${wait}s` : ''}`;
      }
      case 'read_file':
      case 'read_image':
      case 'write_file':
      case 'edit_file':
        return String(args.path || '');
      case 'list_files':
        return String(args.path || '.');
      case 'search_text':
        return String(args.pattern || '');
      case 'update_plan': {
        const steps = normalizePlanSteps(args.steps ?? args.todos ?? args.plan);
        const why = String(args.explanation || '').replace(/\s+/g, ' ').trim();
        return [summarizePlan(steps), why].filter(Boolean).join(' — ').slice(0, 200);
      }
      default:
        return JSON.stringify(args).slice(0, 200);
    }
  } catch {
    return '';
  }
}

// ── 请求级上下文注入（用户固定提示词 / 工作区状态 / 常用目录状态 / 文件空间对话 / 本轮附件 / 扩展层摘要） ──
// 把"用户配的两块固定提示词""工作区各板块的状态摘要""常用目录那批目录的 Git 状态"
// "用户当前打开的文件""宿主补充的当前上下文（docNote）""本轮附件的落盘路径"与
// "扩展层摘要（Skill + MCP）"追加到
// **请求副本**的 system 消息末尾：只影响这一次请求，session.messages 与磁盘历史保持
// 原样，下一轮也不会重复累积。
//
// ⚠️ 工作区快照**必须走这条副本路径，不能塞进 session.messages 里那条 system 消息**。
// 那条只在首轮 push 一次（见上面 `session.messages.length === 0` 的判断）并会落盘，
// 快照进去就等于永久停在"会话创建那天"——git 分支、任务进度全会是过期的，
// 而且这种错不会报错、只会让模型理直气壮地给出错答案。有单测钉住这一点。
// 常用目录状态同理，而且更严重：它说的是"这一刻"的领先/落后，几小时后必然不同。
// 用户固定提示词同理，但理由换一条：**改设置要立刻生效**，而且它属于"每轮都在的规则"，
// 腌进历史会话等于让用户回看时看到一份过期规则（详见 chatPrompts.js 文件头）。
// 扩展层摘要同理，而且它还多一条：Web 会话长命，bake 进去等于"这个会话再也吃不到
// 新装的 MCP/Skill"——CLI 每启动一个进程重算一次所以没这个问题，Web 必须每轮注副本。
//
// 附件为什么只给路径、不给内容：见 utils/agentAttachments.js 的头注释 —— 非图片附件
// 由服务端落盘，模型自己用 read / grep 按需取，比把几百 KB 文本内联进消息省得多。
// 快照块同理,只给摘要与目录路径,板块正文由模型按需读。
export function injectRequestContext(messages, { cwd, openFilePath, docNote = '', attachments = [], locale, workspaceBlock = '', dirStatusBlock = '', workspaceFocusBlock = '', fileSpaceBlock = '', promptSection = '', dispatchPolicySection = '', extensionSection = '' }) {
  if (!Array.isArray(messages)) return;
  const en = String(locale || '').startsWith('en');

  const parts = [];

  // ⓪ 工作区状态快照（七个板块的摘要 + 落盘目录）。由 aiContext 生成，只在这个副本里。
  if (typeof workspaceBlock === 'string' && workspaceBlock.trim()) {
    parts.push(workspaceBlock.trim());
  }

  // ⓪' 用户为本会话选定的文件空间（或未设定时的指引）。每轮现拼，不进会话历史 ——
  //     同一会话中途换空间时旧块不会留在历史里误导模型。
  if (typeof fileSpaceBlock === 'string' && fileSpaceBlock.trim()) {
    parts.push(fileSpaceBlock.trim());
  }

  // ⓪' 编排台左栏此刻选中的项目（界面焦点，不是工作目录）。只在这个副本里 ——
  //    落进历史的话，下一轮用户换了选择，模型还会拿旧焦点当"这个项目"。
  if (typeof workspaceFocusBlock === 'string' && workspaceFocusBlock.trim()) {
    parts.push(workspaceFocusBlock.trim());
  }

  // ① 常用目录那批目录的 Git 状态（切换工作目录弹窗里的追问才有）。
  //    整块（含"屏幕上那段自动解读"）由 agentRoutes 调 buildDirStatusBlock 拼好传进来 ——
  //    两条链路（内置引擎的副本 / 外部引擎的前缀）用的是同一个字符串，不在两处各拼一遍。
  if (typeof dirStatusBlock === 'string' && dirStatusBlock.trim()) {
    parts.push(dirStatusBlock.trim());
  }

  // ② 当前打开的文档（文件空间对话才有；项目外或等于根目录直接忽略）
  if (openFilePath) {
    const root = cwd || process.cwd();
    let rel = '';
    try {
      rel = path.relative(root, path.resolve(root, openFilePath));
    } catch {
      rel = '';
    }
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const file = rel.split(path.sep).join('/');
      parts.push(en
        ? `The file the user currently has open in the editor is \`${file}\` (relative to the project root). When the user says "this file" / "the current file" / "here", that is what they mean; read it with your tools before assuming its content.`
        : `用户此刻在文件空间打开的文件是 \`${file}\`（相对项目根目录）。用户说"这个文件/当前文件"时默认指它；请先用工具读取内容，不要臆测。`);
    }
  }

  // ②' 宿主补充的当前上下文（思维导图页：导图文件位置 + "生成导图"的输出约定）。
  //    原文由前端给（它才知道面板此刻在什么界面），这里只做转发 —— 同样
  //    只进请求副本，不落 session.messages。
  if (typeof docNote === 'string' && docNote.trim()) {
    parts.push(docNote.trim());
  }

  // ③ 本轮附件：只给绝对路径，内容让模型自己去读
  const files = (Array.isArray(attachments) ? attachments : [])
    .filter(a => a && typeof a.path === 'string' && a.path)
    .slice(0, 20);
  if (files.length > 0) {
    const lines = files.map(a => `- \`${a.path}\`${a.name && a.name !== path.basename(a.path) ? ` (${a.name})` : ''}`);
    parts.push(en
      ? `The user attached ${files.length} file(s) this turn; they were saved to these absolute paths:\n${lines.join('\n')}\nRead them with your tools when relevant (they are NOT inlined here). Do not guess their contents.`
      : `用户本轮附带了 ${files.length} 个文件，已保存到以下绝对路径：\n${lines.join('\n')}\n需要时用工具读取（内容没有内联在这里），不要臆测。`);
  }

  // ④ 扩展层摘要（Skill 清单 + MCP 连接状态）排在最后：与 CLI 一致 ——
  //    扩展是"增量能力"，不该插在权限/环境/规则中间打断阅读。
  //    promptSuffix 自带 `# 已安装的 Skill` / `# 已接入的 MCP 服务` 标题，
  //    且明说"这些外部工具已挂到你的工具列表里"，正好接住基础提示词里那句
  //    "可用工具只有上面列出的 N 个"（N=内置数）—— 两边不打架。
  const hasExtensionSection = typeof extensionSection === 'string' && extensionSection.trim();
  // 派活策略段：**必须**进这个提前返回条件。否则一轮里若恰好没有工作区快照/文档/
  // 附件/固定提示词/扩展，这一段会被静默丢掉 —— 不报错，只是开关不生效。
  const hasDispatchPolicy = typeof dispatchPolicySection === 'string' && dispatchPolicySection.trim();

  if (parts.length === 0 && !(typeof promptSection === 'string' && promptSection.trim()) && !hasDispatchPolicy && !hasExtensionSection) return;

  // 用户固定提示词单独一节，且排在"当前上下文"**前面**：它是每轮都成立的规则，
  // 而当前上下文是这一刻的快照 —— 规则在前、现场在后，读起来才是"先约束后事实"。
  let note = '';
  if (typeof promptSection === 'string' && promptSection.trim()) {
    note += `\n\n# ${en ? 'Standing instructions' : '用户固定提示词'}\n${promptSection.trim()}`;
  }
  // 派活策略紧跟固定提示词：同属"规则"，但它是系统给的、不是用户写的，所以自带标题、不并进去
  if (hasDispatchPolicy) {
    note += `\n\n${dispatchPolicySection.trim()}`;
  }
  if (parts.length > 0) {
    note += `\n\n# ${en ? 'Current context' : '当前上下文'}\n${parts.join('\n\n')}`;
  }
  if (hasExtensionSection) {
    note += `\n\n${extensionSection.trim()}`;
  }
  const sys = messages.find(m => m && m.role === 'system' && typeof m.content === 'string');
  if (sys) sys.content += note;
  else messages.unshift({ role: 'system', content: note.trim() });
}

export { buildWebSystemPrompt };
