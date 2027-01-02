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
// 智能体对话 session 持久化层。
//
// 这里存储的是完整 agent 对话（含工具调用）—— 智能体面板专用，与任务执行链路的 job 记录互不相干。
// 消息格式兼容 OpenAI chat completions：
//   - { role: 'system', content: string }
//   - { role: 'user', content: string | content_parts[] }
//   - { role: 'assistant', content: string|null, tool_calls?: [{id,type,function:{name,arguments}}] }
//   - { role: 'tool', tool_call_id, name, content: string }
//
// 文件命名: {sessionId}.json，原子写(tmp + rename)。
// 数据目录: ~/.zen-gitsync/agent-sessions/

import fsp from 'fs/promises';
import path from 'path';
import { logger } from './shared.js';
import { AGENT_SESSIONS_DIR } from '../../../../paths.js';

// 数据目录定义见 src/paths.js
export { AGENT_SESSIONS_DIR };
// 历史遗留别名:此前这里有个"从 import.meta.url 推路径"的错误实现(Windows 下不可靠),
// 后来补了个 _FIXED 版本两套并存。现在统一到 paths.js 的单一常量。
export const AGENT_SESSIONS_DIR_FIXED = AGENT_SESSIONS_DIR;

export const MAX_AGENT_SESSIONS = 200;
export const AGENT_SESSIONS_KEEP = 100;

// 16 字符: 时间戳后 8 位 + 随机 8 位 base36
export function genAgentSessionId() {
  return `ag-${Date.now().toString(36).slice(-8)}-${Math.random().toString(36).slice(2, 10)}`;
}

// 从第一条 user 消息自动生成标题
export function autoTitle(messages) {
  for (const m of messages) {
    if (m.role === 'user') {
      let text = '';
      if (typeof m.content === 'string') {
        text = m.content;
      } else if (Array.isArray(m.content)) {
        text = m.content.filter(p => p?.type === 'text').map(p => p.text).join(' ');
      }
      text = text.trim();
      if (text) {
        // 取第一行，截断到 40 字符
        const firstLine = text.split('\n')[0].trim();
        return firstLine.length > 40 ? firstLine.slice(0, 40) + '…' : firstLine;
      }
    }
  }
  return '(新会话)';
}

// 入站系统说明头前缀（与 src/peer/core.js、src/peer/feishuRuntime.js 保持一致）。
// 这两个模板都没有换行、以「〕\n正文」收尾，autoTitle 取第一行再截 40 字后，
// 落盘的 title 只剩「〔飞书消息 …」/「〔跨机器提问 …」，用户问题正文全被截掉。
const INBOUND_TITLE_PREFIXES = ['〔跨机器提问', '〔飞书消息'];

/**
 * 从入站消息 / 标题文本中提取闭合符 `〕` 后的用户正文（压成单行、最长 40 字 + …）。
 * 不是入站前缀、没有闭合 `〕` 或剥完为空时返回 ''（不确信就不猜）。
 */
export function extractInboundBodyTitle(text) {
  const raw = String(text || '').trimStart();
  if (!INBOUND_TITLE_PREFIXES.some(p => raw.startsWith(p))) return '';
  const end = raw.indexOf('〕');
  if (end < 0) return '';
  const body = raw.slice(end + 1).replace(/\s+/g, ' ').trim();
  if (!body) return '';
  return body.length > 40 ? body.slice(0, 40) + '…' : body;
}

/**
 * 列表用的展示标题补充字段 cleanTitle：
 * 仅当落盘 title 是入站系统前缀（且已被截断，自身不含 `〕` 后正文）时，
 * 从首条 user 消息里解出正文；其余情况返回 ''（前端 cleanSessionTitle 自行处理 / 回落原标题）。
 * 注意不改动 row.title 本身：飞书 / 跨机器分类与图标都依赖原标题前缀与「机器名」。
 */
function inboundCleanTitleForRow(title, messages) {
  const rawTitle = String(title || '').trimStart();
  if (!INBOUND_TITLE_PREFIXES.some(p => rawTitle.startsWith(p))) return '';
  const fromTitle = extractInboundBodyTitle(rawTitle);
  if (fromTitle) return fromTitle;
  if (!Array.isArray(messages)) return '';
  for (const m of messages) {
    if (m?.role !== 'user') continue;
    const fromMsg = extractInboundBodyTitle(contentText(m.content));
    if (fromMsg) return fromMsg;
  }
  return '';
}

