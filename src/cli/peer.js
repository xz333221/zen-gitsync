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
// `g peer` —— 跨机器通信的配置入口（g ai 与另一台机器上的 g ai 对话）。
//
// 三条命令构成最小闭环：
//   A 上 `g peer on`          → 打印本机地址与令牌
//   B 上 `g peer add 服务器 <地址> --token <令牌>`  → 校验一次 /info 并把对端 id 记下来
//   B 上 `g peer ask 服务器 "你那边有哪些项目"`      → 直接跑通一轮跨机器问答
//
// 为什么不把这些塞进 config.json / 界面：peer 身份只跟机器有关、且是"一次配好长期用"，
// 命令行更快，也便于在两台机器上照抄同一套步骤。

import os from 'node:os';
import chalk from 'chalk';

import {
  ensureSelf,
  updateSelf,
  readState,
  listPeers,
  removePeer,
  upsertPeer,
  updateFeishu,
  PEER_DEFAULT_PORT,
  maskToken
} from '../peer/store.js';
import { fetchPeerInfo, askPeer } from '../peer/client.js';
import { isFeishuUrl, buildFeishuUrl } from '../peer/feishuProtocol.js';
import { fetchFeishuBotInfo } from '../peer/feishuRuntime.js';
import { listLiveInstances, liveFetch } from '../mcp/live.js';

const USAGE = `
用法:
  g peer                          查看本机节点身份与已登记的对端
  g peer on [--name 昵称] [--port 5600] [--host 0.0.0.0]
                                  开启本机的 peer 端口(重启 g ui 后生效)
  g peer off                      关闭本机的 peer 端口
  g peer add <昵称> <地址> --token <令牌>
                                  登记一台对端,例如:
                                  g peer add 服务器 http://192.168.1.20:5600 --token <令牌>
                                  g peer add 服务器 feishu://<对方机器人 open_id> --token <令牌>
  g peer rm <昵称|id>             移除一台对端
  g peer ask <昵称|id> <问题>     向对端提一个问题(端到端自检)
  g peer help                     显示本帮助

飞书连接(不用开端口、跨网也能用,本机主动出站长连接):
  g peer feishu                   查看飞书连接状态与配对信息(机器人 open_id / 令牌)
  g peer feishu set --app-id <cli_xxx> --app-secret <secret> --chat-id <oc_xxx> [--allow-users ou_a,ou_b]
                                  填飞书自建应用凭证与群 ID,并开启飞书连接
                                  (--allow-users 限制谁能用飞书给本机发指令;留空/none 表示不限)
  g peer feishu on | off          开启 / 关闭飞书长连接
  g peer feishu test              用当前凭证调飞书接口验证(查本机机器人身份)
  g peer feishu help              查看飞书应用的创建步骤

说明:
  · peer 端口是**独立端口**,与 g ui 的随机端口无关;只有 g ui 在跑时才监听。
  · 令牌在「g peer on」时自动生成,对端要填的就是这串;它等价于"允许对方问我"的钥匙,
    不要贴到聊天/仓库里。
  · 地址用对端在局域网内的 IP(下面会列出本机可作为地址的网卡)。
  · 飞书长连接由运行中的 g ui 持有(整机只能一条),改完配置后自动重连。
  · 开新会话:在群里/私聊发 /new 或「新会话」,或 g peer ask <对端> /new ——
    清掉那条会话的绑定,下一条消息开新会话。
`.trim();

