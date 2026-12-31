import { defineStore } from 'pinia'
import { computed, ref, watch } from 'vue'
import { darkTheme } from 'naive-ui'
import { api } from '../api'
import { useUiStore } from './ui'

export type ThemeMode = 'light' | 'dark' | 'auto'
export type Radius = 'small' | 'medium' | 'large'

/**
 * 主题状态。
 *
 * 颜色的唯一来源是 `styles/tokens.css`：这里不写任何色值。
 * - 默认：用令牌里的品牌色（浅/深色各一套）；
 * - 用户自定义：把颜色写到 <html> 的 `--brand` 上，hover / pressed 由令牌里的
 *   color-mix 自动派生，深色模式同样生效；
 * - Naive UI 需要的具体色值，统一在运行时从计算样式读回来，避免 JS 与 CSS 各存一份。
 */
export const useThemeStore = defineStore('theme', () => {
  const root = document.documentElement
  const cssVar = (name: string) =>
    getComputedStyle(root).getPropertyValue(name).trim()

  /** 空字符串 = 跟随品牌令牌 */
  const saved = localStorage.getItem('rp_primary_v2')
  const primary = ref(saved ?? '')

  const savedMode = (localStorage.getItem('rp_theme') as ThemeMode | null) ?? 'auto'
  const mode = ref<ThemeMode>(savedMode)
  const media = window.matchMedia?.('(prefers-color-scheme: dark)')
  const systemDark = ref(media?.matches ?? false)
  // auto 模式下跟随系统切换深色（§6 #23）
  media?.addEventListener?.('change', (e: MediaQueryListEvent) => {
    systemDark.value = e.matches
  })

  const radius = ref<Radius>((localStorage.getItem('rp_radius') as Radius) || 'medium')
  const buttonSize = ref<'tiny' | 'small' | 'medium' | 'large'>(
    (localStorage.getItem('rp_button_size') as never) || 'medium',
  )

  const isDark = computed(() => mode.value === 'dark' || (mode.value === 'auto' && systemDark))
  const theme = computed(() => (isDark.value ? darkTheme : null))

  const RADIUS: Record<Radius, string> = {
    small: 'var(--r-ctl-sm)',
    medium: 'var(--r-ctl)',
    large: 'var(--r-ctl-lg)',
  }
  const CONTROL_H: Record<typeof buttonSize.value, string> = {
    tiny: 'var(--ctl-h-sm)',
    small: 'var(--ctl-h)',
    medium: 'var(--ctl-h-lg)',
    large: 'var(--ctl-h-lg)',
  }

  /** 传给 n-config-provider：只映射令牌，不新增色值 */
  const themeOverrides = computed(() => {
    // 触发对主题切换的依赖：isDark 变了要重新读一次令牌
    void isDark.value
    const brand = cssVar('--brand') || primary.value
    return {
      common: {
        primaryColor: brand,
        primaryColorHover: cssVar('--brand-hover') || brand,
        primaryColorPressed: cssVar('--brand-pressed') || brand,
        primaryColorSuppl: cssVar('--brand-hover') || brand,
        borderRadius: RADIUS[radius.value],
        borderRadiusSmall: 'var(--r-ctl-sm)',
        fontFamily: cssVar('--font'),
        fontSize: 'var(--fs-md)',
        fontWeightStrong: '600',
      },
      Card: {
        borderRadius: 'var(--r-card)',
        paddingMedium: 'var(--sp-5) var(--sp-5)',
        color: 'var(--surface)',
        borderColor: 'var(--line-soft)',
        boxShadow: 'var(--shadow-2)',
        titleFontSizeMedium: 'var(--fs-lg)',
        titleFontWeight: '600',
      },
      DataTable: {
        thColor: 'var(--field)',
        thTextColor: 'var(--muted)',
        thFontWeight: '600',
        tdColorHover: 'var(--hover)',
        borderColor: 'var(--line-soft)',
        borderRadius: 'var(--r-tile)',
        fontSizeMedium: 'var(--fs-md)',
      },
      Button: {
        borderRadiusMedium: 'var(--r-ctl)',
        heightMedium: CONTROL_H[buttonSize.value],
        fontWeight: '600',
        textColorPrimary: 'var(--brand-ink)',
        textColorHoverPrimary: 'var(--brand-ink)',
        textColorPressedPrimary: 'var(--brand-ink)',
        textColorFocusPrimary: 'var(--brand-ink)',
      },
      Input: { borderRadius: 'var(--r-ctl)', heightMedium: 'var(--ctl-h)' },
      InputNumber: { borderRadius: 'var(--r-ctl)' },
      Select: { peers: { InternalSelection: { borderRadius: 'var(--r-ctl)' } } },
      Tag: { borderRadius: 'var(--r-ctl-sm)' },
      Drawer: { color: 'var(--surface)' },
      Tooltip: { borderRadius: 'var(--r-ctl-sm)' },
      Message: { borderRadius: 'var(--r-ctl)' },
    }
  })

  /** 自定义主色：写到根节点，令牌里的派生色与 Naive 同时跟随 */
  function applyPrimary(v: string) {
    if (v) root.style.setProperty('--brand', v)
    else root.style.removeProperty('--brand')
  }

  watch(primary, (v) => {
    applyPrimary(v)
    localStorage.setItem('rp_primary_v2', v)
  }, { immediate: true })

  watch(mode, (m) => {
    localStorage.setItem('rp_theme', m)
    root.dataset.theme = isDark.value ? 'dark' : 'light'
  }, { immediate: true })

  watch(isDark, (dark) => {
    root.dataset.theme = dark ? 'dark' : 'light'
  })

  watch(radius, (v) => localStorage.setItem('rp_radius', v))
  watch(buttonSize, (v) => localStorage.setItem('rp_button_size', v))

  /** 本地 + 服务端双写：换设备、清缓存后仍能拿回外观 */
  let saveTimer: number | undefined
  watch([mode, primary, radius, buttonSize], () => {
    if (saveTimer) window.clearTimeout(saveTimer)
    saveTimer = window.setTimeout(() => {
      // viewer 只读账号不发任何 PUT（PRD P0-7）
      if (!useUiStore().canWrite) return
      const ui = {
        mode: mode.value,
        primary: primary.value,
        radius: radius.value,
        buttonSize: buttonSize.value,
      }
      api.putSettings({ ui }).catch(() => {
        /* 未登录 / 网络失败时保持本地生效，不打扰用户 */
      })
    }, 400)
  })

  /** 登录后从服务端拉一次；服务端有值才覆盖本地 */
  async function loadRemote() {
    try {
      const s = await api.getSettings()
      const ui = s.ui as
        | { mode?: ThemeMode; primary?: string; radius?: Radius; buttonSize?: typeof buttonSize.value }
        | undefined
      if (!ui) return
      if (ui.mode) mode.value = ui.mode
      // 历史版本把默认绿也存了进来：与旧默认值相同就当作「没自定义」
      if (typeof ui.primary === 'string') {
        primary.value = ui.primary === cssVar('--brand-legacy') ? '' : ui.primary
      }
      if (ui.radius) radius.value = ui.radius
      if (ui.buttonSize) buttonSize.value = ui.buttonSize
    } catch {
      /* 未登录时忽略 */
    }
  }

  /** 主题三态循环：浅色 → 深色 → 跟随系统 */
  function cycle() {
    mode.value = mode.value === 'light' ? 'dark' : mode.value === 'dark' ? 'auto' : 'light'
  }

  const themeLabel = computed(() =>
    mode.value === 'light' ? '浅色' : mode.value === 'dark' ? '深色' : '跟随系统',
  )

  return {
    mode,
    primary,
    radius,
    buttonSize,
    isDark,
    theme,
    themeOverrides,
    themeLabel,
    cycle,
    loadRemote,
  }
})