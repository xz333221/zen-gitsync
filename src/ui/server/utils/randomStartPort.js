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
// 启动端口选择（g ui）
// 默认（2026-12-24 起因浏览器通知授权按 origin 记住，随机端口每次启动都要重新授权）：
//   范围内顺序：从 min 起在 [min, max]（含两端）里找第一个空闲端口，重启端口稳定；
// 可选 random：在 [min, max] 内随机挑一个起点，再由 startServerOnAvailablePort 往上扫 EADDRINUSE。
// 覆盖：环境变量 PORT 强制使用固定端口（向后兼容 + 便于书签/调试）。
// 配置来源：设置 → 通用设置 → 启动端口（config.json 的 startupPortMode / startupPortMin / startupPortMax）。

const DEFAULT_MIN = 4000;
const DEFAULT_MAX = 6000; // 含两端（4000-6000）

function isValidPort(n) {
  return Number.isInteger(n) && n >= 1 && n <= 65535;
}

function pickRandomIntInclusive(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

/**
 * 解析本次启动应使用的起始端口
 * 优先级：环境变量 PORT > 传入的 mode/range > 默认 sequential [4000, 6000]
 * @param {object} [opts]
 * @param {'sequential'|'random'} [opts.mode] 端口分配方式（默认 sequential）
 * @param {number} [opts.min] 范围下界（含，默认 4000）
 * @param {number} [opts.max] 范围上界（含，默认 6000）
 * @returns {{ startPort: number, source: 'env'|'sequential'|'random', mode: string, min: number, max: number }}
 */
export function resolveStartPort({ mode = 'sequential', min = DEFAULT_MIN, max = DEFAULT_MAX } = {}) {
  // 1) 环境变量优先：用户显式指定 > 一切
  const envPort = Number(process.env.PORT);
  if (isValidPort(envPort)) {
    return { startPort: envPort, source: 'env', mode: 'fixed', min: envPort, max: envPort };
  }

  // 2) 兜底：参数范围非法就回退到 [4000, 6000]（含两端）
  if (!isValidPort(min) || !isValidPort(max) || min > max) {
    min = DEFAULT_MIN;
    max = DEFAULT_MAX;
  }

  // 3) 未知 mode 一律按 sequential（默认行为）
  if (mode === 'random') {
    const startPort = pickRandomIntInclusive(min, max);
    return { startPort, source: 'random', mode: 'random', min, max };
  }
  return { startPort: min, source: 'sequential', mode: 'sequential', min, max };
}
