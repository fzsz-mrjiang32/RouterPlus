import { Injectable, UnauthorizedException } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import { randomBytes } from 'node:crypto';

/** token 有效期（60s，短时效一次性；架构 I.1.13 拍板） */
const TOKEN_TTL_SECONDS = 60;
/** jti 内存集合上限：FIFO 淘汰，防膨胀 */
const MAX_JTI = 1000;

interface RawTokenPayload {
  /** 固定 'raw'：与控制台登录 JWT（sub='admin'）区分 */
  sub: string;
  /** 绑定的 TrafficLog id */
  tid: string;
  /** 一次性凭据（用后即焚） */
  jti: string;
  iat?: number;
  exp?: number;
}

/**
 * 原文下载一次性短时效 token（F10.28，G.19 契约）：
 * - 唯一签发入口（禁止控制器内联 jwt.sign）；
 * - 60s 有效 + tid 绑定 + jti 用后即焚（内存 Set，上限 1000 FIFO）；
 * - 裸 URL（无 Authorization 头且无 token）依旧 401——由 RawAccessGuard 保证。
 */
@Injectable()
export class RawDownloadTokenService {
  /** 已签发未消费的 jti（校验通过即删除；过期 token 的 jti 随 FIFO 淘汰） */
  private readonly issued = new Set<string>();
  /** FIFO 队列：超过上限淘汰最早的 jti */
  private queue: string[] = [];

  constructor(private readonly jwt: JwtService) {}

  /** 签发一次性下载 token（60s 有效、绑定 tid） */
  issue(id: string): string {
    const jti = randomBytes(16).toString('hex');
    this.queue.push(jti);
    this.issued.add(jti);
    if (this.queue.length > MAX_JTI) {
      const drop = this.queue.shift();
      if (drop) this.issued.delete(drop);
    }
    return this.jwt.sign({ sub: 'raw', tid: id, jti }, { expiresIn: TOKEN_TTL_SECONDS });
  }

  /**
   * 校验：签名 / 过期（jwt.verify）/ tid 匹配 / jti 未消费。
   * 任何失败抛 UnauthorizedException（裸 URL 与伪造 token 一视同仁）。
   */
  verify(id: string, token: string): boolean {
    let payload: RawTokenPayload;
    try {
      payload = this.jwt.verify<RawTokenPayload>(String(token ?? ''));
    } catch {
      throw new UnauthorizedException({ status: 401, msg: 'download token invalid or expired' });
    }
    if (payload.sub !== 'raw' || payload.tid !== String(id ?? '')) {
      throw new UnauthorizedException({ status: 401, msg: 'download token mismatch' });
    }
    // jti 用后即焚：第二次请求（哪怕还在 60s 内）一律拒绝
    if (!payload.jti || !this.issued.has(payload.jti)) {
      throw new UnauthorizedException({ status: 401, msg: 'download token already used' });
    }
    this.issued.delete(payload.jti);
    return true;
  }
}
