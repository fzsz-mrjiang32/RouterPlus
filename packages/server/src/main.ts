import './env';
import 'reflect-metadata';
import { existsSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { Logger } from '@nestjs/common';
import { NestFactory } from '@nestjs/core';
import express, { json } from 'express';
import type { ErrorRequestHandler, NextFunction, Request, Response } from 'express';
import cookieParser from 'cookie-parser';

import { AppModule } from './app.module';
import { BUILD_VERSION, BUILD_VERSION_CODE } from './version/build-version';
import { PrismaService } from './prisma/prisma.service';
import { ensureSeed } from './seed/bootstrap';
import { createProxyMiddleware } from './proxy/proxy.middleware';
import { createHmacMiddleware } from './auth/hmac.middleware';
import { AppConfigService, normalizeConsolePath } from './config/app-config.service';
import { ListenerManager } from './gateway/listener.manager';
import { AcmeService } from './gateway/acme.service';
import { TlsService } from './gateway/tls.service';
import { installLogCapture } from './common/log-buffer';

/** 控制台构建产物可能出现的几种位置 */
function resolveWebDist(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'packages/web/dist'),
    path.resolve(process.cwd(), 'web/dist'),
    path.resolve(process.cwd(), 'dist-web'),
    path.resolve(__dirname, '..', '..', 'web', 'dist'),
    path.resolve(__dirname, '..', '..', '..', 'packages/web/dist'),
  ];
  return candidates.find((dir) => existsSync(path.join(dir, 'index.html'))) ?? null;
}

/** 把 JSON 解析器的原始字节挂到 req.rawBody 上，供 HMAC 中间件重算签名 */
function captureRawBody(req: Request, _res: Response, buf: Buffer): void {
  (req as Request & { rawBody?: Buffer }).rawBody = buf;
}