async function readAgentSessionFile(sessionId) {
  if (!/^ag-[a-z0-9-]{4,32}$/i.test(sessionId)) {
    const err = new Error('非法 sessionId'); err.statusCode = 400; throw err;
  }
  const file = path.join(AGENT_SESSIONS_DIR_FIXED, `${sessionId}.json`);
  try {
    return JSON.parse(await fsp.readFile(file, 'utf-8'));
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error('会话不存在'); e.statusCode = 404; throw e;
    }
    throw err;
  }
}

async function writeAgentSessionFile(sessionId, data) {
  await fsp.mkdir(AGENT_SESSIONS_DIR_FIXED, { recursive: true });
  const file = path.join(AGENT_SESSIONS_DIR_FIXED, `${sessionId}.json`);
  const tmp = `${file}.tmp.${process.pid}.${Date.now()}`;
  await fsp.writeFile(tmp, JSON.stringify(data, null, 2), 'utf-8');
  await fsp.rename(tmp, file);
}

async function deleteAgentSessionFile(sessionId) {
  if (!/^ag-[a-z0-9-]{4,32}$/i.test(sessionId)) {
    const err = new Error('非法 sessionId'); err.statusCode = 400; throw err;
  }
  const file = path.join(AGENT_SESSIONS_DIR_FIXED, `${sessionId}.json`);
  try {
    await fsp.unlink(file);
  } catch (err) {
    if (err.code === 'ENOENT') {
      const e = new Error('会话不存在'); e.statusCode = 404; throw e;
    }
    throw err;
  }
}

/** 消息列表里最近一条用户/助手正文的摘要（设备中继的会话预览用） */
function lastPreviewText(messages) {
  if (!Array.isArray(messages)) return '';
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m?.role !== 'user' && m?.role !== 'assistant') continue;
    const text = contentText(m.content).replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 160);
  }
  return '';
}

/** 对话界面实际展示的消息条数（用户 + 助手正文，不含 system / tool） */
function countVisibleMessages(messages) {
  if (!Array.isArray(messages)) return 0;
  let n = 0;
  for (const m of messages) {
    if (m?.role !== 'user' && m?.role !== 'assistant') continue;
    if (contentText(m.content).trim()) n += 1;
  }
  return n;
}

// 列表只读 metadata
// options.withPreview=true 时额外带 preview / visibleMessageCount（设备中继协议 sessions.list 用，
// 现有 /api/agent/sessions 不传这个选项，响应形状保持不变）
async function listAgentSessionsMeta(options = {}) {
  const withPreview = options?.withPreview === true;
  await fsp.mkdir(AGENT_SESSIONS_DIR_FIXED, { recursive: true });
  const files = await fsp.readdir(AGENT_SESSIONS_DIR_FIXED);
  const list = [];
  for (const f of files) {
    if (!f.endsWith('.json')) continue;
    const sid = f.slice(0, -5);
    try {
      const file = path.join(AGENT_SESSIONS_DIR_FIXED, f);
      const stat = await fsp.stat(file);
      const data = JSON.parse(await fsp.readFile(file, 'utf-8'));
      const row = {
        sessionId: data.sessionId || sid,
        title: data.title || '(无标题)',
        source: data.source || 'web',  // 'web' | 'cli'
        cwd: data.cwd || '',
        // 用户为会话选定的文件空间（缺省 = 不设定，由 Agent 自行查找）
        fileSpace: data.fileSpace || '',
        model: data.model || '',
        // 引擎：老会话没有这个字段，一律视为内置 g ai（历史行为），
        // 与 agentEngines.normalizeAgentEngine 的回落口径一致。
        engine: data.engine || 'gai',
        // 外部引擎的会话级模型（hub 模型名）；g ai / 老会话为空串
        engineModel: data.engineModel || '',
        createdAt: data.createdAt || '',
        updatedAt: data.updatedAt || '',
        messageCount: Array.isArray(data.messages) ? data.messages.length : 0,
        size: stat.size
      };
      const cleanTitle = inboundCleanTitleForRow(row.title, data.messages);
      if (cleanTitle) row.cleanTitle = cleanTitle;
      if (withPreview) {
        row.preview = lastPreviewText(data.messages);
        row.visibleMessageCount = countVisibleMessages(data.messages);
      }
      list.push(row);
    } catch { /* 跳过坏文件 */ }
  }
  list.sort((a, b) => (b.updatedAt || '').localeCompare(a.updatedAt || ''));
  return list;
}

