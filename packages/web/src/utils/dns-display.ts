/**
 * DNS 记录展示辅助（v0.9.5 任务四：CF Workers 自定义域名识别）。
 *
 * Cloudflare Workers 自定义域名的特征：AAAA 记录 content 为占位值 `100::`（或 `100::1`）
 * 且 proxied=true（橙色云）。这类记录的 content 是 CF 内部占位符，不是真实指向，
 * 界面上应显示「Cloudflare Workers」徽标而不是原样展示 `100::`。
 *
 * 纯函数：不依赖 Vue / Element Plus，服务端单测以逐字复制方式覆盖
 * （见 packages/server/test/workers-domain.spec.ts，两处保持同步）。
 */

/** Workers 自定义域名使用的 CF 占位 content（小写比较，兼容大小写与首尾空白） */
const WORKERS_PLACEHOLDERS = new Set(['100::', '100::1']);

export interface WorkersRecordLike {
  type: string;
  content: string;
  proxied?: boolean;
}

/**
 * 是否为 Cloudflare Workers 自定义域名记录。
 * 仅 AAAA + content ∈ {100::, 100::1} + proxied=true 命中；
 * 非 proxied 的占位值（如手动加的 100:: 黑洞路由）与其它类型不受影响。
 */
export function isCfWorkersRecord(record: WorkersRecordLike | null | undefined): boolean {
  if (!record) return false;
  if (String(record.type ?? '').trim().toUpperCase() !== 'AAAA') return false;
  if (record.proxied !== true) return false;
  return WORKERS_PLACEHOLDERS.has(String(record.content ?? '').trim().toLowerCase());
}

/** 记录类型徽标配色（与旧 DnsView 一致） */
export function dnsTypeClass(type: string): string {
  const up = String(type ?? '').toUpperCase();
  if (up === 'A' || up === 'AAAA' || up === 'CNAME') return 'type--blue';
  if (up === 'MX') return 'type--purple';
  if (up === 'TXT') return 'type--gray';
  if (up === 'NS') return 'type--green';
  return 'type--default';
}

/** TTL 展示：1 = Auto，其余按天/时/分/秒 */
export function dnsTtlLabel(ttl: number, autoText: string): string {
  if (ttl === 1) return autoText;
  if (ttl % 86400 === 0) return `${ttl / 86400}d`;
  if (ttl % 3600 === 0) return `${ttl / 3600}h`;
  if (ttl % 60 === 0) return `${ttl / 60}m`;
  return `${ttl}s`;
}
