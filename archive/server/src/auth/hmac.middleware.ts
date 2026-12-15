import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { Logger, type INestApplication } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { NextFunction, Request, Response } from 'express';
import { AdminSessionService } from './admin-session.service';
import { extractToken, type JwtPayload } from './jwt-auth.guard';

/**
 * 全字段 HMAC 校验中间件。
 *
 * 协议（前端必须严格照此实现）：
 *
 *   stringToSign = `${METHOD}\n${PATH}\n${TIMESTAMP}\n${NONCE}\n${SHA256_HEX(RAW_BODY)}`
 *   signature    = hex( HMAC_SHA256(signKey, stringToSign) )
 *
 *   - METHOD    : 大写 HTTP 方法，如 `POST`
 *   - PATH      : 不含 query 的路径，以 / 开头，如 `/graphql`（`/replay?a=1` → `/replay`）
 *   - TIMESTAMP : 毫秒时间戳字符串（13 位），如 `1733599999999`
 *   - NONCE     : 客户端随机串（建议 16 字节随机 hex，32 字符），5 分钟内不可重复
 *   - RAW_BODY  : 原始请求体字节；无请求体时对空 Buffer 求 sha256
 *
 *   请求头：x-timestamp / x-nonce / x-signature
 *
 * 校验失败一律 401 `{ status: 401, msg: 'signature_invalid', data: null }`。
 */

export const HMAC_HEADER_TIMESTAMP = 'x-timestamp';
export const HMAC_HEADER_NONCE = 'x-nonce';
export const HMAC_HEADER_SIGNATURE = 'x-signature';

/** 豁免路径：健康检查、登录（还没有 signKey）、原文下载（浏览器 window.open 无法加头） */
export const HMAC_EXEMPT_PATHS: readonly string[] = ['/health', '/auth/login', '/raw'];

/**
 * 需要强制验签的控制台接口前缀。
 *
 * 为什么不是"除豁免外全部"：本服务同时是 Android 客户端的反向代理，
 * 客户端请求（及其它厂商流量）不可能带 signKey；静态控制台资源同理。
 * 因此验签只覆盖控制台自身的 API 面（/graphql、/replay、/auth、/tools、/ota、/rule-asset），
 * 代理流量与静态资源放行。
 * （/raw 与 /events 因浏览器 window.open / EventSource 无法加自定义头，仅 JWT 保护，
 *  详见 README「安全」一节的如实说明。）
 */
export const HMAC_ENFORCED_PREFIXES: readonly string[] = ['/graphql', '/replay', '/auth', '/tools', '/ota', '/rule-asset'];

/** 时钟容差：±300 秒 */
export const HMAC_CLOCK_SKEW_MS = 300_000;
/** nonce 记忆窗口：5 分钟 */
export const HMAC_NONCE_TTL_MS = 300_000;
/** nonce 形状：前端约定 32 位 hex，这里放宽到 8~128 位 URL-safe / base64 字符 */
const NONCE_RE = /^[A-Za-z0-9+/=_-]{8,128}$/;

const SIGNATURE_INVALID = { status: 401, msg: 'signature_invalid', data: null } as const;

interface RawBodyRequest extends Request {
  rawBody?: Buffer;
}

/** 去掉控制台前缀（/_console/graphql -> /graphql），用于路径规则匹配 */
export function stripConsolePath(pathname: string): string {
  const raw = (process.env.CONSOLE_PATH ?? '/_console').trim() || '/_console';
  const base = raw.startsWith('/') ? raw.replace(/\/+$/, '') : '/' + raw.replace(/\/+$/, '');
  if (base && base !== '/' && (pathname === base || pathname.startsWith(base + '/'))) {
    const rest = pathname.slice(base.length);
    return rest === '' ? '/' : rest;
  }
  return pathname;
}