const FEISHU_USAGE = `
飞书连接 —— 用飞书长连接代替"局域网 + 开端口"的跨机器 peer。

每台机器准备一个飞书企业自建应用(两个机器人要在同一个群里):

  1. 打开 https://open.feishu.cn/app → 创建企业自建应用
  2. 「添加应用能力」→ 开启 机器人
  3. 「权限管理」添加:
       · im:message:send_as_bot                     (以应用身份发消息)
       · im:message.group_at_msg.include_bot:readonly
                                                    (接收群里用户/其他机器人 @ 当前机器人)
  4. 「版本管理与发布」创建版本并发布(企业管理员审批通过)
  5. 建一个私有群(只放机器人 + 自己),把两台机器的机器人都拉进群;
     群右上角 → 群设置 → 复制 群 ID(oc_ 开头)
  6. 在每台机器上:
       g peer feishu set --app-id cli_xxx --app-secret xxx --chat-id oc_xxx
     然后启动 g ui(它会在后台主动连上飞书长连接)
  7. 回到开发者后台:该应用 →「事件与回调」→ 订阅方式选「使用长连接接收事件」并保存
     (必须先有 g ui 连着长连接才能保存成功) → 添加事件「接收消息 im.message.receive_v1」
     → 再发布一次版本
  8. 配对:
       · 在 B 机器上跑 g peer feishu (或看设置面板「飞书连接」) 复制它的机器人 open_id 和令牌
       · 在 A 机器上跑:
           g peer add 服务器 feishu://<B的机器人open_id> --token <B的令牌>
         (或直接在 g ui「跨机器」设置里把 feishu://ou_xxx 填进地址栏)

之后 g peer ask / g ai 的 peer_ask / peer_task 会自动走飞书通道。
另外,直接私聊机器人(或在上面的群里 @ 机器人)就能用手机给这台机器的 g ai 发指令,回复会发回飞书。
默认不限制谁能发指令(由飞书应用可用范围 + 私有群成员把关);要收紧可用 --allow-users ou_xxx,ou_yyy。
`.trim();

/** 列出本机可能对外的 IPv4 地址（给用户抄地址用，跳过回环与虚拟网卡）。 */
function localAddresses() {
  const out = [];
  for (const [name, list] of Object.entries(os.networkInterfaces())) {
    for (const item of list || []) {
      if (item.family !== 'IPv4' && item.family !== 4) continue;
      if (item.internal) continue;
      out.push({ name, address: item.address });
    }
  }
  return out;
}

/** 从 argv 里取 `--key value` / `--flag`。 */
function parseFlags(argv) {
  const flags = {};
  const rest = [];
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next && !next.startsWith('--')) { flags[key] = next; i += 1; } else { flags[key] = true; }
    } else {
      rest.push(a);
    }
  }
  return { flags, rest };
}

async function cmdStatus() {
  const state = await ensureSelf();
  const self = state.self;
  console.log(chalk.bold('本机节点'));
  console.log(`  昵称   ${self.name}`);
  console.log(`  节点 id ${self.id}`);
  console.log(`  端口   ${self.host}:${self.port}  ${self.enabled ? chalk.green('已开启') : chalk.gray('未开启（g peer on 开启）')}`);
  console.log(`  令牌   ${self.enabled ? self.token : maskToken(self.token)}`);

  // 探活要带对端令牌：listPeers() 是**脱敏视图**（不含 token），拿它去请求会
  // 让 Bearer 为空 → 对端一律 401 → 在线的对端被误判成「离线·令牌无效」。
  // 与 src/peer/client.js 的 listPeerStatus 保持同一口径：内部读数据用 readState()。
  const { peers, feishu } = await readState();
  if (feishu && (feishu.appId || feishu.enabled)) {
    console.log(`  飞书   ${feishu.enabled ? chalk.green('已开启') : chalk.gray('未开启')}`
      + chalk.gray(` app=${feishu.appId || '—'} 群=${feishu.chatId || '—'} 机器人=${feishu.botOpenId || '（连接后自动获取）'}`));
  }
  console.log('');
  console.log(chalk.bold(`对端（${peers.length}）`));
  if (!peers.length) {
    console.log(chalk.gray('  还没有。在另一台机器上 `g peer on`，然后 `g peer add <昵称> <地址> --token <令牌>`。'));
    console.log(chalk.gray('  不想开端口 / 跨网：用飞书长连接，步骤见 `g peer feishu help`。'));
    return;
  }
  for (const p of peers) {
    let tag = chalk.gray('[离线]');
    try {
      const info = await fetchPeerInfo(p, { timeoutMs: isFeishuUrl(p.url) ? 8000 : 2000 });
      tag = chalk.green('[在线]') + chalk.gray(` ${info.name} ${info.version || ''}`.trimEnd());
    } catch (e) {
      tag = chalk.gray(`[离线] ${e.message}`);
    }
    console.log(`  ${p.name.padEnd(12)} ${p.url}  ${tag}`);
  }
}

