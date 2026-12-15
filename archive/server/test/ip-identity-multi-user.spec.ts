import { describe, expect, it } from 'vitest';
import {
  filterAndSortIpRows,
  mergeIdentityRows,
  type IpAggregateRow,
  type IpBanRow,
  type IpBindingRow,
  type IpIdentityFilter,
  type IpIdentitySort,
} from '../src/traffic/ip-identity.service';

const now = new Date('2026-12-07T12:00:00Z').getTime();
const t = (iso: string) => new Date(iso);

describe('mergeIdentityRows：多用户绑定（F10.9）', () => {
  const aggregates: IpAggregateRow[] = [{ ip: '1.2.3.4', count: 10, lastSeen: t('2026-12-07T11:00:00Z') }];
  const bindings: IpBindingRow[] = [
    { ip: '1.2.3.4', userName: 'alice', accountKey: 'acc_a', lastSeen: t('2026-12-07T09:00:00Z') },
    { ip: '1.2.3.4', userName: 'bob', accountKey: 'acc_b', lastSeen: t('2026-12-07T11:00:00Z') },
    { ip: '1.2.3.4', userName: 'carol', accountKey: 'acc_c', lastSeen: t('2026-12-07T10:00:00Z') },
  ];

  it('userName/accountKey 取最新绑定（回归不变）', () => {
    const rows = mergeIdentityRows(aggregates, bindings, [], new Map(), now);
    expect(rows[0].userName).toBe('bob');
    expect(rows[0].accountKey).toBe('acc_b');
  });

  it('users 保留全部绑定，按 lastSeen 新→旧排序', () => {
    const rows = mergeIdentityRows(aggregates, bindings, [], new Map(), now);
    expect(rows[0].users.map((u) => u.accountKey)).toEqual(['acc_b', 'acc_c', 'acc_a']);
  });

  it('时间相同优先有用户名的记录（回归不变）', () => {
    const rows = mergeIdentityRows(
      aggregates,
      [
        { ip: '1.2.3.4', userName: null, accountKey: 'acc_x', lastSeen: t('2026-12-07T11:00:00Z') },
        { ip: '1.2.3.4', userName: 'bob', accountKey: 'acc_b', lastSeen: t('2026-12-07T11:00:00Z') },
      ],
      [],
      new Map(),
      now,
    );
    expect(rows[0].userName).toBe('bob');
  });

  it('过期封禁视为未封禁（回归不变）', () => {
    const bans: IpBanRow[] = [{ ip: '1.2.3.4', expiresAt: t('2026-12-06T00:00:00Z') }];
    expect(mergeIdentityRows(aggregates, bindings, bans, new Map(), now)[0].banned).toBe(false);
  });
});

describe('filterAndSortIpRows：筛选排序（F10.3）', () => {
  const rows = mergeIdentityRows(
    [
      { ip: '10.0.0.1', count: 5, lastSeen: t('2026-12-07T10:00:00Z') },
      { ip: '10.0.0.2', count: 9, lastSeen: t('2026-12-07T11:00:00Z') },
      { ip: '10.0.0.3', count: 2, lastSeen: t('2026-12-07T09:00:00Z') },
    ],
    [
      { ip: '10.0.0.1', userName: 'alice', accountKey: 'acc_a', lastSeen: t('2026-12-07T10:00:00Z') },
      { ip: '10.0.0.2', userName: null, accountKey: null, lastSeen: t('2026-12-07T11:00:00Z') },
    ],
    [{ ip: '10.0.0.2', expiresAt: null }],
    new Map(),
    now,
    new Map([
      ['10.0.0.1', { tag: 'office', whitelisted: true }],
      ['10.0.0.2', { tag: 'suspect', whitelisted: false }],
    ]),
  );

  it('筛选可叠加：封禁 + 标签模糊', () => {
    const filter: IpIdentityFilter = { banned: true, tag: 'sus' };
    const out = filterAndSortIpRows(rows, filter, undefined);
    expect(out.length).toBe(1);
    expect(out[0].ip).toBe('10.0.0.2');
  });

  it('IP 模糊筛选', () => {
    expect(filterAndSortIpRows(rows, { ip: '0.0.1' }, undefined).map((r) => r.ip)).toEqual(['10.0.0.1']);
  });

  it('白名单 / 仅绑定筛选', () => {
    expect(filterAndSortIpRows(rows, { whitelisted: true }, undefined).map((r) => r.ip)).toEqual(['10.0.0.1']);
    const bound = filterAndSortIpRows(rows, { onlyBound: true }, undefined).map((r) => r.ip);
    expect(bound).toEqual(['10.0.0.1']);
  });

  it('排序：count / lastSeen / ip / tag 升降切换', () => {
    const sort = (field: IpIdentitySort['field'], order: IpIdentitySort['order']): string[] =>
      filterAndSortIpRows(rows, undefined, { field, order }).map((r) => r.ip);
    expect(sort('count', 'desc')).toEqual(['10.0.0.2', '10.0.0.1', '10.0.0.3']);
    expect(sort('count', 'asc')).toEqual(['10.0.0.3', '10.0.0.1', '10.0.0.2']);
    expect(sort('lastSeen', 'desc')).toEqual(['10.0.0.2', '10.0.0.1', '10.0.0.3']);
    expect(sort('ip', 'asc')).toEqual(['10.0.0.1', '10.0.0.2', '10.0.0.3']);
    expect(sort('tag', 'asc')).toEqual(['10.0.0.3', '10.0.0.1', '10.0.0.2']); // 空 tag 最前
  });

  it('不修改入参数组（纯函数）', () => {
    const snapshot = [...rows];
    filterAndSortIpRows(rows, { ip: '1' }, { field: 'ip', order: 'asc' });
    expect(rows.map((r) => r.ip)).toEqual(snapshot.map((r) => r.ip));
  });
});
