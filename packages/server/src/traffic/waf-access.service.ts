import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { WafAccessRule } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../config/app-config.service';
import { cidrMatch, cidrMatchAny, cidrToText, normalizeCidrText, parseCidr, type Cidr } from '../common/cidr';
import { listLocalMachineIps, normalizeIp } from '../common/local-ip';
import { isPrivateIp, type IpGeo } from '../common/ip-geo';

/** 快照 TTL：与 BannedIpService 同档，热路径零查库 */
const CACHE_TTL_MS = 1_500;
/** 导入上限：一次最多 200 行，防超长粘贴拖垮库 */
const MAX_IMPORT_LINES = 200;
/** 受信 IP 列表上限（与 trustedProxies 同口径） */
const MAX_TRUSTED_ITEMS = 100;

/** 快照中的一条 CIDR 规则（保留原文与 ruleId，供 wafHit 落库） */
interface SnapshotCidr {
  cidr: Cidr;
  pattern: string;
  ruleId: string;
  method: string;
}

/** 快照中的一条 geo 规则（`country|region` 小写化键 → 规则信息） */
interface SnapshotGeo {
  ruleId: string;
  method: string;
  country: string;
  region: string;
}

/** 快照中的一组（白名单 / 黑名单各一组） */
interface SnapshotGroup {
  cidrs: SnapshotCidr[];
  geoMap: Map<string, SnapshotGeo>;
}

export interface WafSnapshot {
  whitelist: SnapshotGroup;
  blacklist: SnapshotGroup;
}

export interface WafHit {
  list: 'whitelist' | 'blacklist';
  /** exclusive = 仅允许模式下「未命中白名单」被拦截（v0.11.4） */
  kind: 'cidr' | 'geo' | 'exclusive';
  pattern?: string;
  country?: string;
  region?: string;
  ruleId: string;
  method: string;
}

export type WafVerdict =
  | { action: 'allow'; hit: WafHit }
  | { action: 'block'; hit: WafHit }
  | { action: 'none' };

/**
 * 国家名归一化表（v0.11.4）。
 *
 * 上游 ipwho.is / ip-api 返回的是**英文国家名**（China / Germany），
 * 而运维在界面上可能填 ISO 码（CN）、中文名（中国）或别名（中国大陆）。
 * 过去 geoKey 只做小写全等，填「CN」或「中国」的规则永远不会命中——
 * 表现就是「明明配了国家白名单却不生效」。这里把常见写法统一到英文名。
 */
const COUNTRY_ALIASES: Record<string, string> = {
  cn: 'china', chn: 'china', '中国': 'china', '中国大陆': 'china', '中华人民共和国': 'china',
  hk: 'hong kong', hkg: 'hong kong', '中国香港': 'hong kong', '香港': 'hong kong',
  tw: 'taiwan', twn: 'taiwan', '中国台湾': 'taiwan', '台湾': 'taiwan',
  mo: 'macao', mac: 'macao', macau: 'macao', '中国澳门': 'macao', '澳门': 'macao',
  us: 'united states', usa: 'united states', '美国': 'united states', america: 'united states',
  jp: 'japan', jpn: 'japan', '日本': 'japan',
  kr: 'south korea', kor: 'south korea', '韩国': 'south korea', '南韩': 'south korea', 'korea': 'south korea',
  sg: 'singapore', sgp: 'singapore', '新加坡': 'singapore',
  ru: 'russia', rus: 'russia', '俄罗斯': 'russia',
  in: 'india', ind: 'india', '印度': 'india',
  vn: 'vietnam', vnm: 'vietnam', '越南': 'vietnam',
  th: 'thailand', tha: 'thailand', '泰国': 'thailand',
  my: 'malaysia', mys: 'malaysia', '马来西亚': 'malaysia',
  gb: 'united kingdom', uk: 'united kingdom', gbr: 'united kingdom', '英国': 'united kingdom',
  de: 'germany', deu: 'germany', '德国': 'germany',
  fr: 'france', fra: 'france', '法国': 'france',
  au: 'australia', aus: 'australia', '澳大利亚': 'australia',
  ca: 'canada', can: 'canada', '加拿大': 'canada',
};

