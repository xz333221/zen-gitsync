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
// 服务端的「按优先级链挑执行器」解析。
//
// 与前端 src/ui/client/src/utils/taskExecutor.ts 的 normalizeExecutorPriority /
// pickByPriority 保持同一套语义：白名单（合法 id）、去重、保序（不排序）；
// 按链挑第一个本机已安装的执行器，全不可用 / 优先级为空 → 回落 config.taskExecutor
// → 最后 'claude'。
//
// 可用性探测复用 /api/check-tools 的 collectToolsStatus 口径（见 fileOpen.js 的
// getToolsStatus），只吃 30 秒短缓存 —— 无人值守派发（唤醒轮 / 定时任务）与
// MCP 派发都走这里，不能每次派发都 spawn 一堆 --version。

import { TASK_EXECUTORS, normalizeTaskExecutor } from '../../../../config.js';
import { getToolsStatus } from '../fileOpen.js';
import { logger } from './shared.js';

/** 派发热路径的可用性缓存新鲜度上限（与 /api/check-tools 的 5 分钟缓存区分） */
export const EXECUTOR_AVAILABILITY_TTL_MS = 30_000;

/**
 * 规范化派发执行器优先级：合法 id + 去重 + 保序。
 * 与前端 normalizeExecutorPriority 同一口径（只认 TASK_EXECUTORS 里的精确 id）。
 */
export function normalizeExecutorPriority(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  for (const item of value) {
    if (typeof item !== 'string' || !TASK_EXECUTORS.includes(item) || seen.has(item)) continue;
    seen.add(item);
    if (seen.size >= TASK_EXECUTORS.length) break;
  }
  return [...seen];
}

/**
 * 按优先级挑第一个已安装的执行器；一个都没装就回落 fallback。
 * 未安装的跳过而不是报错：优先级是「尽量便宜」，不是「必须用它」。
 */
export function pickByPriority(priority, availability, fallback) {
  for (const id of priority) {
    if (availability && availability[id]) return id;
  }
  return fallback;
}

/** 从 /api/check-tools 的返回里提取执行器可用性表 */
export function availabilityFromToolsStatus(status) {
  const availability = {};
  for (const id of TASK_EXECUTORS) {
    availability[id] = status?.[id] === true;
  }
  return availability;
}

/**
 * 取本机执行器可用性。probe 是单测注入口（返回 { [id]: boolean }），
 * 生产不传，走 getToolsStatus 的共享探测 + 30s 缓存。
 */
export async function getExecutorAvailability({ probe } = {}) {
  if (typeof probe === 'function') {
    try {
      return (await probe()) || {};
    } catch (err) {
      logger.warn(`[dispatch] 执行器可用性探测(注入)失败，按全部不可用回落: ${err?.message || err}`);
      return {};
    }
  }
  try {
    const status = await getToolsStatus({ maxAgeMs: EXECUTOR_AVAILABILITY_TTL_MS });
    return availabilityFromToolsStatus(status);
  } catch (err) {
    logger.warn(`[dispatch] 执行器可用性探测失败，按全部不可用回落: ${err?.message || err}`);
    return {};
  }
}

/**
 * 读配置（默认走 configManager.loadConfig；测试里的假 configManager 可能只有
 * readRawConfigFile，退一步读原始配置，口径仍是 normalize 后的值）。
 * 读失败返回 null，由调用方按回落链处理 —— 选不出执行器不该挡住派发本身。
 */
async function readConfigForSelection(configManager) {
  if (!configManager) return null;
  try {
    if (typeof configManager.loadConfig === 'function') {
      return await configManager.loadConfig();
    }
    if (typeof configManager.readRawConfigFile === 'function') {
      return await configManager.readRawConfigFile();
    }
  } catch (err) {
    logger.warn(`[dispatch] 读取执行器配置失败，回落默认: ${err?.message || err}`);
  }
  return null;
}

/**
 * 解析执行器。
 * @returns {Promise<{ executor: string, priorityActive: boolean }>}
 *   priorityActive = 配置里的优先级链规范化后非空（此时调用方可锁死执行器）
 *   executor = 优先级生效时为链上第一个已安装的，否则回落 taskExecutor → 'claude'
 */
export async function resolvePriorityExecutor({ configManager, probe } = {}) {
  const cfg = await readConfigForSelection(configManager);
  const fallback = normalizeTaskExecutor(cfg?.taskExecutor) || 'claude';
  const priority = normalizeExecutorPriority(cfg?.ui?.dispatchExecutorPriority);
  if (!priority.length) {
    return { executor: fallback, priorityActive: false };
  }
  const availability = await getExecutorAvailability({ probe });
  return { executor: pickByPriority(priority, availability, fallback), priorityActive: true };
}

/**
 * 无人值守派发（唤醒轮 / 定时任务）的 dispatchTask 默认参数。
 * 优先级非空 → 按优先级链解析并 forceExecutor（模型自选的 executor 让位）；
 * 优先级为空 → 保持改造前行为（executor 空串，交给 payload.executor / taskExecutor）。
 */
export async function resolveUnattendedDispatchDefaults({ configManager, probe } = {}) {
  const { executor, priorityActive } = await resolvePriorityExecutor({ configManager, probe });
  if (!priorityActive) {
    return { executor: '', useDefaultPrompt: true, forceExecutor: false };
  }
  return { executor, useDefaultPrompt: true, forceExecutor: true };
}
