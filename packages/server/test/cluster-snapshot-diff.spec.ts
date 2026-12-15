import { describe, expect, it } from 'vitest';
import { buildSnapshot, type ClusterSnapshot } from '../src/cluster/snapshot';
import {
  applySnapshotPatch,
  canApplyPatch,
  diffSnapshots,
  stableStringify,
  SYNC_TABLES,
} from '../src/cluster/snapshot-diff';

function snap(version: number, over: Partial<Record<string, unknown[]>> = {}): ClusterSnapshot {
  return buildSnapshot({
    config: { upstreamBase: 'https://up.example.com' },
    rules: (over.rules as unknown[]) ?? [{ id: 'r1', name: 'a' }],
    sites: (over.sites as unknown[]) ?? [{ id: 's1', name: 'site' }],
    strategies: (over.strategies as unknown[]) ?? [],
    wafRules: (over.wafRules as unknown[]) ?? [],
    bannedIps: (over.bannedIps as unknown[]) ?? [],
    pages: (over.pages as unknown[]) ?? [],
    workers: (over.workers as unknown[]) ?? [],
    configVersion: version,
    schemaVersion: '1',
  });
}

/** 按 id 排序后比较，避免 Map 重建带来的顺序差异 */
function normalize(s: ClusterSnapshot): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const table of SYNC_TABLES) {
    const rows = [...(s[table] as Array<{ id?: string }>)].sort((a, b) => String(a.id).localeCompare(String(b.id)));
    out[table] = rows;
  }
  out.config = s.config;
  out.configVersion = s.configVersion;
  return out;
}

describe('集群增量同步：diffSnapshots', () => {
  it('两版一致时返回 null（调用方回 unchanged）', () => {
    expect(diffSnapshots(snap(1), snap(1))).toBeNull();
  });

  it('新增 / 修改 / 删除 分别落到 added / updated / removed', () => {
    const base = snap(1, { rules: [{ id: 'r1', name: 'a' }, { id: 'r2', name: 'b' }] });
    const next = snap(2, { rules: [{ id: 'r1', name: 'a' }, { id: 'r2', name: 'b2' }, { id: 'r3', name: 'c' }] });
    const patch = diffSnapshots(base, next);
    expect(patch).not.toBeNull();
    expect(patch!.baseVersion).toBe(1);
    expect(patch!.configVersion).toBe(2);
    const rules = patch!.tables.rules!;
    expect(rules.added.map((r) => (r as { id: string }).id)).toEqual(['r3']);
    expect(rules.updated.map((r) => (r as { id: string }).id)).toEqual(['r2']);
    expect(rules.removed).toEqual([]);
  });

  it('删除的记录只带 id', () => {
    const base = snap(1, { rules: [{ id: 'r1' }, { id: 'r2' }] });
    const next = snap(2, { rules: [{ id: 'r1' }] });
    const patch = diffSnapshots(base, next);
    expect(patch!.tables.rules!.removed).toEqual(['r2']);
  });

  it('只有配置块变化时也产出补丁（不带表增量）', () => {
    const base = snap(1);
    const next = buildSnapshot({
      config: { upstreamBase: 'https://changed.example.com' },
      rules: [{ id: 'r1', name: 'a' }],
      sites: [{ id: 's1', name: 'site' }],
      strategies: [],
      wafRules: [],
      bannedIps: [],
      pages: [],
      workers: [],
      configVersion: 2,
      schemaVersion: '1',
    });
    const patch = diffSnapshots(base, next);
    expect(patch).not.toBeNull();
    expect(patch!.config?.upstreamBase).toBe('https://changed.example.com');
    expect(patch!.tables.rules).toBeUndefined();
  });

  it('出现无 id 记录时整体回退（返回 null 让调用方发全量）', () => {
    const base = snap(1, { rules: [{ id: 'r1' }] });
    const next = snap(2, { rules: [{ name: 'no-id' }] });
    expect(diffSnapshots(base, next)).toBeNull();
  });

  it('字段顺序不同不算变更（稳定序列化）', () => {
    const base = snap(1, { rules: [{ id: 'r1', a: 1, b: 2 }] });
    const next = snap(2, { rules: [{ b: 2, id: 'r1', a: 1 }] });
    expect(diffSnapshots(base, next)).toBeNull();
    expect(stableStringify({ a: 1, b: 2 })).toBe(stableStringify({ b: 2, a: 1 }));
  });
});

describe('集群增量同步：applySnapshotPatch', () => {
  it('补丁合并回基线后与目标快照等价', () => {
    const base = snap(1, { rules: [{ id: 'r1', name: 'a' }, { id: 'r2', name: 'b' }] });
    const next = snap(2, { rules: [{ id: 'r1', name: 'a2' }, { id: 'r3', name: 'c' }] });
    const patch = diffSnapshots(base, next)!;
    const merged = applySnapshotPatch(base, patch);
    expect(normalize(merged)).toEqual(normalize(next));
  });

  it('不修改基线快照（纯函数）', () => {
    const base = snap(1, { rules: [{ id: 'r1' }] });
    const snapshotBefore = stableStringify(base);
    applySnapshotPatch(base, diffSnapshots(base, snap(2, { rules: [{ id: 'r1' }, { id: 'r2' }] }))!);
    expect(stableStringify(base)).toBe(snapshotBefore);
  });

  it('多张表同时变更也能正确合并', () => {
    const base = snap(1, { rules: [{ id: 'r1' }], sites: [{ id: 's1' }], workers: [{ id: 'w1' }] });
    const next = snap(2, { rules: [{ id: 'r2' }], sites: [{ id: 's1' }, { id: 's2' }], workers: [] });
    const merged = applySnapshotPatch(base, diffSnapshots(base, next)!);
    expect(normalize(merged)).toEqual(normalize(next));
  });
});

describe('集群增量同步：canApplyPatch', () => {
  const patch = {
    baseVersion: 3,
    configVersion: 4,
    schemaVersion: '1',
    tables: {},
  };

  it('基线版本与 schema 都对得上才允许应用', () => {
    expect(canApplyPatch(patch, 3, '1').ok).toBe(true);
  });

  it('基线版本不符时拒绝（调用方回退全量）', () => {
    const r = canApplyPatch(patch, 2, '1');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('基线版本不符');
  });

  it('schema 不匹配时拒绝', () => {
    const r = canApplyPatch(patch, 3, '2');
    expect(r.ok).toBe(false);
    expect(r.reason).toContain('schema');
  });

  it('补丁版本未推进时拒绝（防乱序）', () => {
    expect(canApplyPatch(patch, 4, '1').ok).toBe(false);
  });
});
