import { Injectable, Logger, OnApplicationBootstrap, OnModuleDestroy } from '@nestjs/common';
import { spawn, type ChildProcess } from 'node:child_process';
import { AppConfigService } from '../config/app-config.service';
import { PrismaService } from '../prisma/prisma.service';
import {
  controlBaseUrl,
  dataBaseUrl,
  engineControlAddr,
  engineListenAddr,
  resolveEngineBin,
} from './engine-paths';

/** engine 控制面 /health 的最小结构 */
export interface EngineHealth {
  ok: boolean;
  engine?: string;
  version?: string;
  versionCode?: number;
  rules?: number;
  upstream?: string;
}

/** 供 GraphQL / 设置页展示的运行状态 */
export interface EngineStatus {
  /** 配置开关是否打开 */
  enabled: boolean;
  /** engine 二进制是否可用 */
  binaryAvailable: boolean;
  binaryPath: string | null;
  /** 本进程是否已拉起 engine 子进程（外部独立启动的 engine 不计入） */
  processRunning: boolean;
  processPid: number | null;
  /** 控制面健康（能连上 /health 且 ok=true） */
  healthy: boolean;
  health: EngineHealth | null;
  /** 统计快照（控制面 /stats）；未就绪时为 null */
  stats: Record<string, unknown> | null;
  /** 最后一次错误（启动失败/健康检查失败），供 UI 展示原因 */
  lastError: string | null;
  listenAddr: string;
  controlAddr: string;
}

const HEALTH_TIMEOUT_MS = 2_000;
const STARTUP_WAIT_MS = 4_000;
const STARTUP_POLL_MS = 150;
const SYNC_TIMEOUT_MS = 3_000;

/**
 * Rust engine（数据面）生命周期管理。
 *
 * 职责：
 *   - 按配置开关 spawn / 停止 engine 子进程
 *   - 控制面健康检查（GET /health）
 *   - 把 DB 规则与默认上游热下发到 engine（POST /rules、POST /upstream）
 *   - 对外提供 status 快照与 forward 判定（proxy 切流用）
 *
 * 设计原则：engine 是"预览版"，任何异常都只影响切流判定，绝不让管理面崩。
 * 所有网络调用都有短超时；二进制缺失时正常降级回 NestJS 内核。
 */
@Injectable()
export class EngineService implements OnApplicationBootstrap, OnModuleDestroy {
  private readonly logger = new Logger(EngineService.name);
  private child: ChildProcess | null = null;
  private lastError: string | null = null;
  private healthCache: { at: number; value: EngineHealth | null } = { at: 0, value: null };
  private readonly statusCacheMs = 1_000;

  constructor(
    private readonly config: AppConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // 配置打开则自动拉起；启动失败只记录，不阻断管理面启动
    try {
      const c = await this.config.get();
      if (c.usePreviewEngine) await this.start();
    } catch (e) {
      this.lastError = `启动时拉起 engine 失败: ${String(e instanceof Error ? e.message : e)}`;
      this.logger.warn(this.lastError);
    }
  }

  onModuleDestroy(): void {
    void this.stop();
  }

  /** 当前配置是否启用预览引擎 */
  async isEnabled(): Promise<boolean> {
    try {
      return (await this.config.get()).usePreviewEngine;
    } catch {
      return false;
    }
  }

  /** 二进制路径（每次读，便于 OTA 替换后立即生效） */
  binaryPath(): string | null {
    return resolveEngineBin();
  }

  private async controlFetch(
    route: string,
    init?: RequestInit,
    timeoutMs = HEALTH_TIMEOUT_MS,
  ): Promise<Response> {
    const url = `${controlBaseUrl()}${route}`;
    return fetch(url, { ...init, signal: AbortSignal.timeout(timeoutMs) });
  }

  /** 控制面健康（带 1s 缓存，避免切流热路径每个请求都打 health） */
  async health(force = false): Promise<EngineHealth | null> {
    const now = Date.now();
    if (!force && now - this.healthCache.at < this.statusCacheMs) return this.healthCache.value;
    try {
      const res = await this.controlFetch('/health');
      if (!res.ok) throw new Error(`health HTTP ${res.status}`);
      const data = (await res.json()) as EngineHealth;
      const value = data && data.ok === true ? data : null;
      this.healthCache = { at: now, value };
      return value;
    } catch {
      this.healthCache = { at: now, value: null };
      return null;
    }
  }

  /**
   * 切流判定：配置开启 且 控制面健康。
   * 这是 proxy 热路径调用的方法，必须快（health 有缓存）。
   */
  async shouldHandle(): Promise<boolean> {
    if (!(await this.isEnabled())) return false;
    return (await this.health()) !== null;
  }

  /** 启动 engine 子进程（幂等：已健康则直接同步配置返回） */
  async start(): Promise<EngineStatus> {
    const bin = this.binaryPath();
    if (!bin) {
      this.lastError = '未找到 engine 二进制（请先执行 pnpm build:engine，或设置 ENGINE_BIN）';
      this.logger.warn(this.lastError);
      return this.status(true);
    }

    // 已有健康实例（可能是外部 start-engine.sh 拉起的）→ 直接复用
    if (await this.health(true)) {
      await this.syncConfig();
      return this.status(true);
    }

    // 已有本进程拉起的子进程但在启动中 → 等待其就绪
    if (this.child && this.child.exitCode === null) {
      await this.waitHealthy();
      await this.syncConfig();
      return this.status(true);
    }

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ENGINE_LISTEN: engineListenAddr(),
        ENGINE_CONTROL: engineControlAddr(),
        RUST_LOG: process.env.RUST_LOG ?? 'warn',
      };
      const upstream = (await this.config.get()).upstreamBase;
      if (upstream) env.ENGINE_UPSTREAM = upstream;

