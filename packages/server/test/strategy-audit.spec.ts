import { describe, expect, it } from 'vitest';
import { auditPolicy, policyOf } from '../src/strategy/strategy-audit';
import { normalizeLookupInput } from '../src/strategy/strategy-lookup';

describe('历史策略只读排查', () => {
  it('信封 / 裸 data / 双重编码都能取出 policy', () => {
    const policy = { strategyComponents: [] };
    expect(policyOf(JSON.stringify({ status: 200, data: policy }))).toEqual(policy);
    expect(policyOf(JSON.stringify(policy))).toEqual(policy);
    expect(policyOf(JSON.stringify(JSON.stringify(policy)))).toEqual(policy);
    expect(policyOf('{ bad')).toBeNull();
  });

  it('state=1 但 componentCode 非空 → 最可疑', () => {
    const findings = auditPolicy(
      {
        strategyComponents: [
          { StrategyComponentId: 1001, appName: '微信', state: '1', componentCode: '1004,1005' },
        ],
      },
      'test',
      'ref',
    );
    expect(findings.filter((f) => f.level === 'suspicious')).toHaveLength(1);
    expect(findings[0].reason).toContain('state=2');
  });

  it('state=2 原样保留的也列出来，提示需重新生成固化', () => {
    const findings = auditPolicy(
      {
        strategyComponents: [
          { StrategyComponentId: 1001, appName: '微信', state: '2', componentCode: '1004' },
        ],
      },
      'test',
      'ref',
    );
    expect(findings).toHaveLength(1);
    expect(findings[0].level).toBe('info');
    expect(findings[0].rawState).toBe('2');
  });

  it('接口白名单越界 id 会报出来，空串只给提示', () => {
    const bad = auditPolicy({ strategyDeviceInterface: { deviceInterfaceFlagList: '1004,9999' } }, 'test', 'r');
    expect(bad.some((f) => f.level === 'suspicious' && f.codes === '9999')).toBe(true);
    const empty = auditPolicy({ strategyDeviceInterface: { deviceInterfaceFlagList: '' } }, 'test', 'r');
    expect(empty.some((f) => f.level === 'info' && f.reason.includes('全部禁用'))).toBe(true);
  });
});

describe('反查入参归一', () => {
  it('16 位设备号可用', () => {
    const r = normalizeLookupInput({ raw: 'abcdef0123456789' });
    expect(r.ok).toBe(true);
    expect(r.deviceId).toBe('ABCDEF0123456789');
  });

  it('RSA 密文 / uid / 姓名都拒绝，不发请求', () => {
    expect(normalizeLookupInput({ raw: 'A'.repeat(140) }).ok).toBe(false);
    expect(normalizeLookupInput({ raw: 'a'.repeat(32) }).ok).toBe(false);
    expect(normalizeLookupInput({ raw: '张三' }).ok).toBe(false);
  });
});
