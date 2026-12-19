import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  listBans: vi.fn(),
  createBan: vi.fn(),
  deleteBan: vi.fn(),
  checkBan: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import BansView from '../BansView.vue'
import { buttonWithText, mountView } from '../../test/mount'

describe('封禁', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listBans.mockReset()
    mocks.createBan.mockReset()
    mocks.deleteBan.mockReset()
    mocks.listBans.mockResolvedValue([
      {
        id: 1,
        target: '203.0.113.9/32',
        reason: '测试',
        source: 'manual',
        method: 'status403',
        hits: 0,
        createdAt: 0,
        expiresAt: null,
      },
    ])
  })

  it('新增封禁会提交目标并给出成功提示', async () => {
    mocks.createBan.mockResolvedValue({})
    await mountView(BansView, '/bans')
    await flushPromises()
    buttonWithText('新建封禁')!.click()
    await flushPromises()
    const target = document.querySelector('input[placeholder="203.0.113.9 或 10.0.0.0/24"]') as HTMLInputElement
    target.value = '203.0.113.9'
    target.dispatchEvent(new Event('input'))
    await flushPromises()
    buttonWithText('封禁')!.click()
    await flushPromises()
    expect(mocks.createBan).toHaveBeenCalledWith(
      expect.objectContaining({ target: '203.0.113.9' }),
    )
    expect(document.body.textContent).toContain('已封禁')
  })

  it('解封需要确认，确认后调用删除接口', async () => {
    mocks.deleteBan.mockResolvedValue(undefined)
    await mountView(BansView, '/bans')
    await flushPromises()
    buttonWithText('解封')!.click()
    await flushPromises()
    // 对话框里的确认按钮
    const confirm = [...document.querySelectorAll('button')]
      .filter((b) => b.textContent?.trim() === '解封')
      .pop() as HTMLButtonElement
    confirm.click()
    await flushPromises()
    expect(mocks.deleteBan).toHaveBeenCalledWith(1)
    expect(document.body.textContent).toContain('已解封')
  })
})
