import { Injectable, Logger } from '@nestjs/common';
import { existsSync, statSync } from 'node:fs';
import path from 'node:path';
import { PrismaService } from '../prisma/prisma.service';

export interface DbSizeRow {
  /** SQLite 表名（查询/筛选时用） */
  name: string;
  /** 界面展示名 */
  label: string;
  /** 逻辑大小：该表所有列 LENGTH 之和（字节） */
  bytes: number;
  rows: number;
}

export interface DbSizeInfo {
  /** 磁盘实际占用：主库 + -wal（若存在） */
  totalBytes: number;
  rows: DbSizeRow[];
  /** 总大小 - 各表逻辑大小：索引 / 页空闲 / 元数据 */
  otherBytes: number;
  file: string;
}

const TABLE_LABELS: Record<string, string> = {
  AdminSession: '管理会话',
  AdminUser: '管理员',
  ApiKey: 'API 密钥',
  AppConfig: '应用配置',
  AuthAttempt: '认证尝试',
  Certificate: '证书',
  CrawlerPathMark: '爬虫路径标记',
  DnsAccount: 'DNS 账户',
  GatewayPort: '网关端口',
  IdentityModule: '身份模块',
  ManagedFile: '托管文件',
  ManagedFolder: '托管目录',
  Plugin: '插件配置',
  WafAccessRule: 'WAF 访问规则',
  AuditLog: '审计日志',
  BannedDevice: '封禁设备',
  BannedIp: '封禁 IP',
  CrawlerMark: '爬虫标记',
  DeviceIdentity: '设备身份',
  DnsRecord: 'DNS 记录',
  HostHtml: '站点 HTML',
  IpIdentity: 'IP 身份',
  IpMeta: 'IP 元数据',
  Rule: '规则',
  RuleGroup: '规则分组',
  Session: '会话',
  Site: '站点',
  StrategyTemplate: '策略模板',
  TrafficLog: '流量日志',
  UserGroup: '用户分组',
  UserPolicy: '用户策略',
  _prisma_migrations: '迁移记录',
};

/** 表名来自 sqlite_master，但仍做白名单校验后再拼进 SQL */
const SAFE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * 数据库占用统计。
 *
 * SQLite 没有可靠的「单表磁盘大小」；这里用各列 LENGTH 之和作为逻辑大小，
 * 主库文件（含 -wal）作为总大小，差值归入「索引 / 页空闲」。
 * 这样饼图既能看出哪张表在涨，也不会出现各片加起来对不上总数的情况。
 */
@Injectable()
export class DbSizeService {
  private readonly logger = new Logger(DbSizeService.name);

  constructor(private readonly prisma: PrismaService) {}

  private resolveDbPath(): string {
    const raw = String(process.env.DATABASE_URL || 'file:./data/cloudctl.db').replace(/^file:/, '');
    if (path.isAbsolute(raw)) return raw;
    const candidates = [
      path.resolve(process.cwd(), 'prisma', raw),
      path.resolve(process.cwd(), raw),
      path.resolve(__dirname, '..', '..', 'prisma', raw),
      path.resolve(__dirname, '..', '..', '..', 'prisma', raw),
    ];
    return candidates.find((p) => existsSync(p)) ?? candidates[0];
  }

  async info(): Promise<DbSizeInfo> {
    const file = this.resolveDbPath();
    let totalBytes = 0;
    try {
      totalBytes = statSync(file).size;
      const wal = `${file}-wal`;
      if (existsSync(wal)) totalBytes += statSync(wal).size;
    } catch {
      totalBytes = 0;
    }

    const rows: DbSizeRow[] = [];
    try {
      const tables = await this.prisma.$queryRawUnsafe<Array<{ name: string }>>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
      );
      for (const { name } of tables) {
        if (!SAFE_NAME.test(name)) continue;
        try {
          const columns = await this.prisma.$queryRawUnsafe<Array<{ name: string }>>(
            `PRAGMA table_info("${name}")`,
          );
          const safeColumns = columns.map((c) => c.name).filter((n) => SAFE_NAME.test(n));
          const counted = await this.prisma.$queryRawUnsafe<Array<{ count: bigint }>>(
            `SELECT COUNT(*) AS count FROM "${name}"`,
          );
          const rowCount = Number(counted?.[0]?.count ?? 0);
          let bytes = 0;
          if (safeColumns.length > 0 && rowCount > 0) {
            const sum = safeColumns.map((c) => `COALESCE(LENGTH("${c}"), 0)`).join(' + ');
            const measured = await this.prisma.$queryRawUnsafe<Array<{ bytes: bigint | number }>>(
              `SELECT COALESCE(SUM(${sum}), 0) AS bytes FROM "${name}"`,
            );
            bytes = Number(measured?.[0]?.bytes ?? 0);
          }
          rows.push({ name, label: TABLE_LABELS[name] ?? name, bytes, rows: rowCount });
        } catch (e) {
          this.logger.warn(`统计表 ${name} 大小失败: ${String(e instanceof Error ? e.message : e)}`);
        }
      }
    } catch (e) {
      this.logger.warn(`读取表清单失败: ${String(e instanceof Error ? e.message : e)}`);
    }

    const used = rows.reduce((n, r) => n + r.bytes, 0);
    return {
      totalBytes,
      rows: rows.sort((a, b) => b.bytes - a.bytes),
      otherBytes: Math.max(0, totalBytes - used),
      file,
    };
  }
}
