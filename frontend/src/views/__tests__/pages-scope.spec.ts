import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  listPages: vi.fn(),
  listSites: vi.fn(),
  listCerts: vi.fn(),
  systemInfo: vi.fn(),
  createPage: vi.fn(),
  updatePage: vi.fn(),
  deletePage: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import PagesView from '../PagesView.vue'
import { buttonWithText, mountView } from '../../test/mount'

const page = (over: Record<string, unknown> = {}) => ({
  id: 1, domain: 'docs.example.com', dir: 'site', spa: true, enabled: true,
  siteId: 1, createdAt: 0, updatedAt: 0, ...over,
})

describe('站点作用域页面', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.listSites.mockResolvedValue([{ id: 1, name: '官网' }, { id: 2, name: '别的站' }])
    mocks.listCerts.mockResolvedValue([])
    mocks.systemInfo.mockResolvedValue({ version: 'neo-2.0.0-a17', tlsListen: '' })
    mocks.createPage.mockResolvedValue(page())
  })

  it('站点作用域只列本站点页面，保存默认带入当前 siteId', async () => {
    mocks.listPages.mockResolvedValue([
      page({ id: 1, domain: 'a.example.com', siteId: 1 }),
      page({ id: 2, domain: 'b.example.com', siteId: 2 }),
    ])
    await mountView(PagesView, '/sites/1/pages')
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('a.example.com')
    expect(text).not.toContain('b.example.com')
    expect(buttonWithText('给这个站点绑一个页面')).toBeTruthy()

    buttonWithText('给这个站点绑一个页面')!.click()
    await flushPromises()
    const domain = document.querySelector('input[placeholder="docs.example.com"]') as HTMLInputElement
    domain.value = 'new.example.com'
    domain.dispatchEvent(new Event('input'))
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()
    expect(mocks.createPage).toHaveBeenCalledWith(expect.objectContaining({ domain: 'new.example.com', siteId: 1 }))
  })

  it('目录留空时给出显式告警，说明会挂出 data/files 所有文件', async () => {
    mocks.listPages.mockResolvedValue([])
    await mountView(PagesView, '/sites/1/pages')
    await flushPromises()
    buttonWithText('给这个站点绑一个页面')!.click()
    await flushPromises()
    const dir = document.querySelector('input[placeholder="site"]') as HTMLInputElement
    dir.value = ''
    dir.dispatchEvent(new Event('input'))
    await flushPromises()
    expect(document.body.textContent).toContain('会把 data/files 下所有文件挂出去')
  })

  it('打开链接按 tlsListen 与证书决定协议，不写死 http', async () => {
    mocks.listPages.mockResolvedValue([page({ id: 3, domain: 'secure.example.com', siteId: 1 })])
    mocks.systemInfo.mockResolvedValue({ version: 'neo-2.0.0-a17', tlsListen: '0.0.0.0:443' })
    mocks.listCerts.mockResolvedValue([{
      id: 9, domain: 'secure.example.com', altNames: [], expiresAt: 9_999_999_999, createdAt: 0,
    }])
    await mountView(PagesView, '/sites/1/pages')
    await flushPromises()
    const link = [...document.querySelectorAll('a')].find((a) => a.textContent?.trim() === '打开')
    expect(link?.getAttribute('href')).toBe('https://secure.example.com/')
  })
})
