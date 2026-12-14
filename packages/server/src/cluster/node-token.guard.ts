import { CanActivate, ExecutionContext, Injectable, UnauthorizedException } from '@nestjs/common';
import type { Request } from 'express';
import { PrismaService } from '../prisma/prisma.service';
import { hashNodeToken, isNodeTokenWellFormed, safeHashEquals } from './token';

export interface NodeRequest extends Request {
  clusterNode?: { nodeId: string; role: string; name: string };
}

/** 从 Authorization: Bearer rpnode_… 或 X-Node-Token 取节点 token */
function extractNodeToken(req: Request | undefined): string | null {
  if (!req) return null;
  const header = req.headers?.authorization;
  if (typeof header === 'string' && header.trim()) {
    const bearer = /^Bearer\s+(.+)$/i.exec(header.trim());
    return (bearer ? bearer[1] : header).trim() || null;
  }
  const alt = req.headers?.['x-node-token'];
  if (typeof alt === 'string' && alt.trim()) return alt.trim();
  return null;
}

/**
 * 集群内部接口守卫：只认 rpnode_ 节点凭证，不走 JWT / API key。
 * 校验路径：按请求体/查询里的 nodeId 找到节点记录 → 比对 token 哈希。
 * nodeId 缺失时退化为遍历所有启用节点做哈希比对（兼容 register 首次调用）。
 */
@Injectable()
export class NodeTokenGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<NodeRequest>();
    const token = extractNodeToken(req);
    if (!token || !isNodeTokenWellFormed(token)) {
      throw new UnauthorizedException({ status: 401, msg: 'missing_or_invalid_node_token' });
    }
    const hash = hashNodeToken(token);
    const candidateId =
      (req.body && typeof req.body.nodeId === 'string' ? req.body.nodeId : null) ??
      (typeof req.query?.nodeId === 'string' ? req.query.nodeId : null);

    let node = candidateId
      ? await this.prisma.clusterNode.findUnique({ where: { nodeId: candidateId } })
      : null;
    if (!node) {
      // register 首次调用或未提供 nodeId：在所有节点里找哈希匹配的
      const all = await this.prisma.clusterNode.findMany();
      node = all.find((n) => safeHashEquals(n.tokenHash, hash)) ?? null;
    }
    if (!node || !safeHashEquals(node.tokenHash, hash)) {
      throw new UnauthorizedException({ status: 401, msg: 'invalid_node_token' });
    }
    req.clusterNode = { nodeId: node.nodeId, role: node.role, name: node.name };
    return true;
  }
}
