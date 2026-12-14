import { BadRequestException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { BUILD_VERSION, BUILD_VERSION_CODE } from '../version/build-version';
import { randomBytes } from 'node:crypto';
import { hashNodeToken, NODE_TOKEN_PREFIX } from './token';
import { buildSnapshot, pickSafeConfig, type ClusterSnapshot } from './snapshot';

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
  };
}

@Injectable()
export class ClusterService {
  private readonly logger = new Logger(ClusterService.name);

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
    await this.prisma.clusterNode.update({
      where: { nodeId: input.nodeId },
      data: {
        status: 'online',
        lastSeenAt: new Date(),
        ...(Number.isFinite(input.configVersion) ? { configVersion: input.configVersion } : {}),
        ...(input.lastError !== undefined ? { lastError: input.lastError?.slice(0, 500) ?? null } : {}),
      },
    });
    return { configVersion: await this.getConfigVersion(), online: true };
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
   * 首版不做增量：since 参数由 controller 处理（相同版本返回 304）。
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
    return buildSnapshot({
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