async function enforceAgentSessionsRetention() {
  const files = await fsp.readdir(AGENT_SESSIONS_DIR_FIXED).catch(() => []);
  const jsonFiles = files.filter(f => f.endsWith('.json'));
  if (jsonFiles.length < MAX_AGENT_SESSIONS) return;
  const stats = await Promise.all(jsonFiles.map(async f => {
    const full = path.join(AGENT_SESSIONS_DIR_FIXED, f);
    const s = await fsp.stat(full);
    return { file: full, mtime: s.mtimeMs };
  }));
  stats.sort((a, b) => b.mtime - a.mtime);
  const toDelete = stats.slice(AGENT_SESSIONS_KEEP);
  await Promise.all(toDelete.map(s => fsp.unlink(s.file).catch(() => {})));
  if (toDelete.length > 0) {
    logger.info(`[agent] sessions: cleaned up ${toDelete.length} old files`);
  }
}

// ── 全文检索 ────────────────────────────────────────────────────────────────
//
// 为什么在服务端做：一个会话动辄十几 MB（本机 104 个会话合计 133 MB），正文没法随
// 列表下发给前端做 includes —— 列表接口现在每次都要把这些文件全量 JSON.parse 一遍
// （实测约 0.5 s），再把正文塞进响应就是几 MB 的响应体 × 每次切项目。
//
// 检索范围：标题 + 用户/助手正文。**不含** system 提示、工具调用参数、工具输出：
// 工具输出占了总体积的 88%（13.8 MB / 133 MB），把它算进去的结果是"搜『文件』两个字
// 命中所有会话"，人真正说过的话反而被淹掉。要扩范围是改这一个函数的事。
//
// 缓存：按 mtime+size 判新旧，命中就不重新解析。全量文本只有 1.1 M 字符（工具输出
// 之外的部分），常驻内存没有压力；改一个会话只重解析那一个文件。

const SEARCH_CACHE_LIMIT = 260;
/** 文件绝对路径 → { mtimeMs, size, sessionId, cwd, title, parts: [{ role, text, lower }] } */
const searchEntryCache = new Map();

/** 测试用：清掉缓存，避免同名文件在毫秒内被改写时 mtime+size 完全相同而命中旧内容 */
export function resetSearchEntryCache() {
  searchEntryCache.clear();
}

/** 消息 content → 纯文本（字符串 / parts 数组 / 单个 part；图片等非文本 part 一律跳过） */
export function contentText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const out = [];
    for (const p of content) {
      if (p && p.type === 'text' && typeof p.text === 'string') out.push(p.text);
    }
    return out.join('\n');
  }
  if (content && typeof content === 'object' && content.type === 'text' && typeof content.text === 'string') {
    return content.text;
  }
  return '';
}

async function loadSearchEntry(file) {
  let stat;
  try {
    stat = await fsp.stat(file);
  } catch {
    return null;
  }
  const cached = searchEntryCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;

  let data;
  try {
    data = JSON.parse(await fsp.readFile(file, 'utf-8'));
  } catch {
    return null;   // 坏文件 / 正在被原子写替换：跳过，下一轮再试
  }
  const entry = {
    file,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    sessionId: data.sessionId || path.basename(file, '.json'),
    cwd: data.cwd || '',
    title: data.title || '',
    parts: []
  };
  for (const m of Array.isArray(data.messages) ? data.messages : []) {
    if (m?.role !== 'user' && m?.role !== 'assistant') continue;
    const text = contentText(m.content);
    if (!text) continue;
    entry.parts.push({ role: m.role, text, lower: text.toLowerCase() });
  }
  // Map 保序 = 插入序，超限就淘汰最早进来的那条（不需要真 LRU：检索频率低，够用）
  if (searchEntryCache.size >= SEARCH_CACHE_LIMIT) {
    const oldest = searchEntryCache.keys().next().value;
    if (oldest) searchEntryCache.delete(oldest);
  }
  searchEntryCache.set(file, entry);
  return entry;
}

