/**
 * 客户端 IP 归属查询。
 *
 * 私网直接判定为「内网」，不联网；公网可选走 ip-api.com（免费、无需 key），
 * 失败一律静默。模块级缓存 24h / 上限 5000 条，同时去重 in-flight 请求。
 */

export interface IpGeo {
  country: string;
  region: string;
  city: string;
  isp: string;
  /**
   * v0.11.7：归属组织 / ASN 文本（ipwho.is connection.org / connection.asn、ip-api org/as）。
   * 数据中心（IDC）判定不能只看 isp——很多云厂商把「机房」写进 org，isp 只写运营商名。
   */
  org: string;
  asn: string;
  source: 'private' | 'local' | 'remote' | 'unknown';
}

interface CacheEntry {
  value: IpGeo | null;
  at: number;
}

const TTL_MS = 24 * 60 * 60 * 1000;
/** 失败结果（网络抖动/限流）只短缓存，10 分钟后允许重试，避免一次故障封死 24h */
const FAIL_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 5000;
const FETCH_TIMEOUT_MS = 2500;
/**
 * 多源回退：
 * - ipwho.is 免费无 key 且支持 HTTPS（首选）
 * - ip-api.com 免费版仅支持 HTTP（HTTPS 需付费），作为回退源
 */
const GEO_ENDPOINTS = [
  (ip: string) => `https://ipwho.is/${encodeURIComponent(ip)}`,
  (ip: string) => `http://ip-api.com/json/${encodeURIComponent(ip)}?fields=status,country,regionName,city,isp,org,as`,
];

const cache = new Map<string, CacheEntry>();
const inflight = new Map<string, Promise<IpGeo | null>>();

/** IPv4 点分十进制 → uint32；非法返回 null */
function ipv4ToInt(ip: string): number | null {
  const parts = ip.split('.');
  if (parts.length !== 4) return null;
  let value = 0;
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    const n = Number(part);
    if (n < 0 || n > 255) return null;
    value = ((value << 8) >>> 0) | n;
  }
  return value >>> 0;
}

/** 掩码匹配：ip & mask === base */
function inSubnet(ip: number, base: number, bits: number): boolean {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return (ip & mask) >>> 0 === (base & mask) >>> 0;
}

/**
 * 是否私网 / 本地地址。
 * 覆盖 10/8、172.16/12、192.168/16、127/8、169.254/16、::1（以及 IPv6 ULA）。
 */
export function isPrivateIp(ip: string): boolean {
  if (typeof ip !== 'string' || ip === '') return false;
  const clean = ip.trim().replace(/^::ffff:/i, '').toLowerCase();
  if (clean === '::1' || clean === 'localhost') return true;
  if (/^f[cd][0-9a-f]{2}:/.test(clean)) return true;
  const value = ipv4ToInt(clean);
  if (value === null) return false;
  return (
    inSubnet(value, 0x0a000000, 8) ||
    inSubnet(value, 0xac100000, 12) ||
    inSubnet(value, 0xc0a80000, 16) ||
    inSubnet(value, 0x7f000000, 8) ||
    inSubnet(value, 0xa9fe0000, 16)
  );
}

/** 私网 / 本地 IP 的静态归属 */
export function localGeo(ip: string): IpGeo | null {
  if (!isPrivateIp(ip)) return null;
  return { country: '内网', region: '', city: '', isp: '', org: '', asn: '', source: 'private' };
}

/** 缓存命中（含过期判断）；过期项直接删除。失败条目用更短的 TTL */
function cached(ip: string): IpGeo | null | undefined {
  const entry = cache.get(ip);
  if (!entry) return undefined;
  const ttl = entry.value === null ? FAIL_TTL_MS : TTL_MS;
  if (Date.now() - entry.at > ttl) {
    cache.delete(ip);
    return undefined;
  }
  // LRU：命中后移到末尾
  cache.delete(ip);
  cache.set(ip, entry);
  return entry.value;
}

/** 写缓存，超上限时淘汰最早插入的条目 */
function remember(ip: string, value: IpGeo | null): void {
  cache.delete(ip);
  cache.set(ip, { value, at: Date.now() });
  while (cache.size > MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 安全取字符串字段（非 string 或空串 → ''） */
function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}

/** 依次尝试多个归属源；全部失败返回 null，绝不向上抛 */
async function fetchGeo(ip: string): Promise<IpGeo | null> {
  for (const build of GEO_ENDPOINTS) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
      let res: Response;
      try {
        res = await fetch(build(ip), { signal: controller.signal, headers: { 'user-agent': 'cloudctl/1.0' } });
      } finally {
        clearTimeout(timer);
      }
      if (!res.ok) continue;
      const data = (await res.json()) as Record<string, unknown>;
      const ok =
        (data.status === 'success' || data.success === true) &&
        (typeof data.country === 'string' || typeof data.city === 'string');
      if (!ok) continue;
      // ipwho.is 把运营商/组织/ASN 放在 connection 里；ip-api 直接平铺
      const conn = (data.connection ?? null) as { isp?: unknown; org?: unknown; asn?: unknown } | null;
      return {
        country: str(data.country),
        region: str(data.regionName) || str(data.region),
        city: str(data.city),
        isp: str(data.isp) || str(conn?.isp),
        org: str(data.org) || str(conn?.org),
        asn: str(data.as) || str(conn?.asn),
        source: 'remote',
      };
    } catch {
      // 换下一个源
    }
  }
  return null;
}

/**
 * 查 IP 归属。
 * - 私网 → 立即返回「内网」（source=private）
 * - IP_GEO_ENABLED=0 → 公网返回 null（不联网）
 * - 公网 → 查缓存 / 复用 in-flight / 远端查询；失败返回 null
 */
export async function lookupGeo(ip: string): Promise<IpGeo | null> {
  if (typeof ip !== 'string' || ip.trim() === '') return null;
  const clean = ip.trim().replace(/^::ffff:/i, '');
  const local = localGeo(clean);
  if (local) return local;

  const hit = cached(clean);
  if (hit !== undefined) return hit;
  if (process.env.IP_GEO_ENABLED === '0') return null;

  const pending = inflight.get(clean);
  if (pending) return pending;

  const task = fetchGeo(clean)
    .then((value) => {
      remember(clean, value);
      return value;
    })
    .catch(() => null)
    .finally(() => {
      inflight.delete(clean);
    });
  inflight.set(clean, task);
  return task;
}
