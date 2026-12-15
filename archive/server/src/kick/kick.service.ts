import { HttpException, Injectable, Logger } from '@nestjs/common';
import { SessionsService } from '../traffic/sessions.service';
import { AppConfigService } from '../config/app-config.service';
import { ProtocolService } from '../protocol/protocol.service';
import { buildUpstreamUrl } from '../common/ssrf';
import { requestUpstream } from '../proxy/upstream-client';
import * as liveCredentials from '../common/live-credentials';

/** 单个 admin 每分钟最多 20 次踢人 */
const KICK_LIMIT_PER_MINUTE = 20;
const KICK_WINDOW_MS = 60_000;
const KICK_TIMEOUT_MS = 8_000;
/** 限流桶上限：防止不同 adminId 持续换新导致 Map 无界增长（内存隐患加固） */
const KICK_RATE_MAX_ENTRIES = 512;
/** 不沿用这些头：由本机重算或属于控制台自身鉴权 */
const SKIP_HEADERS = new Set([
  'host',
  'content-length',
  'connection',
  'accept-encoding',
  'transfer-encoding',
  'x-signature',
  'x-nonce',
  'x-timestamp',
]);

export interface KickResult {
  id: string;
  ok: boolean;
  reason?: string;
}

interface RateBucket {
  count: number;
  at: number;
}

/**
 * 踢人：主动让远端会话失效。
 *
 * 判定二选一：
 *  1) 本地存在该 deviceKey 的 active 会话 → 直接成功（本地下线即可）；
 *  2) 否则用活凭证调用 protocol.yaml 白名单里的 getUserStatus，
 *     HTTP200 且 body.status===101 视为成功。
 *
 * 凭证只从内存 live-credentials 读取，未命中返回 credential_expired；
 * 目标 URL 一律经 buildUpstreamUrl 的 SSRF 校验。
 */
@Injectable()
export class KickService {
  private readonly logger = new Logger(KickService.name);
  private readonly rates = new Map<string, RateBucket>();

  constructor(
    private readonly sessions: SessionsService,
    private readonly config: AppConfigService,
    private readonly protocol: ProtocolService,
  ) {}

  private checkRate(adminId: string): void {
    const key = adminId || 'admin';
    const now = Date.now();
    const bucket = this.rates.get(key);
    if (!bucket || now - bucket.at > KICK_WINDOW_MS) {
      // 顺手清理过期桶：只在需要写新桶时做，摊薄成本，避免每个请求 O(n)
      if (!bucket && this.rates.size >= KICK_RATE_MAX_ENTRIES) this.pruneRates(now);
      this.rates.set(key, { count: 1, at: now });
      return;
    }
    if (bucket.count >= KICK_LIMIT_PER_MINUTE) {
      throw new HttpException({ status: 429, msg: 'too_many_kicks', data: null }, 429);
    }
    bucket.count += 1;
  }

  /** 删除过期桶；若仍超上限，淘汰最旧的一批（按 at 升序，Map 插入序近似时间序） */
  private pruneRates(now: number): void {
    for (const [k, v] of this.rates) {
      if (now - v.at > KICK_WINDOW_MS) this.rates.delete(k);
    }
    while (this.rates.size >= KICK_RATE_MAX_ENTRIES) {
      const oldest = this.rates.keys().next().value;
      if (oldest === undefined) break;
      this.rates.delete(oldest);
    }
  }

  async kickSessions(ids: string[], adminId = 'admin'): Promise<KickResult[]> {
    this.checkRate(adminId);
    const rows = await this.sessions.findByIds(ids);
    const byId = new Map(rows.map((row) => [row.id, row]));
    const results: KickResult[] = [];

    for (const id of [...new Set(ids)]) {
      try {
        const session = byId.get(id);
        if (!session) {
          results.push({ id, ok: false, reason: 'not_found' });
          continue;
        }
        const deviceKey = session.deviceKey?.trim() ?? '';
        if (!deviceKey) {
          results.push({ id, ok: false, reason: 'no_device_key' });
          continue;
        }
        if (await this.sessions.hasActiveDevice(deviceKey)) {
          results.push({ id, ok: true, reason: 'local_active' });
          continue;
        }
        const credential = liveCredentials.get(deviceKey) ?? liveCredentials.get(id);
        if (!credential) {
          results.push({ id, ok: false, reason: 'credential_expired' });
          continue;
        }
        results.push(await this.kickRemote(id, credential.headers));
      } catch (e) {
        this.logger.warn(`踢人失败 ${id}: ${String(e)}`);
        results.push({ id, ok: false, reason: 'upstream_error' });
      }
    }
    return results;
  }

  /** 远端校验：只允许 protocol.yaml 白名单路径 */
  private async kickRemote(id: string, headers: Record<string, string>): Promise<KickResult> {
    const def = this.protocol.raw.paths?.userStatus;
    if (!def) return { id, ok: false, reason: 'path_not_configured' };
    const upstreamBase = await this.config.getUpstreamBase();
    let target: URL;
    try {
      target = buildUpstreamUrl(upstreamBase, def.path, '');
    } catch (e) {
      this.logger.warn(`踢人目标被 SSRF 拦截: ${String(e)}`);
      return { id, ok: false, reason: 'blocked_by_scope' };
    }

    const fwdHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers ?? {})) {
      const lower = k.toLowerCase();
      if (SKIP_HEADERS.has(lower)) continue;
      fwdHeaders[lower] = v;
    }

    try {
      const up = await requestUpstream(target, {
        method: def.method === 'GET' ? 'GET' : def.method,
        headers: fwdHeaders,
        body: null,
        timeoutMs: KICK_TIMEOUT_MS,
      });
      if (up.status !== 200) return { id, ok: false, reason: `http_${up.status}` };
      const body = JSON.parse(up.body.toString('utf8')) as { status?: number };
      if (body.status !== 101) return { id, ok: false, reason: 'not_logged_in' };
      return { id, ok: true, reason: 'remote_status_101' };
    } catch {
      return { id, ok: false, reason: 'upstream_error' };
    }
  }
}
