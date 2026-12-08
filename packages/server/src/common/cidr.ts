/**
 * CIDR 解析与匹配（F10.22）：零依赖 IPv4/IPv6 双栈 bigint 掩码比对。
 *
 * 唯一入口约定（共享知识 G.13）：WAF 访问控制、可信代理白名单等所有 CIDR
 * 判定一律走本模块，禁止内联第二份 bigint 解析。
 *
 * 边界语义（架构 A.18 拍板）：
 * - /0 命中该 family 全部地址；/32（v4）/ /128（v6）精确单 IP；
 * - 重叠段按「列表内任一命中即命中」处理，不做最长前缀合并；
 * - host 位非零（如 10.0.0.1/8）解析时按 base 掩码归一（等价 10.0.0.0/8）；
 * - IPv4-mapped（::ffff:1.2.3.4）按裸 IPv4 归一；
 * - 非法输入返回 null / false，绝不 throw。
 */

/** 去掉 ::ffff: 前缀，返回裸 IPv4（供各消费方统一口径） */
export function stripMappedIpv4(raw: string): string {
  return raw.replace(/^::ffff:/i, '');
}

/** IPv4 点分十进制 → bigint；非法返回 null */
export function ipv4ToBigInt(ip: string): bigint | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let out = 0n;
  for (const p of parts) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    out = (out << 8n) | BigInt(n);
  }
  return out;
}

/** IPv6（含 :: 缩写与 IPv4-mapped）→ bigint；非法返回 null */
export function ipv6ToBigInt(ip: string): bigint | null {
  // 仅当剥离 ::ffff: 后是裸 IPv4 点分十进制才做映射归一（裸 v4 / ::ffff:v4 → v4 数值）；
  // 其余（如 ::ffff:0:0 这类 v6 文本）保留原文走 :: 展开，避免误剥成残缺分组
  const stripped = stripMappedIpv4(ip);
  const s = /^\d+\.\d+\.\d+\.\d+$/.test(stripped) ? stripped : ip;
  if (/^\d+\.\d+\.\d+\.\d+$/.test(s)) {
    return ipv4ToBigInt(s); // 映射段按裸 IPv4 精确值
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  // 空段（如 '::' 的两侧、'fc00::' 的尾段）解析为空分组，避免被当成非法组
  const parseGroups = (part: string): Array<number | null> =>
    part === '' ? [] : part.split(':').map((g) => (/^[0-9a-fA-F]{1,4}$/.test(g) ? parseInt(g, 16) : null));
  const head = parseGroups(halves[0] ?? '');
  const tail = parseGroups(halves[1] ?? '');
  if (head.some((g) => g === null) || tail.some((g) => g === null)) return null;
  const groups = [...head];
  if (halves.length === 2) {
    while (groups.length + tail.length < 8) groups.push(0);
  }
  groups.push(...tail);
  if (groups.length !== 8) return null;
  let out = 0n;
  for (const g of groups) out = (out << 16n) | BigInt(g as number);
  return out;
}

/** 解析后的 CIDR 结构（base 已按掩码归一） */
export interface Cidr {
  base: bigint;
  bits: number;
  family: 4 | 6;
}

/**
 * 解析 CIDR 文本（纯 IP 也按 /32（v4）或 /128（v6）单地址处理）。
 * 非法输入返回 null，不 throw。
 */
export function parseCidr(text: string | null | undefined): Cidr | null {
  const entry = typeof text === 'string' ? text.trim() : '';
  if (!entry || entry.length > 64) return null;
  const slash = entry.indexOf('/');
  const ip = slash >= 0 ? entry.slice(0, slash) : entry;
  const bitsRaw = slash >= 0 ? Number(entry.slice(slash + 1)) : NaN;
  if (slash >= 0 && (!Number.isInteger(bitsRaw) || bitsRaw < 0)) return null;

  const bare4 = stripMappedIpv4(ip);
  const v4 = ipv4ToBigInt(bare4);
  if (v4 !== null && /^\d+\.\d+\.\d+\.\d+$/.test(bare4)) {
    if (slash >= 0 && bitsRaw > 32) return null;
    const bits = slash >= 0 ? bitsRaw : 32;
    // host 位归一：10.0.0.1/8 ≡ 10.0.0.0/8
    const mask = BigInt(32 - bits);
    return { base: (v4 >> mask) << mask, bits, family: 4 };
  }
  const v6 = ipv6ToBigInt(ip);
  if (v6 !== null) {
    if (slash >= 0 && bitsRaw > 128) return null;
    const bits = slash >= 0 ? bitsRaw : 128;
    const mask = BigInt(128 - bits);
    return { base: (v6 >> mask) << mask, bits, family: 6 };
  }
  return null;
}

/** 归一化 CIDR 存储文本：host 位归一后的 canonical 写法（如 10.0.0.1/8 → 10.0.0.0/8） */
export function normalizeCidrText(text: string): string | null {
  const cidr = parseCidr(text);
  return cidr ? cidrToText(cidr) : null;
}

/** 已解析 CIDR → canonical 文本（与 normalizeCidrText 输出同口径） */
export function cidrToText(cidr: Cidr): string {
  if (cidr.family === 4) {
    const a = Number((cidr.base >> 24n) & 0xffn);
    const b = Number((cidr.base >> 16n) & 0xffn);
    const c = Number((cidr.base >> 8n) & 0xffn);
    const d = Number(cidr.base & 0xffn);
    return `${a}.${b}.${c}.${d}/${cidr.bits}`;
  }
  const groups: string[] = [];
  for (let i = 7; i >= 0; i -= 1) {
    groups.push(((cidr.base >> BigInt(16 * i)) & 0xffffn).toString(16));
  }
  let bestStart = -1;
  let bestLen = 0;
  let curStart = -1;
  let curLen = 0;
  for (let i = 0; i < 8; i += 1) {
    if (groups[i] === '0') {
      if (curStart < 0) curStart = i;
      curLen += 1;
      if (curLen > bestLen) {
        bestLen = curLen;
        bestStart = curStart;
      }
    } else {
      curStart = -1;
      curLen = 0;
    }
  }
  if (bestLen >= 2) {
    return `${groups.slice(0, bestStart).join(':')}::${groups.slice(bestStart + bestLen).join(':')}/${cidr.bits}`;
  }
  return `${groups.join(':')}/${cidr.bits}`;
}

/** 判断 IP（字符串）是否命中已解析的 CIDR */
export function cidrMatch(ip: string | null | undefined, rule: Cidr): boolean {
  const raw = typeof ip === 'string' ? ip.trim() : '';
  if (!raw) return false;
  const bare = stripMappedIpv4(raw);
  if (rule.family === 4) {
    const v = ipv4ToBigInt(bare);
    if (v === null) return false;
    const mask = BigInt(32 - rule.bits);
    return ((v >> mask) << mask) === rule.base;
  }
  const v = ipv6ToBigInt(bare);
  if (v === null) return false;
  // 双栈：裸 IPv4 视作 IPv4-mapped（::ffff:a.b.c.d），可命中 v6 段里映射区间的规则
  const mapped = /^\d+\.\d+\.\d+\.\d+$/.test(bare) ? (0xffffn << 32n) | v : v;
  const mask = BigInt(128 - rule.bits);
  return ((mapped >> mask) << mask) === rule.base;
}

/** 便捷判定：IP 是否命中任一 CIDR（列表内任一命中即命中） */
export function cidrMatchAny(ip: string | null | undefined, rules: readonly Cidr[]): boolean {
  for (const rule of rules) {
    if (cidrMatch(ip, rule)) return true;
  }
  return false;
}
