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
// 设备中继协议的方法实现（ping / projects.list / sessions.* / chat / abort）。
//
// 口径：
//   · 会话读写复用本机 agentSessionStore 的同一份 JSON 文件（与 g ui 完全同一套数据）；
//   · chat 不另写一套聊天循环，环回调用本机 /api/agent/chat（与 peer localAsk 同一个思路），
//     把 SSE 的 content 增量映射成协议 delta，done/error 收尾后返回 res；
//   · 所有依赖从参数注入，单测可以直接给内存 store / 假 fetch 覆盖协议细节。

import { RelayRequestError } from './client.js';

const USER_VISIBLE_ROLES = new Set(['user', 'assistant']);

// 智能体引擎清单（模型中心「我的 AI」的引擎选择器数据源）。
// 与前端 utils/taskExecutor.ts 的 TASK_EXECUTOR_OPTIONS 同口径：g ai 内置排第一，
// 其余是外部 CLI，id 就是 /api/agent/chat 的 engine 字段取值。
// 未安装的引擎在这里不预先剔除（本机工具探测只有前端有），选了之后由本机 /api/agent/chat 报错透传。
export const AGENT_ENGINE_OPTIONS = [
  { id: 'gai', name: 'g ai' },
  { id: 'claude', name: 'Claude Code' },
  { id: 'opencode', name: 'OpenCode' },
  { id: 'codex', name: 'Codex' },
  { id: 'codebuddy', name: 'CodeBuddy Code' },
  { id: 'pi', name: 'Pi Agent' },
  { id: 'codearts', name: 'CodeArts 码道' },
  { id: 'qoder', name: 'Qoder' },
  { id: 'mcode', name: 'MiniMax Code' },
  { id: 'dsh', name: 'DeepSeek Harness' },
];

// 聊天附件（网页端「我的 AI」随 chat 请求传来的 images/attachments）：
//   · 图片 → 原样作为 dataURL 交给本机 /api/agent/chat 的 images[]（多模态，模型直接"看"）；
//   · 非图片 → 交给本机 /api/agent/chat 的 attachments[]，本机落盘后只把路径写进 system 提示。
// 口径与本机 g ui 的 agentAttachments 一致，这里只再做一次白名单过滤与上限裁剪 ——
// 网页端的限制不可信，超限的附件宁可丢掉，也不能把整轮对话卡死。
const MAX_RELAY_ATTACHMENTS = 10;
const MAX_RELAY_ATTACHMENT_CHARS = 30 * 1024 * 1024; // dataURL 字符串总长上限
const IMAGE_DATA_URL_RE = /^data:image\/[\w.+-]+;base64,/i;
const BASE64_DATA_URL_RE = /^data:[\w.+-]+\/[\w.+-]+;base64,/i;

export function splitChatAttachments(raw) {
  const images = [];
  const files = [];
  let total = 0;
  for (const item of Array.isArray(raw) ? raw : []) {
    if (images.length + files.length >= MAX_RELAY_ATTACHMENTS) break;
    if (!item || typeof item !== 'object') continue;
    const dataUrl = typeof item.dataUrl === 'string' ? item.dataUrl : '';
    if (!BASE64_DATA_URL_RE.test(dataUrl)) continue;
    total += dataUrl.length;
    if (total > MAX_RELAY_ATTACHMENT_CHARS) break;
    if (IMAGE_DATA_URL_RE.test(dataUrl)) images.push(dataUrl);
    else files.push({ name: String(item.name || 'file'), dataUrl });
  }
  return { images, files };
}

function estimateDataUrlBytes(url) {
  const i = url.indexOf(',');
  if (i < 0) return 0;
  const payload = url.slice(i + 1);
  const pad = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((payload.length * 3) / 4) - pad);
}