/** 国家名归一化：别名 / ISO 码 / 中文名 → 小写英文名；未知值原样小写 */
export function canonicalCountry(raw: string | null | undefined): string {
  const text = String(raw ?? '').trim().toLowerCase();
  if (!text) return '';
  return COUNTRY_ALIASES[text] ?? text;
}

/** geoSet 键：`country|region` 小写化（国家先归一化） */
function geoKey(country: string, region: string): string {
  return `${canonicalCountry(country)}|${(region ?? '').trim().toLowerCase()}`;
}

/**
 * WAF 访问控制（F10.22）：地域 / CIDR 黑白名单。
 *
 * 优先级铁律（G.13）：管理员保护 → 白名单 → 黑名单 → 既有链路（IP 封禁/规则匹配）。
 * 任何配置错误都不能拦截管理员访问控制台（isProtectedIp 三源豁免）。
 * evaluate 全程 try/catch fail-open：配置写坏不能断流。
 */
@Injectable()
export class WafAccessService {
  private readonly logger = new Logger(WafAccessService.name);
  private snapshot: WafSnapshot | null = null;
  private snapshotAt = 0;

  constructor(
    private readonly prisma: PrismaService,
    private readonly appConfig: AppConfigService,
  ) {}

  invalidate(): void {
    this.snapshotAt = 0;
    this.modeCache = null;
  }

  /**
   * 白名单语义（v0.11.4）：only=仅允许（默认）/ exempt=只豁免。
   * 读配置失败时按 only 处理（安全侧从严）；配置读不到时 AppConfig 自身有 env 兜底。
   */
  private modeCache: { value: 'only' | 'exempt'; at: number } | null = null;

  private mode(): 'only' | 'exempt' {
    // 纯读缓存：刷新在 loadSnapshot 的缓存未命中分支里 await 完成，热路径不查库
    return this.modeCache?.value ?? 'only';
  }

  private async refreshMode(): Promise<void> {
    try {
      const cfg = await this.appConfig.get();
      const value = cfg.wafWhitelistMode === 'exempt' ? 'exempt' : 'only';
      this.modeCache = { value, at: Date.now() };
    } catch {
      this.modeCache = { value: 'only', at: Date.now() };
    }
  }

  /**
   * 是否存在地域类规则（v0.11.8）。
   *
   * 代理链路原本对**每个请求**都 `Promise.race([geoPromise, sleep(800)])`，
   * 只为了给地域规则备好属地。绝大多数部署没配地域规则，却要为一次外部归属查询
   * 付出最多 800ms 的关键路径等待。调用方先用本方法判一下，没有地域规则就不等。
   * 读缓存失败返回 false（宁可少等，不能因为探测本身拖慢请求）。
   */
  async hasGeoRules(): Promise<boolean> {
    try {
      const snap = await this.loadSnapshot();
      return snap.whitelist.geoMap.size > 0 || snap.blacklist.geoMap.size > 0;
    } catch {
      return false;
    }
  }

