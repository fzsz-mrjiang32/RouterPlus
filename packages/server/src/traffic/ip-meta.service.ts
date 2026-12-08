import { BadRequestException, Injectable, Logger } from '@nestjs/common';
import type { IpMeta } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';

/** 单次批量上限，与规则/会话批量操作一致 */
const BATCH_LIMIT = 200;
/** 标记文本上限，避免超长备注撑爆展示层 */
const TAG_MAX_LEN = 255;

/**
 * 归一化 IP 列表：去空白、去 IPv4-mapped 前缀、去重。
 * 纯函数，读路径（身份页展示）与写路径（批量接口）共用同一口径。
 */
export function normalizeIps(ips: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(ips)) return [];
  const out = new Set<string>();
  for (const raw of ips) {
    const key = typeof raw === 'string' ? raw.trim().replace(/^::ffff:/i, '') : '';
    if (key) out.add(key);
  }
  return [...out];
}

/** IP 元数据的展示投影（mergeIdentityRows 只需要这两个字段） */
export interface IpMetaView {
  tag: string | null;
  whitelisted: boolean;
}

/**
 * IP 元数据读写：批量标记 + 白名单。
 * 写操作按序 upsert（SQLite 单写者，顺序写避免锁竞争），单次最多 200 条。
 */
@Injectable()
export class IpMetaService {
  private readonly logger = new Logger(IpMetaService.name);

  constructor(private readonly prisma: PrismaService) {}

  private checkBatch(ips: readonly string[]): string[] {
    if (!Array.isArray(ips) || ips.length > BATCH_LIMIT) {
      throw new BadRequestException({ status: 400, msg: 'batch_limit_exceeded', data: null });
    }
    return normalizeIps(ips);
  }

  /** 批量标记/备注；tag 为空串或仅空白时视为清除标记 */
  async tagIps(ips: readonly string[], tag: string): Promise<number> {
    const keys = this.checkBatch(ips);
    if (keys.length === 0) return 0;
    const value = typeof tag === 'string' && tag.trim() ? tag.trim().slice(0, TAG_MAX_LEN) : null;
    for (const ip of keys) {
      await this.prisma.ipMeta.upsert({
        where: { ip },
        update: { tag: value },
        create: { ip, tag: value },
      });
    }
    this.logger.warn(`批量标记 ${keys.length} 个 IP`);
    return keys.length;
  }

  /** 批量设置/取消白名单；返回处理的 IP 数 */
  async setWhitelist(ips: readonly string[], enabled: boolean): Promise<number> {
    const keys = this.checkBatch(ips);
    if (keys.length === 0) return 0;
    for (const ip of keys) {
      await this.prisma.ipMeta.upsert({
        where: { ip },
        update: { whitelisted: enabled === true },
        create: { ip, whitelisted: enabled === true },
      });
    }
    this.logger.warn(`批量${enabled === true ? '加入' : '移出'}白名单 ${keys.length} 个 IP`);
    return keys.length;
  }

  /** 单个 IP 是否白名单（供批量封禁跳过可信 IP） */
  async isWhitelisted(ip: string): Promise<boolean> {
    const key = normalizeIps([ip])[0] ?? '';
    if (!key) return false;
    try {
      const row = await this.prisma.ipMeta.findUnique({
        where: { ip: key },
        select: { whitelisted: true },
      });
      return row?.whitelisted === true;
    } catch {
      return false;
    }
  }

  /** 按 IP 批量取元数据，返回归一化 IP → 行的索引 */
  async mapFor(ips: readonly string[]): Promise<Map<string, IpMeta>> {
    const keys = normalizeIps(ips);
    if (keys.length === 0) return new Map<string, IpMeta>();
    try {
      const rows = await this.prisma.ipMeta.findMany({ where: { ip: { in: keys } } });
      return new Map(rows.map((row) => [normalizeIps([row.ip])[0] ?? row.ip, row]));
    } catch (e) {
      // 尚未执行增量迁移的旧库：身份页照常展示，只是没有标记/白名单状态
      this.logger.warn(`读取 IP 元数据失败，按无标记处理: ${String(e)}`);
      return new Map<string, IpMeta>();
    }
  }
}
