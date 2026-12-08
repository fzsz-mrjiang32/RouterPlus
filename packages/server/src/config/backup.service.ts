import { BadRequestException, Injectable, Logger } from '@nestjs/common';
// 注意：必须是值导入（不能 import type），否则 Nest 拿不到构造函数元数据，DI 直接失败
import { PrismaService } from '../prisma/prisma.service';

/**
 * v0.10.3 备份/恢复：业务数据快照。
 *
 * 历史问题：`exportConfig` 只导出 AppConfig 的 24 个运行时字段，
 * **规则 / 规则组 / 会话 / 封禁 / 证书 / 站点 全部不在白名单**。
 * 用户点「导出配置」以为备份了整站，换机器恢复后规则全没了。
 *
 * 本模块补上业务表：
 * - 只导出「用户可重建的配置类数据」，不导出流量日志（体量大、含隐私）；
 * - 每张表声明 upsert 主键，恢复时按主键幂等覆盖，不产生重复行；
 * - 恢复按依赖顺序执行（规则组 → 规则 → 站点 → 证书 → 封禁 → 会话）；
 * - 全部在一个事务内，任一步失败整体回滚，不会留下半套数据。
 */

/** 参与备份的表（顺序即恢复顺序：被依赖的先写） */
export const BACKUP_TABLES = [
  'ruleGroup',
  'rule',
  'site',
  'certificate',
  'dnsAccount',
  'bannedIp',
  'adminSession',
  'wafAccessRule',
  'crawlerPathMark',
  'ipMeta',
  'userGroup',
] as const;

export type BackupTable = (typeof BACKUP_TABLES)[number];

/** 每张表的行数统计（导出/预览都用它，避免前端猜） */
export interface BackupCounts {
  table: BackupTable;
  rows: number;
}

export interface BackupSnapshot {
  version: number;
  exportedAt: string;
  counts: BackupCounts[];
  data: Partial<Record<BackupTable, unknown[]>>;
}

/** 单表恢复结果 */
export interface RestoreTableResult {
  table: BackupTable;
  incoming: number;
  written: number;
}

export interface RestoreResult {
  tables: RestoreTableResult[];
  totalWritten: number;
}

/**
 * 这些表含敏感字段，导出时脱敏：
 * - adminSession.signKey：会话签名密钥，导出后可在目标机伪造管理会话；
 * - certificate.keyPem：私钥，泄露等于证书被接管；
 * - dnsAccount.apiToken：Cloudflare Token，可直接改 DNS。
 *
 * 口径：**导出时脱敏**（保持结构，字段置空并标 redacted:true），
 * 恢复时脱敏字段一律跳过写入（目标机保留原值，不会把空值覆盖上去）。
 */
const SENSITIVE_FIELDS: Partial<Record<BackupTable, string[]>> = {
  adminSession: ['signKey'],
  certificate: ['keyPem'],
  dnsAccount: ['apiToken'],
};

function bad(message: string): never {
  throw new BadRequestException({ status: 400, msg: message, data: null });
}