// 会话里存的多模态 user 消息（content 为 text + image_url 部件）→ 回给网页端的附件清单，
// 这样在 /my 里翻历史也能看到当时发的图（与本机 g ui 的还原逻辑同口径）。
function imageAttachmentsOf(content, messageId) {
  if (!Array.isArray(content)) return [];
  const out = [];
  content.forEach((part, idx) => {
    if (part?.type !== 'image_url') return;
    const url = typeof part.image_url?.url === 'string' ? part.image_url.url : '';
    if (!url) return;
    const mime = /^data:([^;,]+)/.exec(url)?.[1] || 'image/*';
    out.push({
      id: `${messageId}-att${idx}`,
      name: `image-${idx + 1}`,
      size: estimateDataUrlBytes(url),
      type: mime,
      preview: url,
    });
  });
  return out;
}

function nowIso() {
  return new Date().toISOString();
}

function defaultCanonical(p) {
  const s = String(p || '').trim();
  if (!/^[a-zA-Z]:/.test(s)) return s;
  return s.replace(/\//g, '\\').toLowerCase();
}

export function projectNameOf(p) {
  const parts = String(p || '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

function contentTypeText(content, fallbackContentText) {
  if (typeof fallbackContentText === 'function') {
    try { return fallbackContentText(content); } catch {}
  }
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((part) => part && part.type === 'text' && typeof part.text === 'string')
      .map((part) => part.text)
      .join('\n');
  }
  return '';
}

export function mapMessages(sessionId, session, contentText) {
  const raw = Array.isArray(session?.messages) ? session.messages : [];
  const out = [];
  raw.forEach((m, index) => {
    if (!m || !USER_VISIBLE_ROLES.has(m.role)) return;
    const content = contentTypeText(m.content, contentText);
    const messageId = `${sessionId}-m${index}`;
    const attachments = imageAttachmentsOf(m.content, messageId);
    // 只发了图没写字的消息也算一条：没这行它会在历史里凭空消失
    if (!content.trim() && attachments.length === 0) return;
    const createdAt = m.createdAt || m.ts || session?.updatedAt || session?.createdAt || '';
    out.push({
      id: messageId,
      role: m.role,
      content,
      createdAt: String(createdAt),
      ...(attachments.length ? { attachments } : {}),
    });
  });
  return out;
}

function previewFromMessages(messages) {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?.role !== 'assistant' && messages[i]?.role !== 'user') continue;
    const text = String(messages[i].content || '').replace(/\s+/g, ' ').trim();
    if (text) return text.slice(0, 160);
  }
  return '';
}

export function mapSessionSummary(sessionId, session, { messages = null, meta = null } = {}) {
  const sid = String(sessionId || session?.sessionId || '');
  const cwd = String(session?.cwd || '');
  let messageCount = Number(meta?.visibleMessageCount);
  if (!Number.isFinite(messageCount)) {
    if (Array.isArray(messages)) messageCount = messages.length;
    else messageCount = Number(session?.messageCount) || 0;
  }
  let preview = String(meta?.preview || '');
  if (!preview && Array.isArray(messages)) preview = previewFromMessages(messages);
  return {
    id: sid,
    title: String(session?.title || '(无标题)'),
    projectPath: cwd,
    projectName: projectNameOf(cwd),
    preview,
    messageCount,
    createdAt: String(session?.createdAt || ''),
    updatedAt: String(session?.updatedAt || ''),
  };
}

function errorFromSessionStore(err, fallbackMessage = '会话不存在') {
  const status = Number(err?.statusCode) || 500;
  if (status === 404) return new RelayRequestError(fallbackMessage, 404, 'session_not_found');
  if (status === 400) return new RelayRequestError(String(err?.message || '非法 sessionId'), 400, 'invalid_session_id');
  return new RelayRequestError(String(err?.message || err), status >= 400 && status <= 599 ? status : 500);
}

function parseSseEvents(raw, onEvent) {
  const lines = String(raw || '').split(/\r?\n/);
  const dataLines = [];
  for (const line of lines) {
    if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).trim());
    } else if (!line.trim() && dataLines.length) {
      const payload = dataLines.join('\n');
      dataLines.length = 0;
      let evt;
      try { evt = JSON.parse(payload); } catch { continue; }
      onEvent(evt);
    }
  }
  if (dataLines.length) {
    let evt;
    try { evt = JSON.parse(dataLines.join('\n')); } catch { evt = null; }
    if (evt) onEvent(evt);
  }
}

