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
import { buttonWithText, mountView } from '../../test/mount'

describe('流量筛选', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listLogs.mockResolvedValue([])
    mocks.wsSessions.mockResolvedValue([])
    mocks.listLogs.mockClear()
  })

  it('筛选条件会作为参数提交，并在页面上回显', async () => {
    await mountView(TrafficView, '/traffic')
    await flushPromises()

    buttonWithText('筛选')!.click()
    await flushPromises()
    const host = document.querySelector('input[placeholder="包含，例如 demo.local"]') as HTMLInputElement
    host.value = 'demo.local'
    host.dispatchEvent(new Event('input'))
    buttonWithText('应用筛选')!.click()
    await flushPromises()

    expect(mocks.listLogs).toHaveBeenLastCalledWith(
      expect.objectContaining({ host: 'demo.local' }),
    )
    expect(document.body.textContent).toContain('Host~demo.local')
  })
})
