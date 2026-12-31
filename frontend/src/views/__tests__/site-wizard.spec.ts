import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  listSites: vi.fn(),
  listPages: vi.fn(),
  listCerts: vi.fn(),
  systemInfo: vi.fn(),
  listFiles: vi.fn(),
  createSite: vi.fn(),
  createRule: vi.fn(),
  createPage: vi.fn(),
  selfSigned: vi.fn(),
  acmeIssue: vi.fn(),
  acmeStatus: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import SiteWizard from '../../components/site/SiteWizard.vue'
import { useSitesStore } from '../../stores/sites'
import { buttonWithText, mountView } from '../../test/mount'

const existing = {
  id: 2, name: '已存在的站', enabled: true, listenPort: null,
  serverNames: ['taken.local'], upstreamScheme: 'http', upstreamHost: '127.0.0.1',
  upstreamPort: 80, upstreamPath: '', cacheEnabled: false, cacheTtl: 60,
  createdAt: 0, updatedAt: 0,
}

function fill(selector: string, value: string) {
  const el = document.querySelector(selector) as HTMLInputElement
  expect(el, `找不到 ${selector}`).toBeTruthy()
  el.value = value
  el.dispatchEvent(new Event('input'))
}

describe('建站向导', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.listSites.mockResolvedValue([existing])
    mocks.listPages.mockResolvedValue([])
    mocks.listCerts.mockResolvedValue([])
    mocks.listFiles.mockResolvedValue([])
    mocks.systemInfo.mockResolvedValue({ version: 'neo-2.0.0-a17', tlsListen: '' })
    mocks.createSite.mockResolvedValue({ ...existing, id: 7, name: 'new', serverNames: ['new.local'] })
    mocks.createRule.mockResolvedValue({ id: 8 })
  })

  it('Host 冲突在第 1 步阻断并指名占用者', async () => {
    const { pinia } = await mountView(SiteWizard, '/sites', { show: true })
    const store = useSitesStore(pinia)
    store.sites = [existing]
    await flushPromises()

    fill('input[placeholder="例如 demo"]', '备用站')
    fill('input[placeholder="demo.example.com, *.example.com"]', 'taken.local')
    await flushPromises()
    buttonWithText('下一步')!.click()
    await flushPromises()

    expect(document.body.textContent).toContain('已被站点「已存在的站」占用')
    expect(document.body.textContent).toContain('改名继续')
    expect(buttonWithText('下一步')).toBeTruthy()
    expect(mocks.createSite).not.toHaveBeenCalled()
  })

  it('tls_listen 为空时第 3 步显示阻断提示且不提供自签 / ACME', async () => {
    const { pinia } = await mountView(SiteWizard, '/sites', { show: true })
    const store = useSitesStore(pinia)
    store.sites = []
    await flushPromises()
    fill('input[placeholder="例如 demo"]', 'new')
    fill('input[placeholder="demo.example.com, *.example.com"]', 'new.local')
    buttonWithText('下一步')!.click()
    await flushPromises()
    buttonWithText('下一步')!.click()
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('这台机器没有监听 TLS 端口')
    expect(text).toContain('改完配置重启后再回来')
    expect(text).not.toContain('自动续期')
    expect(text).not.toContain('用 ACME HTTP-01 签发')
  })

  it('串行创建失败时保留已完成项并给出重试，不自动回滚', async () => {
    const { pinia } = await mountView(SiteWizard, '/sites', { show: true })
    const store = useSitesStore(pinia)
    store.sites = []
    mocks.createRule.mockRejectedValue(new Error('跳转地址要以 http:// 或 https:// 开头'))
    await flushPromises()

    fill('input[placeholder="例如 demo"]', 'new')
    fill('input[placeholder="demo.example.com, *.example.com"]', 'new.local')
    // 选 C 整站跳转
    const buttons = [...document.querySelectorAll('button')]
    buttons.find((b) => b.textContent?.includes('所有请求都跳到另一个地址'))!.click()
    await flushPromises()
    buttonWithText('下一步')!.click()
    await flushPromises()
    fill('input[placeholder="https://new.example.com"]', 'https://target.example.com')
    await flushPromises()
    buttonWithText('下一步')!.click()
    await flushPromises()
    buttonWithText('下一步')!.click()
    await flushPromises()
    buttonWithText('创建')!.click()
    await flushPromises()

    expect(mocks.createSite).toHaveBeenCalledTimes(1)
    expect(mocks.createRule).toHaveBeenCalledTimes(1)
    const text = document.body.textContent ?? ''
    expect(text).toContain('已完成 1/2')
    expect(text).toContain('跳转地址要以 http:// 或 https:// 开头')
    expect(buttonWithText('重试')).toBeTruthy()
  })
})
