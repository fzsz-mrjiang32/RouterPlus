import { Injectable, Logger, OnModuleDestroy, Optional } from '@nestjs/common';
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type Server } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import type { Duplex } from 'node:stream';
import type { Site } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { SiteService, sitePortBindings, siteUsesTlsOn, siteUpstreamBase } from './site.service';
import { TlsService } from './tls.service';
import { markInboundTlsDone, markInboundTlsStart } from './inbound-tls';
// v2.0.0-a14：WebSocket 规则（可选依赖，测试夹具未注册时回退原"一律断开"行为）
import { WsRuleService } from '../proxy/ws-rules.service';
import {
  writeDeny,
  writeRedirect,
  writeMock,
  sanitizeUpgradeHeaders,
  tunnelUpgrade,
  parseUpstreamWs,
} from '../proxy/ws-proxy';

export interface PortStatus {
  port: number;
  tls: boolean;
  sites: number;
  console: boolean;
  listening: boolean;
  error?: string;
  /** 是否由「端口管理」显式声明（用于前端区分站点端口 / 手工端口） */
  declared?: boolean;
  /** 手工端口的备注 */
  note?: string | null;
}

export interface ListenerWiring {
  /** 控制台 express 实例（含静态资源、GraphQL、REST） */
  consoleApp: RequestListener | null;
  /** 纯代理处理函数 */
  proxyHandler: RequestListener;
  mainPort: number;
  consolePath: string;
  consoleEnabled: boolean;
  consolePort: number;
  /** 固定的 HTTPS 端口（8443 之类），强制 TLS，与主端口同样的分发逻辑 */
  httpsPort?: number;
  /** HTTP-01 验证：返回该 token 对应的 keyAuthorization（找不到返回 null） */
  acmeChallenge?: (token: string) => string | null;
}

/**
 * 多端口监听管理器。
 *
 * 每个端口一个 http(s).Server；同一端口上既可能承载控制台也可能承载多个站点，
 * 由 Host 决定路由到哪个站点，由路径前缀决定是否交给控制台。
 * 站点/端口/证书变更后调用 sync() 做增量收敛，不重启进程。
 */
@Injectable()
export class ListenerManager implements OnModuleDestroy {
  private readonly logger = new Logger(ListenerManager.name);
  private readonly servers = new Map<number, Server>();
  private readonly statuses = new Map<number, PortStatus>();
  private wiring: ListenerWiring | null = null;
  private syncing = false;
  private pending = false;
  /** HTTP/2 只存不生效，提示一次即可，避免每次 sync 刷日志 */
  private http2Warned = false;

  constructor(
    private readonly prisma: PrismaService,
    private readonly sites: SiteService,
    private readonly tls: TlsService,
    @Optional() private readonly wsRules?: WsRuleService,
  ) {}

  /** WS 空闲超时（可配） */
  private get wsIdleTimeoutMs(): number {
    const n = Number.parseInt(process.env.RP_WS_IDLE_TIMEOUT ?? '', 10);
    return Number.isInteger(n) && n > 0 ? n : 120_000;
  }

  onModuleDestroy(): void {
    for (const server of this.servers.values()) {
      try {
        server.close();
      } catch {
        /* 忽略 */
      }
    }
    this.servers.clear();
  }

  setWiring(w: ListenerWiring): void {
    this.wiring = w;
  }

  listStatus(): PortStatus[] {
    return [...this.statuses.values()].sort((a, b) => a.port - b.port);
  }

  private isConsolePath(url: string, consolePath: string): boolean {
    const p = url.split('?')[0];
    return p === consolePath || p.startsWith(consolePath + '/');
  }

