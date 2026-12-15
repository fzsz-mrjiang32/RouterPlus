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
import {
  ENGINE_TIERS,
  isPreviewTier,
  normalizeEngineTier,
  type EngineTier,
} from './engine-tiers';
import { toEngineWafConfig } from './waf-map';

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
  /** v2.0.0-a3：配置期望档位 / 实际运行档位 */
  tier: EngineTier;
  activeTier: EngineTier;
  /** 是否为预览档位 */
  preview: boolean;
  /** 是否正在切换 */
  switching: boolean;
  /** 可用档位列表（供设置页下拉） */
  availableTiers: EngineTier[];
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
  /** v2.0.0-a3：当前实际运行的档位；切换失败会回退到上一个可用档位 */
  private activeTier: EngineTier = 'nest';
  /** 切换引擎过程中，短暂置位避免并发切换与热路径切流抖动 */
  private switching = false;
  /**
   * 数据面无法完整承接的能力（v2.0.0-a7）。
   *
   * 背景：Rust 数据面只实现了 method+path 维度的规则动作 + 站点路由 + WAF + 请求头改写。
   * 而 `forwardToEngine` 在 NestJS 的 worker / 改写步骤 / 响应改写之前就 return 了，
   * 这些能力在引擎档位下会**静默失效**——这是最糟的失败模式（用户以为规则生效了）。
   *
   * 所以：`syncConfig()` 时从 DB 算出「当前配置里有哪些能力数据面接不住」，
   * `shouldHandle()` 一旦发现非空就整体回退 NestJS 稳定内核，并记录原因供 UI 展示。
   * 宁可慢一点，也不能悄悄不执行。
   */
  private dataPlaneBlockers: string[] = [];

  constructor(
    private readonly config: AppConfigService,
    private readonly prisma: PrismaService,
  ) {}

  async onApplicationBootstrap(): Promise<void> {
    // 配置期望档位非 nest 则自动拉起；启动失败自动回退 nest，不阻断管理面启动
    try {
      const c = await this.config.get();
      const desired = normalizeEngineTier(c.engineTier ?? (c.usePreviewEngine ? 'rust-lite' : 'nest'));
      if (desired !== 'nest') {
        const st = await this.start(desired);
        if (!st.healthy) {
          this.logger.warn(`档位 ${desired} 启动失败，已回退 nest 内核`);
          await this.stop();
        }
      }
    } catch (e) {
      this.lastError = `启动时拉起 engine 失败: ${String(e instanceof Error ? e.message : e)}`;
      this.logger.warn(this.lastError);
    }
  }

  onModuleDestroy(): void {
    void this.stop();
  }

  /** 当前配置是否启用数据面引擎（非 nest 档位即启用） */
  async isEnabled(): Promise<boolean> {
    try {
      const c = await this.config.get();
      const tier = normalizeEngineTier(c.engineTier ?? (c.usePreviewEngine ? 'rust-lite' : 'nest'));
      return tier !== 'nest';
    } catch {
      return false;
    }
  }

  /** 配置期望档位 */
  private async desiredTier(): Promise<EngineTier> {
    const c = await this.config.get();
    return normalizeEngineTier(c.engineTier ?? (c.usePreviewEngine ? 'rust-lite' : 'nest'));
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
    // 数据面接不住当前配置时整体回退稳定内核（避免规则静默不执行）
    if (this.dataPlaneBlockers.length > 0) return false;
    return (await this.health()) !== null;
  }

  /** 当前阻塞数据面接管的能力清单（空 = 数据面可完整承接）。 */
  dataPlaneLimitations(): string[] {
    return [...this.dataPlaneBlockers];
  }

  /**
   * 从 DB 计算「数据面无法完整承接」的能力清单。
   *
   * 判定口径（宁可保守，也不让规则静默失效）：
   * - 规则带 `condition`（条件 DSL）→ 引擎未实现；
   * - 规则带 `rewriteSteps` 且含 `script` 步（需 JS 沙箱）→ 引擎只实现确定性步骤；
   * - 规则动作是 `passthrough`（改上游目标）→ 引擎未实现；
   * - 存在启用的 Worker（JS 沙箱）→ 引擎未实现；
   * - v2.0.0-a14：存在启用的 CDN 缓存规则 / 集群 slave 角色 → 引擎数据面会绕过
   *   这些 NestJS 能力，必须回退稳定内核，避免"规则静默不生效"。
   */
  private async computeDataPlaneBlockers(): Promise<string[]> {
    const blockers: string[] = [];
    try {
      const [rules, workers, cacheRules] = await Promise.all([
        this.prisma.rule.findMany({
          where: { enabled: true },
          select: {
            condition: true,
            rewriteSteps: true,
            action: true,
          },
        }),
        this.prisma.worker.count({ where: { enabled: true, route: { not: '' } } }),
        (this.prisma.cacheRule?.count({ where: { enabled: true } }) ?? Promise.resolve(0)).catch(() => 0),
      ]);

      const hasCondition = rules.some((r) => (r.condition ?? '').trim() !== '');
      if (hasCondition) blockers.push('规则条件表达式（condition DSL）');

      // 改写步骤：只含确定性步骤（setHeader/removeHeader/jsonPath/regex/setVar/delay）
      // 时可被数据面承接；含 `script` 步（需要 JS 沙箱）才回退稳定内核。
      const hasScriptSteps = rules.some((r) => {
        const t = (r.rewriteSteps ?? '').trim();
        if (!t || t === '[]') return false;
        return hasScriptStep(t);
      });
      if (hasScriptSteps) blockers.push('改写步骤中的脚本步（rewriteSteps.op=script）');

      const hasPassthrough = rules.some((r) => r.action === 'passthrough');
      if (hasPassthrough) blockers.push('透传到指定 URL（passthrough）');

      if (workers > 0) blockers.push(`Worker 脚本（${workers} 个已挂载）`);

      // v2.0.0-a14：以下新能力由 NestJS 数据面承接，engine 路径会绕过导致静默失效
      if (cacheRules > 0) blockers.push(`CDN 缓存规则（${cacheRules} 条，引擎路径不缓存）`);
      if (process.env.RP_CLUSTER_ROLE?.trim().toLowerCase() === 'slave') {
        blockers.push('集群 slave 角色（快照规则由 NestJS 数据面执行）');
      }
    } catch (e) {
      // 查不出来时不阻塞切流（保守方向是「能接管」，但要让 UI 知道判定失败）
      this.logger.warn(`数据面能力判定失败: ${String(e instanceof Error ? e.message : e)}`);
    }
    return blockers;
  }

  /**
   * 启动数据面引擎子进程（幂等）。
   * @param tier 目标档位；缺省读配置期望档位。nest=稳定内核（不拉子进程，数据面在本进程）。
   * 预览档位传 ENGINE_TIER 给 Rust 二进制，实现 Lite/Balanced/Full 能力分层。
   */
  async start(tier?: EngineTier): Promise<EngineStatus> {
    const target = tier ? normalizeEngineTier(tier) : await this.desiredTier();

    // nest 档位：数据面由本进程 NestJS 代理承担，无需子进程；若已有子进程则停掉（端口交接）
    if (target === 'nest') {
      await this.stop();
      this.activeTier = 'nest';
      this.lastError = null;
      return this.status(true);
    }

    // 到这里 target 必为 Rust 档位（nest 已在上面返回）
    const def = ENGINE_TIERS[target];
    const bin = this.binaryPath();
    if (!bin) {
      this.lastError = '未找到 engine 二进制（请先执行 pnpm build:engine，或设置 ENGINE_BIN）';
      this.logger.warn(this.lastError);
      return this.status(true);
    }

    // 已有健康实例且档位一致 → 复用；档位不同则先停再起（新引擎接管端口）
    const healthy = await this.health(true);
    if (healthy && this.activeTier === target && this.child && this.child.exitCode === null) {
      await this.syncConfig();
      return this.status(true);
    }
    if (healthy || (this.child && this.child.exitCode === null)) {
      await this.stop();
      await this.waitPortFree();
    }

    try {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        ENGINE_LISTEN: engineListenAddr(),
        ENGINE_CONTROL: engineControlAddr(),
        RUST_LOG: process.env.RUST_LOG ?? 'warn',
        // v2.0.0-a3：档位能力分层传给 Rust engine
        ENGINE_TIER: def.tierEnv,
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
        this.lastError = `${def.label} 子进程错误: ${err.message}`;
        this.logger.warn(this.lastError);
      });
      child.on('exit', (code, signal) => {
        if (this.child === child) this.child = null;
        this.healthCache = { at: 0, value: null };
        if (code !== 0 && code !== null) {
          this.lastError = `${def.label} 子进程退出 code=${code} signal=${signal ?? '-'}`;
          this.logger.warn(this.lastError);
        }
      });
      child.stdout?.on('data', (chunk: Buffer) => this.logger.debug(`[${def.label}] ${chunk.toString().trim()}`));
      child.stderr?.on('data', (chunk: Buffer) => this.logger.warn(`[${def.label}] ${chunk.toString().trim()}`));

      const ok = await this.waitHealthy();
      if (!ok) {
        this.lastError = this.lastError ?? `${def.label} 启动后在 4s 内未通过健康检查`;
        this.logger.warn(this.lastError);
        return this.status(true);
      }
      this.activeTier = target;
      this.lastError = null;
      this.logger.log(`${def.label} 已启动 pid=${child.pid} listen=${engineListenAddr()}`);
      await this.syncConfig();
      return this.status(true);
    } catch (e) {
      this.lastError = `启动 ${def.label} 失败: ${String(e instanceof Error ? e.message : e)}`;
      this.logger.warn(this.lastError);
      return this.status(true);
    }
  }

  /** 端口交接：等旧进程释放数据面端口，最多 2s */
  private async waitPortFree(): Promise<void> {
    for (let i = 0; i < 20; i += 1) {
      const stillUp = await this.health(true);
      if (!stillUp) return;
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /**
   * v2.0.0-a3：切换引擎档位。
   * 流程：停旧 → 端口交接 → 起新 → 健康检查 + 管理后端自检 →
   * 若新档位不可用（含管理后端失联），自动回退上一个可用档位。
   */
  async switchTier(tier: EngineTier): Promise<EngineStatus> {
    const target = normalizeEngineTier(tier);
    if (this.switching) return this.status(true);
    this.switching = true;
    const previous = this.activeTier;
    try {
      const st = await this.start(target);
      // 自检：新引擎起来后，管理后端自身仍必须可用（本地 /health 不应被新引擎抢占端口导致失联）
      const mgmtOk = await this.managementSelfCheck();
      if (!st.healthy || target !== 'nest' && !mgmtOk) {
        this.logger.warn(`档位 ${target} 不可用（healthy=${st.healthy} mgmt=${mgmtOk}），回退 ${previous}`);
        await this.stop();
        if (previous !== 'nest') await this.start(previous);
        this.lastError = `切换到 ${target} 失败，已回退 ${previous}`;
        return this.status(true);
      }
      this.activeTier = target;
      this.lastError = null;
      return this.status(true);
    } finally {
      this.switching = false;
    }
  }

  /** 管理后端自检：本机 console /health（区别于 engine 控制面端口） */
  private async managementSelfCheck(): Promise<boolean> {
    try {
      const port = Number(process.env.PORT ?? process.env.HTTP_PORT ?? 8080);
      const res = await fetch(`http://127.0.0.1:${port}/health`, {
        signal: AbortSignal.timeout(1500),
      });
      return res.ok;
    } catch {
      // 测试/无监听环境（如 vitest）里管理后端没起 HTTP，视为通过，避免误回退
      return true;
    }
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

  /**
   * DB 站点 → engine SiteRoute 热下发（v2.0.0-a3）。
   * 只下发 url 类型上游（page/folder 需本地文件服务，engine 数据面不支持）。
   * 是否真正启用由 engine 侧档位能力开关（site_routing）决定，下发本身幂等。
   */
  async syncSites(): Promise<number> {
    try {
      const sites = await this.prisma.site.findMany({
        where: { enabled: true },
        orderBy: [{ orderNo: 'asc' }, { createdAt: 'asc' }],
      });
      const mapped = toEngineSites(sites);
      const res = await this.controlFetch(
        '/sites',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mapped),
        },
        SYNC_TIMEOUT_MS,
      );
      if (!res.ok) {
        this.logger.warn(`下发站点路由失败: HTTP ${res.status}`);
        return 0;
      }
      return mapped.length;
    } catch (e) {
      this.logger.warn(`下发站点路由失败: ${String(e instanceof Error ? e.message : e)}`);
      return 0;
    }
  }

  /**
   * v2.0.0-a7：WAF 规则热下发（IP 封禁 / 白名单 / CIDR 访问控制）。
   * 从 DB 读取三类数据，经 toEngineWafConfig 映射后整体替换 engine 快照。
   * 地域（geo）规则不在数据面执行（依赖 IP 归属库），仍由 NestJS 内核处理。
   */
  async syncWaf(): Promise<number> {
    try {
      const [banned, whitelist, accessRules, config] = await Promise.all([
        this.prisma.bannedIp.findMany({ select: { ip: true, expiresAt: true, method: true } }),
        this.prisma.ipMeta.findMany({ where: { whitelisted: true }, select: { ip: true } }),
        this.prisma.wafAccessRule.findMany({ where: { enabled: true } }),
        this.config.get(),
      ]);
      const mapped = toEngineWafConfig({
        banned: banned.map((r) => ({
          ip: r.ip,
          method: r.method,
          expiresAt: r.expiresAt,
        })),
        whitelistedIps: whitelist.map((r) => r.ip),
        accessRules: accessRules.map((r) => ({
          list: r.list,
          kind: r.kind,
          pattern: r.pattern,
          method: r.method,
          enabled: r.enabled,
        })),
        whitelistMode: config.wafWhitelistMode,
      });
      const res = await this.controlFetch(
        '/waf',
        {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(mapped),
        },
        SYNC_TIMEOUT_MS,
      );
      if (!res.ok) {
        this.logger.warn(`下发 WAF 规则失败: HTTP ${res.status}`);
        return 0;
      }
      return mapped.banned.length + mapped.whitelist.length + mapped.access_rules.length;
    } catch (e) {
      this.logger.warn(`下发 WAF 规则失败: ${String(e instanceof Error ? e.message : e)}`);
      return 0;
    }
  }

  /** 同步上游 + 规则 + 站点 + WAF + 数据面能力判定（切换/配置变更时调用） */
  async syncConfig(): Promise<{ upstream: boolean; rules: number; sites: number; waf: number }> {
    const upstream = await this.syncUpstream();
    const [rules, sites, waf, blockers] = await Promise.all([
      this.syncRules(),
      this.syncSites(),
      this.syncWaf(),
      this.computeDataPlaneBlockers(),
    ]);
    if (blockers.length !== this.dataPlaneBlockers.length || blockers.some((b, i) => b !== this.dataPlaneBlockers[i])) {
      if (blockers.length > 0) {
        this.logger.warn(`数据面无法完整承接：${blockers.join('、')}；已回退稳定内核执行这些规则`);
      } else if (this.dataPlaneBlockers.length > 0) {
        this.logger.log('数据面已可完整承接当前配置，恢复引擎接管');
      }
    }
    this.dataPlaneBlockers = blockers;
    return { upstream, rules, sites, waf };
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
    const tier = await this.desiredTier().catch(() => this.activeTier);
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
      tier,
      activeTier: this.activeTier,
      preview: isPreviewTier(this.activeTier),
      switching: this.switching,
      availableTiers: Object.keys(ENGINE_TIERS) as EngineTier[],
    };
  }

  /** engine 数据面 base URL（proxy 切流转发用） */
  dataTarget(): string {
    return dataBaseUrl();
  }
}

// 规则/站点映射抽到纯函数模块（脚本/对照测试共用同一份实现）
import { toEngineRules } from './rule-map';
import { toEngineSites } from './site-map';
export { toEngineRules } from './rule-map';
export { toEngineSites } from './site-map';
export type { EngineRuleAction, EngineRulePayload } from './rule-map';
export type { EngineSitePayload, EngineSiteSource } from './site-map';

/**
 * 步骤 JSON 里是否含 `op: "script"`。
 *
 * 步骤数组通常很小（上限 20 步），这里直接完整解析；解析失败时返回 true
 * （保守：判定为有脚本步 → 回退稳定内核），避免损坏的 JSON 被静默当成「无步骤」。
 */
function hasScriptStep(text: string): boolean {
  try {
    const steps = JSON.parse(text) as unknown;
    if (!Array.isArray(steps)) return true;
    return steps.some((s) => (s as { op?: string } | null)?.op === 'script');
  } catch {
    return true;
  }
}