  /** 读取启用规则并按 list 分组（1.5s TTL；读路径零查库） */
  private async loadSnapshot(): Promise<WafSnapshot> {
    if (this.snapshot && Date.now() - this.snapshotAt < CACHE_TTL_MS) return this.snapshot;
    // 与规则快照同 TTL 刷新白名单语义（配置热生效，无需重启）
    await this.refreshMode();
    const next: WafSnapshot = {
      whitelist: { cidrs: [], geoMap: new Map() },
      blacklist: { cidrs: [], geoMap: new Map() },
    };
    try {
      const rows = await this.prisma.wafAccessRule.findMany({ where: { enabled: true } });
      for (const row of rows) {
        const group: SnapshotGroup = row.list === 'whitelist' ? next.whitelist : next.blacklist;
        if (row.kind === 'cidr') {
          const cidr = parseCidr(row.pattern);
          if (cidr) group.cidrs.push({ cidr, pattern: row.pattern, ruleId: row.id, method: row.method });
        } else if (row.kind === 'geo') {
          const country = (row.country ?? '').trim();
          if (country) group.geoMap.set(geoKey(country, row.region ?? ''), { ruleId: row.id, method: row.method, country, region: (row.region ?? '').trim() });
        }
      }
      this.snapshot = next;
    } catch (e) {
      // 读表失败沿用旧快照；连旧快照都没有时按空规则集（fail-open）
      this.logger.warn(`WAF 规则快照读取失败，沿用旧快照: ${String(e)}`);
      if (!this.snapshot) this.snapshot = { whitelist: { cidrs: [], geoMap: new Map() }, blacklist: { cidrs: [], geoMap: new Map() } };
    }
    this.snapshotAt = Date.now();
    return this.snapshot;
  }

  /**
   * 纯判定（F10.22）：白名单优先 → 黑名单 → none。
   * - 属地未知（geo=null / country 空）时 geo 类规则不命中，CIDR 类照常（不误伤）；
   * - 整个函数 try/catch 不 throw，异常按 none 放行（fail-open）。
   */
  async evaluate(ip: string | null | undefined, geo: IpGeo | null | undefined): Promise<WafVerdict> {
    try {
      const snap = await this.loadSnapshot();
      const geoKnown = !!geo && typeof geo.country === 'string' && geo.country.trim() !== '';
      // ① 白名单：CIDR 任一命中，或 geo 等值命中（属地未知不参与地域匹配）
      const wlCidr = this.firstCidrHit(ip, snap.whitelist.cidrs);
      if (wlCidr) {
        return { action: 'allow', hit: { list: 'whitelist', kind: 'cidr', pattern: wlCidr.pattern, ruleId: wlCidr.ruleId, method: wlCidr.method } };
      }
      const wlGeo = geoKnown ? this.firstGeoHit(snap.whitelist.geoMap, geo as IpGeo) : null;
      if (wlGeo) {
        return { action: 'allow', hit: { list: 'whitelist', kind: 'geo', country: wlGeo.country, region: wlGeo.region, ruleId: wlGeo.ruleId, method: wlGeo.method } };
      }
      // ①' v0.11.4：白名单「仅允许」语义——配了白名单但没命中，直接拦截。
      // 旧行为只做「豁免」，导致「只有中国白名单」时德国 IP 仍被放行（用户看到的就是白名单不生效）。
      // 私网 / 本机始终豁免：内网健康检查、反代回源不该被地域规则误伤。
      //
      // v0.11.8.1（中国部分地区被误拦修复）：仅当白名单里**有地域规则**且本次属地确实未知
      // （geo 查询超时/失败）时，不能把「未知」当成「名单外」——否则属地一时没查到的中国 IP
      // 会被 exclusive 误拦（而落库时 geo 又查到了 China，详情前后不一致）。此时按 fail-open
      // 放行，与整个 evaluate 的异常放行口径一致（宁可放过，不可错杀）。
      // 注意：纯 CIDR 白名单（无地域规则）不受影响，名单外公网 IP 照常 exclusive 拦截。
      const whitelistConfigured = snap.whitelist.cidrs.length > 0 || snap.whitelist.geoMap.size > 0;
      if (whitelistConfigured && this.mode() === 'only') {
        const geoRuleConfigured = snap.whitelist.geoMap.size > 0;
        const geoUnknown = geoRuleConfigured && !geoKnown;
        if (!isPrivateIp(ip ?? '') && !geoUnknown) {
          return {
            action: 'block',
            hit: { list: 'whitelist', kind: 'exclusive', ruleId: '', method: 'drop' },
          };
        }
      }
      // ② 黑名单：CIDR 优先于 geo（同组内任一命中即拦截）
      const blCidr = this.firstCidrHit(ip, snap.blacklist.cidrs);
      if (blCidr) {
        return { action: 'block', hit: { list: 'blacklist', kind: 'cidr', pattern: blCidr.pattern, ruleId: blCidr.ruleId, method: blCidr.method } };
      }
      const blGeo = geoKnown ? this.firstGeoHit(snap.blacklist.geoMap, geo as IpGeo) : null;
      if (blGeo) {
        return { action: 'block', hit: { list: 'blacklist', kind: 'geo', country: blGeo.country, region: blGeo.region, ruleId: blGeo.ruleId, method: blGeo.method } };
      }
      return { action: 'none' };
    } catch (e) {
      this.logger.warn(`WAF 判定异常，按放行处理: ${String(e)}`);
      return { action: 'none' };
    }
  }

