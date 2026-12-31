import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../api'

/** 当前登录用户：登录态以服务端会话为准，前端只缓存用户名。 */
export const useAuthStore = defineStore('auth', () => {
  const username = ref('')
  const role = ref('')
  const avatar = ref('')
  const ready = ref(false)

  /**
   * 登录态完全由 HttpOnly cookie 决定。
   * 先打会话探测（永远 200）确认有没有会话，再决定要不要打 /me——
   * 否则每次未登录打开控制台，浏览器都会留一条红色 401（#27）。
   *
   * 返回值区分「明确未登录」(false)、「已登录」(true) 与「网络/服务失败」('error')：
   * 只有拿到明确结论才置 ready，失败时下次导航会重试，不会把有会话的用户钉在登录页（#24）。
   */
  async function fetchMe(): Promise<boolean | 'error'> {
    try {
      const probe = await api.sessionProbe()
      if (!probe.authenticated) {
        ready.value = true
        return false
      }
      const me = await api.me()
      username.value = me.username
      role.value = me.role
      avatar.value = me.avatar ?? ''
      ready.value = true
      return true
    } catch {
      return 'error'
    }
  }

  async function login(user: string, password: string) {
    const res = await api.login({ username: user, password })
    username.value = res.username
    role.value = res.role
    avatar.value = res.avatar ?? ''
    ready.value = true
  }

  async function logout() {
    try {
      await api.logout()
    } catch {
      /* 网络失败时也清掉本地展示态；cookie 由后端/浏览器过期 */
    }
    username.value = ''
    role.value = ''
    avatar.value = ''
  }

  return {
    role, username, avatar, ready, fetchMe, login, logout }
})
