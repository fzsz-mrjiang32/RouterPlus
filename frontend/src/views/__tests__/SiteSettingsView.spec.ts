import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  getSite: vi.fn(),
  updateSite: vi.fn(),
  listRules: vi.fn(),
  listPages: vi.fn(),
  listSites: vi.fn(),
  listCerts: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import SiteSettingsView from '../SiteSettingsView.vue'
import { buttonWithText, mountView } from '../../test/mount'

const site = {
  id: 3,
  name: 'demo',
  enabled: true,
  listenPort: null,
  serverNames: ['demo.local'],
  upstreamScheme: 'http',
  upstreamHost: '127.0.0.1',
  upstreamPort: 8080,
  upstreamPath: '',
  cacheEnabled: false,
  cacheTtl: 60,
  createdAt: 0,
  updatedAt: 0,
}

describe('站点设置', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.getSite.mockResolvedValue(site)
    mocks.listRules.mockResolvedValue([])
    mocks.listPages.mockResolvedValue([])
    mocks.listSites.mockResolvedValue([site])
    mocks.listCerts.mockResolvedValue([])
    mocks.updateSite.mockResolvedValue(site)
  })

  it('清空名称保存时错误显示在对应控件下，且不发 PUT 请求', async () => {
    await mountView(SiteSettingsView, '/sites/3/settings')
    await flushPromises()
    const name = document.querySelector('input[placeholder="例如 demo"]') as HTMLInputElement
    name.value = ''
    name.dispatchEvent(new Event('input'))
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()
    expect(mocks.updateSite).not.toHaveBeenCalled()
    expect(document.querySelector('.n-form-item-feedback')?.textContent).toContain('站点名称不能为空')
  })

  it('合法修改 Host 与上游后提交，并刷新全量快照', async () => {
    await mountView(SiteSettingsView, '/sites/3/settings')
    await flushPromises()
    const host = document.querySelector('input[placeholder="127.0.0.1 或 example.com（纯跳转可留空）"]') as HTMLInputElement
    host.value = '10.0.0.2'
    host.dispatchEvent(new Event('input'))
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()
    expect(mocks.updateSite).toHaveBeenCalledTimes(1)
    expect(mocks.updateSite.mock.calls[0][0]).toBe(3)
    expect(mocks.updateSite.mock.calls[0][1]).toMatchObject({
      name: 'demo', serverNames: ['demo.local'], upstreamHost: '10.0.0.2',
    })
    expect(mocks.listSites).toHaveBeenCalled()
    expect(document.body.textContent).toContain('已保存，下一次请求生效')
  })

  it('Host 与已有站点冲突时阻断保存并指名占用者', async () => {
    mocks.listSites.mockResolvedValue([site, { ...site, id: 4, name: '占了 Host 的站', serverNames: ['demo.local'] }])
    await mountView(SiteSettingsView, '/sites/3/settings')
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()
    expect(mocks.updateSite).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('demo.local')
    expect(document.body.textContent).toContain('占用')
  })
})
