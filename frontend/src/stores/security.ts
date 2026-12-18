import { defineStore } from 'pinia'
import { ref } from 'vue'
import { api } from '../api'

export type AttackMode = 'off' | 'challenge' | 'ratelimit'

/**
 * Under Attack 模式：只用于全局横幅（数据面是否放行由后端判定，这里不做任何拦截）。
 * 设置页保存后调用 set()，切页/刷新时由 load() 从后端同步一次。
 */
export const useSecurityStore = defineStore('security', () => {
  const mode = ref<AttackMode>('off')

  async function load() {
    try {
      const settings = await api.getSettings()
      const runtime = settings.runtime as { underAttack?: AttackMode } | undefined
      if (runtime?.underAttack) mode.value = runtime.underAttack
    } catch {
      /* 未登录 / 网络失败：保持关闭态，不影响页面 */
    }
  }

  function set(next: AttackMode) {
    mode.value = next
  }

  return { mode, load, set }
})
