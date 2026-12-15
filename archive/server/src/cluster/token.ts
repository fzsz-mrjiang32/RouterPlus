import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/**
 * 集群节点凭证工具。
 *
 * 明文 token 形如 rpnode_<随机 32 字节 hex>，部署时写入 slave 的 .env（RP_NODE_TOKEN），
 * master 侧只存 sha256 哈希（ClusterNode.tokenHash），不落明文、不进配置导出。
 * 校验用 timingSafeEqual 防时序侧信道。
 */
export const NODE_TOKEN_PREFIX = 'rpnode_';

/** 生成明文节点 token（仅在「添加节点」时返回一次） */
export function generateNodeToken(): string {
  return `${NODE_TOKEN_PREFIX}${randomBytes(32).toString('hex')}`;
}

/** token 哈希：存库与校验共用同一口径 */
export function hashNodeToken(token: string): string {
  return createHash('sha256').update(token.trim()).digest('hex');
}

/** 格式合法性：必须是 rpnode_ 前缀 + 足够长度的十六进制串 */
export function isNodeTokenWellFormed(token: string): boolean {
  return new RegExp(`^${NODE_TOKEN_PREFIX}[0-9a-f]{32,}$`, 'i').test(token.trim());
}

/** 恒定时间比较哈希，避免通过响应耗时推断 token */
export function safeHashEquals(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf8');
  const bb = Buffer.from(b, 'utf8');
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}
