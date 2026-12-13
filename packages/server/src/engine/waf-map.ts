/**
 * DB WAF 数据 → engine WafConfig 载荷的纯映射（v2.0.0-a7）。
 *
 * 单独成文件的原因与 rule-map.ts 一致：
 * 1. engine.service.ts 依赖 Nest / Prisma，脚本与基准测试无法直接 import；
 * 2. 语义对照测试必须和线上下发走同一份映射，否则测的是"另一套实现"。
 *
 * 语义口径（与 NestJS BannedIpService / WafAccessService 一致）：
 * - BannedIp.method=status403 → status403；其余 → drop；
 * - BannedIp.expiresAt 过期（毫秒）→ 转成 unix 秒传给 engine（engine 再判一次过期）；
 * - IpMeta.whitelisted=true → 白名单 IP（豁免一切拦截）；
 * - WafAccessRule kind=cidr + enabled → CIDR 白/黑名单；geo 类暂不下发（数据面不做属地查询，fail-open）；
 * - wafWhitelistMode=exempt → exempt，其余 → only（安全从严）。
 */

export interface EngineWafConfig {
  banned: Array<{ ip: string; method: 'drop' | 'status403'; expires_at: number }>;
  whitelist: Array<{ ip: string }>;
  access_rules: Array<{ list: 'whitelist' | 'blacklist'; pattern: string; method: 'drop' | 'status403' }>;
  whitelist_mode: 'only' | 'exempt';
}

/** 不依赖 Prisma 生成类型的入参形状 */
export interface WafMapSource {
  banned: Array<{ ip: string; method?: string | null; expiresAt?: Date | string | number | null }>;
  whitelistedIps: string[];
  accessRules: Array<{
    list?: string | null;
    kind?: string | null;
    pattern?: string | null;
    method?: string | null;
    enabled?: boolean;
  }>;
  whitelistMode?: string | null;
}

function methodOf(raw: unknown): 'drop' | 'status403' {
  return raw === 'status403' ? 'status403' : 'drop';
}

/** expiresAt（毫秒时间戳）→ unix 秒；无过期 → 0；已过期仍下发（engine 编译时会忽略） */
function expiresAtSec(raw: WafMapSource['banned'][number]['expiresAt']): number {
  if (raw === null || raw === undefined || raw === '') return 0;
  const ms = raw instanceof Date ? raw.getTime() : typeof raw === 'number' ? raw : Date.parse(String(raw));
  return Number.isFinite(ms) ? Math.floor(ms / 1000) : 0;
}

export function toEngineWafConfig(src: WafMapSource): EngineWafConfig {
  return {
    banned: src.banned.map((b) => ({
      ip: String(b.ip ?? '').trim(),
      method: methodOf(b.method),
      expires_at: expiresAtSec(b.expiresAt),
    })).filter((b) => b.ip.length > 0),
    whitelist: src.whitelistedIps
      .map((ip) => ({ ip: String(ip).trim() }))
      .filter((e) => e.ip.length > 0),
    access_rules: src.accessRules
      .filter((r) => r.enabled !== false && String(r.kind).toLowerCase() === 'cidr')
      .map((r) => ({
        list: String(r.list).toLowerCase() === 'whitelist'
          ? ('whitelist' as const)
          : ('blacklist' as const),
        pattern: String(r.pattern ?? '').trim(),
        method: methodOf(r.method),
      }))
      .filter((r) => r.pattern.length > 0),
    whitelist_mode: src.whitelistMode === 'exempt' ? 'exempt' : 'only',
  };
}
