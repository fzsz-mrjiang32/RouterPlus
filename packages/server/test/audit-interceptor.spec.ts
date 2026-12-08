import { describe, expect, it } from 'vitest';
import { shouldAuditField } from '../src/audit/audit.interceptor';

/**
 * F11.1 审计日志批量动作自然语言化——拦截器侧根因锁定：
 * 1. 旧实现只按 fieldName 前缀匹配、不区分 query / mutation，
 *    网关页的**查询** `bannedIps` 被误记为审计，落库 `{"args":{}}`
 *    （用户看到的「bannedIps {"args":{}}」）；
 * 2. `banIps` / `unbanIps` 等已由 resolver 写结构化审计（ip.banBatch，含 IP 明细），
 *    拦截器不得再重复记一条空 args。
 */
describe('shouldAuditField（F11.1）', () => {
  it('query 一律不审计（bannedIps 是网关页查询字段名）', () => {
    expect(shouldAuditField('bannedIps', 'query')).toBe(false);
    expect(shouldAuditField('banIps', 'query')).toBe(false);
    expect(shouldAuditField('batchBanSessions', 'query')).toBe(false);
    expect(shouldAuditField('createRule', 'query')).toBe(false);
    expect(shouldAuditField('subscription', 'subscription')).toBe(false);
  });

  it('resolver 已写结构化审计的 mutation 不重复记录', () => {
    for (const field of ['banIps', 'unbanIps', 'tagIps', 'whitelistIps', 'kickSessions', 'banSessionDevices', 'exportSessionsResponses', 'setGroupRulesEnabled', 'deleteRuleGroup', 'toggleWafAccessRule']) {
      expect(shouldAuditField(field, 'mutation'), field).toBe(false);
    }
  });

  it('前缀白名单内的 mutation 仍由拦截器兜底审计', () => {
    expect(shouldAuditField('batchBanSessions', 'mutation')).toBe(true);
    expect(shouldAuditField('batchUnbanSessions', 'mutation')).toBe(true);
    expect(shouldAuditField('createRule', 'mutation')).toBe(true);
    expect(shouldAuditField('deleteSite', 'mutation')).toBe(true);
    expect(shouldAuditField('kickOtherThing', 'mutation')).toBe(true);
  });

  it('白名单外的 mutation 不记录（如 updateOtaFullUrl）', () => {
    expect(shouldAuditField('updateOtaFullUrl', 'mutation')).toBe(false);
    expect(shouldAuditField('updateConfig', 'mutation')).toBe(false);
  });
});
