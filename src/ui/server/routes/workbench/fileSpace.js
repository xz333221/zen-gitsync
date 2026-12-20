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
// 会话级「文件空间」：用户在对话输入框 / 会话列表选择的工作区目录。
//
// 与 session.cwd 的区别（别合并成一个字段）：
//   · session.cwd        —— 会话归属（哪个项目窗口 / hub 的进程启动目录），决定会话列表按项目过滤
//                           与 /api/agent/chat 的 body.cwd 一致性校验；创建会话时定死。
//   · session.fileSpace  —— 用户为本会话**临时指定**的工作目录（可选）。空 / 缺省 = 不设定，
//                           由 Agent 自己根据对话内容用 list_projects 等工具去找。
// 不把 fileSpace 写进 session.cwd：hub 上的会话 cwd 是 `C:\Users\xuze`，若改成另一个项目目录，
// 会话会从 hub 列表里消失（sessionBelongsTo 按 cwd 过滤），聊天入口的项目一致性校验也会拒绝它。
//
// 设定后本轮的工具 / 命令以它为工作目录（见 agentRoutes 里 effectiveCwd），并每轮注入
// 「文件空间」说明块（只进请求副本 / prompt 前缀，不落会话历史 —— 同一会话可以中途改选）。

import path from 'path';
import fsp from 'fs/promises';

/** 单个路径进入元数据 / prompt 前的长度上限（与 workspaceFocus 同档，防超长字段撑坏结构） */
export const MAX_FILE_SPACE_CHARS = 512;

/** 清掉换行 + 去首尾空白 + 截断。纯函数，不碰磁盘。 */
export function normalizeFileSpaceString(value) {
  return String(value ?? '').replace(/[\r\n]/g, ' ').trim().slice(0, MAX_FILE_SPACE_CHARS);
}

/** 路径最后一段（展示名）；空串返回空串 */
export function displayNameFromPath(p) {
  const parts = String(p ?? '').replace(/[\\/]+$/, '').split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : '';
}

// ── 进程内「最新 fileSpace」镜像 ─────────────────────────────
// 场景：一轮对话还在跑（agentRoutes 手里持着当时的 session 对象，每 2s 检查点写盘），
// 用户此时在输入框换了文件空间 → PUT 立即写盘；但随后那轮的检查点 / 收尾写盘会用旧
// session 对象把 fileSpace 盖回去。这里记一份会话 id → 最新值：
//   · PUT / chat 更新 fileSpace 时写入；
//   · 聊天链路每次写盘前取用它覆盖 session.fileSpace；
//   · 新请求读会话后若没有显式带 fileSpace，也以它为准。
// 单实例内即时生效；跨进程（多个 g ui）仍是各自磁盘为准，下一次 PUT 会重新落盘。
const liveFileSpaces = new Map();

/** 记录某会话最新的 fileSpace（'' 也记录 = 已清除） */
export function rememberFileSpace(sessionId, fileSpace) {
  const id = String(sessionId || '').trim();
  if (!id) return;
  liveFileSpaces.set(id, normalizeFileSpaceString(fileSpace));
}

/** 取某会话最新的 fileSpace；没有记录时返回 fallback（undefined 表示没记录过） */
export function recallFileSpace(sessionId, fallback = undefined) {
  const id = String(sessionId || '').trim();
  return id && liveFileSpaces.has(id) ? liveFileSpaces.get(id) : fallback;
}

/** 会话删除时清掉镜像，避免同 id 复用（理论上不会）拿到旧空间 */
export function forgetFileSpace(sessionId) {
  liveFileSpaces.delete(String(sessionId || '').trim());
}

/**
 * 校验客户端传来的文件空间值。
 *   · 空串 / null / undefined → 合法，含义是「取消设定」（返回 path: ''）
 *   · 其余必须是绝对路径且是存在目录；不合法返回 { ok:false, error }（调用方转 400 / SSE error）
 *
 * @param {unknown} value
 * @returns {Promise<{ok: true, path: string} | {ok: false, error: string}>}
 */
export async function resolveFileSpace(value) {
  const raw = normalizeFileSpaceString(value);
  if (!raw) return { ok: true, path: '' };
  if (!path.isAbsolute(raw)) return { ok: false, error: '文件空间必须是绝对路径' };
  let stat = null;
  try {
    stat = await fsp.stat(raw);
  } catch {
    stat = null;
  }
  if (!stat) return { ok: false, error: `文件空间目录不存在：${raw}` };
  if (!stat.isDirectory()) return { ok: false, error: `文件空间不是目录：${raw}` };
  return { ok: true, path: path.resolve(raw) };
}

/**
 * 组装每轮注入给模型的「文件空间」说明块。
 *
 * 两种形态都要注：
 *   · 已设定：告诉模型本轮工作目录就是这个空间，且优先级高于系统提示里首轮记录的 cwd
 *     （同一会话中途换空间时，早期的 system 消息里还写着旧 cwd）。
 *   · 未设定：告诉模型用户没有指定，当前工作目录可作起点，真要找别的项目用 list_projects，
 *     不要靠猜 —— 对应「不设定空间 = Agent 自己去找」的约定。
 *
 * 只进请求副本 / 外部引擎 prompt 前缀，不写 session.messages（见 agentChat.injectRequestContext）。
 */
export function buildFileSpaceBlock({ fileSpace = '', cwd = '', locale = 'zh-CN' } = {}) {
  const en = String(locale || '').startsWith('en');
  const target = normalizeFileSpaceString(fileSpace);
  if (target) {
    const name = displayNameFromPath(target) || target;
    return en
      ? [
          '## File space (selected by the user for this conversation)',
          `- name: ${name}`,
          `- path: ${target}`,
          'From this turn on, tools and commands use it as the working directory (this overrides any earlier working-directory note in the system prompt). When the user says "this project" / "here" / "it", they mean this directory.'
        ].join('\n')
      : [
          '## 文件空间（用户为本会话选定）',
          `- 名称：${name}`,
          `- 路径：${target}`,
          '从这一轮起，工具与命令都以它为工作目录（优先于系统提示里更早记录的工作目录）。用户说「这个项目 / 这里 / 它」时指的就是它。'
        ].join('\n');
  }
  const here = normalizeFileSpaceString(cwd);
  return en
    ? [
        '## File space',
        `No file space is explicitly selected. Your current working directory is \`${here || '(unset)'}\` — use it as the starting point. When the user clearly refers to another project, look it up with list_projects first and use its absolute path; do not guess project paths.`
      ].join('\n')
    : [
        '## 文件空间',
        `用户没有为本会话显式指定文件空间。当前工作目录是 \`${here || '(未设置)'}\`，可先以此为准；若用户明确指别的项目，先用 list_projects 查清路径再用绝对路径，不要凭空猜项目路径。`
      ].join('\n');
}
