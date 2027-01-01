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
// src/config.js 的契约测试(node:test 内置)。
// 重点覆盖:
//   1. normalizeProjectPath: 跨平台大小写 + 路径解析
//   2. saveConfig 错误契约(MAINT-4 修复):入参非法抛 ConfigWriteError
//
// 隔离策略(2026-08-30 修订):
//   在 import src/config.js **之前**把 USERPROFILE/HOME 指到 mkdtemp 沙箱,
//   所有读写落在临时目录,不触碰真实 ~/.zen-gitsync/config.json。
//
//   修订原因:本文件原先只做纯函数测试,但"saveConfig: 合法非空对象不抛
//   ConfigWriteError"这个用例会真的调 saveConfig({ defaultCommitMessage:
//   'test' }) —— 注释说"不验证是否真的写入磁盘",实际却写进了用户 home。
//   它是 2026-08-30 配置被冲掉事故的第二个污染源(config.atomic-write.test.mjs
//   是第一个)。node --test 按文件并发跑,任何一处漏沙箱都会踩到真实配置。

import { test, after } from 'node:test'
import assert from 'node:assert/strict'
import { promises as fs } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { pathToFileURL, fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const projectRoot = path.resolve(__dirname, '..')

// ---- 环境隔离:必须在 import src/config.js 之前完成 ----
const fakeHome = await fs.mkdtemp(path.join(os.tmpdir(), 'zgs-config-contract-test-'))
const savedEnv = {
  USERPROFILE: process.env.USERPROFILE,
  HOME: process.env.HOME,
  HOMEDRIVE: process.env.HOMEDRIVE,
  HOMEPATH: process.env.HOMEPATH
}
process.env.USERPROFILE = fakeHome
process.env.HOME = fakeHome
// Windows 下 os.homedir() 的兜底是 HOMEDRIVE+HOMEPATH,清掉以防 USERPROFILE 被忽略
delete process.env.HOMEDRIVE
delete process.env.HOMEPATH

after(async () => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k]
    else process.env[k] = v
  }
  try { await fs.rm(fakeHome, { recursive: true, force: true }) } catch {}
})

const configMod = await import(pathToFileURL(path.join(projectRoot, 'src/config.js')).href)
// 注意:saveConfig / loadConfig 等业务函数挂在 default export 上;
// ConfigWriteError / normalizeProjectPath 是命名导出(用于测试与复用)
const { normalizeProjectPath, ConfigWriteError, normalizeAiMaxToolIterations, normalizeNotifySwitch, normalizeAgentPresetPrompts, normalizeFileSearch, builtinModels } = configMod
const { saveConfig, loadConfig } = configMod.default

// 直接读沙箱磁盘上的 config.json：比走 loadConfig 更能暴露"写入位置不对"
const configFilePath = path.join(fakeHome, '.zen-gitsync', 'config.json')
const readRawConfig = async () => JSON.parse(await fs.readFile(configFilePath, 'utf-8'))
// 直接铺一份原始配置（用来造"老版本留下的键"这类迁移场景；saveConfig 是合并语义，
// 造不出"某个键压根没写过"的状态）
const writeRawConfig = (raw) => configMod.default.writeRawConfigFile(raw)

// ========== normalizeProjectPath ==========

test('normalizeProjectPath: 绝对路径原样返回(非 Windows)', () => {
  // 在 Windows 下运行,会走 toLowerCase 分支,所以本测试只在 POSIX 验证语义
  if (process.platform === 'win32') {
    // Windows 下绝对路径会被小写化,跳过原样断言
    return
  }
  assert.equal(normalizeProjectPath('/usr/local/bin'), path.resolve('/usr/local/bin'))
})

test('normalizeProjectPath: 相对路径解析为绝对路径', () => {
  const out = normalizeProjectPath('./repo')
  assert.ok(path.isAbsolute(out), '相对路径应解析为绝对')
  assert.ok(out.endsWith(`${path.sep}repo`))
})

test('normalizeProjectPath: Windows 路径小写化', () => {
  if (process.platform !== 'win32') return
  // Windows 盘符大小写不敏感,统一小写
  assert.equal(normalizeProjectPath('C:\\Project'), 'c:\\project')
  assert.equal(normalizeProjectPath('c:\\project'), 'c:\\project')
})

test('normalizeProjectPath: POSIX 路径保持大小写', () => {
  if (process.platform === 'win32') return
  // macOS/Linux 默认大小写敏感,不作处理
  const out = normalizeProjectPath('/Users/Me/MyProject')
  assert.equal(out, '/Users/Me/MyProject')
})

// ========== normalizeAiMaxToolIterations(单轮工具调用上限) ==========

test('normalizeAiMaxToolIterations: 合法整数原样返回', () => {
  assert.equal(normalizeAiMaxToolIterations(200), 200)
  assert.equal(normalizeAiMaxToolIterations(1), 1)
  assert.equal(normalizeAiMaxToolIterations(2000), 2000)
})

test('normalizeAiMaxToolIterations: 数字字符串与小数被接受', () => {
  // 配置文件手改 / 表单回传都可能是字符串
  assert.equal(normalizeAiMaxToolIterations('120'), 120)
  assert.equal(normalizeAiMaxToolIterations(88.9), 88)
})

test('normalizeAiMaxToolIterations: 越界值夹取到区间而不是回退默认', () => {
  // 用户改成 50000 的意图是"想更大",夹到上限比悄悄退回默认小值更贴近意图
  assert.equal(normalizeAiMaxToolIterations(50000), 10000)
  assert.equal(normalizeAiMaxToolIterations(2000), 2000)
  assert.equal(normalizeAiMaxToolIterations(0), 1)
  assert.equal(normalizeAiMaxToolIterations(-10), 1)
})

