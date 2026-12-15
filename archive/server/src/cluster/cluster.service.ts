import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BUILD_VERSION, BUILD_VERSION_CODE } from '../version/build-version';
import { randomBytes } from 'node:crypto';
import { hashNodeToken, NODE_TOKEN_PREFIX } from './token';
import { buildSnapshot, pickSafeConfig, type ClusterSnapshot } from './snapshot';
import { diffSnapshots, type SnapshotPatch } from './snapshot-diff';

/** schema 版本标记：与快照携带值比对，不一致拒绝应用（设计稿风险点） */
export const CLUSTER_SCHEMA_VERSION = '1';

const CONFIG_VERSION_KEY = 'configVersion';
/** 节点超过该时长无心跳判为离线（30s 心跳 × 3 + 余量） */
export const NODE_OFFLINE_MS = 100_000;

export interface RegisterInput {
  nodeId: string;
  name?: string;
  version?: string;
  versionCode?: number;
  listenAddr?: string;
}

export interface HeartbeatInput {
  nodeId: string;
  configVersion?: number;
  stats?: Record<string, unknown>;
  lastError?: string;
}

export interface NodeView {
  nodeId: string;
  name: string;
  role: string;
  status: string;
  configVersion: number;
  lastSeenAt: string | null;
  lastError: string | null;
  version: string | null;
  versionCode: number | null;
  listenAddr: string | null;
  /** 二期：心跳上报的节点统计（JSON 文本，白名单数值键） */
  stats: string | null;
}

/**
 * 节点统计白名单键：只存这些数值，避免 slave 上报任意 JSON 把表撑大。
 * 与 SlaveSyncService 的 buildStats 对齐。
 */
const STATS_KEYS = [
  'requests',
  'bytesIn',
  'bytesOut',
  'errorRate',
  'uptimeSec',
  'rules',
  'sites',
  'pages',
  'workers',
  'memRssMb',
] as const;

/** 把 slave 上报的 stats 收敛成白名单 JSON 文本；无有效数值返回 null */
export function sanitizeNodeStats(input: unknown): string | null {
  if (!input || typeof input !== 'object') return null;
  const src = input as Record<string, unknown>;
  const out: Record<string, number> = {};
  for (const key of STATS_KEYS) {
    const v = src[key];
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
  }
  if (Object.keys(out).length === 0) return null;
  return JSON.stringify(out);
}

/** 解析节点统计文本；损坏或空返回 null */
export function parseNodeStats(text: string | null): Record<string, number> | null {
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const out: Record<string, number> = {};
    for (const key of STATS_KEYS) {
      const v = (parsed as Record<string, unknown>)[key];
      if (typeof v === 'number' && Number.isFinite(v)) out[key] = v;
    }
    return Object.keys(out).length ? out : null;
  } catch {
    return null;
  }
}

function toView(n: {
  nodeId: string;
  name: string;
  role: string;
  status: string;
  configVersion: number;
  lastSeenAt: Date | null;
  lastError: string | null;
  version: string | null;
  versionCode: number | null;
  listenAddr: string | null;
  stats?: string | null;
}): NodeView {
  return {
    nodeId: n.nodeId,
    name: n.name,
    role: n.role,
    status: n.status,
    configVersion: n.configVersion,
    lastSeenAt: n.lastSeenAt ? n.lastSeenAt.toISOString() : null,
    lastError: n.lastError,
    version: n.version,
    versionCode: n.versionCode,
    listenAddr: n.listenAddr,
    stats: n.stats ?? null,
  };
}

@Injectable()
export class ClusterService {
  private readonly logger = new Logger(ClusterService.name);
  /** 上一次构建出的快照（最新版） */
  private lastBuilt: ClusterSnapshot | null = null;
  /** 增量基线：上一版快照，用于计算 diff */
  private baseSnapshot: ClusterSnapshot | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** 读取当前配置版本（缺记录时按 0 并补建） */
  async getConfigVersion(): Promise<number> {
    const row = await this.prisma.clusterState.findUnique({ where: { key: CONFIG_VERSION_KEY } });
    if (!row) {
      await this.prisma.clusterState.create({ data: { key: CONFIG_VERSION_KEY, value: '0' } });
      return 0;
    }
    const n = Number.parseInt(row.value, 10);
    return Number.isFinite(n) ? n : 0;
  }

