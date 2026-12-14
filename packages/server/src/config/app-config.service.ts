import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { PrismaService } from '../prisma/prisma.service';
import { setTrustedProxies } from '../common/client-ip';
import { validateExternalTargetUrl } from '../common/ssrf';
import { hasControlChar } from '../common/text-guard';
import { normalizeEngineTier, type EngineTier } from '../engine/engine-tiers';

/**
 * 数据目录（存规则响应文件、临时产物等）。
 * 优先 DATA_DIR 环境变量；否则按「容器 / 仓库根 / 单包目录」三种形态猜测。
 * 不抛错：目录不存在时返回最可能的默认值，由调用方 mkdirSync 创建。
 */
export function resolveDataDir(): string {
  const fromEnv = typeof process.env.DATA_DIR === 'string' ? process.env.DATA_DIR.trim() : '';
  if (fromEnv) return path.resolve(fromEnv);
  const candidates = [
    // 容器：cwd=/app
    path.resolve(process.cwd(), 'data'),
    // 仓库根启动
    path.resolve(process.cwd(), 'packages/server/data'),
    // src|dist/config -> packages/server/data
    path.resolve(__dirname, '..', '..', 'data'),
    // 单目录部署：dist/src/config -> 项目根
    path.resolve(__dirname, '..', '..', '..', 'data'),
  ];
  for (const dir of candidates) {
    if (existsSync(dir)) return dir;
  }
  return candidates[2];
}

export interface AppConfigView {
  upstreamBase: string;
  loginExpiredStatus: number | null;
  loginExpiredMessage: string | null;
  consolePath: string;
  consoleEnabled: boolean;
  consolePort: number;
  defaultProxy: boolean;
  theme: string;
  /** 错误率可信所需的最小样本数（低于该值时前端显示「样本不足」） */
  minErrorSamples: number;
  /** IP 封禁默认方式：drop=丢弃连接（999）/ status403=返回 403 */
  bannedDefaultMethod: string;
  /** v0.10.0 封禁范围：user=只封用户/设备（默认）/ userAndIp=连带封禁关联 IP */
  banScope: 'user' | 'userAndIp';
  /** OTA 更新源地址（不带 query），空串=未配置 */
  otaBaseUrl: string;
  /** OTA 更新源分享码，空串=不带 sharecode 参数 */
  otaShareCode: string;
  /** 管理 cookie 仅经 HTTPS 传输（需部署在 TLS 之后） */
  cookieSecure: boolean;
  /** CORS 允许 Origin 白名单（逗号分隔，含 scheme）；空串=反射任意 Origin */
  corsOrigins: string;
  /** 可信代理白名单（逗号分隔 IP/CIDR）；空串=信任本机与私网 */
  trustedProxies: string;
  /** 请求/响应体隐私打码开关（F10.10）：开=落库前打码（默认）；关=体明文落库 */
  maskSensitiveBody: boolean;
  /** 请求/响应头隐私打码开关（v0.11.1）：开=authorization/cookie 变 ***；关=头原文落库（默认） */
  maskSensitiveHeaders: boolean;
  /** WAF 持久受信管理 IP 列表（F10.22，逗号分隔 IP/CIDR，热生效） */
  wafTrustedIps: string;
  /** v0.11.4 白名单语义：only=仅允许（名单外一律拦截，默认）/ exempt=只豁免 */
  wafWhitelistMode: 'only' | 'exempt';
  /** v0.11.4 智能反爬参数（JSON 文本）：权重/阈值/状态码分值/自动封禁，空串=默认 */
  crawlerConfig: string;
  /** deviceId 反查总开关（F10.27）：false 时前端入口置灰 */
  deviceLookupEnabled: boolean;
  /** 反查查询端点（http/https 绝对地址）；仅 query 类，严禁登录 */
  deviceLookupUrl: string;
  /** 参数模板：GET 拼 query / POST 作 JSON body 模板，{deviceId} 占位符替换 */
  deviceLookupParamTemplate: string;
  /** 反查协议（F12.3）：'ygk'=ygk-out 协议真对接（默认）；'generic'=既有模板逻辑 */
  deviceLookupProtocol: string;
  /** 响应字段映射 JSON 文本；空串=约定默认路径 */
  deviceLookupUserFields: string;
  /** 文件管理上传单文件上限（F11.3，字节；默认 2MB，设置-安全 可调 1MB–80MB） */
  maxUploadBytes: number;
  /** 移动端长按拖拽门限（v0.10.4，毫秒；默认 120，设置-外观 可调 40–600） */
  dragPressMs: number;
  /** RP++ 默认上游文件夹：未命中任何站点时作为上游；空串=回退内置默认地址 */
  defaultUpstreamFolder: string;
  /** RP++ 未匹配站点规则（JSON 文本）；空串=默认转发 */
  unmatchedSiteRule: string;
  /** 控件尺寸档位（v1.0.1）：compact / cozy / large，仅前端 CSS 变量使用 */
  uiDensity: UiDensity;
  /**
   * v2.0.0：是否使用预览版 Rust engine 作为数据面（默认 false=仍走 NestJS 内核）。
   * 这是运行时热开关：改写后无需重启，切流/降级由 proxy 中间件与 EngineService 联动完成。
   */
  usePreviewEngine: boolean;
  /**
   * v2.0.0-a3：数据面引擎档位（rust-lite / rust-balanced / rust-full / nest）。
   * 与 usePreviewEngine 并存：tier=nest 等价旧开关关闭；非 nest 等价开启。
   */
  engineTier: EngineTier;
}

