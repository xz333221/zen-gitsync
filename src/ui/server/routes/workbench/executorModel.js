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
// 派发时「这个任务用哪个模型」的唯一解析口径：
//   1) 本任务显式指定的 model（task.model / 派发 payload.model）
//   2) 否则查 config.ui.dispatchExecutorModels[executorId]（派发设置里按执行器配的）
//   3) 否则返回空串 → 执行时回落模型中心默认模型（taskRunner 的 resolveExternalModel）
//
// 所有入口（控制台派发 / dispatch_task / POST /tasks/:id/run / 续接）共用这一份，
// 免得四处各写一遍导致"某个入口不认执行器模型"。非法 / 不存在的模型名一律忽略、不报错。

import { resolveModels, normalizeDispatchExecutorModels } from '../../../../config.js';
import { logger } from './shared.js';

/**
 * 读配置：优先 readRawConfigFile（模型与 ui 的原始来源，与 dispatchInstruction 里
 * 取目标模型同一口径；resolveModels 自己会处理内置默认模型），失败或没有该函数时
 * 退回 loadConfig。两者都失败返回 null（按默认模型处理，不抛错）。
 */
async function readConfig(configManager) {
  if (!configManager) return null;
  const readers = [];
  if (typeof configManager.readRawConfigFile === 'function') readers.push(() => configManager.readRawConfigFile());
  if (typeof configManager.loadConfig === 'function') readers.push(() => configManager.loadConfig());
  for (const read of readers) {
    try {
      const cfg = await read();
      if (cfg && typeof cfg === 'object') return cfg;
    } catch (err) {
      logger.warn('[workbench] 解析执行器模型时读取配置失败，尝试下一个来源:', err?.message || err);
    }
  }
  return null;
}

/**
 * 解析本次执行实际使用的模型。
 *
 * @param {Object} params
 * @param {string} [params.explicit]  任务显式指定的模型名（task.model / payload.model）
 * @param {string} [params.executor]  本次解析出的执行器 id（claude | opencode | ...）
 * @param {Object} [params.configManager]
 * @returns {Promise<{ model: string, source: 'explicit'|'executor'|'default' }>}
 *          model 为空串表示不写 task.model，走模型中心默认模型
 */
export async function resolveExecutorModel({ explicit, executor, configManager } = {}) {
  const explicitName = typeof explicit === 'string' ? explicit.trim() : '';
  const executorId = typeof executor === 'string' ? executor.trim() : '';
  if (!explicitName && !executorId) return { model: '', source: 'default' };

  const cfg = await readConfig(configManager);
  if (!cfg) return { model: '', source: 'default' };

  let configuredModels;
  try {
    configuredModels = resolveModels(cfg);
  } catch {
    configuredModels = [];
  }
  const isValid = (name) => configuredModels.some(m => m && m.model === name);

  if (explicitName) {
    if (isValid(explicitName)) return { model: explicitName, source: 'explicit' };
    logger.warn(`[workbench] 派发指定的模型不在模型中心配置列表中，按执行器配置/默认模型处理: ${explicitName}`);
  }

  if (executorId) {
    const map = normalizeDispatchExecutorModels(cfg?.ui?.dispatchExecutorModels);
    const configured = map[executorId] || '';
    if (configured) {
      if (isValid(configured)) return { model: configured, source: 'executor' };
      logger.warn(`[workbench] 执行器 ${executorId} 配置的模型不在模型中心配置列表中，按默认模型处理: ${configured}`);
    }
  }

  return { model: '', source: 'default' };
}
