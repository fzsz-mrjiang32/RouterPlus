/**
 * TCP 代理目标校验（SSRF 防护）。
 *
 * socks5 / transparent / CONNECT 允许客户端指定目标，必须拦截环回 / 内网段 /
 * 元数据地址。可用白名单（逗号分隔 CIDR 或精确 host）显式放行——默认不放行。
 */

/** 判断 host 是否为私网/本机/元数据地址 */
export function isPrivateTarget(host: string): boolean {
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
  return (
    clean === 'localhost' ||
    clean === '::1' ||
    clean.endsWith('.local') ||
    clean.endsWith('.internal') ||
    /^(127\.|10\.|192\.168\.|169\.254\.|0\.)/.test(clean) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(clean) ||
    /^f[cd][0-9a-f]{2}:/.test(clean)
  );
}

/** IPv4 点分十进制 → 32 位无符号 */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return (((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0);
}

/** 判断 host:port 是否允许连接；白名单命中即放行（即使是私网） */
export function isTargetAllowed(host: string, port: number, allowlist: string[]): boolean {
  if (!Number.isInteger(port) || port < 1 || port > 65535) return false;
  const clean = host.toLowerCase().replace(/^\[|\]$/g, '').replace(/^::ffff:/i, '');
  for (const rule of allowlist) {
    const r = rule.trim().toLowerCase();
    if (!r) continue;
    // 精确 host[:port]
    const [rHost, rPort] = r.split(':');
    if (rHost === clean && (!rPort || Number(rPort) === port)) return true;
    // IPv4 CIDR
    if (r.includes('/')) {
      const [base, bitsRaw] = r.split('/');
      const bits = Number(bitsRaw);
      const baseInt = ipv4ToInt(base);
      const hostInt = ipv4ToInt(clean);
      if (baseInt !== null && hostInt !== null && Number.isInteger(bits) && bits >= 0 && bits <= 32) {
        const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
        if ((baseInt & mask) === (hostInt & mask)) return true;
      }
    }
  }
  return !isPrivateTarget(clean);
}

/** 从环境变量解析白名单（逗号分隔） */
export function parseTcpAllowlist(raw: string | undefined): string[] {
  return String(raw ?? '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}
