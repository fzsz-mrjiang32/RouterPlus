import { describe, expect, it } from 'vitest';
import {
  ENGINE_TIERS,
  ENGINE_TIER_IDS,
  isPreviewTier,
  legacyToggleToTier,
  normalizeEngineTier,
  tierHas,
  tierToLegacyToggle,
} from '../src/engine/engine-tiers';

describe('多引擎档位注册表', () => {
  it('四个档位齐全', () => {
    expect(ENGINE_TIER_IDS).toEqual(['rust-lite', 'rust-balanced', 'rust-full', 'nest']);
  });

  it('档位按能力递进', () => {
    expect(tierHas('rust-lite', 'forward')).toBe(true);
    expect(tierHas('rust-lite', 'ruleActions')).toBe(true);
    expect(tierHas('rust-lite', 'waf')).toBe(false);
    expect(tierHas('rust-balanced', 'waf')).toBe(true);
    expect(tierHas('rust-balanced', 'worker')).toBe(false);
    expect(tierHas('rust-full', 'worker')).toBe(true);
    expect(tierHas('nest', 'worker')).toBe(true);
  });

  it('预览标记与稳定档', () => {
    expect(isPreviewTier('rust-lite')).toBe(true);
    expect(isPreviewTier('rust-full')).toBe(true);
    expect(isPreviewTier('nest')).toBe(false);
  });

  it('归一化非法值为 nest（稳定优先）', () => {
    expect(normalizeEngineTier('RUST-LITE')).toBe('rust-lite');
    expect(normalizeEngineTier('nonsense')).toBe('nest');
    expect(normalizeEngineTier(undefined)).toBe('nest');
  });

  it('旧开关与新档位双向兼容', () => {
    expect(legacyToggleToTier(true)).toBe('rust-lite');
    expect(legacyToggleToTier(false)).toBe('nest');
    expect(tierToLegacyToggle('rust-lite')).toBe(true);
    expect(tierToLegacyToggle('rust-full')).toBe(true);
    expect(tierToLegacyToggle('nest')).toBe(false);
  });
});

describe('档位「已实现能力」口径（v2.0.0-a8）', () => {
  it('规则动作：所有 Rust 档位都完整支持 5 种动作', () => {
    for (const t of ['rust-lite', 'rust-balanced', 'rust-full'] as const) {
      expect(ENGINE_TIERS[t].implemented.ruleActions.sort()).toEqual(
        ['deny', 'drop', 'mock', 'pass', 'redirect'].sort(),
      );
    }
  });

  it('请求头改写仅在 Balanced/Full 的 Rust 档位实现', () => {
    expect(ENGINE_TIERS['rust-lite'].implemented.rewriteReqHeaders).toBe(false);
    expect(ENGINE_TIERS['rust-balanced'].implemented.rewriteReqHeaders).toBe(true);
    expect(ENGINE_TIERS['rust-full'].implemented.rewriteReqHeaders).toBe(true);
  });

  it('确定性改写步骤仅在 Balanced/Full 的 Rust 档位实现', () => {
    expect(ENGINE_TIERS['rust-lite'].implemented.rewriteSteps).toBe(false);
    expect(ENGINE_TIERS['rust-balanced'].implemented.rewriteSteps).toBe(true);
    expect(ENGINE_TIERS['rust-full'].implemented.rewriteSteps).toBe(true);
  });

  it('响应头改写与请求体替换仅在 Balanced/Full 的 Rust 档位实现', () => {
    for (const key of ['rewriteReqBody', 'rewriteResHeaders'] as const) {
      expect(ENGINE_TIERS['rust-lite'].implemented[key], `lite ${key}`).toBe(false);
      expect(ENGINE_TIERS['rust-balanced'].implemented[key], `balanced ${key}`).toBe(true);
      expect(ENGINE_TIERS['rust-full'].implemented[key], `full ${key}`).toBe(true);
    }
  });

  it('尚未迁移的能力必须诚实标记为未实现（不得虚报）', () => {
    for (const t of ['rust-lite', 'rust-balanced', 'rust-full'] as const) {
      expect(ENGINE_TIERS[t].implemented.worker).toBe(false);
    }
  });

  it('nest 档位已实现全部能力', () => {
    const impl = ENGINE_TIERS.nest.implemented;
    expect(impl.rewriteSteps).toBe(true);
    expect(impl.rewriteReqBody).toBe(true);
    expect(impl.rewriteResHeaders).toBe(true);
    expect(impl.worker).toBe(true);
    expect(impl.waf).toBe(true);
  });

  it('声明的能力位不得超出已实现范围（防止再次虚报）', () => {
    for (const t of ENGINE_TIER_IDS) {
      const def = ENGINE_TIERS[t];
      if (def.capabilities.waf) expect(def.implemented.waf).toBe(true);
      if (def.capabilities.siteRouting) expect(def.implemented.siteRouting).toBe(true);
      if (def.capabilities.worker) {
        // worker 允许「标称有、尚未迁移」，但必须是 rust-full 且已由守卫兜底
        expect(t === 'rust-full' || t === 'nest').toBe(true);
      }
    }
  });
});
