import { describe, expect, it } from 'vitest';
import { filterAndSortIpRows, mergeIdentityRows, type IpAggregateRow, type IpBanRow, type IpBindingRow } from '../src/traffic/ip-identity.service';

/** F10.21 地域筛选：countries 多选 / region 叠加 / geo='' 恒不匹配（服务端内存过滤口径锁定） */
function makeRows(): ReturnType<typeof mergeIdentityRows> {
  const aggregates: IpAggregateRow[] = [
    { ip: '1.1.1.1', count: 30, lastSeen: new Date('2026-01-03T00:00:00Z') },
    { ip: '2.2.2.2', count: 20, lastSeen: new Date('2026-01-02T00:00:00Z') },
    { ip: '3.3.3.3', count: 10, lastSeen: new Date('2026-01-01T00:00:00Z') },
    { ip: '4.4.4.4', count: 5, lastSeen: new Date('2026-01-01T00:00:00Z') },
  ];
  const bindings: IpBindingRow[] = [];
  const bans: IpBanRow[] = [];
  const geo = new Map<string, string>([
    ['1.1.1.1', '中国 黑龙江 哈尔滨'],
    ['2.2.2.2', '中国 上海'],
    ['3.3.3.3', 'Singapore'],
    // 4.4.4.4 属地未知（geo=''）
  ]);
  return mergeIdentityRows(aggregates, bindings, bans, geo);
}

describe('ipIdentities 地域筛选（F10.21）', () => {
  it('countries 多选：任一命中即保留', () => {
    const rows = filterAndSortIpRows(makeRows(), { countries: ['中国', 'Singapore'] }, undefined);
    expect(rows.map((r) => r.ip).sort()).toEqual(['1.1.1.1', '2.2.2.2', '3.3.3.3']);
  });

  it('国家精确前缀：「中国 黑龙江」被 country=「中国」命中（国名粒度由数据源决定）', () => {
    const rows = filterAndSortIpRows(makeRows(), { countries: ['中国'] }, undefined);
    expect(rows.map((r) => r.ip).sort()).toEqual(['1.1.1.1', '2.2.2.2']);
  });

  it('region 单独使用：按 ` 地区` 包含匹配', () => {
    const rows = filterAndSortIpRows(makeRows(), { region: '黑龙江' }, undefined);
    expect(rows.map((r) => r.ip)).toEqual(['1.1.1.1']);
  });

  it('region 与 countries 叠加：`国家 地区` 前缀匹配', () => {
    const rows = filterAndSortIpRows(makeRows(), { countries: ['中国'], region: '上海' }, undefined);
    expect(rows.map((r) => r.ip)).toEqual(['2.2.2.2']);
    const none = filterAndSortIpRows(makeRows(), { countries: ['Singapore'], region: '上海' }, undefined);
    expect(none).toHaveLength(0);
  });

  it(`属地未知（geo 为空串）恒不匹配任何地域项（不误伤）`, () => {
    const rows = filterAndSortIpRows(makeRows(), { countries: ['中国', 'Singapore'], region: undefined }, undefined);
    expect(rows.some((r) => r.ip === '4.4.4.4')).toBe(false);
    const all = filterAndSortIpRows(makeRows(), { countries: [], region: '' }, undefined);
    expect(all.some((r) => r.ip === '4.4.4.4')).toBe(true);
  });

  it('与既有筛选叠加：封禁/标签条件与地域条件 AND', () => {
    const rows = makeRows();
    const withBan = filterAndSortIpRows(
      rows.map((r) => (r.ip === '2.2.2.2' ? { ...r, banned: true } : r)),
      { banned: true, countries: ['中国'] },
      undefined,
    );
    expect(withBan.map((r) => r.ip)).toEqual(['2.2.2.2']);
  });

  it('空筛选 = 不过滤，行为与 F10.3 一致', () => {
    const rows = filterAndSortIpRows(makeRows(), {}, undefined);
    expect(rows).toHaveLength(4);
  });
});