/** 路径是否豁免验签 */
export function isHmacExempt(pathname: string): boolean {
  return HMAC_EXEMPT_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

/** 路径是否需要验签 */
export function shouldEnforceHmac(pathname: string): boolean {
  return HMAC_ENFORCED_PREFIXES.some((p) => pathname === p || pathname.startsWith(p + '/'));
}

/** sha256 十六进制（小写） */
export function sha256Hex(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

/** 待签字符串 —— 前端实现签名时逐字对齐这里 */
export function buildStringToSign(input: {
  method: string;
  path: string;
  timestamp: string;
  nonce: string;
  rawBody: Buffer;
}): string {
  const method = (input.method || 'GET').toUpperCase();
  return `${method}\n${input.path}\n${input.timestamp}\n${input.nonce}\n${sha256Hex(input.rawBody)}`;
}

/** hex(HMAC_SHA256(signKey, stringToSign)) */
export function signHmac(signKey: string, stringToSign: string): string {
  return createHmac('sha256', signKey).update(stringToSign, 'utf8').digest('hex');
}

/** 定长比较（两侧都必须是 hex 字符串，长度不等直接 false） */
export function safeEqualHex(a: string, b: string): boolean {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const left = Buffer.from(a.toLowerCase(), 'utf8');
  const right = Buffer.from(b.toLowerCase(), 'utf8');
  if (left.length !== right.length || left.length === 0) return false;
  return timingSafeEqual(left, right);
}

/** 取原始请求体：JSON 解析器在 main.ts 里通过 verify 回调挂了 rawBody；raw 解析器本身就是 Buffer */
export function rawBodyOf(req: RawBodyRequest): Buffer {
  if (Buffer.isBuffer(req.rawBody)) return req.rawBody;
  if (Buffer.isBuffer(req.body)) return req.body;
  if (typeof req.body === 'string') return Buffer.from(req.body, 'utf8');
  // 兜底：没有 rawBody 且 body 已被解析成对象时用重新序列化的结果。
  // 空对象（GET 无 body 时 body-parser 会塞 {}）一律当作空 body，否则哈希会对不上。
  if (req.body && typeof req.body === 'object' && Object.keys(req.body).length > 0) {
    return Buffer.from(JSON.stringify(req.body), 'utf8');
  }
  return Buffer.alloc(0);
}

/** nonce 重放检测：内存 Map + 定期清理 */
class NonceStore {
  private readonly seen = new Map<string, number>();
  private timer: NodeJS.Timeout | null = null;
  private lastPruneAt = 0;

  /** 已用过返回 true；没用过则记下来并返回 false */
  use(nonce: string, now = Date.now()): boolean {
    // 每 10 秒最多扫一次，避免每个请求都 O(n)
    if (now - this.lastPruneAt > 10_000) {
      this.prune(now);
      this.lastPruneAt = now;
    }
    if (this.seen.has(nonce)) return true;
    this.seen.set(nonce, now);
    this.ensureTimer();
    return false;
  }

  private ensureTimer(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.prune(Date.now()), 60_000);
    // 不阻塞进程退出
    this.timer.unref?.();
  }

  private prune(now: number): void {
    for (const [key, ts] of Array.from(this.seen.entries())) {
      if (now - ts > HMAC_NONCE_TTL_MS) this.seen.delete(key);
    }
  }
}

function headerOf(req: Request, name: string): string {
  const raw = req.headers[name];
  const v = Array.isArray(raw) ? raw[0] : raw;
  return typeof v === 'string' ? v.trim() : '';
}

/**
 * 创建并返回 HMAC 中间件。必须在 body parser 之后、路由之前用 `app.use()` 注册。
 * 依赖从 Nest 容器懒取（app.use 时容器可能还没 init）。
 */
export function createHmacMiddleware(app: INestApplication) {
  const logger = new Logger('Hmac');
  const nonces = new NonceStore();
  let adminSession: AdminSessionService | null = null;
  let jwt: JwtService | null = null;

  const deps = (): { adminSession: AdminSessionService; jwt: JwtService } => {
    if (!adminSession) adminSession = app.get<AdminSessionService>(AdminSessionService);
    if (!jwt) jwt = app.get<JwtService>(JwtService);
    return { adminSession, jwt };
  };

  const reject = (res: Response, detail: string): void => {
    logger.warn(`验签失败: ${detail}`);
    res.status(401).json({ ...SIGNATURE_INVALID });
  };

  return function hmacMiddleware(req: Request, res: Response, next: NextFunction): void {
    const method = (req.method || 'GET').toUpperCase();

    // CORS 预检不可能带签名
    if (method === 'OPTIONS') {
      next();
      return;
    }

    // 开关：默认强制，HMAC_ENFORCE=0 关闭
    if (process.env.HMAC_ENFORCE === '0') {
      next();
      return;
    }

    const fullPath = req.path || '/';
    const pathname = stripConsolePath(fullPath);
    if (isHmacExempt(pathname) || !shouldEnforceHmac(pathname)) {
      next();
      return;
    }

    void (async (): Promise<void> => {
      const { adminSession, jwt } = deps();
      try {
        const timestamp = headerOf(req, HMAC_HEADER_TIMESTAMP);
        const nonce = headerOf(req, HMAC_HEADER_NONCE);
        const signature = headerOf(req, HMAC_HEADER_SIGNATURE);

        if (!timestamp || !nonce || !signature) {
          reject(res, `${method} ${pathname} 缺少签名头`);
          return;
        }

        const ts = Number(timestamp);
        if (!Number.isFinite(ts) || Math.abs(Date.now() - ts) > HMAC_CLOCK_SKEW_MS) {
          reject(res, `${method} ${pathname} 时间戳超出 ±300s（${timestamp}）`);
          return;
        }

        // 这个 nonce 已经用过（5 分钟内）→ 判定为重放
        if (!NONCE_RE.test(nonce)) {
          reject(res, `${method} ${pathname} nonce 形状非法（${nonce.slice(0, 40)}）`);
          return;
        }
        if (nonces.use(nonce)) {
          reject(res, `${method} ${pathname} nonce 重放（${nonce}）`);
          return;
        }

        const token = extractToken(req);
        if (!token) {
          reject(res, `${method} ${pathname} 未携带 token`);
          return;
        }

        let payload: JwtPayload;
        try {
          payload = jwt.verify<JwtPayload>(token);
        } catch {
          reject(res, `${method} ${pathname} token 无效`);
          return;
        }

        const sid = payload.sid;
        if (!sid) {
          // 旧 token 没有 sid：无法确定 signKey，强制重新登录
          reject(res, `${method} ${pathname} token 缺少 sid，需重新登录`);
          return;
        }

        const signKey = await adminSession.signKeyFor(sid);
        if (!signKey) {
          reject(res, `${method} ${pathname} 会话 ${sid} 不存在或已失效`);
          return;
        }

        const expected = signHmac(
          signKey,
          buildStringToSign({ method, path: fullPath, timestamp, nonce, rawBody: rawBodyOf(req) }),
        );
        if (!safeEqualHex(expected, signature)) {
          reject(res, `${method} ${pathname} 签名不匹配`);
          return;
        }

        next();
      } catch (e) {
        logger.error(`验签异常: ${String(e)}`);
        res.status(401).json({ ...SIGNATURE_INVALID });
      }
    })();
  };
}
