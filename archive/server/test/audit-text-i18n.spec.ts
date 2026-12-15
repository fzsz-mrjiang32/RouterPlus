import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { auditActionText } from '../../web/src/utils/audit-text';
import zh from '../../web/src/i18n/zh';
import en from '../../web/src/i18n/en';

/**
 * QA 补充测试（v0.9.1 验收核查）：
 *
 * 1. audit-text.ts 引用的 auditText.* 键必须在 zh / en 双语词条中同时存在
 *    （audit-batch-text.spec.ts 用的是 t 桩，键缺失在单测里不会暴露，运行时才会）；
 * 2. 存量拦截器遗留动作名（v0.9.0 落库的 fieldName 记录）必须按 F11.1 新模板
 *    渲染为自然语言——PRD F11.1 明确点名「批量踢下线」，其 v0.9.0 存量记录
 *    action='kickSessions'、detail='{"args":{"ids":[…]}}'，不得回退裸 JSON。
 */

/** 与 vue-i18n 等价的最小 t 桩：key + 按序拼接参数 */
const t = (key: string, params?: Record<string, string | number>): string => {
  if (params === undefined) return key;
  const flat = Object.entries(params)
    .map(([k, v]) => `${k}=${v}`)
    .join(',');
  return `${key}{${flat}}`;
};

const auditTextZh = (zh as Record<string, Record<string, string>>).auditText ?? {};
const auditTextEn = (en as Record<string, Record<string, string>>).auditText ?? {};

/** 从 audit-text.ts 源码中提取全部 auditText.* 键引用 */
function referencedAuditTextKeys(): string[] {
  const source = readFileSync(new URL('../../web/src/utils/audit-text.ts', import.meta.url), 'utf8');
  const keys = new Set<string>();
  for (const match of source.matchAll(/auditText\.([A-Za-z0-9_]+)/g)) {
    keys.add(match[1]);
  }
  return [...keys].sort();
}

describe('audit-text ↔ i18n 词条一致性（QA 补测）', () => {
  it('audit-text.ts 引用的每个 auditText.* 键在 zh / en 中都存在', () => {
    const keys = referencedAuditTextKeys();
    expect(keys.length).toBeGreaterThan(30); // 防止正则失配导致空转通过
    const missingZh = keys.filter((k) => !(k in auditTextZh));
    const missingEn = keys.filter((k) => !(k in auditTextEn));
    expect(missingZh, `zh.ts 缺键: ${missingZh.join(', ')}`).toEqual([]);
    expect(missingEn, `en.ts 缺键: ${missingEn.join(', ')}`).toEqual([]);
  });

  it('zh / en 的 auditText 分组键集合完全一致（i18n 成对补键约束）', () => {
    const zhKeys = Object.keys(auditTextZh).sort();
    const enKeys = Object.keys(auditTextEn).sort();
    expect(enKeys).toEqual(zhKeys);
  });
});

describe('存量拦截器遗留动作名渲染（F11.1「覆盖同类批量动作」）', () => {
  it('批量踢下线（kickSessions）存量 {"args":{ids}} 记录渲染为自然语言，不再回退裸 JSON', () => {
    const detail = JSON.stringify({ args: { ids: ['sess-1', 'sess-2', 'sess-3'] } });
    const text = auditActionText('kickSessions', detail, t);
    expect(text).not.toContain('{"args"');
    expect(text).not.toContain('args');
    expect(text).toContain('3'); // 会话数量可读
  });

  it('批量封禁会话设备（banSessionDevices）存量 {"args":{ids}} 记录渲染为自然语言', () => {
    const detail = JSON.stringify({ args: { ids: ['sess-1', 'sess-2'] } });
    const text = auditActionText('banSessionDevices', detail, t);
    expect(text).not.toContain('{"args"');
    expect(text).not.toContain('args');
    expect(text).toContain('2');
  });

  it('既有覆盖面回归：IP 系列遗留动作名仍按批量模板渲染（不被本次补测破坏）', () => {
    const detail = JSON.stringify({ args: { ips: ['1.2.3.4', '5.6.7.8'] } });
    expect(auditActionText('banIps', detail, t)).toBe(
      'auditText.ipBanBatchList{count=2,list=1.2.3.4、5.6.7.8}',
    );
    expect(auditActionText('bannedIps', '{"args":{}}', t)).toBe('auditText.bannedIpsQuery');
  });
});
