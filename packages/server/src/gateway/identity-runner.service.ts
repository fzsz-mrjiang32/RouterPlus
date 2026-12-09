import { Injectable } from '@nestjs/common';
import type { IdentityModule } from '@prisma/client';
import { IdentityService, type Identity } from '../traffic/identity.service';
import { fromJsonText } from '../common/json-field';
import { accountKeyFromDeviceClue, extractDeviceIdHints, pickShortDeviceId } from './device-id-hints';
import * as boeyu from '../plugins/boeyu/boeyu.identity';
import type { BoeyuEnvelope } from '../plugins/boeyu/boeyu.identity';

export interface IdentityContext {
  headers: Record<string, unknown>;
  query: Record<string, unknown>;
  body: unknown;
  rawBodyText?: string;
  method: string;
  path: string;
}

export interface RequestIdentityHint {
  deviceKey: string | null;
  token: string | null;
  /** 直接从请求里就能确定的身份（header / jwt 模块） */
  direct: Identity | null;
  /** v0.9.6：16 位 hex 设备号线索，待反查真人（不当 accountKey） */
  deviceIdHint: string | null;
}

interface HeaderConfig {
  userHeader?: string;
  deviceHeader?: string;
  tokenHeader?: string;
}

interface JwtConfig {
  /** 从哪个 header 取 JWT，默认 authorization（Bearer 前缀自动去掉） */
  header?: string;
  /** 用户名取哪个 claim，默认 sub */
  claim?: string;
}

/** 响应信封（boeyu 协议）：类型定义随插件迁到 plugins/boeyu */
type SessionEnvelope = BoeyuEnvelope;

/** base64url 解码（JWT payload），不引入额外依赖 */
function b64urlDecode(s: string): string {
  const pad = s.length % 4 === 0 ? '' : '='.repeat(4 - (s.length % 4));
  return Buffer.from(s.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}

function pickFromList(d: Record<string, unknown>, keys: string[]): string | null {
  for (const k of keys) {
    const v = d[k];
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number') return String(v);
  }
  return null;
}

/**
 * 身份模块执行器：把「用户是谁」从代理内核里拆出来。
 *
 * 模块是数据（DB 行），执行逻辑按 kind 分派：
 * - header / jwt：通用能力，留在核心；
 * - boeyu：客户端专属解析，全部在 plugins/boeyu 内实现（v0.11.1 剥离）。
 */
@Injectable()
export class IdentityRunnerService {
  constructor(private readonly identity: IdentityService) {}

  /**
   * 请求侧：提取 deviceKey / token / 16 位 hex deviceId 线索，或直接给出身份。
   * v0.9.6：boeyu_device_id / boeyu_share_device_id / device_id / DEVICE_KEY
   * 等字段（大小写不敏感）统一归一为设备线索；RSA 密文继续由 identity-sanitize 丢弃。
   */
  inspect(mod: IdentityModule | null | undefined, ctx: IdentityContext): RequestIdentityHint {
    const candidates = extractDeviceIdHints(ctx);
    const rawDeviceKey = this.identity.extractDeviceKey(ctx);
    const deviceKey = rawDeviceKey ?? pickShortDeviceId(candidates) ?? null;
    const deviceIdHint = pickShortDeviceId([...candidates, rawDeviceKey, deviceKey]);

    if (!mod || !mod.enabled) {
      // 无模块：仍抽取 deviceKey 供封禁判定用（兼容旧行为）
      return {
        deviceKey,
        token: this.identity.extractToken(ctx),
        direct: null,
        deviceIdHint,
      };
    }

    switch (mod.kind) {
      case 'header': {
        const cfg = fromJsonText<HeaderConfig>(mod.config, {});
        const userHeader = (cfg.userHeader ?? 'x-user-name').toLowerCase();
        const deviceHeader = (cfg.deviceHeader ?? 'x-device-key').toLowerCase();
        const tokenHeader = (cfg.tokenHeader ?? 'x-user-token').toLowerCase();
        const userName = strHeader(ctx.headers[userHeader]);
        const deviceKeyFromHeader = strHeader(ctx.headers[deviceHeader]) ?? deviceKey;
        const token = strHeader(ctx.headers[tokenHeader]) ?? this.identity.extractToken(ctx);
        return {
          deviceKey: deviceKeyFromHeader,
          token,
          // F12.1：密文兜底丢弃；v0.9.6：16 位 hex 设备号绝不冒充 accountKey
          direct: userName
            ? {
                userName,
                accountKey: accountKeyFromDeviceClue(deviceKeyFromHeader) ?? userName,
                deviceKey: deviceKeyFromHeader,
                deviceIdHint,
                lastSeenAt: Date.now(),
              }
            : null,
          deviceIdHint,
        };
      }
      case 'jwt': {
        const cfg = fromJsonText<JwtConfig>(mod.config, {});
        const raw = strHeader(ctx.headers[(cfg.header ?? 'authorization').toLowerCase()]);
        const token = raw ? raw.replace(/^Bearer\s+/i, '') : this.identity.extractToken(ctx);
        let userName: string | null = null;
        if (token && token.split('.').length === 3) {
          try {
            const payload = JSON.parse(b64urlDecode(token.split('.')[1])) as Record<string, unknown>;
            const claim = cfg.claim ?? 'sub';
            userName = pickFromList(payload, [claim, 'name', 'username', 'preferred_username', 'email']);
          } catch {
            /* 非标准 JWT，忽略 */
          }
        }
        return {
          deviceKey,
          token,
          direct: userName
            ? {
                userName,
                accountKey: accountKeyFromDeviceClue(deviceKey) ?? userName,
                deviceKey,
                deviceIdHint,
                lastSeenAt: Date.now(),
              }
            : null,
          deviceIdHint,
        };
      }
      case 'boeyu':
      case 'none':
      default:
        // boeyu：令牌与设备号线索的抽取规则由插件决定（当前与通用规则一致）
        return {
          ...boeyu.inspect(ctx, this.identity.extractToken(ctx), deviceKey, deviceIdHint),
          direct: null,
        };
    }
  }

  /**
   * 响应侧：从登录 / 策略下发响应里补全身份。
   * 只有 boeyu 插件会做这件事，其它模块返回 null。
   */
  onJsonResponse(
    mod: IdentityModule | null | undefined,
    ctx: IdentityContext,
    json: SessionEnvelope,
    opts: { token: string | null; deviceKey: string | null; isSessionEndpoint: boolean; isStrategy: boolean },
  ): Identity | null {
    if (!mod || !mod.enabled || mod.kind !== 'boeyu') return null;
    return boeyu.onJsonResponse(this.identity, ctx, json, opts);
  }

  /** 会话观测：登录 / getUserStatus 成功后返回落库所需字段 */
  loginRecord(
    mod: IdentityModule | null | undefined,
    json: SessionEnvelope,
    hint: { token: string | null; deviceKey: string | null },
  ): ReturnType<typeof boeyu.loginRecord> {
    if (!mod || !mod.enabled || mod.kind !== 'boeyu') return null;
    return boeyu.loginRecord(json, hint);
  }
}

function strHeader(v: unknown): string | null {
  if (Array.isArray(v)) return typeof v[0] === 'string' ? v[0] : null;
  return typeof v === 'string' && v.trim() ? v.trim() : null;
}
