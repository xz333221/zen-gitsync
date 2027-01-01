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
import { promises as fs } from 'fs';
import path from 'path';
import chalk from 'chalk';
import { execSync } from 'child_process';
import { CONFIG_FILE } from './paths.js';
import { migrateDataDir } from './dataDirMigration.js';
import { atomicWriteText } from './fsAtomic.js';
// 请求预算的口径（默认值 / 规范化 / 解析公式）住在 cli/ai/context.js —— 那里是
// "每轮请求怎么裁剪"的唯一实现，config.js 只负责把它接到配置项上，不复制公式。
import { normalizeAiRequestTokens, migrateLegacyCharsToTokens, REQUEST_DEFAULT_MAX_TOKENS } from './cli/ai/context.js';
import {
  ensureSplitStore,
  readSplitProjects,
  writeSplitStore,
  deleteProjectConfig,
  isSplitActive,
  splitMarkerExists,
} from './configSplit.js';

// 当前生效的配置文件路径。默认是统一数据目录下的 ~/.zen-gitsync/config.json;
// 只有历史文件搬迁失败(被占用/无权限)时才回退到旧的 ~/.git-commit-tool.json,
// 让应用至少还能以只读方式跑起来,下次启动再试迁移。
let configPath = CONFIG_FILE;
let _configPathReady = null;

/**
 * 确保配置文件已就位(必要时执行一次性数据目录迁移),返回实际使用的路径。
 * 惰性执行且只跑一次;迁移内部不抛错,这里的 catch 只是最后一道保险。
 */
function resolveConfigPath() {
  if (!_configPathReady) {
    _configPathReady = migrateDataDir()
      .then((report) => {
        if (report?.configPath) configPath = report.configPath;
        return configPath;
      })
      .catch(() => configPath);
  }
  return _configPathReady;
}

// 模型中心（ai-model-hub）默认地址。declare 在 defaultConfig 之前，供 modelHub 默认值使用。
export const DEFAULT_MODEL_HUB_URL = 'https://ai.flowdash.cn';

// AI 智能体单轮工具调用上限的可调范围。
// 下限 1 是为了保留"防失控"语义 —— 0 会让智能体一动手就停,没人是这个意图;
// 上限 10000 只防"手改配置写成天文数字"这种明显笔误,不再当成额度保护 ——
// 真要烧光额度,单轮本来就该由用户自己在设置里选的大小负责(2026-10-03: 2000 → 10000)。
const AI_MAX_TOOL_ITERATIONS_MIN = 1;
const AI_MAX_TOOL_ITERATIONS_MAX = 10000;

/**
 * 规范化单轮最大工具调用次数。
 *
 * 非法值(非数字 / NaN / 越界)一律**夹取**到合法区间而不是回退默认值 ——
 * 用户手改成 50000 的意图明显是"想更大",夹到上限比悄悄退回默认小值更贴近意图。
 * 完全无法解析(undefined / 'abc')才返回 null,交给调用方取默认值。
 */
function normalizeAiMaxToolIterations(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n)) return null;
  const int = Math.floor(n);
  if (int < AI_MAX_TOOL_ITERATIONS_MIN) return AI_MAX_TOOL_ITERATIONS_MIN;
  if (int > AI_MAX_TOOL_ITERATIONS_MAX) return AI_MAX_TOOL_ITERATIONS_MAX;
  return int;
}

// 工作台任务执行器白名单。'claude' 是历史默认；'opencode' / 'codex' / 'codebuddy' /
// 'pi' / 'codearts' / 'qoder' / 'mcode' / 'dsh' 为可选执行器（opencode run --format json /
// codex exec --json / codebuddy -p --output-format stream-json -y --port 0 /
// pi --mode json -a / codearts run --format json --auto /
// qodercli -p --output-format stream-json --permission-mode bypass_permissions /
// mcode exec --input - --output-format stream-json --permission full /
// dsh --profile headless --json ... -（DeepSeek Harness，0.3+ 走 NDJSON、0.1.x 走纯文本，
// 模型都跟随各自 CLI 的配置）。
// ⚠️ taskRunner.js 里有一份同名单用于运行时分发（见那里的注释），加执行器两处都要改。
export const TASK_EXECUTORS = ['claude', 'opencode', 'codex', 'codebuddy', 'pi', 'codearts', 'qoder', 'mcode', 'dsh'];

/**
 * 规范化任务执行器。非法值返回 null（交给调用方取默认），不抛错 ——
 * 与 normalizeAiMaxToolIterations 同一套"夹取/兜底"语义。
 */
export function normalizeTaskExecutor(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  return TASK_EXECUTORS.includes(v) ? v : null;
}

/**
 * 规范化「默认主 Agent 引擎」（新建智能体会话使用）：'gai'（内置）或 9 家外部 CLI。
 * 非静态引擎（如 `peer:<id>`）不接收——对端清单是运行期动态的，不能固化进配置。
 * 非法 / 缺省返回 null（交给调用方取默认），语义与 normalizeTaskExecutor 一致。
 */
export function normalizeAgentEngineSetting(value) {
  if (typeof value !== 'string') return null;
  const v = value.trim().toLowerCase();
  if (v === 'gai') return 'gai';
  return normalizeTaskExecutor(v);
}

/**
 * 解析请求上下文预算的 token 值（2026-10-07 字符口径 → token 口径）。
 *
 * 新字段 `aiMaxRequestTokens` 优先；读不到才从**旧字段** `aiMaxRequestChars`
 * 迁移。为什么必须迁移而不是直接回落默认：用户磁盘上的 config.json 已经存着
 * 旧值（本机是 80,000 字符），改字段名后它读不到 → 静默变成 1,000,000 token，
 * 等于把用户的设置清了一轮。迁移是有损的（估算换算），但只发生一次，
 * 且落在用户原意附近。
 *
 * ⚠️ 旧字段**故意不清除**：清了就等于给不出迁移（用户下次读配置时新字段还没写，
 * 旧值已经没了）。代价是"删掉 aiMaxRequestTokens 想回默认"的人会拿到迁移值
 * 而不是默认值 —— 这是**一次性**的错位（保存一次全局设置就会把新字段写上），
 * 比静默清空用户设置好得多。
 */
function resolveRequestTokens(raw) {
  const direct = normalizeAiRequestTokens(raw?.aiMaxRequestTokens);
  if (direct !== null) return direct;
  const migrated = migrateLegacyCharsToTokens(raw?.aiMaxRequestChars);
  if (migrated !== null) return normalizeAiRequestTokens(migrated);
  return defaultConfig.aiMaxRequestTokens;
}

/**
 * 规范化「任务/对话结束提示」的通道开关（页面提示 / 浏览器通知 / 提示音共用）。
 * 只接受布尔值，其它类型返回 null（交给调用方取默认），不抛错 —— 与
 * normalizeTaskExecutor 同一套语义。
 *
 * 为什么不做 `!!value`：这个值控制是否弹提示条、是否弹浏览器系统通知，
 * `'false'` 这种字符串被强转成 true 之后用户会在设置里明明关着却照样被弹，
 * 且落盘后一直错下去。
 */
export function normalizeNotifySwitch(value) {
  return typeof value === 'boolean' ? value : null;
}

// ── GUI 启动端口策略（全局配置，跨项目共享）──────────────────────────
// 2026-12-24：随机端口每次启动 origin 都变，浏览器通知授权要重新点一遍；
// 默认改为「范围内顺序」——从 4000 起找第一个空闲端口，通常每次都是 4000，权限与
// localStorage 都稳定。仍可在设置里切回随机或改端口范围（1024-65535，含两端）。
export const STARTUP_PORT_LOWER_BOUND = 1024;
export const STARTUP_PORT_UPPER_BOUND = 65535;
export const DEFAULT_STARTUP_PORT_MODE = 'sequential';
export const DEFAULT_STARTUP_PORT_MIN = 4000;
export const DEFAULT_STARTUP_PORT_MAX = 6000;

/**
 * 规范化启动端口分配方式：仅接受 'sequential' | 'random'，其它返回 null。
 */
export function normalizeStartupPortMode(value) {
  return value === 'sequential' || value === 'random' ? value : null;
}

/**
 * 规范化单个端口号：只接受 [1024, 65535] 的整数，其它返回 null。
 */
export function normalizeStartupPortNumber(value) {
  if (value === undefined || value === null || value === '') return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n < STARTUP_PORT_LOWER_BOUND || n > STARTUP_PORT_UPPER_BOUND) {
    return null;
  }
  return n;
}

/**
 * 解析启动端口范围：两端都合法且 min <= max 才采用，否则整体回落默认 [4000, 6000]。
 */
export function resolveStartupPortRange(raw) {
  const min = normalizeStartupPortNumber(raw?.startupPortMin);
  const max = normalizeStartupPortNumber(raw?.startupPortMax);
  if (min !== null && max !== null && min <= max) {
    return { startupPortMin: min, startupPortMax: max };
  }
  return {
    startupPortMin: DEFAULT_STARTUP_PORT_MIN,
    startupPortMax: DEFAULT_STARTUP_PORT_MAX,
  };
}

/**
 * 从原始 config 对象解析出 resolveStartPort 需要的参数（服务端启动时用）。
 * 注意返回键名必须是 min/max（resolveStartPort 的入参口径），不是 startupPortMin/Max。
 */
export function resolveStartupPortConfig(raw) {
  const range = resolveStartupPortRange(raw);
  return {
    mode: normalizeStartupPortMode(raw?.startupPortMode) ?? DEFAULT_STARTUP_PORT_MODE,
    min: range.startupPortMin,
    max: range.startupPortMax,
  };
}

// 「预设提示词」（智能体视图欢迎页的快捷卡片）的上限。
// 只防"手改配置把 UI/请求写爆"，不是产品硬约束：卡片区是自适应网格，
// 12 条在常见窗口里已经铺满；label 上限覆盖"一句话标题"，prompt 上限
// 覆盖"一段能把要求说全的指令"。
const AGENT_PRESET_PROMPTS_MAX = 12;
const AGENT_PRESET_LABEL_MAX = 60;
const AGENT_PRESET_PROMPT_MAX = 4000;

/**
 * 规范化「预设提示词」数组（全局配置，跨项目共享）。
 *
 * 语义约定（2026-10-09 新增）：
 *   · undefined / null  → null（没配过，调用方回落 defaultConfig，即内置 5 条）
 *   · []                → []（**合法值**：显式"恢复内置默认"就是这个表达）
 *   · 非数组 / 任一条目结构坏 → null（整体拒绝：宁可整组回落内置，也不生成
 *     "点了没反应"的半截卡片。UI 保存前会防呆，这条主要兜手改 config.json）
 *   · 正常数组 → 清洗后的副本：trim、去重/补 id、超长截断、超条数截断
 *     （超量与超长属于"手笔太大"，夹取比整组丢掉更贴近用户意图，
 *     与 normalizeAiMaxToolIterations 的越界夹取同一套语义）
 */
