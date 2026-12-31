import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
const sources = import.meta.glob('../*.vue', { query: '?raw', import: 'default', eager: true }) as Record<string, string>

const mocks = vi.hoisted(() => ({
  getSettings: vi.fn(),
  putSettings: vi.fn(),
  systemInfo: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import SettingsView from '../SettingsView.vue'
import { buttonWithText, mountView } from '../../test/mount'

describe('设置页', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.getSettings.mockResolvedValue({
      trafficSampleRate: 0.05,
      consolePath: '/_console',
      attackWhitelist: [],
      runtime: { underAttack: 'off', underAttackRps: 5, cacheMaxEntries: 256 },
      ui: { mode: 'auto' },
    })
    mocks.systemInfo.mockResolvedValue({
      version: 'neo-2.0.0-a17', versionCode: 217, listen: '127.0.0.1:8080',
      tlsListen: '', adminListen: '', dataDir: '/tmp/data',
    })
    mocks.putSettings.mockResolvedValue({})
  })

  it('五组齐全、改口令已收编到个人资料、无 !important', async () => {
    await mountView(SettingsView, '/settings')
    await flushPromises()
    const text = document.body.textContent ?? ''
    for (const group of ['外观', '站点与数据', '访问防护', '评分与限速', '关于']) {
      expect(text).toContain(group)
    }
    expect(text).not.toContain('修改口令')
    expect(text).toContain('每行一条：ip:10.0.0.0/8 或 path:/assets')
    const src = sources['../SettingsView.vue'] ?? ''
    expect(src).not.toContain('!important')
  })

  it('改动后出现脏标记浮出条，「保存改动」一次提交所有字段', async () => {
    await mountView(SettingsView, '/settings')
    await flushPromises()
    expect(buttonWithText('保存改动')).toBeUndefined()
    // 改缓存条目上限：定位到值为 256 的数字输入框
    const numbers = [...document.querySelectorAll('input')] as HTMLInputElement[]
    const cache = numbers.find((el) => el.value === '256')
    expect(cache).toBeTruthy()
    cache!.value = '512'
    cache!.dispatchEvent(new Event('input'))
    await flushPromises()
    expect(buttonWithText('保存改动')).toBeTruthy()
    buttonWithText('保存改动')!.click()
    await flushPromises()
    expect(mocks.putSettings).toHaveBeenCalledWith(expect.objectContaining({
      trafficSampleRate: 0.05,
      consolePath: '/_console',
      runtime: expect.objectContaining({ cacheMaxEntries: 512 }),
    }))
  })

  it('改控制台路径需要二次确认，保存后给新地址与跳转按钮', async () => {
    await mountView(SettingsView, '/settings')
    await flushPromises()
    const path = document.querySelector('input[placeholder="/_console"]') as HTMLInputElement
    path.value = '/admin-ui'
    path.dispatchEvent(new Event('input'))
    await flushPromises()
    // 站点与数据组的「保存」按钮
    const saves = [...document.querySelectorAll('button')].filter((b) => b.textContent?.trim() === '保存')
    saves[1].click()
    await flushPromises()
    expect(mocks.putSettings).not.toHaveBeenCalledWith(expect.objectContaining({ consolePath: '/admin-ui' }))
    expect(document.body.textContent).toContain('保存后本页地址立即失效')
    buttonWithText('确认修改')!.click()
    await flushPromises()
    expect(mocks.putSettings).toHaveBeenCalledWith(expect.objectContaining({ consolePath: '/admin-ui' }))
    expect(buttonWithText('跳转到新地址')).toBeTruthy()
  })
})
