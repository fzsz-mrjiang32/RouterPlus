import { BadRequestException, Injectable, Logger, Optional } from '@nestjs/common';
import type { BannedIp } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { isLocalMachineIp, listLocalMachineIps, normalizeIp } from '../common/local-ip';
import { cidrMatch, normalizeCidrText, parseCidr, type Cidr } from '../common/cidr';
import { PluginKernelService } from '../plugins/kernel/plugin-kernel.service';

/** 整表快照缓存 TTL：与设备封禁同档 */
const CACHE_TTL_MS = 1_500;

interface SnapshotEntry {
  expiresAt: number | null;
  /** drop=丢弃连接（落库 999）/ status403=返回 403 */
  method: string;
}

/**
 * IP 封禁：代理热路径只查内存快照，写操作主动失效。
 * expiresAt 已过期的记录在判定阶段视为未封禁，并延迟清理数据库。
 */
@Injectable()
export class BannedIpService {
  private readonly logger = new Logger(BannedIpService.name);
  private cache = new Map<string, SnapshotEntry>();
  /** v0.11.4：CIDR 封禁项（智能反爬网段封禁 / 手工封段），与精确 IP 同表同快照 */
  private cidrCache: Array<{ cidr: Cidr; text: string; entry: SnapshotEntry }> = [];
  private cachedAt = 0;
  /** 白名单快照：与封禁表同 TTL 一起刷新，命中者直接放行 */
  private whitelist = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    /** v0.11.4 插件内核：封禁落地后触发 `ban:applied`（Optional，裁剪部署/单测不受影响） */
    @Optional() private readonly pluginKernel?: PluginKernelService,
  ) {}

  invalidate(): void {
    this.cachedAt = 0;
  }

  private async snapshot(): Promise<Map<string, SnapshotEntry>> {
    if (Date.now() - this.cachedAt < CACHE_TTL_MS) return this.cache;
    const rows = await this.prisma.bannedIp.findMany({ select: { ip: true, expiresAt: true, method: true } });
    const exact = new Map<string, SnapshotEntry>();
    const cidrs: Array<{ cidr: Cidr; text: string; entry: SnapshotEntry }> = [];
    for (const r of rows) {
      const text = r.ip.trim();
      const entry: SnapshotEntry = {
        expiresAt: r.expiresAt ? r.expiresAt.getTime() : null,
        method: r.method === 'status403' ? 'status403' : 'drop',
      };
      // 带 / 的条目按 CIDR 处理；解析失败的按精确 IP 存（不至于整表失效）
      if (text.includes('/')) {
        const cidr = parseCidr(text);
        if (cidr) {
          cidrs.push({ cidr, text, entry });
          continue;
        }
      }
      exact.set(text, entry);
    }
    this.cache = exact;
    this.cidrCache = cidrs;
    // 白名单与封禁表共用一次快照刷新；老库尚无 IpMeta 表时降级为空集合，
    // 不影响既有封禁判定（也让只 mock 了 bannedIp 的单测继续通过）。
    try {
      const white = await this.prisma.ipMeta.findMany({ where: { whitelisted: true }, select: { ip: true } });
      this.whitelist = new Set(white.map((r) => r.ip.trim().replace(/^::ffff:/i, '')));
    } catch {
      this.whitelist = new Set<string>();
    }
    this.cachedAt = Date.now();
    return this.cache;
  }

  /**
   * 封禁命中时返回其处置方式（未封禁 / 已过期返回 null）。
   * 中间件据此选择「丢弃连接（999）」或「返回 403」。
   */
  async banEntry(ip: string | null | undefined): Promise<SnapshotEntry | null> {
    const key = typeof ip === 'string' ? ip.trim().replace(/^::ffff:/i, '') : '';
    if (!key) return null;
    try {
      const snap = await this.snapshot();
      let entry = snap.get(key) ?? null;
      if (!entry) {
        // v0.11.4：精确未命中时按 CIDR 兜底（网段封禁）
        for (const item of this.cidrCache) {
          if (cidrMatch(key, item.cidr)) {
            entry = item.entry;
            break;
          }
        }
      }
      if (!entry) return null;
      // 可信 IP 放行：即使仍在封禁表中也不拦截（白名单优先于封禁）
      if (this.whitelist.has(key)) return null;
      if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
        void this.prisma.bannedIp
          .deleteMany({ where: { expiresAt: { lt: new Date() } } })
          .then(() => this.invalidate())
          .catch(() => undefined);
        return null;
      }
      return entry;
    } catch (e) {
      this.logger.warn(`读取 IP 封禁表失败，沿用旧快照: ${String(e)}`);
      const entry = this.cache.get(key) ?? null;
      if (!entry) return null;
      if (this.whitelist.has(key)) return null;
      return entry.expiresAt === null || entry.expiresAt > Date.now() ? entry : null;
    }
  }

  async isBanned(ip: string | null | undefined): Promise<boolean> {
    return (await this.banEntry(ip)) !== null;
  }

  /**
   * 受保护 IP 集合：「访问控制台的机器」+ 服务端自身地址。
   *
   * 「本机」的业务语义是——正在用控制台的那台机器（管理员）：
   * 封禁它等于把自己锁在控制台外面。因此保护范围是
   *   1) 当前请求来源 IP；
   *   2) 活跃管理会话的登录 IP（30 分钟内有活动的未撤销会话）；
   *   3) 服务端自身网卡地址（回环 / 私网），作为兜底防止误伤内网访问。
   */
  async protectedIps(requesterIp?: string | null): Promise<string[]> {
    const set = new Set<string>();
    const since = new Date(Date.now() - 30 * 60_000);
    const sessions = await this.prisma.adminSession
      .findMany({ where: { revoked: false, lastSeenAt: { gte: since } }, select: { ip: true } })
      .catch(() => [] as Array<{ ip: string | null }>);
    for (const s of sessions) {
      const key = s.ip ? normalizeIp(s.ip) : '';
      if (key) set.add(key);
    }
    const requester = requesterIp ? normalizeIp(requesterIp) : '';
    if (requester) set.add(requester);
    for (const ip of listLocalMachineIps()) set.add(ip);
    return [...set].filter(Boolean);
  }

  async ban(
    ip: string,
    reason?: string,
    expiresAt?: Date | null,
    protectedIps?: string[],
    method?: string,
  ): Promise<BannedIp> {
    const raw = String(ip ?? '').trim();
    // v0.11.4：允许封禁 CIDR 网段（智能反爬聚合 / 手工封段）；普通 IP 走原归一化
    const isCidrInput = raw.includes('/');
    const key = isCidrInput ? normalizeCidrText(raw) : normalizeIp(raw);
    if (!key) throw new BadRequestException({ status: 400, msg: 'ip 不能为空或格式非法', data: null });
    // 硬性保护：访问控制台的机器（含当前请求来源）与服务端自身地址，封了等于把自己锁死。
    // 纯字符串 message：GraphQL 会把异常 message 直接透传给前端展示。
    if (!isCidrInput && (isLocalMachineIp(key) || (protectedIps ?? []).includes(key))) {
      throw new BadRequestException('这是访问控制台的机器的 IP，封禁后你自己也会被挡在控制台外，已拒绝');
    }
    const m = method === 'status403' ? 'status403' : 'drop';
    const row = await this.prisma.bannedIp.upsert({
      where: { ip: key },
      update: { reason: reason?.trim() || null, expiresAt: expiresAt ?? null, method: m },
      create: { ip: key, reason: reason?.trim() || null, expiresAt: expiresAt ?? null, method: m },
    });
    this.invalidate();
    this.logger.warn(`IP 已封禁: ${key}（${m === 'status403' ? '403' : '丢弃连接'}）${expiresAt ? ` 至 ${expiresAt.toISOString()}` : ''}`);
    // 插件内核切点：手工封禁与自动封禁走同一条路径，插件不必区分来源
    if (this.pluginKernel) {
      void this.pluginKernel.runHook('ban:applied', { ip: key, method: m, reason: reason?.trim() || null, expiresAt: expiresAt?.toISOString() ?? null });
    }
    return row;
  }

  async unban(ip: string): Promise<boolean> {
    const key = typeof ip === 'string' ? ip.trim().replace(/^::ffff:/i, '') : '';
    if (!key) return false;
    await this.prisma.bannedIp.deleteMany({ where: { ip: key } });
    this.invalidate();
    this.logger.log(`IP 已解封: ${key}`);
    return true;
  }

  list(): Promise<BannedIp[]> {
    return this.prisma.bannedIp.findMany({ orderBy: { createdAt: 'desc' } });
  }
}
