import { defineStore } from 'pinia';
import { computed, ref } from 'vue';

export type ThemeMode = 'light' | 'dark';
/** 底栏行为：浮动常显 / 下滑隐藏 / 完全收起（点边缘把手唤出） */
export type TabbarMode = 'float' | 'auto' | 'hidden';

const KEY_MODE = 'rp-theme';
const KEY_UI = 'rp-ui';

/** 预设主题色（第一个是默认蓝） */
export const ACCENTS: Array<{ name: string; light: string; dark: string }> = [
  { name: 'blue', light: '#2f5cf6', dark: '#6f8dff' },
  { name: 'violet', light: '#7c4dff', dark: '#a78bfa' },
  { name: 'teal', light: '#0d9488', dark: '#2dd4bf' },
  { name: 'amber', light: '#b45309', dark: '#fbbf24' },
  { name: 'rose', light: '#e11d48', dark: '#fb7185' },
];

/** 外观偏好的默认值：空 accent = 跟随模式取预设色 */
export const DEFAULT_UI_PREFS: UiPrefs = { accent: '', oled: false, tabbar: 'float' };

/** 合法 accent：空串（跟随模式）或 #rrggbb */
const ACCENT_RE = /^#[0-9a-f]{6}$/i;

export interface UiPrefs {
  accent: string;
  oled: boolean;
  tabbar: TabbarMode;
}

function hexToRgb(hex: string): [number, number, number] | null {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex.trim());
  if (!m) return null;
  const n = parseInt(m[1], 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function isTabbarMode(v: unknown): v is TabbarMode {
  return v === 'float' || v === 'auto' || v === 'hidden';
}

/**
 * 底栏显隐三态解析（纯函数，便于单测）。
 *
 * 历史 bug：旧实现是 `tabbar === 'hidden' || tabbarHidden`，hidden 模式下恒为 true，
 * 而把手点击只改 tabbarHidden，被前半段短路，导致底栏永远唤不出来。
 * 现在引入「临时唤出」tabbarRevealed（不持久化），优先级最高。
 *
 * @param tabbar 底栏模式
 * @param tabbarHidden 是否被滚动/手动收起
 * @param tabbarRevealed 是否处于「临时唤出」状态
 * @returns true = 底栏应收起（此时显示把手与边缘热区）
 */
export function resolveDockHidden(
  tabbar: 'float' | 'auto' | 'hidden',
  tabbarHidden: boolean,
  tabbarRevealed: boolean,
): boolean {
  if (tabbarRevealed) return false; // 临时唤出优先
  if (tabbar === 'float') return false; // 常显
  if (tabbar === 'hidden') return true; // 默认隐藏，但可唤出
  return tabbarHidden; // auto：跟随滚动
}

/**
 * 解析并清洗本地外观偏好（纯函数，便于单测）。
 *
 * 输入可以是 localStorage 原始字符串，也可以是已解析对象；以下情况一律回退默认值，
 * 避免旧版本脏数据（非法 tabbar 枚举、accent 写成 CSS 片段等）把界面搞坏：
 * - 非法 JSON / 空串 / null / undefined
 * - 字段缺失或类型不符
 * - tabbar 不是 'float' | 'auto' | 'hidden'
 */
export function sanitizeUiPrefs(raw: unknown): UiPrefs {
  let parsed: unknown = raw;

  if (typeof raw === 'string') {
    const text = raw.trim();
    if (!text) return { ...DEFAULT_UI_PREFS };
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      return { ...DEFAULT_UI_PREFS };
    }
  }

  if (typeof parsed !== 'object' || parsed === null) return { ...DEFAULT_UI_PREFS };

  const obj = parsed as Record<string, unknown>;
  const accent =
    typeof obj.accent === 'string' && (obj.accent === '' || ACCENT_RE.test(obj.accent)) ? obj.accent : DEFAULT_UI_PREFS.accent;
  const oled = obj.oled === true;
  const tabbar = isTabbarMode(obj.tabbar) ? obj.tabbar : DEFAULT_UI_PREFS.tabbar;

  return { accent, oled, tabbar };
}

/**
 * 主题：本地优先（刷新不闪），登录后可与服务端 theme 字段双向同步。
 * 生效方式：<html class="dark oled"> + 内联 --accent，Element Plus 暗色变量都挂在 .dark 上。
 *
 * 持久化范围（KEY_MODE + KEY_UI）：mode / accent / oled / tabbar。
 * 语言（locale）由 i18n 模块用独立的 'locale' 键持久化，二者互不干扰。
 * tabbarHidden / tabbarRevealed 属于「瞬时 UI 状态」，**不持久化**。
 */
