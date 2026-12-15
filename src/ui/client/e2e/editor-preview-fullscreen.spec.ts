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
// 文件空间预览全屏（EditorView 右侧面板 header 上的 ⤢ 按钮）。
//
// 语义：全屏 = 面板 absolute 铺满 .editor-body（跟 g ai 对话面板那套一致），
// 不是浏览器 Fullscreen API —— 左栏文件树照旧可点，途中换文件不用先退出全屏。
// 断言三件事：① 铺满编辑区（几何比对）；② 分隔条隐藏 / Esc 退出后回来；
// ③ 全屏中关闭面板、重新打开不能还留着全屏态。

import { test, expect } from '@playwright/test'

test('预览全屏：铺满编辑区 / Esc 退出 / 关掉重开不残留', async ({ page }) => {
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.goto('/')
  await expect(page.locator('.loading-container')).toHaveCount(0, { timeout: 60_000 })

  // 进「文件空间」。注意 .editor-pane 是 App.vue 里的 v-show 外壳，
  // 断言必须落到 EditorView 内部类名上（见 e2e/README.md 第 9 条踩坑）
  await page.locator('.activity-bar button[aria-label^="文件空间"]').first().click()

  // 树是全量递归拉的，大仓库要等一会儿；随便挑一个根目录下的 .md 文件
  const fileNode = page.locator('.tree-node--file[data-path$=".md"]').first()
  await fileNode.waitFor({ state: 'visible', timeout: 60_000 })
  await fileNode.click()

  // 开预览（第一个 .preview-toggle-btn 是「预览」，第二个是「思维导图」）
  await page.locator('.preview-toggle-btn').first().click()
  const panel = page.locator('.preview-panel')
  await expect(page.locator('.preview-markdown')).toBeVisible()

  const bodyBox = (await page.locator('.editor-body').boundingBox())!
  const normalBox = (await panel.boundingBox())!
  expect(normalBox.width).toBeLessThan(bodyBox.width - 100)

  await page.locator('.preview-fullscreen-btn').click()
  await expect(panel).toHaveClass(/preview-panel--fullscreen/)
  // 分隔条按 v-if 隐藏：铺满之后没有可拖的边
  await expect(page.locator('.preview-resizer')).toHaveCount(0)

  const fullBox = (await panel.boundingBox())!
  expect(Math.abs(fullBox.width - bodyBox.width)).toBeLessThan(2)
  expect(Math.abs(fullBox.x - bodyBox.x)).toBeLessThan(2)
  expect(Math.abs(fullBox.height - bodyBox.height)).toBeLessThan(2)

  // Esc 退出，回到分栏
  await page.keyboard.press('Escape')
  await expect(panel).not.toHaveClass(/preview-panel--fullscreen/)
  await expect(page.locator('.preview-resizer')).toHaveCount(1)

  // 全屏中关闭面板 → 重新打开：不该残留全屏态
  await page.locator('.preview-fullscreen-btn').click()
  await expect(panel).toHaveClass(/preview-panel--fullscreen/)
  await page.locator('.preview-close-btn').click()
  await expect(panel).toHaveCount(0)
  await page.locator('.preview-toggle-btn').first().click()
  await expect(panel).toBeVisible()
  await expect(panel).not.toHaveClass(/preview-panel--fullscreen/)
})