export function normalizeAgentPresetPrompts(value) {
  if (value === undefined || value === null) return null;
  if (!Array.isArray(value)) return null;
  const out = [];
  const seen = new Set();
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const label = typeof item.label === 'string' ? item.label.trim() : '';
    const prompt = typeof item.prompt === 'string' ? item.prompt.trim() : '';
    if (!label || !prompt) return null;
    let id = typeof item.id === 'string' ? item.id.trim() : '';
    // id 缺失或重复都无伤大雅（前端只拿它当 v-for key），补一个稳定且唯一的即可；
    // 真正需要拒绝的是 label/prompt 缺失 —— 那会让卡片点了没反应。
    if (!id || seen.has(id)) {
      let n = out.length + 1;
      id = `preset-${n}`;
      while (seen.has(id)) id = `preset-${++n}-${Math.random().toString(36).slice(2, 5)}`;
    }
    seen.add(id);
    out.push({
      id,
      label: label.slice(0, AGENT_PRESET_LABEL_MAX),
      prompt: prompt.slice(0, AGENT_PRESET_PROMPT_MAX),
    });
    // 超出上限的部分直接放弃检查（反正要截断），避免为"手滑粘贴 500 条"做无谓校验
    if (out.length >= AGENT_PRESET_PROMPTS_MAX) break;
  }
  return out;
}

/**
 * 「按板块的预设提示词」允许的板块 id。必须与前端 utils/agentPresets.ts 的
 * AGENT_PRESET_VIEW_IDS 一致。
 *
 * 白名单之外的键**丢弃**而不是整组拒绝：磁盘上可能留着旧版本删掉的板块（或手改时
 * 写错一个键），一个不认识的板块不该让整份配置失效 —— 与"单个条目不合法就整组拒绝"
 * 是不同层级的判断（条目坏了会点出空卡片，键坏了只是没人读）。
 */
const AGENT_PRESET_VIEW_IDS = [
  'git', 'console', 'editor', 'source-map', 'workbench', 'projects', 'monitor', 'mindmap',
];

/**
 * 规范化「按板块的预设提示词」（全局配置，跨项目/跨板块共享）。
 *
 * 形状：{ [viewId]: [{id, label, prompt}] }
 *
 * 语义约定（2026-10-25 新增）：
 *   · undefined / null → null（没配过，调用方回落 defaultConfig = {}）
 *   · 非普通对象（含数组）/ 任一条目结构坏 → null（整体拒绝，理由同
 *     normalizeAgentPresetPrompts：宁可整组回落内置，也不生成半截卡片）
 *   · 某个板块的值归一化后为空数组 → **不写这个键**（= 该板块没有自定义，
 *     继承「通用」那套）。两种"没有"在磁盘上只留一种表达。
 */
export function normalizeAgentPresetPromptsByView(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const out = {};
  for (const view of AGENT_PRESET_VIEW_IDS) {
    if (!Object.prototype.hasOwnProperty.call(value, view)) continue;
    const normalized = normalizeAgentPresetPrompts(value[view]);
    if (normalized === null) return null;
    if (normalized.length > 0) out[view] = normalized;
  }
  return out;
}

// 「g ai 智能体的默认提示词」上限。
// 2 万字：模型上下文早已到百万级，4000 字连一份运维/项目规范都写不下（实测被静默截断）。
// 只留一个防手改写爆的兜底上限，不再压缩正常使用空间。
const AGENT_DEFAULT_PROMPT_MAX = 20000;

/**
 * 规范化「g ai 智能体的默认提示词」（全局配置，跨项目共享）。
 *
 * 语义约定：
 *   · undefined / null / 非字符串 → null（没配过或手改坏了，调用方回落 defaultConfig，
 *     即空串 = 不注入）—— 与 normalizeAgentPresetPrompts 同一套"坏值不落盘"的口径
 *   · 字符串（**含空串**）→ 截断到上限的副本。空串是合法值（= 清除），照写。
 *
 * 为什么只截断、不 trim：用户可能刻意用空行排版（几段约束），首尾空白在拼进 prompt
 * 时由 buildChatPromptSection 统一 trim —— 落盘保持原样，与派发提示词同一套口径。
 */
export function normalizeAgentDefaultPrompt(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  return value.slice(0, AGENT_DEFAULT_PROMPT_MAX);
}

/** 欢迎页预设提示词来源：'default'（默认/自定义预设）| 'ai'（Agent 按最近对话生成） */
export const AGENT_PRESET_MODES = ['default', 'ai'];

export function normalizeAgentPresetMode(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') return null;
  const mode = value.trim();
  return AGENT_PRESET_MODES.includes(mode) ? mode : null;
}

// ──────────────────────────────────────────────
// 联网搜索（web_search / web_fetch 工具，全局配置，跨项目共享）
// ──────────────────────────────────────────────

/**
 * 联网搜索可选的 provider 白名单。**这里是权威**；前端
 * `utils/webSearchProviders.ts` 里另有一份（只做展示 & 申请入口）。
 *   · firecrawl —— 无 key 也能用（按 IP 限流），注册免费 key 后每月 1,000 credits
 *   · tavily    —— 必须有 key（免费 1,000 credits/月）
 *   · exa       —— 必须有 key（免费 $10 credits/月）
 *   · searxng   —— 自建实例，不需要 key；必须在 baseUrls.searxng 填实例地址
 */
export const WEB_SEARCH_PROVIDERS = ['firecrawl', 'tavily', 'exa', 'searxng'];
// 聚合模式标识（与 src/cli/ai/webSearch.js 的 WEB_SEARCH_AGGREGATE_ID 一致）。
// 作为「默认搜索引擎」的合法取值 = 每次搜索都并发多家、合并去重。
export const WEB_SEARCH_AGGREGATE_ID = 'all';
const WEB_SEARCH_DEFAULT_PROVIDER = 'firecrawl';
const WEB_SEARCH_API_KEY_MAX = 300;
const WEB_SEARCH_BASE_URL_MAX = 300;
const WEB_SEARCH_PROXY_MAX = 300;

/**
 * 规范化「联网搜索」配置（全局配置，跨项目共享）。
 *
 * 形状：{ enabled, provider, apiKeys: {[provider]: key},
 *         baseUrls: {[provider]: url}, proxy }
 *
 * 语义约定：
 *   · undefined / null → null（没配过，调用方回落 defaultConfig = 默认开启 + firecrawl）
 *   · 非普通对象（含数组）→ null（手改坏了，整组回落默认，与 normalizeAgent* 同一口径）
 *   · **单个字段坏只回落该字段**，不整组拒绝 —— 一个 key 写错不该把"开关/代理"也重置
 *   · apiKeys / baseUrls 只保留白名单 provider 的键；非字符串值 → 该键置空串
 *   · proxy 空串是合法值（= 直连），照写；非字符串 → 空串
 */
export function normalizeWebSearch(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const rawKeys = (value.apiKeys && typeof value.apiKeys === 'object' && !Array.isArray(value.apiKeys))
    ? value.apiKeys : {};
  const apiKeys = {};
  const rawBaseUrls = (value.baseUrls && typeof value.baseUrls === 'object' && !Array.isArray(value.baseUrls))
    ? value.baseUrls : {};
  const baseUrls = {};
  for (const p of WEB_SEARCH_PROVIDERS) {
    const v = rawKeys[p];
    apiKeys[p] = typeof v === 'string' ? v.trim().slice(0, WEB_SEARCH_API_KEY_MAX) : '';
    const u = rawBaseUrls[p];
    baseUrls[p] = typeof u === 'string' ? u.trim().slice(0, WEB_SEARCH_BASE_URL_MAX) : '';
  }
  const providerRaw = typeof value.provider === 'string' ? value.provider.trim().toLowerCase() : '';
  // 'all' = 聚合模式，也是合法的默认值（见 src/cli/ai/webSearch.js 的 resolveMode）
  const providerOk = WEB_SEARCH_PROVIDERS.includes(providerRaw) || providerRaw === WEB_SEARCH_AGGREGATE_ID;
  return {
    enabled: typeof value.enabled === 'boolean' ? value.enabled : true,
    provider: providerOk ? providerRaw : WEB_SEARCH_DEFAULT_PROVIDER,
    apiKeys,
    baseUrls,
    proxy: typeof value.proxy === 'string' ? value.proxy.trim().slice(0, WEB_SEARCH_PROXY_MAX) : '',
  };
}

/**
 * 规范化「文件搜索」配置（全局配置，跨项目共享；g ui 启动时传给
 * local-file-picker 的 createFilePickerMiddleware）。
 *
 * 形状：{ autoIndex: boolean, indexRoots: string[] }
 *   · undefined / null / 非普通对象 → null（没配过或手改坏了，调用方回落 defaultConfig）
 *   · autoIndex 非布尔 → 回落 true
 *   · indexRoots 只保留非空字符串（trim 后去重）；非数组 → []（空表示沿用包内置的默认根目录策略）
 *   · 路径只来自用户配置，源码里绝不写死任何本机路径
 */
export function normalizeFileSearch(value) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'object' || Array.isArray(value)) return null;
  const roots = [];
  if (Array.isArray(value.indexRoots)) {
    const seen = new Set();
    for (const item of value.indexRoots) {
      if (typeof item !== 'string') continue;
      const trimmed = item.trim();
      if (!trimmed || seen.has(trimmed)) continue;
      seen.add(trimmed);
      roots.push(trimmed);
    }
  }
  return {
    autoIndex: typeof value.autoIndex === 'boolean' ? value.autoIndex : true,
    indexRoots: roots,
  };
}

/**
 * 三个提示通道（页面提示 / 浏览器通知 / 提示音）的最终取值。
 *
 * 2026-10-05 之前只有「总开关 notifyOnTaskDone + 从属的提示音 notifySoundOnTaskDone」，
 * 浏览器通知没有自己的开关 —— 前台弹 toast、后台发系统通知是自动二选一，而且页面内
 * 首次点击会自动申请通知权限。用户反馈"每次开 GUI 都弹授权框"（默认开 + 自动申请 =
 * 一个从没要过系统通知的人被反复打扰），且想要的三件事本来就该分开配。
 *
 * 现在三个键平级、各自独立，默认值：页面提示开、提示音开、浏览器通知**开**（2026-12-09 起）。
 * 浏览器通知的权限改为「首次用户手势时申请一次」（见 App.vue 的
 * armNotifyPermissionPrompt）—— 既不在一开 GUI 时就弹授权框，也不至于默认开却永远没权限。
 *
 * 旧键 notifyOnTaskDone 只作为**迁移输入**读一次：磁盘上显式 false 且新键都没写过
 * → 三个通道全关（尊重"我以前就是关掉的"，别让老用户升级后被突然弹一脸）。
 * 它不再被写入，也不再是任何东西的前置条件 —— 三通道之间没有从属关系。
 */