async function cmdOn(flags) {
  const port = flags.port ? Number(flags.port) : PEER_DEFAULT_PORT;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    console.error(chalk.red(`端口不合法: ${flags.port}`));
    process.exitCode = 1;
    return;
  }
  const before = await ensureSelf();
  const after = await updateSelf({
    enabled: true,
    port,
    name: typeof flags.name === 'string' ? flags.name : undefined,
    host: typeof flags.host === 'string' ? flags.host : undefined
  });
  const self = after.self;

  console.log(chalk.green(`已开启 peer：${self.host}:${self.port}（节点 ${self.id}「${self.name}」）`));
  if (before.self.enabled !== true) {
    console.log(chalk.yellow('重启 g ui 后才会真正开始监听（端口在服务启动时绑定）。'));
  }
  console.log('');
  console.log(chalk.bold('给另一台机器用的信息'));
  console.log(`  地址: http://<本机局域网 IP>:${self.port}`);
  const addrs = localAddresses();
  if (addrs.length) {
    console.log(chalk.gray('  本机可用的局域网地址:'));
    for (const a of addrs) console.log(chalk.gray(`    ${a.address}  (${a.name})`));
  } else {
    console.log(chalk.gray('  没探到局域网地址（可能没连网络）。'));
  }
  console.log(`  令牌: ${self.token}`);
  console.log('');
  console.log(chalk.gray('在另一台机器上执行：'));
  console.log(chalk.gray(`  g peer add ${self.name} http://${addrs[0]?.address || '<本机IP>'}:${self.port} --token ${self.token}`));
  console.log('');
  console.log(chalk.gray('不想开端口 / 跨网也能用：配飞书长连接，步骤见 `g peer feishu help`。'));
}

async function cmdOff() {
  await ensureSelf();
  await updateSelf({ enabled: false });
  console.log(chalk.green('已关闭本机的 peer 端口（重启 g ui 后不再监听）。'));
}

async function cmdAdd(rest, flags) {
  const [name, url] = rest;
  const token = typeof flags.token === 'string' ? flags.token.trim() : '';
  if (!name || !url) {
    console.error(chalk.red('用法: g peer add <昵称> <地址> --token <令牌>'));
    process.exitCode = 1;
    return;
  }
  if (!token) {
    console.error(chalk.red('缺少 --token。<令牌> 在对端机器执行 `g peer on` 时会打印。'));
    process.exitCode = 1;
    return;
  }
  const feishu = isFeishuUrl(url);
  const normalized = (feishu || url.startsWith('http')) ? url : `http://${url}`;

  // 先探一次：能连上 + 令牌对 + 拿到对方的真实 id（之后按 id 寻址，改 IP 也不会认错人）
  let info;
  try {
    info = await fetchPeerInfo({ url: normalized.replace(/\/+$/, ''), token }, { timeoutMs: feishu ? 8000 : 5000 });
  } catch (e) {
    console.error(chalk.red(`登记失败：${e.message}`));
    if (feishu) {
      console.error(chalk.gray('排查顺序：本机 g ui 是否在跑且已开启飞书连接 → 对端 g ui 是否在跑且已开启飞书连接 → 地址是否是对端的机器人 open_id（ou_ 开头）→ 令牌是否正确。'));
    } else {
      console.error(chalk.gray('排查顺序：对端 g ui 是否在跑 → 对端是否 `g peer on` → 局域网是否互通（防火墙）→ 令牌是否正确。'));
    }
    process.exitCode = 1;
    return;
  }

  await upsertPeer({ id: info.id || '', name, url: normalized, token });
  console.log(chalk.green(`已登记对端「${name}」→ ${normalized}（对方节点 ${info.id || '未知'}「${info.name}」）`));
  console.log(chalk.gray(`自检：g peer ask ${name} "你那边现在有哪些项目？"`));
}

