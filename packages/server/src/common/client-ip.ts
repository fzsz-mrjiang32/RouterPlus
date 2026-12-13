import type { Request } from 'express';
import { ipv4ToBigInt, ipv6ToBigInt, stripMappedIpv4 as cidrStripMappedIpv4 } from './cidr';

/**
 * 客户端 IP 提取：唯一权威实现。
 *
 * 只有可信代理（本机 / 私网 / IPv6 ULA）才会被信任 X-Forwarded-For / X-Real-Ip，
 * 否则直接取 socket 对端地址，避免外部客户端伪造来源 IP 影响审计与封禁。
 * CIDR 解析统一复用 common/cidr.ts（G.13：禁止内联第二份 bigint 解析）。
 */

/**
 * 可信代理白名单（TRUSTED_PROXIES 环境变量）。
 *
 * 设置后：只有列表中的来源（IP 或 CIDR，逗号分隔）才被信任 XFF / X-Real-Ip，
 * 其余一律取 socket 对端——解决"私网 LB 后客户端伪造 XFF 绕过限流/封禁"（审计 M-2）。
 * 未设置时保持历史行为：本机回环 + 全部私网/ULA 可信（兼容现有单机部署）。
 *
 * 例：TRUSTED_PROXIES="127.0.0.1,::1,10.0.0.0/8,192.168.1.0/24"
 */

let trustedList: { exact: Set<string>; cidrs: Array<{ base: bigint; bits: number; family: 4 | 6 }> } | null = null;
let trustedParsedFrom = '';
/** 是否显式配置了白名单（非空 = 只信列表内来源，不再默认信任全部私网） */
let trustedExplicit = false;
/** 由 AppConfigService 注入的运行时配置；null = 尚未注入，回退到 env */
let trustedConfigRaw: string | null = null;

/**
 * 设置页热更新可信代理白名单（同步，立即生效）。
 * AppConfigService 在 get() 与 update() 时调用；env 仅作尚未初始化时的兜底。
 */
export function setTrustedProxies(raw: string | undefined | null): void {
  trustedConfigRaw = raw == null ? '' : String(raw);
  // 强制重新解析：设成不可能与 trim 后字符串相等的值（空串也要能清掉旧列表）
  trustedParsedFrom = '\u0000force';
  parseTrustedProxies();
}

function parseTrustedProxies(): void {
  // 运行时配置（设置页）优先；未注入时才用 env，避免两处配置打架
  const source = trustedConfigRaw !== null ? trustedConfigRaw : process.env.TRUSTED_PROXIES ?? '';
  const raw = source.trim();
  if (raw === trustedParsedFrom) return;
  trustedParsedFrom = raw;
  trustedExplicit = raw !== '';
  if (!raw) {
    trustedList = null;
    return;
  }
  const exact = new Set<string>();
  const cidrs: Array<{ base: bigint; bits: number; family: 4 | 6 }> = [];
  for (const item of raw.split(',')) {
    const entry = item.trim();
    if (!entry) continue;
    const slash = entry.indexOf('/');
    const ip = slash >= 0 ? entry.slice(0, slash) : entry;
    const bits = slash >= 0 ? Number(entry.slice(slash + 1)) : -1;
    const v4 = ipv4ToBigInt(stripMappedIpv4(ip));
    if (v4 !== null && /^\d+\.\d+\.\d+\.\d+$/.test(stripMappedIpv4(ip))) {
      if (slash >= 0 && (bits < 0 || bits > 32)) continue;
      cidrs.push({ base: v4, bits: slash >= 0 ? bits : 32, family: 4 });
      continue;
    }
    const v6 = ipv6ToBigInt(ip);
    if (v6 !== null) {
      if (slash >= 0 && (bits < 0 || bits > 128)) continue;
      cidrs.push({ base: v6, bits: slash >= 0 ? bits : 128, family: 6 });
      continue;
    }
    exact.add(ip);
  }
  trustedList = { exact, cidrs };
}

/** 是否命中 TRUSTED_PROXIES 白名单 */
function inTrustedList(ip: string): boolean {
  parseTrustedProxies();
  if (!trustedList) return false;
  const bare = stripMappedIpv4(ip);
  if (trustedList.exact.has(bare)) return true;
  const v4 = ipv4ToBigInt(bare);
  if (v4 !== null) {
    for (const c of trustedList.cidrs) {
      if (c.family !== 4) continue;
      const masked = (v4 >> BigInt(32 - c.bits)) << BigInt(32 - c.bits);
      if (masked === c.base) return true;
    }
    return false;
  }
  const v6 = ipv6ToBigInt(bare);
  if (v6 !== null) {
    for (const c of trustedList.cidrs) {
      if (c.family !== 6) continue;
      const masked = (v6 >> BigInt(128 - c.bits)) << BigInt(128 - c.bits);
      if (masked === c.base) return true;
    }
  }
  return false;
}