test('normalizeAiMaxToolIterations: 无法解析的值返回 null(调用方取默认)', () => {
  assert.equal(normalizeAiMaxToolIterations(undefined), null)
  assert.equal(normalizeAiMaxToolIterations(null), null)
  assert.equal(normalizeAiMaxToolIterations(''), null)
  assert.equal(normalizeAiMaxToolIterations('abc'), null)
  assert.equal(normalizeAiMaxToolIterations(NaN), null)
  assert.equal(normalizeAiMaxToolIterations(Infinity), null)
})

test('normalizeAiMaxToolIterations: 默认上限不再是 40(用户反馈太小)', async () => {
  const cfg = await configMod.default.loadConfig()
  assert.ok(
    cfg.aiMaxToolIterations >= 100,
    `默认单轮工具调用上限应 >= 100,实际 ${cfg.aiMaxToolIterations}`
  )
  assert.equal(normalizeAiMaxToolIterations(cfg.aiMaxToolIterations), cfg.aiMaxToolIterations)
})

// ========== normalizeNotifySwitch(任务/对话结束提示的三个通道开关) ==========
// 2026-10-05：原来是「总开关 notifyOnTaskDone + 子开关 notifySoundOnTaskDone」，
// 现在拆成三个**平级**的通道键（页面提示 / 浏览器通知 / 提示音），共用同一个规范化函数。
// 规范化只认布尔值这条契约没变（'false' 强转成 true 会让用户在设置里明明关着却照样被弹）。

test('normalizeNotifySwitch: 只接受布尔值', () => {
  assert.equal(normalizeNotifySwitch(true), true)
  assert.equal(normalizeNotifySwitch(false), false)
})

test('normalizeNotifySwitch: 非布尔值一律 null(调用方取默认/保留磁盘值)', () => {
  for (const bad of [undefined, null, 0, 1, '', 'true', 'false', {}, [], NaN]) {
    assert.equal(normalizeNotifySwitch(bad), null, `${JSON.stringify(bad)} 应返回 null`)
  }
})

// ========== normalizeAgentPresetPrompts(智能体视图欢迎页的预设提示词) ==========
// 2026-10-09 新增。语义边界（三种状态）：
//   null(没配过，回落内置 5 条) / [](显式恢复内置) / 合法数组(自定义全量)。
// 外加两条防御：坏数据整体拒绝（不生成点了没反应的半截卡片）、超量超长夹取。

test('normalizeAgentPresetPrompts: 未配置返回 null(调用方回落内置默认)', () => {
  assert.equal(normalizeAgentPresetPrompts(undefined), null)
  assert.equal(normalizeAgentPresetPrompts(null), null)
})

test('normalizeAgentPresetPrompts: 空数组是合法值(显式恢复内置默认)', () => {
  assert.deepEqual(normalizeAgentPresetPrompts([]), [])
})

test('normalizeAgentPresetPrompts: 合法条目 trim 后保留, 只留 id/label/prompt 三个字段', () => {
  const out = normalizeAgentPresetPrompts([
    { id: 'a', label: '  查看项目结构  ', prompt: '  请列出目录结构  ', extra: 'ignored' }
  ])
  assert.deepEqual(out, [{ id: 'a', label: '查看项目结构', prompt: '请列出目录结构' }])
})

test('normalizeAgentPresetPrompts: label 或 prompt 为空/缺失 → 整体 null(不生成半截卡片)', () => {
  assert.equal(normalizeAgentPresetPrompts([{ id: 'a', label: '', prompt: 'x' }]), null)
  assert.equal(normalizeAgentPresetPrompts([{ id: 'a', label: 'x', prompt: '   ' }]), null)
  assert.equal(normalizeAgentPresetPrompts([{ id: 'a', label: 'x' }]), null)
  // 好坏混杂也整体拒绝 —— 不做"部分清洗"，避免悄悄存下一份少了几条的版本
  assert.equal(normalizeAgentPresetPrompts([
    { id: 'a', label: 'ok', prompt: 'ok' },
    { id: 'b', label: 'ok', prompt: '' }
  ]), null)
})

test('normalizeAgentPresetPrompts: 非数组 / 条目不是对象 → null', () => {
  for (const bad of ['x', 42, {}, [1], [{ label: 'a', prompt: 'b' }, 'oops']]) {
    assert.equal(normalizeAgentPresetPrompts(bad), null, `${JSON.stringify(bad)} 应返回 null`)
  }
})

test('normalizeAgentPresetPrompts: id 缺失或重复时补唯一 id', () => {
  const out = normalizeAgentPresetPrompts([
    { label: 'a', prompt: 'pa' },
    { id: 'dup', label: 'b', prompt: 'pb' },
    { id: 'dup', label: 'c', prompt: 'pc' }
  ])
  assert.equal(out.length, 3)
  const ids = out.map(x => x.id)
  assert.equal(new Set(ids).size, 3, `id 必须唯一: ${ids.join(', ')}`)
})

test('normalizeAgentPresetPrompts: 超长截断(标题 60 / 内容 4000)', () => {
  const out = normalizeAgentPresetPrompts([
    { label: 'L'.repeat(100), prompt: 'P'.repeat(5000) }
  ])
  assert.equal(out[0].label.length, 60)
  assert.equal(out[0].prompt.length, 4000)
})

test('normalizeAgentPresetPrompts: 超条数截断到 12', () => {
  const many = Array.from({ length: 20 }, (_, i) => ({ id: `i${i}`, label: `l${i}`, prompt: `p${i}` }))
  assert.equal(normalizeAgentPresetPrompts(many).length, 12)
})

const NOTIFY_KEYS = ['notifyPageOnTaskDone', 'notifyBrowserOnTaskDone', 'notifySoundOnTaskDone']

