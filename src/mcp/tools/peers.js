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
// 板块九:跨机器对端(peer)—— 登记了哪些机器、在不在线、让对端那台机器的 g ai 去查/干活。
//
// 真相边界与别的板块不同,这里**不经过本机 g ui**:
//   · 对端清单 → 文件即真相(<DATA_DIR>/peers.json,CLI 与设置面板共用一份);
//   · 在不在线 → 只能现探(对端可能十天半个月不开机,没有常驻心跳);
//   · 提问     → 直连对端自己的 peer 端口(默认 5600),所以本机 g ui 没开也能用。
//
// ⚠️ 令牌纪律:peers.json 里存着对端令牌明文,`askPeerByRef` 回来的 `peer` 也是**完整条目**
//    (含 token)。工具结果里一个字节都不能出去 —— 只投影 id/name/url,与 agent_mcp_servers
//    不回 headers 值是同一条规矩。
import { PEERS_FILE } from '../paths.js';
import {
  listPeerStatus,
  askPeerByRef,
  runPeerTaskByRef,
  submitPeerTaskByRef,
  peerTaskByRef
} from '../../peer/client.js';
import { readState } from '../../peer/store.js';
import { asString, asInt, asBool, truncate } from '../util.js';

/** 没有对端时给的那句话(与 client.askPeerByRef 的口径一致:先在对端开,再在本机登记)。 */
const NO_PEER_HINT = '还没有登记任何对端。在**对端机器**上执行 `g peer on`(会打印地址与令牌),'
  + '再回到这台机器执行 `g peer add <昵称> <地址> --token <令牌>`。'
  + '不想开端口/跨网也能用:配飞书长连接(地址写 `feishu://<对方机器人 open_id>`,步骤见 `g peer feishu help`)。';

