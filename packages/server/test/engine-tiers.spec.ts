import { describe, expect, it } from 'vitest';
import {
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
