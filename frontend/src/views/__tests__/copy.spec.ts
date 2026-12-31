import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'
const sources = import.meta.glob('../*.vue', { query: '?raw', import: 'default', eager: true }) as Record<string, string>
function srcOf(name: string): string {
  const key = Object.keys(sources).find((k) => k.endsWith(`/${name}`))
  return key ? sources[key] : ''
}

const mocks = vi.hoisted(() => ({
  listBans: vi.fn(),
  listApiKeys: vi.fn(),
  listPages: vi.fn(),
  listSites: vi.fn(),
  listCerts: vi.fn(),
  systemInfo: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import LoginView from '../LoginView.vue'
import BansView from '../BansView.vue'
import ApiKeysView from '../ApiKeysView.vue'
import PagesView from '../PagesView.vue'
import CertsView from '../CertsView.vue'
import RequestList from '../../components/traffic/RequestList.vue'
import { mount } from '@vue/test-utils'
import { mountView } from '../../test/mount'

describe('文案去 AI 味', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.listBans.mockResolvedValue([])
    mocks.listApiKeys.mockResolvedValue([])
    mocks.listPages.mockResolvedValue([])
    mocks.listSites.mockResolvedValue([])
    mocks.listCerts.mockResolvedValue([])
    mocks.systemInfo.mockResolvedValue({ version: 'neo-2.0.0-a17', tlsListen: '' })
  })

  it('登录副标题与封禁说明按对照表改写', async () => {
    await mountView(LoginView, '/login')
    expect(document.body.textContent).toContain('本地部署的建站控制台')
    expect(document.body.textContent).not.toContain('自托管流量控制台')

    document.body.innerHTML = ''
    await mountView(BansView, '/bans')
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('按 IP 或网段封禁；本机地址永远不封')
    expect(text).not.toContain('环回地址永远放行')
  })

  it('缓存栏不再出现 HIT / MISS / bypass 原值', () => {
    const row = {
      id: 1, ts: 1_700_000_000, ip: '1.2.3.4', method: 'GET', host: 'demo.local',
      path: '/', query: '', status: 200, bytesIn: 0, bytesOut: 12, durationMs: 3,
      siteId: null, blocked: false, ua: '', ruleId: null, ws: false, proxyAddr: '',
      tlsVersion: '', cacheStatus: 'hit', compressed: '', upstreamMs: 0, traceId: '',
      replayedFrom: null, country: '', asn: 0, botScore: 0,
    }
    const hit = mount(RequestList, { props: { rows: [row] } })
    expect(hit.text()).toContain('命中')
    expect(hit.text()).not.toContain('HIT')
    const miss = mount(RequestList, { props: { rows: [{ ...row, cacheStatus: 'miss' }] } })
    expect(miss.text()).toContain('未命中')
    expect(miss.text()).not.toContain('MISS')
    const bypass = mount(RequestList, { props: { rows: [{ ...row, cacheStatus: 'bypass' }] } })
    expect(bypass.text()).toContain('不走缓存')
    expect(bypass.text()).not.toContain('bypass')
  })

  it('API Key 权限清单去掉 WAF 并把 scope 翻成中文', async () => {
    mocks.listApiKeys.mockResolvedValue([{
      id: 1, name: 'ci', prefix: 'npk_abc', scopes: ['sites:write', 'users:read'],
      lastUsedAt: null, expiresAt: null, createdAt: 0,
    }])
    await mountView(ApiKeysView, '/api-keys')
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).not.toMatch(/waf/i)
    expect(text).toContain('站点 · 写')
    expect(text).toContain('账号 · 读')
  })

  it('Pages 与证书页按对照表改写，同时保留技术精度', async () => {
    await mountView(PagesView, '/pages')
    await flushPromises()
    const pagesText = document.body.textContent ?? ''
    expect(pagesText).toContain('用这台机器上的文件夹做网站。只响应 GET 和 HEAD，不列目录；封禁和规则先判断。')
    expect(pagesText).toContain('还没有页面。上传一个 index.html，再把它绑到域名上。')
    expect(pagesText).not.toContain('还没有 Page')

    document.body.innerHTML = ''
    await mountView(CertsView, '/sites/0/certs')
    await flushPromises()
    expect(document.body.textContent).toContain('HTTPS 用的证书，按域名自动匹配；保存后立刻生效，不用重启')

    // §7.6 保留的三句技术精度
    expect(srcOf('RulesView.vue'))
      .toContain('方法 + 路径前缀命中后执行动作；更长前缀优先，同长度按优先级升序')
    expect(srcOf('SettingsView.vue'))
      .toContain('每行一条：ip:10.0.0.0/8 或 path:/assets')
    expect(srcOf('PagesView.vue'))
      .toContain('目录不存在或没有 index.html')
  })

  it('全仓界面不含禁用词与 WAF 字样', () => {
    const files = [
      'views/LoginView.vue', 'views/DashboardView.vue', 'views/SitesView.vue',
      'views/TrafficView.vue', 'views/RulesView.vue', 'views/BansView.vue',
      'views/SettingsView.vue', 'views/ProfileView.vue', 'views/PagesView.vue',
      'views/CertsView.vue', 'views/ApiKeysView.vue', 'layouts/DefaultLayout.vue',
      'layouts/AppSidebar.vue', 'components/traffic/RequestList.vue',
    ]
    const banned = /下一版|即将支持|敬请期待|一键|智能|赋能|无缝|极致|轻松|强大|自托管流量控制台|数据库忙等|规则 \/ WAF|全局规则 \/ WAF|Under Attack 已开启|HIT|MISS|bypass|WebSocket \/ Upgrade/
    for (const f of files) {
      const text = srcOf(f.split('/').pop()!)
      expect(text, `${f} 命中禁用词`).not.toMatch(banned)
    }
    for (const f of ['SitesView.vue', 'ApiKeysView.vue']) {
      expect(srcOf(f), `${f} 不应含 WAF`).not.toMatch(/waf/i)
    }
  })
})