  /** 单端口的分发逻辑 */
  private dispatchFor(port: number): RequestListener {
    return (req, res) => {
      const w = this.wiring;
      if (!w) {
        res.statusCode = 503;
        res.end('gateway not ready');
        return;
      }
      // ACME HTTP-01：必须在站点解析之前，否则会被兜底站点转发到上游
      const urlPath = (req.url ?? '/').split('?')[0];
      if (urlPath.startsWith('/.well-known/acme-challenge/')) {
        const token = urlPath.slice('/.well-known/acme-challenge/'.length);
        const keyAuth = w.acmeChallenge?.(token) ?? null;
        if (keyAuth) {
          res.statusCode = 200;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end(keyAuth);
        } else {
          res.statusCode = 404;
          res.end('');
        }
        return;
      }
      // 独立控制台端口：只服务控制台
      if (w.consolePort > 0 && port === w.consolePort && port !== w.mainPort) {
        if (w.consoleEnabled && w.consoleApp && this.isConsolePath(req.url ?? '/', w.consolePath)) {
          w.consoleApp(req, res);
          return;
        }
        res.statusCode = 404;
        res.end('');
        return;
      }
      // 共用端口：控制台前缀交给 express，其余全部走代理
      if (w.consoleEnabled && w.consoleApp) {
        const p = (req.url ?? '/').split('?')[0];
        // /health 供外部健康检查（OTA 脚本、负载均衡），永远不进代理
        if (p === '/health' || this.isConsolePath(req.url ?? '/', w.consolePath)) {
          w.consoleApp(req, res);
          return;
        }
      }
      // proxyHandler 是 async：必须显式 catch，否则 unhandledRejection 会直接杀掉进程
      Promise.resolve(w.proxyHandler(req, res)).catch((e: unknown) => {
        this.logger.error(`代理异常 ${req.method} ${req.url}: ${e instanceof Error ? e.stack ?? e.message : String(e)}`);
        if (!res.headersSent) {
          res.statusCode = 500;
          res.setHeader('content-type', 'text/plain; charset=utf-8');
          res.end('proxy internal error');
        } else {
          res.destroy();
        }
      });
    };
  }

  /** 该端口是否需要 TLS，以及默认证书（优先取该端口上第一个 TLS 站点的证书） */
  private async tlsFor(port: number, sites: Site[]): Promise<{ key: Buffer; cert: Buffer } | null> {
    const tlsSites = sites.filter((s) => siteUsesTlsOn(s, port));
    if (tlsSites.length === 0) return null;
    for (const site of tlsSites) {
      // v0.10.0：优先取该端口绑定上指定的证书，未指定才回退站点默认证书
      const binding = sitePortBindings(site).find((b) => b.port === port && b.tls);
      const certId = binding?.certificateId || site.certificateId;
      const pair = await this.tls.getByCertId(certId);
      if (pair) return { key: pair.key, cert: pair.cert };
    }
    const self = await this.tls.ensureSelfSigned();
    return self ? { key: self.key, cert: self.cert } : null;
  }

  private async openPort(port: number, sites: Site[], consoleOnly: boolean, wantTls: boolean): Promise<void> {
    const w = this.wiring;
    if (!w) return;
    if (this.servers.has(port)) return;

    const handler = this.dispatchFor(port);
    let creds = consoleOnly ? await this.tls.ensureSelfSigned() : await this.tlsFor(port, sites);
    if (wantTls && !creds) creds = await this.tls.ensureSelfSigned();
    const useTls = Boolean(creds);
    let server: Server;

    if (creds) {
      server = createHttpsServer({ key: creds.key, cert: creds.cert, SNICallback: this.tls.sniCallback() }, handler);
      // 入站 TLS 握手合计打点（F10.16）：connection=TCP 建立即握手起点，
      // secureConnection=握手完成记耗时；打点失败不影响服务。
      server.on('connection', (socket) => markInboundTlsStart(socket));
      server.on('secureConnection', (tlsSocket) => markInboundTlsDone(tlsSocket));
    } else {
      server = createHttpServer(handler);
    }

    const status: PortStatus = {
      port,
      tls: useTls,
      sites: consoleOnly ? 0 : sites.length,
      console: port === w.mainPort || port === w.consolePort,
      listening: false,
    };
    this.statuses.set(port, status);

    // WebSocket 升级：本站点未实现 WS 代理，一律断开连接。
    // 站点开启 blockWebsocket 时额外打一条 warn，便于运维知道「是策略拦的」。
    server.on('upgrade', (req: IncomingMessage, socket: Duplex) => {
      void this.handleUpgrade(port, req, socket);
    });

    await new Promise<void>((resolve) => {
      let settled = false;
      const done = (): void => {
        if (!settled) {
          settled = true;
          resolve();
        }
      };
      server.once('listening', () => {
        status.listening = true;
        this.logger.log(
          `${useTls ? 'HTTPS' : 'HTTP '} 0.0.0.0:${port}${consoleOnly ? '（仅控制台）' : `（${sites.length} 个站点）`}`,
        );
        done();
      });
      server.on('error', (e: NodeJS.ErrnoException) => {
        status.listening = false;
        status.error = e.code === 'EADDRINUSE' ? `端口 ${port} 已被占用` : e.message;
        this.logger.error(`监听 ${port} 失败: ${status.error}`);
        done();
      });
      try {
        server.listen(port, '0.0.0.0');
      } catch (e) {
        // 非法端口（NaN / 越界）会同步抛错，必须吞掉：一个端口配置错了不能拖垮整个进程
        status.listening = false;
        status.error = e instanceof Error ? e.message : String(e);
        this.logger.error(`监听 ${port} 失败: ${status.error}`);
        done();
      }
    });

    if (status.listening) this.servers.set(port, server);
    else server.close();
  }