/**
 * 是否私网 / 回环 / 链路本地地址（不含「本机网卡集合」，只按网段判定）。
 *
 * 与 `common/local-ip.ts` 的 `isLocalMachineIp` 区别：后者把「本机已配置的网卡地址」
 * 也算进去（用于防自锁），这里只回答「这个 IP 是不是内网来源」，
 * 供 UI 标注与可信跳判定使用，不会因为部署机刚好用了某个公网地址而误标。
 */
export function isPrivateIp(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const ip = stripMappedIpv4(raw);
  if (ip === '127.0.0.1' || ip === '::1' || ip === '::' || ip === '0.0.0.0') return true;
  if (ip.startsWith('127.')) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  // fc00::/7（ULA）+ fe80::/10（链路本地），与私网等价
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  return false;
}

/** 是否为可信代理来源（可信任其 XFF 声明） */
export function isTrustedPeer(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const ip = stripMappedIpv4(raw);
  parseTrustedProxies();
  // 显式配置优先：只有白名单内的来源可信（审计 M-2）
  if (trustedExplicit) return inTrustedList(ip);
  return isPrivateIp(ip);
}

/** 去掉 ::ffff: 前缀，返回裸 IPv4（re-export cidr.ts 唯一实现，保持既有 import 路径兼容） */
export const stripMappedIpv4 = cidrStripMappedIpv4;

/**
 * 单值代理头（CF-Connecting-IP / True-Client-IP / X-Real-Ip）取第一个有效 IP。
 * 这些头只有一个值，多值说明被中间层拼过，按逗号取第一段。
 */
function headerIp(req: Request, name: string): string | null {
  const raw = req.headers[name];
  const value = Array.isArray(raw) ? raw[0] : raw;
  if (typeof value !== 'string') return null;
  const first = value.split(',')[0]?.trim();
  if (!first) return null;
  return stripMappedIpv4(first) || null;
}

/** 把 XFF 拆成 IP 列表（左 = 最靠近客户端，右 = 最靠近本机） */
function parseForwardedChain(req: Request): string[] {
  const xff = req.headers['x-forwarded-for'];
  const raw = Array.isArray(xff) ? xff.join(',') : xff;
  if (typeof raw !== 'string' || !raw.trim()) return [];
  return raw
    .split(',')
    .map((part) => stripMappedIpv4(part.trim()))
    .filter((ip): ip is string => Boolean(ip));
}

/**
 * 从请求中取客户端 IP。
 *
 * 对端不可信 → 直接取 socket 对端（客户端自报的任何头都不可信）。
 * 对端可信（本机 / 私网 / TRUSTED_PROXIES 白名单）时按可信度从高到低尝试：
 *   ① `cf-connecting-ip` / `true-client-ip`：单值头，由 CDN 覆盖写入，最可靠；
 *   ② `x-forwarded-for`：**从右往左**跳过可信跳，第一个不可信的即客户端；
 *   ③ `x-real-ip`；
 *   ④ 兜底 socket 对端。
 *
 * 为什么 XFF 不再取最左（v2.0.0-a8 修正）：
 * 取 `split(',')[0]` 有两个真实问题——
 * - **可被伪造**：客户端自带 `X-Forwarded-For: 1.1.1.1`，反代用
 *   `$proxy_add_x_forwarded_for` 追加真实 IP 后变成 `1.1.1.1, 真实IP`，
 *   取最左就把伪造值当成客户端，封禁/审计全部错位；
 * - **会取到内网地址**：链路里若有一跳内网代理（frp / 内网 LB / 云厂商回源），
 *   最左往往是 `10.x` / `127.0.0.1`，面板上就出现「内网 IP」这种看不懂的来源。
 * 从右往左跳过可信跳同时解决这两点：伪造值在左侧会被跳过，
 * 中间的内网跳也会被跳过，最终落在真正的那一跳。
 */
export function pickClientIp(req: Request): string | null {
  const directRaw = req.socket?.remoteAddress ?? '';
  const direct = stripMappedIpv4(directRaw) || null;
  if (!isTrustedPeer(directRaw)) return direct;

  // ① CDN 单值头（CF / Akamai），由 CDN 在边缘覆盖写入
  for (const name of ['cf-connecting-ip', 'true-client-ip']) {
    const ip = headerIp(req, name);
    if (ip && !isPrivateIp(ip)) return ip;
  }

  // ② XFF：右 → 左，跳过可信跳
  const chain = parseForwardedChain(req);
  if (chain.length > 0) {
    for (let i = chain.length - 1; i >= 0; i -= 1) {
      if (!isTrustedPeer(chain[i])) return chain[i];
    }
    // 全链都是可信地址（内网直连 / frp 回环）：最左那跳最接近客户端
    return chain[0];
  }

  // ③ X-Real-Ip
  const real = headerIp(req, 'x-real-ip');
  if (real) return real;

  return direct;
}
