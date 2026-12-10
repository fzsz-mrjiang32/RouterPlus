/**
 * v0.11.7：拦截原因（后端 blockReason JSON）的前端解析与文案映射。
 *
 * 后端只在「被拦截」的行上返回 blockReason（999 / IP 封禁 / WAF 名单 / 设备封禁 / drop 规则），
 * 其余行为 null。这里做容错解析 + i18n 文案，任何脏数据都退化成「未知原因」，不 throw。
 */

import { t } from '../i18n';
import type { TrafficRow } from '../types';

export type BlockSource = 'ip_banned' | 'waf_access' | 'device_banned' | 'rule_drop' | 'unknown';

export interface BlockReason {
  source: BlockSource;
  method: 'drop' | 'status403' | null;
  reason: string | null;
  ruleId: string | null;
  ruleName: string | null;
  waf: { list: string | null; kind: string | null; action: string | null; ruleId: string | null; method: string | null } | null;
  expiresAt: string | null;
  active: boolean | null;
  note: string | null;
}

const EMPTY: BlockReason = {
  source: 'unknown',
  method: null,
  reason: null,
  ruleId: null,
  ruleName: null,
  waf: null,
  expiresAt: null,
  active: null,
  note: null,
};

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}

/**
 * 解析结果缓存：列表模板里同一行会多次调用 blockReasonOf(row)，
 * 不缓存就要对同一段 JSON 反复 parse（60 行 × 3 次）。
 * key 用原始文本本身，天然随行释放，不会有跨行串味。
 */
const parseCache = new Map<string, BlockReason | null>();

/** 解析后端 blockReason JSON 文本；空 / 非法返回 null */
export function parseBlockReason(raw: string | null | undefined): BlockReason | null {
  if (!raw) return null;
  const cached = parseCache.get(raw);
  if (cached !== undefined) return cached;
  const parsed = parseBlockReasonUncached(raw);
  // 缓存上限：列表最多几百行，超过整体清空，避免长会话内存增长
  if (parseCache.size > 2000) parseCache.clear();
  parseCache.set(raw, parsed);
  return parsed;
}

function parseBlockReasonUncached(raw: string): BlockReason | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const rec = parsed as Record<string, unknown>;
    const waf = rec.waf && typeof rec.waf === 'object' && !Array.isArray(rec.waf)
      ? (rec.waf as Record<string, unknown>)
      : null;
    return {
      source: (['ip_banned', 'waf_access', 'device_banned', 'rule_drop', 'unknown'].includes(String(rec.source))
        ? String(rec.source)
        : 'unknown') as BlockSource,
      method: rec.method === 'drop' || rec.method === 'status403' ? rec.method : null,
      reason: text(rec.reason),
      ruleId: text(rec.ruleId),
      ruleName: text(rec.ruleName),
      waf: waf
        ? {
            list: text(waf.list),
            kind: text(waf.kind),
            action: text(waf.action),
            ruleId: text(waf.ruleId),
            method: text(waf.method),
          }
        : null,
      expiresAt: text(rec.expiresAt),
      active: typeof rec.active === 'boolean' ? rec.active : null,
      note: text(rec.note),
    };
  } catch {
    return null;
  }
}

/** 行上是否有拦截原因（决定要不要渲染拦截徽标） */
export function blockReasonOf(row: Pick<TrafficRow, 'blockReason'> | null | undefined): BlockReason | null {
  return parseBlockReason(row?.blockReason);
}

/** 拦截来源的中文/英文短标题 */
export function blockSourceLabel(source: BlockSource): string {
  switch (source) {
    case 'ip_banned':
      return t('block.sourceIpBanned');
    case 'waf_access':
      return t('block.sourceWaf');
    case 'device_banned':
      return t('block.sourceDeviceBanned');
    case 'rule_drop':
      return t('block.sourceRuleDrop');
    default:
      return t('block.sourceUnknown');
  }
}

/** 处置方式文案 */
export function blockMethodLabel(method: BlockReason['method']): string {
  if (method === 'status403') return t('block.method403');
  if (method === 'drop') return t('block.methodDrop');
  return t('common.none');
}

/** 一行式摘要：来源 + 原因（列表徽标 / tooltip 用） */
export function blockSummary(info: BlockReason | null): string {
  if (!info) return '';
  const parts = [blockSourceLabel(info.source)];
  if (info.reason) parts.push(info.reason);
  else if (info.ruleName) parts.push(info.ruleName);
  else if (info.waf?.list) parts.push(info.waf.list);
  if (info.active === false) parts.push(t('block.inactive'));
  return parts.join(' · ');
}

export { EMPTY as EMPTY_BLOCK_REASON };
