/**
 * 客户端 IP 归属查询（RP++：本地库优先 + 云端兜底 + 网段缓存）。
 *
 * 查询链（按开销从低到高）：
 *   ① 私网 → 直接「内网」
 *   ② 单 IP 缓存（24h / 失败 10min，LRU 5000）
 *   ③ ip2region 本地库（微秒级、离线）——覆盖绝大多数 IP
 *   ④ /24 网段缓存——本地库查不到的新 IP，若同段曾云端命中则复用（避免重复外呼）
 *   ⑤ 云端查询（ipwho.is，免费 HTTPS、无需 key，失败静默）——仅对本地库盲区兜底
 *
 * 历史：早期纯云端查询因 800ms 超时把中国 IP 误判「未知」，导致「仅允许中国」白名单误拦。
 * 现在本地库为第一优先，超时不再影响判定；云端只在本地盲区触发，且结果归一化到同一口径，
 * 不会出现「落库 China、面板未知」的前后不一致。
 *
 * 口径一致性（关键）：ip2region 对中国返回中文（中国 / 广东省 / 深圳市），云端返回英文
 * （China / Guangdong），而 WAF 地域规则与前端候选表统一用英文标准名。两者都归一化到同口径。
 *
 * 网段缓存针对「IP 段」：ip2region 按段收录，新分配的段可能整段缺失；同 /24 段归属高度一致，
 * 把云端结果按 /24 复用，既补齐盲区又把外部请求压到最低。
 *
 * 开关：IP_GEO_ENABLED=0 关闭全部查询；IP_GEO_REMOTE=0 只关云端兜底（保留本地库）。
 */

/**
 * ip2region/node 是条件导出（exports），本项目 tsconfig 用 moduleResolution=node（CJS），
 * 直接 `import type` 无法解析其类型。这里声明最小结构 + require（运行时已验证 CJS 可用）。
 */
interface RegionLookupResult {
  country?: { name?: string; code?: string };
  subdivisions?: Array<{ name?: string }>;
  city?: { name?: string };
  isp?: string;
  organization?: string;
  asn?: number;
}
interface RegionQuery {
  lookup(ip: string): RegionLookupResult | null;
  close(): void;
}
interface RegionCtor {
  open(options: { families: number[]; mappedIPv6: string }): Promise<RegionQuery>;
}

export interface IpGeo {
  country: string;
  region: string;
  city: string;
  isp: string;
  /**
   * v0.11.7：归属组织 / ASN 文本（本地库无独立 org 字段，回退到 isp）。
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
/** 失败结果只短缓存，10 分钟后允许重试，避免一次故障封死 24h */
const FAIL_TTL_MS = 10 * 60 * 1000;
const MAX_ENTRIES = 5000;

/** 本地库单例（懒加载）：首次公网查询时异步读库，之后同步 lookup（微秒级） */
let regionPromise: Promise<RegionQuery> | null = null;
function getRegion(): Promise<RegionQuery> {
  if (!regionPromise) {
    regionPromise = Promise.resolve()
      .then(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { IP2Region } = require('ip2region/node') as { IP2Region: RegionCtor };
        return IP2Region.open({ families: [4, 6], mappedIPv6: 'ipv4' });
      })
      .catch((e) => {
        regionPromise = null; // 允许下次重试，避免一次失败永久失效
        throw e;
      });
  }
  return regionPromise;
}

/** ISO 国家码 → 前端候选表英文标准名（与 web/utils/geo-options.ts 同口径） */
const COUNTRY_CODE_EN: Record<string, string> = {
  CN: 'China', HK: 'Hong Kong', TW: 'Taiwan', MO: 'Macao',
  US: 'United States', JP: 'Japan', KR: 'South Korea', SG: 'Singapore',
  RU: 'Russia', IN: 'India', VN: 'Vietnam', TH: 'Thailand', MY: 'Malaysia',
  GB: 'United Kingdom', DE: 'Germany', FR: 'France', AU: 'Australia', CA: 'Canada',
  ID: 'Indonesia', PH: 'Philippines', BR: 'Brazil', MX: 'Mexico', TR: 'Turkey',
  IT: 'Italy', ES: 'Spain', NL: 'Netherlands', PL: 'Poland', SE: 'Sweden',
  NZ: 'New Zealand', ZA: 'South Africa', AE: 'United Arab Emirates',
};

