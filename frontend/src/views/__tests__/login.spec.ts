import { beforeEach, describe, expect, it, vi } from 'vitest'
import { flushPromises } from '@vue/test-utils'

const mocks = vi.hoisted(() => ({ login: vi.fn(), me: vi.fn(), logout: vi.fn() }))
vi.mock('../../api', () => ({ api: mocks }))

import LoginView from '../LoginView.vue'
import { buttonWithText, mountView } from '../../test/mount'

describe('登录', () => {
  beforeEach(() => {
    document.body.innerHTML = ''
    mocks.login.mockReset()
    mocks.me.mockReset()
  })

  it('成功登录后跳转，并给出可见的成功提示', async () => {
    mocks.login.mockResolvedValue({ username: 'admin', role: 'admin', token: 't' })
    const { router } = await mountView(LoginView, '/login')
    const pwd = document.querySelector('input[type="password"]') as HTMLInputElement
    pwd.value = 'test-pass'
    pwd.dispatchEvent(new Event('input'))
    buttonWithText('登录')!.click()
    await flushPromises()
    expect(mocks.login).toHaveBeenCalledWith({ username: 'admin', password: 'test-pass' })
    expect(document.body.textContent).toContain('登录成功')
    expect(router.currentRoute.value.path).toBe('/dashboard')
  })

  it('失败时把后端错误原样显示给用户', async () => {
    mocks.login.mockRejectedValue(new Error('用户名或口令错误'))
    await mountView(LoginView, '/login')
    const pwd = document.querySelector('input[type="password"]') as HTMLInputElement
    pwd.value = 'wrong'
    pwd.dispatchEvent(new Event('input'))
    buttonWithText('登录')!.click()
    await flushPromises()
    expect(document.body.textContent).toContain('用户名或口令错误')
  })
})
