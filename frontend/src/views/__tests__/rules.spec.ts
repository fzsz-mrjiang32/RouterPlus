import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  listRules: vi.fn(),
  listSites: vi.fn(),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  deleteRule: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import RulesView from '../RulesView.vue'
import { buttonWithText, mountView } from '../../test/mount'

describe('规则保存', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listRules.mockResolvedValue([])
    mocks.listSites.mockResolvedValue([])
    mocks.createRule.mockReset()
  })

  it('422 的字段级错误要显示给用户，而不是静默失败', async () => {
    mocks.createRule.mockRejectedValue(new Error('mock 响应体看起来是 JSON，但解析失败（target）'))
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()

    buttonWithText('新建规则')!.click()
    await flushPromises()
    const name = document.querySelector('input[placeholder="例如 block-admin"]') as HTMLInputElement
    name.value = 'bad mock'
    name.dispatchEvent(new Event('input'))
    buttonWithText('保存')!.click()
    await flushPromises()

    expect(mocks.createRule).toHaveBeenCalledTimes(1)
    expect(document.body.textContent).toContain('解析失败')
    expect(document.body.textContent).toContain('target')
  })
})
