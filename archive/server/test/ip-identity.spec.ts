import { describe, expect, it } from 'vitest';
import {
  mergeIdentityRows,
  normalizeIpKey,
  type IpAggregateRow,
  type IpBanRow,
  type IpBindingRow,
} from '../src/traffic/ip-identity.service';

const T0 = new Date('2026-01-01T00:00:00.000Z').getTime();

function agg(ip: string, count: number, minutesAgo = 0): IpAggregateRow {
  return { ip, count, lastSeen: new Date(T0 - minutesAgo * 60_000) };
}

function bind(ip: string, userName: string | null, accountKey: string | null, minutesAgo = 0): IpBindingRow {
  return { ip, userName, accountKey, lastSeen: new Date(T0 - minutesAgo * 60_000) };
}

describe('normalizeIpKey', () => {
  it('去掉 IPv4-mapped 前缀并 trim', () => {
    expect(normalizeIpKey('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(normalizeIpKey('  10.0.0.1 ')).toBe('10.0.0.1');
    expect(normalizeIpKey(null)).toBe('');
  });
});

describe('mergeIdentityRows', () => {
  it('按请求量降序排列', () => {
    const rows = mergeIdentityRows([agg('1.1.1.1', 5), agg('2.2.2.2', 40), agg('3.3.3.3', 12)], [], [], new Map(), T0);
    expect(rows.map((r) => r.ip)).toEqual(['2.2.2.2', '3.3.3.3', '1.1.1.1']);
  });

  it('请求量相同时按最近访问降序，再按 IP 升序兜底', () => {
    const rows = mergeIdentityRows(
      [agg('9.9.9.9', 3, 1), agg('8.8.8.8', 3, 30), agg('7.7.7.7', 3, 1)],
      [],
      [],
      new Map(),
      T0,
    );
    expect(rows.map((r) => r.ip)).toEqual(['7.7.7.7', '9.9.9.9', '8.8.8.8']);
  });

  it('同一 IP 多条身份记录时取 lastSeen 最新的一条', () => {
    const rows = mergeIdentityRows(
      [agg('1.1.1.1', 10)],
      [bind('1.1.1.1', '老用户', 'acc-old', 120), bind('1.1.1.1', '新用户', 'acc-new', 3)],
      [],
      new Map(),
      T0,
    );
    expect(rows[0].userName).toBe('新用户');
    expect(rows[0].accountKey).toBe('acc-new');
  });

  it('只有 accountKey 时 userName 保持 null（前端显示「未知」+ accountKey tooltip）', () => {
    const rows = mergeIdentityRows([agg('1.1.1.1', 2)], [bind('1.1.1.1', null, 'uid-42')], [], new Map(), T0);
    expect(rows[0].userName).toBeNull();
    expect(rows[0].accountKey).toBe('uid-42');
  });

  it('未绑定的 IP 两个身份字段都为 null', () => {
    const rows = mergeIdentityRows([agg('1.1.1.1', 2)], [], [], new Map(), T0);
    expect(rows[0].userName).toBeNull();
    expect(rows[0].accountKey).toBeNull();
  });

  it('永久封禁标记为 banned', () => {
    const bans: IpBanRow[] = [{ ip: '1.1.1.1', expiresAt: null }];
    const rows = mergeIdentityRows([agg('1.1.1.1', 2)], [], bans, new Map(), T0);
    expect(rows[0].banned).toBe(true);
    expect(rows[0].banExpiresAt).toBeNull();
  });

  it('封禁已过期视为未封禁', () => {
    const bans: IpBanRow[] = [{ ip: '1.1.1.1', expiresAt: new Date(T0 - 1000) }];
    const rows = mergeIdentityRows([agg('1.1.1.1', 2)], [], bans, new Map(), T0);
    expect(rows[0].banned).toBe(false);
    expect(rows[0].banExpiresAt).toBeNull();
  });

  it('归属地取自 map，缺失为空串', () => {
    const geo = new Map([['1.1.1.1', '中国 广东 深圳']]);
    const rows = mergeIdentityRows([agg('1.1.1.1', 1), agg('2.2.2.2', 1)], [], [], geo, T0);
    const byIp = new Map(rows.map((r) => [r.ip, r.geo]));
    expect(byIp.get('1.1.1.1')).toBe('中国 广东 深圳');
    expect(byIp.get('2.2.2.2')).toBe('');
  });

  it('空 IP 的行被丢弃', () => {
    const rows = mergeIdentityRows([agg('', 5), agg('1.1.1.1', 1)], [], [], new Map(), T0);
    expect(rows).toHaveLength(1);
  });
});