  /**
   * WebSocket 升级处理（v2.0.0-a14）。
   *
   * 规则动作分派：block/deny → 403；drop → 断开；redirect → 301/302；
   * mock → 握手期响应；passthrough/rewrite → 字节透传到上游 WS。
   * 站点开启「阻止 WebSocket」优先 deny。无站点或未启用 WS 规则模块时回退原"断开"行为。
   * 判定异常一律断开，绝不把 socket 悬在那里。
   */
  private async handleUpgrade(port: number, req: IncomingMessage, socket: Duplex): Promise<void> {
    const rawUrl = req.url ?? '/';
    const urlPath = rawUrl.split('?')[0];
    const host = String(req.headers.host ?? '');
    try {
      const hit = await this.sites.resolve(port, req.headers.host, urlPath);
      if (!hit?.site) {
        this.logger.debug(`WebSocket 升级无匹配站点，断开 ${host}${urlPath}`);
        socket.destroy();
        return;
      }
      if (hit.site.blockWebsocket) {
        this.logger.warn(`站点「${hit.site.name}」已开启阻止 WebSocket，拒绝升级 ${host}${urlPath}`);
        writeDeny(socket);
        return;
      }
      // WS 规则模块未注册（测试夹具/旧构建）：保持原行为直接断开
      if (!this.wsRules) {
        this.logger.debug(`WebSocket 规则模块未启用，断开 ${host}${urlPath}`);
        socket.destroy();
        return;
      }

      const headers = req.headers as Record<string, string>;
      const decision = await this.wsRules.decide(urlPath, hit.site.id, headers, null);
      switch (decision.kind) {
        case 'drop':
          this.logger.debug(`WS 规则 drop，断开 ${host}${urlPath}`);
          socket.destroy();
          return;
        case 'deny':
          writeDeny(socket);
          return;
        case 'redirect':
          writeRedirect(socket, decision.status, decision.to);
          return;
        case 'mock':
          writeMock(socket, decision.status, decision.headers, decision.body);
          return;
        case 'tunnel':
        case 'pass': {
          // 默认上游：站点 target（http→ws）；规则 tunnel 动作可指定完整 ws(s) URL
          let upstream = decision.kind === 'tunnel' ? decision.upstream : '';
          if (!upstream) {
            const base = siteUpstreamBase(hit.site).replace(/^http/, 'ws');
            const targetPath = hit.site.targetPath || '';
            upstream = `${base.replace(/\/$/, '')}${targetPath.startsWith('/') ? targetPath : '/' + targetPath}`;
          }
          const wsUrl = parseUpstreamWs(upstream);
          if (!wsUrl) {
            this.logger.warn(`WebSocket 上游地址非法，断开 ${upstream}`);
            socket.destroy();
            return;
          }
          const cleanHeaders = sanitizeUpgradeHeaders(req.headers);
          await tunnelUpgrade(socket, wsUrl, cleanHeaders, this.wsIdleTimeoutMs);
          return;
        }
      }
    } catch (e) {
      this.logger.warn(`WebSocket 升级处理失败，按断开处理: ${String(e)}`);
      try { socket.destroy(); } catch { /* 忽略 */ }
    }
  }

  /**
   * HTTP/2 只做存储：运行时仍是 https.createServer（HTTP/1.1）。
   * 改造为 http2.createSecureServer 会影响 setSecureContext 证书热更新与控制台共用端口的分发，
   * 风险高于收益，因此这里只提示一次。
   */
  private warnHttp2Unsupported(byPort: Map<number, Site[]>): void {
    if (this.http2Warned) return;
    let count = 0;
    for (const sites of byPort.values()) {
      for (const site of sites) if (site.http2) count += 1;
    }
    if (count === 0) return;
    this.http2Warned = true;
    this.logger.warn(`HTTP/2 配置已保存（${count} 个站点），当前运行时未启用，仍以 HTTP/1.1 + TLS 提供服务`);
  }