async function cmdRm(rest) {
  const ref = rest[0];
  if (!ref) {
    console.error(chalk.red('用法: g peer rm <昵称|id>'));
    process.exitCode = 1;
    return;
  }
  const { removed, peer } = await removePeer(ref);
  console.log(removed ? chalk.green(`已移除对端「${peer.name}」`) : chalk.yellow(`没有找到「${ref}」`));
}

async function cmdAsk(rest) {
  const ref = rest[0];
  const question = rest.slice(1).join(' ').trim();
  if (!ref || !question) {
    console.error(chalk.red('用法: g peer ask <昵称|id> <问题>'));
    process.exitCode = 1;
    return;
  }
  const state = await ensureSelf();
  const peers = await listPeers();
  const peer = peers.find((p) => p.id.toLowerCase() === ref.toLowerCase() || p.name.toLowerCase() === ref.toLowerCase());
  if (!peer) {
    console.error(chalk.red(`没有找到对端「${ref}」。现有：${peers.map((p) => p.name).join(' / ') || '（空）'}`));
    process.exitCode = 1;
    return;
  }
  const full = (await readState()).peers.find((p) => p.url === peer.url);
  console.log(chalk.gray(`→ 正在问「${peer.name}」（对方是另一个智能体，可能需要一会儿）…`));
  try {
    const result = await askPeer(full, state.self, question);
    console.log('');
    console.log(chalk.bold(`【${peer.name}】`));
    console.log(result.answer || chalk.yellow('（对方没有给出正文）'));
    console.log('');
    console.log(chalk.gray(`用时 ${(result.ms / 1000).toFixed(1)}s，会话 ${result.sessionId || '新会话'}`));
  } catch (e) {
    console.error(chalk.red(`提问失败：${e.message}`));
    process.exitCode = 1;
  }
}

// ── 飞书连接 ────────────────────────────────────────────────────────────────

/** 找一个正在跑的 hub/full 实例并通知它重读 peers.json（飞书配置改动靠它生效）。 */
async function notifyLiveReload() {
  try {
    const instances = await listLiveInstances();
    const targets = instances.filter((i) => i.role === 'hub' || i.role === 'full' || i.peerPort > 0);
    for (const inst of targets) {
      const res = await liveFetch(inst.url, '/api/peer-settings/reload', { method: 'POST', timeoutMs: 20000 });
      if (res.ok && res.payload?.success) return { notified: true };
    }
  } catch { /* 没有活实例就是没通知到 */ }
  return { notified: false };
}

/** 问运行中的 g ui 当前飞书长连接状态（拿不到返回 null）。 */
async function readFeishuLiveStatus() {
  try {
    const instances = await listLiveInstances();
    const score = (i) => (i.role === 'hub' ? 100 : 0) + (i.peerPort > 0 ? 50 : 0);
    const ordered = [...instances].sort((a, b) => score(b) - score(a));
    for (const inst of ordered) {
      const res = await liveFetch(inst.url, '/api/peer-settings/feishu/relay', {
        method: 'POST',
        body: { action: 'status' },
        timeoutMs: 4000
      });
      if (res.ok && res.payload?.success && res.payload.status) return res.payload.status;
    }
  } catch { /* ignore */ }
  return null;
}