/** 上传大小上限的硬天花板：同时决定 managed-files 解析层天花板是否够用（base64 约膨胀 1.37 倍） */
export const MAX_UPLOAD_LIMIT_BYTES = 80 * 1024 * 1024;
/** 上传大小下限：防止误设 0 导致所有上传被拒 */
export const MIN_UPLOAD_LIMIT_BYTES = 1024 * 1024;
/** 默认上传上限：与 v0.9.0 硬编码值（MAX_ASSET_BYTES=2MB）一致 */
export const DEFAULT_UPLOAD_LIMIT_BYTES = 2 * 1024 * 1024;

/** 长按拖拽门限的默认值：与 v0.10.3 的硬编码 120ms 一致，升级后手感不变 */
export const DEFAULT_DRAG_PRESS_MS = 120;
/** 下限 40ms：再低就与「点按」无法区分，点卡片会误入拖拽态 */
export const MIN_DRAG_PRESS_MS = 40;
/** 上限 600ms：再高就是「按下去没反应」（v0.10.3 之前的 300ms 抱怨正源于此） */
export const MAX_DRAG_PRESS_MS = 600;

/**
 * 规范化上传大小上限（F11.3）：非正数 / 非法值回退默认 2MB，夹紧到 [1MB, 80MB]。
 * 接受字节或「以 MB 计的整数」（历史输入习惯：2 → 2MB）。
 */
export function normalizeMaxUploadBytes(raw: number | string | null | undefined): number {
  let value = Math.round(Number(raw));
  if (!Number.isFinite(value) || value <= 0) value = DEFAULT_UPLOAD_LIMIT_BYTES;
  // ≤1000 视为 MB 口径（设置页按 MB 输入），否则按字节
  if (value <= 1000) value = value * 1024 * 1024;
  return Math.min(MAX_UPLOAD_LIMIT_BYTES, Math.max(MIN_UPLOAD_LIMIT_BYTES, value));
}

/**
 * 规范化长按拖拽门限（v0.10.4）。
 *
 * 下限 40ms：低于这个值几乎无法与「点按」区分，手指一落下就武装，
 * 用户想点开卡片反而进了拖拽态。
 * 上限 600ms：再长就是「按下去没反应」，v0.10.3 之前的 300ms 抱怨正源于此。
 * 非法值 / 空值回退默认 120ms（= v0.10.3 的硬编码值，升级后手感不变）。
 */
export function normalizeDragPressMs(raw: number | string | null | undefined): number {
  const value = Math.round(Number(raw));
  if (!Number.isFinite(value) || value <= 0) return DEFAULT_DRAG_PRESS_MS;
  return Math.min(MAX_DRAG_PRESS_MS, Math.max(MIN_DRAG_PRESS_MS, value));
}

/** 控件尺寸档位：只影响前端 CSS 变量，后端原样透传 */
export const UI_DENSITIES = ['compact', 'cozy', 'large'] as const;
export type UiDensity = (typeof UI_DENSITIES)[number];
export const DEFAULT_UI_DENSITY: UiDensity = 'cozy';

/**
 * 规范化控件尺寸档位（v1.0.1）。
 *
 * 非法值一律回退 cozy（= 38px 常规档），保证任何脏数据都不会让界面变成
 * 无法阅读的极端尺寸。档位只作用于前端 `html[data-density]`。
 */
export function normalizeUiDensity(raw: string | null | undefined): UiDensity {
  const value = String(raw ?? '').trim().toLowerCase();
  return (UI_DENSITIES as readonly string[]).includes(value) ? (value as UiDensity) : DEFAULT_UI_DENSITY;
}

/** 规范化控制台路径：必须以 / 开头、不以 / 结尾，且不能是根 */
export function normalizeConsolePath(raw: string | undefined | null): string {
  let p = String(raw ?? '').trim();
  if (!p) return '/_console';
  if (!p.startsWith('/')) p = '/' + p;
  p = p.replace(/\/+$/, '');
  if (p === '' || p === '/') return '/_console';
  return p;
}