function resolveNotifySwitches(raw) {
  const page = normalizeNotifySwitch(raw?.notifyPageOnTaskDone);
  const browser = normalizeNotifySwitch(raw?.notifyBrowserOnTaskDone);
  const sound = normalizeNotifySwitch(raw?.notifySoundOnTaskDone);
  const legacyAllOff = raw?.notifyOnTaskDone === false;
  return {
    notifyPageOnTaskDone: page ?? (legacyAllOff ? false : defaultConfig.notifyPageOnTaskDone),
    notifyBrowserOnTaskDone: browser ?? (legacyAllOff ? false : defaultConfig.notifyBrowserOnTaskDone),
    notifySoundOnTaskDone: sound ?? (legacyAllOff ? false : defaultConfig.notifySoundOnTaskDone),
  };
}

/**
 * 内置的默认模型：**开箱可用**，新装的人不必先去别处申请 key 才能跟 g ai 说话。
 *
 * 为什么要有它（2026-11-01 用户要求）：机器上已经配了七八个模型的人体会不到那个
 * 断点 —— 全新安装打开智能体只会看到"没有可用模型"，连一句"你好"都发不出去。
 * 这里塞一条免费的 agnes-ai 通道，装上就能对话；不想要可以在
 * 设置 → AI 模型配置 里删掉（删光后不会被再塞回来，见 resolveModels）。
 *
 * ⚠️ 这把 key 是**随包公开**的（源码在 GitHub、npm 包里也有），谁装上都能看到。
 * 它是免费额度的体验 key，只适合"能跑通第一次"；额度耗尽的表现是 401/429，
 * 那时用户要么换成自己的 key，要么把这个模型删掉。别把它当生产凭据。
 *
 * 为什么写成函数而不是常量数组：调用方拿到的必须是**新对象**。defaultConfig 会在
 * 每次 loadConfig 里被展开，共享同一份对象字面量意味着任何一处顺手改字段，
 * 都会污染下一个读到它的人。
 */
function builtinModels() {
  return [{
    id: 'model-agnes-3-0-flash',
    name: 'agnes-3.0-flash',
    baseURL: 'https://apihub.agnes-ai.com/v1',
    model: 'agnes-3.0-flash',
    apiKey: 'sk-JG91oJ9qYIbAUWvtlXVd3CBnSBJeM1iGsGd8ZmxK58jEFjkG',
    isDefault: true,
  }];
}

// 默认配置
const defaultConfig = {
  defaultCommitMessage: "submit",
  descriptionTemplates: [],  // 添加描述模板数组
  scopeTemplates: [],
  messageTemplates: [],
  commandTemplates: [
    'echo "{{cmd}}"',
    'npm run dev',
    'npm run build',
    'git status',
    'git add .',
    'git commit -m "{{message}}" --no-verify',
    'git push',
  ],
  lockedFiles: [],  // 添加锁定文件数组
  customCommands: [],  // 添加自定义命令数组
  orchestrations: [],
  startupItems: [],  // 添加项目启动项数组
  startupAutoRun: false,  // 添加启动项自动执行开关
  afterQuickPushAction: {
    enabled: false,
    type: 'command',
    refId: ''
  },
  currentDirectory: '',
  // 提交设置
  isStandardCommit: true,
  skipHooks: false,
  autoQuickPushOnEnter: false,
  autoSetDefaultMessage: false,
  // 默认开启：推送成功后进度弹窗自动关闭，2 秒后消失。
  // 用户可在 设置 → 提交设置 → "Push 完成自动关闭" 单独关闭。
  autoClosePushModal: true,
  pullBeforePush: true,
  // 通用设置
  theme: 'light',  // 主题: light | dark | auto
  locale: 'zh-CN',  // 语言: zh-CN | en-US
  // GUI 启动端口策略（全局配置，下次启动 g ui 生效；规范化见 resolveStartupPortConfig）
  startupPortMode: DEFAULT_STARTUP_PORT_MODE, // sequential | random
  startupPortMin: DEFAULT_STARTUP_PORT_MIN,
  startupPortMax: DEFAULT_STARTUP_PORT_MAX,
  // AI 模型配置
  // 空列表 = 用内置的免费默认模型（见 builtinModels / resolveModels）。
  models: builtinModels(),
  // 模型中心同步（ai-model-hub）：全局配置，只存 config.json 顶层。
  // enabled=true 时从 {url}/v1/sync/models 拉取已启用的模型并合并进 models[]。
  // 规范化见 normalizeModelHubConfig。
  modelHub: defaultModelHubConfig(),
  // AI 智能体单轮最大工具调用次数(防失控)。CLI `g ai` 与 Web 智能体共用,全局生效。
  // 2026-09-20: 40 → 200。40 轮在"读多个文件 → 逐个验证 → 再改"这类任务里很容易触顶,
  // 触顶后本轮被强制结束,用户必须再发一条消息才能接着跑,体感像被截断。
  // 2026-10-03: 200 → 1000。实测"边探边改"的长任务(读多个文件 + 逐个验证 + 提交)200 轮
  // 依然会被顶掉,而顶掉后重发消息要重新把上下文喂一遍,远比多跑几轮贵。
  // 想调小/调大改这个值即可(GUI: 设置 → AI 模型配置)。
  aiMaxToolIterations: 1000,
  // AI 智能体单轮请求的上下文预算（**token**，全局配置，CLI `g ai` 与 Web 智能体共用）。
  //
  // 2026-10-07 一天内调了三次：80,000 字符 → 400,000 字符 → 1,000,000 token。
  // 最终定在 token 口径 + 1M 的理由（详见 cli/ai/context.js 的预算一节）：
  //   · 用户的模型都是 1M 档 —— MiniMax-M3 官方写"up to 1M tokens"，
  //     DeepSeek V4 Flash 官方 API 文档 CONTEXT LENGTH 1M 且默认就是 1M；
  //   · provider 只认 token，用字符当闸门在纯中文内容上会超窗口；
  //   · 成本不是障碍：DeepSeek V4 Flash 输入 ¥1/1M token，**缓存命中只 ¥0.02/1M**
  //     （50 倍差价），而工具循环每轮重发的前缀完全相同，缓存命中率极高。
  //
  // 越界值夹取到 [20,000, 1,000,000]。解析公式见 cli/ai/context.js 的 resolveRequestBudget。
  // 旧字段 aiMaxRequestChars（字符口径）由 resolveRequestTokens 迁移读取。
  aiMaxRequestTokens: REQUEST_DEFAULT_MAX_TOKENS,
  // 智能体视图欢迎页的「预设提示词」快捷卡片（全局配置，CLI 不消费、只有 Web 端用）。
  // 空数组 = 使用前端内置的 5 条默认（zh/en 文案随界面语言走，见 utils/agentPresets.ts）；
  // 非空 = 用户自定义全量（每条 {id, label, prompt}）。归一化见 normalizeAgentPresetPrompts。
  // 这一份是**所有板块的兜底**：某个板块没有单独配置时用它。
  agentPresetPrompts: [],
  // 按板块的「预设提示词」：{ [viewId]: [{id, label, prompt}] }，只收配过的板块。
  // 优先级（前端 resolveAgentPresets）：本板块自定义 > 上面那份通用自定义 > 板块内置 > 通用内置。
  // 归一化见 normalizeAgentPresetPromptsByView。
  agentPresetPromptsByView: {},
  // g ai 智能体的默认提示词（全局配置，跨项目共享）。
  // 和 g ai 对话时每一轮都会拼进系统提示词（Web 智能体视图 / 文件空间面板 / 定时任务，
  // 见 workbench/chatPrompts.js）。空串 = 不注入。
  // 归一化见 normalizeAgentDefaultPrompt。
  agentDefaultPrompt: '',
  // 欢迎页快捷提示词来源：'default' = 上面的预设提示词；'ai' = 按最近对话由模型现场生成
  // （每条带对应文件空间）。全局配置，只有 Web 端消费。
  agentPresetMode: 'default',
  // 思考 / 工具调用 / 正文是否合并展示（全局配置，只有 Web 端消费）。
  // 开启（默认）= 一轮里的思考、工具调用、正文各自汇总到一个气泡（历史行为）；
  // 关闭 = 按发生顺序分段交错展示（思考 → 工具 → 回答 → 再思考…）。
  // 只影响**读取/渲染**，不影响落盘 —— 会话文件里两种口径所需的数据都保留。
  aiMergeTurnTimeline: true,
  // 联网搜索（web_search / web_fetch 工具）。全局配置，CLI `g ai` 与 Web 智能体共用。
  // 默认开启：模型能联网查资料，默认走 firecrawl 的**无 key**接口（按 IP 限流）；
  // 各 provider 的 key 留空即用各自的"免 key / 降级"形态（tavily / exa 没 key 会直接失败）。
  // 代理留空 = 直连；填了就走 undici 的 ProxyAgent（如 http://127.0.0.1:7890）。
  // 归一化见 normalizeWebSearch。
  webSearch: {
    enabled: true,
    provider: 'firecrawl',
    apiKeys: { firecrawl: '', tavily: '', exa: '', searxng: '' },
    baseUrls: { firecrawl: '', tavily: '', exa: '', searxng: '' },
    proxy: '',
  },
  // 全局文件搜索（local-file-picker 的建索引行为）。全局配置，跨项目共享。
  // autoIndex=true 时 g ui 启动约 5 秒后在后台线程增量建索引（~/.file-picker-index.db），
  // 之后文件选择器的全局搜索 / g ai 的 find_files 都走索引；indexRoots 为空表示沿用
  // 包内置的默认根目录策略。归一化见 normalizeFileSearch。
  fileSearch: {
    autoIndex: true,
    indexRoots: [],
  },
  // 工作台任务执行器（claude | opencode | codex | codebuddy）。全局配置，跨项目共享。
  // 决定「执行任务 / 执行子任务 / 从此处开始 / 简单任务续聊」这条链路
  // 默认 spawn 哪个本地 CLI；执行入口可以按次覆盖（见 workbench 执行路由）。
  taskExecutor: 'claude',
  // 默认主 Agent 引擎（新建智能体会话使用）：'gai' 内置 | TASK_EXECUTORS 里的外部 CLI。
  // 只在「智能体视图 → 设置」里改；已建立的会话仍按自己的 engine 锁定，可随时新建会话套用默认值。
  agentEngine: 'gai',
  // Worktree 隔离的**全局总开关**（2026-11-27，默认开）：工作台任务执行时是否
  // 允许进独立工作树。关掉后所有任务直接在项目目录执行，任务上的三态开关
  // （task.worktree）随之失效 —— 唯一的例外是已有 worktree 的**续聊轮**仍按
  // 上一轮实际模式走（CLI 会话按 cwd 索引，强行换目录会把会话续断）。
  // 非布尔值不落盘，规范化与提示通道开关同一套（normalizeNotifySwitch）。
  worktreeIsolation: true,
  // 任务 / 对话执行结束提示的三个通道（全局）。三者**平级且互相独立**，
  // 见 resolveNotifySwitches 的注释（2026-10-05 从"总开关 + 提示音子开关"拆过来）。
  //
  // 页面提示（默认开）：结束时在页面内弹一条 ElMessage。
  // 浏览器通知（默认开，2026-12-09 起）：页面在后台/别的窗口时发系统通知。它要申请
  //   浏览器通知权限，但不在一开 GUI 时就申请 —— 权限改由"首次用户手势"申请一次
  //   （见 App.vue 的 armNotifyPermissionPrompt）；用户拒绝过就不再打扰，设置里如实标出。
  //   历史配置里显式写了 false 的**不迁移**：那是用户自己关的，升级不该替他打开。
  // 提示音（默认开）：跑完 / 出错误各响一声，主动停止不响。
  //   音源是 CC0 资源（src/ui/client/public/sounds/），见同目录 CREDITS.txt。
  notifyPageOnTaskDone: true,
  notifyBrowserOnTaskDone: true,
  notifySoundOnTaskDone: true,
  // UI 状态（跨项目共享，存到顶层 ui 对象）
  // 之前散落在 localStorage，因随机端口启动而失效，迁到文件持久化
  ui: {
    layout: { leftRatio: 0.25, midRatio: 0.375, rightRatio: 0.375, topRatio: 0.5 },
    fileListViewMode: 'list',          // 'list' | 'tree'
    fileDiffSplitPercent: 35,          // 15-85
    commandConsole: {
      expanded: true,
      useTerminal: true,
      showTerminalSessions: true,
      splitPercent: 25,                // 15-85
    },
    editorAutoSave: false,
    // 文件空间的文件树是否定时静默刷新（捕获编辑器/外部工具产生的改动）。
    // 关掉后只能手动点「刷新」按钮，适合大目录/网络盘（见 EditorView 的轮询注释）。
    fileTreeAutoRefresh: true,
    // 顶栏工具图标（VSCode / Claude Code / Codex / …）中**隐藏**的那几个。
    // 白名单式的默认空数组：以后新增工具默认就固定显示，不需要回头改默认值。
    // 未勾选（= 落在本数组里）的工具连同未安装的一起收进顶栏右侧「更多」菜单。
    headerToolsHidden: [],
    // 工作台任务执行器「上次用过/选过的那个」（claude | opencode | codex | codebuddy），null = 还没选过，
    // 回落顶层 taskExecutor（设置里配的默认值）。两者**故意分开**：后者是"配置的默认"，
    // 前者是"上次用的"，语义不同，合并就再也分不清哪个是用户主动配的。
    // 2026-09-30: 原先记在 localStorage（键 zen-gitsync-task-executor），而 GUI 每次启动都换一个
    // 随机端口（见 utils/startServerOnAvailablePort.js —— 端口被占就往后找），
    // 浏览器按 origin（协议+主机+**端口**）隔离 localStorage，所以每开一次就是一个新桶，
    // "记住上次"从来没生效过。跟本对象其它字段一样落文件。
    lastTaskExecutor: null,
    // 派活执行器各自配置的模型：{ [executorId]: modelName }（空串 = 未配置 / 跟随默认）。
    // 派发时按「本任务显式指定 > 执行器配置 > 模型中心默认」取值，解析见
    // workbench/executorModel.js。默认空对象；读盘时做归一化（只留字符串值）。
    dispatchExecutorModels: {},
  }
};