async function cmdFeishuStatus() {
  const state = await ensureSelf();
  const self = state.self;
  const f = state.feishu || {};
  console.log(chalk.bold('飞书连接'));
  console.log(`  开关   ${f.enabled ? chalk.green('已开启') : chalk.gray('未开启（g peer feishu on 开启）')}`);
  console.log(`  App ID ${f.appId || chalk.gray('（未填）')}`);
  console.log(`  密钥   ${f.appSecret ? maskToken(f.appSecret) : chalk.gray('（未填）')}`);
  console.log(`  群 ID  ${f.chatId || chalk.gray('（未填）')}`);
  const allowedUsers = Array.isArray(f.allowedUsers) ? f.allowedUsers : [];
  console.log(`  指令用户 ${allowedUsers.length ? allowedUsers.join('、') : chalk.gray('不限制（能私聊/在群里 @ 机器人的用户都可以）')}`);
  const live = await readFeishuLiveStatus();
  if (live) {
    const label = live.connected
      ? chalk.green('已连接')
      : (live.running ? chalk.yellow(`连接中（${live.state || '...'}）`) : chalk.gray('未运行'));
    console.log(`  长连接 ${label}${live.error ? chalk.gray(` ${live.error}`) : ''}`);
  } else {
    console.log(`  长连接 ${chalk.gray('没找到运行中的 g ui（启动 g ui 后由它持有长连接）')}`);
  }
  const botOpenId = live?.botOpenId || f.botOpenId || '';
  const botName = live?.botName || f.botName || '';
  console.log('');
  console.log(chalk.bold('给另一台机器用的信息（飞书）'));
  if (botOpenId) {
    console.log(`  机器人 ${botName ? `${botName} ` : ''}${botOpenId}`);
    console.log(`  地址   ${buildFeishuUrl(botOpenId)}`);
  } else {
    console.log(chalk.gray('  机器人 open_id 还没拿到：填好凭证并启动 g ui 连上飞书后会自动显示（也可先跑 g peer feishu test）'));
  }
  console.log(`  令牌   ${self.token}`);
  if (botOpenId) {
    console.log('');
    console.log(chalk.gray('在另一台机器上执行：'));
    console.log(chalk.gray(`  g peer add ${self.name || '对端'} ${buildFeishuUrl(botOpenId)} --token ${self.token}`));
  }
}

async function cmdFeishuSet(flags) {
  const patch = {};
  if (typeof flags['app-id'] === 'string') patch.appId = flags['app-id'];
  if (typeof flags['app-secret'] === 'string') patch.appSecret = flags['app-secret'];
  if (typeof flags['chat-id'] === 'string') patch.chatId = flags['chat-id'];
  if (typeof flags['allow-users'] === 'string') {
    const raw = flags['allow-users'].trim();
    const list = (raw === 'none' || raw === '-') ? [] : raw.split(/[,\s]+/).map((v) => v.trim()).filter(Boolean);
    const bad = list.find((v) => !v.startsWith('ou_'));
    if (bad) {
      console.error(chalk.red(`用户 open_id 应以 ou_ 开头：${bad}`));
      process.exitCode = 1;
      return;
    }
    patch.allowedUsers = list;
  }
  if (!patch.appId && !patch.appSecret && !patch.chatId && patch.allowedUsers === undefined) {
    console.error(chalk.red('至少提供 --app-id / --app-secret / --chat-id / --allow-users 之一'));
    console.error(chalk.gray('用法: g peer feishu set --app-id cli_xxx --app-secret xxx --chat-id oc_xxx [--allow-users ou_a,ou_b]'));
    process.exitCode = 1;
    return;
  }
  if (patch.appId && !patch.appId.trim().startsWith('cli_')) {
    console.error(chalk.red('App ID 应以 cli_ 开头（飞书开放平台 → 凭证与基础信息）'));
    process.exitCode = 1;
    return;
  }
  if (patch.chatId && !patch.chatId.trim().startsWith('oc_')) {
    console.error(chalk.red('群 Chat ID 应以 oc_ 开头（飞书群设置页可复制）'));
    process.exitCode = 1;
    return;
  }
  await updateFeishu(patch);
  const after = await ensureSelf();
  const f = after.feishu;
  if (f.appId && f.appSecret && f.chatId) {
    await updateFeishu({ enabled: true });
    console.log(chalk.green(`已保存飞书配置并开启：app=${f.appId} 群=${f.chatId}`));
  } else {
    console.log(chalk.yellow('已保存，但配置还不完整（App ID / App Secret / 群 Chat ID 三样都要有）——补齐后再 `g peer feishu on`。'));
  }
  const { notified } = await notifyLiveReload();
  console.log(notified ? chalk.gray('已通知运行中的 g ui 重新连接飞书长连接。') : chalk.gray('当前没有运行中的 g ui —— 启动 g ui 后自动生效。'));
}