  /** 列表内任一 CIDR 命中即返回该条（不做最长前缀合并，A.18 拍板） */
  private firstCidrHit(ip: string | null | undefined, rules: readonly SnapshotCidr[]): SnapshotCidr | null {
    for (const item of rules) {
      if (cidrMatch(ip, item.cidr)) return item;
    }
    return null;
  }

  /** geo 等值匹配：`country|region` 全等优先；仅国家级规则（region 空）匹配该国任意地区 */
  private firstGeoHit(map: Map<string, SnapshotGeo>, geo: IpGeo): SnapshotGeo | null {
    const exact = map.get(geoKey(geo.country, geo.region));
    if (exact) return exact;
    return map.get(geoKey(geo.country, '')) ?? null;
  }

  /**
   * 管理员保护三源（F10.22 铁律）：活跃 AdminSession.ip（30min）∪ wafTrustedIps ∪ 本机网卡。
   * 命中 → 跳过白/黑名单判定直接放行——任何黑名单/地域规则配置错误都拦不到管理员。
   */
  async isProtectedIp(ip: string | null | undefined): Promise<boolean> {
    const raw = typeof ip === 'string' ? normalizeIp(ip) : '';
    if (!raw) return false;
    try {
      const trusted = await this.trustedIpCidrs();
      // 本机与受信 CIDR 判定不需要查库
      if (this.isLocalOrTrusted(raw, trusted)) return true;
      const since = new Date(Date.now() - 30 * 60_000);
      const sessions = await this.prisma.adminSession
        .findMany({ where: { revoked: false, lastSeenAt: { gte: since }, ip: { not: null } }, select: { ip: true } })
        .catch(() => [] as Array<{ ip: string | null }>);
      for (const s of sessions) {
        const key = s.ip ? normalizeIp(s.ip) : '';
        if (!key) continue;
        if (key === raw || this.isLocalOrTrusted(key, trusted)) return true;
      }
      return false;
    } catch (e) {
      // 保护判定失败按"不保护"处理（fail-open 放行链路照旧）
      this.logger.warn(`管理员保护判定失败: ${String(e)}`);
      return false;
    }
  }

  /** wafProtectedIps 可见入口：活跃管理会话 IP + wafTrustedIps 解析结果 + 本机地址 */
  async protectedIpList(): Promise<string[]> {
    const set = new Set<string>();
    for (const ip of listLocalMachineIps()) set.add(ip);
    const trusted = await this.trustedIpCidrs();
    for (const t of trusted) {
      set.add(cidrToText(t));
    }
    try {
      const since = new Date(Date.now() - 30 * 60_000);
      const sessions = await this.prisma.adminSession
        .findMany({ where: { revoked: false, lastSeenAt: { gte: since }, ip: { not: null } }, select: { ip: true } })
        .catch(() => [] as Array<{ ip: string | null }>);
      for (const s of sessions) {
        const key = s.ip ? normalizeIp(s.ip) : '';
        if (key) set.add(key);
      }
    } catch {
      /* 会话查询失败只少展示几项 */
    }
    return [...set].filter(Boolean);
  }

