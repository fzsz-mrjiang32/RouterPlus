import { Injectable, Logger, Optional } from '@nestjs/common';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import { isLocalMachineIp, listLocalMachineIps, normalizeIp } from '../common/local-ip';
import { normalizeCrawlerOptions, type CrawlerAutoBanOptions } from './crawler.service';
import { PluginKernelService } from '../plugins/kernel/plugin-kernel.service';

/**
 * v0.11.4 智能反爬自动封禁。
 *
 * 设计要点：
 * - **不阻塞转发**：由 traffic.service 落库后 fire-and-forget 调用，异常只记日志；
 * - **滑动窗口**：只统计「爬虫分 ≥ 阈值」的次数，单次高分不封，避免误杀；
 * - **网段聚合**：同一 /24（可配）内被封 IP 数达到阈值时封整段，
 *   对付轮换 IP 的爬虫；封禁仍走 BannedIpService，与手工封禁同一张表、同一套豁免；
 * - **防重复**：已封禁的 IP 在封禁期内不再重复写库。
 */

interface WindowEntry {
  /** 达标时间戳（毫秒），只保留窗口内的 */
  hits: number[];
}

/** 网段聚合窗口：记录每个网段最近被封的 IP 集合与时间 */
interface CidrEntry {
  ips: Map<string, number>;
}

const MAX_TRACKED_IPS = 20_000;
const MAX_TRACKED_CIDRS = 5_000;

/** IPv4 → 网段基址文本（如 203.0.113.7 /24 → 203.0.113.0/24）；非 IPv4 返回 null */
export function ipv4Cidr(ip: string, prefix: number): string | null {
  const parts = String(ip ?? '').trim().split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  if (prefix < 0 || prefix > 32) return null;
  const value = ((nums[0] << 24) | (nums[1] << 16) | (nums[2] << 8) | nums[3]) >>> 0;
  const mask = prefix === 0 ? 0 : (0xffffffff << (32 - prefix)) >>> 0;
  const base = (value & mask) >>> 0;
  const text = [(base >>> 24) & 255, (base >>> 16) & 255, (base >>> 8) & 255, base & 255].join('.');
  return `${text}/${prefix}`;
}

@Injectable()
export class CrawlerAutoBanService {
  private readonly logger = new Logger(CrawlerAutoBanService.name);
  private readonly windows = new Map<string, WindowEntry>();
  private readonly cidrs = new Map<string, CidrEntry>();
  /** ip → 已自动封禁到的到期时间（毫秒；0=永久），避免重复写库 */
  private readonly banned = new Map<string, number>();

  constructor(
    private readonly appConfig: AppConfigService,
    private readonly prisma: PrismaService,
    /** v0.11.4 插件内核：自动封禁也走 `ban:applied`，插件无需区分手工/自动来源 */
    @Optional() private readonly pluginKernel?: PluginKernelService,
  ) {}

  /** 供设置页展示：最近自动封禁数量（进程内统计，重启清零） */
  private autoBannedCount = 0;

  get stats(): { autoBanned: number; trackedIps: number; trackedCidrs: number } {
    return {
      autoBanned: this.autoBannedCount,
      trackedIps: this.windows.size,
      trackedCidrs: this.cidrs.size,
    };
  }

  /**
   * 观察一条已落库流量的爬虫分。
   * 任何异常都吞掉——自动封禁失败绝不影响转发与落库。
   */
  async observe(input: { ip: string | null | undefined; score: number | null | undefined }): Promise<void> {
    try {
      const ip = String(input.ip ?? '').trim().replace(/^::ffff:/i, '');
      const score = Number(input.score);
      if (!ip || !Number.isFinite(score)) return;

      const options = await this.options();
      if (!options.enabled || !options.autoBan.enabled) return;
      if (score < options.autoBan.score) return;

      const now = Date.now();
      const windowMs = options.autoBan.windowMin * 60_000;
      const entry = this.windows.get(ip) ?? { hits: [] };
      entry.hits = entry.hits.filter((t) => now - t <= windowMs);
      entry.hits.push(now);
      this.windows.set(ip, entry);
      if (this.windows.size > MAX_TRACKED_IPS) this.pruneWindows(now, windowMs);

      if (entry.hits.length < options.autoBan.hits) return;
      // 达标：清空窗口，避免同一次爆发连续触发
      entry.hits = [];
      await this.banIp(ip, score, options.autoBan);
      await this.maybeBanCidr(ip, options.autoBan);
    } catch (e) {
      this.logger.warn(`自动封禁异常（不影响转发）: ${String(e)}`);
    }
  }

  private async options(): Promise<{ enabled: boolean; autoBan: CrawlerAutoBanOptions }> {
    try {
      const cfg = await this.appConfig.get();
      const normalized = normalizeCrawlerOptions(cfg.crawlerConfig);
      return { enabled: normalized.enabled, autoBan: normalized.autoBan };
    } catch {
      // 配置读不到时按「不自动封禁」处理：宁可漏封，不可误封
      return { enabled: false, autoBan: normalizeCrawlerOptions('').autoBan };
    }
  }

