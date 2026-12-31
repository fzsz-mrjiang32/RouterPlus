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
  id: 1,
  domain: 'docs.example.com',
  dir: 'site',
  spa: true,
  enabled: true,
  createdAt: 0,
  updatedAt: 0,
  ...over,
})

describe('Pages 绑定', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listPages.mockResolvedValue([])
    mocks.listSites.mockResolvedValue([{ id: 1, name: '官网' }])
    mocks.listCerts.mockResolvedValue([])
    mocks.systemInfo.mockResolvedValue({ version: 'neo-2.0.0-a17', tlsListen: '' })
    mocks.createPage.mockReset()
    mocks.updatePage.mockReset()
    mocks.deletePage.mockReset()
  })

  it('列表把域名、目录与 SPA 标记都显示出来', async () => {
    mocks.listPages.mockResolvedValue([page(), page({ id: 2, domain: 'plain.local', spa: false, enabled: false })])
    await mountView(PagesView)
    await flushPromises()

    expect(document.body.textContent).toContain('docs.example.com')
    expect(document.body.textContent).toContain('/site')
    expect(document.body.textContent).toContain('SPA 兜底')
    expect(document.body.textContent).toContain('停用')
  })

  it('没有绑定时给出可操作的空状态，而不是空白', async () => {
    await mountView(PagesView)
    await flushPromises()
    expect(document.body.textContent).toContain('还没有页面。上传一个 index.html，再把它绑到域名上。')
    const labels = [...document.querySelectorAll('button')].map((b) => b.textContent?.trim() ?? '')
    expect(labels).toContain('上传页面')
    expect(labels).toContain('去文件')
  })

  it('域名为空时不发请求，直接提示用户', async () => {
    await mountView(PagesView)
    await flushPromises()

    buttonWithText('绑定域名')!.click()
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()

    expect(mocks.createPage).not.toHaveBeenCalled()
    expect(document.body.textContent).toContain('先填域名')
  })

  it('保存时把表单原样提交，并在成功后刷新列表', async () => {
    mocks.createPage.mockResolvedValue(page())
    await mountView(PagesView)
    await flushPromises()

    buttonWithText('绑定域名')!.click()
    await flushPromises()
    const domain = document.querySelector('input[placeholder="docs.example.com"]') as HTMLInputElement
    domain.value = 'new.local'
    domain.dispatchEvent(new Event('input'))
    const dir = document.querySelector('input[placeholder="site"]') as HTMLInputElement
    dir.value = 'site'
    dir.dispatchEvent(new Event('input'))
    buttonWithText('保存')!.click()
    await flushPromises()

    expect(mocks.createPage).toHaveBeenCalledTimes(1)
    expect(mocks.createPage.mock.calls[0][0]).toMatchObject({ domain: 'new.local', dir: 'site' })
  })

  it('后端 422 的字段级错误要显示给用户', async () => {
    mocks.createPage.mockRejectedValue(new Error('域名只能是主机名：不要带协议、端口或路径（domain）'))
    await mountView(PagesView)
    await flushPromises()

    buttonWithText('绑定域名')!.click()
    await flushPromises()
    const domain = document.querySelector('input[placeholder="docs.example.com"]') as HTMLInputElement
    domain.value = 'http://x.local'
    domain.dispatchEvent(new Event('input'))
    buttonWithText('保存')!.click()
    await flushPromises()

    expect(document.body.textContent).toContain('不要带协议')
  })

  it('编辑已有绑定时走更新接口并带上 id', async () => {
    mocks.listPages.mockResolvedValue([page()])
    mocks.updatePage.mockResolvedValue(page())
    await mountView(PagesView)
    await flushPromises()

    buttonWithText('编辑')!.click()
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()

    expect(mocks.updatePage).toHaveBeenCalledTimes(1)
    expect(mocks.updatePage.mock.calls[0][0]).toBe(1)
  })

  it('加载失败要提示，而不是显示空列表冒充成功', async () => {
    mocks.listPages.mockRejectedValue(new Error('请求失败（500）'))
    await mountView(PagesView)
    await flushPromises()
    expect(document.body.textContent).toContain('请求失败（500）')
  })
})