async function bootstrap(): Promise<void> {
  // 最早安装：Nest 启动日志、端口绑定失败等信息都要能在「设置 → 日志」里看到
  installLogCapture();
  const logger = new Logger('Bootstrap');
  const limit = process.env.BODY_LIMIT ?? '2mb';
  const port = Number(process.env.PORT ?? process.env.HTTP_PORT ?? 8080);
  const httpsPort = Number(process.env.HTTPS_PORT ?? 8443);
  const tlsEnabled = process.env.TLS_ENABLED !== '0';
  const consolePath = normalizeConsolePath(process.env.CONSOLE_PATH);
  const consolePort = Number(process.env.CONSOLE_PORT ?? 0) || 0;
  const consoleEnabled = process.env.CONSOLE_ENABLED !== '0';

  const app = await NestFactory.create(AppModule, { bodyParser: false });
  // 控制台 API 统一挂到 consolePath 下（默认 /_console），根路径完全让给代理
  if (consolePath !== '/') app.setGlobalPrefix(consolePath.replace(/^\//, ''));

  app.use(cookieParser());
  // CORS：白名单存在 AppConfig，设置页改完立即生效（审计 M-1）。
  // 空列表 = 反射任意 Origin（兼容控制台与部署域不固定的历史行为）。
  // 用 origin 回调而非静态数组：cors 中间件在启动时注册，配置却会热改。
  const appConfig = app.get(AppConfigService);
  app.enableCors({
    origin: (requestOrigin, callback) => {
      void appConfig
        .get()
        .then((c) => {
          const list = c.corsOrigins
            .split(',')
            .map((s) => s.trim())
            .filter(Boolean);
          // 无 Origin（curl / 同源）直接放行；空白名单保持反射历史行为
          if (!requestOrigin || list.length === 0) return callback(null, true);
          return callback(null, list.includes(requestOrigin) ? requestOrigin : false);
        })
        .catch(() => callback(null, false));
    },
    credentials: true,
  });

  const webDist = resolveWebDist();
  if (webDist) {
    app.use(consolePath, express.static(webDist, { index: false, maxAge: '1h' }));
    logger.log(`控制台静态目录: ${webDist} -> ${consolePath}`);
  }

  // bodyParser 关闭，按路径分别挂载
  const jsonParser = json({ limit, verify: captureRawBody });
  app.use(`${consolePath}/auth/login`, jsonParser);
  app.use(`${consolePath}/graphql`, jsonParser);
  app.use(`${consolePath}/replay`, jsonParser);
  app.use(`${consolePath}/ota`, jsonParser);
  // 规则响应文件上传（base64 JSON body，独立解析器，维持 2MB 级别）
  app.use(`${consolePath}/rule-asset`, jsonParser);
  // API 密钥面（/api/v1）：外部系统用 JSON 调用，同样要解析 body
  app.use(`${consolePath}/api/v1`, jsonParser);
  // 集群内部面（/cluster）：slave 注册/心跳/快照拉取用 JSON body（rpnode_ 鉴权）
  app.use(`${consolePath}/cluster`, jsonParser);
  // 文件管理上传（F11.3）：解析层只设宽松天花板（默认 128MB，可用 UPLOAD_BODY_LIMIT 覆盖），
  // 精确上限由 AppConfig.maxUploadBytes 在 ManagedFileController 内校验（超限 413 可读报错）。
  // 天花板必须 ≥ 配置上限 × 1.4（base64 约膨胀 1.37 倍），保证「调大配置后无需重启即生效」。
  const uploadBodyLimit = process.env.UPLOAD_BODY_LIMIT ?? '128mb';
  app.use(`${consolePath}/managed-files`, json({ limit: uploadBodyLimit, verify: captureRawBody }));

  // HMAC 全字段验签：必须在 body parser 之后、任何路由之前
  app.use(createHmacMiddleware(app));

  // body-parser 413（entity.too.large）→ 可读 JSON（F11.3 验收：不能让用户只看到裸 413）。
  // 配置级超限在 ManagedFileController 内报「文件超过大小限制 X MB」；
  // 这里兜底的是超过解析层天花板的极端情况。必须在 app.init() 之前注册，
  // 否则 Nest init 追加的错误处理器会先吞掉错误。
  const payloadTooLargeHandler: ErrorRequestHandler = (err, req, res, next) => {
    const tooLarge =
      (err as { type?: string }).type === 'entity.too.large' ||
      (err as { status?: number }).status === 413 ||
      (err as { statusCode?: number }).statusCode === 413;
    if (!tooLarge) {
      next(err);
      return;
    }
    res.status(413).json({
      ok: false,
      msg: '请求体超过服务端上限，文件太大无法上传（可在 设置 → 安全 调整「上传大小上限」）',
      path: req.path,
    });
  };
  app.use(payloadTooLargeHandler);

  // 健康检查：/health 永远可用（OTA 脚本与负载均衡依赖），不进代理。
  // version 为当前进程「构建时」的版本号——OTA 脚本用它验证旧进程是否真的被重启
  //（磁盘 version.json 会被更新覆盖，无法反映运行中进程的真实构建版本）。
  const healthHandler = (_req: Request, res: Response): void => {
    void res.json({
      ok: true,
      ts: new Date().toISOString(),
      version: BUILD_VERSION,
      versionCode: BUILD_VERSION_CODE,
      consolePath,
      consolePort,
      httpPort: port,
      httpsEnabled: tlsEnabled,
      httpsPort: tlsEnabled ? httpsPort : null,
      uptime: Math.round(process.uptime()),
    });
  };
  app.use(['/health', `${consolePath}/health`], healthHandler);

  // SPA 回退：只作用于控制台前缀，且必须在 app.init() 之前注册——
  // Nest 在 init 时会追加一个兜底 404 handler，晚于它的中间件永远不会被执行。
  // 代理流量不进 consolePath，所以这里放宽为"无扩展名的 GET 一律给 index"，
  // 不再依赖 Accept / sec-fetch-dest（老 WebView 与 curl 同样可用）。
  if (webDist) {
    const indexFile = path.join(webDist, 'index.html');
    let cached = '';
    let cachedMtime = 0;
    const readIndex = (): string => {
      // 按 mtime 失效缓存：原地重新构建（OTA/一键脚本）后不重启也不会吐旧 index
      const mtime = statSync(indexFile).mtimeMs;
      if (!cached || mtime !== cachedMtime) {
        cached = readFileSync(indexFile, 'utf8');
        cachedMtime = mtime;
      }
      return cached;
    };
    // /events 是 SSE 长连接（无扩展名的 GET），必须在 SPA 回退之前被排除，
    // 否则会被当成前端路由返回 index.html
    const API_SUBPATHS = [
      '/graphql',
      '/auth',
      '/raw',
      '/tools',
      '/ota',
      '/replay',
      '/events',
      '/managed-files',
      '/rule-asset',
      // v0.11.6 修复：机器接口 /api/v1 的 GET（/traffic、/stats、/system…）以前不在白名单里，
      // 会被 SPA 回退吞掉、返回 index.html —— 调用方拿到 200 + 一堆 HTML，还以为接口通了。
      '/api/v1',
      // v2.0.0-a14：集群内部 GET（/cluster/snapshot）不能被 SPA 回退吞掉
      '/cluster',
    ];
    app.use(consolePath, (req: Request, res: Response, next: NextFunction) => {
      if (req.method !== 'GET' && req.method !== 'HEAD') return next();
      if (path.extname(req.path)) return next();
      if (API_SUBPATHS.some((p) => req.path === p || req.path.startsWith(p + '/'))) return next();
      // index.html 带 hash 资源引用，绝不能让浏览器缓存：升级后旧缓存引用旧 hash 会全 404 白屏
      res.set('Cache-Control', 'no-cache');
      res.type('html').send(readIndex().replaceAll('__CONSOLE_BASE_TOKEN__', consolePath));
    });
  }

  await app.init();
  const expressApp = app.getHttpAdapter().getInstance() as unknown as express.Express;

  // 首次启动写入站点 / 模块 / 插件 / 规则
  try {
    const prisma = app.get(PrismaService);
    const { seeded, rules } = await ensureSeed(prisma);
    if (seeded) logger.log(`首次启动：已写入 ${rules} 条预置规则`);
  } catch (e) {
    logger.error(`预置数据初始化失败: ${String(e)}`);
  }

  // 自签兜底证书（HTTPS 端口没有站点证书时使用）
  const tls = app.get(TlsService);
  if (tlsEnabled) await tls.ensureSelfSigned();

  const proxyHandler = createProxyMiddleware(app);
  const listeners = app.get(ListenerManager);
  const acme = app.get(AcmeService);
  listeners.setWiring({
    consoleApp: expressApp as unknown as import('node:http').RequestListener,
    proxyHandler: proxyHandler as unknown as import('node:http').RequestListener,
    mainPort: port,
    consolePath,
    consoleEnabled,
    consolePort,
    httpsPort: tlsEnabled ? httpsPort : undefined,
    acmeChallenge: (token: string) => acme.getChallenge(token),
  });

  acme.setReloadHook(() => listeners.reload());
  await listeners.sync();

  logger.log(`控制台: http://0.0.0.0:${port}${consolePath}/ （控制台可关闭：CONSOLE_ENABLED=0）`);
  if (!consoleEnabled) logger.warn('控制台已关闭，所有请求均走代理');
}

void bootstrap();