/** 中国省级行政区中文名 → 前端候选表英文名（与 REGION_OPTIONS.China 同口径） */
const CN_REGION_EN: Record<string, string> = {
  '北京': 'Beijing', '天津': 'Tianjin', '上海': 'Shanghai', '重庆': 'Chongqing',
  '河北': 'Hebei', '山西': 'Shanxi', '辽宁': 'Liaoning', '吉林': 'Jilin', '黑龙江': 'Heilongjiang',
  '江苏': 'Jiangsu', '浙江': 'Zhejiang', '安徽': 'Anhui', '福建': 'Fujian', '江西': 'Jiangxi',
  '山东': 'Shandong', '河南': 'Henan', '湖北': 'Hubei', '湖南': 'Hunan', '广东': 'Guangdong',
  '海南': 'Hainan', '四川': 'Sichuan', '贵州': 'Guizhou', '云南': 'Yunnan', '陕西': 'Shaanxi',
  '甘肃': 'Gansu', '青海': 'Qinghai', '内蒙古': 'Inner Mongolia', '广西': 'Guangxi',
  '西藏': 'Tibet', '宁夏': 'Ningxia', '新疆': 'Xinjiang', '香港': 'Hong Kong',
  '澳门': 'Macao', '台湾': 'Taiwan',
};

/** 归一化国家名：优先 ISO 码映射英文标准名；无码时用原名（本地库多为英文） */
export function normalizeCountry(name: string, code: string): string {
  const c = (code ?? '').trim().toUpperCase();
  if (c && COUNTRY_CODE_EN[c]) return COUNTRY_CODE_EN[c];
  const n = String(name ?? '').trim();
  // 本地库对中国等国家返回中文名，兜底映射到英文标准名
  if (n === '中国') return 'China';
  if (n === '中国香港' || n === '香港') return 'Hong Kong';
  if (n === '中国台湾' || n === '台湾') return 'Taiwan';
  if (n === '中国澳门' || n === '澳门') return 'Macao';
  return n;
}

/** 归一化地区名：中国省份中文 → 拼音；其他国家本地库已是英文，原样返回 */
export function normalizeRegion(countryEn: string, regionRaw: string): string {
  const r = String(regionRaw ?? '').trim();
  if (!r || r === '0') return '';
  if (countryEn !== 'China' && countryEn !== 'Hong Kong' && countryEn !== 'Taiwan' && countryEn !== 'Macao') return r;
  // 去掉行政后缀再查表：广东省/北京市/内蒙古自治区 → 广东/北京/内蒙古
  const bare = r
    .replace(/(维吾尔|壮族|回族|藏族)?自治区$/, '')
    .replace(/特别行政区$/, '')
    .replace(/[省市县区]$/, '');
  return CN_REGION_EN[bare] ?? CN_REGION_EN[r] ?? r;
}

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

const cache = new Map<string, CacheEntry>();

/**
 * /24 网段缓存（IP 段）：本地库查不到时，先按网段复用云端结果。
 * key = 前三段（如 "1.2.3"），value 同 IpGeo/null。上限独立、TTL 与主缓存一致。
 */
const netCache = new Map<string, CacheEntry>();
const MAX_NET_ENTRIES = 2000;

/** 取 IPv4 的 /24 网段 key（"a.b.c"），非 IPv4 返回 null */
function ipv4NetKey(ip: string): string | null {
  const value = ipv4ToInt(ip);
  if (value === null) return null;
  return `${(value >>> 24) & 255}.${(value >>> 16) & 255}.${(value >>> 8) & 255}`;
}

/** 通用 LRU 取缓存（含 TTL，失败短 TTL） */
function cachedFrom(store: Map<string, CacheEntry>, key: string): IpGeo | null | undefined {
  const entry = store.get(key);
  if (!entry) return undefined;
  const ttl = entry.value === null ? FAIL_TTL_MS : TTL_MS;
  if (Date.now() - entry.at > ttl) {
    store.delete(key);
    return undefined;
  }
  store.delete(key);
  store.set(key, entry);
  return entry.value;
}

/** 通用 LRU 写缓存 */
function rememberInto(store: Map<string, CacheEntry>, key: string, value: IpGeo | null, max: number): void {
  store.delete(key);
  store.set(key, { value, at: Date.now() });
  while (store.size > max) {
    const oldest = store.keys().next().value;
    if (oldest === undefined) break;
    store.delete(oldest);
  }
}

/** 安全取字符串字段（非 string 或空串 → ''） */
function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : '';
}

/** 远程查询并发去重：同一 IP 的并发请求共用一个 Promise */
const inflight = new Map<string, Promise<IpGeo | null>>();