@Injectable()
export class BackupService {
  private readonly logger = new Logger(BackupService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** 导出：读全部业务表 + 脱敏 */
  async export(): Promise<BackupSnapshot> {
    const data: Partial<Record<BackupTable, unknown[]>> = {};
    const counts: BackupCounts[] = [];
    for (const table of BACKUP_TABLES) {
      try {
        const rows = (await (this.prisma as unknown as Record<string, { findMany: (a?: unknown) => Promise<unknown[]> }>)[
          table
        ].findMany({})) as Record<string, unknown>[];
        const redacted = this.redactRows(table, rows);
        data[table] = redacted;
        counts.push({ table, rows: redacted.length });
      } catch (e) {
        // 单表读失败（例如旧库缺表）不阻塞整体导出，记 0 行
        this.logger.warn(`导出表 ${table} 失败: ${String(e)}`);
        data[table] = [];
        counts.push({ table, rows: 0 });
      }
    }
    return { version: 2, exportedAt: new Date().toISOString(), counts, data };
  }

  /** 预览：只统计行数，不落库（前端恢复前展示「将写入 N 条」） */
  async preview(snapshot: BackupSnapshot): Promise<BackupCounts[]> {
    this.checkSnapshot(snapshot);
    return BACKUP_TABLES.map((table) => {
      const rows = snapshot.data?.[table];
      return { table, rows: Array.isArray(rows) ? rows.length : 0 };
    });
  }

  /**
   * 恢复：按主键 upsert，单事务。
   *
   * 为什么用 upsert 而不是先删后插：
   * 先删后插一旦中途失败（约束冲突/磁盘满），库里就只剩半套数据；
   * upsert 幂等，重复恢复同一份备份结果一致，且不会误删「备份之后新建的数据」。
   */
  async restore(snapshot: BackupSnapshot): Promise<RestoreResult> {
    this.checkSnapshot(snapshot);
    const tables: RestoreTableResult[] = [];
    let totalWritten = 0;

    await this.prisma.$transaction(
      async (tx) => {
        for (const table of BACKUP_TABLES) {
          const rows = snapshot.data?.[table];
          if (!Array.isArray(rows) || rows.length === 0) {
            tables.push({ table, incoming: 0, written: 0 });
            continue;
          }
          let written = 0;
          for (const raw of rows) {
            const row = this.cleanRow(table, raw);
            if (!row) continue;
            try {
              await (
                tx as unknown as Record<string, { upsert: (a: unknown) => Promise<unknown> }>
              )[table].upsert({ where: { id: row.id }, create: row, update: row });
              written += 1;
            } catch (e) {
              // 单行失败（例如外键缺失）抛出让整个事务回滚，避免半套数据
              throw new BadRequestException({
                status: 400,
                msg: `恢复 ${table} 失败（id=${String(row.id)}）：${String(
                  e instanceof Error ? e.message : e,
                )}`,
                data: null,
              });
            }
          }
          tables.push({ table, incoming: rows.length, written });
          totalWritten += written;
        }
      },
      { timeout: 60_000 },
    );

    return { tables, totalWritten };
  }

  private checkSnapshot(snapshot: BackupSnapshot): void {
    if (!snapshot || typeof snapshot !== 'object') bad('备份内容格式错误');
    if (Number(snapshot.version) !== 2) {
      bad(`备份版本不兼容（需要 2，实际 ${String(snapshot.version)}）`);
    }
    if (!snapshot.data || typeof snapshot.data !== 'object') bad('备份内容缺少 data');
  }

  /** 导出脱敏：敏感字段置空并打标，保留结构便于人工核对 */
  private redactRows(table: BackupTable, rows: Record<string, unknown>[]): unknown[] {
    const fields = SENSITIVE_FIELDS[table];
    if (!fields || fields.length === 0) return rows;
    return rows.map((row) => {
      const copy: Record<string, unknown> = { ...row };
      for (const f of fields) {
        if (copy[f] !== null && copy[f] !== undefined && copy[f] !== '') {
          copy[f] = null;
          copy[`${f}Redacted`] = true;
        }
      }
      return copy;
    });
  }

  /**
   * 恢复前清洗单行：
   * - 必须有 id（upsert 主键）；
   * - 去掉脱敏标记字段（`xxxRedacted` 不是真实列）；
   * - 敏感字段若为 null（导出时被脱敏）则不写入，保留目标机原值。
   */
  private cleanRow(table: BackupTable, raw: unknown): Record<string, unknown> | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const row: Record<string, unknown> = { ...(raw as Record<string, unknown>) };
    if (typeof row.id !== 'string' || !row.id) return null;
    for (const key of Object.keys(row)) {
      if (key.endsWith('Redacted')) delete row[key];
    }
    for (const f of SENSITIVE_FIELDS[table] ?? []) {
      if (row[f] === null || row[f] === undefined) delete row[f];
    }
    // 时间字段从 JSON 还原成 Date（Prisma 不接受字符串写 DateTime）
    for (const [k, v] of Object.entries(row)) {
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/.test(v)) {
        row[k] = new Date(v);
      }
    }
    return row;
  }
}