export const useThemeStore = defineStore('theme', () => {
  const mode = ref<ThemeMode>('light');
  /** 空串 = 跟随模式自动取默认色 */
  const accent = ref('');
  const oled = ref(false);
  const tabbar = ref<TabbarMode>('float');
  /** 底栏是否被滚动或手动收起（不持久化） */
  const tabbarHidden = ref(false);
  /** 底栏是否被「临时唤出」（不持久化）；优先级高于 tabbar/tabbarHidden */
  const tabbarRevealed = ref(false);

  const accentColor = computed(() => {
    if (accent.value) return accent.value;
    const preset = ACCENTS[0];
    return mode.value === 'dark' ? preset.dark : preset.light;
  });

  function apply(): void {
    const el = document.documentElement;
    const dark = mode.value === 'dark';
    el.classList.toggle('dark', dark);
    el.classList.toggle('oled', dark && oled.value);
    el.dataset.tabbar = tabbar.value;
    el.style.colorScheme = dark ? 'dark' : 'light';

    const rgb = hexToRgb(accentColor.value);
    el.style.setProperty('--accent', accentColor.value);
    if (rgb) {
      const [r, g, b] = rgb;
      el.style.setProperty('--accent-8', `rgba(${r}, ${g}, ${b}, 0.08)`);
      el.style.setProperty('--accent-16', `rgba(${r}, ${g}, ${b}, 0.16)`);
      el.style.setProperty('--accent-24', `rgba(${r}, ${g}, ${b}, 0.24)`);
      el.style.setProperty('--accent-40', `rgba(${r}, ${g}, ${b}, 0.4)`);
    }

    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.setAttribute('content', dark ? (oled.value ? '#000000' : '#0a0e14') : '#f5f6f9');
  }

  function persist(): void {
    try {
      localStorage.setItem(KEY_MODE, mode.value);
      localStorage.setItem(KEY_UI, JSON.stringify({ accent: accent.value, oled: oled.value, tabbar: tabbar.value }));
    } catch {
      /* 隐私模式忽略 */
    }
  }

  function set(next: ThemeMode): void {
    mode.value = next;
    persist();
    apply();
  }

  function toggle(): void {
    set(mode.value === 'dark' ? 'light' : 'dark');
  }

  function setAccent(hex: string): void {
    accent.value = hex;
    persist();
    apply();
  }

  function setOled(on: boolean): void {
    oled.value = on;
    persist();
    apply();
  }

  function setTabbar(next: TabbarMode): void {
    tabbar.value = next;
    tabbarHidden.value = false;
    tabbarRevealed.value = false;
    persist();
    apply();
  }

  /** 临时唤出底栏（把手 / 底部热区点击）：优先级最高，任何模式下都应显示 */
  function revealDock(): void {
    tabbarRevealed.value = true;
    tabbarHidden.value = false;
  }

  /** 复位底栏：路由切换、选择导航项后调用 */
  function resetDock(): void {
    tabbarRevealed.value = false;
    tabbarHidden.value = false;
  }

  function init(): void {
    let savedMode: string | null = null;
    try {
      savedMode = localStorage.getItem(KEY_MODE);
      const prefs = sanitizeUiPrefs(localStorage.getItem(KEY_UI));
      accent.value = prefs.accent;
      oled.value = prefs.oled;
      tabbar.value = prefs.tabbar;
    } catch {
      /* 隐私模式下 localStorage 可能抛错：保留默认值 */
      accent.value = DEFAULT_UI_PREFS.accent;
      oled.value = DEFAULT_UI_PREFS.oled;
      tabbar.value = DEFAULT_UI_PREFS.tabbar;
    }
    if (savedMode === 'dark' || savedMode === 'light') {
      mode.value = savedMode;
    } else if (window.matchMedia?.('(prefers-color-scheme: dark)').matches) {
      mode.value = 'dark';
    }
    apply();
  }

  return {
    mode,
    accent,
    oled,
    tabbar,
    tabbarHidden,
    tabbarRevealed,
    accentColor,
    set,
    toggle,
    setAccent,
    setOled,
    setTabbar,
    revealDock,
    resetDock,
    init,
  };
});