  private closePort(port: number): void {
    const server = this.servers.get(port);
    if (!server) return;
    try {
      server.close();
      // 主动断开 keep-alive，避免旧连接拖住端口
      server.closeAllConnections?.();
    } catch {
      /* 忽略 */
    }
    this.servers.delete(port);
    this.statuses.delete(port);
    this.logger.log(`已关闭端口 ${port}`);
  }

  /**
   * 收敛到期望状态。
   * 并发调用会排队（配置页连续保存时不会互相踩）。
   */
  async sync(force = false): Promise<void> {
    if (!this.wiring) return;
    if (this.syncing) {
      this.pending = true;
      return;
    }
    this.syncing = true;
    try {
      do {
        this.pending = false;
        await this.syncOnce(force);
        force = false;
      } while (this.pending);
    } finally {
      this.syncing = false;
    }
  }

  private async syncOnce(force: boolean): Promise<void> {
    const w = this.wiring;
    if (!w) return;

    // 端口管理里手工声明的监听端口（没有站点也要占住端口）
    const extraRows = await this.prisma.gatewayPort.findMany({ where: { enabled: true } });
    const extraTls = new Map<number, boolean>();
    for (const row of extraRows) {
      if (Number.isInteger(row.port) && row.port > 0 && row.port < 65536) extraTls.set(row.port, row.tls);
    }

    const byPortRaw = await this.sites.bindingsByPort();
    const byPort = new Map<number, Site[]>();
    const tlsPorts = new Set<number>();
    for (const [port, bindings] of byPortRaw) {
      byPort.set(
        port,
        bindings.map((b) => b.site),
      );
      if (bindings.some((b) => b.tls)) tlsPorts.add(port);
    }
    this.warnHttp2Unsupported(byPort);

    const desired = new Set<number>([w.mainPort, ...byPort.keys(), ...extraTls.keys()]);
    if (w.httpsPort && w.httpsPort > 0) desired.add(w.httpsPort);
    if (w.consolePort > 0 && w.consoleEnabled) desired.add(w.consolePort);
    if (!w.consoleEnabled && w.consolePort > 0 && w.consolePort !== w.mainPort) desired.delete(w.consolePort);

    if (force) {
      for (const port of [...this.servers.keys()]) this.closePort(port);
    }

    for (const port of [...this.servers.keys()]) {
      if (!desired.has(port)) this.closePort(port);
    }

    for (const port of [...desired].sort((a, b) => a - b)) {
      const consoleOnly = w.consolePort > 0 && port === w.consolePort && port !== w.mainPort;
      const wantTls = tlsPorts.has(port) || w.httpsPort === port || extraTls.get(port) === true;
      // 协议模式从 http 改成 https（或反之）时，端口必须重开才能换 server 类型
      const existing = this.statuses.get(port);
      if (existing?.listening && existing.tls !== wantTls) {
        this.logger.log(`端口 ${port} 协议变更：${existing.tls ? 'HTTPS' : 'HTTP'} -> ${wantTls ? 'HTTPS' : 'HTTP'}，重开`);
        this.closePort(port);
      }
      await this.openPort(port, byPort.get(port) ?? [], consoleOnly, wantTls);
    }

    // 已存在但站点数量变化的端口，仅更新展示状态
    for (const [port, status] of this.statuses) {
      status.sites = byPort.get(port)?.length ?? 0;
      status.console = port === w.mainPort || port === w.consolePort;
      status.declared = extraTls.has(port);
      status.note = extraRows.find((r) => r.port === port)?.note ?? null;
    }
  }

  /**
   * 证书变更后刷新 TLS 上下文。
   * 关键：不能 close 端口重开——控制台和代理共用端口，重开会把正在返回的响应连根掐断
   * （表现就是保存站点时请求直接空响应）。用 setSecureContext 原地换证书。
   */
  async reload(): Promise<void> {
    this.tls.invalidate();
    const byPort = await this.sites.bindingsByPort();
    for (const [port, server] of this.servers) {
      const status = this.statuses.get(port);
      if (!status?.tls) continue;
      const pair = await this.tlsFor(port, byPort.get(port)?.map((b) => b.site) ?? []);
      if (!pair) continue;
      try {
        (server as unknown as { setSecureContext: (o: { key: Buffer; cert: Buffer }) => void }).setSecureContext({
          key: pair.key,
          cert: pair.cert,
        });
      } catch (e) {
        this.logger.warn(`端口 ${port} 证书热更新失败: ${String(e)}`);
      }
    }
    await this.sync(false);
  }
}