test('三个通道的默认值：页面提示开、提示音开、浏览器通知开', async () => {
  const cfg = await configMod.default.loadConfig()
  // 2026-12-09 起浏览器通知默认开。此前默认关是因为"默认开 + 自动申请 = 每次开 GUI
  // 都弹授权框"；现在权限改由首次用户手势申请一次（App.vue 的 armNotifyPermissionPrompt），
  // 两条约束（别一进来就弹 / 默认开别等于永远没权限）同时成立。
  // 磁盘上显式关过的不迁移 —— 那是用户自己关的，见 resolveNotifySwitches。
  assert.equal(cfg.notifyPageOnTaskDone, true, '新装/未设置时页面提示应为开')
  assert.equal(cfg.notifySoundOnTaskDone, true, '新装/未设置时提示音应为开')
  assert.equal(cfg.notifyBrowserOnTaskDone, true, '新装/未设置时浏览器通知应为开')
})

test('三个通道各自存成顶层全局键，且能独立开关', async () => {
  for (const key of NOTIFY_KEYS) {
    await saveConfig({ defaultCommitMessage: 'test', [key]: true })
    assert.equal((await readRawConfig())[key], true, `${key}=true 应写在 config.json 顶层`)
    await saveConfig({ defaultCommitMessage: 'test', [key]: false })
    assert.equal((await readRawConfig())[key], false, `${key} 关得掉才算真的可用`)
    assert.equal((await configMod.default.loadConfig())[key], false, `${key} 应能读回顶层值`)
  }
})

test('三个通道互不干扰：改一个不动另外两个', async () => {
  await saveConfig({
    defaultCommitMessage: 'test',
    notifyPageOnTaskDone: true,
    notifyBrowserOnTaskDone: true,
    notifySoundOnTaskDone: true
  })
  await saveConfig({ defaultCommitMessage: 'test', notifySoundOnTaskDone: false })
  const raw = await readRawConfig()
  assert.equal(raw.notifySoundOnTaskDone, false, '提示音应被关掉')
  assert.equal(raw.notifyPageOnTaskDone, true, '页面提示不该被顺手改动')
  assert.equal(raw.notifyBrowserOnTaskDone, true, '浏览器通知不该被顺手改动')
})

test('三个通道：非法值不落盘，保留磁盘旧值', async () => {
  for (const key of NOTIFY_KEYS) {
    await saveConfig({ defaultCommitMessage: 'test', [key]: true })
    await saveConfig({ defaultCommitMessage: 'test', [key]: 'false' })
    assert.equal((await readRawConfig())[key], true, `${key} 的非法值应被忽略，而不是覆盖成 true`)
  }
})

test('旧键 notifyOnTaskDone 只作迁移输入：显式 false → 三个通道全关', async () => {
  // 老用户磁盘上是"总开关关着"（那时关掉它 = 什么都不要）。升级后不能让三个默认值
  // （页面提示 + 提示音开）把提示又弹回来 —— 迁移必须尊重"我以前就是关掉的"。
  await writeRawConfig({
    defaultCommitMessage: 'test',
    projects: {},
    notifyOnTaskDone: false
  })
  const cfg = await configMod.default.loadConfig()
  for (const key of NOTIFY_KEYS) {
    assert.equal(cfg[key], false, `旧总开关为 false 时 ${key} 应迁移成 false`)
  }
})

test('旧键 notifyOnTaskDone: true → 三个通道走各自的新默认值', async () => {
  await writeRawConfig({
    defaultCommitMessage: 'test',
    projects: {},
    notifyOnTaskDone: true
  })
  const cfg = await configMod.default.loadConfig()
  assert.equal(cfg.notifyPageOnTaskDone, true)
  assert.equal(cfg.notifySoundOnTaskDone, true)
  assert.equal(cfg.notifyBrowserOnTaskDone, true, '浏览器通知走新默认值（开）')
})

test('新键一旦写过，就盖过旧总开关的迁移结果', async () => {
  await writeRawConfig({
    defaultCommitMessage: 'test',
    projects: {},
    notifyOnTaskDone: false,
    notifyPageOnTaskDone: true
  })
  const cfg = await configMod.default.loadConfig()
  assert.equal(cfg.notifyPageOnTaskDone, true, '显式写过的新键优先于迁移')
  assert.equal(cfg.notifySoundOnTaskDone, false, '没写过的新键仍按迁移走')
})

test('旧键 notifyOnTaskDone 不再被写入，也不会漏进项目配置', async () => {
  // 全局设置漏进项目级是这一族键最容易踩的坑：saveConfig 的 ...projectConfig 展开
  // 会把没解构出来的键写进 raw.projects[key]。旧键已不再是活配置，但必须继续被剔除。
  // 先铺一份干净的 raw（上一条用例可能留下过旧键 —— saveConfig 只写不删，不会清掉它）。
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  await saveConfig({ defaultCommitMessage: 'test', notifyOnTaskDone: true, notifyPageOnTaskDone: true })
  const raw = await readRawConfig()
  assert.equal(raw.notifyOnTaskDone, undefined, '旧键不该再被写进顶层')
  assert.equal(raw.notifyPageOnTaskDone, true, '新键应正常落盘')
  const polluted = Object.entries(raw.projects || {})
    .filter(([, p]) => p && typeof p === 'object' && 'notifyOnTaskDone' in p)
    .map(([k]) => k)
  assert.deepEqual(polluted, [], `旧键不该出现在项目配置里: ${polluted.join(', ')}`)
})

// ========== agentPresetPrompts(预设提示词)顶层全局键 ==========

test('预设提示词的默认值是空数组(用内置 5 条，文案在前端随语言走)', async () => {
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  const cfg = await configMod.default.loadConfig()
  assert.deepEqual(cfg.agentPresetPrompts, [], '未配置时应是空数组，由前端回落内置默认')
})

test('预设提示词存成顶层全局键，且不漏进项目配置', async () => {
  // 与 notifyOnTaskDone 一族同一个坑：saveConfig 的 ...projectConfig 展开会把
  // 没解构出来的键写进 raw.projects[key]。这里钉住它必须走顶层。
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  const presets = [{ id: 'u1', label: '我的', prompt: '跑测试' }]
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPrompts: presets })
  const raw = await readRawConfig()
  assert.deepEqual(raw.agentPresetPrompts, presets, '应写在 config.json 顶层')
  const polluted = Object.entries(raw.projects || {})
    .filter(([, p]) => p && typeof p === 'object' && 'agentPresetPrompts' in p)
    .map(([k]) => k)
  assert.deepEqual(polluted, [], `不该出现在项目配置里: ${polluted.join(', ')}`)
})