/**
 * 规范化 ui.dispatchExecutorModels：只保留普通对象里的字符串值（trim），
 * 非对象一律回落 {}，非字符串值丢弃（手改配置写成数字/对象不该让派发报错）。
 */
export function normalizeDispatchExecutorModels(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [rawKey, rawVal] of Object.entries(value)) {
    if (typeof rawKey !== 'string') continue;
    const key = rawKey.trim();
    if (!key || typeof rawVal !== 'string') continue;
    out[key] = rawVal.trim();
  }
  return out;
}

/** 读盘时归一化 ui 段：保留原始字段，仅把 dispatchExecutorModels 收成干净形状 */
function normalizeUiConfig(rawUi) {
  const base = (rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi))
    ? { ...rawUi }
    : { ...defaultConfig.ui };
  base.dispatchExecutorModels = normalizeDispatchExecutorModels(base.dispatchExecutorModels);
  return base;
}

// 规范化项目路径作为配置键
function normalizeProjectPath(p) {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

// 缓存当前项目的唯一键。git 根目录在一个进程生命周期内通常不变
// (用户极少在 CLI 运行中 cd 出去),缓存命中后省掉一次同步 git 子进程
// (Windows 上 ~30-100ms,是 CLI 冷启动最大的单点延迟来源)。
// invalidateCurrentProjectKey() 在 process.chdir / fs.js 的 /api/change_directory
// 之类"cwd 改变"的场景下被调用,保证缓存不变成 stale。
let _currentProjectKeyCache = null;
let _currentProjectKeyCwd = null;

function getCurrentProjectKey() {
  const cwd = process.cwd();
  // cwd 没变 + 已有缓存:直接返回
  if (_currentProjectKeyCache && _currentProjectKeyCwd === cwd) {
    return _currentProjectKeyCache;
  }
  let key = null;
  try {
    const gitRoot = execSync('git rev-parse --show-toplevel', {
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 5000, windowsHide: true,
    }).trim();
    if (gitRoot) key = normalizeProjectPath(gitRoot);
  } catch (_) {
    // 非 Git 项目或 git 不可用，降级到 CWD
  }
  if (!key) key = normalizeProjectPath(cwd);
  _currentProjectKeyCache = key;
  _currentProjectKeyCwd = cwd;
  return key;
}

/**
 * 主动让项目键缓存失效。fs.js /api/change_directory 等修改 process.cwd
 * 的代码必须在 chdir 之后调一次,否则下一次 loadConfig/saveConfig 还会
 * 命中旧 key,写到错误项目的配置容器里。
 */
function invalidateCurrentProjectKey() {
  _currentProjectKeyCache = null;
  _currentProjectKeyCwd = null;
}

// 注意:Node.js 的 process 对象**不会**因为 process.chdir(path) 自动派发
// 'chdir' 事件(只有 cwd 包装器才会,API 文档明确标注不可靠)。所以这里
// 不挂 process.on('chdir', ...) —— 任何修改 cwd 的代码路径
// (fs.js 的 /api/change_directory 等)必须显式 import 并调用
// invalidateCurrentProjectKey(),否则下一次 loadConfig/saveConfig 还会
// 命中旧 key,写到错误项目的配置容器里。

// 从磁盘读取原始配置对象
//
// 缓存策略:单进程内 safeLoadRaw 的结果缓存,所有 loadConfig / saveConfig /
// saveRecentDirectory 等路径共享,避免每次都重新打开文件 + JSON.parse。
// 写盘( writeRawConfigFile )时主动失效缓存,保证下一次读看到最新值。
//
// 多进程一致性(2026-08-07):之前缓存不感知外部进程修改 —— 一个 g ui 实例
// 改了模型配置,另一个实例要重启才能看到。现在缓存命中时先 fs.stat 比对
// mtimeMs + size(一次 stat 系统调用,远低于 open+read+parse 的开销),
// 签名不一致则自动重读,等价于"懒加载版 fs.watch",且无 watcher 生命周期 /
// CLI 进程退出阻塞的问题。
let _rawConfigCache = null; // { value, existed, mtimeMs, size } | null(null = 失效/未缓存)

// 取配置文件签名(mtimeMs + size);文件不存在返回 null,stat 异常返回 undefined(表示"未知")
async function statConfigSignature() {
  try {
    const st = await fs.stat(configPath);
    return { mtimeMs: st.mtimeMs, size: st.size };
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    return undefined;
  }
}

// 判断缓存是否仍新鲜。
//
// ⚠️ 必须通过参数接收快照,不能在函数内直接闭包引用模块级 _rawConfigCache:
// 本函数第一个 await(fs.stat)会让出事件循环,并发路径(writeRawConfigFile 尾部、
// fs.js 的 chdir)可能在这个窗口内调用 invalidateRawConfigCache() 把它置 null,
// 恢复执行后再解引用就抛 "Cannot read properties of null (reading 'existed')"。
// 该 await 在 safeLoadRaw 的 try 之外,错误会一路冒到 loadConfig 并被包成
// "系统配置文件JSON格式错误" —— 报错信息完全误导(磁盘上的文件其实是合法 JSON)。
async function isRawConfigCacheFresh(cache) {
  if (!cache) return false;
  const sig = await statConfigSignature();
  if (sig === undefined) {
    // stat 异常(权限等):保守沿用缓存,避免把本来可读的状态打成错误
    return true;
  }
  if (sig === null) {
    // 文件当前不存在:缓存也说"不存在"才算新鲜;缓存有值但文件被外部删了 → 需重走读取路径
    return !cache.existed;
  }
  if (!cache.existed) return false; // 外部进程新建了配置文件 → 需重读
  return sig.mtimeMs === cache.mtimeMs && sig.size === cache.size;
}

async function readRawConfigFile() {
  // 缓存的新鲜性校验统一收敛在 safeLoadRaw,这里不另开快速通道,
  // 否则外部进程写盘会被这条捷径挡住。
  const state = await safeLoadRaw();
  if (!state.ok) {
    throw state.error;
  }
  return state.obj;
}

/**
 * 主动让 raw config 缓存失效。测试 / 跨进程场景可手动调。
 */
function invalidateRawConfigCache() {
  _rawConfigCache = null;
}

// 将原始配置对象写回磁盘
//
// 串行化(2026-09-18):同一进程内多个请求(锁定文件、布局比例、主题、最近目录、
// 模型配置…)都可能并发触发写盘。旧实现的 tmpPath 只带 `pid.毫秒时间戳` ——
// 同一毫秒内的两次写会**共用同一个 tmp 文件**:
//   ① 先完成的 rename 把 tmp 搬走,后者的 rename 拿到 ENOENT/EPERM;
//   ② 于是降级成"直接覆盖写",原子性丢失;
//   ③ 两次 writeFile 交错写同一个 tmp 时,读者能 parse 到半截 JSON
//      (实测报 "Unexpected non-whitespace character after JSON at position N")。
// 现在:进程内写队列串行 + tmp 名加自增序号(序号在 fsAtomic 里,多进程间 pid 天然不同)。
let _writeQueue = Promise.resolve();

/**
 * 串行写入口。返回的 Promise 与本次写入的真实结果一致(失败也如实抛出),
 * 但队列本身会吞掉失败继续跑 —— 一次写失败不能把后续写全部卡死。
 */
function writeRawConfigFile(obj) {
  const run = () => writeRawConfigFileInner(obj);
  // then(run, run):前一个写 reject 时也要继续执行本次写
  const p = _writeQueue.then(run, run);
  _writeQueue = p.then(() => {}, () => {});
  return p;
}

// 当前该按哪种模式落盘。原子写与"占用类错误重试"都收敛在 src/fsAtomic.js ——
// 分文件后写入点变成 1 + N + M 个,重试逻辑必须有唯一实现,否则迟早有一边漏掉
// EPERM/EACCES/EBUSY(那正是"并发读写偶发 500"的成因)。
//
// 模式判定优先用读路径已经定好的结论;_splitActive 还是 null(本进程还没读过
// 任何配置)时退化成看标记文件 —— 标记存在 = 拆分成功过 = 按分文件写。
async function resolveWriteMode() {
  const active = isSplitActive();
  if (active !== null) return active;
  return splitMarkerExists();
}

// 用 tmp + rename 原子写：避免拖拽高频触发 + 防抖期间 beforeunload 同时写入时
// 两次 fs.writeFile 直接覆盖产生的"先 truncate 再写"的中间态空文件,
// 触发 readRawConfigFile 在 race 时 JSON.parse 失败 → 500。
async function writeRawConfigFileInner(obj) {
  await resolveConfigPath();
  if (await resolveWriteMode()) {
    // 分文件模式:项目/画布各自成文件,只有变更过的才重写;config.json 只留全局
    // 设置(但每次都会写,它是别的实例判断"磁盘变了没"的唯一签名来源)。
    const res = await writeSplitStore(obj);
    if (res.errors.length) {
      console.warn(chalk.yellow(
        `[config] 分文件写盘有 ${res.errors.length} 个错误: ${res.errors.slice(0, 3).join('; ')}`
      ));
    }
    invalidateRawConfigCache();
    return;
  }
  await atomicWriteText(configPath, JSON.stringify(obj, null, 2));
  // 写盘成功后让缓存失效 — 下次 readRawConfigFile 走实盘,保证拿到最新值
  invalidateRawConfigCache();
}

async function backupConfigFileIfExists() {
  try {
    await fs.access(configPath);
  } catch (_) {
    return;
  }

  try {
    await fs.copyFile(configPath, `${configPath}.bak`);
  } catch (_) {
    // 备份失败不阻断主流程
  }
}

// 把 config.json 读出来的"内联对象"转成对外使用的 raw。
//
// 分文件模式(configSplit)下 config.json 只留全局设置,projects 是这里从
// projects/ + orchestration/ 组装回来的 —— 于是 loadConfig / readRawConfigFile /
// saveConfig 看到的形状与拆分前**完全一致**,调用点一行都不用改。
//
// ⚠️ 返回值的 `projects` 必须是对象,**哪怕是空的**。loadConfig 靠 `raw.projects`
// 是否存在来区分新旧两种结构(见下面的兼容分支),给出 undefined 会让它掉进
// "旧扁平格式"分支、把项目配置当顶层字段读 —— 表现为所有项目设置静默失效。
async function materializeRaw(inline) {
  try {
    const mode = await ensureSplitStore(inline, { configPath });
    if (!mode.active) return mode.raw ?? inline;
    const read = await readSplitProjects();
    if (read.errors.length) {
      // 单个项目/画布文件坏掉不阻断:其余照常可用,如实报告让用户知道少了什么
      console.warn(chalk.yellow(
        `[config] 读取分文件配置有 ${read.errors.length} 个问题(已跳过): ${read.errors.slice(0, 3).join('; ')}`
      ));
    }
    return { ...inline, projects: read.ok ? read.projects : {} };
  } catch (err) {
    console.warn(chalk.yellow(
      `[config] 分文件存储不可用,按内联模式处理: ${err?.code || err?.message}`
    ));
    return inline;
  }
}

// 更安全的读取，区分“文件不存在”和“解析失败”
async function safeLoadRaw() {
  await resolveConfigPath();
  // 命中缓存且签名未变(无外部进程写入)才直接返回,跳过 readFile + JSON.parse
  //
  // 先取快照再判新鲜:判新鲜期间会让出事件循环,缓存可能被并发路径失效。
  // 收尾再比对一次引用 —— 引用变了说明期间确实发生了写盘,此时不能返回旧快照
  // (会读到"写之前的旧值"),直接落到下面重读实盘。
  const cached = _rawConfigCache;
  if (cached && await isRawConfigCacheFresh(cached) && _rawConfigCache === cached) {
    return { ok: true, obj: cached.value, existed: cached.existed };
  }
  try {
    const data = await fs.readFile(configPath, 'utf-8');
    const inline = JSON.parse(data);
    // 组装(必要时含一次性拆分)必须在取签名之前 —— 拆分本身会重写 config.json,
    // 先取签名会缓存到一个已经失效的 mtime,导致下一次读误判为"外部没改"。
    const obj = await materializeRaw(inline);
    // 读完后立刻取签名。取不到(stat 异常)则签名字段置 undefined ——
    // 之后若 stat 恢复可用,签名比对必然不命中 → 自动重读兜底;
    // 若 stat 持续异常,isRawConfigCacheFresh 会保守沿用缓存。
    const sig = await statConfigSignature();
    _rawConfigCache = {
      value: obj,
      existed: true,
      mtimeMs: sig ? sig.mtimeMs : undefined,
      size: sig ? sig.size : undefined
    };
    return { ok: true, obj, existed: true };
  } catch (err) {
    if (err && err.code === 'ENOENT') {
      // 文件不存在：当作空对象，但可继续写入。
      // 缓存签名 mtimeMs:null —— 命中缓存时仍会 stat 一次以感知外部新建,
      // 比旧的"每次都 readFile 抛 ENOENT"便宜,比"永久信任缓存"及时。
      //
      // 仍然走一次 materializeRaw:config.json 没了不代表数据没了 ——
      // 分文件模式下项目配置在 projects/ 里,直接返回 `{}` 会让用户看到
      // "项目全消失了",而磁盘上其实一份不少。
      const empty = await materializeRaw({});
      _rawConfigCache = { value: empty, existed: false, mtimeMs: null, size: null };
      return { ok: true, obj: empty, existed: false };
    }
    // 其他错误（例如解析失败）：不写入，提示用户
    // 不缓存错误状态 — 修复后下次读还能成功
    return { ok: false, error: err };
  }
}

/**
 * 判断错误是否**真的**是 JSON 解析失败。
 *
 * 非解析类错误(IO 异常、内部竞态)如果也套上"JSON 格式错误"的帽子,会把排查
 * 方向彻底带偏 —— 2026-09-18 那次缓存竞态就是这样伪装成
 * "系统配置文件JSON格式错误…原因: Cannot read properties of null",而磁盘上的
 * 文件其实是合法 JSON,用户照着提示去修文件只能白忙。
 */
function isJsonParseError(err) {
  return err instanceof SyntaxError || err?.name === 'SyntaxError';
}

/**
 * 从原始配置里定出「当前该用哪份模型列表」。
 *
 * 三种输入，三种结论：
 *   · 有内容              → 原样用（内容不变，但返回的是副本，见 cloneModelList）
 *   · 空数组 / 根本不是数组 → 回落内置默认（新装、配置文件里压根没写过这个键、
 *                            手改坏了都走这条）
 *   · 空数组 + 已标记      → 尊重"空"：用户主动在设置里删光了，别把默认塞回来
 *
 * 为什么需要 modelsSeeded 这个标记：没有它就只能二选一 —— 要么新装的人没模型可用，
 * 要么删光后重启又长出来（永远删不掉）。标记由**写入口**打（见 saveConfig 与
 * routes/config.js 的 save-models：收到空数组时写一笔），读路径保持无副作用。
 *
 * ⚠️ **凡是运行期要拿模型发请求的地方，都必须走它，别直接读 `raw.models`。**
 * 内置默认模型只活在 defaultConfig 里，从不落盘（磁盘上的 config.json 根本没有
 * models 这个键）；直读 raw 的代码看到的是 undefined → 一条候选链都没有 →
 * "未配置 AI 模型"。而设置页读的是 loadConfig() 的结果（已经过 resolveModels），
 * 于是界面明明显示着 agnes-3.0-flash、发出去却被服务端拒绝。
 * 2026-11-02 用户报的"发消息什么都没了"就是这条：agentChat / 代码分析 / 差异总结
 * 等 10 处直读 raw，全新安装下全部报未配置模型。
 */
function resolveModels(raw) {
  const list = Array.isArray(raw?.models) ? raw.models : null;
  if (list && list.length) return cloneModelList(list);
  if (raw?.modelsSeeded === true) return [];
  return cloneModelList(defaultConfig.models);
}

/**
 * 返回模型列表的**副本**（数组 + 每条模型对象各一份浅拷贝）。
 *
 * 为什么非复制不可：`defaultConfig.models` 是模块级的唯一一份数组，`raw.models`
 * 又是读缓存里那个对象的同一个数组。直接返回引用，任何调用方在原地 push /
 * 改 isDefault 都会污染**整个进程内所有后续读取** —— 2026-11-02 实测：空配置下
 * `loadConfig()` 拿到内置默认后 push 一条，下一次 `loadConfig()` 里就凭空多一条，
 * 再被某次 `saveConfig()` 顺手写盘，用户配置里就长出一条"没人配过"的模型。
 * 而这类写入是静默的，事后只能靠翻备份才看出默认模型被谁换了。
 *
 * 浅拷贝够用：模型条目是扁平结构（id/name/baseURL/model/apiKey/isDefault），
 * 没有嵌套对象；每次 loadConfig 拷几个小对象，开销可以忽略。
 */
function cloneModelList(list) {
  if (!Array.isArray(list)) return [];
  return list.map(m => (m && typeof m === 'object' ? { ...m } : m));
}

// 异步读取配置文件
async function loadConfig() {
  const key = getCurrentProjectKey();
  let raw = null;
  try {
    raw = await readRawConfigFile();
  } catch (err) {
    const msg = err?.message ? String(err.message) : String(err);
    const head = isJsonParseError(err)
      ? '系统配置文件JSON格式错误，请修复后重试。'
      : '读取系统配置文件失败。';
    throw new Error(`${head}\n文件: ${configPath}\n原因: ${msg}`);
  }
  // 兼容旧版（全局扁平结构）
  if (raw && !raw.projects) {
    return {
      ...defaultConfig,
      ...raw,
      // 旧版扁平结构：...raw 里的空 models 数组会把内置默认盖掉，这里显式收口
      models: resolveModels(raw),
      aiMaxToolIterations: normalizeAiMaxToolIterations(raw.aiMaxToolIterations)
        ?? defaultConfig.aiMaxToolIterations,
      aiMaxRequestTokens: resolveRequestTokens(raw),
      taskExecutor: normalizeTaskExecutor(raw.taskExecutor) ?? defaultConfig.taskExecutor,
      agentEngine: normalizeAgentEngineSetting(raw.agentEngine) ?? defaultConfig.agentEngine,
      agentPresetPrompts: normalizeAgentPresetPrompts(raw.agentPresetPrompts)
        ?? defaultConfig.agentPresetPrompts,
      agentPresetPromptsByView: normalizeAgentPresetPromptsByView(raw.agentPresetPromptsByView)
        ?? defaultConfig.agentPresetPromptsByView,
      agentDefaultPrompt: normalizeAgentDefaultPrompt(raw.agentDefaultPrompt)
        ?? defaultConfig.agentDefaultPrompt,
      agentPresetMode: normalizeAgentPresetMode(raw.agentPresetMode)
        ?? defaultConfig.agentPresetMode,
      aiMergeTurnTimeline: normalizeNotifySwitch(raw.aiMergeTurnTimeline)
        ?? defaultConfig.aiMergeTurnTimeline,
      webSearch: normalizeWebSearch(raw.webSearch) ?? defaultConfig.webSearch,
      fileSearch: normalizeFileSearch(raw.fileSearch) ?? defaultConfig.fileSearch,
      ui: normalizeUiConfig(raw.ui),
      modelHub: normalizeModelHubConfig(raw.modelHub),
      worktreeIsolation: normalizeNotifySwitch(raw.worktreeIsolation) ?? defaultConfig.worktreeIsolation,
      // 启动端口策略：全局配置，始终取顶层
      startupPortMode: normalizeStartupPortMode(raw.startupPortMode) ?? defaultConfig.startupPortMode,
      ...resolveStartupPortRange(raw),
      ...resolveNotifySwitches(raw)
    };
  }

  // 新版结构：{ projects: { [key]: projectConfig }, theme?, locale?, ui?, recentDirectories? }
  const projectConfig = raw?.projects?.[key];
  // 合并：默认配置 + 项目配置 + 全局通用设置（theme, locale, models, ui）
  // models / ui 是全局配置（跨项目共享），始终取顶层，不使用项目级的（防止旧数据覆盖）
  return {
    ...defaultConfig,
    ...(projectConfig || {}),
    theme: raw?.theme ?? defaultConfig.theme,
    locale: raw?.locale ?? defaultConfig.locale,
    models: resolveModels(raw),
    ui: normalizeUiConfig(raw?.ui),
    // 同 models：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    aiMaxToolIterations: normalizeAiMaxToolIterations(raw?.aiMaxToolIterations)
      ?? defaultConfig.aiMaxToolIterations,
    aiMaxRequestTokens: resolveRequestTokens(raw),
    taskExecutor: normalizeTaskExecutor(raw?.taskExecutor) ?? defaultConfig.taskExecutor,
    // 默认主 Agent：同 taskExecutor，全局配置始终取顶层（防旧项目级值覆盖）；非法值回落内置 g ai
    agentEngine: normalizeAgentEngineSetting(raw?.agentEngine) ?? defaultConfig.agentEngine,
    // 同 taskExecutor：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    agentPresetPrompts: normalizeAgentPresetPrompts(raw?.agentPresetPrompts)
      ?? defaultConfig.agentPresetPrompts,
    // 同 agentPresetPrompts：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    agentPresetPromptsByView: normalizeAgentPresetPromptsByView(raw?.agentPresetPromptsByView)
      ?? defaultConfig.agentPresetPromptsByView,
    // 同 agentPresetPrompts：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    agentDefaultPrompt: normalizeAgentDefaultPrompt(raw?.agentDefaultPrompt)
      ?? defaultConfig.agentDefaultPrompt,
    // 同 agentDefaultPrompt：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    agentPresetMode: normalizeAgentPresetMode(raw?.agentPresetMode)
      ?? defaultConfig.agentPresetMode,
    // 同 agentDefaultPrompt：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    aiMergeTurnTimeline: normalizeNotifySwitch(raw?.aiMergeTurnTimeline)
      ?? defaultConfig.aiMergeTurnTimeline,
    // 同 agentDefaultPrompt：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    webSearch: normalizeWebSearch(raw?.webSearch) ?? defaultConfig.webSearch,
    // 文件搜索：同 webSearch，全局配置始终取顶层，防止被项目配置里的旧值覆盖
    fileSearch: normalizeFileSearch(raw?.fileSearch) ?? defaultConfig.fileSearch,
    // 模型中心同步：同 webSearch，全局配置始终取顶层，防止被项目配置里的旧值覆盖
    modelHub: normalizeModelHubConfig(raw?.modelHub),
    // 同 webSearch：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    worktreeIsolation: normalizeNotifySwitch(raw?.worktreeIsolation) ?? defaultConfig.worktreeIsolation,
    // 启动端口策略：全局配置，始终取顶层，防止被项目配置里的旧值覆盖
    startupPortMode: normalizeStartupPortMode(raw?.startupPortMode) ?? defaultConfig.startupPortMode,
    ...resolveStartupPortRange(raw),
    ...resolveNotifySwitches(raw)
  };
}

// 配置写入失败的错误类型,让上层 catch 后能区分是参数错误还是 IO 错误
class ConfigWriteError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'ConfigWriteError';
    if (cause) this.cause = cause;
  }
}