/**
 * 规范化 OTA 更新源地址。
 *
 * 这个值会被拼进一段 bash 脚本（ota.controller.ts 的 OTA_SCRIPT），
 * 所以不能只做「像不像 URL」的判断：必须保证拼进去以后无法跳出字符串上下文。
 * 只允许 http/https、只保留 scheme + host + path（丢掉 query/hash，query 由 sharecode 单独给），
 * 且对结果再做一次字符白名单校验，任何引号、空格、反引号、$ 一律拒绝。
 *
 * @returns 规范化后的地址；空输入返回空串（表示关闭在线更新）
 * @throws Error 非法地址（调用方转成 400 返回给前端）
 */
export function normalizeOtaBaseUrl(raw: string | undefined | null): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('OTA 地址不是合法 URL（需形如 https://example.com）');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('OTA 地址只支持 http / https');
  }
  if (!url.hostname) throw new Error('OTA 地址缺少主机名');

  // 丢掉 query / hash：分享码单独存，避免两处都能改造成不一致
  const cleaned = `${url.protocol}//${url.host}${url.pathname}`.replace(/\/+$/, '');

  // 白名单：URL 合法 ≠ 能安全拼进 bash。
  // 只放行「主机 + 路径」真正需要的字符；; & $ ` ' " \ | < > 空格 % 一律拒绝
  // （%;& 在 shell 里是分隔符/命令替换，new URL 又不会替你挡掉）。
  if (!/^[A-Za-z0-9._~:/-]+$/.test(cleaned)) {
    throw new Error('OTA 地址含不允许的字符（只允许字母、数字、点、连字符、下划线、波浪线、冒号和斜杠）');
  }
  if (cleaned.length > 300) throw new Error('OTA 地址过长（上限 300 字符）');
  return cleaned;
}

/**
 * v0.11.8.1：OTA 信任模型从「签名验证」改为「锁定权威源」。
 *
 * 删除验签后，安全性靠「只从权威源拉取 + 文件 sha256 一致性校验」保证：
 * 更新源地址必须指向 GitHub / gh-proxy 等官方权威域名，杜绝把任意第三方地址
 * 配成更新源后下发任意脚本。与 normalizeOtaBaseUrl 的字符白名单叠加使用。
 */
const OTA_TRUSTED_HOSTS: readonly string[] = [
  'github.com',
  'www.github.com',
  'api.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'githubusercontent.com',
  'gh-proxy.com',
  'www.gh-proxy.com',
  'ghfast.top',
  'gh-proxy.net',
  'github.moeyy.xyz',
];

/**
 * 官方仓库 slug（可逗号分隔多个，fork 用 OTA_TRUSTED_REPOS 覆盖）。
 *
 * 只校验域名是不够的：`github.com` 下有无数仓库，任何人都能建一个
 * `github.com/<任意账号>/<任意仓库>/releases/download/v1` 放自己的 manifest。
 * 所以域名过了之后还要认路径里的仓库 slug——与 `scripts/deploy.sh` 的 `REPO_SLUG` 同口径。
 */
function trustedRepos(): string[] {
  return (process.env.OTA_TRUSTED_REPOS || 'fzsz-mrjiang32/RouterPlus')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/**
 * 权威源判定：域名在权威列表内（含一级子域）**且**路径指向官方仓库。
 *
 * @param repos 允许的仓库 slug，默认取 `OTA_TRUSTED_REPOS` 或官方 slug（测试可直接注入）
 */
export function isTrustedOtaSource(url: string, repos: readonly string[] = trustedRepos()): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    const hostOk =
      OTA_TRUSTED_HOSTS.includes(host) ||
      // 允许权威域名的一级子域（如 cdn.gh-proxy.com、raw.githubusercontent.com）
      OTA_TRUSTED_HOSTS.some((base) => host.endsWith(`.${base}`));
    if (!hostOk) return false;
    // 路径必须带官方仓库 slug；gh-proxy 镜像的路径形如 /https://github.com/<slug>/releases/…
    let path = u.pathname.toLowerCase();
    try {
      path = decodeURIComponent(path);
    } catch {
      /* 非法百分号编码：按原样比对 */
    }
    // RP++：slug 大小写不敏感——path 已 toLowerCase，这里也要把入参 slug 归一，
    // 否则 'fzsz-mrjiang32/RouterPlus' 匹配不到路径里的 '.../routerplus'。
    return repos.some((slug) => {
      const normalized = String(slug).trim().toLowerCase();
      if (!normalized) return false;
      return new RegExp(`(^|/)${normalized.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(/|$)`).test(path);
    });
  } catch {
    return false;
  }
}

/**
 * 只判断 host 是否属于权威域名列表（含一级子域），不校验路径里的仓库 slug。
 *
 * 用途：OTA 拉 manifest / update.sh 时，GitHub release 下载接口会 302 到
 * `release-assets.githubusercontent.com/<uuid>?...`，重定向目标的路径里没有仓库 slug，
 * 不能直接用 `isTrustedOtaSource`（它会因为路径不含 slug 而拒绝）。
 * 这里只做「重定向落点仍在权威域名」这一层校验，防止被开放重定向带到任意第三方主机；
 * 源地址本身的仓库归属仍由 `isTrustedOtaSource` 在入口处把关，内容完整性靠 sha256。
 */
