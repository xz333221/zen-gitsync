/*
 * Copyright 2026 xz333221
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
import { beforeEach, describe, expect, test, vi } from 'vitest'
import { flushPromises, mount } from '@vue/test-utils'

const { renderMock } = vi.hoisted(() => ({ renderMock: vi.fn() }))
vi.mock('@/utils/mermaidRender', () => ({ renderMermaidSvg: renderMock }))

import MermaidDiagram from './MermaidDiagram.vue'

describe('MermaidDiagram', () => {
  beforeEach(() => {
    renderMock.mockReset()
    document.documentElement.removeAttribute('data-theme')
  })

  test('renders the returned svg and passes code + theme to the renderer', async () => {
    renderMock.mockResolvedValue('<svg viewBox="0 0 10 10"><g class="node" /></svg>')
    const wrapper = mount(MermaidDiagram, { props: { code: 'flowchart LR\n  A --> B' } })
    await flushPromises()

    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock.mock.calls[0][0]).toContain('flowchart LR')
    expect(renderMock.mock.calls[0][1]).toBe('light')
    expect(wrapper.find('.mermaid-diagram__canvas svg').exists()).toBe(true)
    expect(wrapper.find('pre').exists()).toBe(false)
    wrapper.unmount()
  })

  test('falls back to the original source when rendering fails', async () => {
    renderMock.mockRejectedValue(new Error('Parse error on line 2'))
    const wrapper = mount(MermaidDiagram, { props: { code: 'flowchart LR\n  bad -->' } })
    await flushPromises()

    expect(wrapper.find('.mermaid-diagram__canvas').exists()).toBe(false)
    expect(wrapper.text()).toContain('图表渲染失败')
    expect(wrapper.find('pre code').text()).toContain('bad -->')
    wrapper.unmount()
  })

  test('picks dark palette from html[data-theme="dark"] and re-renders on theme switch', async () => {
    renderMock.mockResolvedValue('<svg><g /></svg>')
    document.documentElement.setAttribute('data-theme', 'dark')
    const wrapper = mount(MermaidDiagram, { props: { code: 'flowchart LR\n  A --> B' } })
    await flushPromises()
    expect(renderMock.mock.calls[0][1]).toBe('dark')

    renderMock.mockClear()
    document.documentElement.setAttribute('data-theme', 'light')
    // MutationObserver 回调在微任务里派发，等一轮队列 + 渲染
    await flushPromises()
    await new Promise((r) => setTimeout(r, 0))
    expect(renderMock).toHaveBeenCalledTimes(1)
    expect(renderMock.mock.calls[0][1]).toBe('light')
    wrapper.unmount()
  })
})