// 异步保存配置
// 契约变更(2026-06-26):之前在错误分支仅 console.warn + return undefined,
// 调用方按成功处理 → 用户看到 ✓ / 200 OK 但其实没写盘(MAINT-4)。
// 现在改为:参数非法 → 抛 ConfigWriteError;IO/解析失败 → 抛 ConfigWriteError(wrapped)。
// 成功路径仍然返回 undefined,保持与大多数 fs.writeFile 风格一致。
async function saveConfig(config) {
  if(!config || typeof config !== 'object' || Array.isArray(config)){
    throw new ConfigWriteError(`saveConfig: 入参必须是普通对象,实际收到 ${Array.isArray(config) ? 'array' : typeof config}`);
  }
  if (Object.keys(config).length === 0) {
    throw new ConfigWriteError('saveConfig: 配置对象为空,已取消写入以避免覆盖');
  }
  const key = getCurrentProjectKey();
  const state = await safeLoadRaw();
  if (!state.ok) {
    const cause = state.error;
    const detail = cause?.message ? String(cause.message) : String(cause);
    const head = isJsonParseError(cause)
      ? '解析配置文件失败,已取消写入以避免覆盖。'
      : '读取配置文件失败,已取消写入以避免覆盖。';
    throw new ConfigWriteError(
      `${head}\n文件: ${configPath}\n原因: ${detail}`,
      cause
    );
  }

  const raw = state.obj; // 保留现有顶层键

  // 确保 projects 容器存在
  if (!raw.projects || typeof raw.projects !== 'object') {
    raw.projects = {};
  }

  // 分离全局设置和项目设置
  // models / ui 也是全局配置（跨项目共享），和 theme/locale 一样存到顶层
  // ⚠️ notifyOnTaskDone 是**旧键**（2026-10-05 拆成下面三个通道键）：这里仍要显式
  // 解构出来，否则它会跟着 ...projectConfig 被写进**项目配置**里 —— 全局设置漏进
  // 项目级是这一族键最容易踩的坑。解构出来本身不写回顶层（它已不再被任何地方读取）。
  const {
    theme, locale, models, modelsSeeded, ui, aiMaxToolIterations, aiMaxRequestTokens, taskExecutor, agentEngine,
    agentPresetPrompts, agentPresetPromptsByView, agentDefaultPrompt, agentPresetMode, aiMergeTurnTimeline, webSearch, fileSearch, modelHub, worktreeIsolation,
    startupPortMode, startupPortMin, startupPortMax,
    notifyOnTaskDone: legacyNotifyOnTaskDone,
    notifyPageOnTaskDone, notifyBrowserOnTaskDone, notifySoundOnTaskDone,
    ...projectConfig
  } = config;
  void legacyNotifyOnTaskDone;
  // modelsSeeded 只读不写：它是"用户主动清空过模型"的标记，由下面的空数组分支自动产生。
  // 从 projectConfig 里摘出来是必须的 —— 否则它会跟着其余全局键漏进**项目配置**。
  void modelsSeeded;

  // 保存全局设置到根级别
  if (theme !== undefined) {
    raw.theme = theme;
  }
  if (locale !== undefined) {
    raw.locale = locale;
  }
  if (models !== undefined) {
    raw.models = models;
    // 空列表 = 用户明确删光了，记一笔（读取侧见 resolveModels）：
    // 不记的话下次读配置会拿内置默认模型顶上来，表现得像"永远删不掉"
    if (Array.isArray(models) && models.length === 0) raw.modelsSeeded = true;
  }
  if (ui !== undefined) {
    raw.ui = ui;
  }
  // 工具调用上限同属全局设置：非法值不落盘(保留磁盘上的旧值),避免把手改坏的值固化
  const normalizedIterations = normalizeAiMaxToolIterations(aiMaxToolIterations);
  if (normalizedIterations !== null) {
    raw.aiMaxToolIterations = normalizedIterations;
  }
  // 请求上下文预算同属全局设置：同一套夹取语义
  const normalizedTokens = normalizeAiRequestTokens(aiMaxRequestTokens);
  if (normalizedTokens !== null) {
    raw.aiMaxRequestTokens = normalizedTokens;
  }
  // 任务执行器同属全局设置：白名单外的值不落盘
  const normalizedExecutor = normalizeTaskExecutor(taskExecutor);
  if (normalizedExecutor !== null) {
    raw.taskExecutor = normalizedExecutor;
  }
  // 默认主 Agent 引擎同属全局设置：白名单外的值不落盘（保留磁盘旧值）
  const normalizedAgentEngine = normalizeAgentEngineSetting(agentEngine);
  if (normalizedAgentEngine !== null) {
    raw.agentEngine = normalizedAgentEngine;
  }
  // 三个提示通道开关同属全局设置：非布尔值不落盘(保留磁盘旧值)。
  // 各自独立 —— 写其中一个绝不顺带改动另外两个。
  const notifySwitches = {
    notifyPageOnTaskDone,
    notifyBrowserOnTaskDone,
    notifySoundOnTaskDone,
  };
  for (const [key, value] of Object.entries(notifySwitches)) {
    const normalized = normalizeNotifySwitch(value);
    if (normalized !== null) {
      raw[key] = normalized;
    }
  }
  // Worktree 隔离总开关同属全局设置：非布尔值不落盘(保留磁盘旧值)，与上面同一套语义
  const normalizedWorktreeIsolation = normalizeNotifySwitch(worktreeIsolation);
  if (normalizedWorktreeIsolation !== null) {
    raw.worktreeIsolation = normalizedWorktreeIsolation;
  }
  // 启动端口策略同属全局设置：非法值不落盘（保留磁盘旧值），与上面同一套语义
  const normalizedStartupPortMode = normalizeStartupPortMode(startupPortMode);
  if (normalizedStartupPortMode !== null) {
    raw.startupPortMode = normalizedStartupPortMode;
  }
  if (startupPortMin !== undefined || startupPortMax !== undefined) {
    const normalizedMin = normalizeStartupPortNumber(startupPortMin);
    const normalizedMax = normalizeStartupPortNumber(startupPortMax);
    if (normalizedMin !== null && normalizedMax !== null && normalizedMin <= normalizedMax) {
      raw.startupPortMin = normalizedMin;
      raw.startupPortMax = normalizedMax;
    }
  }
  // 预设提示词同属全局设置：空数组是**合法值**（= 恢复内置默认），照写；
  // 非法值（结构坏）不落盘，保留磁盘旧值 —— 与上面各键同一套语义。
  const normalizedPresets = normalizeAgentPresetPrompts(agentPresetPrompts);
  if (normalizedPresets !== null) {
    raw.agentPresetPrompts = normalizedPresets;
  }
  // 按板块的预设提示词：空对象是**合法值**（= 所有板块都不单独配置），照写；
  // 非法值（结构坏）不落盘，保留磁盘旧值 —— 与上面各键同一套语义。
  const normalizedPresetsByView = normalizeAgentPresetPromptsByView(agentPresetPromptsByView);
  if (normalizedPresetsByView !== null) {
    raw.agentPresetPromptsByView = normalizedPresetsByView;
  }
  // g ai 默认提示词同属全局设置：**空串是合法值**（= 清除），照写；
  // 非字符串不落盘，保留磁盘旧值 —— 与上面各键同一套语义。
  const normalizedAgentPrompt = normalizeAgentDefaultPrompt(agentDefaultPrompt);
  if (normalizedAgentPrompt !== null) {
    raw.agentDefaultPrompt = normalizedAgentPrompt;
  }
  // 预设提示词来源同属全局设置：非法值不落盘，保留磁盘旧值
  const normalizedPresetMode = normalizeAgentPresetMode(agentPresetMode);
  if (normalizedPresetMode !== null) {
    raw.agentPresetMode = normalizedPresetMode;
  }
  // 时间线合并开关同属全局设置：非布尔值不落盘(保留磁盘旧值)，与提示通道开关同一套语义
  const normalizedMergeTimeline = normalizeNotifySwitch(aiMergeTurnTimeline);
  if (normalizedMergeTimeline !== null) {
    raw.aiMergeTurnTimeline = normalizedMergeTimeline;
  }
  // 联网搜索同属全局设置：结构坏(非普通对象)不落盘,保留磁盘旧值;
  // 全默认 / 空 key 是**合法值**,照写 —— 与上面各键同一套语义。
  const normalizedWebSearch = normalizeWebSearch(webSearch);
  if (normalizedWebSearch !== null) {
    raw.webSearch = normalizedWebSearch;
  }
  // 文件搜索同属全局设置：结构坏(非普通对象)不落盘,保留磁盘旧值
  const normalizedFileSearch = normalizeFileSearch(fileSearch);
  if (normalizedFileSearch !== null) {
    raw.fileSearch = normalizedFileSearch;
  }
  // 模型中心同步同属全局设置：结构坏(非普通对象)按默认规范化落盘；与上面各键同一套语义。
  if (modelHub !== undefined && modelHub !== null) {
    raw.modelHub = normalizeModelHubConfig(modelHub);
  }

  // 写入当前项目配置（在 defaultConfig 基础上合并，但不清空顶层其它键）
  const existingProjectConfig = (raw.projects[key] && typeof raw.projects[key] === 'object') ? raw.projects[key] : {};
  raw.projects[key] = { ...defaultConfig, ...existingProjectConfig, ...projectConfig };
  await backupConfigFileIfExists();
  await writeRawConfigFile(raw);
  // writeRawConfigFile 内部已 invalidateRawConfigCache,这里不再重复
}
// 文件锁定管理函数
async function lockFile(filePath) {
  const config = await loadConfig();
  const normalizedPath = path.normalize(filePath);

  if (!config.lockedFiles.includes(normalizedPath)) {
    config.lockedFiles.push(normalizedPath);
    try {
      await saveConfig(config);
    } catch (err) {
      // 写入失败时回滚内存变更,避免"以为锁了实际没锁"
      const idx = config.lockedFiles.lastIndexOf(normalizedPath);
      if (idx > -1) config.lockedFiles.splice(idx, 1);
      console.error(chalk.red(`❌ 锁定失败: "${normalizedPath}"`));
      console.error(chalk.gray(err.message));
      throw err;
    }
    console.log(chalk.green(`✓ 文件已锁定: "${normalizedPath}"`));
    return true;
  } else {
    console.log(chalk.yellow(`⚠️ 文件已经被锁定: "${normalizedPath}"`));
    return false;
  }
}

