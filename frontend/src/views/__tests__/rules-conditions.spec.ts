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

describe('规则条件编辑器', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.listRules.mockResolvedValue([])
    mocks.listSites.mockResolvedValue([])
    mocks.createRule.mockReset()
  })

  it('七种条件类型都能选', async () => {
    const { wrapper } = await mountView(RulesView, '/sites/0/rules')
    await flushPromises()
    buttonWithText('新建规则')!.click()
    await flushPromises()
    buttonWithText('+ 添加条件')!.click()
    await flushPromises()

    // 条件行的下拉必须给出全部七种类型（jsdom 里下拉面板不可靠，直接读组件的 options）
    const selects = wrapper.findAllComponents({ name: 'Select' })
    const kindSelect = selects.find((s) => {
      const options = (s.props('options') ?? []) as Array<{ value: string }>
      return options.some((o) => o.value === 'bot_score')
    })
    expect(kindSelect, '条件类型下拉应包含 bot_score').toBeTruthy()
    const values = ((kindSelect!.props('options') ?? []) as Array<{ value: string }>).map((o) => o.value)
    expect(values.sort()).toEqual(
      ['asn', 'bot_score', 'country', 'ip', 'path', 'query', 'ua'].sort(),
    )
  })

  it('保存时把条件序列化成 [{kind,value}]，空值条件被丢弃', async () => {
    mocks.createRule.mockResolvedValue({ id: 1 })
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()

    buttonWithText('新建规则')!.click()
    await flushPromises()
    buttonWithText('+ 添加条件')!.click()
    await flushPromises()

    const value = document.querySelector('.cond-row input') as HTMLInputElement
    value.value = 'sqlmap'
    value.dispatchEvent(new Event('input'))
    // 再加一条空条件：不应被写进 payload
    buttonWithText('+ 添加条件')!.click()
    await flushPromises()

    buttonWithText('保存')!.click()
    await flushPromises()

    expect(mocks.createRule).toHaveBeenCalledTimes(1)
    const payload = mocks.createRule.mock.calls[0][0]
    const conditions = JSON.parse(payload.conditions)
    expect(conditions).toHaveLength(1)
    expect(conditions[0]).toEqual({ kind: 'ua', value: 'sqlmap' })
  })

  it('编辑已有规则时把 conditions 回填成可编辑的行', async () => {
    mocks.listRules.mockResolvedValue([
      {
        id: 7,
        siteId: null,
        name: 'geo',
        enabled: true,
        priority: 10,
        matchMethod: '*',
        matchPath: '',
        action: 'block',
        target: '',
        status: 403,
        conditions: '[{"kind":"country","value":"CN"},{"kind":"bot_score","value":"70"}]',
        createdAt: 0,
        updatedAt: 0,
      },
    ])
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()

    buttonWithText('编辑')!.click()
    await flushPromises()

    const rows = document.querySelectorAll('.cond-row')
    expect(rows.length).toBe(2)
    const values = [...document.querySelectorAll('.cond-row input')].map(
      (el) => (el as HTMLInputElement).value,
    )
    expect(values).toContain('CN')
    expect(values).toContain('70')
  })

  it('条件列表在表格里可读，解析失败时显示为空而不是抛错', async () => {
    mocks.listRules.mockResolvedValue([
      {
        id: 8,
        siteId: null,
        name: 'broken',
        enabled: true,
        priority: 10,
        matchMethod: '*',
        matchPath: '',
        action: 'block',
        target: '',
        status: 403,
        conditions: 'not-json',
        createdAt: 0,
        updatedAt: 0,
      },
    ])
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()
    expect(document.body.textContent).toContain('broken')
    expect(document.body.textContent).toContain('—')
  })

  it('删除条件后保存不再带上它', async () => {
    mocks.listRules.mockResolvedValue([
      {
        id: 9,
        siteId: null,
        name: 'two',
        enabled: true,
        priority: 10,
        matchMethod: '*',
        matchPath: '',
        action: 'block',
        target: '',
        status: 403,
        conditions: '[{"kind":"ua","value":"a"},{"kind":"ua","value":"b"}]',
        createdAt: 0,
        updatedAt: 0,
      },
    ])
    mocks.updateRule.mockResolvedValue({ id: 9 })
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()

    buttonWithText('编辑')!.click()
    await flushPromises()
    const removes = [...document.querySelectorAll('.cond-row button')].filter(
      (b) => b.textContent?.trim() === '删除',
    )
    ;(removes[0] as HTMLButtonElement).click()
    await flushPromises()
    buttonWithText('保存')!.click()
    await flushPromises()

    const payload = mocks.updateRule.mock.calls[0][1]
    expect(JSON.parse(payload.conditions)).toEqual([{ kind: 'ua', value: 'b' }])
  })
})
