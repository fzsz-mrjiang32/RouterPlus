import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  listLogs: vi.fn(),
  wsSessions: vi.fn(),
  trafficDetail: vi.fn(),
  createBan: vi.fn(),
  replayTraffic: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import TrafficView from '../TrafficView.vue'
import { mountView } from '../../test/mount'

function button(text: string): HTMLButtonElement | undefined {
  return [...document.querySelectorAll('button')].find((b) => b.textContent?.trim() === text) as
    | HTMLButtonElement
    | undefined
}

describe('流量筛选', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listLogs.mockResolvedValue([])
    mocks.wsSessions.mockResolvedValue([])
    mocks.listLogs.mockClear()
  })

  it('弹窗里添加条件后提交，参数与胶囊都正确', async () => {
    await mountView(TrafficView, '/traffic')
    await flushPromises()

    button('筛选')!.click()
    await flushPromises()
    // 选字段 → 填值 → 添加
    button('Host')!.click()
    await flushPromises()
    const input = document.querySelector('input[placeholder="demo.local"]') as HTMLInputElement
    input.value = 'demo.local'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    button('添加')!.click()
    await flushPromises()
    button('应用')!.click()
    await flushPromises()

    expect(mocks.listLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ host: 'demo.local' }),
    )
    expect(document.body.textContent).toContain('Host')
    expect(document.body.textContent).toContain('demo.local')
  })

  it('关键词搜索只按路径查询', async () => {
    await mountView(TrafficView, '/traffic')
    await flushPromises()
    const keyword = document.querySelector('input[placeholder="按路径搜索，回车查询"]') as HTMLInputElement
    keyword.value = '/api'
    keyword.dispatchEvent(new Event('input'))
    await flushPromises()
    button('查询')!.click()
    await flushPromises()
    expect(mocks.listLogs).toHaveBeenLastCalledWith(expect.objectContaining({ path: '/api' }))
  })
})