async function unlockFile(filePath) {
  const config = await loadConfig();
  const normalizedPath = path.normalize(filePath);
  const index = config.lockedFiles.indexOf(normalizedPath);

  if (index > -1) {
    config.lockedFiles.splice(index, 1);
    try {
      await saveConfig(config);
    } catch (err) {
      // 写入失败时回滚(把刚 splice 掉的项加回去)
      config.lockedFiles.splice(index, 0, normalizedPath);
      console.error(chalk.red(`❌ 解锁失败: "${normalizedPath}"`));
      console.error(chalk.gray(err.message));
      throw err;
    }
    console.log(chalk.green(`✓ 文件已解锁: "${normalizedPath}"`));
    return true;
  } else {
    console.log(chalk.yellow(`⚠️ 文件未被锁定: "${normalizedPath}"`));
    return false;
  }
}

async function isFileLocked(filePath) {
  const config = await loadConfig();
  const normalizedPath = path.normalize(filePath);
  return config.lockedFiles.includes(normalizedPath);
}

async function listLockedFiles() {
  const config = await loadConfig();
  if (config.lockedFiles.length === 0) {
    console.log(chalk.blue('📝 当前没有锁定的文件'));
  } else {
    console.log(chalk.blue('🔒 已锁定的文件:'));
    config.lockedFiles.forEach((file, index) => {
      console.log(chalk.gray(`  ${index + 1}. ${file}`));
    });
  }
  return config.lockedFiles;
}