  private async banIp(ip: string, score: number, options: CrawlerAutoBanOptions): Promise<void> {
    const now = Date.now();
    const previous = this.banned.get(ip);
    if (previous !== undefined && (previous === 0 || previous > now)) return;

    const expiresAt = options.ttlHours > 0 ? new Date(now + options.ttlHours * 3600_000) : null;
    try {
      // 保护判定：本机 / 管理员会话 IP / 私网一律不自动封（宁可漏封，不可把自己锁死）
      if (await this.isProtected(ip)) return;
      const method = options.method === 'status403' ? 'status403' : 'drop';
      // 直接写表：与手工封禁同一张 BannedIp，BannedIpService 1.5s 快照自然生效
      await this.prisma.bannedIp.upsert({
        where: { ip },
        update: { reason: `智能反爬自动封禁（爬虫分 ${score}）`, expiresAt, method },
        create: { ip, reason: `智能反爬自动封禁（爬虫分 ${score}）`, expiresAt, method },
      });
      this.banned.set(ip, expiresAt ? expiresAt.getTime() : 0);
      this.autoBannedCount += 1;
      this.logger.log(`自动封禁 ${ip}（爬虫分 ${score}，时长 ${options.ttlHours || '永久'}h）`);
      void this.pluginKernel?.runHook('ban:applied', { ip, method, reason: `智能反爬自动封禁（爬虫分 ${score}）`, auto: true });
    } catch (e) {
      // 已存在同 IP 封禁 / 受保护 IP 等都会抛错，属正常情况，降为 debug
      this.logger.debug(`自动封禁 ${ip} 未生效: ${String(e)}`);
    }
  }

  /**
   * 网段聚合：同一前缀内被封 IP 数达到 cidrMin 时，把整段加入封禁表。
   * cidrPrefix=0 表示关闭聚合。
   */
  private async maybeBanCidr(ip: string, options: CrawlerAutoBanOptions): Promise<void> {
    if (options.cidrPrefix <= 0 || options.cidrPrefix >= 32) return;
    const cidr = ipv4Cidr(ip, options.cidrPrefix);
    if (!cidr) return;

    const now = Date.now();
    const ttlMs = options.ttlHours > 0 ? options.ttlHours * 3600_000 : 0;
    const entry = this.cidrs.get(cidr) ?? { ips: new Map<string, number>() };
    entry.ips.set(ip, now);
    // 只保留仍在封禁期内的 IP（永久封禁 ttl=0 时保留全部）
    if (ttlMs > 0) {
      for (const [key, at] of Array.from(entry.ips.entries())) {
        if (now - at > ttlMs) entry.ips.delete(key);
      }
    }
    this.cidrs.set(cidr, entry);
    if (this.cidrs.size > MAX_TRACKED_CIDRS) this.cidrs.clear();

    if (entry.ips.size < options.cidrMin) return;
    // 已达到聚合条件：封整段，并清空该网段计数（避免重复写）
    entry.ips.clear();
    try {
      const method = options.method === 'status403' ? 'status403' : 'drop';
      await this.prisma.bannedIp.upsert({
        where: { ip: cidr },
        update: { reason: `智能反爬网段封禁（同段 ${options.cidrMin} 个 IP 触发）`, expiresAt: ttlMs > 0 ? new Date(now + ttlMs) : null, method },
        create: { ip: cidr, reason: `智能反爬网段封禁（同段 ${options.cidrMin} 个 IP 触发）`, expiresAt: ttlMs > 0 ? new Date(now + ttlMs) : null, method },
      });
      this.logger.log(`自动封禁网段 ${cidr}（同段 ${options.cidrMin} 个 IP 达标）`);
      void this.pluginKernel?.runHook('ban:applied', { ip: cidr, method, reason: '智能反爬网段封禁', auto: true });
    } catch (e) {
      this.logger.debug(`自动封禁网段 ${cidr} 未生效: ${String(e)}`);
    }
  }

  /** 受保护 IP：本机网卡 / 私网 / 30min 内活跃的管理端会话 IP */
  private async isProtected(ip: string): Promise<boolean> {
    const key = normalizeIp(ip);
    if (!key) return true;
    if (isLocalMachineIp(key)) return true;
    if (listLocalMachineIps().includes(key)) return true;
    // 私网段：内网设备不该被公网反爬规则误伤
    if (/^(10\.|127\.|192\.168\.|169\.254\.|172\.(1[6-9]|2\d|3[01])\.)/.test(key)) return true;
    try {
      const since = new Date(Date.now() - 30 * 60_000);
      const hit = await this.prisma.adminSession.findFirst({
        where: { revoked: false, lastSeenAt: { gte: since }, ip: key },
        select: { id: true },
      });
      return !!hit;
    } catch {
      return false;
    }
  }

  private pruneWindows(now: number, windowMs: number): void {
    for (const [ip, entry] of Array.from(this.windows.entries())) {
      const alive = entry.hits.filter((t) => now - t <= windowMs);
      if (alive.length === 0) this.windows.delete(ip);
      else entry.hits = alive;
    }
  }
}
