import { describe, expect, it } from 'vitest';
import { UnderAttackService } from '../src/traffic/under-attack.service';

/**
 * Under Attack 应急限流。
 * 重点锁定：关闭时零拦截、开启后按 IP 配额限流、白名单高配额、开关清空状态、有界表。
 */

function fresh(): UnderAttackService {
  const prev = process.env.RP_UNDER_ATTACK;
  delete process.env.RP_UNDER_ATTACK;
  delete process.env.RP_UNDER_ATTACK_RPM;
  const svc = new UnderAttackService();
  if (prev !== undefined) process.env.RP_UNDER_ATTACK = prev;
  return svc;
}

describe('UnderAttackService', () => {
  it('默认关闭：任何 IP 都不拦截，零副作用', () => {
    const svc = fresh();
    expect(svc.isEnabled()).toBe(false);
    for (let i = 0; i < 5000; i += 1) expect(svc.isBlocked('1.2.3.4')).toBe(false);
    expect(svc.status().blockedTotal).toBe(0);
    expect(svc.status().limitedIps).toBe(0);
  });

  it('开启后按每 IP 配额限流（默认 120/分钟）', () => {
    const svc = fresh();
    svc.setEnabled(true);
    expect(svc.isEnabled()).toBe(true);
    for (let i = 0; i < 120; i += 1) expect(svc.isBlocked('9.9.9.9')).toBe(false);
    expect(svc.isBlocked('9.9.9.9')).toBe(true); // 第 121 次超限
    expect(svc.status().blockedTotal).toBe(1);
  });

  it('不同 IP 各自独立计数', () => {
    const svc = fresh();
    svc.setEnabled(true);
    for (let i = 0; i < 120; i += 1) svc.isBlocked('a.ip');
    expect(svc.isBlocked('b.ip')).toBe(false); // 新 IP 不受 a.ip 影响
  });

  it('关闭时清空限流状态，再次开启从头计数', () => {
    const svc = fresh();
    svc.setEnabled(true);
    for (let i = 0; i < 200; i += 1) svc.isBlocked('x.ip');
    expect(svc.status().blockedTotal).toBeGreaterThan(0);
    svc.setEnabled(false);
    expect(svc.status().limitedIps).toBe(0);
    svc.setEnabled(true);
    expect(svc.status().blockedTotal).toBe(0);
    expect(svc.isBlocked('x.ip')).toBe(false); // 重新计数
  });

  it('限流表有界：海量不同 IP 不无界增长', () => {
    const svc = fresh();
    svc.setEnabled(true);
    for (let i = 0; i < 10000; i += 1) svc.isBlocked(`ip-${i}`);
    expect(svc.status().limitedIps).toBeLessThanOrEqual(4096);
  });

  it('RP_UNDER_ATTACK_RPM 可覆盖默认配额', () => {
    process.env.RP_UNDER_ATTACK_RPM = '5';
    const svc = new UnderAttackService();
    delete process.env.RP_UNDER_ATTACK_RPM;
    expect(svc.status().rpm).toBe(5);
    svc.setEnabled(true);
    for (let i = 0; i < 5; i += 1) expect(svc.isBlocked('q.ip')).toBe(false);
    expect(svc.isBlocked('q.ip')).toBe(true);
  });
});
