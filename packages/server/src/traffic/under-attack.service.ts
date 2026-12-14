import { Injectable, Logger } from '@nestjs/common';

/**
 * Under Attack 模式（应急防护）。
 *
 * 语义：遭遇 CC / 高频扫射时由管理员一键开启，对**所有匿名代理请求**启用
 * 每 IP 速率限制。开启后超限请求直接返回 429，不进入规则匹配、不落流量正文，
 * 从源头压低数据面 CPU/内存/磁盘压力。关闭后立即恢复，零残留。
 *
 * 设计取舍：
 * - **不持久化到数据库**，只存内存 + 启动时读 RP_UNDER_ATTACK=1。
 *   这是应急开关：进程重启默认关闭，避免「忘了关」导致长期限速误伤正常流量。
 * - 状态机简单（enabled bool + 有界限流表），数据面每次请求一次 Map 查询，
 *   关闭时第一行就返回 null，热路径零开销。
 * - 限流表按 IP 分桶、定期 prune + 容量上限，本身不构成内存隐患。
 *
 * 与 WAF/封禁的关系：Under Attack 是**全局兜底**，在 WAF 之后、规则之前执行；
 * 它不替代站点 WAF，而是当攻击流量绕过/压垮站点级防护时的最后一道闸。
 */

/** 每 IP 每窗口允许的请求数（可用 RP_UNDER_ATTACK_RPM 调整） */
const DEFAULT_RPM = 120;
/** 限流窗口长度：60 秒 */
const WINDOW_MS = 60_000;
/** 限流表容量上限：异常海量源 IP 也不让 Map 无界增长 */
const MAX_ENTRIES = 4096;
/** 距上次清理超过该间隔才扫描一次，摊薄 O(n) 成本 */
const PRUNE_INTERVAL_MS = 30_000;

interface RateBucket {
  count: number;
  windowStart: number;
}

export interface UnderAttackStatus {
  enabled: boolean;
  /** 本次开启期间累计拦截的请求数 */
  blockedTotal: number;
  /** 当前窗口内被限流的 IP 数 */
  limitedIps: number;
  /** 每 IP 每窗口配额 */
  rpm: number;
}

@Injectable()
export class UnderAttackService {
  private readonly logger = new Logger(UnderAttackService.name);
  private enabled = process.env.RP_UNDER_ATTACK === '1';
  private readonly rpm = this.readRpm();
  private readonly buckets = new Map<string, RateBucket>();
  private blockedTotal = 0;
  private lastPruneAt = 0;

  constructor() {
    if (this.enabled) {
      this.logger.warn(`Under Attack 模式已由环境变量开启（每 IP ${this.rpm} 次/分钟）`);
    }
  }

  private readRpm(): number {
    const n = Number(process.env.RP_UNDER_ATTACK_RPM);
    return Number.isFinite(n) && n > 0 ? Math.min(100_000, Math.floor(n)) : DEFAULT_RPM;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    const next = !!on;
    if (next === this.enabled) return;
    this.enabled = next;
    if (!next) {
      // 关闭即清空限流状态，避免下次开启沿用旧窗口
      this.buckets.clear();
      this.logger.log('Under Attack 模式已关闭，限流状态已清空');
    } else {
      this.blockedTotal = 0;
      this.logger.warn(`Under Attack 模式已开启（每 IP ${this.rpm} 次/分钟）`);
    }
  }

  status(): UnderAttackStatus {
    return { enabled: this.enabled, blockedTotal: this.blockedTotal, limitedIps: this.buckets.size, rpm: this.rpm };
  }

  /**
   * 判定一个 IP 是否应被限流。
   * 返回 true = 超限（调用方应 429）；false = 放行。
   * 关闭时恒 false，且不碰任何状态（热路径零开销）。
   */
  isBlocked(ipKey: string): boolean {
    if (!this.enabled) return false;
    const key = ipKey || 'unknown';
    const now = Date.now();

    if (now - this.lastPruneAt > PRUNE_INTERVAL_MS) {
      this.prune(now);
      this.lastPruneAt = now;
    }

    let bucket = this.buckets.get(key);
    if (!bucket || now - bucket.windowStart > WINDOW_MS) {
      // 新桶：先保证容量，再写入
      if (!bucket && this.buckets.size >= MAX_ENTRIES) this.evictOldest();
      bucket = { count: 0, windowStart: now };
      this.buckets.set(key, bucket);
    }
    bucket.count += 1;
    if (bucket.count > this.rpm) {
      this.blockedTotal += 1;
      return true;
    }
    return false;
  }

  private prune(now: number): void {
    for (const [k, v] of this.buckets) {
      if (now - v.windowStart > WINDOW_MS) this.buckets.delete(k);
    }
  }

  private evictOldest(): void {
    // Map 插入序近似时间序；淘汰最早的一批腾出空间
    let toRemove = Math.max(1, Math.floor(MAX_ENTRIES * 0.1));
    for (const k of this.buckets.keys()) {
      this.buckets.delete(k);
      if (--toRemove <= 0) break;
    }
  }
}
