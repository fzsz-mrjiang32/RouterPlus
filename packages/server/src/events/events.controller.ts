import { Controller, Get, Logger, OnModuleDestroy, Req, Res } from '@nestjs/common';
import { JwtService } from '@nestjs/jwt';
import type { Request, Response } from 'express';
import { AdminSessionService } from '../auth/admin-session.service';
import { AUTH_COOKIE, type JwtPayload } from '../auth/jwt-auth.guard';
import { TrafficService, type StatsSnapshot } from '../traffic/traffic.service';

/** 推送周期：3 秒一帧（概览面板的「静默刷新」） */
const PUSH_INTERVAL_MS = 3000;
/** 全局并发上限：超限直接 503，避免每个浏览器标签页都占用一个轮询定时器 */
const MAX_CONCURRENT_STREAMS = 20;
/** 复用的统计窗口：始终是最近 24 小时 */
const STATS_RANGE_HOURS = 24;

/** SSE 帧：`data: {"type":"stats","data":{...}}\n\n` */
interface StatsFrame {
  type: 'stats';
  data: StatsSnapshot;
}

/**
 * 概览数据的 SSE 长连接。
 *
 * 为什么需要它：控制台每 15~30 秒轮询一次 GraphQL，移动端锁屏/切后台回来经常看到
 * 过期数据；SSE 由服务端主动推，前端直接替换数据，不需要任何 loading 骨架。
 *
 * 鉴权：EventSource 无法自定义请求头，所以这里接受三种凭证（优先级从高到低）：
 *   1. HttpOnly cookie `cc_token`（同源 EventSource 会自动带上，线上主路径）
 *   2. `Authorization: Bearer <jwt>`（curl / 调试脚本）
 *   3. `?token=<jwt>`（无法使用 cookie 的宿主环境）
 * 校验逻辑与 JwtAuthGuard 一致：验签 + sid 对应的管理会话必须未 revoked。
 *
 * 本机回环（127.0.0.1 / ::1）且未携带任何凭证时放行，方便 `curl localhost/_console/events`
 * 排查问题；带凭证但凭证无效，仍然 401（不做「失败后降级」）。
 */
@Controller('events')
export class EventsController implements OnModuleDestroy {
  private readonly logger = new Logger(EventsController.name);
  /** 当前活跃连接数 */
  private active = 0;
  /** 所有活跃连接的定时器，进程退出时统一清理 */
  private readonly timers = new Set<NodeJS.Timeout>();

  constructor(
    private readonly traffic: TrafficService,
    private readonly jwt: JwtService,
    private readonly adminSession: AdminSessionService,
  ) {}

  @Get()
  async stream(@Req() req: Request, @Res() res: Response): Promise<void> {
    const authorized = await this.authorize(req);
    if (!authorized) {
      res.status(401).json({ status: 401, msg: 'unauthorized', data: null });
      return;
    }

    if (this.active >= MAX_CONCURRENT_STREAMS) {
      this.logger.warn(`SSE 并发已达上限 ${MAX_CONCURRENT_STREAMS}，拒绝新连接`);
      res.status(503).json({ status: 503, msg: 'too_many_streams', data: null });
      return;
    }

    this.active += 1;
    res.status(200);
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    // 关掉 Nginx 等反代的响应缓冲，否则事件会被攒着一起发
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders?.();

    // 首帧立即推，避免前端连上后干等 3 秒
    void this.push(res);

    const timer = setInterval(() => {
      void this.push(res);
    }, PUSH_INTERVAL_MS);
    timer.unref?.();
    this.timers.add(timer);

    let closed = false;
    const cleanup = (): void => {
      if (closed) return; // req/res 的 close 可能都触发，保证只减一次
      closed = true;
      clearInterval(timer);
      this.timers.delete(timer);
      this.active = Math.max(0, this.active - 1);
    };

    req.on('close', cleanup);
    req.on('aborted', cleanup);
    res.on('close', cleanup);
  }

  /** 连接断开 / 进程退出时清掉所有定时器 */
  onModuleDestroy(): void {
    for (const timer of this.timers) clearInterval(timer);
    this.timers.clear();
    this.active = 0;
  }

  /** 取凭证：cookie → Bearer → query，与 JwtAuthGuard.extractToken 的优先级保持一致 */
  private tokenOf(req: Request): string | null {
    const cookieToken = (req as Request & { cookies?: Record<string, string> }).cookies?.[AUTH_COOKIE];
    if (cookieToken) return cookieToken;

    const header = req.headers?.authorization;
    if (typeof header === 'string' && header.startsWith('Bearer ')) {
      const bearer = header.slice(7).trim();
      if (bearer) return bearer;
    }

    const query = req.query?.token;
    if (typeof query === 'string' && query.trim()) return query.trim();
    return null;
  }

  /** 是否本机回环（IPv4 / IPv6 / IPv4-mapped） */
  private isLoopback(req: Request): boolean {
    const ip = req.ip ?? req.socket?.remoteAddress ?? '';
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  }

  private async authorize(req: Request): Promise<boolean> {
    const token = this.tokenOf(req);
    // 无凭证 + 本机回环：仅当 EVENTS_LOCAL_BYPASS=1 时放行（默认 0）。
    // 历史默认放行在本机反代（nginx 同机）部署下等于对外零认证，v0.7.6 起改为显式开关。
    if (!token) {
      if (process.env.EVENTS_LOCAL_BYPASS === '1' && this.isLoopback(req)) return true;
      return false;
    }

    let payload: JwtPayload;
    try {
      payload = this.jwt.verify<JwtPayload>(token);
    } catch {
      return false;
    }
    if (!payload.sid) return false;
    const active = await this.adminSession.isActive(payload.sid);
    if (active) void this.adminSession.touch(payload.sid);
    return active;
  }

  /** 推一帧统计；写失败（连接已断开）时静默，由 close 事件负责收尾 */
  private async push(res: Response): Promise<void> {
    try {
      const data = await this.traffic.stats(STATS_RANGE_HOURS);
      const frame: StatsFrame = { type: 'stats', data };
      res.write(`data: ${JSON.stringify(frame)}\n\n`);
    } catch (e) {
      this.logger.warn(`SSE 推送失败: ${String(e)}`);
    }
  }
}