  /** 配置变更时由管理侧调用，自增版本号；slave 只接受更高版本 */
  async bumpConfigVersion(): Promise<number> {
    const next = (await this.getConfigVersion()) + 1;
    await this.prisma.clusterState.upsert({
      where: { key: CONFIG_VERSION_KEY },
      create: { key: CONFIG_VERSION_KEY, value: String(next) },
      update: { value: String(next) },
    });
    return next;
  }

  /** 添加节点：生成明文 token（只返回一次），master 侧只存哈希 */
  async addNode(name: string, role: 'slave' | 'master' = 'slave'): Promise<{ node: NodeView; token: string }> {
    const trimmed = name.trim();
    if (!trimmed) throw new BadRequestException('节点名称不能为空');
    const token = `${NODE_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
    const nodeId = `node_${randomBytes(12).toString('hex')}`;
    const row = await this.prisma.clusterNode.create({
      data: { nodeId, name: trimmed, role, tokenHash: hashNodeToken(token), status: 'offline' },
    });
    return { node: toView(row), token };
  }

  /** 移除节点 */
  async removeNode(nodeId: string): Promise<void> {
    const row = await this.prisma.clusterNode.findUnique({ where: { nodeId } });
    if (!row) throw new NotFoundException('节点不存在');
    await this.prisma.clusterNode.delete({ where: { nodeId } });
  }

  /** 节点列表 */
  async listNodes(): Promise<NodeView[]> {
    // 心跳超时兜底：即使没收到下线事件，也把陈旧节点标为离线
    const cutoff = new Date(Date.now() - NODE_OFFLINE_MS);
    await this.prisma.clusterNode.updateMany({
      where: { status: 'online', lastSeenAt: { lt: cutoff } },
      data: { status: 'offline' },
    });
    const rows = await this.prisma.clusterNode.findMany({ orderBy: { createdAt: 'asc' } });
    return rows.map(toView);
  }

  /** 状态汇总：在线/离线数 */
  async summary(): Promise<{ total: number; online: number; offline: number; configVersion: number }> {
    const nodes = await this.listNodes();
    return {
      total: nodes.length,
      online: nodes.filter((n) => n.status === 'online').length,
      offline: nodes.filter((n) => n.status === 'offline').length,
      configVersion: await this.getConfigVersion(),
    };
  }

  /** 节点注册：更新元信息并置在线 */
  async register(input: RegisterInput): Promise<{ configVersion: number; schemaVersion: string }> {
    await this.prisma.clusterNode.update({
      where: { nodeId: input.nodeId },
      data: {
        name: input.name?.trim() || undefined,
        version: input.version ?? null,
        versionCode: Number.isInteger(input.versionCode) ? input.versionCode : null,
        listenAddr: input.listenAddr ?? null,
        status: 'online',
        lastSeenAt: new Date(),
        lastError: null,
      },
    });
    return { configVersion: await this.getConfigVersion(), schemaVersion: CLUSTER_SCHEMA_VERSION };
  }

  /** 心跳：更新在线状态与最后时间戳，上报版本/错误 */
  async heartbeat(input: HeartbeatInput): Promise<{ configVersion: number; online: boolean }> {
    // 二期：落库节点统计（白名单数值键，失败不影响心跳主流程）
    const stats = sanitizeNodeStats(input.stats);
    await this.prisma.clusterNode.update({
      where: { nodeId: input.nodeId },
      data: {
        status: 'online',
        lastSeenAt: new Date(),
        ...(Number.isFinite(input.configVersion) ? { configVersion: input.configVersion } : {}),
        ...(input.lastError !== undefined ? { lastError: input.lastError?.slice(0, 500) ?? null } : {}),
        ...(stats ? { stats } : {}),
      },
    });
    return { configVersion: await this.getConfigVersion(), online: true };
  }

  /**
   * 跨节点聚合（二期）：把各节点心跳上报的统计求和，给出集群级视角。
   * 只统计在线节点，离线节点的旧数据不计入（避免把 3 小时前的流量算成当前）。
   */
  async traffic(): Promise<{
    nodes: Array<{ nodeId: string; name: string; status: string; stats: Record<string, number> | null }>;
    totals: { requests: number; bytesIn: number; bytesOut: number; online: number; total: number };
  }> {
    const nodes = await this.listNodes();
    const totals = { requests: 0, bytesIn: 0, bytesOut: 0, online: 0, total: nodes.length };
    const out: Array<{ nodeId: string; name: string; status: string; stats: Record<string, number> | null }> = [];
    for (const n of nodes) {
      const stats = parseNodeStats(n.stats);
      out.push({ nodeId: n.nodeId, name: n.name, status: n.status, stats });
      if (n.status !== 'online' || !stats) continue;
      totals.online++;
      totals.requests += stats.requests ?? 0;
      totals.bytesIn += stats.bytesIn ?? 0;
      totals.bytesOut += stats.bytesOut ?? 0;
    }
    return { nodes: out, totals };
  }

  /** 上报 slave 应用快照失败/成功（不影响在线判定） */
  async reportError(nodeId: string, lastError: string | null): Promise<void> {
    await this.prisma.clusterNode.update({
      where: { nodeId },
      data: { lastError: lastError?.slice(0, 500) ?? null },
    });
  }

  /**
   * 生成全量快照。只读取可安全下发的数据表，配置经白名单过滤。
   * 二期：同时把上一版快照留作基线，供 snapshotSince 计算增量补丁。
   */
  async snapshot(): Promise<ClusterSnapshot> {
    const [config, rules, sites, strategies, wafRules, bannedIps, pages, workers, configVersion] = await Promise.all([
      this.prisma.appConfig.findUnique({ where: { id: 'singleton' } }),
      this.prisma.rule.findMany({ where: { enabled: true } }),
      this.prisma.site.findMany({ where: { enabled: true } }),
      this.prisma.strategyTemplate.findMany(),
      this.prisma.wafAccessRule.findMany(),
      this.prisma.bannedIp.findMany(),
      this.prisma.page.findMany({ where: { enabled: true } }),
      this.prisma.worker.findMany({ where: { enabled: true } }),
      this.getConfigVersion(),
    ]);
    const next = buildSnapshot({
      config: config ? (config as unknown as Record<string, unknown>) : null,
      rules,
      sites,
      strategies,
      wafRules,
      bannedIps,
      pages,
      workers,
      configVersion,
      schemaVersion: CLUSTER_SCHEMA_VERSION,
    });
    // 保留上一版作为增量基线：同版本重复调用不覆盖基线，避免把自己 diff 成空
    if (!this.baseSnapshot || this.baseSnapshot.configVersion !== next.configVersion) {
      this.baseSnapshot = this.lastBuilt ?? null;
    }
    this.lastBuilt = next;
    return next;
  }

  /**
   * 按 slave 的当前版本给出「不变 / 增量补丁 / 全量」三种结果（二期增量同步）。
   *
   * - since === 当前版本 → unchanged（省一次全量传输）
   * - since === 内存基线版本 → 返回 diff 补丁
   * - 其它（版本过旧 / 基线缺失 / 无法定位记录）→ 回退全量快照
   *
   * 回退全量是安全兜底：增量宁可不用，也不能漏发配置。
   */
  async snapshotSince(since: number): Promise<
    | { kind: 'unchanged'; configVersion: number }
    | { kind: 'patch'; patch: SnapshotPatch }
    | { kind: 'full'; snapshot: ClusterSnapshot }
  > {
    const version = await this.getConfigVersion();
    if (Number.isFinite(since) && since === version) {
      return { kind: 'unchanged', configVersion: version };
    }
    const base = this.baseSnapshot;
    const snapshot = await this.snapshot();
    if (base && Number.isFinite(since) && base.configVersion === since) {
      const patch = diffSnapshots(base, snapshot);
      if (patch) return { kind: 'patch', patch };
      return { kind: 'unchanged', configVersion: version };
    }
    return { kind: 'full', snapshot };
  }

  /** 构建进程自身的版本信息（注册时上报） */
  selfVersion(): { version: string; versionCode: number } {
    return { version: BUILD_VERSION, versionCode: BUILD_VERSION_CODE };
  }

  /** 供快照之外单独取安全配置（保留给需要的调用方） */
  safeConfig(config: Record<string, unknown> | null): ReturnType<typeof pickSafeConfig> {
    return pickSafeConfig(config);
  }
}