test('预设提示词：空数组合法写盘(恢复内置默认)；非法值不落盘保留磁盘旧值', async () => {
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPrompts: [{ id: 'a', label: 'x', prompt: 'y' }] })
  // 空数组 = 显式恢复内置默认 —— 必须真的写盘，不能因为"空"被当成未提供跳过
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPrompts: [] })
  assert.deepEqual((await readRawConfig()).agentPresetPrompts, [], '空数组要真的写盘')
  assert.deepEqual((await configMod.default.loadConfig()).agentPresetPrompts, [], '读回来也是空数组(合法态)')

  // 非法值（非数组 / 半截条目）不落盘：磁盘上仍是上一次的合法值
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPrompts: 'oops' })
  assert.deepEqual((await readRawConfig()).agentPresetPrompts, [], '非数组不该覆盖磁盘上的合法值')
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPrompts: [{ label: '缺 prompt' }] })
  assert.deepEqual((await readRawConfig()).agentPresetPrompts, [], '半截条目同样不落盘')
})

// ========== agentPresetPromptsByView(按板块的预设提示词)顶层全局键 ==========

test('按板块的预设：默认是空对象(全走内置) ', async () => {
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  const cfg = await configMod.default.loadConfig()
  assert.deepEqual(cfg.agentPresetPromptsByView, {}, '未配置时应是空对象，由前端回落内置')
})

test('按板块的预设：存成顶层全局键，且不漏进项目配置', async () => {
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  const byView = { monitor: [{ id: 'm1', label: '看内存', prompt: '看看谁在吃内存' }] }
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPromptsByView: byView })
  const raw = await readRawConfig()
  assert.deepEqual(raw.agentPresetPromptsByView, byView, '应写在 config.json 顶层')
  const polluted = Object.entries(raw.projects || {})
    .filter(([, p]) => p && typeof p === 'object' && 'agentPresetPromptsByView' in p)
    .map(([k]) => k)
  assert.deepEqual(polluted, [], `不该出现在项目配置里: ${polluted.join(', ')}`)
})

test('按板块的预设：空对象合法写盘；空板块的键不落盘；白名单外的板块丢弃', async () => {
  await saveConfig({
    defaultCommitMessage: 'test',
    agentPresetPromptsByView: { monitor: [], git: [{ id: 'g1', label: 'a', prompt: 'b' }], 'no-such-board': [{ id: 'x', label: 'c', prompt: 'd' }] },
  })
  // monitor 是空数组 = 该板块没自定义（继承通用那套），不该留一个空数组的键
  assert.deepEqual((await readRawConfig()).agentPresetPromptsByView,
    { git: [{ id: 'g1', label: 'a', prompt: 'b' }] })

  // 空对象是"所有板块都不单独配置"的合法表达，必须真的写盘
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPromptsByView: {} })
  assert.deepEqual((await readRawConfig()).agentPresetPromptsByView, {})
})

test('按板块的预设：非法值不落盘保留磁盘旧值', async () => {
  const good = { monitor: [{ id: 'm1', label: '看内存', prompt: '看看谁在吃内存' }] }
  await saveConfig({ defaultCommitMessage: 'test', agentPresetPromptsByView: good })
  for (const bad of ['oops', [1, 2], { monitor: [{ label: '缺 prompt' }] }, { monitor: 'not-array' }]) {
    await saveConfig({ defaultCommitMessage: 'test', agentPresetPromptsByView: bad })
    assert.deepEqual((await readRawConfig()).agentPresetPromptsByView, good,
      `非法值不该覆盖磁盘上的合法值: ${JSON.stringify(bad)}`)
  }
})

// ========== agentDefaultPrompt(g ai 智能体的默认提示词)顶层全局键 ==========

test('g ai 默认提示词的默认值是空串(不注入)', async () => {
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  const cfg = await configMod.default.loadConfig()
  assert.equal(cfg.agentDefaultPrompt, '', '未配置时是空串，注入侧据此完全跳过')
})

test('g ai 默认提示词存成顶层全局键，且不漏进项目配置', async () => {
  // 与 agentPresetPrompts 同一个坑：saveConfig 的 ...projectConfig 展开会把没解构出来的
  // 键写进 raw.projects[key]。这里钉住它必须走顶层。
  await writeRawConfig({ defaultCommitMessage: 'test', projects: {} })
  await saveConfig({ defaultCommitMessage: 'test', agentDefaultPrompt: '回答用中文' })
  const raw = await readRawConfig()
  assert.equal(raw.agentDefaultPrompt, '回答用中文', '应写在 config.json 顶层')
  const polluted = Object.entries(raw.projects || {})
    .filter(([, p]) => p && typeof p === 'object' && 'agentDefaultPrompt' in p)
    .map(([k]) => k)
  assert.deepEqual(polluted, [], `不该出现在项目配置里: ${polluted.join(', ')}`)
})

test('g ai 默认提示词：空串合法写盘(清除)；非字符串不落盘保留磁盘旧值', async () => {
  await saveConfig({ defaultCommitMessage: 'test', agentDefaultPrompt: '先跑测试' })
  // 空串 = 清除 —— 必须真的写盘，不能因为"空"被当成未提供跳过
  await saveConfig({ defaultCommitMessage: 'test', agentDefaultPrompt: '' })
  assert.equal((await readRawConfig()).agentDefaultPrompt, '', '空串要真的写盘')
  assert.equal((await configMod.default.loadConfig()).agentDefaultPrompt, '', '读回来也是空串(合法态)')

  // 非法值不落盘：磁盘上仍是上一次的合法值
  await saveConfig({ defaultCommitMessage: 'test', agentDefaultPrompt: '写回来' })
  for (const bad of [42, [], { text: 'x' }, true]) {
    await saveConfig({ defaultCommitMessage: 'test', agentDefaultPrompt: bad })
    assert.equal((await readRawConfig()).agentDefaultPrompt, '写回来', `非字符串不该覆盖磁盘上的合法值: ${JSON.stringify(bad)}`)
  }
})

