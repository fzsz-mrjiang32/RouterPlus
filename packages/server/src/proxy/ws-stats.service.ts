import { Injectable } from '@nestjs/common';
import { Field, Float, Int, ObjectType } from '@nestjs/graphql';
import type { WsFrameCounters } from './ws-frames';

/**
 * WebSocket 观测统计（v2.0.0-b2 二期）。
 *
 * 只存内存、不落库：WS 连接是长连接，逐条落库会给 SQLite 造成写放大，
 * 而运维真正关心的是「现在有多少连接、刚被拒了多少、平均多久、帧流量多大」。
 * 与 CDN 统计同一定位——可观测数据进内存，配置与审计才落库。
 */

/** 升级结果分类（与 handleUpgrade 的分派一一对应） */
export type WsOutcome = 'deny' | 'drop' | 'redirect' | 'mock' | 'tunnel' | 'blocked';

export interface WsConnRecord {
  at: number;
  siteId: string | null;
  host: string;
  path: string;
  outcome: WsOutcome;
  durationMs: number;
  frames: number;
  bytes: number;
}

@ObjectType('WsStats')
export class WsStatsModel {
  @Field(() => Int) connections!: number;
  @Field(() => Int) active!: number;
  @Field(() => Int) denied!: number;
  @Field(() => Int) dropped!: number;
  @Field(() => Int) redirected!: number;
  @Field(() => Int) mocked!: number;
  @Field(() => Int) tunneled!: number;
  @Field(() => Int) frames!: number;
  @Field(() => Float) bytes!: number;
  @Field(() => Float) payloadBytes!: number;
  /** opcode 维度计数（JSON 文本：{"text":12,"ping":3}） */
  @Field(() => String) byOpcode!: string;
}

@ObjectType('WsConnection')
export class WsConnectionModel {
  @Field(() => Float) at!: number;
  @Field(() => String, { nullable: true }) siteId?: string | null;
  @Field() host!: string;
  @Field() path!: string;
  @Field() outcome!: string;
  @Field(() => Int) durationMs!: number;
  @Field(() => Int) frames!: number;
  @Field(() => Float) bytes!: number;
}

/** 最近连接记录的环形缓冲上限 */
const RECENT_LIMIT = 50;

@Injectable()
export class WsStatsService {
  private connections = 0;
  private active = 0;
  private denied = 0;
  private dropped = 0;
  private redirected = 0;
  private mocked = 0;
  private tunneled = 0;
  private frames = 0;
  private bytes = 0;
  private payloadBytes = 0;
  private byOpcode: Record<string, number> = {};
  private recent: WsConnRecord[] = [];

  /** 被拒/断开/重定向/握手期 mock：只记次数，无持续时长 */
  recordOutcome(outcome: WsOutcome, meta: { siteId: string | null; host: string; path: string }): void {
    this.connections++;
    if (outcome === 'deny' || outcome === 'blocked') this.denied++;
    else if (outcome === 'drop') this.dropped++;
    else if (outcome === 'redirect') this.redirected++;
    else if (outcome === 'mock') this.mocked++;
    this.push({
      at: Date.now(),
      siteId: meta.siteId,
      host: meta.host,
      path: meta.path,
      outcome,
      durationMs: 0,
      frames: 0,
      bytes: 0,
    });
  }

  /** 建立透传连接：active +1 */
  openTunnel(): void {
    this.connections++;
    this.tunneled++;
    this.active++;
  }

  /** 透传连接结束：回填时长与帧统计，active -1（不低于 0） */
  closeTunnel(
    meta: { siteId: string | null; host: string; path: string; durationMs: number },
    counters: WsFrameCounters,
  ): void {
    this.active = Math.max(0, this.active - 1);
    this.frames += counters.frames;
    this.bytes += counters.bytes;
    this.payloadBytes += counters.payloadBytes;
    for (const [k, v] of Object.entries(counters.byOpcode)) {
      this.byOpcode[k] = (this.byOpcode[k] ?? 0) + v;
    }
    this.push({
      at: Date.now(),
      siteId: meta.siteId,
      host: meta.host,
      path: meta.path,
      outcome: 'tunnel',
      durationMs: meta.durationMs,
      frames: counters.frames,
      bytes: counters.bytes,
    });
  }

  private push(rec: WsConnRecord): void {
    this.recent.push(rec);
    if (this.recent.length > RECENT_LIMIT) this.recent.splice(0, this.recent.length - RECENT_LIMIT);
  }

  stats(): {
    connections: number;
    active: number;
    denied: number;
    dropped: number;
    redirected: number;
    mocked: number;
    tunneled: number;
    frames: number;
    bytes: number;
    payloadBytes: number;
    byOpcode: string;
  } {
    return {
      connections: this.connections,
      active: this.active,
      denied: this.denied,
      dropped: this.dropped,
      redirected: this.redirected,
      mocked: this.mocked,
      tunneled: this.tunneled,
      frames: this.frames,
      bytes: this.bytes,
      payloadBytes: this.payloadBytes,
      byOpcode: JSON.stringify(this.byOpcode),
    };
  }

  /** 最近连接（倒序，最新在前） */
  list(limit = 20): WsConnRecord[] {
    const n = Math.max(1, Math.min(RECENT_LIMIT, limit));
    return [...this.recent].reverse().slice(0, n);
  }

  /** 仅测试用：清空全部统计 */
  reset(): void {
    this.connections = 0;
    this.active = 0;
    this.denied = 0;
    this.dropped = 0;
    this.redirected = 0;
    this.mocked = 0;
    this.tunneled = 0;
    this.frames = 0;
    this.bytes = 0;
    this.payloadBytes = 0;
    this.byOpcode = {};
    this.recent = [];
  }
}