/** 归一化远程 API 响应到 IpGeo（ipwho.is 结构）；失败返回 null */
async function lookupRemote(ip: string): Promise<IpGeo | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 1200);
  try {
    const res = await fetch(`https://ipwho.is/${encodeURIComponent(ip)}`, {
      signal: controller.signal,
      headers: { Accept: 'application/json', 'User-Agent': 'RouterPlus-IPGeo/1.0' },
    });
    if (!res.ok) return null;
    const data = (await res.json()) as Record<string, unknown>;
    if (data.success === false) return null;
    const country = normalizeCountry(str(data.country), str(data.country_code));
    if (!country) return null;
    const region = normalizeRegion(country, str(data.region));
    const conn = (data.connection ?? {}) as Record<string, unknown>;
    const isp = str(conn.isp);
    const asnNum = conn.asn;
    return {
      country,
      region,
      city: str(data.city),
      isp,
      org: str(conn.org) || isp,
      asn: typeof asnNum === 'number' && asnNum > 0 ? `AS${asnNum}` : '',
      source: 'remote',
    };
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** 带并发去重的远程查询：同一 IP 只发一次外呼 */
function lookupRemoteDedup(ip: string): Promise<IpGeo | null> {
  const running = inflight.get(ip);
  if (running) return running;
  const task = lookupRemote(ip).finally(() => inflight.delete(ip));
  inflight.set(ip, task);
  return task;
}

/** 本地库查询 → 归一化 IpGeo；未命中/异常返回 null，绝不向上抛 */
async function lookupLocal(ip: string): Promise<IpGeo | null> {
  try {
    const region = await getRegion();
    const res = region.lookup(ip);
    if (!res) return null;
    const country = normalizeCountry(res.country?.name ?? '', res.country?.code ?? '');
    const regionName = normalizeRegion(country, str(res.subdivisions?.[0]?.name));
    const isp = str(res.isp);
    const asn = typeof res.asn === 'number' && res.asn > 0 ? `AS${res.asn}` : '';
    return {
      country,
      region: regionName,
      city: str(res.city?.name),
      isp,
      // 本地库无独立 org 字段：回退到 isp，供爬虫 IDC 判定使用
      org: str(res.organization) || isp,
      asn,
      source: 'local',
    };
  } catch {
    return null;
  }
}

/**
 * 查 IP 归属（本地优先、云端兜底、网段缓存）。
 * - 私网 → 立即返回「内网」（source=private），不查库
 * - IP_GEO_ENABLED=0 → 公网返回 null（禁用全部查询）
 * - IP_GEO_REMOTE=0 → 本地库查不到时不走云端
 * - 公网 → 单 IP 缓存 → 本地库 → /24 网段缓存 → 云端（ipwho.is）→ 回写两层缓存
 * - 任何失败都静默降级返回 null，绝不向上抛、不阻塞流量落库
 */
export async function lookupGeo(ip: string): Promise<IpGeo | null> {
  if (typeof ip !== 'string' || ip.trim() === '') return null;
  const clean = ip.trim().replace(/^::ffff:/i, '');
  const local = localGeo(clean);
  if (local) return local;

  const hit = cached(clean);
  if (hit !== undefined) return hit;
  if (process.env.IP_GEO_ENABLED === '0') return null;

  // ① 本地库（离线、微秒级）——覆盖绝大多数 IP
  const localValue = await lookupLocal(clean);
  if (localValue) {
    remember(clean, localValue);
    return localValue;
  }

  // ② 本地库盲区：先按 /24 网段复用历史云端结果（针对 IP 段）
  const netKey = ipv4NetKey(clean);
  if (netKey) {
    const netHit = cachedFrom(netCache, netKey);
    if (netHit !== undefined) {
      remember(clean, netHit);
      return netHit;
    }
  }

  // ③ 云端兜底（可关闭）：仅对本地库盲区触发，失败静默
  if (process.env.IP_GEO_REMOTE === '0') {
    remember(clean, null); // 短缓存失败，10min 后允许重试
    return null;
  }
  const remote = await lookupRemoteDedup(clean);
  remember(clean, remote);
  if (netKey) rememberInto(netCache, netKey, remote, MAX_NET_ENTRIES);
  return remote;
}

/** 供测试/排障：清空所有缓存与在途请求 */
export function clearGeoCache(): void {
  cache.clear();
  netCache.clear();
  inflight.clear();
}