test('g ai 默认提示词超长截断到 20000(手改配置写爆时兜底)', async () => {
  await saveConfig({ defaultCommitMessage: 'test', agentDefaultPrompt: 'x'.repeat(25000) })
  assert.equal((await readRawConfig()).agentDefaultPrompt.length, 20000)
})

test('默认主 Agent（agentEngine）: 落盘到顶层、非法值不覆盖、缺省回落 gai', async () => {
  // 默认值
  await writeRawConfig({ projects: {} })
  assert.equal((await loadConfig()).agentEngine, 'gai', '没配过 → 内置 g ai')

  // 合法值写顶层（不进项目配置）
  await saveConfig({ defaultCommitMessage: 'test', agentEngine: 'claude' })
  assert.equal((await readRawConfig()).agentEngine, 'claude')
  assert.equal((await loadConfig()).agentEngine, 'claude')

  // 大小写 / 空白归一
  await saveConfig({ defaultCommitMessage: 'test', agentEngine: '  Codex ' })
  assert.equal((await readRawConfig()).agentEngine, 'codex')

  // 非法值（含 peer 动态引擎）不覆盖磁盘上的合法值
  for (const bad of ['peer:other-machine', 'nope', 42, {}, true]) {
    await saveConfig({ defaultCommitMessage: 'test', agentEngine: bad })
    assert.equal((await readRawConfig()).agentEngine, 'codex', `非法值不该落盘: ${JSON.stringify(bad)}`)
  }

  // 手改配置写成非法值 → 读取时回落 gai
  await writeRawConfig({ projects: {}, agentEngine: 'garbage' })
  assert.equal((await loadConfig()).agentEngine, 'gai')
})

// src/ui/server 是 `import config from '../../config.js'`，拿的是**默认导出的对象字面量**；
test('默认导出对象必须包含路由要用的规范化函数（漏加 = undefined 调用 → 路由 500）', () => {
  // 只在命名导出里加函数是不够的。2026-09-29 加提示音开关时正是漏了这一步：
  // 路由里 configManager.normalizeNotifySoundOnTaskDone(...) 变成 undefined 调用，
  // 被 try/catch 兜成 500，前端只看到"保存失败"，查了半天。
  // 这个断言专门钉住这一类漏加（新增规范化函数时把它加进下面的名单即可）。
  for (const name of [
    'normalizeAiMaxToolIterations',
    'normalizeTaskExecutor',
    'normalizeAgentEngineSetting',
    'normalizeNotifySwitch',
    'normalizeAgentPresetPrompts',
    'normalizeAgentPresetPromptsByView',
    'normalizeAgentDefaultPrompt',
    'normalizeDispatchExecutorModels'
  ]) {
    assert.equal(typeof configMod.default[name], 'function', `默认导出缺少 ${name}`)
  }
})

// ========== saveConfig 错误契约(MAINT-4 修复回归) ==========

test('saveConfig: null / undefined / 字符串 / 数组入参抛 ConfigWriteError', async () => {
  for (const badInput of [null, undefined, 'not an object', 42, true, []]) {
    let thrown = null
    try {
      await saveConfig(badInput)
    } catch (e) {
      thrown = e
    }
    assert.ok(thrown, `saveConfig(${JSON.stringify(badInput)}) 应抛错`)
    assert.ok(
      thrown instanceof ConfigWriteError || thrown?.name === 'ConfigWriteError',
      `saveConfig(${JSON.stringify(badInput)}) 抛出的应是 ConfigWriteError,实际: ${thrown?.name}`
    )
  }
})

test('saveConfig: 空对象入参抛 ConfigWriteError(防止覆盖)', async () => {
  let thrown = null
  try {
    await saveConfig({})
  } catch (e) {
    thrown = e
  }
  assert.ok(thrown, 'saveConfig({}) 应抛错,防止把磁盘已有项目级配置覆盖成空')
  assert.ok(
    thrown instanceof ConfigWriteError || thrown?.name === 'ConfigWriteError',
    '抛出的应是 ConfigWriteError'
  )
  assert.match(thrown.message, /为空/, '错误信息应说明是"为空"问题')
})

test('saveConfig: 合法非空对象不抛 ConfigWriteError(可能抛别的 IO 错)', async () => {
  // 【重要】这个用例会真的走完 IO 落到磁盘 —— 但写的是文件顶部的 mkdtemp
  // 沙箱,不是用户 home。沙箱靠 USERPROFILE/HOME 注入生效,一旦被绕过,
  // config.atomic-write.test.mjs 的真实配置哨兵会失败告警。
  // 只验证入参校验已通过,走到 IO 阶段。
  // 在沙箱不可写或无 git repo 时可能抛别的错 — 捕获即可,断言"不是 ConfigWriteError(参数错)"
  let thrown = null
  try {
    await saveConfig({ defaultCommitMessage: 'test' })
  } catch (e) {
    thrown = e
  }
  if (thrown) {
    assert.ok(
      !(thrown instanceof ConfigWriteError) && thrown?.name !== 'ConfigWriteError',
      '参数校验应已通过,不应抛 ConfigWriteError,实际错: ' + thrown.message
    )
  }
  // 不抛也算通过(成功路径)
})

// ========== ConfigWriteError 形状 ==========

test('ConfigWriteError: 错误对象正确关联 cause', () => {
  const cause = new Error('underlying')
  const err = new ConfigWriteError('wrapper', cause)
  assert.equal(err.name, 'ConfigWriteError')
  assert.equal(err.message, 'wrapper')
  assert.equal(err.cause, cause)
  assert.ok(err instanceof Error)
  assert.ok(err instanceof ConfigWriteError)
})

