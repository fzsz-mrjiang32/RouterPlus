import { describe, expect, it } from 'vitest'
import { mount } from '@vue/test-utils'
import RequestList from '../RequestList.vue'
import type { TrafficLog } from '../../../api'

function row(over: Partial<TrafficLog> = {}): TrafficLog {
  return {
    id: 1,
    ts: 1_700_000_000,
    ip: '203.0.113.9',
    method: 'GET',
    host: 'demo.local',
    path: '/ok',
    query: '',
    status: 200,
    bytesIn: 0,
    bytesOut: 12,
    durationMs: 3,
    siteId: null,
    blocked: false,
    ua: 'curl/8',
    ruleId: null,
    ws: false,
    proxyAddr: 'http://demo.local',
    tlsVersion: '',
    cacheStatus: 'bypass',
    compressed: '',
    upstreamMs: 0,
    traceId: 'abc',
    replayedFrom: null,
    country: '',
    asn: 0,
    botScore: 0,
    ...over,
  } as TrafficLog
}

describe('流量行的地理与评分标记', () => {
  it('命中地理信息时显示国家与 ASN', () => {
    const wrapper = mount(RequestList, {
      props: { rows: [row({ country: 'CN', asn: 4134 })] },
    })
    expect(wrapper.text()).toContain('CN')
    expect(wrapper.text()).toContain('AS4134')
  })

  it('unknown 不显示任何地理标记（不拿空值冒充数据）', () => {
    const wrapper = mount(RequestList, { props: { rows: [row()] } })
    expect(wrapper.text()).not.toContain('AS')
    expect(wrapper.findAll('.chip').length).toBe(0)
  })

  it('只有高可疑评分才标记，低分不打扰用户', () => {
    const low = mount(RequestList, { props: { rows: [row({ botScore: 10 })] } })
    expect(low.text()).not.toContain('评分')

    const high = mount(RequestList, { props: { rows: [row({ botScore: 95 })] } })
    expect(high.text()).toContain('评分 95')
  })

  it('空列表给出明确空状态', () => {
    const wrapper = mount(RequestList, { props: { rows: [] } })
    expect(wrapper.text()).toContain('这个时间范围内没有流量')
  })
})
