import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ClusterService } from './cluster.service';
import { NodeTokenGuard, type NodeRequest } from './node-token.guard';

/**
 * 集群内部接口（slave → master）。
 *
 * 挂载在控制台前缀下（默认 /_console/cluster），用 rpnode_ 节点凭证鉴权，
 * 不走 JWT / HMAC / API key。body parser 需在 main.ts 为该路径注册。
 */
@Controller('cluster')
@UseGuards(NodeTokenGuard)
export class ClusterController {
  constructor(private readonly cluster: ClusterService) {}

  /** 节点注册：上报自身信息，取回当前配置版本 */
  @Post('register')
  async register(@Req() req: NodeRequest, @Body() body: Record<string, unknown>) {
    const result = await this.cluster.register({
      nodeId: req.clusterNode!.nodeId,
      name: typeof body.name === 'string' ? body.name : undefined,
      version: typeof body.version === 'string' ? body.version : undefined,
      versionCode: typeof body.versionCode === 'number' ? body.versionCode : undefined,
      listenAddr: typeof body.listenAddr === 'string' ? body.listenAddr : undefined,
    });
    return { ok: true, ...result, ...this.cluster.selfVersion() };
  }

  /**
   * 拉取配置。since 为 slave 当前版本（二期增量同步）：
   * - 同版本 → `{ unchanged: true }`（省一次全量传输）
   * - 命中内存基线 → `{ patch }`（只回增量的 added/updated/removed）
   * - 其它（版本过旧 / 基线缺失）→ 完整快照
   */
  @Get('snapshot')
  async snapshot(@Query('since') since: string) {
    const current = Number.parseInt(String(since ?? ''), 10);
    const result = await this.cluster.snapshotSince(Number.isFinite(current) ? current : -1);
    if (result.kind === 'unchanged') return { unchanged: true, configVersion: result.configVersion };
    if (result.kind === 'patch') return { patch: result.patch };
    return result.snapshot;
  }

  /** 心跳：更新在线状态，回带 master 当前配置版本供 slave 判断是否要拉新快照 */
  @Post('heartbeat')
  async heartbeat(@Req() req: NodeRequest, @Body() body: Record<string, unknown>) {
    return this.cluster.heartbeat({
      nodeId: req.clusterNode!.nodeId,
      configVersion: typeof body.configVersion === 'number' ? body.configVersion : undefined,
      stats: body.stats && typeof body.stats === 'object' ? (body.stats as Record<string, unknown>) : undefined,
      lastError: typeof body.lastError === 'string' ? body.lastError : undefined,
    });
  }
}
