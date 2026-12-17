import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { darkTheme } from 'naive-ui'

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
  watch(radius, (v) => localStorage.setItem('rp_radius', v))
  watch(buttonSize, (v) => localStorage.setItem('rp_button_size', v))

  watch(mode, (m) => {
    localStorage.setItem('rp_theme', m)
    document.documentElement.dataset.theme = isDark.value ? 'dark' : 'light'
  }, { immediate: true })

  return { mode, primary, radius, buttonSize, isDark, theme, themeOverrides }
})