export function isTrustedOtaAssetHost(url: string): boolean {
  try {
    const u = new URL(url);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase().replace(/^www\./, '');
    return (
      OTA_TRUSTED_HOSTS.includes(host) ||
      OTA_TRUSTED_HOSTS.some((base) => host.endsWith(`.${base}`))
    );
  } catch {
    return false;
  }
}

/** 规范化分享码：只允许 URL-safe 字符，防止拼 query 时注入 */
export function normalizeOtaShareCode(raw: string | undefined | null): string {
  const input = String(raw ?? '').trim().replace(/^sharecode=/i, '');
  if (!input) return '';
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(input)) {
    throw new Error('分享码只允许字母、数字、下划线和连字符（1-128 位）');
  }
  return input;
}

/**
 * 规范化 CORS Origin 白名单。
 * 每个 origin 必须是绝对 URL（scheme://host[:port]），不允许通配符与路径；
 * 多个用逗号分隔。空串=反射任意 Origin（历史行为）。
 */
export function normalizeCorsOrigins(raw: string | undefined | null): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  const out: string[] = [];
  for (const part of input.split(',')) {
    const item = part.trim();
    if (!item) continue;
    let u: URL;
    try {
      u = new URL(item);
    } catch {
      throw new Error(`CORS 来源不是合法地址：${item}`);
    }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error(`CORS 来源只支持 http/https：${item}`);
    }
    if (u.pathname !== '/' || u.search || u.hash) {
      throw new Error(`CORS 来源只填协议+域名，不要带路径或参数：${item}`);
    }
    const origin = u.origin;
    if (!origin || origin === 'null') throw new Error(`CORS 来源缺少主机名：${item}`);
    if (!out.includes(origin)) out.push(origin);
  }
  if (out.length > 50) throw new Error('CORS 来源最多 50 个');
  return out.join(',');
}

/**
 * 规范化可信代理白名单：逗号分隔的 IP / CIDR。
 * 字符白名单很窄（数字、点、冒号、斜杠、字母 a-f、空格、逗号），
 * 既挡住注入，也让设置页填错时得到即时反馈。空串=历史行为。
 */
export function normalizeTrustedProxies(raw: string | undefined | null): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  if (input.length > 2000) throw new Error('可信代理列表过长（上限 2000 字符）');
  if (!/^[0-9a-fA-F:.,/\s]+$/.test(input)) {
    throw new Error('可信代理只支持 IP / CIDR（如 127.0.0.1,10.0.0.0/8）');
  }
  const items = input
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (items.length > 100) throw new Error('可信代理最多 100 项');
  return items.join(',');
}

/**
 * 规范化 WAF 持久受信管理 IP 列表（F10.22）：逗号分隔 IP / CIDR。
 * 口径与 trustedProxies 一致（同一套字符白名单与上限），空串=无持久受信项。
 */
export function normalizeWafTrustedIps(raw: string | undefined | null): string {
  return normalizeTrustedProxies(raw);
}

/**
 * 规范化 WAF 白名单语义（v0.11.4）。
 *
 * - only（默认）：白名单即「仅允许」，名单外一律拦截——符合「只允许中国访问」的直觉；
 * - exempt：白名单只做豁免（命中者跳过后续拦截），未命中继续走黑名单 / 封禁 / 规则链，
 *   即 v0.11.3 及以前的旧行为。
 *
 * 非法值一律回退 only：安全侧默认从严。
 */
export function normalizeWafWhitelistMode(raw: string | null | undefined): 'only' | 'exempt' {
  return String(raw ?? '').trim().toLowerCase() === 'exempt' ? 'exempt' : 'only';
}

/**
 * 规范化 deviceId 反查端点（F10.27）：http/https 绝对地址 + 私网/本机段拦截（SSRF）。
 * 空串=未配置。复用透传 URL 的 validateExternalTargetUrl（协议白名单 + 私网拦截同款）。
 */
export function normalizeDeviceLookupUrl(raw: string | undefined | null): string {
  return validateExternalTargetUrl(raw);
}

/**
 * 规范化反查参数模板：非空且 ≤500 字符、无控制字符即可；
 * {deviceId} 占位符缺失时按 GET query 直拼兜底（service 端再补默认值）。
 */
export function normalizeDeviceLookupParamTemplate(raw: string | undefined | null): string {
  const input = String(raw ?? '').trim();
  if (!input) return 'deviceId={deviceId}';
  if (input.length > 500) throw new Error('反查参数模板过长（上限 500 字符）');
  if (hasControlChar(input)) throw new Error('反查参数模板含非法控制字符');
  return input;
}