async function cmdFeishuToggle(on) {
  const state = await ensureSelf();
  const f = state.feishu || {};
  if (on && (!f.appId || !f.appSecret || !f.chatId)) {
    console.error(chalk.red('飞书配置不完整：先执行 `g peer feishu set --app-id ... --app-secret ... --chat-id ...`'));
    process.exitCode = 1;
    return;
  }
  await updateFeishu({ enabled: on });
  const { notified } = await notifyLiveReload();
  console.log(chalk.green(on ? '已开启飞书连接' : '已关闭飞书连接'));
  console.log(notified ? chalk.gray('已通知运行中的 g ui 生效。') : chalk.gray('当前没有运行中的 g ui —— 启动 g ui 后生效。'));
}

async function cmdFeishuTest() {
  const state = await ensureSelf();
  const f = state.feishu || {};
  if (!f.appId || !f.appSecret) {
    console.error(chalk.red('还没填 App ID / App Secret：先执行 `g peer feishu set --app-id ... --app-secret ... --chat-id ...`'));
    process.exitCode = 1;
    return;
  }
  try {
    const info = await fetchFeishuBotInfo({ appId: f.appId, appSecret: f.appSecret });
    console.log(chalk.green(`凭证有效：机器人「${info.name || '?'}」 open_id=${info.openId || '?'}`));
    if (info.openId && (info.openId !== f.botOpenId || info.name !== f.botName)) {
      await updateFeishu({ botOpenId: info.openId, botName: info.name }).catch(() => {});
    }
  } catch (e) {
    console.error(chalk.red(`飞书凭证校验失败：${e.message}`));
    process.exitCode = 1;
  }
  const live = await readFeishuLiveStatus();
  if (live) {
    console.log(`长连接：${live.connected ? chalk.green('已连接') : chalk.yellow(live.error || live.state || '未连接')}`);
  } else {
    console.log(chalk.gray('长连接：没找到运行中的 g ui'));
  }
}

async function runFeishuCli(args) {
  const sub = args[0] || 'status';
  const { flags } = parseFlags(args.slice(1));
  switch (sub) {
    case 'status':
    case 'ls':
      await cmdFeishuStatus();
      return;
    case 'set':
      await cmdFeishuSet(flags);
      return;
    case 'on':
      await cmdFeishuToggle(true);
      return;
    case 'off':
      await cmdFeishuToggle(false);
      return;
    case 'test':
      await cmdFeishuTest();
      return;
    case 'help':
    case '-h':
    case '--help':
      console.log(FEISHU_USAGE);
      return;
    default:
      console.error(chalk.red(`未知子命令: feishu ${sub}`));
      console.log(FEISHU_USAGE);
      process.exitCode = 1;
  }
}

/**
 * `g peer` 入口。
 * @param {string[]} argv 已经去掉 `peer` 之后的参数
 */
export async function runPeerCli(argv = []) {
  const sub = argv[0] || 'status';
  const { flags, rest } = parseFlags(argv.slice(1));

  switch (sub) {
    case 'status':
    case 'ls':
      await cmdStatus();
      return;
    case 'on':
      await cmdOn(flags);
      return;
    case 'off':
      await cmdOff();
      return;
    case 'add':
      await cmdAdd(rest, flags);
      return;
    case 'rm':
    case 'remove':
      await cmdRm(rest);
      return;
    case 'ask':
      await cmdAsk(rest);
      return;
    case 'feishu':
      await runFeishuCli(argv.slice(1));
      return;
    case 'help':
    case '-h':
    case '--help':
      console.log(USAGE);
      return;
    default:
      console.error(chalk.red(`未知子命令: ${sub}`));
      console.log(USAGE);
      process.exitCode = 1;
  }
}
