import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../api'

/** 当前登录用户：登录态以服务端会话为准，前端只缓存用户名。 */
export const useAuthStore = defineStore('auth', () => {
  const username = ref('')
  const role = ref('')
  const avatar = ref('')
  const ready = ref(false)

  /** 登录态完全由 HttpOnly cookie 决定：直接问后端「我是谁」。 */
  async function fetchMe() {
    try {
      const me = await api.me()
      username.value = me.username
      role.value = me.role
      avatar.value = me.avatar ?? ''
      return true
    } catch {
      return false
    } finally {
      ready.value = true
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
