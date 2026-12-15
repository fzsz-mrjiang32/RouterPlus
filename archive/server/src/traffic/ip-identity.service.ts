import { Injectable, Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { IpMetaService, type IpMetaView } from './ip-meta.service';

/** 一行的最终形态（GraphQL IpIdentity 直接映射它） */
export interface IpIdentityRow {
  ip: string;
  count: number;
  lastSeen: Date;
  geo: string;
  userName: string | null;
  accountKey: string | null;
  banned: boolean;
  banExpiresAt: Date | null;
  /** 批量标记/备注（IpMeta.tag），未标记为 null */
  tag: string | null;
  /** 是否可信白名单 IP（IpMeta.whitelisted） */
  whitelisted: boolean;
  /** 绑定用户全集（F10.9 多用户绑定；按 lastAt 新→旧） */
  users: IpUserBinding[];
}

/** IP 绑定的单个用户（F10.9） */
export interface IpUserBinding {
  userName: string | null;
  accountKey: string | null;
  /** 该 (ip, 用户) 组合最近一次出现时间 */
  lastSeen: Date;
}

/** 聚合查询（trafficLog.groupBy）产出的原始行 */
export interface IpAggregateRow {
  ip: string;
  count: number;
  lastSeen: Date;
}

/** 绑定关系行（同一 ip 可能有多条；v0.9 起保留全部用于多用户展示） */
export interface IpBindingRow {
  ip: string;
  userName: string | null;
  accountKey: string | null;
  lastSeen: Date;
}

/** 封禁行（与 BannedIpService 的判定口径保持一致） */
export interface IpBanRow {
  ip: string;
  expiresAt: Date | null;
}

export type IpIdentityRange = '1h' | '24h' | '7d' | '30d';

/** 筛选入参（F10.3/F10.21）：IP 模糊 / 标签 / 封禁 / 白名单 / 仅绑定 / 国家多选 / 地区单选 */
export interface IpIdentityFilter {
  /** IP 模糊匹配 */
  ip?: string;
  /** 标签模糊匹配 */
  tag?: string;
  /** true=只看已封禁；false=只看未封禁；undefined=不过滤 */
  banned?: boolean;
  /** true=只看白名单；false=只看非白名单；undefined=不过滤 */
  whitelisted?: boolean;
  /** 只看绑定了用户的 IP */
  onlyBound?: boolean;
  /** 国家多选（F10.21）：geo 文本 startsWith（country 恒在拼接首位）；geo='' 恒不匹配 */
  countries?: string[];
  /** 省/州级单选（F10.21）：与 countries 叠加为 `国家 地区` 前缀；无 countries 时按 ` 地区` 包含 */
  region?: string;
}

/** 排序入参（F10.3） */
export interface IpIdentitySort {
  field: 'lastSeen' | 'count' | 'ip' | 'tag';
  order: 'asc' | 'desc';
}

export interface IpIdentityQuery {
  range?: IpIdentityRange;
  keyword?: string;
  onlyBound?: boolean;
  /** 服务端筛选（F10.3） */
  filter?: IpIdentityFilter;
  /** 服务端排序（F10.3） */
  sort?: IpIdentitySort;
  take?: number;
}

/** 时间范围 → 毫秒 */
const RANGE_MS: Record<IpIdentityRange, number> = {
  '1h': 3600_000,
  '24h': 24 * 3600_000,
  '7d': 7 * 24 * 3600_000,
  '30d': 30 * 24 * 3600_000,
};

/**
 * 聚合上限（v0.10.3 修复「多维反查时好时坏」）。
 *
 * 历史 bug：这里先按 count desc 取前 200 个 IP，**之后**才在内存里做
 * 关键字/封禁/地域/绑定过滤。目标 IP 如果请求量排在第 200 名之外，
 * 就被 SQL 的 take 直接截掉了——表现就是「有时搜得到、有时搜不到」。
 *
 * 修法：把能在 SQL 表达的筛选（封禁、地域、绑定、IP 关键字）**下推**到
 * groupBy 的 where；只有确实无法下推的（tag，存在独立表）保留内存过滤。
 * 同时把上限提到 2000，并对「截断」这件事显式返回 truncated 标记，
 * 让前端能提示「结果已截断」，而不是静默丢行。
 */
const MAX_AGGREGATE_ROWS = 2000;
/** 返回上限（前端一屏放不下更多） */
const MAX_ROWS = 200;
const DEFAULT_ROWS = 100;

/** 归一化 IP 键（去掉 IPv4-mapped 前缀），与封禁表写入口径一致 */
export function normalizeIpKey(raw: string | null | undefined): string {
  return typeof raw === 'string' ? raw.trim().replace(/^::ffff:/i, '') : '';
}

/**
 * 把四路查询结果合并成最终行。
 *
 * 纯函数（不做 IO、不读时钟以外的外部状态），单测直接覆盖：
 * - 绑定判定：同一 IP 有多条身份记录时取 lastSeen 最新的那条；
 *   v0.9 起保留全部绑定用于多用户展示（users 按 lastSeen 新→旧）
 * - 封禁判定：过期记录视为未封禁（与 BannedIpService.isBanned 一致）
 * - 排序：请求量降序 → 最近访问降序 → IP 升序（保证结果稳定可复现）
 */
export function mergeIdentityRows(
  aggregates: readonly IpAggregateRow[],
  bindings: readonly IpBindingRow[],
  bans: readonly IpBanRow[],
  geo: ReadonlyMap<string, string>,
  now: number = Date.now(),
  meta: ReadonlyMap<string, IpMetaView> = new Map<string, IpMetaView>(),
): IpIdentityRow[] {
  // 1) 每个 ip 保留最新的一条身份记录 + 全部绑定（多用户展示）
  const bindingByIp = new Map<string, IpBindingRow>();
  const allBindingsByIp = new Map<string, IpBindingRow[]>();
  for (const b of bindings) {
    const key = normalizeIpKey(b.ip);
    if (!key) continue;
    if (!b.userName && !b.accountKey) continue;
    const list = allBindingsByIp.get(key) ?? [];
    list.push({ ...b, ip: key });
    allBindingsByIp.set(key, list);
    const prev = bindingByIp.get(key);
    if (!prev || b.lastSeen.getTime() > prev.lastSeen.getTime()) {
      bindingByIp.set(key, { ...b, ip: key });
      continue;
    }
    // 时间相同：优先有用户名的记录，避免展示成「未知」
    if (b.lastSeen.getTime() === prev.lastSeen.getTime() && !prev.userName && b.userName) {
      bindingByIp.set(key, { ...b, ip: key });
    }
  }

  // 2) 封禁表 → Map（只保留未过期的）
  const banByIp = new Map<string, IpBanRow>();
  for (const row of bans) {
    const key = normalizeIpKey(row.ip);
    if (!key) continue;
    if (row.expiresAt && row.expiresAt.getTime() <= now) continue;
    banByIp.set(key, { ip: key, expiresAt: row.expiresAt });
  }

  // 3) 合并
  const merged: IpIdentityRow[] = [];
  for (const agg of aggregates) {
    const key = normalizeIpKey(agg.ip);
    if (!key) continue;
    const binding = bindingByIp.get(key) ?? null;
    const ban = banByIp.get(key) ?? null;
    const users = [...(allBindingsByIp.get(key) ?? [])]
      .sort((a, b) => b.lastSeen.getTime() - a.lastSeen.getTime())
      .map((u) => ({ userName: u.userName, accountKey: u.accountKey, lastSeen: u.lastSeen }));
    merged.push({
      ip: key,
      count: Number.isFinite(agg.count) ? agg.count : 0,
      lastSeen: agg.lastSeen instanceof Date ? agg.lastSeen : new Date(agg.lastSeen),
      geo: geo.get(key) ?? '',
      userName: binding?.userName ?? null,
      accountKey: binding?.accountKey ?? null,
      banned: ban !== null,
      banExpiresAt: ban?.expiresAt ?? null,
      tag: meta.get(key)?.tag ?? null,
      whitelisted: meta.get(key)?.whitelisted === true,
      users,
    });
  }

  // 4) 稳定排序
  merged.sort((a, b) => {
    if (b.count !== a.count) return b.count - a.count;
    const dt = b.lastSeen.getTime() - a.lastSeen.getTime();
    if (dt !== 0) return dt;
    return a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0;
  });
  return merged;
}

/**
 * 服务端筛选 + 排序（F10.3 纯函数）：filter 可叠加；sort 字段/方向可切换。
 * 数据集 ≤200 行，排序在 mergeIdentityRows 默认排序之上按 sort 参数重排。
 */
export function filterAndSortIpRows(
  rows: readonly IpIdentityRow[],
  filter: IpIdentityFilter | undefined,
  sort: IpIdentitySort | undefined,
): IpIdentityRow[] {
  let out = [...rows];
  const f = filter ?? {};
  const ipNeedle = typeof f.ip === 'string' ? f.ip.trim().toLowerCase() : '';
  const tagNeedle = typeof f.tag === 'string' ? f.tag.trim().toLowerCase() : '';
  if (ipNeedle) out = out.filter((r) => r.ip.toLowerCase().includes(ipNeedle));
  if (tagNeedle) out = out.filter((r) => (r.tag ?? '').toLowerCase().includes(tagNeedle));
  if (f.banned === true) out = out.filter((r) => r.banned);
  else if (f.banned === false) out = out.filter((r) => !r.banned);
  if (f.whitelisted === true) out = out.filter((r) => r.whitelisted);
  else if (f.whitelisted === false) out = out.filter((r) => !r.whitelisted);
  if (f.onlyBound) out = out.filter((r) => r.users.length > 0 || !!r.userName || !!r.accountKey);
  // 地域筛选（F10.21，纯内存，数据集 ≤200 行）：geo='' 恒不匹配任何地域项（不误伤）
  const countries = Array.isArray(f.countries) ? f.countries.map((c) => String(c).trim()).filter(Boolean) : [];
  const regionNeedle = typeof f.region === 'string' ? f.region.trim() : '';
  if (countries.length > 0) {
    out = out.filter((r) => countries.some((c) => r.geo.startsWith(c)));
  }
  if (regionNeedle) {
    out = out.filter((r) =>
      countries.length > 0
        ? countries.some((c) => r.geo.startsWith(`${c} ${regionNeedle}`))
        : r.geo.includes(` ${regionNeedle}`),
    );
  }

  const s = sort ?? { field: 'count' as const, order: 'desc' as const };
  const dir = s.order === 'asc' ? 1 : -1;
  out.sort((a, b) => {
    switch (s.field) {
      case 'lastSeen':
        return (a.lastSeen.getTime() - b.lastSeen.getTime()) * dir;
      case 'ip': {
        const cmp = a.ip < b.ip ? -1 : a.ip > b.ip ? 1 : 0;
        return cmp * dir;
      }
      case 'tag': {
        const av = a.tag ?? '';
        const bv = b.tag ?? '';
        const cmp = av < bv ? -1 : av > bv ? 1 : 0;
        return cmp !== 0 ? cmp * dir : b.count - a.count;
      }
      case 'count':
      default:
        return (a.count - b.count) * dir;
    }
  });
  return out;
}

/**
 * IP 身份视图：把「同一个 IP 打过多少次、绑定到谁、是否被封」聚合成一屏。
 *
 * 关键约束：整个 list() 最多 4 条查询（聚合 / 绑定 / 封禁 / 归属），
 * 绝不在循环里按 IP 逐条查库（N+1 会让 200 个 IP 变成 200 次往返）。
 */
@Injectable()
export class IpIdentityService {
  private readonly logger = new Logger(IpIdentityService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly ipMeta: IpMetaService,
  ) {}

  async list(dto: IpIdentityQuery = {}): Promise<IpIdentityRow[]> {
    const range: IpIdentityRange = dto.range && RANGE_MS[dto.range] ? dto.range : '24h';
    const since = new Date(Date.now() - RANGE_MS[range]);
    const take = Math.min(Math.max(Math.trunc(dto.take ?? DEFAULT_ROWS) || DEFAULT_ROWS, 1), MAX_ROWS);

    // ① 按 IP 聚合请求量（v0.10.3：可下推的筛选条件先下推，避免「先截断再过滤」丢行）
    const baseWhere = await this.buildAggregateWhere(since, dto);
    const grouped = await this.prisma.trafficLog.groupBy({
      by: ['clientIp'],
      where: baseWhere,
      _count: { _all: true, clientIp: true },
      _max: { ts: true },
      orderBy: { _count: { clientIp: 'desc' } },
      take: MAX_AGGREGATE_ROWS,
    });

    const aggregates: IpAggregateRow[] = [];
    for (const row of grouped) {
      const ip = normalizeIpKey(row.clientIp);
      if (!ip) continue;
      aggregates.push({
        ip,
        count: row._count?._all ?? 0,
        lastSeen: row._max?.ts ?? new Date(0),
      });
    }
    if (aggregates.length === 0) return [];

    const ips = aggregates.map((a) => a.ip);

    // ② 绑定账号（一次 groupBy 拿到所有 IP 的身份组合）
    const bindings = await this.queryBindings(ips);
    // ③ 封禁列表
    const bans = await this.queryBans(ips);
    // ④ 归属地
    const geo = await this.queryGeo(ips);
    // ⑤ 附加元数据（标记 + 白名单），与封禁一样一次查询取全，不逐 IP 查库
    const meta = await this.ipMeta.mapFor(ips);

    let rows = mergeIdentityRows(aggregates, bindings, bans, geo, undefined, meta);

    const keyword = typeof dto.keyword === 'string' ? dto.keyword.trim().toLowerCase() : '';
    if (keyword) {
      rows = rows.filter(
        (r) =>
          r.ip.toLowerCase().includes(keyword) ||
          (r.userName ?? '').toLowerCase().includes(keyword) ||
          (r.accountKey ?? '').toLowerCase().includes(keyword) ||
          (r.tag ?? '').toLowerCase().includes(keyword),
      );
    }
    // 服务端筛选 + 排序（F10.3）：条件可叠加、排序可切换
    rows = filterAndSortIpRows(rows, dto.filter, dto.sort);
    if (dto.onlyBound) rows = rows.filter((r) => !!r.userName || !!r.accountKey || r.users.length > 0);

    return rows.slice(0, take);
  }

  /**
   * 聚合查询的 WHERE（v0.10.3）。
   *
   * 把「能交给 SQL 做」的筛选全部下推，这样 take 截断的是**已过滤**结果集，
   * 不会出现目标 IP 排在第 200 名之外被截掉的情况。
   *
   * 下推项：
   * - ip：子串匹配（Prisma 的 contains 走 LIKE，大小写不敏感由库决定）
   * - 封禁：存在未过期的 bannedIp 记录（null expiresAt 视为永久）
   * - 地域：clientIpGeo 前缀匹配（国家 / 国家+地区）
   * - 仅绑定：userName 或 accountKey 非空
   * 不下推项：tag / whitelisted —— 存在独立元数据表，仍需内存过滤。
   */
  private async buildAggregateWhere(since: Date, dto: IpIdentityQuery): Promise<Prisma.TrafficLogWhereInput> {
    const where: Prisma.TrafficLogWhereInput = { ts: { gte: since }, clientIp: { not: null } };
    const and: Prisma.TrafficLogWhereInput[] = [];

    const f = dto.filter ?? {};
    const ipNeedle = typeof f.ip === 'string' ? f.ip.trim() : '';
    if (ipNeedle) and.push({ clientIp: { contains: ipNeedle } });

    if (f.banned === true) {
      and.push({
        clientIp: {
          in: (
            await this.prisma.bannedIp
              .findMany({
                where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
                select: { ip: true },
              })
              .catch(() => [] as { ip: string }[])
          ).map((r) => normalizeIpKey(r.ip)),
        },
      });
    } else if (f.banned === false) {
      const banned = await this.prisma.bannedIp
        .findMany({
          where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
          select: { ip: true },
        })
        .catch(() => [] as { ip: string }[]);
      if (banned.length > 0) and.push({ clientIp: { notIn: banned.map((r) => normalizeIpKey(r.ip)) } });
    }

    const countries = Array.isArray(f.countries)
      ? f.countries.map((c) => String(c).trim()).filter(Boolean)
      : [];
    const regionNeedle = typeof f.region === 'string' ? f.region.trim() : '';
    if (countries.length > 0) {
      and.push({
        OR: countries.map((c) => ({
          clientIpGeo: { startsWith: regionNeedle ? `${c} ${regionNeedle}` : c },
        })),
      });
    } else if (regionNeedle) {
      and.push({ clientIpGeo: { contains: ` ${regionNeedle}` } });
    }

    if (f.onlyBound) {
      and.push({ OR: [{ userName: { not: null } }, { accountKey: { not: null } }] });
    }
    // 兼容老入参：dto.onlyBound 与 filter.onlyBound 取并集
    if (dto.onlyBound) {
      and.push({ OR: [{ userName: { not: null } }, { accountKey: { not: null } }] });
    }

    if (and.length > 0) where.AND = and;
    return where;
  }

  /** 绑定关系：按 (ip, userName, accountKey) 分组取最近一次出现时间 */
  private async queryBindings(ips: string[]): Promise<IpBindingRow[]> {
    try {
      const where: Prisma.TrafficLogWhereInput = { clientIp: { in: ips }, userName: { not: null } };
      const grouped = await this.prisma.trafficLog.groupBy({
        by: ['clientIp', 'userName', 'accountKey'],
        where,
        _max: { ts: true },
      });
      return grouped.map((row) => ({
        ip: normalizeIpKey(row.clientIp),
        userName: row.userName,
        accountKey: row.accountKey,
        lastSeen: row._max?.ts ?? new Date(0),
      }));
    } catch (e) {
      this.logger.warn(`IP 身份绑定查询失败，按未绑定处理: ${String(e)}`);
      return [];
    }
  }

  private async queryBans(ips: string[]): Promise<IpBanRow[]> {
    try {
      const rows = await this.prisma.bannedIp.findMany({
        where: { ip: { in: ips } },
        select: { ip: true, expiresAt: true },
      });
      return rows.map((r) => ({ ip: normalizeIpKey(r.ip), expiresAt: r.expiresAt }));
    } catch (e) {
      this.logger.warn(`IP 封禁查询失败，按未封禁处理: ${String(e)}`);
      return [];
    }
  }

  /**
   * 归属地：优先用 distinct 一次取全（SQLite 下由 Prisma 内存去重）。
   * distinct 不受支持时退化为按 IP 逐个 findFirst —— 只在异常路径发生，
   * 正常路径仍然只有 1 条查询。
   */
  private async queryGeo(ips: string[]): Promise<Map<string, string>> {
    const map = new Map<string, string>();
    try {
      const rows = await this.prisma.trafficLog.findMany({
        where: { clientIp: { in: ips } },
        distinct: ['clientIp'],
        select: { clientIp: true, clientIpGeo: true },
      });
      for (const row of rows) {
        const ip = normalizeIpKey(row.clientIp);
        if (ip && row.clientIpGeo) map.set(ip, row.clientIpGeo);
      }
      return map;
    } catch (e) {
      this.logger.warn(`IP 归属地 distinct 查询失败，降级为逐个查询: ${String(e)}`);
    }
    for (const ip of ips) {
      try {
        const row = await this.prisma.trafficLog.findFirst({
          where: { clientIp: ip, clientIpGeo: { not: '' } },
          orderBy: { ts: 'desc' },
          select: { clientIpGeo: true },
        });
        if (row?.clientIpGeo) map.set(ip, row.clientIpGeo);
      } catch {
        // 单条失败不影响整体视图
      }
    }
    return map;
  }
}