async function getLockedFiles() {
  const config = await loadConfig();
  return config.lockedFiles || [];
}

// ── 模型中心同步（ai-model-hub）：从用户的模型中心拉取模型配置并合并进 models[] ──
// 只存在 config.json 顶层（跟这台机器/全局设置绑定）。apiKey 是模型中心的访问密钥
// （ak_…），属于凭据，接口层只回脱敏结果；同步路由按需在服务端读取明文。

/**
 * 把模型中心地址归一成 http(s) 基地址：缺协议补 https://、去掉结尾斜杠。
 * 空串回落默认地址；非法地址返回 null（调用方决定报错还是回落默认）。
 */
export function normalizeModelHubUrl(raw) {
  let text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return DEFAULT_MODEL_HUB_URL;
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = `https://${text}`;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
  return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`.replace(/\/+$/, '');
}

export function defaultModelHubConfig() {
  return {
    enabled: false,
    url: DEFAULT_MODEL_HUB_URL,
    // 可选的本机回环地址（如 http://127.0.0.1:8790）：外部 CLI 引擎走它可绕开
    // TLS 根证书兼容问题并少绕公网转发；留空时外部引擎沿用 url。
    localUrl: '',
    apiKey: '',
    lastSyncAt: '',
    lastSyncResult: '',
  };
}

function normalizeOptionalModelHubUrl(raw) {
  const text = typeof raw === 'string' ? raw.trim() : '';
  if (!text) return '';
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) return '';
  try {
    const url = new URL(text);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return '';
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

/** 把磁盘上 / 调用方给的对象归一成固定形状，脏字段丢掉。非法地址回落默认。 */
export function normalizeModelHubConfig(value) {
  const base = defaultModelHubConfig();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return {
    enabled: value.enabled === true,
    url: normalizeModelHubUrl(value.url) || base.url,
    localUrl: normalizeOptionalModelHubUrl(value.localUrl),
    apiKey: str(value.apiKey, 512),
    lastSyncAt: str(value.lastSyncAt, 64),
    lastSyncResult: str(value.lastSyncResult, 500),
  };
}

async function getModelHubConfig() {
  try {
    const state = await safeLoadRaw();
    if (!state.ok) return defaultModelHubConfig();
    return normalizeModelHubConfig(state.obj?.modelHub);
  } catch {
    return defaultModelHubConfig();
  }
}

async function saveModelHubConfig(patch = {}) {
  const state = await safeLoadRaw();
  if (!state.ok) {
    const cause = state.error;
    const detail = cause?.message ? String(cause.message) : String(cause);
    const head = isJsonParseError(cause)
      ? '解析配置文件失败,已取消写入模型中心同步设置以避免覆盖。'
      : '读取配置文件失败,已取消写入模型中心同步设置以避免覆盖。';
    throw new ConfigWriteError(`${head}\n文件: ${configPath}\n原因: ${detail}`, cause);
  }
  const raw = state.obj;
  const current = normalizeModelHubConfig(raw.modelHub);
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const next = normalizeModelHubConfig({ ...current, ...input });
  raw.modelHub = next;
  await writeRawConfigFile(raw);
  return next;
}

// ── 模型中心连接（cloudRelay）：本机作为设备主动出站连到 ai-model-hub ──────────
// 只存在 config.json 顶层（跨项目共享、跟这台机器绑定）。令牌是机器凭据，不写进项目配置，
// 也不随 saveConfig(loadConfig()) 回写到项目段 —— loadConfig 不返回这个键，只走下面的专用读写。
// 前端状态接口一律不回显 deviceToken 明文（见 routes/cloudRelay.js 的 view 构造）。
export function defaultCloudRelayConfig() {
  return { url: '', deviceId: '', deviceToken: '', name: '', unbound: false };
}

/** 把磁盘上 / 调用方给的对象归一成固定形状，脏字段丢掉。 */
export function normalizeCloudRelayConfig(value) {
  const base = defaultCloudRelayConfig();
  if (!value || typeof value !== 'object' || Array.isArray(value)) return base;
  const str = (v, max) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
  return {
    url: str(value.url, 500).replace(/\/+$/, ''),
    deviceId: str(value.deviceId, 128),
    deviceToken: str(value.deviceToken, 512),
    name: str(value.name, 100),
    unbound: value.unbound === true,
  };
}

async function getCloudRelayConfig() {
  try {
    const state = await safeLoadRaw();
    if (!state.ok) return defaultCloudRelayConfig();
    return normalizeCloudRelayConfig(state.obj?.cloudRelay);
  } catch {
    return defaultCloudRelayConfig();
  }
}

async function saveCloudRelayConfig(patch = {}) {
  const state = await safeLoadRaw();
  if (!state.ok) {
    const cause = state.error;
    const detail = cause?.message ? String(cause.message) : String(cause);
    const head = isJsonParseError(cause)
      ? '解析配置文件失败,已取消写入模型中心连接以避免覆盖。'
      : '读取配置文件失败,已取消写入模型中心连接以避免覆盖。';
    throw new ConfigWriteError(`${head}\n文件: ${configPath}\n原因: ${detail}`, cause);
  }
  const raw = state.obj;
  const current = normalizeCloudRelayConfig(raw.cloudRelay);
  const input = patch && typeof patch === 'object' && !Array.isArray(patch) ? patch : {};
  const next = normalizeCloudRelayConfig({ ...current, ...input });
  raw.cloudRelay = next;
  await writeRawConfigFile(raw);
  return next;
}

// 全局“最近访问的目录”管理（保存在原始配置的顶层）
const MAX_RECENT_DIRS = 50;

async function getRecentDirectories() {
  const raw = await readRawConfigFile();
  const list = raw?.recentDirectories;
  return Array.isArray(list) ? list : [];
}

async function saveRecentDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return;
  const state = await safeLoadRaw();
  if (!state.ok) {
    const cause = state.error;
    const detail = cause?.message ? String(cause.message) : String(cause);
    const head = isJsonParseError(cause)
      ? '解析配置文件失败,已取消写入最近目录以避免覆盖。'
      : '读取配置文件失败,已取消写入最近目录以避免覆盖。';
    throw new ConfigWriteError(
      `${head}\n文件: ${configPath}\n原因: ${detail}`,
      cause
    );
  }
  const raw = state.obj; // 保留现有顶层键
  let list = Array.isArray(raw.recentDirectories) ? raw.recentDirectories.slice() : [];

  // 规范化:Windows 下统一为小写,去掉重复,保持最新在前
  // 修复(MAINT-5):unshift 用原始大小写,Windows 下 C:\Project 与 C:\PROJECT
  // 会产生两条"看起来一样"的项;现在 unshift 前先 normalize,dup 检测自然合并。
  // 注意:存的字符串是 normalized 形式,在 Windows 下显示为小写路径,
  // 这是有意为之 — 用 OS 标准大小写形式消除歧义,GUI 层可选择单独保留原始形式。
  const normalized = normalizeProjectPath(dirPath);
  list = list.filter(p => normalizeProjectPath(p) !== normalized);
  list.unshift(normalized);
  if (list.length > MAX_RECENT_DIRS) list = list.slice(0, MAX_RECENT_DIRS);

  raw.recentDirectories = list;
  await writeRawConfigFile(raw);
  return list;
}

async function removeRecentDirectory(dirPath) {
  if (!dirPath || typeof dirPath !== 'string') return;
  const state = await safeLoadRaw();
  if (!state.ok) return [];
  const raw = state.obj;
  let list = Array.isArray(raw.recentDirectories) ? raw.recentDirectories.slice() : [];
  const normalized = normalizeProjectPath(dirPath);
  list = list.filter(p => normalizeProjectPath(p) !== normalized);
  raw.recentDirectories = list;
  await writeRawConfigFile(raw);
  return list;
}

// 添加配置管理函数
async function handleConfigCommands() {
  if (process.argv.includes('get-config')) {
    const currentConfig = await loadConfig();
    console.log('Current configuration:');
    console.log(currentConfig);
    process.exit();
  }

  const setMsgArg = process.argv.find(arg => arg.startsWith('--set-default-message='));
  if (setMsgArg) {
    const newMessage = setMsgArg.split('=')[1];
    const currentConfig = await loadConfig();
    currentConfig.defaultCommitMessage = newMessage;
    try {
      await saveConfig(currentConfig);
    } catch (err) {
      console.error(chalk.red('❌ 默认提交信息写入失败'));
      console.error(chalk.gray(err.message));
      process.exit(1);
    }
    console.log(chalk.green(`✓ 默认提交信息已设置为: "${newMessage}"`));
    process.exit();
  }
}
/**
 * 显式删除某个项目的全部分文件。
 *
 * ⚠️ 必须顺带失效读缓存 —— 删的是 projects/ 下的文件,config.json 本身没动,
 * 而缓存新鲜度只看 config.json 的 mtime+size。不失效的话删完再读会把刚删掉的项目
 * 从旧快照里"读回来",用户看到"删了没反应"。
 */
async function deleteProjectConfigAndInvalidate(key) {
  const res = await deleteProjectConfig(key);
  invalidateRawConfigCache();
  return res;
}

export default {
  loadConfig,
  saveConfig,
  handleConfigCommands,
  lockFile,
  unlockFile,
  isFileLocked,
  listLockedFiles,
  getLockedFiles,
  getRecentDirectories,
  saveRecentDirectory,
  removeRecentDirectory,
  getCloudRelayConfig,
  saveCloudRelayConfig,
  defaultCloudRelayConfig,
  normalizeCloudRelayConfig,
  getModelHubConfig,
  saveModelHubConfig,
  defaultModelHubConfig,
  normalizeModelHubConfig,
  normalizeModelHubUrl,
  DEFAULT_MODEL_HUB_URL,
  readRawConfigFile,
  writeRawConfigFile,
  // 显式删除某个项目的全部分文件。写路径刻意不做删除(防"只加载了一个项目就写回"
  // 连带清空其它项目),清理失效项目只能走这里。
  deleteProjectConfig: deleteProjectConfigAndInvalidate,
  // 运行期取模型的唯一入口：内置默认模型不落盘，直读 raw.models 会拿到 undefined
  // （见 resolveModels 的注释）。GUI 设置页 / 各 AI 路由都必须用它。
  resolveModels,
  // AI 智能体单轮工具调用上限的规范化/区间(GUI 保存前也要用,见 /api/config/save-ai-settings)
  normalizeAiMaxToolIterations,
  // 请求上下文预算的规范化/区间(同一路由保存时用;公式本体在 cli/ai/context.js)
  normalizeAiRequestTokens,
  migrateLegacyCharsToTokens,
  AI_MAX_TOOL_ITERATIONS_MIN,
  AI_MAX_TOOL_ITERATIONS_MAX,
  // 工作台任务执行器规范化(GUI 保存前也要用,见 /api/config/save-general-settings)
  normalizeTaskExecutor,
  // 默认主 Agent 引擎规范化(见 /api/config/save-ai-settings)
  normalizeAgentEngineSetting,
  TASK_EXECUTORS,
  // 任务/对话结束提示三个通道的开关规范化(同上)。
  // ⚠️ 新增规范化函数务必同步加进这个对象字面量 —— server 侧
  // `import config from '../../config.js'` 拿的是**这个默认导出对象**，
  // 只在 `export function` 里命名导出是不够的：漏加会变成 undefined 调用 → 路由 500，
  // 而且因为有 try/catch 兜底，前端只会看到"保存失败"，不知道是哪个函数缺了。
  normalizeNotifySwitch,
  normalizeFileSearch,
  // 智能体视图「预设提示词」的规范化(GUI 保存前也要用,见 /api/config/save-ai-settings)
  normalizeAgentPresetPrompts,
  // 按板块的预设提示词的规范化(同上)
  normalizeAgentPresetPromptsByView,
  // g ai 智能体默认提示词的规范化(同上,见 /api/config/save-ai-settings)
  normalizeAgentDefaultPrompt,
  // 预设提示词来源（default / ai）的规范化(同上)
  normalizeAgentPresetMode,
  // 联网搜索的规范化/白名单(同上,见 /api/config/save-ai-settings;CLI 工具层也要用)
  normalizeWebSearch,
  WEB_SEARCH_PROVIDERS,
  // 文件搜索的规范化(g ui 启动时传给 local-file-picker;CLI 工具层 find_files 也读它)
  normalizeFileSearch,
  // 启动端口策略（GUI 保存校验 + 服务端启动时解析端口用）
  normalizeStartupPortMode,
  normalizeStartupPortNumber,
  resolveStartupPortRange,
  resolveStartupPortConfig,
  // 派活执行器模型映射的规范化（GUI 保存前也要用，见 /api/config/save-ui-settings）
  normalizeDispatchExecutorModels,
};

// 命名导出 — 用于测试与外部复用
export {
  ConfigWriteError,
  normalizeProjectPath,
  invalidateCurrentProjectKey,
  invalidateRawConfigCache,
  normalizeAiMaxToolIterations,
  // 请求上下文预算的规范化（2026-10-07 字符口径 → token 口径）。
  // 命名导出与 configManager 上的方法并存：路由层两种都要用 ——
  // save-ai-settings 走 configManager.*，而 context.js 之外的地方按需import。
  normalizeAiRequestTokens,
  migrateLegacyCharsToTokens,
  REQUEST_DEFAULT_MAX_TOKENS,
  AI_MAX_TOOL_ITERATIONS_MIN,
  AI_MAX_TOOL_ITERATIONS_MAX,
  // 内置的免费默认模型（新装开箱可用）——测试与将来的"恢复默认"入口共用
  builtinModels,
  // 运行期取模型：raw 配置 → 实际该用的模型列表（含内置默认兜底）。
  // 命名导出给路由层直接 import（它们只拿得到 readRawConfigFile 的原始对象）。
  resolveModels,
};
