import { describe, expect, it } from 'vitest';

/**
 * 底栏显隐三态状态机 + 外观偏好清洗的回归测试。
 *
 * 注意：`resolveDockHidden` / `sanitizeUiPrefs` 的实现是从
 * `packages/web/src/stores/theme.ts` **逐字复制**过来的。
 * 之所以复制而不是直接 import：该模块依赖 pinia / vue 运行时，
 * 在 server 包的 vitest 环境下引入会把整个前端运行时拖进单测；
 * 这两个函数本身是纯函数，复制成本远低于引入依赖的成本。
 * 修改时请两边**保持同步**（theme.ts 的导出签名不变）。
 */

type TabbarMode = 'float' | 'auto' | 'hidden';

interface UiPrefs {
  accent: string;
  oled: boolean;
  tabbar: TabbarMode;
}

const DEFAULT_UI_PREFS: UiPrefs = { accent: '', oled: false, tabbar: 'float' };
const ACCENT_RE = /^#[0-9a-f]{6}$/i;

function isTabbarMode(v: unknown): v is TabbarMode {
  return v === 'float' || v === 'auto' || v === 'hidden';
}

/** 与 web/src/stores/theme.ts 保持同步 */
function resolveDockHidden(tabbar: 'float' | 'auto' | 'hidden', tabbarHidden: boolean, tabbarRevealed: boolean): boolean {
  if (tabbarRevealed) return false; // 临时唤出优先
  if (tabbar === 'float') return false; // 常显
  if (tabbar === 'hidden') return true; // 默认隐藏，但可唤出
  return tabbarHidden; // auto：跟随滚动
}

/** 与 web/src/stores/theme.ts 保持同步 */
function sanitizeUiPrefs(raw: unknown): UiPrefs {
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
    typeof obj.accent === 'string' && (obj.accent === '' || ACCENT_RE.test(obj.accent))
      ? obj.accent
      : DEFAULT_UI_PREFS.accent;
  const oled = obj.oled === true;
  const tabbar = isTabbarMode(obj.tabbar) ? obj.tabbar : DEFAULT_UI_PREFS.tabbar;

  return { accent, oled, tabbar };
}

describe('resolveDockHidden：3 模式 × 2(收起) × 2(唤出) = 12 种组合', () => {
  const modes: TabbarMode[] = ['float', 'auto', 'hidden'];
  const flags: boolean[] = [false, true];

  it('float 模式永远常显（任何收起/唤出状态都不影响）', () => {
    for (const hidden of flags) {
      for (const revealed of flags) {
        expect(resolveDockHidden('float', hidden, revealed)).toBe(false);
      }
    }
  });

  it('hidden 模式默认收起，但「临时唤出」必须能唤出（旧 bug 的核心回归点）', () => {
    expect(resolveDockHidden('hidden', false, false)).toBe(true);
    expect(resolveDockHidden('hidden', true, false)).toBe(true);
    // 核心断言：hidden + 未滚动收起 + 已唤出 → 必须显示
    expect(resolveDockHidden('hidden', false, true)).toBe(false);
    expect(resolveDockHidden('hidden', true, true)).toBe(false);
  });

  it('auto 模式跟随滚动，唤出后同样优先显示', () => {
    expect(resolveDockHidden('auto', false, false)).toBe(false);
    expect(resolveDockHidden('auto', true, false)).toBe(true);
    expect(resolveDockHidden('auto', false, true)).toBe(false);
    expect(resolveDockHidden('auto', true, true)).toBe(false);
  });

  it('穷举 12 种组合，逐项断言', () => {
    const table: Array<{ tabbar: TabbarMode; hidden: boolean; revealed: boolean; expected: boolean }> = [];
    for (const tabbar of modes) {
      for (const hidden of flags) {
        for (const revealed of flags) {
          let expected: boolean;
          if (revealed) expected = false;
          else if (tabbar === 'float') expected = false;
          else if (tabbar === 'hidden') expected = true;
          else expected = hidden;
          table.push({ tabbar, hidden, revealed, expected });
        }
      }
    }
    expect(table).toHaveLength(12);
    for (const row of table) {
      expect(
        resolveDockHidden(row.tabbar, row.hidden, row.revealed),
        `${row.tabbar}/hidden=${row.hidden}/revealed=${row.revealed}`,
      ).toBe(row.expected);
    }
  });
});

describe('sanitizeUiPrefs：脏数据一律回退默认', () => {
  it('null / undefined / 空串 → 默认值', () => {
    expect(sanitizeUiPrefs(null)).toEqual(DEFAULT_UI_PREFS);
    expect(sanitizeUiPrefs(undefined)).toEqual(DEFAULT_UI_PREFS);
    expect(sanitizeUiPrefs('')).toEqual(DEFAULT_UI_PREFS);
    expect(sanitizeUiPrefs('   ')).toEqual(DEFAULT_UI_PREFS);
  });

  it('空对象 `{}` → 缺字段回退默认', () => {
    expect(sanitizeUiPrefs('{}')).toEqual({ accent: '', oled: false, tabbar: 'float' });
  });

  it('tabbar 非枚举值 → 回退 float（脏数据不能把底栏设成隐藏）', () => {
    expect(sanitizeUiPrefs('{"tabbar":"xxx"}')).toEqual({ accent: '', oled: false, tabbar: 'float' });
    expect(sanitizeUiPrefs('{"tabbar":null}')).toEqual({ accent: '', oled: false, tabbar: 'float' });
    expect(sanitizeUiPrefs('{"tabbar":1}')).toEqual({ accent: '', oled: false, tabbar: 'float' });
  });

  it('损坏字符串（非法 JSON）→ 默认值，不抛异常', () => {
    expect(sanitizeUiPrefs('{not-json')).toEqual(DEFAULT_UI_PREFS);
    expect(sanitizeUiPrefs('{"accent":')).toEqual(DEFAULT_UI_PREFS);
  });

  it('合法值原样保留', () => {
    expect(sanitizeUiPrefs('{"accent":"#12Ab34","oled":true,"tabbar":"hidden"}')).toEqual({
      accent: '#12Ab34',
      oled: true,
      tabbar: 'hidden',
    });
    expect(sanitizeUiPrefs({ accent: '#000000', oled: false, tabbar: 'auto' })).toEqual({
      accent: '#000000',
      oled: false,
      tabbar: 'auto',
    });
  });

  it('accent 非法（非 hex / 注入片段）→ 回退空串（跟随模式预设色）', () => {
    expect(sanitizeUiPrefs('{"accent":"red;}body{display:none"}').accent).toBe('');
    expect(sanitizeUiPrefs('{"accent":123}').accent).toBe('');
  });

  it('oled 非布尔 → false（不做真值隐式转换）', () => {
    expect(sanitizeUiPrefs('{"oled":"true"}').oled).toBe(false);
    expect(sanitizeUiPrefs('{"oled":1}').oled).toBe(false);
  });
});