  /** wafTrustedIps → Cidr[]（每次实时解析，配置热生效；非法项跳过） */
  private async trustedIpCidrs(): Promise<Cidr[]> {
    try {
      const cfg = await this.appConfig.get();
      const out: Cidr[] = [];
      for (const item of (cfg.wafTrustedIps ?? '').split(',')) {
        const cidr = parseCidr(item);
        if (cidr) out.push(cidr);
        if (out.length >= MAX_TRUSTED_ITEMS) break;
      }
      return out;
    } catch {
      return [];
    }
  }

  private isLocalOrTrusted(ip: string, trusted: readonly Cidr[]): boolean {
    for (const local of listLocalMachineIps()) {
      if (local === ip) return true;
    }
    return cidrMatchAny(ip, trusted);
  }

  /* ------------------------------ CRUD / 导入 ------------------------------ */

  list(): Promise<WafAccessRule[]> {
    return this.prisma.wafAccessRule.findMany({ orderBy: [{ list: 'asc' }, { createdAt: 'desc' }] });
  }

  /** 校验并规范化入参；非法抛 400（GraphQL 直接透传 message） */
  private normalizeInput(input: {
    list?: string | null;
    kind?: string | null;
    pattern?: string | null;
    country?: string | null;
    region?: string | null;
    method?: string | null;
    note?: string | null;
    enabled?: boolean | null;
  }): Required<Pick<WafAccessRule, 'list' | 'kind' | 'pattern' | 'country' | 'region' | 'method' | 'enabled'>> & { note: string | null } {
    const list = input.list === 'whitelist' ? 'whitelist' : input.list === 'blacklist' ? 'blacklist' : '';
    if (!list) throw new BadRequestException('list 只支持 whitelist / blacklist');
    const kind = input.kind === 'geo' ? 'geo' : input.kind === 'cidr' ? 'cidr' : '';
    if (!kind) throw new BadRequestException('kind 只支持 cidr / geo');
    let pattern = '';
    let country = '';
    let region = '';
    if (kind === 'cidr') {
      const normalized = normalizeCidrText(String(input.pattern ?? ''));
      if (!normalized) throw new BadRequestException(`CIDR 格式非法：${String(input.pattern ?? '')}`);
      pattern = normalized;
    } else {
      country = String(input.country ?? '').trim();
      if (!country) throw new BadRequestException('地域规则必须填写国家');
      if (country.length > 100) throw new BadRequestException('国家名过长（上限 100 字符）');
      // geoKey 用 '|' 作分隔符，名称里带 '|' 会拼出能匹配别人的键（如 A|B 伪造 A 地区 B）
      if (country.includes('|')) throw new BadRequestException('国家名不能包含分隔符 |');
      region = String(input.region ?? '').trim();
      if (region.length > 100) throw new BadRequestException('地区名过长（上限 100 字符）');
      if (region.includes('|')) throw new BadRequestException('地区名不能包含分隔符 |');
    }
    const method = input.method === 'status403' ? 'status403' : 'drop';
    const note = input.note ? String(input.note).slice(0, 255) : null;
    return { list, kind, pattern, country, region, method, enabled: input.enabled !== false, note };
  }

  async create(input: Parameters<WafAccessService['normalizeInput']>[0]): Promise<WafAccessRule> {
    const data = this.normalizeInput(input);
    await this.assertNotDuplicate(data);
    const row = await this.prisma.wafAccessRule.create({ data });
    this.invalidate();
    return row;
  }

  async update(id: string, input: Parameters<WafAccessService['normalizeInput']>[0]): Promise<WafAccessRule> {
    const data = this.normalizeInput(input);
    const existing = await this.prisma.wafAccessRule.findUnique({ where: { id } });
    if (!existing) throw new BadRequestException(`规则不存在：${id}`);
    await this.assertNotDuplicate(data, id);
    const row = await this.prisma.wafAccessRule.update({ where: { id }, data });
    this.invalidate();
    return row;
  }

