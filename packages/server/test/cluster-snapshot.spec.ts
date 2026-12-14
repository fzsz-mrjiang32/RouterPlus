import { describe, expect, it } from 'vitest';
import {
  buildSnapshot,
  canApplySnapshot,
  pickSafeConfig,
  SAFE_CONFIG_FIELDS,
  type ClusterSnapshot,
  type SnapshotInput,
} from '../src/cluster/snapshot';

const baseInput: SnapshotInput = {
  config: {
    upstreamBase: 'https://up.example.com',
    otaShareCode: 'SECRET_SHARE',
    deviceLookupUrl: 'https://lookup.example.com',
  },
  rules: [{ id: 'r1' }],
  sites: [{ id: 's1' }],
  strategies: [],
  wafRules: [],
  bannedIps: [],
  pages: [],
  workers: [],
  configVersion: 5,
  schemaVersion: '1',
};

describe('集群快照：安全字段白名单', () => {
  it('只下发白名单内的配置字段', () => {
    const safe = pickSafeConfig(baseInput.config);
    expect(safe.upstreamBase).toBe('https://up.example.com');
    expect(safe.deviceLookupUrl).toBe('https://lookup.example.com');
    // 敏感字段即便传入也被丢弃
    expect('otaShareCode' in safe).toBe(false);
  });

  it('白名单外的键一律不出现在快照配置里', () => {
    const injected = { ...baseInput.config, apiKeySecret: 'x', jwtSecret: 'y', tokenHash: 'z' };
    const safe = pickSafeConfig(injected);
    for (const key of Object.keys(safe)) {
      expect(SAFE_CONFIG_FIELDS as readonly string[]).toContain(key);
    }
    expect('apiKeySecret' in safe).toBe(false);
    expect('jwtSecret' in safe).toBe(false);
    expect('tokenHash' in safe).toBe(false);
  });

  it('config 为 null 时所有白名单字段置 null，不抛错', () => {
    const safe = pickSafeConfig(null);
    expect(Object.keys(safe).length).toBe(SAFE_CONFIG_FIELDS.length);
    for (const key of SAFE_CONFIG_FIELDS) expect(safe[key]).toBeNull();
  });

  it('buildSnapshot 保留版本号与各数据表，且配置已被白名单过滤', () => {
    const snap = buildSnapshot(baseSnapshotInput());
    expect(snap.configVersion).toBe(5);
    expect(schemaValue(snap.config)).toBeUndefined();
    expect(snap.rules).toEqual([{ id: 'r1' }]);
  });
});

describe('集群快照：应用前校验', () => {
  const snap: ClusterSnapshot = buildSnapshot(baseSnapshotInput());

  it('更高版本 + schema 匹配 → 允许应用', () => {
    expect(canApplySnapshot(snap, 4, '1').ok).toBe(true);
  });

  it('版本相同也允许（幂等覆盖）', () => {
    expect(canApplySnapshot(snap, 5, '1').ok).toBe(true);
  });

  it('版本落后拒绝（防乱序）', () => {
    expect(canApplySnapshot(snapshotWithVersion(3), 5, '1').ok).toBe(false);
  });

  it('schema 版本不匹配拒绝', () => {
    expect(canApplySnapshot(snap, 0, '2').ok).toBe(false);
  });

  it('非法 configVersion 拒绝', () => {
    expect(canApplySnapshot(snapshotWithBadVersion(), 0, '1').ok).toBe(false);
  });
});

function baseSnapshotInput(): SnapshotInput {
  return { ...baseInput, config: { ...baseInput.config } };
}

function schemaValue(cfg: Record<string, unknown>): unknown {
  return cfg.schemaVersion;
}

function snapshotWithVersion(v: number): ClusterSnapshot {
  return buildSnapshot({ ...baseSnapshotInput(), configVersion: v });
}

function snapshotWithBadVersion(): ClusterSnapshot {
  return { ...buildSnapshot(baseSnapshotInput()), configVersion: Number.NaN };
}