export const peerTools = [
  {
    name: 'peers_list',
    description:
      '列出本机登记的**其他电脑**(跨机器对端):昵称、地址、此刻在不在线、对端的 zen-gitsync 版本、'
      + '以及**对端自报的系统**(os)与常见 shell,还有本机自己的 peer 身份与开关状态。'
      + '什么时候用:用户问的是"另一台机器上的事"(那台服务器上有哪些项目、某个部署做完没有),'
      + '先用这个看清能问谁,再用 peer_ask 去问。'
      + '⚠️ 对端系统以 os 字段为准 —— 那是它自报的,别拿本机系统去假设对端'
      + '(本机是 Windows 不代表对端不是 Linux,反之亦然;os 为 null 只说明对方版本旧、没报,不代表没有系统)。'
      + '在线状态是**现探**的(并发,每台 2 秒超时),不是缓存;不回令牌。'
      + '对端 url 以 `feishu://` 开头表示走飞书长连接(不需要对端开端口、不局限局域网;由本机运行中的 g ui 持有长连接)。',
    inputSchema: {
      type: 'object',
      properties: {
        probe: {
          type: 'boolean',
          description: '是否现探在线状态,默认 true。false = 只读清单不联网(此时 online 一律 false,不代表离线)',
        },
      },
    },
    async handler(args) {
      const probe = asBool(args?.probe, true);
      const state = await readState();
      const status = await listPeerStatus({ probe });

      // listPeerStatus 在线时回的是**对端自报的 id**,离线时回本地登记的 id ——
      // 两边不一定相同,所以 has_token 按 url 对齐(url 在两种分支里都是本地那条)。
      const tokenByUrl = new Map(state.peers.map(p => [p.url, !!p.token]));
      const peers = status.map(p => ({
        id: p.id || '',
        name: p.name || '',
        url: p.url,
        online: p.online === true,
        version: p.label || null,
        // os 是**对端自报**的（/api/peer/info），null = 老版本对端没这个字段（不知道，不是没有系统）。
        // 只投影 platform / arch / label 这类非敏感信息，令牌一个字节都不出去。
        os: p.os ? { platform: p.os.platform || '', arch: p.os.arch || '', label: p.os.label || '' } : null,
        shell: p.shell || '',
        has_token: tokenByUrl.get(p.url) === true,
        error: p.error || null,
      }));
      const self = state.self;

      return {
        source: probe ? 'live' : 'file',
        file: PEERS_FILE,
        self: self
          ? { id: self.id, name: self.name, port: self.port, host: self.host, enabled: self.enabled, has_token: !!self.token }
          : null,
        total: peers.length,
        online_count: peers.filter(p => p.online).length,
        peers,
        note: probe
          ? '在线状态是这一刻探出来的。os 是对端自报的系统(它那边跑的是什么),null 只表示对方版本旧没报,不代表没有系统;'
            + '别拿本机系统去假设对端。离线原因看 error:令牌不匹配(对端重生成过令牌)与地址写错/没开端口是两回事。'
          : '⚠️ probe=false:**没有探活**,online 一律 false、os 一律 null,不代表对端离线或没有系统。',
        hint: peers.length === 0
          ? NO_PEER_HINT
          : (self && !self.enabled ? '本机 peer 服务没开(别的机器问不到你),但你仍然可以问别人。开:`g peer on`。' : undefined),
      };
    },
  },

  {
    name: 'peer_ask',
    description:
      '向**另一台电脑**上的 g ai 提问,把它的回答原样带回来(跨机器通信)。'
      + '什么时候用:要查/要做的事在那台机器上 —— 它的目录、项目、任务、日志、部署状态,'
      + '这些本机工具看不到,别猜,直接问它。'
      + '⚠️ 对端是另一个正在跑的智能体,一次问答可能几十秒到几分钟:同一件事别反复问,'
      + '也不要拿它当跑命令的通道(本机的活自己干)。问题上限 4000 字。'
      + '问之前先看 peers_list 里的 os:对端 Windows 就用 cmd 的说法,Linux 才用 shell 的说法,别按本机系统假设它。'
      + '会话自动续接:同一台对端的第二问还记得第一问。先用 peers_list 看清谁在线。'
      + '地址是 feishu:// 的对端走飞书长连接:不受局域网/端口限制,也不受下面 300 秒 HTTP 连接超时的限制。',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要问的话。写得像对人说话:把你已知的上下文一起给它("X 项目今天推了 3 个提交,部署了吗"),它看不到你这边的会话',
        },
        peer: { type: 'string', description: '对端的 id 或昵称(从 peers_list 拿)。只有一台对端时可以省略' },
        timeout_seconds: { type: 'integer', description: '最长等多久,默认 300 秒(上限 1800)。注意:超过约 300 秒的等待会被网络栈先掐断,长任务请用异步任务工具或拆成几步下发' },
      },
      required: ['question'],
    },
    async handler(args, ctx) {
      const question = asString(args?.question);
      if (!question) return { error: '需要 question(要问对端的那句话)。' };
      const ref = asString(args?.peer);
      const timeoutSeconds = asInt(args?.timeout_seconds, 300, { min: 10, max: 1800 });
      const startedAt = Date.now();

      try {
        // signal 必须往下传:调用方(客户端)放弃等待时,只有掐断这一跳,对端才会
        // 中止它那一轮并放掉会话闸。不传的话对端把这一轮跑到底,固定的 `in:<from>`
        // 会话被占住,之后每一问都回 SESSION_BUSY —— 而用户根本没在和它对话。
        const result = await askPeerByRef(ref, question, {
          timeoutMs: timeoutSeconds * 1000,
          signal: ctx?.signal,
        });
        // ⚠️ result.peer 是 peers.json 里的完整条目(带 token),只投影这几个字段。
        // os/shell 取自 peerInfo(对端自报,已在 client 里单独探过,失败为 null),同样不含令牌。
        const peer = result?.peer || {};
        const peerOs = result?.peerInfo?.os || null;
        return {
          source: 'live',
          // callPeer 对 401 / 超时 / ok:false 一律抛,所以能走到这里就是真拿到了回答
          ran: true,
          peer: {
            id: peer.id || '',
            name: peer.name || ref || '',
            url: peer.url || '',
            os: peerOs ? { platform: peerOs.platform || '', arch: peerOs.arch || '', label: peerOs.label || '' } : null,
            shell: result?.peerInfo?.shell || '',
          },
          session_id: result?.sessionId || null,
          elapsed_ms: typeof result?.ms === 'number' ? result.ms : Date.now() - startedAt,
          answer: truncate(String(result?.answer || '').trim(), 12000, 10000),
        };
      } catch (err) {
        return {
          source: 'live',
          ran: false,
          peer: ref || null,
          elapsed_ms: Date.now() - startedAt,
          answer: '',
          error: String(err?.message || err),
          note: '⚠️ 这一问**没有拿到回答**,不要当成对端已经答复,也不要向用户承诺那台机器上的事已经做了。'
            + '先用 peers_list 看谁在线、error 是什么原因(令牌不匹配 / 地址写错 / 对端没开 peer;'
            + '飞书对端则看本机与对端的 g ui 是否在跑、是否开着飞书连接),再决定要不要重试。'
            + '另外先看 error 的措辞:若写的是「已接收请求但没返回完整响应」或「连接中途断开」,说明**请求已经送达**、'
            + '对端可能已经把活干完了,只是回执没回来 —— 这种情况先别重复下发,改成问它「刚才那件事做完了吗」核对结果。',
        };
      }
    },
  },
  {
    name: 'peer_task',
    description:
      '把一件事**提交**给对端,并在本工具内轮询等结果 —— 适合要跑几分钟的事(构建、部署、批量检查、跑测试)。'
      + '与 peer_ask 的区别:peer_ask 是同步问一句,受 HTTP 连接寿命限制(约 300 秒就会被网络栈掐断);'
      + 'peer_task 是「接单 + 轮询」,提交方断开也不影响任务在对端继续跑完。'
      + '⚠️ 如果返回 `pending: true`,说明任务**已经在对端跑着**、只是还没结束 —— 不要重复提交,'
      + '用 peer_task_status 带同一个 task_id 继续查。',
    inputSchema: {
      type: 'object',
      properties: {
        question: {
          type: 'string',
          description: '要对方做的事,写成完整一句(它看不到你这边的会话)',
        },
        peer: { type: 'string', description: '对端的 id 或昵称;只有一台对端时可省略' },
        wait_seconds: {
          type: 'integer',
          description: '在本工具内最多等多久拿结果,默认 300 秒(上限 900)。传 0 = 只提交,立刻返回 task_id',
        },
      },
      required: ['question'],
    },
    async handler(args, ctx) {
      const question = asString(args?.question);
      if (!question) return { error: '需要 question(要对方做的事)。' };
      const ref = asString(args?.peer);
      const waitSeconds = asInt(args?.wait_seconds, 300, { min: 0, max: 900 });
      const startedAt = Date.now();

      if (waitSeconds === 0) {
        const { peer, taskId } = await submitPeerTaskByRef(ref, question);
        return {
          source: 'live',
          ran: false,
          pending: true,
          task_id: taskId,
          peer: { id: peer.id || '', name: peer.name || ref || '', url: peer.url || '' },
          note: '已提交,任务在对端后台执行。用 peer_task_status 带上这个 task_id 查结果。',
        };
      }

      try {
        const result = await runPeerTaskByRef(ref, question, {
          timeoutMs: waitSeconds * 1000,
          signal: ctx?.signal,
        });
        const peer = result.peer || {};
        return {
          source: 'live',
          ran: true,
          pending: false,
          task_id: result.taskId,
          peer: { id: peer.id || '', name: peer.name || ref || '', url: peer.url || '' },
          elapsed_ms: Date.now() - startedAt,
          answer: truncate(String(result?.answer || '').trim(), 12000, 10000),
        };
      } catch (err) {
        // pending = 任务还在跑，不是失败。这两件事必须分开说，否则会重复下发同一件事。
        if (err?.pending) {
          return {
            source: 'live',
            ran: false,
            pending: true,
            task_id: err.taskId || null,
            elapsed_ms: Date.now() - startedAt,
            error: String(err?.message || err),
            note: '任务**还在对端执行**,不要重复提交。用 peer_task_status 带同一个 task_id 继续查。',
          };
        }
        return {
          source: 'live',
          ran: false,
          pending: false,
          task_id: err?.taskId || null,
          elapsed_ms: Date.now() - startedAt,
          error: String(err?.message || err),
          note: '这一单没有拿到结果。先看 error 的措辞:说「端口没开 / 主机名」是通道问题,'
            + '说「已接收请求」「中途断开」则请求已经送达、对端可能做过,先问它「刚才那件事做完了吗」核对。',
        };
      }
    },
  },
  {
    name: 'peer_task_status',
    description:
      '查一个**已经提交**的跨机器任务(peer_task 返回的 task_id)现在到哪一步了:'
      + 'running / done / error。任务结束后一小时内可查;对端重启过就查不到了(结果只在内存里)。',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'peer_task 返回的 task_id' },
        peer: { type: 'string', description: '对端的 id 或昵称;只有一台对端时可省略' },
      },
      required: ['task_id'],
    },
    async handler(args) {
      const taskId = asString(args?.task_id);
      if (!taskId) return { error: '需要 task_id。' };
      const ref = asString(args?.peer);
      try {
        const state = await peerTaskByRef(ref, taskId);
        const running = state?.status === 'running';
        return {
          source: 'live',
          task_id: taskId,
          status: state?.status || 'unknown',
          ran: state?.status === 'done',
          pending: running,
          elapsed_ms: typeof state?.elapsedMs === 'number' ? state.elapsedMs : null,
          answer: state?.status === 'done' ? truncate(String(state?.answer || '').trim(), 12000, 10000) : '',
          error: state?.status === 'error' ? String(state.error || '') : '',
          note: running
            ? '还在跑。隔一会儿再查,不要重复提交同一件事。'
            : state?.status === 'error'
              ? '任务失败了,看 error。'
              : '',
        };
      } catch (err) {
        return {
          source: 'live',
          task_id: taskId,
          status: 'unknown',
          ran: false,
          error: String(err?.message || err),
          note: '查不到这个任务可能是:task_id 写错、已过保留期(1 小时)、或对端重启过。'
            + '这种情况再去问对端「刚才那件事做完了吗」,别直接重发。',
        };
      }
    },
  },
];