// ========== 内置默认模型(2026-11-01) ==========
//
// 需求原话:「如果没有配置任何模型的话，默认给一个这个模型的配置」。
// 一整套行为只有三句话,但每条都要钉住 —— 尤其是"删光之后不许再长回来",
// 否则用户会觉得自己被软件耍了(删一次、重启出现一次)。

test('builtinModels: 一条开箱可用的免费模型,字段齐全', () => {
  const [m] = builtinModels()
  assert.equal(m.name, 'agnes-3.0-flash')
  assert.equal(m.model, 'agnes-3.0-flash')
  assert.equal(m.baseURL, 'https://apihub.agnes-ai.com/v1')
  assert.match(m.apiKey, /^sk-/)
  assert.equal(m.isDefault, true, '必须是默认模型,否则新装的人还是没得用')
  assert.ok(m.id, 'id 必填 —— 前端的编辑/删除/设为默认都按 id 认')
})

test('builtinModels: 每次调用返回新对象', () => {
  // defaultConfig 会在每次 loadConfig 里展开。如果几处共享同一个字面量,
  // 任何一处顺手改字段都会污染下一个读到它的人(设置面板直接改 aiModels 就是这种)。
  const a = builtinModels()
  a[0].name = '被改掉'
  assert.equal(builtinModels()[0].name, 'agnes-3.0-flash')
})

test('loadConfig: 旧版扁平结构里没有 models 键 → 用内置默认', async () => {
  await writeRawConfig({ theme: 'light' })
  const cfg = await loadConfig()
  assert.equal(cfg.models.length, 1)
  assert.equal(cfg.models[0].name, 'agnes-3.0-flash')
})

test('loadConfig: 新版结构里 models 是空数组 → 仍然给内置默认', async () => {
  await writeRawConfig({ projects: {}, models: [] })
  const cfg = await loadConfig()
  assert.equal(cfg.models.length, 1)
  assert.equal(cfg.models[0].isDefault, true)
})

test('loadConfig: 用户主动删光过(modelsSeeded) → 尊重空列表,不许塞回来', async () => {
  await writeRawConfig({ projects: {}, models: [], modelsSeeded: true })
  const cfg = await loadConfig()
  assert.deepEqual(cfg.models, [])
})

test('loadConfig: 用户自己的模型原样保留,不被内置默认顶掉', async () => {
  const mine = [{ id: 'm1', name: '我的模型', baseURL: 'https://x/v1', model: 'x', apiKey: 'k', isDefault: true }]
  await writeRawConfig({ projects: {}, models: mine })
  const cfg = await loadConfig()
  assert.deepEqual(cfg.models, mine)
})

// 副本契约(2026-11-02)：这两个用例钉的是"读配置不带副作用"。
//
// 背景:resolveModels 以前直接返回 defaultConfig.models / raw.models 的引用,
// 而 agent.js 的 /addmodel 就是 `const models = cfg.models; models.push(newModel)`。
// 空配置下这一 push 会把内置 agnes 一起带进下一次读取,再被 saveConfig 顺手写盘 ——
// 用户配置里凭空长出一条"没人配过"的模型,默认模型也跟着变了,事后只能翻备份对账。
test('loadConfig: 内置默认返回副本,push 与改字段都不影响下一次读取', async () => {
  await writeRawConfig({ projects: {} })

  const first = await loadConfig()
  assert.equal(first.models.length, 1)
  first.models.push({ id: 'ghost', name: '凭空多出来的', baseURL: 'https://x/v1', model: 'x', apiKey: 'k', isDefault: false })
  first.models[0].name = '被就地改掉'
  first.models[0].isDefault = false

  const second = await loadConfig()
  assert.equal(second.models.length, 1, '下一次读取不能看到上一位调用方 push 的条目')
  assert.equal(second.models[0].name, 'agnes-3.0-flash', '内置默认的名字不能被就地改掉')
  assert.equal(second.models[0].isDefault, true, '默认标记不能被就地清掉')
})

test('loadConfig: 用户模型同样返回副本,原地改不会污染读缓存', async () => {
  await writeRawConfig({
    projects: {},
    models: [
      { id: 'm1', name: 'mine', baseURL: 'https://x/v1', model: 'x', apiKey: 'k', isDefault: true },
      { id: 'm2', name: 'other', baseURL: 'https://y/v1', model: 'y', apiKey: 'k2', isDefault: false }
    ]
  })

  const first = await loadConfig()
  first.models[0].isDefault = false
  first.models[1].isDefault = true
  first.models.push({ id: 'm3', name: 'extra', baseURL: 'https://z/v1', model: 'z', apiKey: 'k3', isDefault: false })

  const second = await loadConfig()
  assert.equal(second.models.length, 2, 'push 不该写回读缓存')
  assert.equal(second.models[0].isDefault, true, '默认标记仍是磁盘上那条')
  assert.equal(second.models[1].isDefault, false)
})

test('saveConfig: 清空模型会落 modelsSeeded 标记,重启后不会长回来', async () => {
  await writeRawConfig({
    projects: {},
    models: [{ id: 'm1', name: 'x', baseURL: 'https://x/v1', model: 'x', apiKey: 'k', isDefault: true }]
  })
  await saveConfig({ models: [] })

  const raw = await readRawConfig()
  assert.deepEqual(raw.models, [], '空列表要真的写进磁盘')
  assert.equal(raw.modelsSeeded, true, '同时要记下"这是用户主动清空的"')

  const cfg = await loadConfig()
  assert.deepEqual(cfg.models, [], '再读出来必须还是空 —— 否则就是"删不掉"')
})