export function createRelayHandlers({
  getLocalPort = () => 0,
  sessionStore,
  searchSessions,
  listProjects = async () => [],
  fetchFn = (...args) => fetch(...args),
  canonicalPath = defaultCanonical,
} = {}) {
  if (!sessionStore) throw new Error('createRelayHandlers 需要 sessionStore');
  const contentText = sessionStore.contentText;
  const activeChats = new Map();
  let chatKeySeq = 0;

  function rebindActiveChat(entry, newSessionId) {
    if (!newSessionId || entry.sessionId === newSessionId) return;
    for (const [key, value] of activeChats) {
      if (value === entry) activeChats.delete(key);
    }
    entry.sessionId = newSessionId;
    activeChats.set(newSessionId, entry);
  }

  function removeActiveChat(entry) {
    for (const [key, value] of activeChats) {
      if (value === entry) activeChats.delete(key);
    }
  }

  async function requestLocalAbort(port, sessionId) {
    if (!port || !sessionId) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    timer.unref?.();
    try {
      const res = await fetchFn(`http://127.0.0.1:${port}/api/agent/abort`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sessionId }),
        signal: controller.signal,
      });
      await res.text().catch(() => {});
    } catch {
      /* 中止是尽力而为：本地服务不可达也不影响协议层尽快结束这一轮 */
    } finally {
      clearTimeout(timer);
    }
  }

  async function ping() {
    return { ts: Date.now() };
  }

  // 模型中心「我的 AI」的引擎 / 模型选择器数据源：
  //   · engines —— 引擎清单（内置 g ai + 外部 CLI，见 AGENT_ENGINE_OPTIONS）
  //   · models  —— 本机 config.json 里配置好的模型（环回读 /api/config/getConfig）
  // 只挑网页需要的字段，apiKey / baseURL 这些本机配置不出机器。
  async function agentOptions() {
    const port = Number(getLocalPort()) || 0;
    if (!port) throw new RelayRequestError('本机 g ui 服务未就绪', 503, 'local_service_unavailable');
    let models = [];
    try {
      const resp = await fetchFn(`http://127.0.0.1:${port}/api/config/getConfig`, {
        headers: { Accept: 'application/json' },
      });
      if (resp.ok) {
        const cfg = await resp.json().catch(() => null);
        models = (Array.isArray(cfg?.models) ? cfg.models : [])
          .filter((m) => m && String(m.model || '').trim() && String(m.baseURL || '').trim())
          .map((m) => ({
            model: String(m.model).trim(),
            name: String(m.name || m.model).trim(),
            isDefault: Boolean(m.isDefault),
          }));
      }
    } catch {
      /* 读不到本机配置时只返回引擎清单，模型列表留空由网页提示 */
    }
    return { engines: AGENT_ENGINE_OPTIONS.map((e) => ({ ...e })), models };
  }

  async function projectsList() {
    const list = await listProjects();
    const rows = (Array.isArray(list) ? list : [])
      .filter((p) => p && typeof p.path === 'string' && p.path)
      .map((p) => ({
        path: p.path,
        name: String(p.name || projectNameOf(p.path)),
        lastActiveAt: String(p.lastActiveAt || ''),
      }));
    rows.sort((a, b) => String(b.lastActiveAt).localeCompare(String(a.lastActiveAt)));
    return { projects: rows };
  }

  async function sessionsList(params = {}) {
    const limitRaw = Number(params.limit);
    const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(Math.floor(limitRaw), 500) : 100;
    const projectFilter = String(params.project || '').trim();
    const projectKey = projectFilter ? canonicalPath(projectFilter) : '';
    const q = String(params.q || '').trim();
    let list = await sessionStore.listMeta({ withPreview: true });
    if (projectKey) {
      list = list.filter((s) => canonicalPath(s.cwd) === projectKey);
    }
    if (q) {
      if (typeof searchSessions === 'function') {
        const found = await searchSessions({ query: q, limit: 10000 });
        const hitIds = new Set((found?.hits || []).map((h) => h.sessionId));
        const lower = q.toLowerCase();
        list = list.filter((s) => hitIds.has(s.sessionId) || String(s.title || '').toLowerCase().includes(lower));
      } else {
        const lower = q.toLowerCase();
        list = list.filter((s) => String(s.title || '').toLowerCase().includes(lower)
          || String(s.preview || '').toLowerCase().includes(lower));
      }
    }
    list.sort((a, b) => String(b.updatedAt || '').localeCompare(String(a.updatedAt || '')));
    return {
      sessions: list.slice(0, limit).map((s) => mapSessionSummary(s.sessionId, s, { meta: s })),
    };
  }

  async function sessionsGet(params = {}) {
    const sessionId = String(params.sessionId || '').trim();
    if (!sessionId) throw new RelayRequestError('缺少 sessionId', 400, 'missing_session_id');
    let data;
    try {
      data = await sessionStore.read(sessionId);
    } catch (err) {
      throw errorFromSessionStore(err);
    }
    const messages = mapMessages(sessionId, data, contentText);
    const session = mapSessionSummary(sessionId, data, { messages });
    session.preview = previewFromMessages(messages);
    return { session, messages };
  }

  async function sessionsDelete(params = {}) {
    const sessionId = String(params.sessionId || '').trim();
    if (!sessionId) throw new RelayRequestError('缺少 sessionId', 400, 'missing_session_id');
    try {
      await sessionStore.delete(sessionId);
    } catch (err) {
      throw errorFromSessionStore(err);
    }
    return { ok: true };
  }

  async function sessionsUpdate(params = {}) {
    const sessionId = String(params.sessionId || '').trim();
    if (!sessionId) throw new RelayRequestError('缺少 sessionId', 400, 'missing_session_id');
    const patch = params.patch && typeof params.patch === 'object' && !Array.isArray(params.patch) ? params.patch : {};
    let data;
    try {
      data = await sessionStore.read(sessionId);
    } catch (err) {
      throw errorFromSessionStore(err);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'title')) {
      const title = typeof patch.title === 'string' ? patch.title.trim() : '';
      if (!title) throw new RelayRequestError('标题不能为空', 400, 'invalid_title');
      data.title = title;
      data.updatedAt = nowIso();
      try {
        await sessionStore.write(sessionId, data);
      } catch (err) {
        throw errorFromSessionStore(err);
      }
    }
    const messages = mapMessages(sessionId, data, contentText);
    return { session: mapSessionSummary(sessionId, data, { messages }) };
  }

  async function chat(params = {}, ctx = {}) {
    const text = String(params?.text ?? '').trim();
    // 图片/附件：网页端把选中的图片压成 dataURL 放在 attachments 里（见 splitChatAttachments）
    const { images, files } = splitChatAttachments(params?.attachments);
    if (!text && images.length === 0 && files.length === 0) {
      throw new RelayRequestError('消息内容不能为空', 400, 'empty_message');
    }
    const sessionIdInput = params.sessionId ? String(params.sessionId).trim() : '';
    const projectPath = params.projectPath ? String(params.projectPath).trim() : '';
    // 网页端（模型中心 /my）选定的引擎与模型：原样转给本机 /api/agent/chat。
    // engine 只在新建会话时生效（已有会话的引擎由服务端锁定，中途换会被 ENGINE_LOCKED 拦下）。
    const requestedEngine = typeof params.engine === 'string' ? params.engine.trim() : '';
    const requestedModel = typeof params.model === 'string' ? params.model.trim() : '';
    if (sessionIdInput) {
      try {
        await sessionStore.read(sessionIdInput);
      } catch (err) {
        throw errorFromSessionStore(err);
      }
    }
    const port = Number(getLocalPort()) || 0;
    if (!port) throw new RelayRequestError('本机 g ui 服务未就绪', 503, 'local_service_unavailable');

    const key = sessionIdInput || `pending-${++chatKeySeq}`;
    const controller = new AbortController();
    const entry = {
      key,
      sessionId: sessionIdInput,
      controller,
      aborted: false,
    };
    activeChats.set(key, entry);

    const signal = ctx?.signal;
    const onAbortSignal = () => {
      entry.aborted = true;
      try { controller.abort(); } catch {}
      if (entry.sessionId) void requestLocalAbort(port, entry.sessionId);
    };
    if (signal?.aborted) onAbortSignal();
    else if (signal && typeof signal.addEventListener === 'function') {
      signal.addEventListener('abort', onAbortSignal, { once: true });
    }

    let streamed = '';
    let finalContent = '';
    let errorMessage = '';
    let errorCode = '';
    let sessionTitle = '';

    const abortResult = async () => {
      const sid = entry.sessionId || sessionIdInput;
      const result = { sessionId: sid };
      if (!sid) return result;
      try {
        const data = await sessionStore.read(sid);
        const messages = mapMessages(sid, data, contentText);
        result.session = mapSessionSummary(sid, data, { messages });
        result.session.preview = previewFromMessages(messages);
        const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
        if (lastAssistant) result.message = lastAssistant;
      } catch { /* 中止时读不到落盘内容也不影响返回 sessionId */ }
      return result;
    };

    try {
      let resp;
      try {
        resp = await fetchFn(`http://127.0.0.1:${port}/api/agent/chat`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'text/event-stream',
          },
          body: JSON.stringify({
            userMessage: text,
            ...(sessionIdInput ? { sessionId: sessionIdInput } : {}),
            ...(projectPath ? { projectPath } : {}),
            ...(images.length ? { images } : {}),
            ...(files.length ? { attachments: files } : {}),
            ...(requestedEngine ? { engine: requestedEngine } : {}),
            ...(requestedModel ? { model: requestedModel } : {}),
            cloudRelay: true,
            locale: 'zh',
          }),
          signal: controller.signal,
        });
      } catch (err) {
        if (entry.aborted || controller.signal.aborted || err?.name === 'AbortError') {
          return await abortResult();
        }
        throw new RelayRequestError(`连不上本机 g ui：${err?.message || err}`, 503, 'local_service_unavailable');
      }

      if (!resp.ok || !resp.body) {
        let detail = '';
        try { detail = (await resp.text()).slice(0, 500); } catch {}
        let msg = detail;
        try {
          const parsed = JSON.parse(detail);
          msg = parsed?.error || parsed?.message || detail;
        } catch {}
        const status = resp.status >= 400 && resp.status <= 599
          ? (resp.status >= 500 ? 502 : resp.status)
          : 502;
        throw new RelayRequestError(`本机智能体返回 ${resp.status}${msg ? `：${msg}` : ''}`, status, 'local_agent_error');
      }

      const handleEvent = (evt) => {
        if (!evt || typeof evt !== 'object') return;
        if (evt.type === 'meta') {
          if (evt.sessionId) rebindActiveChat(entry, String(evt.sessionId));
          if (evt.title) sessionTitle = String(evt.title);
        } else if (evt.type === 'content' && typeof evt.delta === 'string') {
          if (evt.delta && !entry.aborted) {
            streamed += evt.delta;
            try { ctx?.sendStream?.({ type: 'delta', text: evt.delta }); } catch {}
          }
        } else if (evt.type === 'done') {
          if (typeof evt.content === 'string') finalContent = evt.content;
        } else if (evt.type === 'error') {
          if (!entry.aborted) {
            errorMessage = String(evt.error || '未知错误');
            errorCode = String(evt.code || '');
          }
        }
      };

      const decoder = new TextDecoder();
      let buffer = '';
      try {
        for await (const chunk of resp.body) {
          if (entry.aborted) break;
          buffer += typeof chunk === 'string' ? chunk : decoder.decode(chunk, { stream: true });
          let idx;
          while ((idx = buffer.indexOf('\n\n')) >= 0) {
            const raw = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 2);
            parseSseEvents(raw, handleEvent);
          }
          if (entry.aborted) break;
        }
        if (!entry.aborted && buffer.trim()) parseSseEvents(buffer, handleEvent);
      } catch (err) {
        if (entry.aborted || controller.signal.aborted || err?.name === 'AbortError') {
          return await abortResult();
        }
        throw new RelayRequestError(`读取本机智能体输出失败：${err?.message || err}`, 502, 'local_stream_error');
      }
    } catch (err) {
      if (entry.aborted) return await abortResult();
      if (err instanceof RelayRequestError) throw err;
      throw new RelayRequestError(String(err?.message || err), 502, 'chat_failed');
    } finally {
      removeActiveChat(entry);
      if (signal && typeof signal.removeEventListener === 'function') {
        signal.removeEventListener('abort', onAbortSignal);
      }
    }

    if (entry.aborted) return await abortResult();

    if (errorMessage) {
      try { ctx?.sendStream?.({ type: 'error', message: errorMessage }); } catch {}
      const status = errorCode === 'SESSION_BUSY' ? 409
        : (errorCode === 'ENGINE_LOCKED' || errorCode === 'PROJECT_MISMATCH') ? 400
          : 500;
      throw new RelayRequestError(errorMessage, status, errorCode || 'chat_failed');
    }

    const sid = entry.sessionId || sessionIdInput;
    if (!sid) throw new RelayRequestError('本机智能体未返回会话 ID', 502, 'missing_session_id');

    let data = null;
    try { data = await sessionStore.read(sid); } catch {}
    const result = { sessionId: sid };
    if (data) {
      const messages = mapMessages(sid, data, contentText);
      result.session = mapSessionSummary(sid, data, { messages });
      result.session.preview = previewFromMessages(messages);
      const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant') || null;
      const finalText = finalContent || streamed;
      let message = null;
      if (lastAssistant && (!finalText || lastAssistant.content === finalText)) {
        message = lastAssistant;
      } else if (finalText) {
        // 本机路由已落盘时通常命中上面那条；落盘稍慢 / 测试替身时以本轮流式结果为准
        message = {
          id: `${sid}-assistant-${Date.now().toString(36)}`,
          role: 'assistant',
          content: finalText,
          createdAt: nowIso(),
        };
      } else if (lastAssistant) {
        message = lastAssistant;
      }
      if (message) {
        result.message = message;
        try {
          ctx?.sendStream?.({ type: 'message', message });
        } catch {}
      }
    } else {
      const finalText = finalContent || streamed;
      if (finalText) {
        const message = {
          id: `${sid}-assistant-${Date.now().toString(36)}`,
          role: 'assistant',
          content: finalText,
          createdAt: nowIso(),
        };
        result.message = message;
        try { ctx?.sendStream?.({ type: 'message', message }); } catch {}
      }
      result.session = {
        id: sid,
        title: sessionTitle || '(无标题)',
        projectPath: projectPath || '',
        projectName: projectNameOf(projectPath || ''),
        createdAt: nowIso(),
        updatedAt: nowIso(),
      };
    }
    return result;
  }

  async function abort(params = {}) {
    const sid = params.sessionId ? String(params.sessionId).trim() : '';
    let target = null;
    if (sid) {
      target = activeChats.get(sid) || null;
      if (!target) {
        for (const entry of activeChats.values()) {
          if (entry.sessionId === sid) { target = entry; break; }
        }
      }
    } else {
      const entries = [...activeChats.values()];
      target = entries.length ? entries[entries.length - 1] : null;
    }
    if (target) {
      target.aborted = true;
      try { target.controller.abort(); } catch {}
    }
    const port = Number(getLocalPort()) || 0;
    const abortSid = sid || target?.sessionId || '';
    if (port && abortSid) await requestLocalAbort(port, abortSid);
    return { ok: true };
  }

  return {
    ping,
    'agent.options': agentOptions,
    'projects.list': projectsList,
    'sessions.list': sessionsList,
    'sessions.get': sessionsGet,
    'sessions.delete': sessionsDelete,
    'sessions.update': sessionsUpdate,
    chat,
    abort,
  };
}

export function createDefaultRelayHandlers(options) {
  return createRelayHandlers(options);
}