  async toggle(id: string, enabled: boolean): Promise<WafAccessRule> {
    const row = await this.prisma.wafAccessRule.update({ where: { id }, data: { enabled: enabled === true } });
    this.invalidate();
    return row;
  }

  async remove(id: string): Promise<boolean> {
    await this.prisma.wafAccessRule.delete({ where: { id } });
    this.invalidate();
    return true;
  }

  /**
   * 批量导入（F10.22）：每行一条，CIDR 行 `10.0.0.0/8`，地域行 `国家` 或 `国家/地区`。
   * 非法行跳过计数返回（skipped 不中断）；按 (list, kind, pattern/country+region) 去重。
   */
  async importRules(list: string, kind: string, lines: readonly string[]): Promise<{ imported: number; skipped: string[] }> {
    const skipped: string[] = [];
    let imported = 0;
    const seen = new Set<string>();
    const items = lines.slice(0, MAX_IMPORT_LINES);
    for (const raw of items) {
      const line = String(raw ?? '').trim();
      if (!line) continue;
      try {
        if (kind === 'cidr') {
          const normalized = normalizeCidrText(line);
          if (!normalized) throw new Error('CIDR 格式非法');
          const key = `${list}|cidr|${normalized}`;
          if (seen.has(key)) {
            skipped.push(line);
            continue;
          }
          seen.add(key);
          await this.prisma.wafAccessRule.create({ data: { list, kind, pattern: normalized, method: 'drop' } });
          imported += 1;
        } else if (kind === 'geo') {
          // 地域行格式：`国家` 或 `国家/地区`；超过一个斜杠视为非法行
          const parts = line.split('/');
          if (parts.length > 2) throw new Error('地域格式非法');
          const country = parts[0].trim();
          const region = parts.length === 2 ? parts[1].trim() : '';
          if (!country || country.length > 100 || region.length > 100) throw new Error('地域格式非法');
          if (country.includes('|') || region.includes('|')) throw new Error('地域名不能包含分隔符 |');
          const key = `${list}|geo|${geoKey(country, region)}`;
          if (seen.has(key)) {
            skipped.push(line);
            continue;
          }
          seen.add(key);
          await this.prisma.wafAccessRule.create({ data: { list, kind, country, region, method: 'drop' } });
          imported += 1;
        } else {
          throw new Error('kind 只支持 cidr / geo');
        }
      } catch (e) {
        skipped.push(line);
        this.logger.debug(`WAF 导入跳过行「${line}」: ${String(e)}`);
      }
    }
    this.invalidate();
    return { imported, skipped };
  }

  /** 去重：同 (list, kind, pattern/country+region) 已存在则拒绝（400）；excludeId 供编辑排除自身 */
  private async assertNotDuplicate(
    data: {
      list: string;
      kind: string;
      pattern: string;
      country: string;
      region: string;
    },
    excludeId?: string,
  ): Promise<void> {
    if (data.kind === 'geo') {
      // 判定用的是 geoKey（小写全等），去重必须同口径。
      // 否则 'China' 与 'china' 会各存一条，快照 Map 后者覆盖前者，
      // 界面显示两条却只有一条真正生效——排查时极易误判。
      const rows = await this.prisma.wafAccessRule.findMany({
        where: { list: data.list, kind: 'geo' },
        select: { id: true, country: true, region: true },
      });
      const key = geoKey(data.country, data.region);
      if (rows.some((row) => row.id !== excludeId && geoKey(row.country ?? '', row.region ?? '') === key)) {
        throw new BadRequestException('相同名单下已存在完全相同的规则（去重拒绝）');
      }
      return;
    }
    const dup = await this.prisma.wafAccessRule.findFirst({
      where: { list: data.list, kind: data.kind, pattern: data.pattern, ...(excludeId ? { id: { not: excludeId } } : {}) },
    });
    if (dup) {
      throw new BadRequestException('相同名单下已存在完全相同的规则（去重拒绝）');
    }
  }
}