test('saveConfig: modelsSeeded 不会漏进项目配置(全局键的经典坑)', async () => {
  // 这一族的坑踩过:全局键没从 ...projectConfig 里摘出去,就跟着写进每个项目的
  // 配置块里,之后再从项目配置读回来,行为变得难以解释。
  await saveConfig({ models: [], defaultCommitMessage: 'x' })
  const raw = await readRawConfig()
  for (const [key, proj] of Object.entries(raw.projects || {})) {
    assert.equal(proj?.modelsSeeded, undefined, `项目配置 ${key} 里不该出现 modelsSeeded`)
  }
})

// ========== 启动端口策略（2026-12-24） ==========

test('loadConfig: 启动端口默认 sequential 4000-6000，非法值回落默认', async () => {
  await writeRawConfig({ projects: {} })
  let cfg = await loadConfig()
  assert.equal(cfg.startupPortMode, 'sequential')
  assert.equal(cfg.startupPortMin, 4000)
  assert.equal(cfg.startupPortMax, 6000)

  await writeRawConfig({ projects: {}, startupPortMode: 'weird', startupPortMin: 70000, startupPortMax: 5000 })
  cfg = await loadConfig()
  assert.equal(cfg.startupPortMode, 'sequential')
  assert.equal(cfg.startupPortMin, 4000)
  assert.equal(cfg.startupPortMax, 6000)

  await writeRawConfig({ projects: {}, startupPortMode: 'random', startupPortMin: 5000, startupPortMax: 5005 })
  cfg = await loadConfig()
  assert.equal(cfg.startupPortMode, 'random')
  assert.equal(cfg.startupPortMin, 5000)
  assert.equal(cfg.startupPortMax, 5005)
})

test('resolveStartupPortConfig: 输出 resolveStartPort 的 min/max 口径', () => {
  const resolved = configMod.resolveStartupPortConfig({
    startupPortMode: 'random', startupPortMin: 4150, startupPortMax: 4152,
  })
  assert.deepEqual(resolved, { mode: 'random', min: 4150, max: 4152 })
  assert.deepEqual(
    configMod.resolveStartupPortConfig({ startupPortMode: 'bad', startupPortMin: 70000, startupPortMax: 5000 }),
    { mode: 'sequential', min: 4000, max: 6000 }
  )
})

test('saveConfig: 启动端口策略写顶层且规范化，非法值不落盘', async () => {
  await writeRawConfig({ projects: {} })
  await saveConfig({ startupPortMode: 'random', startupPortMin: 5100, startupPortMax: 5110, defaultCommitMessage: 'x' })
  let raw = await readRawConfig()
  assert.equal(raw.startupPortMode, 'random')
  assert.equal(raw.startupPortMin, 5100)
  assert.equal(raw.startupPortMax, 5110)

  await saveConfig({ startupPortMode: 'bad', startupPortMin: 5000, startupPortMax: 4000 })
  raw = await readRawConfig()
  assert.equal(raw.startupPortMode, 'random', '非法 mode 不应覆盖磁盘旧值')
  assert.equal(raw.startupPortMin, 5100, '非法范围不应覆盖磁盘旧值')
  assert.equal(raw.startupPortMax, 5110)
})

// ========== 模型中心同步配置（modelHub） ==========

test('loadConfig / saveConfig: modelHub 默认值、规范化、保留未知字段与非法值兜底', async () => {
  await writeRawConfig({ projects: {} })
  let cfg = await loadConfig()
  assert.deepEqual(cfg.modelHub, {
    enabled: false,
    url: 'https://ai.flowdash.cn',
    localUrl: '',
    apiKey: '',
    lastSyncAt: '',
    lastSyncResult: '',
  })

  // saveConfig 必须保留 modelHub 到顶层，且不写进项目配置
  await saveConfig({
    modelHub: {
      enabled: true,
      url: 'ai.flowdash.cn/foo/',
      apiKey: ' ak_secret ',
      lastSyncAt: '2026-12-26T00:00:00.000Z',
      lastSyncResult: '同步成功',
      unknown: 'drop-me',
    },
    defaultCommitMessage: 'x',
  })
  let raw = await readRawConfig()
  assert.deepEqual(raw.modelHub, {
    enabled: true,
    url: 'https://ai.flowdash.cn/foo',
    localUrl: '',
    apiKey: 'ak_secret',
    lastSyncAt: '2026-12-26T00:00:00.000Z',
    lastSyncResult: '同步成功',
  })
  for (const [, proj] of Object.entries(raw.projects || {})) {
    assert.equal(proj?.modelHub, undefined, '全局 modelHub 不该漏进项目配置')
  }
  cfg = await loadConfig()
  assert.equal(cfg.modelHub.enabled, true)
  assert.equal(cfg.modelHub.url, 'https://ai.flowdash.cn/foo')

  // 非法地址 / 非对象回落默认，不抛错
  assert.equal(configMod.normalizeModelHubUrl('ftp://x.example'), null)
  assert.deepEqual(configMod.normalizeModelHubConfig('bad'), configMod.defaultModelHubConfig())
  assert.equal(configMod.normalizeModelHubConfig({ url: 'ftp://x.example' }).url, 'https://ai.flowdash.cn')
  assert.equal(configMod.normalizeModelHubConfig({ localUrl: 'http://127.0.0.1:8790/' }).localUrl, 'http://127.0.0.1:8790')
  assert.equal(configMod.normalizeModelHubConfig({ localUrl: 'ftp://x.example' }).localUrl, '')
})

// ========== 派发执行器各自配置的模型（ui.dispatchExecutorModels） ==========

test('normalizeDispatchExecutorModels: 只保留字符串值（空串保留），非字符串丢弃、键值去空白', () => {
  const normalize = configMod.normalizeDispatchExecutorModels
  assert.equal(typeof normalize, 'function')
  assert.deepEqual(normalize({ claude: 'model-a', opencode: '' }), { claude: 'model-a', opencode: '' })
  assert.deepEqual(normalize({ ' claude ': '  model-a  ', codex: '' }), { claude: 'model-a', codex: '' })
  assert.deepEqual(normalize({ claude: 42, opencode: null, codex: { x: 1 }, pi: ['m'], qoder: true }), {})
  assert.deepEqual(normalize({ '': 'model-a', '   ': 'model-b' }), {})
  for (const bad of [null, undefined, 'str', 42, [], ['a']]) {
    assert.deepEqual(normalize(bad), {}, `非对象应回落 {}: ${JSON.stringify(bad)}`)
  }
})

