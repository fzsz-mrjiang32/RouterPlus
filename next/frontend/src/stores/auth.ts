import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../api'
import { tokenStore } from '../api/client'

/** 当前登录用户：登录态以服务端会话为准，前端只缓存用户名。 */
export const useAuthStore = defineStore('auth', () => {
  const username = ref('')
  const ready = ref(false)

  async function fetchMe() {
    if (!tokenStore.get()) {
      ready.value = true
      return false
    }
    try {
      const me = await api.me()
      username.value = me.username
      return true
    } catch {
      tokenStore.clear()
      return false
    } finally {
      ready.value = true
    }
  }

  async function login(user: string, password: string) {
    const res = await api.login({ username: user, password })
    username.value = res.username
    ready.value = true
  }

  async function logout() {
    try {
      await api.logout()
    } catch {
      tokenStore.clear()
    }
    username.value = ''
  }

  return { username, ready, fetchMe, login, logout }
})