/** 取匹配点前后的一小段，压掉换行和连续空白（列表里只有一行，换行会被吞成空白） */
function snippetAround(text, index, termLength) {
  const BEFORE = 32;
  const AFTER = 56;
  const start = Math.max(0, index - BEFORE);
  const end = Math.min(text.length, index + termLength + AFTER);
  const body = text.slice(start, end).replace(/\s+/g, ' ').trim();
  return `${start > 0 ? '…' : ''}${body}${end < text.length ? '…' : ''}`;
}

/**
 * 在一条缓存的会话里匹配全部检索词（AND 语义，子串、大小写不敏感）。
 * 命中返回 { count, snippet, where }；count 是所有词出现次数之和（封顶 999）。
 */
function matchEntry(entry, terms) {
  const title = entry.title.toLowerCase();
  let count = 0;
  let snippet = '';
  let where = 'title';

  for (const term of terms) {
    let seen = 0;
    // 从最后一条往前扫：最新那句话通常就是用户记得的那句，摘要取它更贴合直觉
    for (let i = entry.parts.length - 1; i >= 0; i--) {
      const part = entry.parts[i];
      let index = part.lower.indexOf(term);
      while (index !== -1) {
        seen += 1;
        if (!snippet) {
          snippet = snippetAround(part.text, index, term.length);
          where = part.role;
        }
        index = part.lower.indexOf(term, index + term.length);
        if (seen > 999) break;
      }
    }
    if (!seen && title.includes(term)) seen = 1;   // 标题里出现也算命中（一条）
    if (!seen) return null;   // AND：有一个词没出现就不算命中
    count += seen;
  }
  return { count: Math.min(count, 999), snippet, where };
}

/**
 * 全文检索会话正文。
 *
 * @param {object}   options
 * @param {string}   options.query    已小写化的检索串（按空白切词，AND）
 * @param {number}  [options.limit]   最多返回多少条命中
 * @param {(s: {cwd: string}) => boolean} [options.belongs]
 *        可见性判定，由调用方注入 —— 项目隔离规则只有 agentRoutes 里的
 *        sessionBelongsTo 一份，存储层不复制第二套。
 * @returns {Promise<{ hits: Array, total: number, scanned: number, tookMs: number }>}
 */
export async function searchAgentSessions({ query, limit = 30, belongs } = {}) {
  const startedAt = Date.now();
  const terms = String(query || '').toLowerCase().split(/\s+/).filter(Boolean);
  if (!terms.length) return { hits: [], total: 0, scanned: 0, tookMs: 0 };

  const files = (await fsp.readdir(AGENT_SESSIONS_DIR_FIXED).catch(() => []))
    .filter(f => f.endsWith('.json'));

  const hits = [];
  let scanned = 0;
  for (let i = 0; i < files.length; i++) {
    const entry = await loadSearchEntry(path.join(AGENT_SESSIONS_DIR_FIXED, files[i]));
    if (!entry) continue;
    if (belongs && !belongs(entry)) continue;
    scanned += 1;
    const matched = matchEntry(entry, terms);
    if (matched) hits.push({ sessionId: entry.sessionId, ...matched });
    // 首次检索要把 100 多个文件都解析一遍（约 0.5 s），整段同步跑会把 SSE 流卡住 ——
    // 每 8 个文件让一次事件循环，最坏单次停顿降到几十毫秒。
    if ((i & 7) === 7) await new Promise(resolve => setImmediate(resolve));
  }

  hits.sort((a, b) => b.count - a.count);
  return { hits: hits.slice(0, limit), total: hits.length, scanned, tookMs: Date.now() - startedAt };
}

// 更新会话标题
async function renameAgentSession(sessionId, title) {
  const data = await readAgentSessionFile(sessionId);
  data.title = String(title || '').trim() || '(无标题)';
  data.updatedAt = new Date().toISOString();
  await writeAgentSessionFile(sessionId, data);
  return data;
}

export const agentSessionStore = {
  genSessionId: genAgentSessionId,
  autoTitle,
  read: readAgentSessionFile,
  write: writeAgentSessionFile,
  delete: deleteAgentSessionFile,
  listMeta: listAgentSessionsMeta,
  extractInboundBodyTitle,
  enforceRetention: enforceAgentSessionsRetention,
  rename: renameAgentSession,
  contentText,
  DIR: AGENT_SESSIONS_DIR_FIXED,
};