test('loadConfig: ui.dispatchExecutorModels 默认 {}，读盘时归一化（非字符串丢弃、保留空串）', async () => {
  // 没配过 → defaultConfig.ui 里的默认 {}
  await writeRawConfig({ projects: {} })
  let cfg = await loadConfig()
  assert.deepEqual(cfg.ui.dispatchExecutorModels, {})

  // 手改写脏了：非字符串丢弃、空串保留、键值去空白
  await writeRawConfig({
    projects: {},
    ui: {
      dispatchExecutorModels: {
        ' claude ': '  model-a  ',
        opencode: '',
        codex: 123,
        pi: { model: 'x' },
        qoder: null,
      },
    },
  })
  cfg = await loadConfig()
  assert.deepEqual(cfg.ui.dispatchExecutorModels, { claude: 'model-a', opencode: '' })

  // 整个 ui 段是坏值 / 缺失 → ui 回落默认（含 dispatchExecutorModels: {}）
  await writeRawConfig({ projects: {}, ui: 'broken' })
  cfg = await loadConfig()
  assert.deepEqual(cfg.ui.dispatchExecutorModels, {})

  await writeRawConfig({ projects: {}, ui: { dispatchExecutorModels: 'broken' } })
  cfg = await loadConfig()
  assert.deepEqual(cfg.ui.dispatchExecutorModels, {})

  // 旧版扁平结构（无 projects）：同样归一化
  await writeRawConfig({ ui: { dispatchExecutorModels: { claude: 'model-a', codex: 7 } } })
  cfg = await loadConfig()
  assert.deepEqual(cfg.ui.dispatchExecutorModels, { claude: 'model-a' })
})

test('saveConfig: ui.dispatchExecutorModels 随 ui 段保存到顶层（不落进项目配置）', async () => {
  await writeRawConfig({ projects: {} })
  await saveConfig({
    defaultCommitMessage: 'x',
    ui: { fileListViewMode: 'tree', dispatchExecutorModels: { claude: 'model-a', opencode: '' } },
  })
  const raw = await readRawConfig()
  assert.deepEqual(raw.ui.dispatchExecutorModels, { claude: 'model-a', opencode: '' })
  assert.equal(raw.ui.fileListViewMode, 'tree')
  for (const [, proj] of Object.entries(raw.projects || {})) {
    assert.equal(proj?.ui, undefined, '全局 ui 不该漏进项目配置')
  }
  const cfg = await loadConfig()
  assert.deepEqual(cfg.ui.dispatchExecutorModels, { claude: 'model-a', opencode: '' })
})

// ========== fileSearch（全局文件搜索配置，g ui 传给 local-file-picker）==========

test('normalizeFileSearch: 缺省/坏值回落 null，默认 true + 空数组（沿用包默认根目录策略）', () => {
  assert.equal(normalizeFileSearch(undefined), null)
  assert.equal(normalizeFileSearch(null), null)
  assert.equal(normalizeFileSearch('broken'), null)
  assert.equal(normalizeFileSearch([]), null)
  assert.deepEqual(normalizeFileSearch({}), { autoIndex: true, indexRoots: [] })
  assert.deepEqual(normalizeFileSearch({ autoIndex: false }), { autoIndex: false, indexRoots: [] })
  // 只保留非空字符串并去重、trim；非数组 → []
  assert.deepEqual(
    normalizeFileSearch({ autoIndex: 'yes', indexRoots: [' C:\a ', 'C:\a', '', 42, null, 'C:\b'] }),
    { autoIndex: true, indexRoots: ['C:\a', 'C:\b'] }
  )
  assert.deepEqual(normalizeFileSearch({ autoIndex: true, indexRoots: 'C:\a' }), { autoIndex: true, indexRoots: [] })
})

test('loadConfig: fileSearch 有默认值，未配置时与旧行为兼容（autoIndex=true, indexRoots=[]）', async () => {
  await writeRawConfig({ projects: {} })
  const cfg = await loadConfig()
  assert.deepEqual(cfg.fileSearch, { autoIndex: true, indexRoots: [] })

  await writeRawConfig({ fileSearch: { autoIndex: false, indexRoots: ['C:\workspace'] }, projects: {} })
  const cfg2 = await loadConfig()
  assert.deepEqual(cfg2.fileSearch, { autoIndex: false, indexRoots: ['C:\workspace'] })

  // 手改坏了整段 → 回落默认
  await writeRawConfig({ fileSearch: 'broken', projects: {} })
  const cfg3 = await loadConfig()
  assert.deepEqual(cfg3.fileSearch, { autoIndex: true, indexRoots: [] })

  // 旧版扁平结构（无 projects）：同样归一化
  await writeRawConfig({ fileSearch: { autoIndex: false, indexRoots: ['C:\music'] } })
  const cfg4 = await loadConfig()
  assert.deepEqual(cfg4.fileSearch, { autoIndex: false, indexRoots: ['C:\music'] })
})

test('saveConfig: fileSearch 属全局设置，存到顶层且不漏进项目配置', async () => {
  await writeRawConfig({ projects: {} })
  await saveConfig({
    defaultCommitMessage: 'x',
    fileSearch: { autoIndex: false, indexRoots: ['C:\workspace'] },
  })
  const raw = await readRawConfig()
  assert.deepEqual(raw.fileSearch, { autoIndex: false, indexRoots: ['C:\workspace'] })
  for (const [, proj] of Object.entries(raw.projects || {})) {
    assert.equal(proj?.fileSearch, undefined, '全局 fileSearch 不该漏进项目配置')
  }
})