/**
 * 规范化反查协议（F12.3）：只认 'generic' | 'ygk'，其余（含空串）一律回退 'ygk'（默认）。
 */
export function normalizeDeviceLookupProtocol(raw: string | undefined | null): string {
  return String(raw ?? '').trim().toLowerCase() === 'generic' ? 'generic' : 'ygk';
}

/** 封禁范围归一：只有 userAndIp 才连带封 IP，其余一律回退 user（只封用户/设备） */
export function normalizeBanScope(raw: string | undefined | null): 'user' | 'userAndIp' {
  return String(raw ?? '').trim() === 'userAndIp' ? 'userAndIp' : 'user';
}

/**
 * 规范化反查响应字段映射（F10.27）：必须是 JSON 对象文本或空串。
 * 约定键：usersPath / userName / accountKey；多余键忽略。
 */
export function normalizeDeviceLookupUserFields(raw: string | undefined | null): string {
  const input = String(raw ?? '').trim();
  if (!input) return '';
  if (input.length > 500) throw new Error('反查字段映射过长（上限 500 字符）');
  let parsed: unknown;
  try {
    parsed = JSON.parse(input);
  } catch {
    throw new Error('反查字段映射不是合法 JSON（如 {"usersPath":"data.list","userName":"name","accountKey":"account"}）');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('反查字段映射必须是 JSON 对象');
  }
  return JSON.stringify(parsed);
}

/**
 * 运行时配置。
 * - upstreamBase / 登录失效码 / defaultProxy / theme 存库，页面热改
 * - consolePath / consolePort 属于进程级参数，以 .env 为准（改后自动重启生效）
 */
