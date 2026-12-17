import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { darkTheme } from 'naive-ui'
import { api } from '../api'

export type ThemeMode = 'light' | 'dark' | 'auto'
export type Radius = 'small' | 'medium' | 'large'

/** 主题设置：浅色 / 深色 / 跟随系统，存 localStorage。 */
export const useThemeStore = defineStore('theme', () => {
  const saved = (localStorage.getItem('rp_theme') as ThemeMode | null) ?? 'auto'
  const mode = ref<ThemeMode>(saved)
  const systemDark = window.matchMedia?.('(prefers-color-scheme: dark)').matches ?? false

  const primary = ref(localStorage.getItem('rp_primary') ?? '#18a058')
  const radius = ref<Radius>((localStorage.getItem('rp_radius') as Radius) || 'medium')
  const buttonSize = ref<'tiny' | 'small' | 'medium' | 'large'>((localStorage.getItem('rp_button_size') as never) || 'medium')

  const isDark = computed(() => mode.value === 'dark' || (mode.value === 'auto' && systemDark))
  const theme = computed(() => (isDark.value ? darkTheme : null))

  const RADIUS: Record<Radius, string> = { small: '4px', medium: '8px', large: '14px' }
  /** 传给 n-config-provider 的 themeOverrides：主色 / 圆角 / 按钮尺寸一起生效 */
  const themeOverrides = computed(() => ({
    common: {
      primaryColor: primary.value,
      primaryColorHover: primary.value,
      primaryColorPressed: primary.value,
      borderRadius: RADIUS[radius.value],
    },
    Button: { heightMedium: buttonSize.value === 'large' ? '42px' : buttonSize.value === 'tiny' ? '22px' : undefined },
  }))

  watch(primary, (v) => {
    localStorage.setItem('rp_primary', v)
    document.documentElement.style.setProperty('--rp-primary', v)
  }, { immediate: true })

  /** 本地 + 服务端双写：换了设备、清了缓存，登录后仍能拿回自己的外观 */
  let saveTimer: number | undefined
  function persist() {
    localStorage.setItem('rp_theme', mode.value)
    if (saveTimer) window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => {
      const ui = { mode: mode.value, primary: primary.value, radius: radius.value, buttonSize: buttonSize.value }
      api.putSettings({ ui }).catch(() => {
        /* 未登录/网络失败时保持本地生效，不打扰用户 */
      })
    }, 400)
  }
  watch([mode, primary, radius, buttonSize], persist)

  /** 登录后从服务端拉一次；服务端有值才覆盖本地 */
  async function loadRemote() {
    try {
      const s = await api.getSettings()
      const ui = (s as any)?.ui
      if (!ui) return
      if (ui.mode) mode.value = ui.mode
      if (ui.primary) primary.value = ui.primary
      if (ui.radius) radius.value = ui.radius
      if (ui.buttonSize) buttonSize.value = ui.buttonSize
    } catch {
      /* 未登录时忽略 */
    }
  }
  watch(radius, (v) => localStorage.setItem('rp_radius', v))
  watch(buttonSize, (v) => localStorage.setItem('rp_button_size', v))

  watch(mode, (m) => {
    localStorage.setItem('rp_theme', m)
    document.documentElement.dataset.theme = isDark.value ? 'dark' : 'light'
  }, { immediate: true })

  return { mode, primary, radius, buttonSize, isDark, theme, themeOverrides, loadRemote }
})
