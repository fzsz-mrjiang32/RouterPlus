import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';

/** 单条规则的内存增量 */
interface RuleDelta {
  matchDelta: number;
  execDelta: number;
  lastMatchAt: Date | null;
}

/** flush 周期（ms）。口径：内存聚合 + 15s 定时落库，重启丢失未 flush 增量（≤15s 窗口），允许少量误差 */
export const RULE_STATS_FLUSH_MS = 15_000;

/**
 * 规则匹配/执行双口径计数（F10.19）。
 *
 * 口径（写死，改口径必须同步 spec）：
 * - matchCount = 规则条件评估命中（requestPassedIds），地址命中但条件未通过的不计；
 * - execCount  = 规则动作实际执行（markApplied 登记处），被更高优先级接管或被
 *   drop/redirect/block/mock 短路的规则计匹配不计执行；
 * - lastMatchAt = 匹配发生即刷新（内存记录，随 flush 落库）。
 *
 * 写入压力：代理热路径每请求直接 update Rule 表会与 TrafficLog 高频写抢 SQLite 写锁，
 * 因此钩子只做 O(1) 内存写、零 IO；flush 失败只 warn、delta 保留下轮重试。
 * dry-run / 规则页预览不挂计数，只统计真实转发链路。
 */
@Injectable()
export class RuleStatsService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(RuleStatsService.name);
  private readonly deltas = new Map<string, RuleDelta>();
  private timer: NodeJS.Timeout | null = null;
  private flushing = false;

  constructor(private readonly prisma: PrismaService) {}

  /** 启动 15s 定时 flush */
  onApplicationBootstrap(): void {
    this.start();
  }

  /** 启动定时 flush（显式方法便于单测控制周期） */
  start(intervalMs: number = RULE_STATS_FLUSH_MS): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.flush().catch(() => undefined);
    }, intervalMs);
    this.timer.unref?.();
  }

  /** 匹配计数钩子：O(1) 内存写，任何异常吞掉不 throw、不阻塞转发 */
  recordMatch(ruleId: string, at: Date = new Date()): void {
    try {
      if (!ruleId) return;
      const delta = this.deltas.get(ruleId) ?? { matchDelta: 0, execDelta: 0, lastMatchAt: null };
      delta.matchDelta += 1;
      delta.lastMatchAt = at;
      this.deltas.set(ruleId, delta);
    } catch {
      /* 统计失败绝不影响转发 */
    }
  }

  /** 执行计数钩子：与 markApplied() 对位 */
  recordExec(ruleId: string, at: Date = new Date()): void {
    try {
      if (!ruleId) return;
      const delta = this.deltas.get(ruleId) ?? { matchDelta: 0, execDelta: 0, lastMatchAt: null };
      delta.execDelta += 1;
      if (!delta.lastMatchAt) delta.lastMatchAt = at;
      this.deltas.set(ruleId, delta);
    } catch {
      /* 统计失败绝不影响转发 */
    }
  }

  /** 当前内存增量快照（单测/诊断用） */
  snapshot(): Map<string, RuleDelta> {
    return new Map(this.deltas);
  }

  /**
   * 把内存增量批量落库（$transaction increment），成功后清零 delta。
   * flush 失败保留 delta，下轮重试。
   */
  async flush(): Promise<number> {
    if (this.flushing) return 0;
    if (this.deltas.size === 0) return 0;
    this.flushing = true;
    const entries = [...this.deltas.entries()];
    for (const [ruleId] of entries) this.deltas.delete(ruleId);
    try {
      await this.prisma.$transaction(
        entries.map(([ruleId, delta]) =>
          this.prisma.rule.update({
            where: { id: ruleId },
            data: {
              matchCount: { increment: delta.matchDelta },
              execCount: { increment: delta.execDelta },
              lastMatchAt: delta.lastMatchAt ?? undefined,
            },
          }),
        ),
      );
      return entries.length;
    } catch (e) {
      // 落库失败：增量放回内存，下轮重试（重启丢失窗口 ≤ flush 周期）
      for (const [ruleId, delta] of entries) {
        const cur = this.deltas.get(ruleId) ?? { matchDelta: 0, execDelta: 0, lastMatchAt: null };
        cur.matchDelta += delta.matchDelta;
        cur.execDelta += delta.execDelta;
        cur.lastMatchAt = delta.lastMatchAt ?? cur.lastMatchAt;
        this.deltas.set(ruleId, cur);
      }
      this.logger.warn(`规则统计 flush 失败（增量保留，下轮重试）: ${String(e)}`);
      return 0;
    } finally {
      this.flushing = false;
    }
  }

  /** 退出前补一次 flush */
  async onModuleDestroy(): Promise<void> {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.flush().catch(() => undefined);
  }

  /**
   * 清空全部统计（stats.clearAll）：丢弃内存增量（不落库），由调用方负责把
   * Rule 表 matchCount/execCount/lastMatchAt 归零。返回被丢弃的规则数。
   */
  resetAll(): number {
    const n = this.deltas.size;
    this.deltas.clear();
    return n;
  }
}
