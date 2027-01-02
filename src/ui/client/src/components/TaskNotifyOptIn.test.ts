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
// TaskNotifyOptIn.vue 回归测试（2026-01-02）：
// 通知授权只在任务运行时给出入口、只有点击才申请、点 × / 授权 / 拒绝后不再出现；
// 不再用全局 pointerdown/keydown 手势自动申请。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { mountWithSetup } from '@/test-utils/mount'
import { NOTIFY_OPTIN_STORAGE_KEY } from '@/utils/taskNotify'

const state = vi.hoisted(() => ({ enabled: true }))

vi.mock('@stores/configStore', () => ({
  useConfigStore: () => ({
    get notifyBrowserOnTaskDone() {
      return state.enabled
    },
  }),
}))

import TaskNotifyOptIn from './TaskNotifyOptIn.vue'

let originalNotification: any

function installNotification(permission: string, requestResult = permission) {
  const Fake: any = class {
    static permission = permission
    static requestPermission = vi.fn(async () => requestResult)
  }
  ;(window as any).Notification = Fake
  return Fake
}

beforeEach(() => {
  originalNotification = (window as any).Notification
  localStorage.clear()
  state.enabled = true
})

afterEach(() => {
  if (originalNotification === undefined) delete (window as any).Notification
  else (window as any).Notification = originalNotification
  localStorage.clear()
  vi.restoreAllMocks()
})

describe('TaskNotifyOptIn', () => {
  it('任务运行且权限 default 时显示紧凑入口', () => {
    installNotification('default')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    expect(w.find('.task-notify-optin').exists()).toBe(true)
    expect(w.find('.task-notify-optin__text').text()).toBe('@76A11:任务运行中 · 完成后通知我')
    expect(w.find('.task-notify-optin__action').text()).toBe('@76A11:通知我')
    w.unmount()
  })

  it('默认不申请权限，也不挂 pointerdown / keydown 全局手势监听', () => {
    const Fake = installNotification('default')
    const addSpy = vi.spyOn(window, 'addEventListener')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    window.dispatchEvent(new Event('pointerdown'))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'a' }))
    expect(Fake.requestPermission).not.toHaveBeenCalled()
    const gestureAdds = addSpy.mock.calls.filter(([type]) => type === 'pointerdown' || type === 'keydown')
    expect(gestureAdds).toHaveLength(0)
    w.unmount()
  })

  it('任务没在跑时不显示；从没跑变成跑起来才出现', async () => {
    installNotification('default')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: false } })
    expect(w.find('.task-notify-optin').exists()).toBe(false)
    await w.setProps({ running: true })
    expect(w.find('.task-notify-optin').exists()).toBe(true)
    await w.setProps({ running: false })
    expect(w.find('.task-notify-optin').exists()).toBe(false)
    w.unmount()
  })

  it('已授权 / 已拒绝 / 不支持时什么都不显示', () => {
    for (const p of ['granted', 'denied']) {
      installNotification(p)
      const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
      expect(w.find('.task-notify-optin').exists()).toBe(false)
      w.unmount()
    }
    delete (window as any).Notification
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    expect(w.find('.task-notify-optin').exists()).toBe(false)
    w.unmount()
  })

  it('通知偏好关着时不显示（默认开启的设置现状不变）', () => {
    state.enabled = false
    installNotification('default')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    expect(w.find('.task-notify-optin').exists()).toBe(false)
    w.unmount()
  })

  it('点「通知我」才在 click 里同步调用 requestPermission，随后隐藏并记住已询问', async () => {
    const Fake = installNotification('default', 'granted')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    expect(Fake.requestPermission).not.toHaveBeenCalled()

    ;(w.find('.task-notify-optin__action').element as HTMLButtonElement).click()
    // 同步断言：click 回调里已发起申请（没有先 await 异步）
    expect(Fake.requestPermission).toHaveBeenCalledTimes(1)

    await Promise.resolve()
    await w.vm.$nextTick()
    expect(w.find('.task-notify-optin').exists()).toBe(false)
    expect(localStorage.getItem(NOTIFY_OPTIN_STORAGE_KEY)).toBe('1')
    w.unmount()

    // 再次进入（哪怕任务在跑）也不再出现
    const again = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    expect(again.find('.task-notify-optin').exists()).toBe(false)
    again.unmount()
  })

  it('拒绝授权后同样隐藏并记住选择', async () => {
    const Fake = installNotification('default', 'denied')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    ;(w.find('.task-notify-optin__action').element as HTMLButtonElement).click()
    await Promise.resolve()
    await w.vm.$nextTick()
    expect(Fake.requestPermission).toHaveBeenCalledTimes(1)
    expect(w.find('.task-notify-optin').exists()).toBe(false)
    expect(localStorage.getItem(NOTIFY_OPTIN_STORAGE_KEY)).toBe('1')
    w.unmount()
  })

  it('点 × 后不再出现（记住选择）', () => {
    installNotification('default')
    const w = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
    ;(w.find('.task-notify-optin__close').element as HTMLButtonElement).click()
    return w.vm.$nextTick().then(() => {
      expect(w.find('.task-notify-optin').exists()).toBe(false)
      expect(localStorage.getItem(NOTIFY_OPTIN_STORAGE_KEY)).toBe('1')
      w.unmount()
      const again = mountWithSetup(TaskNotifyOptIn, { props: { running: true } })
      expect(again.find('.task-notify-optin').exists()).toBe(false)
      again.unmount()
    })
  })
})
