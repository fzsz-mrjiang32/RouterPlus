/**
 * WAF 控制面映射回归（v2.0.0-a7）。
 *
 * 钉住 DB → engine WAF 载荷的语义：
 *   1. IP 封禁 method 归一化（status403 / 其余 drop）、expiresAt ms → unix 秒；
 *   2. 白名单 IP（IpMeta.whitelisted）单独成组；
 *   3. 仅下发 enabled 的 cidr 类访问规则（geo 依赖归属库，数据面不执行）；
 *   4. 白名单语义 only/exempt 透传。
 */
import { describe, expect, it } from 'vitest';
import { toEngineWafConfig } from '../src/engine/waf-map';

describe('toEngineWafConfig', () => {
  it('封禁 method 归一化 + expiresAt 毫秒→秒', () => {
    const cfg = toEngineWafConfig({
      banned: [
        { ip: '1.2.3.4', method: 'status403', expiresAt: 1_700_000_000_123 },
        { ip: '5.6.7.8', method: 'weird', expiresAt: null },
        { ip: '  ', method: 'drop', expiresAt: null },
      ],
      whitelistedIps: [],
      accessRules: [],
      whitelistMode: 'only',
    });
    expect(cfg.banned).toEqual([
      { ip: '1.2.3.4', method: 'status403', expires_at: 1_700_000_000 },
      { ip: '5.6.7.8', method: 'drop', expires_at: 0 },
    ]);
    expect(cfg.whitelist_mode).toBe('only');
  });

  it('仅下发启用的 cidr 访问规则，geo / 禁用规则过滤', () => {
    const cfg = toEngineWafConfig({
      banned: [],
      whitelistedIps: ['10.0.0.1', '  '],
      accessRules: [
        { list: 'whitelist', kind: 'cidr', pattern: '203.0.113.0/24', method: 'drop', enabled: true },
        { list: 'blacklist', kind: 'cidr', pattern: '10.0.0.0/8', method: 'status403', enabled: true },
        { list: 'blacklist', kind: 'geo', pattern: '', method: 'drop', enabled: true },
        { list: 'blacklist', kind: 'cidr', pattern: '1.1.1.0/24', method: 'drop', enabled: false },
      ],
      whitelistMode: 'exempt',
    });
    expect(cfg.whitelist).toEqual([{ ip: '10.0.0.1' }]);
    expect(cfg.access_rules).toEqual([
      { list: 'whitelist', pattern: '203.0.113.0/24', method: 'drop' },
      { list: 'blacklist', pattern: '10.0.0.0/8', method: 'status403' },
    ]);
    expect(cfg.whitelist_mode).toBe('exempt');
  });
});
