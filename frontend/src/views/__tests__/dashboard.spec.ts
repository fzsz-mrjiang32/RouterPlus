import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  overview: vi.fn(),
  statsSeries: vi.fn(),
  systemInfo: vi.fn(),
  listSites: vi.fn(),
  listPages: vi.fn(),
  listCerts: vi.fn(),
  siteReadiness: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import DashboardView from '../DashboardView.vue'
import { buttonWithText, mountView } from '../../test/mount'

const site = (over: Record<string, unknown> = {}) => ({
  id: 1,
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
  ...over,
})

describe('首屏概览', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.overview.mockResolvedValue({
      requests: 12, blocked: 3, errors: 1, cacheEntries: 4,
      bytesIn: 0, bytesOut: 0, activeSites: 0, activeRules: 0, activeBans: 0,
    })
    mocks.statsSeries.mockResolvedValue({
      minutes: 1440, buckets: [], cpuPercent: 3.2, memBytes: 1024, dbBusy: 0,
    })
    mocks.systemInfo.mockResolvedValue({ version: 'neo-2.0.0-a17', tlsListen: '' })
    mocks.listPages.mockResolvedValue([])
    mocks.listCerts.mockResolvedValue([])
    mocks.siteReadiness.mockResolvedValue({
      items: [{ key: 'host_unique', status: 'ok', message: 'Host 可用' }],
      sample: { lastRequestAt: null, requests24h: 0, status5xx: 0 },
    })
  })

  it('0 站点时出现空状态与「新建站点」，且不显示 CPU 使用率', async () => {
    mocks.listSites.mockResolvedValue([])
    await mountView(DashboardView, '/dashboard')
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('还没有站点')
    expect(buttonWithText('新建站点')).toBeTruthy()
    expect(buttonWithText('从静态页面开始')).toBeTruthy()
    expect(text).not.toContain('CPU 使用率')
    expect(text).not.toContain('数据库等待')
  })

  it('有站点时显示站点状态区与请求数 / 拦截数，待办条如实提示 TLS 未开启', async () => {
    mocks.listSites.mockResolvedValue([site()])
    await mountView(DashboardView, '/dashboard')
    await flushPromises()
    const text = document.body.textContent ?? ''
    expect(text).toContain('站点状态')
    expect(text).toContain('demo')
    expect(text).toContain('请求数')
    expect(text).toContain('拦截数')
    expect(text).toContain('TLS 监听未开启')
    expect(text).not.toContain('数据库忙等')
  })
})
