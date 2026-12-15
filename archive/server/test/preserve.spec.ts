import { describe, expect, it } from 'vitest';
import {
  PRESERVE_TABLES,
  buildPreservePlan,
  intersectColumns,
} from '../scripts/preserve.js';

describe('preserve 迁移计划', () => {
  it('保留真实模型名 BannedDevice，且不再出现错误的 Banned', () => {
    expect(PRESERVE_TABLES).toContain('BannedDevice');
    expect(PRESERVE_TABLES).not.toContain('Banned');
  });

  it('新增表都在保留清单中', () => {
    for (const table of ['RuleGroup', 'UserGroup', 'BannedIp', 'AuditLog']) {
      expect(PRESERVE_TABLES).toContain(table);
      expect(buildPreservePlan().map(([name]) => name)).toContain(table);
    }
  });

  it('所有清单表都在迁移计划中出现（顺序一致）', () => {
    expect(buildPreservePlan().map(([name]) => name)).toEqual(PRESERVE_TABLES);
  });

  it('列交集只保留旧表与新表共有列，并保持旧表顺序', () => {
    expect(intersectColumns(['id', 'name', 'oldOnly'], ['id', 'newOnly', 'name'])).toEqual(['id', 'name']);
    expect(intersectColumns(['c', 'a', 'b'], ['b', 'a', 'c'])).toEqual(['c', 'a', 'b']);
  });

  it('columns 选项可进一步收窄列集合', () => {
    expect(
      intersectColumns(
        ['id', 'upstreamBase', 'consolePath', 'theme'],
        ['id', 'upstreamBase', 'consolePath', 'theme'],
        { columns: ['id', 'upstreamBase', 'theme'] },
      ),
    ).toEqual(['id', 'upstreamBase', 'theme']);
  });

  it('AppConfig 完整迁移：不再用白名单收窄（OTA 设置/控制台路径/端口等全部保留）', () => {
    const entry = buildPreservePlan().find(([name]) => name === 'AppConfig');
    expect(entry).toBeDefined();
    expect(entry?.[1].columns).toBeUndefined();
  });

  it('危险列被丢弃，重复列只保留一次', () => {
    expect(intersectColumns(['id', '__proto__', 'constructor', 'id'], ['id', '__proto__', 'constructor'])).toEqual(['id']);
  });

  it('非数组输入返回空数组，不抛错', () => {
    expect(intersectColumns(null as unknown as string[], undefined as unknown as string[])).toEqual([]);
  });

  it('AuditLog 使用 30 天 cutoff 过滤', () => {
    const cutoff = Date.now() - 30 * 86400_000;
    const entry = buildPreservePlan(cutoff).find(([name]) => name === 'AuditLog');
    expect(entry).toBeDefined();
    const filter = entry?.[1].filter;
    expect(typeof filter).toBe('function');
    expect(filter?.({ createdAt: new Date(cutoff + 1000) })).toBe(true);
    expect(filter?.({ createdAt: new Date(cutoff - 1000) })).toBe(false);
  });
});