@Injectable()
export class AppConfigService implements OnModuleInit {
  private readonly logger = new Logger(AppConfigService.name);
  private cache: AppConfigView | null = null;
  private cachedAt = 0;
  private static readonly TTL = 2_000;

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    await this.ensureInitialized();
    // 启动时即把可信代理白名单同步给 client-ip，避免第一个请求读到 env 旧值
    setTrustedProxies((await this.get()).trustedProxies);
  }

  /** 数据目录（DATA_DIR 优先，缺省 packages/server/data） */
  dataDir(): string {
    return resolveDataDir();
  }

  private envConfig(): AppConfigView {
    const statusRaw = process.env.LOGIN_EXPIRED_STATUS;
    const status = statusRaw && statusRaw.trim() !== '' ? Number(statusRaw) : null;
    return {
      upstreamBase: process.env.UPSTREAM_BASE ?? 'https://s.boeyu.com',
      loginExpiredStatus: Number.isFinite(status as number) ? (status as number) : null,
      loginExpiredMessage: process.env.LOGIN_EXPIRED_MESSAGE ?? '登录失效，请重新登录',
      consolePath: normalizeConsolePath(process.env.CONSOLE_PATH),
      consoleEnabled: process.env.CONSOLE_ENABLED !== '0',
      consolePort: Number(process.env.CONSOLE_PORT ?? 0) || 0,
      defaultProxy: process.env.DEFAULT_PROXY !== '0',
      theme: process.env.THEME === 'dark' ? 'dark' : 'light',
      minErrorSamples: Number(process.env.MIN_ERROR_SAMPLES ?? 20) || 20,
      bannedDefaultMethod: process.env.BANNED_DEFAULT_METHOD === 'status403' ? 'status403' : 'drop',
      banScope: process.env.BAN_SCOPE === 'userAndIp' ? 'userAndIp' : 'user',
      // 环境变量仅作为「首次建库」的初值，之后以库为准（可在设置页改）
      otaBaseUrl: normalizeOtaBaseUrl(process.env.OTA_BASE_URL ?? ''),
      otaShareCode: normalizeOtaShareCode(process.env.OTA_SHARE_CODE ?? ''),
      cookieSecure: process.env.COOKIE_SECURE === '1',
      corsOrigins: normalizeCorsOrigins(process.env.CORS_ORIGINS ?? ''),
      trustedProxies: normalizeTrustedProxies(process.env.TRUSTED_PROXIES ?? ''),
      // G10：脱敏为可选开关，默认关闭（体明文落库）；MASK_SENSITIVE_BODY=1 可让首次建库即为开启
      maskSensitiveBody: process.env.MASK_SENSITIVE_BODY === '1',
      // v0.11.1：头脱敏默认关闭（authorization 原文落库，才能按令牌追踪用户）
      maskSensitiveHeaders: process.env.MASK_SENSITIVE_HEADERS === '1',
      // 反查接口（F10.27）默认关闭、默认模板；启用只能在设置页配置（避免 env 误开）
      wafTrustedIps: normalizeWafTrustedIps(process.env.WAF_TRUSTED_IPS ?? ''),
      wafWhitelistMode: normalizeWafWhitelistMode(process.env.WAF_WHITELIST_MODE),
      crawlerConfig: process.env.CRAWLER_CONFIG ?? '',
      deviceLookupEnabled: false,
      deviceLookupUrl: '',
      deviceLookupParamTemplate: 'deviceId={deviceId}',
      deviceLookupProtocol: normalizeDeviceLookupProtocol(process.env.DEVICE_LOOKUP_PROTOCOL ?? ''),
      deviceLookupUserFields: '',
      // 上传大小上限（F11.3）：env 仅作首次建库初值，之后以库为准（设置页可改）
      maxUploadBytes: normalizeMaxUploadBytes(process.env.MAX_UPLOAD_BYTES ?? ''),
      // 长按拖拽门限（v0.10.4）：同上，env 仅作首次建库初值
      dragPressMs: normalizeDragPressMs(process.env.DRAG_PRESS_MS ?? ''),
      // RP++：默认上游文件夹 / 未匹配站点规则，env 仅作首次建库初值
      defaultUpstreamFolder: process.env.DEFAULT_UPSTREAM_FOLDER ?? '',
      unmatchedSiteRule: process.env.UNMATCHED_SITE_RULE ?? '',
      // 控件尺寸档位：env 仅作首次建库初值，之后以库为准（设置-外观可改）
      uiDensity: normalizeUiDensity(process.env.UI_DENSITY ?? ''),
      // v2.0.0：预览版引擎开关，env 仅作首次建库初值（生产默认 false）
      usePreviewEngine: process.env.USE_PREVIEW_ENGINE === '1',
      engineTier: normalizeEngineTier(process.env.ENGINE_TIER ?? (process.env.USE_PREVIEW_ENGINE === '1' ? 'rust-lite' : 'nest')),
    };
  }

  async ensureInitialized(): Promise<void> {
    const existing = await this.prisma.appConfig.findUnique({ where: { id: 'singleton' } });
    if (!existing) {
      const env = this.envConfig();
      await this.prisma.appConfig.create({
        data: {
          id: 'singleton',
          upstreamBase: env.upstreamBase,
          loginExpiredStatus: env.loginExpiredStatus,
          loginExpiredMessage: env.loginExpiredMessage,
          consolePath: env.consolePath,
          consoleEnabled: env.consoleEnabled,
          consolePort: env.consolePort,
          defaultProxy: env.defaultProxy,
          theme: env.theme,
          minErrorSamples: env.minErrorSamples,
          bannedDefaultMethod: env.bannedDefaultMethod,
          banScope: env.banScope,
          otaBaseUrl: env.otaBaseUrl,
          otaShareCode: env.otaShareCode,
          cookieSecure: env.cookieSecure,
          corsOrigins: env.corsOrigins,
          trustedProxies: env.trustedProxies,
          maskSensitiveBody: env.maskSensitiveBody,
          wafTrustedIps: env.wafTrustedIps,
          wafWhitelistMode: env.wafWhitelistMode,
          crawlerConfig: env.crawlerConfig,
          deviceLookupEnabled: env.deviceLookupEnabled,
          deviceLookupUrl: env.deviceLookupUrl,
          deviceLookupParamTemplate: env.deviceLookupParamTemplate,
          deviceLookupProtocol: env.deviceLookupProtocol,
          deviceLookupUserFields: env.deviceLookupUserFields,
          maxUploadBytes: env.maxUploadBytes,
          defaultUpstreamFolder: env.defaultUpstreamFolder,
          unmatchedSiteRule: env.unmatchedSiteRule,
          uiDensity: env.uiDensity,
          usePreviewEngine: env.usePreviewEngine,
          engineTier: env.engineTier,
        },
      });
      this.logger.log(`初始化 AppConfig: upstream=${env.upstreamBase} console=${env.consolePath}`);
    }
  }

  async get(): Promise<AppConfigView> {
    const now = Date.now();
    if (this.cache && now - this.cachedAt < AppConfigService.TTL) return this.cache;
    const env = this.envConfig();
    const row = await this.prisma.appConfig.findUnique({ where: { id: 'singleton' } });
    this.cache = row
      ? {
          upstreamBase: row.upstreamBase,
          loginExpiredStatus: row.loginExpiredStatus,
          loginExpiredMessage: row.loginExpiredMessage,
          // 进程级参数永远以 env 为准，避免 UI 改了没重启造成状态不一致
          consolePath: env.consolePath,
          consoleEnabled: env.consoleEnabled,
          consolePort: env.consolePort,
          defaultProxy: row.defaultProxy,
          theme: row.theme,
          minErrorSamples: row.minErrorSamples ?? env.minErrorSamples,
          bannedDefaultMethod: row.bannedDefaultMethod ?? env.bannedDefaultMethod,
          banScope: normalizeBanScope(row.banScope ?? env.banScope),
          otaBaseUrl: row.otaBaseUrl ?? env.otaBaseUrl,
          otaShareCode: row.otaShareCode ?? env.otaShareCode,
          cookieSecure: row.cookieSecure ?? env.cookieSecure,
          corsOrigins: row.corsOrigins ?? env.corsOrigins,
          trustedProxies: row.trustedProxies ?? env.trustedProxies,
          maskSensitiveBody: row.maskSensitiveBody ?? env.maskSensitiveBody,
          maskSensitiveHeaders: row.maskSensitiveHeaders ?? env.maskSensitiveHeaders,
          wafTrustedIps: row.wafTrustedIps ?? env.wafTrustedIps,
          wafWhitelistMode: normalizeWafWhitelistMode(row.wafWhitelistMode ?? env.wafWhitelistMode),
          crawlerConfig: row.crawlerConfig ?? env.crawlerConfig,
          deviceLookupEnabled: row.deviceLookupEnabled ?? env.deviceLookupEnabled,
          deviceLookupUrl: row.deviceLookupUrl ?? env.deviceLookupUrl,
          deviceLookupParamTemplate: row.deviceLookupParamTemplate ?? env.deviceLookupParamTemplate,
          deviceLookupProtocol: normalizeDeviceLookupProtocol(row.deviceLookupProtocol ?? env.deviceLookupProtocol),
          deviceLookupUserFields: row.deviceLookupUserFields ?? env.deviceLookupUserFields,
          maxUploadBytes: row.maxUploadBytes ?? env.maxUploadBytes,
          dragPressMs: normalizeDragPressMs(row.dragPressMs ?? env.dragPressMs),
          defaultUpstreamFolder: row.defaultUpstreamFolder ?? env.defaultUpstreamFolder,
          unmatchedSiteRule: row.unmatchedSiteRule ?? env.unmatchedSiteRule,
          uiDensity: normalizeUiDensity(row.uiDensity ?? env.uiDensity),
          usePreviewEngine: row.usePreviewEngine ?? env.usePreviewEngine,
          engineTier: normalizeEngineTier(row.engineTier ?? env.engineTier),
        }
      : env;
    this.cachedAt = now;
    // 热同步：设置页改完可信代理后，pickClientIp 下次调用即生效
    setTrustedProxies(this.cache.trustedProxies);
    return this.cache;
  }

  async getUpstreamBase(): Promise<string> {
    return (await this.get()).upstreamBase;
  }

  async update(patch: Partial<AppConfigView>): Promise<AppConfigView> {
    await this.ensureInitialized();
    const current = await this.get();
    const next: AppConfigView = {
      upstreamBase: patch.upstreamBase ?? current.upstreamBase,
      loginExpiredStatus:
        patch.loginExpiredStatus === undefined ? current.loginExpiredStatus : patch.loginExpiredStatus,
      loginExpiredMessage: patch.loginExpiredMessage ?? current.loginExpiredMessage,
      consolePath: patch.consolePath ? normalizeConsolePath(patch.consolePath) : current.consolePath,
      consoleEnabled: patch.consoleEnabled ?? current.consoleEnabled,
      consolePort: patch.consolePort ?? current.consolePort,
      defaultProxy: patch.defaultProxy ?? current.defaultProxy,
      theme: patch.theme ?? current.theme,
      minErrorSamples:
        patch.minErrorSamples === undefined
          ? current.minErrorSamples
          : Math.min(100000, Math.max(1, Math.round(patch.minErrorSamples))),
      bannedDefaultMethod: patch.bannedDefaultMethod === 'status403' ? 'status403' : patch.bannedDefaultMethod === 'drop' ? 'drop' : current.bannedDefaultMethod,
      banScope: patch.banScope === undefined ? current.banScope : normalizeBanScope(patch.banScope),
      // 空串是合法值（= 关闭在线更新），所以用 undefined 判定而不是 || 
      otaBaseUrl: patch.otaBaseUrl === undefined ? current.otaBaseUrl : normalizeOtaBaseUrl(patch.otaBaseUrl),
      otaShareCode:
        patch.otaShareCode === undefined ? current.otaShareCode : normalizeOtaShareCode(patch.otaShareCode),
      cookieSecure: patch.cookieSecure ?? current.cookieSecure,
      corsOrigins: patch.corsOrigins === undefined ? current.corsOrigins : normalizeCorsOrigins(patch.corsOrigins),
      trustedProxies:
        patch.trustedProxies === undefined ? current.trustedProxies : normalizeTrustedProxies(patch.trustedProxies),
      maskSensitiveBody: patch.maskSensitiveBody === undefined ? current.maskSensitiveBody : !!patch.maskSensitiveBody,
      maskSensitiveHeaders:
        patch.maskSensitiveHeaders === undefined ? current.maskSensitiveHeaders : !!patch.maskSensitiveHeaders,
      wafTrustedIps: patch.wafTrustedIps === undefined ? current.wafTrustedIps : normalizeWafTrustedIps(patch.wafTrustedIps),
      wafWhitelistMode:
        patch.wafWhitelistMode === undefined
          ? current.wafWhitelistMode
          : normalizeWafWhitelistMode(patch.wafWhitelistMode),
      crawlerConfig: patch.crawlerConfig === undefined ? current.crawlerConfig : String(patch.crawlerConfig ?? ''),
      deviceLookupEnabled: patch.deviceLookupEnabled === undefined ? current.deviceLookupEnabled : !!patch.deviceLookupEnabled,
      deviceLookupUrl:
        patch.deviceLookupUrl === undefined ? current.deviceLookupUrl : normalizeDeviceLookupUrl(patch.deviceLookupUrl),
      deviceLookupParamTemplate:
        patch.deviceLookupParamTemplate === undefined
          ? current.deviceLookupParamTemplate
          : normalizeDeviceLookupParamTemplate(patch.deviceLookupParamTemplate),
      deviceLookupProtocol:
        patch.deviceLookupProtocol === undefined
          ? current.deviceLookupProtocol
          : normalizeDeviceLookupProtocol(patch.deviceLookupProtocol),
      deviceLookupUserFields:
        patch.deviceLookupUserFields === undefined
          ? current.deviceLookupUserFields
          : normalizeDeviceLookupUserFields(patch.deviceLookupUserFields),
      maxUploadBytes:
        patch.maxUploadBytes === undefined ? current.maxUploadBytes : normalizeMaxUploadBytes(patch.maxUploadBytes),
      dragPressMs:
        patch.dragPressMs === undefined ? current.dragPressMs : normalizeDragPressMs(patch.dragPressMs),
      defaultUpstreamFolder:
        patch.defaultUpstreamFolder === undefined
          ? current.defaultUpstreamFolder
          : String(patch.defaultUpstreamFolder ?? '').trim(),
      unmatchedSiteRule:
        patch.unmatchedSiteRule === undefined ? current.unmatchedSiteRule : String(patch.unmatchedSiteRule ?? ''),
      uiDensity: patch.uiDensity === undefined ? current.uiDensity : normalizeUiDensity(patch.uiDensity),
      usePreviewEngine:
        patch.usePreviewEngine === undefined ? current.usePreviewEngine : !!patch.usePreviewEngine,
      engineTier:
        patch.engineTier === undefined ? current.engineTier : normalizeEngineTier(patch.engineTier),
    };
    await this.prisma.appConfig.update({
      where: { id: 'singleton' },
      data: {
        upstreamBase: next.upstreamBase,
        loginExpiredStatus: next.loginExpiredStatus,
        loginExpiredMessage: next.loginExpiredMessage,
        consolePath: next.consolePath,
        consoleEnabled: next.consoleEnabled,
        consolePort: next.consolePort,
        defaultProxy: next.defaultProxy,
        theme: next.theme,
        minErrorSamples: next.minErrorSamples,
        bannedDefaultMethod: next.bannedDefaultMethod,
        banScope: next.banScope,
        otaBaseUrl: next.otaBaseUrl,
        otaShareCode: next.otaShareCode,
        cookieSecure: next.cookieSecure,
        corsOrigins: next.corsOrigins,
        trustedProxies: next.trustedProxies,
        maskSensitiveBody: next.maskSensitiveBody,
        maskSensitiveHeaders: next.maskSensitiveHeaders,
        wafTrustedIps: next.wafTrustedIps,
        wafWhitelistMode: next.wafWhitelistMode,
        crawlerConfig: next.crawlerConfig,
        deviceLookupEnabled: next.deviceLookupEnabled,
        deviceLookupUrl: next.deviceLookupUrl,
        deviceLookupParamTemplate: next.deviceLookupParamTemplate,
        deviceLookupProtocol: next.deviceLookupProtocol,
        deviceLookupUserFields: next.deviceLookupUserFields,
        maxUploadBytes: next.maxUploadBytes,
        dragPressMs: next.dragPressMs,
        defaultUpstreamFolder: next.defaultUpstreamFolder,
        unmatchedSiteRule: next.unmatchedSiteRule,
        uiDensity: next.uiDensity,
        usePreviewEngine: next.usePreviewEngine,
        engineTier: next.engineTier,
      },
    });
    this.cache = next;
    this.cachedAt = Date.now();
    setTrustedProxies(next.trustedProxies);
    return next;
  }

  /** OTA 更新源（未配置时返回 null，调用方据此提示「未配置更新源」） */
  async getOtaSource(): Promise<{ baseUrl: string; shareCode: string } | null> {
    const c = await this.get();
    if (!c.otaBaseUrl) return null;
    return { baseUrl: c.otaBaseUrl, shareCode: c.otaShareCode };
  }
}
