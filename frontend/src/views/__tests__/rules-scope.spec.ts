import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({
  listRules: vi.fn(),
  listSites: vi.fn(),
  createRule: vi.fn(),
  updateRule: vi.fn(),
  deleteRule: vi.fn(),
  reorderRules: vi.fn(),
}))
vi.mock('../../api', () => ({ api: mocks }))

import RulesView from '../RulesView.vue'
import { mountView } from '../../test/mount'

const rule = (over: Record<string, unknown> = {}) => ({
  id: 1,
  siteId: null,
  name: 'r',
  enabled: true,
  priority: 100,
  matchMethod: '*',
  matchPath: '',
  action: 'block',
  target: '',
  status: 403,
  conditions: '[]',
  createdAt: 0,
  updatedAt: 0,
  ...over,
})

function seed(rules: unknown[]) {
  mocks.listRules.mockResolvedValue(rules)
  mocks.listSites.mockResolvedValue([{ id: 1, name: '官网' }, { id: 2, name: '其他' }])
}

describe('站点作用域里的全局规则', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    for (const m of Object.values(mocks)) m.mockReset()
    mocks.reorderRules.mockResolvedValue(undefined)
  })

  it('站点作用域必须列出全局规则，否则会误以为这个站点没有规则', async () => {
    seed([
      rule({ id: 1, siteId: null, name: '全局拦截' }),
      rule({ id: 2, siteId: 1, name: '本站点规则' }),
      rule({ id: 3, siteId: 2, name: '别的站点' }),
    ])
    await mountView(RulesView, '/sites/1/rules')
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('全局拦截')
    expect(text).toContain('本站点规则')
    expect(text).not.toContain('别的站点')
  })

  it('站点作用域里全局规则标记为只读，全局作用域里不标记', async () => {
    seed([rule({ id: 1, siteId: null, name: '全局拦截' })])
    await mountView(RulesView, '/sites/1/rules')
    await flushPromises()
    expect(document.body.textContent).toContain('全局（只读）')

    document.body.innerHTML = ''
    seed([rule({ id: 1, siteId: null, name: '全局拦截' })])
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()
    expect(document.body.textContent).not.toContain('全局（只读）')
  })

  it('站点作用域里只有本站点的规则可拖动（全局规则拖了会改到所有站点）', async () => {
    seed([
      rule({ id: 1, siteId: null, name: '全局拦截' }),
      rule({ id: 2, siteId: 1, name: '本站点规则' }),
    ])
    await mountView(RulesView, '/sites/1/rules')
    await flushPromises()

    expect(document.querySelectorAll('tr[draggable="true"]').length).toBe(1)
  })

  it('全局作用域下所有规则都可以拖动', async () => {
    seed([rule({ id: 1, siteId: null, name: 'a' }), rule({ id: 2, siteId: null, name: 'b' })])
    await mountView(RulesView, '/sites/0/rules')
    await flushPromises()

    expect(document.querySelectorAll('tr[draggable="true"]').length).toBe(2)
  })

  it('不带站点作用域时列出全部规则', async () => {
    seed([
      rule({ id: 1, siteId: null, name: '全局拦截' }),
      rule({ id: 2, siteId: 1, name: '本站点规则' }),
    ])
    await mountView(RulesView, '/')
    await flushPromises()

    const text = document.body.textContent ?? ''
    expect(text).toContain('全局拦截')
    expect(text).toContain('本站点规则')
  })
})
