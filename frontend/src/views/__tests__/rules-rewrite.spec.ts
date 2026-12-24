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

const proxyRule = {
  id: 11,
  siteId: null,
  name: 'rw',
  enabled: true,
  priority: 10,
  matchMethod: 'GET',
  matchPath: '/api',
  action: 'proxy',
  target: '',
  status: 0,
  conditions: '[]',
  rewrite:
    '[{"target":"req.header","op":"set","name":"x-auth-user","value":"alice"},{"target":"req.path","op":"replacePrefix","value":"/v2"}]',
  createdAt: 0,
  updatedAt: 0,
}

describe('改写步骤编辑器（ADR 0006）', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listRules.mockResolvedValue([])
    mocks.listSites.mockResolvedValue([])
    mocks.updateRule.mockReset()
  })

  it('编辑 proxy 规则时回填改写步骤，保存时序列化（req.path 不带 name）', async () => {
    mocks.listRules.mockResolvedValue([proxyRule])
    mocks.updateRule.mockResolvedValue({ id: 11 })
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()

    buttonWithText('编辑')!.click()
    await flushPromises()

    // 步骤编号 + 每步一行：两步就两个编号
    const rows = document.querySelectorAll('.cond-row')
    expect(rows.length).toBe(2)
    const nameInputs = [...document.querySelectorAll('.cond-row input')].map(
      (el) => (el as HTMLInputElement).value,
    )
    expect(nameInputs).toContain('x-auth-user')
    expect(nameInputs).toContain('/v2')

    buttonWithText('保存')!.click()
    await flushPromises()
    expect(mocks.updateRule).toHaveBeenCalledTimes(1)
    const payload = mocks.updateRule.mock.calls[0][1]
    const rewrite = JSON.parse(payload.rewrite)
    expect(rewrite[0]).toEqual({ target: 'req.header', op: 'set', name: 'x-auth-user', value: 'alice' })
    expect(rewrite[1]).toEqual({ target: 'req.path', op: 'replacePrefix', value: '/v2' })
  })

  it('block 动作不显示改写编辑器（改写只对 proxy 生效）', async () => {
    mocks.listRules.mockResolvedValue([{ ...proxyRule, id: 12, action: 'block' }])
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()
    buttonWithText('编辑')!.click()
    await flushPromises()
    expect(document.body.textContent).not.toContain('+ 添加改写步骤')
  })
})
