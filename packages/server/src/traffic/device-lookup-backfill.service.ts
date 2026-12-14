import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { IdentityMergeService } from './identity-merge.service';
import { isShortDeviceId } from '../gateway/device-id-hints';

/**
 * 待识别设备号自动补反查（v2.0.0-a14）。
 *
 * 背景：请求热路径会在落库前同步反查 16 位 deviceId → 真人；但外部反查接口
 * 偶发抖动时，该次反查失败、记录以裸 deviceId 落库（流量页标「待识别」），
 * 失败结果不缓存、之后也不再重试——用户只能到详情页手动点「重试反查」。
 *
 * 本服务定时扫描最近的待识别记录，批量补做反查 + 历史归集：
 * - 复用 IdentityMergeService.resolve（成功 14 天缓存 + inFlight 去重），
 *   同一设备不会重复打外部接口；
 * - 成功时 resolve 内部已带 mergeHistory（这里显式再调一次确保归集），
 *   一条成功即把该设备的所有历史行归到真人名下；
 * - 失败不缓存，下一轮自动重试（临时故障自愈）；
 * - 每轮有批次上限 + 时间窗，避免冷启动/大库时打爆外部接口。
 *
 * 可用 AUTO_BACKFILL_DISABLED=1 全局关闭。
 */
const DEFAULT_INTERVAL_MS = 5 * 60_000;
const DEFAULT_WINDOW_HOURS = 24;
const DEFAULT_BATCH = 40;

interface PendingRow {
  deviceIds: string | null;
  userName: string | null;
  accountKey: string | null;
}

/** 从 deviceIds JSON 文本里抽出 16 位 hex 短设备号（纯函数，可单测） */
export function extractPendingDeviceId(deviceIds: string | null | undefined): string | null {
  if (!deviceIds) return null;
  try {
    const arr = JSON.parse(deviceIds) as unknown;
    if (!Array.isArray(arr)) return null;
    for (const item of arr) {
      if (typeof item === 'string' && isShortDeviceId(item)) return item.trim().toUpperCase();
    }
  } catch {
    /* 非法 JSON：尝试按逗号拆分兜底 */
    for (const part of String(deviceIds).split(',')) {
      const v = part.trim().replace(/^["'\[\]]+|["'\[\]]+$/g, '');
      if (isShortDeviceId(v)) return v.toUpperCase();
    }
  }
  return null;
}

@Injectable()
export class DeviceLookupBackfillService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(DeviceLookupBackfillService.name);
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly identityMerge: IdentityMergeService,
  ) {}

  onApplicationBootstrap(): void {
    const flag = String(process.env.AUTO_BACKFILL_DISABLED ?? '').trim().toLowerCase();
    if (flag === '1' || flag === 'true' || flag === 'yes') {
      this.logger.log('待识别自动补反查已通过 AUTO_BACKFILL_DISABLED 关闭');
      return;
    }
    const interval = Math.max(
      30_000,
      Number(process.env.RP_BACKFILL_INTERVAL_MS) || DEFAULT_INTERVAL_MS,
    );
    this.start(interval);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** 显式启动（便于单测控制周期） */
  start(intervalMs: number = DEFAULT_INTERVAL_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.runOnce(), intervalMs);
    this.timer.unref?.();
  }

  /** 扫描一批待识别记录并补反查，返回本轮成功归集的设备数 */
  async runOnce(now: number = Date.now()): Promise<number> {
    if (this.running) return 0;
    this.running = true;
    try {
      const windowHours = Math.max(1, Number(process.env.RP_BACKFILL_WINDOW_HOURS) || DEFAULT_WINDOW_HOURS);
      const batch = Math.max(1, Math.min(200, Number(process.env.RP_BACKFILL_BATCH) || DEFAULT_BATCH));
      const from = new Date(now - windowHours * 3600_000);

      // 待识别：有 deviceIds、但 accountKey 为空（或 userName 仍是 deviceId）。
      // 用原始 SQL 风格查询避免把整表读进内存；只取必要字段。
      const rows = await this.prisma.trafficLog.findMany({
        where: { ts: { gte: from }, deviceIds: { not: null } },
        select: { deviceIds: true, userName: true, accountKey: true },
        orderBy: { ts: 'desc' },
        take: Math.min(batch * 10, 500),
      });

      const candidates = new Set<string>();
      for (const row of rows as PendingRow[]) {
        if (row.accountKey && row.accountKey.trim() && !isShortDeviceId(row.accountKey)) continue;
        const did = extractPendingDeviceId(row.deviceIds);
        if (did) candidates.add(did);
        if (candidates.size >= batch) break;
      }

      let ok = 0;
      for (const did of candidates) {
        try {
          const res = await this.identityMerge.resolve(did);
          if (res.ok && res.accountKey) {
            await this.identityMerge.mergeHistory(did, res);
            ok += 1;
          }
        } catch (e) {
          this.logger.warn(`补反查失败(${did}): ${String(e instanceof Error ? e.message : e)}`);
        }
      }
      if (ok > 0) this.logger.log(`待识别自动补反查：本轮归集 ${ok} 台设备`);
      return ok;
    } catch (e) {
      this.logger.warn(`待识别补反查扫描失败: ${String(e instanceof Error ? e.message : e)}`);
      return 0;
    } finally {
      this.running = false;
    }
  }
}
