import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { BUILD_VERSION, BUILD_VERSION_CODE } from '../version/build-version';
import { toJsonText } from '../common/json-field';
import { canApplySnapshot, type ClusterSnapshot } from './snapshot';
import { CLUSTER_SCHEMA_VERSION } from './cluster.service';

/**
 * slave 端同步器（一期）。
 *
 * 仅在 RP_CLUSTER_ROLE=slave 且配置了 RP_MASTER_URL / RP_NODE_ID / RP_NODE_TOKEN 时激活。
 * 职责：注册 → 拉全量快照 → 校验并缓存 → 周期心跳 + 追平版本。
 *
 * 可用性优先（设计稿硬约束）：master 不可达或快照应用失败时，
 * 保留上一版可用快照继续服务（离线只读），绝不因连不上 master 而停止代理。
 * 数据面消费快照通过 getSnapshot() / 事件接入，一期不改造单节点代理链路。
 */
@Injectable()
export class SlaveSyncService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(SlaveSyncService.name);
  private readonly enabled =
    (process.env.RP_CLUSTER_ROLE ?? '').toLowerCase() === 'slave' &&
    !!process.env.RP_MASTER_URL &&
    !!process.env.RP_NODE_ID &&
    !!process.env.RP_NODE_TOKEN;

  private readonly masterUrl = (process.env.RP_MASTER_URL ?? '').replace(/\/+$/, '');
  private readonly consolePath = (process.env.CONSOLE_PATH ?? '/_console').replace(/\/$/, '');
  private readonly nodeId = process.env.RP_NODE_ID ?? '';
  private readonly token = process.env.RP_NODE_TOKEN ?? '';
  private readonly heartbeatMs = Math.max(1000, Number(process.env.RP_CLUSTER_HEARTBEAT_MS) || 5000);
  private readonly syncMs = Math.max(5000, Number(process.env.RP_CLUSTER_SYNC_MS) || 30000);
  private readonly timeoutMs = 8000;

  private timer: ReturnType<typeof setInterval> | null = null;
  private syncTimer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private snapshot: ClusterSnapshot | null = null;
  private currentVersion = 0;
  private online = false;
  private lastError: string | null = null;

  get isEnabled(): boolean {
    return this.enabled;
  }

  get isOnline(): boolean {
    return this.online;
  }

  getLastError(): string | null {
    return this.lastError;
  }

  /** 当前已应用快照（数据面消费入口）；离线时保留上一版可用配置 */
  getSnapshot(): ClusterSnapshot | null {
    return this.snapshot;
  }

  getCurrentVersion(): number {
    return this.currentVersion;
  }

  async onModuleInit(): Promise<void> {
    if (!this.enabled) {
      this.logger.log('集群同步未启用（非 slave 角色或缺少 master/节点配置），单机模式运行');
      return;
    }
    this.logger.log(`slave 同步启用：master=${this.masterUrl} nodeId=${this.nodeId}`);
    await this.registerAndSync();
    this.timer = setInterval(() => void this.heartbeat(), this.heartbeatMs);
    this.syncTimer = setInterval(() => void this.syncSnapshot(), this.syncMs);
    // 不阻塞进程退出
    this.timer.unref?.();
    this.syncTimer.unref?.();
  }

  onModuleDestroy(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.syncTimer) clearInterval(this.syncTimer);
  }

  private get apiBase(): string {
    // 集群接口挂在 master 控制台前缀下
    return `${this.masterUrl}${this.consolePath}/cluster`;
  }

  private authHeaders(): Record<string, string> {
    return { 'content-type': 'application/json', authorization: `Bearer ${this.token}` };
  }

  private async post(path: string, body: unknown): Promise<unknown> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.apiBase}${path}`, {
        method: 'POST',
        headers: this.authHeaders(),
        body: toJsonText(body),
        signal: controller.signal,
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  private async get(path: string): Promise<unknown> {
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const res = await fetch(`${this.apiBase}${path}`, {
        method: 'GET',
        headers: this.authHeaders(),
        signal: controller.signal,
      });
      if (res.status === 304) return null;
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return await res.json();
    } finally {
      clearTimeout(t);
    }
  }

  /** 注册后立刻拉一次快照 */
  async registerAndSync(): Promise<void> {
    try {
      const reg = (await this.post('/register', {
        nodeId: this.nodeId,
        name: process.env.RP_NODE_NAME || this.nodeId,
        version: BUILD_VERSION,
        versionCode: BUILD_VERSION_CODE,
      })) as { configVersion?: number };
      this.online = true;
      this.lastError = null;
      if (typeof reg?.configVersion === 'number') this.currentVersion = reg.configVersion;
      await this.syncSnapshot();
    } catch (err) {
      this.markOffline(err);
    }
  }

  /** 拉取并应用快照；校验失败或网络异常都保留上一版可用配置 */
  async syncSnapshot(): Promise<void> {
    if (this.stopped) return;
    try {
      const data = (await this.get(`/snapshot?since=${this.currentVersion}`)) as
        | (ClusterSnapshot & { unchanged?: boolean })
        | null;
      if (!data || data.unchanged) return;
      const check = canApplySnapshot(data, this.currentVersion, CLUSTER_SCHEMA_VERSION);
      if (!check.ok) {
        this.lastError = check.reason ?? '快照校验失败';
        this.logger.warn(`拒绝应用快照：${this.lastError}`);
        return;
      }
      // 原子替换：应用成功后才推进版本，失败时上一版仍可用
      this.snapshot = data;
      this.currentVersion = data.configVersion;
      this.lastError = null;
      this.logger.log(`已应用配置快照 v${this.currentVersion}`);
    } catch (err) {
      this.markOffline(err);
    }
  }

  /** 心跳：回带本地版本，master 在响应里告知是否有新版本 */
  async heartbeat(): Promise<void> {
    if (this.stopped) return;
    try {
      const res = (await this.post('/heartbeat', {
        nodeId: this.nodeId,
        configVersion: this.currentVersion,
        lastError: this.lastError,
      })) as { configVersion?: number };
      this.online = true;
      if (typeof res?.configVersion === 'number' && res.configVersion > this.currentVersion) {
        await this.syncSnapshot();
      }
    } catch (err) {
      this.markOffline(err);
    }
  }

  /** 离线只读降级：只记状态，不清空已有快照 */
  private markOffline(err: unknown): void {
    this.online = false;
    this.lastError = err instanceof Error ? err.message : String(err);
    this.logger.warn(`master 不可达，进入离线只读模式（保留 v${this.currentVersion} 快照）：${this.lastError}`);
  }
}