      const child = spawn(bin, [], {
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
      });
      this.child = child;
      child.on('error', (err) => {
        this.lastError = `engine 子进程错误: ${err.message}`;
        this.logger.warn(this.lastError);
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        this.healthCache = { at: 0, value: null };
        if (code !== 0 && code !== null) {
          this.lastError = `engine 子进程退出 code=${code} signal=${signal ?? '-'}`;
          this.logger.warn(this.lastError);
        }
      });
      // 避免子进程 stdout/stderr 缓冲占满管道导致阻塞：转日志即可
      child.stdout?.on('data', (chunk: Buffer) => this.logger.debug(`[engine] ${chunk.toString().trim()}`));
      child.stderr?.on('data', (chunk: Buffer) => this.logger.warn(`[engine] ${chunk.toString().trim()}`));

      const ok = await this.waitHealthy();
      if (!ok) {
        this.lastError = this.lastError ?? 'engine 启动后在 4s 内未通过健康检查';
        this.logger.warn(this.lastError);
      } else {
        this.lastError = null;
        this.logger.log(`预览版 engine 已启动 pid=${child.pid} listen=${engineListenAddr()}`);
        await this.syncConfig();
      }
    } catch (e) {
      this.lastError = `启动 engine 失败: ${String(e instanceof Error ? e.message : e)}`;
      this.logger.warn(this.lastError);
    }
    return this.status(true);
  }

  /** 停止本进程拉起的 engine 子进程（外部独立实例不动） */
  async stop(): Promise<EngineStatus> {
    const child = this.child;
    this.child = null;
    this.healthCache = { at: 0, value: null };
    if (child && child.exitCode === null) {
      try {
        child.kill('SIGTERM');
        this.logger.log(`预览版 engine 已停止 pid=${child.pid}`);
      } catch (e) {
        this.logger.warn(`停止 engine 失败: ${String(e)}`);
      }
    }
    return this.status(true);
  }

  private async waitHealthy(): Promise<boolean> {
    const deadline = Date.now() + STARTUP_WAIT_MS;
    while (Date.now() < deadline) {
      if (await this.health(true)) return true;
      if (this.child && this.child.exitCode !== null) return false;
      await new Promise((r) => setTimeout(r, STARTUP_POLL_MS));
    }
    return false;
  }

  /** 把当前配置的默认上游下发给 engine（热生效） */
  async syncUpstream(): Promise<boolean> {
    try {
      const upstream = (await this.config.get()).upstreamBase;
      if (!upstream) return false;
      const res = await this.controlFetch(
        '/upstream',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ upstream }),
        },
        SYNC_TIMEOUT_MS,
      );
      return res.ok;
    } catch (e) {
      this.logger.warn(`下发上游失败: ${String(e instanceof Error ? e.message : e)}`);
      return false;
    }
  }

  /** DB 规则 → engine Rule 映射并热下发 */
  async syncRules(): Promise<number> {
    try {
      const rules = await this.prisma.rule.findMany({
        where: { enabled: true },
        orderBy: [{ priority: 'asc' }, { createdAt: 'asc' }],
      });
      const mapped = rules.flatMap((r) => toEngineRules(r));
      const res = await this.controlFetch(
        '/rules',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mapped),
        },
        SYNC_TIMEOUT_MS,
      );
      if (!res.ok) {
        this.logger.warn(`下发规则失败: HTTP ${res.status}`);
        return 0;
      }
      return mapped.length;
    } catch (e) {
      this.logger.warn(`下发规则失败: ${String(e instanceof Error ? e.message : e)}`);
      return 0;
    }
  }

  /** 同步上游 + 规则（切换/配置变更时调用） */
  async syncConfig(): Promise<{ upstream: boolean; rules: number }> {
    const upstream = await this.syncUpstream();
    const rules = await this.syncRules();
    return { upstream, rules };
  }

  /** 完整状态快照 */
  async status(force = false): Promise<EngineStatus> {
    const enabled = await this.isEnabled();
    const bin = this.binaryPath();
    const health = await this.health(force);
    let stats: Record<string, unknown> | null = null;
    if (health) {
      try {
        const res = await this.controlFetch('/stats');
        if (res.ok) stats = (await res.json()) as Record<string, unknown>;
      } catch {
        /* 统计拉取失败不影响健康判定 */
      }
    }
    return {
      enabled,
      binaryAvailable: !!bin,
      binaryPath: bin,
      processRunning: !!this.child && this.child.exitCode === null,
      processPid: this.child?.pid ?? null,
      healthy: !!health,
      health,
      stats,
      lastError: this.lastError,
      listenAddr: engineListenAddr(),
      controlAddr: engineControlAddr(),
    };
  }

  /** engine 数据面 base URL（proxy 切流转发用） */
  dataTarget(): string {
    return dataBaseUrl();
  }
}

// 规则映射抽到 rule-map.ts（纯函数，脚本/对照测试共用同一份实现）
import { toEngineRules } from './rule-map';
export { toEngineRules } from './rule-map';
export type { EngineRuleAction, EngineRulePayload } from './rule-map';
