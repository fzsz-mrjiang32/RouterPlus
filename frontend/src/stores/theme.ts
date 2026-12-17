import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { darkTheme } from 'naive-ui'

export type ThemeMode = 'light' | 'dark' | 'auto'

/** 主题设置：浅色 / 深色 / 跟随系统，存 localStorage。 */
export const useThemeStore = defineStore('theme', () => {
  const saved = (localStorage.getItem('rp_theme') as ThemeMode | null) ?? 'auto'
  const mode = ref<ThemeMode>(saved)
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false

  const isDark = computed(() => mode.value === 'dark' || (mode.value === 'auto' && systemDark))
  const theme = computed(() => (isDark.value ? darkTheme : null))

  watch(mode, (m) => {
    localStorage.setItem('rp_theme', m)
    document.documentElement.dataset.theme = isDark.value ? 'dark' : 'light'
  }, { immediate: true })

  return { mode, isDark, theme }
})
