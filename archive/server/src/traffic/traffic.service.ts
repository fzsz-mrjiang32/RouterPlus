import { BadRequestException, Injectable, Logger, NotFoundException, Optional, type OnModuleInit } from '@nestjs/common';
import type { Prisma, TrafficLog } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { AppConfigService } from '../config/app-config.service';
import { isSensitiveKey, redactBody, redactHeaders } from '../common/redact';
import { decodeStoredBody, encodeStoredBody, looksBinary } from '../common/body';
import { fromJsonText, toJsonText } from '../common/json-field';
import { lookupGeo } from '../common/ip-geo';
import { ProtocolService } from '../protocol/protocol.service';
import { serializeTrace, type RuleTraceEntry } from '../rules/rule-trace';
import { DeviceIdentityService } from './device-identity.service';
import { persistableDeviceKey, sanitizeIdentityValue } from '../common/identity-sanitize';
import { evaluateCrawler, normalizeCrawlerOptions, type CrawlerContext } from './crawler.service';
import { CrawlerAutoBanService } from './crawler-autoban.service';
import { PluginKernelService } from '../plugins/kernel/plugin-kernel.service';
import { formatRoute, hostHeaderOf, inferScheme, type RouteScheme } from '../common/route';

/**
 * 爬虫标记缓存（v0.10.3）。
 *
 * 落库路径每写一条流量都要用标记表参与评分，但标记表是低频写入的配置表
 * （通常 0~几十行）。这里做 60s TTL + 显式失效，避免每条流量一次全表查询。
 * 缓存的是「标记行」，不是评分结果——评分仍按每行请求特征实时算。
 */
@Injectable()
export class CrawlerMarkCache {
  private rows: { path: string; matchType: string }[] = [];
  private at = 0;
  private loading: Promise<void> | null = null;

  constructor(private readonly prisma: PrismaService) {}

  /** 标记变更后调用（crawler resolver 增删标记时） */
  invalidate(): void {
    this.at = 0;
  }

  async list(): Promise<{ path: string; matchType: string }[]> {
    if (this.at > 0 && Date.now() - this.at < 60_000) return this.rows;
    if (!this.loading) {
      this.loading = (async () => {
        try {
          const rows = await this.prisma.crawlerPathMark.findMany({
            select: { path: true, matchType: true },
          });
          this.rows = rows.map((r) => ({ path: r.path, matchType: r.matchType }));
          this.at = Date.now();
        } catch {
          // 读失败保留上一次结果（首次为空），评分降级为「无手动标记」，不阻塞落库
          this.at = Date.now();
        } finally {
          this.loading = null;
        }
      })();
    }
    await this.loading;
    return this.rows;
  }
}

export interface RecordInput {
  method: string;
  path: string;
  /** 入站协议；缺省由 record 从 reqHeaders/listenPort 推断（v2.0.0-a2） */
  scheme?: RouteScheme | string | null;
  /** 入站 Host 头原值（可含端口）；缺省由 reqHeaders 推断（v2.0.0-a2） */
  host?: string | null;
  query: string | null;
  reqHeaders: Record<string, unknown>;
  reqBody: Buffer | null;
  reqContentType: string | null;
  status: number;
  respHeaders: Record<string, string>;
  respBody: Buffer;
  respContentType: string | null;
  /** v2.0.0-a3：源站侧真实请求/响应（代理→源站、源站→代理）。缺省时前端不展示源站块，不与客户端侧复用。 */
  origReqHeaders?: Record<string, string> | null;
  origReqBody?: Buffer | null;
  origRespHeaders?: Record<string, string> | null;
  origRespBody?: Buffer | null;
  durationMs: number;
  matchedRuleId: string | null;
  /** 地址匹配到的全部规则 + 执行状态（落库前会序列化成 JSON） */
  matchedRules?: RuleTraceEntry[] | null;
  upstreamUrl: string | null;
  note?: string;
  timingRuleMs?: number | null;
  timingUpstreamMs?: number | null;
  timingBodyMs?: number | null;
  reqSize?: number | null;
  respSize?: number | null;
  errorType?: string | null;
  errorMessage?: string | null;
  // ---- 网络层 ----
  clientIp?: string | null;
  clientIpGeo?: string | null;
  upstreamIp?: string | null;
  upstreamPort?: number | null;
  /** 本机监听 IP（v0.9.5 链路卡；req.socket.localAddress） */
  listenIp?: string | null;
  /** 本机监听端口（v0.9.5 链路卡；req.socket.localPort） */
  listenPort?: number | null;
  /** 本机实际出口 IP（v0.9.5 链路卡；进程级缓存探测，null 不落列） */
  egressIp?: string | null;
  /** 上游解析 IP 归属文本（v0.9.5 链路卡；缺省由 record 内 lookupGeo(upstreamIp) 填充） */
  upstreamIpGeo?: string | null;
  httpVersion?: string | null;
  tlsVersion?: string | null;
  timingDnsMs?: number | null;
  timingTcpMs?: number | null;
  timingTlsMs?: number | null;
  timingTtfbMs?: number | null;
  timingDownloadMs?: number | null;
  // ---- 身份关联 ----
  userName?: string | null;
  accountKey?: string | null;
  deviceKey?: string | null;
  tokenHash?: string | null;
  // ---- v0.9.0 增量 ----
  /** 提取到的业务设备号（JSON 文本数组；F10.5） */
  deviceIds?: readonly string[] | null;
  /** 客户端入站 TLS 握手耗时（ms；不可观测为 null，不伪造） */
  timingInboundTlsMs?: number | null;
  /** 上游是否复用 keep-alive 连接（v0.11.8；复用时 dns/tcp/tls 三列为 0，不代表握手耗时） */
  connectionReused?: boolean | null;
  /** 匹配且条件通过的规则 id（JSON 文本数组，上限 20；F10.19） */
  hitRuleIds?: readonly string[] | null;
  /** WAF 访问控制命中说明（JSON 文本；F10.22，白名单放行/管理员豁免/黑名单拦截都记录） */
  wafHit?: string | null;
  /** 请求/响应体打码开关（F10.10）：undefined 时按 AppConfig 当前值 */
  maskBody?: boolean;
  /** 请求/响应头打码开关（v0.11.1）：undefined 时按 AppConfig 当前值（默认关闭） */
  maskHeaders?: boolean;
  // ---- 请求分类：api / log / auth ----
  kind?: string | null;
  // ---- 命中的站点 ----
  siteId?: string | null;
  siteName?: string | null;
}

export interface TrafficFilter {
  /** v0.11.7：按流量 ID 精确筛选（详情页复制 ID 后可直接回查） */
  id?: string;
  path?: string;
  method?: string;
  status?: number;
  from?: Date;
  to?: Date;
  userName?: string;
  userNames?: string[];
  deviceKey?: string;
  /** 多设备过滤：会话批量导出响应时按会话 deviceKey 集合过滤 */
  deviceKeys?: string[];
  /** 业务设备号（deviceId）筛选：deviceIds 数组 + 旧 deviceKey 轴一次匹配（F10.9） */
  deviceId?: string;
  /** v0.11.7：来源 IP 筛选（contains，兼容只记了前三段的情况） */
  clientIp?: string;
  /** v0.11.7：站点名筛选（contains） */
  siteName?: string;
  /** 用户（accountKey）筛选原始入参（F10.9，仅用于 matchMode 口径说明） */
  userId?: string;
  /** 用户（accountKey）筛选的解析结果（F10.9；由调用方经 resolveUserIdentity 预解析） */
  userIdMatch?: { deviceIds: string[]; ips: string[] };
  /** 用户（accountKey）筛选是否命中身份（false=回退 userName 口径） */
  userIdFallback?: boolean;
  /** 命中规则筛选（F10.19；查询用带引号 contains 防 cuid 前缀误伤） */
  hitRuleId?: string;
  kind?: string;
  /** 封禁访问：only=只看 / all=全部 / hide=隐藏（默认） */
  banned?: 'only' | 'all' | 'hide';
  /** 状态码范围语法：5xx / 2xx / 500-599；非法格式忽略 */
  statusPattern?: string;
  /** 模糊搜索字段白名单 */
  fuzzyFields?: string[];
  /** 模糊文本 */
  fuzzyText?: string;
  limit?: number;
  offset?: number;
}

/** 1MB 截断阈值（文本），二进制同样按字节截断后再 base64 */
const MAX_BODY_BYTES = Number(process.env.BODY_LIMIT_BYTES ?? 1024 * 1024);

/**
 * v2.0.0-a3：源站侧 body 入库编码。
 * 二进制以 base64 存入并加 `b64:` 前缀（与客户端侧的 bodyIsBinary 标记解耦，
 * 源站侧不单独加列），文本直接存 UTF-8，均按 MAX_BODY_BYTES 截断。
 * null/空体 → null（前端据此隐藏该块）。
 */
export function encodeOrigBody(buf: Buffer | null | undefined, headers?: Record<string, string> | null): string | null {
  if (!buf || buf.length === 0) return null;
  const ct =
    (headers?.['content-type'] ?? headers?.['Content-Type'] ?? null) as string | null;
  const textual = (x: string): boolean =>
    /^(text\/|application\/(json|xml|javascript|x-www-form-urlencoded|graphql)|image\/svg\+xml)/i.test(x);
  const binary = looksBinary(ct, buf, textual);
  const slice = buf.length > MAX_BODY_BYTES ? buf.subarray(0, MAX_BODY_BYTES) : buf;
  const maskBody = process.env.MASK_BODY !== '0';
  let text = binary ? slice.toString('base64') : slice.toString('utf8');
  if (!binary && maskBody) text = redactBody(ct ?? '', text);
  // base64 不加尾注否则破坏解码；截断信息由 respSize vs 体长在前端体现
  return `${binary ? 'b64:' : ''}${text}`;
}
/** 错误率可信所需的最小样本数，环境变量 MIN_ERROR_SAMPLES 可覆盖 */
const MIN_SAMPLES_FOR_ERROR_RATE = Number(process.env.MIN_ERROR_SAMPLES ?? 20);

/** 按小时分桶最多返回的桶数（概览面板只展示一天） */
const MAX_HOURLY_BUCKETS = 24;
/** 流量日志总行数上限：肉鸡高频扫射（数百 req/s）时 30 天策略挡不住硬盘写满，按量兜底 */
const TRAFFIC_MAX_ROWS = Math.max(10_000, Number(process.env.TRAFFIC_MAX_ROWS ?? 200_000));
/** 审计日志总行数上限 */
const AUDIT_MAX_ROWS = Math.max(5_000, Number(process.env.AUDIT_MAX_ROWS ?? 50_000));

/** 状态码分布；999（drop 封禁记录）单列 sBlocked，不计入 s5xx */
export interface StatusBuckets {
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  sBlocked: number;
}

/** 按小时聚合（hour 为 ISO 字符串，前端自行本地化展示） */
export interface HourlyBucket {
  hour: string;
  total: number;
  matched: number;
  p95: number;
  /** v0.11.6：按小时流量消耗（字节），概览流量卡的条形图用 */
  bytesIn: number;
  bytesOut: number;
}

/** 清空历史响应命令（与 GraphQL ClearTrafficInput 结构一致） */
export interface ClearTrafficCommand {
  mode: string;
  before?: Date | null;
  all?: boolean | null;
}

export interface ClearResultView {
  count: number;
  /** delete（物理删除）| clear_body（仅清响应体，保留头/状态/耗时） */
  mode: 'delete' | 'clear_body';
}

/** 兼容 delete_records 旧命名，统一规范化为 delete */
export function normalizeClearMode(raw: string): 'delete' | 'clear_body' {
  const mode = String(raw ?? '').trim().toLowerCase();
  if (mode === 'delete' || mode === 'delete_records') return 'delete';
  if (mode === 'clear_body') return 'clear_body';
  throw new BadRequestException({
    status: 400,
    msg: 'mode 只支持 delete（物理删除）或 clear_body（仅清响应体）',
    data: null,
  });
}

/** 响应导出时隐私头占位符（Q4/Q6 决策） */
export const EXPORT_REDACTED = '<redacted>';

function redactHeadersForExport(text: string | null): Record<string, unknown> {
  const parsed = fromJsonText<unknown>(text, null);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
    out[key] = isSensitiveKey(key) ? EXPORT_REDACTED : value;
  }
  return out;
}

export interface StatsSnapshot {
  rangeHours: number;
  total: number;
  matched: number;
  avgDurationMs: number;
  errorRate: number;
  errorRateReady: boolean;
  /** 延迟分位（ms），空样本返回 0 */
  p50: number;
  p95: number;
  p99: number;
  /** 窗口内平均吞吐（请求数 / 秒） */
  reqPerSec: number;
  /** v0.11.4 流量消耗：请求体 / 响应体 / 合计字节数（窗口内） */
  bytesIn: number;
  bytesOut: number;
  bytesTotal: number;
  statusBuckets: StatusBuckets;
  series: Array<{ hour: Date; total: number; matched: number }>;
  hourly: HourlyBucket[];
  /**
   * Top 路径（按次数倒序，最多 10 项）。
   * - `path`：裸路径，保留给流量页筛选（筛选仍按 path 列做 contains）；
   * - `route`：统一表示 `http(s)://host[:port]/path`，统计页直接展示这一列（v2.0.0-a2）。
   */
  topPaths: Array<{ path: string; route: string; count: number }>;
  /** 请求方法分布（按次数倒序，最多 8 项）——概览「统计」子页用 */
  byMethod: Array<{ method: string; count: number }>;
  /** 状态码精确分布（按次数倒序，最多 10 项；不含 status=0 的脏数据） */
  byStatus: Array<{ status: number; count: number }>;
  /** 命中规则排行（按命中次数倒序，最多 10 项；规则已删时 name 为空串） */
  topRules: Array<{ ruleId: string; name: string; count: number }>;
}

/**
 * 分位数：升序数组按索引取，不做插值（口径简单可复现）。
 * 空数组返回 0；索引上限 n-1，q=1 时也能安全取到最后一项。
 */
export function quantile(sorted: number[], q: number): number {
  const n = sorted.length;
  if (n === 0) return 0;
  const ratio = Number.isFinite(q) ? Math.min(Math.max(q, 0), 1) : 0;
  return sorted[Math.min(n - 1, Math.max(0, Math.floor(n * ratio)))];
}

/** 保留 2 位小数（接口对外一律用 number，避免长尾浮点） */
function round2(v: number): number {
  return Math.round(v * 100) / 100;
}

/** 状态码范围：[gte, lt) 左闭右开，与 Prisma IntFilter 对齐 */
export interface StatusRange {
  gte: number;
  lt: number;
}

/**
 * 解析状态码范围语法（纯函数，无 DB 依赖，便于单测）：
 * - `5xx` / `2xx`：一位数字 + xx → [d*100, (d+1)*100)，0xx 无意义按非法处理；
 * - `500-599`：三位数字区间 → [start, end+1)。
 * 非法格式返回 null。口径：忽略该条件而不是抛 BAD_REQUEST —— 查询筛选是弱一致性 UI
 * 输入（用户可能正在输入半成品），抛错会打断整页流量列表。
 */
export function parseStatusPattern(raw: string | null | undefined): StatusRange | null {
  if (typeof raw !== 'string') return null;
  const pattern = raw.trim();
  if (!pattern) return null;

  const wildcard = /^(\d)xx$/i.exec(pattern);
  if (wildcard) {
    const digit = Number(wildcard[1]);
    if (digit < 1 || digit > 9) return null;
    return { gte: digit * 100, lt: (digit + 1) * 100 };
  }

  const range = /^(\d{3})-(\d{3})$/.exec(pattern);
  if (range) {
    const start = Number(range[1]);
    const end = Number(range[2]);
    if (start > end) return null;
    return { gte: start, lt: end + 1 };
  }
  return null;
}

/** fuzzyFields 展示名 → TrafficLog 落库列名 */
const FUZZY_FIELD_MAP: Readonly<Record<string, string>> = {
  path: 'path',
  userName: 'userName',
  deviceKey: 'deviceKey',
  reqBody: 'reqBody',
  respBody: 'respBody',
  sourceIp: 'clientIp',
  ipLocation: 'clientIpGeo',
};

/**
 * 流量查询 where 构造（纯函数，单测直接覆盖 statusPattern / 模糊字段）。
 * 模糊条件放在 AND 数组里，与 banned 的 OR 条件保持「与」关系，互不覆盖。
 */
export function buildTrafficWhere(f: TrafficFilter): Prisma.TrafficLogWhereInput {
  const where: Prisma.TrafficLogWhereInput = {};
  // SQLite 的 LIKE 对 ASCII 本身不区分大小写，且 SQLite 连接器不支持 mode 参数
  if (f.id && f.id.trim()) where.id = f.id.trim();
  if (f.path) where.path = { contains: f.path };
  if (f.method) where.method = f.method.toUpperCase();
  if (f.clientIp && f.clientIp.trim()) where.clientIp = { contains: f.clientIp.trim() };
  if (f.siteName && f.siteName.trim()) where.siteName = { contains: f.siteName.trim() };

  const range = parseStatusPattern(f.statusPattern);
  if (range) where.status = { gte: range.gte, lt: range.lt };
  else if (typeof f.status === 'number') where.status = f.status;

  if (f.from || f.to) where.ts = { gte: f.from, lte: f.to };
  if (f.userName) where.userName = { contains: f.userName };
  if (Array.isArray(f.userNames) && f.userNames.length > 0) {
    const names = f.userNames.filter((n) => typeof n === 'string' && n.length > 0);
    if (names.length > 0) where.userName = { in: names };
  }
  if (f.deviceKey) where.deviceKey = f.deviceKey;
  if (Array.isArray(f.deviceKeys) && f.deviceKeys.length > 0) {
    const keys = [...new Set(f.deviceKeys.filter((k) => typeof k === 'string' && k.trim()))];
    if (keys.length > 0) where.deviceKey = { in: keys };
  }
  // deviceId 轴（F10.9）：deviceIds JSON 数组 contains + 旧 deviceKey 轴，一次输入两轴都查
  if (f.deviceId) {
    const id = f.deviceId.trim();
    if (id) {
      const ors: Prisma.TrafficLogWhereInput[] = [{ deviceIds: { contains: id } }, { deviceKey: id }];
      const existingAnd = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      where.AND = [...existingAnd, { OR: ors }];
    }
  }
  // userId 轴（F10.9）：调用方预解析的 deviceIds/ips 用 OR 关联；未命中身份时回退 userName
  if (f.userIdMatch) {
    const ors: Prisma.TrafficLogWhereInput[] = [];
    for (const deviceId of f.userIdMatch.deviceIds.slice(0, 20)) {
      ors.push({ deviceIds: { contains: deviceId } });
    }
    if (f.userIdMatch.ips.length > 0) ors.push({ clientIp: { in: f.userIdMatch.ips.slice(0, 100) } });
    if (ors.length > 0) {
      const existingAnd = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      where.AND = [...existingAnd, { OR: ors }];
    }
  }
  // 命中规则筛选（F10.19）：带引号全等式 LIKE，杜绝 cuid 前缀误伤
  if (f.hitRuleId) {
    const id = f.hitRuleId.trim();
    if (id) where.hitRuleIds = { contains: `"${id}"` };
  }
  if (f.kind) where.kind = f.kind;

  // 封禁访问筛选：only=只看拦截记录 / hide=隐藏（默认）/ all=全部。
  // Prisma 的 not 不匹配 NULL 行，隐藏时必须显式 OR 上 note IS NULL。
  if (f.banned === 'only') where.note = 'ip_banned';
  else if (f.banned === 'hide') where.OR = [{ note: null }, { NOT: { note: 'ip_banned' } }];

  // 模糊搜索：勾选字段之间取 OR。reqBody/respBody 是大字段，LIKE 走不了索引——
  // 不做额外索引，靠 take/limit 与 30 天保留策略兜底，仅在用户显式勾选时纳入条件。
  const text = typeof f.fuzzyText === 'string' ? f.fuzzyText.trim() : '';
  const fields = Array.isArray(f.fuzzyFields) ? f.fuzzyFields : [];
  if (text && fields.length > 0) {
    const ors: Prisma.TrafficLogWhereInput[] = [];
    for (const rawField of fields) {
      const column = typeof rawField === 'string' ? FUZZY_FIELD_MAP[rawField.trim()] : undefined;
      if (!column) continue;
      ors.push({ [column]: { contains: text } } as Prisma.TrafficLogWhereInput);
    }
    if (ors.length > 0) {
      const existing = Array.isArray(where.AND) ? where.AND : where.AND ? [where.AND] : [];
      where.AND = [...existing, { OR: ors }];
    }
  }
  return where;
}

/**
 * 身份匹配口径说明（F10.9）：query 返回给前端展示"按设备 ID + IP 关联匹配"。
 * 纯函数：deviceId 轴优先；userId 轴看预解析结果是否命中；都没命中为 null。
 */
export function resolveMatchMode(f: TrafficFilter): string | null {
  if (f.deviceId) return 'deviceId';
  if (f.userId) return f.userIdFallback ? 'userName' : f.userIdMatch && f.userIdMatch.deviceIds.length > 0 ? 'deviceId+ip' : 'userName';
  return null;
}

// 由 TrafficModule 提供并导出：AuthModule 与 AppModule 共享同一实例，
// 避免各模块各自实例化导致清理定时器重复。
@Injectable()
export class TrafficService implements OnModuleInit {
  private readonly logger = new Logger(TrafficService.name);

  /**
   * 统计快照短 TTL 缓存（v2.0.0-a2 性能）。
   *
   * SSE 每 3s 推一帧、每个已登录控制台各一条连接，`stats()` 会把窗口内**全部**
   * 流量行拉进内存再聚合。多标签页 = 多次全表扫描。缓存 2.5s + 单飞后，
   * 同一窗口在 TTL 内只算一次，N 个连接共享同一份快照。
   * TTL 略小于推送间隔，保证每帧数据仍会前进。
   */
  private statsCache: { key: string; at: number; value: StatsSnapshot } | null = null;
  private statsLoading: { key: string; promise: Promise<StatsSnapshot> } | null = null;
  private static readonly STATS_TTL_MS = 2_500;

  constructor(
    private readonly prisma: PrismaService,
    private readonly protocol: ProtocolService,
    private readonly appConfig: AppConfigService,
    private readonly deviceIdentity: DeviceIdentityService,
    /**
     * 爬虫特征库（v0.10.3 修复「蜘蛛图全 0」）。
     * 只读标记表，用于落库时计算 crawlerScore/Label/Hits；
     * 标记表缓存 60s，避免每条流量一次全表查询。
     */
    private readonly crawlerMarks: CrawlerMarkCache,
    /**
     * v0.11.4 智能反爬自动封禁。
     * 放在构造参数末尾并标记 Optional：既保持既有单测的按位构造兼容，
     * 也让「没有内核/封禁服务的裁剪部署」仍能正常落库。
     */
    @Optional() private readonly crawlerAutoBan?: CrawlerAutoBanService,
    /**
     * v0.11.4 插件内核：落库后触发 `traffic:recorded` / `crawler:scored` 切点。
     * 同样 Optional —— 单测按位构造与裁剪部署都不受影响。
     */
    @Optional() private readonly pluginKernel?: PluginKernelService,
  ) {}

  /** 流量保留 30 天 + 总行数上限；每小时检查一次，肉鸡高频扫射场景下防止日志写满硬盘 */
  onModuleInit(): void {
    const timer = setInterval(() => {
      void this.pruneLoop().catch((e) => this.logger.warn(`日志清理失败: ${String(e)}`));
    }, 3600_000);
    timer.unref?.();
    // 启动后 20s 也跑一次：长期停机 / 首次升级后先把存量清掉
    setTimeout(() => void this.pruneLoop().catch(() => undefined), 20_000).unref?.();
  }

  /**
   * 周期清理入口：按时间（30 天）+ 按行数上限 + 审计表，一路做完。
   * 高频扫射下一小时可写入百万行，光按时间删不够，行数上限才是兜底。
   */
  private async pruneLoop(): Promise<void> {
    const expired = await this.pruneOlderThan(30);
    if (expired > 0) this.logger.log(`已清理 ${expired} 条超过 30 天的流量记录`);
    const capped = await this.pruneOverCap();
    if (capped > 0) this.logger.log(`流量记录超出上限 ${TRAFFIC_MAX_ROWS}，已清理 ${capped} 条最旧记录`);
    const auditCapped = await this.pruneAuditOverCap();
    if (auditCapped > 0) this.logger.log(`审计日志超出上限 ${AUDIT_MAX_ROWS}，已清理 ${auditCapped} 条最旧记录`);
  }

  /** 保留最近 N 天，返回删除条数 */
  async pruneOlderThan(days = 30): Promise<number> {
    const cutoff = new Date(Date.now() - days * 86400_000);
    const r = await this.prisma.trafficLog.deleteMany({ where: { ts: { lt: cutoff } } });
    return r.count;
  }

  /**
   * 总行数上限：超过 TRAFFIC_MAX_ROWS 时删除最旧的部分。
   * 用「第 maxRows 条的时间」做分界一次 deleteMany，不逐条删。
   */
  async pruneOverCap(maxRows = TRAFFIC_MAX_ROWS): Promise<number> {
    try {
      const total = await this.prisma.trafficLog.count();
      if (total <= maxRows) return 0;
      const pivot = await this.prisma.trafficLog.findMany({
        orderBy: { ts: 'desc' },
        skip: maxRows - 1,
        take: 1,
        select: { ts: true },
      });
      if (pivot.length === 0) return 0;
      const r = await this.prisma.trafficLog.deleteMany({ where: { ts: { lt: pivot[0].ts } } });
      await this.reclaimDisk(r.count);
      return r.count;
    } catch (e) {
      this.logger.warn(`按行数清理流量失败: ${String(e)}`);
      return 0;
    }
  }

  /** 审计日志行数上限（AUDIT_MAX_ROWS，默认 5 万），同一套防膨胀逻辑 */
  async pruneAuditOverCap(maxRows = AUDIT_MAX_ROWS): Promise<number> {
    try {
      const total = await this.prisma.auditLog.count();
      if (total <= maxRows) return 0;
      const pivot = await this.prisma.auditLog.findMany({
        orderBy: { createdAt: 'desc' },
        skip: maxRows - 1,
        take: 1,
        select: { createdAt: true },
      });
      if (pivot.length === 0) return 0;
      const r = await this.prisma.auditLog.deleteMany({ where: { createdAt: { lt: pivot[0].createdAt } } });
      await this.reclaimDisk(r.count);
      return r.count;
    } catch (e) {
      this.logger.warn(`按行数清理审计日志失败: ${String(e)}`);
      return 0;
    }
  }

  /**
   * SQLite 的 DELETE 只把页标记为空闲，文件不会自动收缩。
   * 删过 5 万条时做一次 wal_checkpoint + VACUUM，把磁盘还给系统；
   * VACUUM 可能耗时数秒，放在清理流程末尾后台执行。
   */
  private async reclaimDisk(deleted: number): Promise<void> {
    if (deleted < 50_000) return;
    try {
      await this.prisma.$queryRawUnsafe('PRAGMA wal_checkpoint(TRUNCATE);');
      await this.prisma.$queryRawUnsafe('VACUUM;');
      this.logger.log(`已回收磁盘空间（清理 ${deleted} 条后 VACUUM）`);
    } catch (e) {
      this.logger.warn(`VACUUM 失败（不影响运行）: ${String(e)}`);
    }
  }

  /** 判断是否二进制：content-type 命中文本关键字 → 文本；否则按二进制处理 */
  private isBinary(contentType: string | null, buf: Buffer): boolean {
    return looksBinary(contentType, buf, (ct) => this.protocol.isTextualContentType(ct));
  }

  async record(input: RecordInput): Promise<TrafficLog | null> {
    try {
      // 归属查询失败静默；ip-geo 模块自带 24h 缓存与 in-flight 去重，不会拖慢落库
      const geo = process.env.IP_GEO_ENABLED === '0' || !input.clientIp ? null : await lookupGeo(input.clientIp);
      const clientIpGeo = geo
        ? `${geo.country}${geo.region ? ' ' + geo.region : ''}${geo.city ? ' ' + geo.city : ''}`.trim()
        : (input.clientIpGeo ?? '');
      // v0.9.5 链路卡：上游解析 IP 归属（修复源站卡错填域名）；同样 24h 缓存，失败静默
      const upGeo =
        process.env.IP_GEO_ENABLED === '0' || !input.upstreamIp
          ? null
          : await lookupGeo(input.upstreamIp).catch(() => null);
      const upstreamIpGeo = (input.upstreamIpGeo ?? '').trim()
        || (upGeo ? `${upGeo.country}${upGeo.region ? ' ' + upGeo.region : ''}${upGeo.city ? ' ' + upGeo.city : ''}`.trim() : '');
      // v0.9.5 链路卡：出口 IP 归属（egressIp 为本机公网 IP，geo 同样命中缓存）
      let egressIpGeo = '';
      if (input.egressIp) {
        const eg = process.env.IP_GEO_ENABLED === '0' ? null : await lookupGeo(input.egressIp).catch(() => null);
        egressIpGeo = eg ? `${eg.country}${eg.region ? ' ' + eg.region : ''}${eg.city ? ' ' + eg.city : ''}`.trim() : '';
      }
      // G10 可选脱敏开关（设置页 maskSensitiveBody，热生效）：
      // 调用方显式传入优先；未传时读 AppConfig。默认关闭=明文落库（v0.10.0 起的默认行为），
      // 开启后请求/响应体在落库前打码。
      // v0.11.1：头脱敏也改为独立开关（maskSensitiveHeaders，默认关闭）——
      // 关闭后 authorization / cookie 原文落库，才能按令牌把请求归到具体用户。
      let maskBody = input.maskBody;
      let maskHeaders = input.maskHeaders;
      if (maskBody === undefined || maskHeaders === undefined) {
        try {
          const cfg = await this.appConfig.get();
          maskBody = maskBody ?? cfg.maskSensitiveBody;
          maskHeaders = maskHeaders ?? cfg.maskSensitiveHeaders;
        } catch {
          maskBody = maskBody ?? false;
          maskHeaders = maskHeaders ?? false;
        }
      }
      const reqText = input.reqBody ? input.reqBody.toString('utf8') : null;
      const reqRedacted = reqText
        ? maskBody
          ? redactBody(input.reqContentType ?? '', reqText).slice(0, MAX_BODY_BYTES)
          : reqText.slice(0, MAX_BODY_BYTES)
        : null;

      const binary = this.isBinary(input.respContentType, input.respBody);
      const { stored, truncated } = encodeStoredBody(input.respBody, binary, MAX_BODY_BYTES);

      let respBody: string | null = stored;
      if (!binary) {
        respBody = maskBody ? redactBody(input.respContentType ?? '', stored) : stored;
        if (truncated) respBody = respBody + '\n…[truncated]';
      }

      // v0.10.3：落库时计算爬虫七维特征。
      // 修复点：此前只写业务字段，crawlerScore/Label/Hits 恒为 null，
      // 前端 parseCrawlerHits('{}') 七维全 false，雷达图塌成一个点。
      // 评分失败绝不能影响落库 → 整段 try/catch 兜底为 null。
      const crawler = await this.evaluateCrawlerFor(input, respBody, binary, geo);

      // v2.0.0-a2：入站协议 + Host。显式传入优先；否则从请求头/监听端口推断，
      // 保证历史调用点（未改签名）也能得到统一路由所需的两个字段。
      // `timingInboundTlsMs` 非 null 说明入站确实走了 TLS（含非 443 端口），比端口推断可靠。
      const scheme: RouteScheme =
        input.scheme === 'https' || input.scheme === 'http'
          ? input.scheme
          : input.timingInboundTlsMs != null
            ? 'https'
            : inferScheme(input.reqHeaders, input.listenPort);
      const host =
        String(input.host ?? '').trim() ||
        hostHeaderOf(input.reqHeaders) ||
        [input.listenIp, input.listenPort].filter(Boolean).join(':');

      const row = await this.prisma.trafficLog.create({
        data: {
          method: input.method,
          path: input.path,
          scheme,
          host: host || null,
          query: input.query,
          reqHeaders: toJsonText(maskHeaders ? redactHeaders(input.reqHeaders) : input.reqHeaders),
          reqBody: reqRedacted,
          status: input.status,
          respHeaders: toJsonText(maskHeaders ? redactHeaders(input.respHeaders) : input.respHeaders),
          respBody,
          // v2.0.0-a3：源站侧真实交互。仅当调用方显式提供时落库；否则留 null，
          // 前端据此隐藏源站块，绝不与客户端侧字段复用/混淆。
          origReqHeaders:
            input.origReqHeaders != null
              ? toJsonText(maskHeaders ? redactHeaders(input.origReqHeaders) : input.origReqHeaders)
              : null,
          origReqBody: encodeOrigBody(input.origReqBody, input.origReqHeaders),
          origRespHeaders:
            input.origRespHeaders != null
              ? toJsonText(maskHeaders ? redactHeaders(input.origRespHeaders) : input.origRespHeaders)
              : null,
          origRespBody: encodeOrigBody(input.origRespBody, input.origRespHeaders),
          durationMs: Math.round(input.durationMs),
          matchedRuleId: input.matchedRuleId,
          matchedRules: input.matchedRules ? serializeTrace(input.matchedRules) : null,
          upstreamUrl: input.upstreamUrl,
          contentType: input.respContentType,
          bodyIsBinary: binary,
          timingRuleMs: input.timingRuleMs ?? null,
          timingUpstreamMs: input.timingUpstreamMs ?? null,
          timingBodyMs: input.timingBodyMs ?? null,
          reqSize: input.reqSize ?? null,
          respSize: input.respSize ?? null,
          errorType: input.errorType ?? null,
          errorMessage: input.errorMessage ?? null,
          clientIp: input.clientIp ?? null,
          clientIpGeo,
          upstreamIp: input.upstreamIp ?? null,
          upstreamPort: input.upstreamPort ?? null,
          listenIp: input.listenIp ?? null,
          listenPort: input.listenPort ?? null,
          egressIp: input.egressIp ?? null,
          egressIpGeo,
          upstreamIpGeo,
          httpVersion: input.httpVersion ?? null,
          tlsVersion: input.tlsVersion ?? null,
          timingDnsMs: input.timingDnsMs ?? null,
          timingTcpMs: input.timingTcpMs ?? null,
          timingTlsMs: input.timingTlsMs ?? null,
          timingTtfbMs: input.timingTtfbMs ?? null,
          timingDownloadMs: input.timingDownloadMs ?? null,
          reqContentType: input.reqContentType ?? null,
          // F13：加密 deviceKey 不落库（RSA 密文既不能反查又会被误当身份展示）；
          // 用户名是唯一主键，deviceKey 只保留客户端明文设备号作辅助线索。
          userName: sanitizeIdentityValue(input.userName) ?? null,
          accountKey: sanitizeIdentityValue(input.accountKey) ?? null,
          deviceKey: persistableDeviceKey(input.deviceKey),
          tokenHash: input.tokenHash ?? null,
          deviceIds: input.deviceIds && input.deviceIds.length > 0 ? toJsonText([...input.deviceIds]) : null,
          timingInboundTlsMs: input.timingInboundTlsMs ?? null,
          connectionReused: input.connectionReused ?? null,
          hitRuleIds: input.hitRuleIds && input.hitRuleIds.length > 0 ? toJsonText([...input.hitRuleIds]) : null,
          wafHit: input.wafHit ?? null,
          kind: input.kind ?? null,
          siteId: input.siteId ?? null,
          siteName: input.siteName ?? null,
          note: input.note ?? null,
          // v0.10.3 爬虫七维特征落库（详见 evaluateCrawlerFor）
          crawlerScore: crawler?.score ?? null,
          crawlerLabel: crawler?.label ?? null,
          crawlerHits: crawler?.hitsText ?? null,
        },
      });

      // v0.11.4：智能反爬自动封禁（fire-and-forget，失败绝不影响落库与转发）
      if (crawler && this.crawlerAutoBan) {
        void this.crawlerAutoBan
          .observe({ ip: input.clientIp ?? null, score: crawler.score })
          .catch(() => undefined);
      }

      // v0.11.4：插件内核切点（fire-and-forget）。插件只做增强与观测，
      // 不参与转发决策，所以这里不 await —— 掉一个插件也不能拖慢一个请求。
      if (this.pluginKernel) {
        void this.pluginKernel.runHook('traffic:recorded', {
          id: row.id,
          method: input.method,
          path: input.path,
          status: input.status,
          ip: input.clientIp ?? null,
          durationMs: Math.round(input.durationMs),
          siteName: input.siteName ?? null,
          wafHit: input.wafHit ?? null,
          crawlerLabel: crawler?.label ?? null,
        });
        if (crawler) {
          void this.pluginKernel.runHook('crawler:scored', {
            ip: input.clientIp ?? null,
            path: input.path,
            score: crawler.score,
            label: crawler.label,
          });
        }
      }

      if (input.note) this.logger.debug(`[${input.note}] ${input.method} ${input.path} -> ${input.status}`);
      return row;
    } catch (e) {
      // 记录失败绝不能影响转发
      this.logger.error(`写入 TrafficLog 失败: ${String(e)}`);
      return null;
    }
  }

  /**
   * 落库时计算爬虫评分（v0.10.3）。
   *
   * 口径与 `TrafficResolver` 的 `@ResolveField` 实时评分保持一致（同一个
   * `evaluateCrawler`），差别只在于这里没有按页预取的 `CrawlerContext`：
   * 行为维度（同 IP 频率/路径熵）需要窗口统计，落库时不做，故不传 ctx
   * —— 该维在写入时恒为未命中，查询时仍由 resolver 实时重算覆盖展示。
   *
   * 任何异常返回 null，保证「评分失败不影响转发落库」这条铁律。
   */
  private async evaluateCrawlerFor(
    input: RecordInput,
    respBody: string | null,
    binary: boolean,
    geo: { isp?: string; org?: string; asn?: string } | null = null,
  ): Promise<{ score: number; label: string; hitsText: string } | null> {
    try {
      const marks = await this.crawlerMarks.list();
      const ctx: CrawlerContext = {};
      // v0.11.4：权重/阈值/状态码分值从配置读取（运营可调）
      const cfg = await this.appConfig.get();
      const options = normalizeCrawlerOptions(cfg.crawlerConfig);
      if (!options.enabled) return null;
      const result = evaluateCrawler(
        {
          path: input.path,
          reqHeaders: input.reqHeaders,
          reqBody: input.reqBody ? input.reqBody.toString('utf8').slice(0, 4096) : null,
          respStatus: input.status,
          // 二进制体不做关键词嗅探（encodeStoredBody 后是 base64，误判率高）
          respBody: binary ? null : respBody,
          clientIp: input.clientIp ?? null,
          rowGeo: input.clientIpGeo ?? null,
          // v0.11.7：落库时同样带上 ISP/组织/ASN，IDC 维度不再恒为 0
          ipIsp: geo?.isp ?? null,
          ipOrg: geo?.org ?? null,
          ipAsn: geo?.asn ?? null,
        },
        ctx,
        marks,
        options,
      );
      return { score: result.score, label: result.label, hitsText: result.hitsText };
    } catch (e) {
      this.logger.warn(`爬虫评分失败（不影响落库）: ${String(e)}`);
      return null;
    }
  }

  private buildWhere(f: TrafficFilter): Prisma.TrafficLogWhereInput {
    return buildTrafficWhere(f);
  }

  /**
   * 总数短期缓存（v0.11.8）。
   *
   * 流量页每 10 秒发一次「探测」只为读 total，而每次探测都带一次 `count(*)`。
   * 20 万行表上这就是每 10 秒一次全表扫描（开几个标签页就乘几倍）。
   * 这里按 where 结构做 5 秒记忆：同一筛选条件下的连翻页 / 探测共用一次计数，
   * 新增流量最多晚 5 秒反映到「共 N 条」，列表本身仍是实时的。
   */
  private readonly countCache = new Map<string, { total: number; at: number }>();
  private static readonly COUNT_TTL_MS = 5_000;
  private static readonly COUNT_CACHE_MAX = 64;

  private async cachedCount(where: Prisma.TrafficLogWhereInput): Promise<number> {
    let key: string;
    try {
      key = JSON.stringify(where);
    } catch {
      return this.prisma.trafficLog.count({ where });
    }
    const now = Date.now();
    const hit = this.countCache.get(key);
    if (hit && now - hit.at < TrafficService.COUNT_TTL_MS) return hit.total;
    const total = await this.prisma.trafficLog.count({ where });
    if (this.countCache.size >= TrafficService.COUNT_CACHE_MAX) this.countCache.clear();
    this.countCache.set(key, { total, at: now });
    return total;
  }

  async query(f: TrafficFilter): Promise<{ items: TrafficLog[]; total: number; hasMore: boolean; matchMode: string | null }> {
    const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
    const offset = Math.max(f.offset ?? 0, 0);
    const where = this.buildWhere(f);
    const [items, total] = await Promise.all([
      this.prisma.trafficLog.findMany({ where, orderBy: { ts: 'desc' }, take: limit, skip: offset }),
      this.cachedCount(where),
    ]);
    return { items, total, hasMore: offset + items.length < total, matchMode: resolveMatchMode(f) };
  }

  /**
   * 身份解析入口（F10.9 三级口径）：userId → DeviceIdentityService 解析。
   * 失败降级为空结果（回退 userName 口径），不 throw。
   */
  async resolveUserIdMatch(userId: string): Promise<{ deviceIds: string[]; ips: string[] }> {
    try {
      const match = await this.deviceIdentity.resolveUserIdentity(userId);
      return match ? { deviceIds: match.deviceIds, ips: match.ips } : { deviceIds: [], ips: [] };
    } catch {
      return { deviceIds: [], ips: [] };
    }
  }

  async findById(id: string): Promise<TrafficLog> {
    const row = await this.prisma.trafficLog.findUnique({ where: { id } });
    if (!row) throw new NotFoundException(`TrafficLog ${id} 不存在`);
    return row;
  }

  /**
   * 单点回溯：以某条请求为锚点，取它前后各 radius 条同路径请求。
   * 用于在详情抽屉里直接看"这条接口历史上长什么样"。
   */
  async near(id: string, radius = 15): Promise<{ anchor: TrafficLog; items: TrafficLog[]; index: number }> {
    const anchor = await this.findById(id);
    const n = Math.min(Math.max(radius, 1), 100);
    const [before, after] = await Promise.all([
      this.prisma.trafficLog.findMany({
        where: { path: anchor.path, method: anchor.method, ts: { lt: anchor.ts } },
        orderBy: { ts: 'desc' },
        take: n,
      }),
      this.prisma.trafficLog.findMany({
        where: { path: anchor.path, method: anchor.method, ts: { gte: anchor.ts } },
        orderBy: { ts: 'asc' },
        take: n + 1,
      }),
    ]);
    const items = [...before.reverse(), ...after];
    return { anchor, items, index: Math.max(0, items.findIndex((x) => x.id === anchor.id)) };
  }

  /** /raw/:id 用：二进制还原为原始字节，文本按原编码返回 */
  /** 用户筛选下拉：DISTINCT userName，模糊搜索，最多 50 条 */
  async distinctUsers(search?: string): Promise<string[]> {
    const q = typeof search === 'string' ? search.trim() : '';
    const rows = await this.prisma.trafficLog.findMany({
      where: {
        userName: { not: null, ...(q ? { contains: q } : {}) },
      },
      select: { userName: true },
      distinct: ['userName'],
      orderBy: { userName: 'asc' },
      take: 50,
    });
    return rows.map((r) => r.userName).filter((n): n is string => typeof n === 'string' && n.length > 0);
  }

  /** side=req 返回原始请求体（GET 通常为空），side=resp（默认）返回原始响应体 */
  async rawBody(id: string, side: 'req' | 'resp' = 'resp'): Promise<{ buf: Buffer; contentType: string; binary: boolean; filename: string }> {
    const row = await this.findById(id);
    if (side === 'req') {
      const reqText = row.reqBody ?? '';
      const buf = Buffer.from(reqText, 'utf8');
      return {
        buf,
        contentType: row.reqContentType ?? 'text/plain; charset=utf-8',
        binary: false,
        filename: `traffic-req-${row.id}.txt`,
      };
    }
    const binary = row.bodyIsBinary;
    const buf = decodeStoredBody(row.respBody, binary);
    const ext = binary ? 'bin' : 'txt';
    return {
      buf,
      contentType: row.contentType ?? (binary ? 'application/octet-stream' : 'text/plain; charset=utf-8'),
      binary,
      filename: `traffic-${row.id}.${ext}`,
    };
  }

  async stats(rangeHours = 24, minSamples = MIN_SAMPLES_FOR_ERROR_RATE): Promise<StatsSnapshot> {
    const key = `${rangeHours}:${minSamples}`;
    const now = Date.now();
    if (this.statsCache && this.statsCache.key === key && now - this.statsCache.at < TrafficService.STATS_TTL_MS) {
      return this.statsCache.value;
    }
    // 单飞：TTL 到期瞬间多个 SSE 连接同时进来，只让一个去扫库
    if (this.statsLoading && this.statsLoading.key === key) return this.statsLoading.promise;
    const promise = this.computeStats(rangeHours, minSamples)
      .then((value) => {
        this.statsCache = { key, at: Date.now(), value };
        return value;
      })
      .finally(() => {
        if (this.statsLoading?.promise === promise) this.statsLoading = null;
      });
    this.statsLoading = { key, promise };
    return promise;
  }

  private async computeStats(rangeHours: number, minSamples: number): Promise<StatsSnapshot> {
    const from = new Date(Date.now() - rangeHours * 3600 * 1000);
    const logs = await this.prisma.trafficLog.findMany({
      where: { ts: { gte: from } },
      select: {
        ts: true,
        method: true,
        matchedRuleId: true,
        durationMs: true,
        status: true,
        path: true,
        scheme: true,
        host: true,
        reqSize: true,
        respSize: true,
      },
      orderBy: { ts: 'asc' },
    });

    const total = logs.length;
    const matched = logs.filter((l) => !!l.matchedRuleId).length;
    // 错误率只统计「有状态码」的样本：403 拦截等早期分支也带状态码，
    // 但个别历史记录可能 status=0，不能因为一条脏数据就否定全部样本。
    // 999=drop 封禁记录，不是服务端响应：按 F9.3 从错误率的分子与分母中一并排除。
    const withStatus = logs.filter((l) => l.status > 0 && l.status !== 999);
    const errors = withStatus.filter((l) => l.status >= 400).length;
    const avg = total ? logs.reduce((s, l) => s + l.durationMs, 0) / total : 0;

    // ---- v0.11.4 流量消耗：请求体 + 响应体（字节）----
    const bytesIn = logs.reduce((s, l) => s + (l.reqSize ?? 0), 0);
    const bytesOut = logs.reduce((s, l) => s + (l.respSize ?? 0), 0);

    // ---- 延迟分位：一次排序复用三个分位，O(n log n) ----
    const durations = logs.map((l) => l.durationMs).sort((a, b) => a - b);
    const p50 = round2(quantile(durations, 0.5));
    const p95 = round2(quantile(durations, 0.95));
    const p99 = round2(quantile(durations, 0.99));

    // ---- 状态码分布：999 单列 blocked，从 s5xx 拆出（F9.3）----
    const statusBuckets: StatusBuckets = { s2xx: 0, s3xx: 0, s4xx: 0, s5xx: 0, sBlocked: 0 };
    for (const l of logs) {
      if (l.status === 999) statusBuckets.sBlocked += 1;
      else if (l.status >= 200 && l.status < 300) statusBuckets.s2xx += 1;
      else if (l.status >= 300 && l.status < 400) statusBuckets.s3xx += 1;
      else if (l.status >= 400 && l.status < 500) statusBuckets.s4xx += 1;
      else if (l.status >= 500) statusBuckets.s5xx += 1;
      // 0 / 1xx 属于未完成态，不计入任何桶（errorRateReady 会一并标记为不可信）
    }

    // ---- 吞吐：窗口内平均每秒请求数 ----
    const seconds = Math.max(1, rangeHours * 3600);
    const reqPerSec = Math.round((total / seconds) * 1000) / 1000;


    // ---- 按小时分桶（内存聚合，数据量受 rangeHours 限制，够用且简单） ----
    const buckets = new Map<number, { hour: Date; total: number; matched: number; durations: number[]; bytesIn: number; bytesOut: number }>();
    for (let i = rangeHours - 1; i >= 0; i--) {
      const d = new Date(Date.now() - i * 3600 * 1000);
      d.setMinutes(0, 0, 0);
      buckets.set(d.getTime(), { hour: d, total: 0, matched: 0, durations: [], bytesIn: 0, bytesOut: 0 });
    }
    for (const l of logs) {
      const d = new Date(l.ts);
      d.setMinutes(0, 0, 0);
      const b = buckets.get(d.getTime());
      if (b) {
        b.total += 1;
        if (l.matchedRuleId) b.matched += 1;
        b.durations.push(l.durationMs);
        b.bytesIn += l.reqSize ?? 0;
        b.bytesOut += l.respSize ?? 0;
      }
    }

    const series = Array.from(buckets.values()).map((b) => ({ hour: b.hour, total: b.total, matched: b.matched }));
    // 最多 24 桶：rangeHours > 24 时只保留最近的 24 个小时
    const hourly: HourlyBucket[] = Array.from(buckets.values())
      .slice(-MAX_HOURLY_BUCKETS)
      .map((b) => {
        const sorted = [...b.durations].sort((a, c) => a - c);
        return {
          hour: b.hour.toISOString(),
          total: b.total,
          matched: b.matched,
          p95: round2(quantile(sorted, 0.95)),
          bytesIn: b.bytesIn,
          bytesOut: b.bytesOut,
        };
      });

    // Top 路径按「完整路由」聚合：http(s)://host[:port]/path。
    // 同一 /api 在 a.com 与 b.com 下是两条路由，不再被合并成一条裸路径。
    // 历史行缺 scheme/host 时 formatRoute 退化为裸路径（无法凭空恢复域名）。
    const pathCount = new Map<string, { path: string; route: string; count: number }>();
    const methodCount = new Map<string, number>();
    const statusCount = new Map<number, number>();
    const ruleCount = new Map<string, number>();
    for (const l of logs) {
      const route = formatRoute(l.scheme === 'https' ? 'https' : 'http', l.host ?? '', l.path);
      const entry = pathCount.get(route);
      if (entry) entry.count += 1;
      else pathCount.set(route, { path: l.path, route, count: 1 });
      const m = String(l.method ?? '').toUpperCase() || 'UNKNOWN';
      methodCount.set(m, (methodCount.get(m) ?? 0) + 1);
      // status=0 是未完成态（客户端中断等），不参与状态码分布，避免出现「0 码」桶
      if (l.status > 0) statusCount.set(l.status, (statusCount.get(l.status) ?? 0) + 1);
      if (l.matchedRuleId) ruleCount.set(l.matchedRuleId, (ruleCount.get(l.matchedRuleId) ?? 0) + 1);
    }
    const topPaths = Array.from(pathCount.values())
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    const byMethod = Array.from(methodCount.entries())
      .map(([method, count]) => ({ method, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8);
    const byStatus = Array.from(statusCount.entries())
      .map(([status, count]) => ({ status, count }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 10);

    // 规则名一次批量取回：日志只存 matchedRuleId，直接 join 会让排行变成裸 id
    const ranked = Array.from(ruleCount.entries())
      .sort((a, b) => b[1] - a[1])
      .slice(0, 10);
    const nameMap = new Map<string, string>();
    if (ranked.length > 0) {
      const found = await this.prisma.rule.findMany({
        where: { id: { in: ranked.map(([id]) => id) } },
        select: { id: true, name: true },
      });
      for (const r of found) nameMap.set(r.id, r.name);
    }
    const topRules = ranked.map(([ruleId, count]) => ({ ruleId, name: nameMap.get(ruleId) ?? '', count }));

    return {
      rangeHours,
      total,
      matched,
      avgDurationMs: Math.round(avg * 100) / 100,
      // 样本不足时错误率按 0 展示，并由 errorRateReady=false 告知前端显示「样本不足」；
      // 判断基准是「有状态码的样本数」，避免个别 status=0 的历史记录永久拖垮整个窗口
      errorRate: withStatus.length >= minSamples ? Math.round((errors / withStatus.length) * 10000) / 10000 : 0,
      errorRateReady: withStatus.length >= minSamples,
      p50,
      p95,
      p99,
      reqPerSec,
      bytesIn,
      bytesOut,
      bytesTotal: bytesIn + bytesOut,
      statusBuckets,
      series,
      hourly,
      topPaths,
      byMethod,
      byStatus,
      topRules,
    };
  }

  /* ------------------------------ v1 增量：清空 / 导出 ------------------------------ */

  /** 清空范围：all=全部；否则必须是 before 时间点（避免误删） */
  private clearWhere(command: ClearTrafficCommand): Prisma.TrafficLogWhereInput {
    if (command.all === true) return {};
    const raw = command.before;
    const before = raw instanceof Date ? raw : new Date(String(raw ?? ''));
    if (!Number.isFinite(before.getTime())) {
      throw new BadRequestException({ status: 400, msg: '请指定 all=true 或合法的 before 时间点', data: null });
    }
    return { ts: { lt: before } };
  }

  /** 二次确认前的影响条数；clear_body 模式只统计真正有响应体的记录 */
  async countToClear(command: ClearTrafficCommand): Promise<number> {
    const mode = normalizeClearMode(command.mode);
    const where = this.clearWhere(command);
    if (mode === 'clear_body') where.respBody = { not: null };
    return this.prisma.trafficLog.count({ where });
  }

  /**
   * 清空历史响应。
   * - delete：物理删除记录（含头/状态/耗时）；
   * - clear_body：仅把 respBody 置空，保留头、状态、耗时，便于继续排障。
   */
  async clear(command: ClearTrafficCommand): Promise<ClearResultView> {
    const mode = normalizeClearMode(command.mode);
    const where = this.clearWhere(command);
    if (mode === 'clear_body') {
      const result = await this.prisma.trafficLog.updateMany({
        where: { ...where, respBody: { not: null } },
        data: { respBody: null },
      });
      return { count: result.count, mode };
    }
    const result = await this.prisma.trafficLog.deleteMany({ where });
    await this.reclaimDisk(result.count);
    return { count: result.count, mode };
  }

  /**
   * 清空全部统计数据（stats.clearAll quickfix）：逐表 deleteMany 并返回行数明细。
   * 白名单表才允许清；Rule/RuleGroup/Site/AppConfig 等配置数据绝不动。
   * 规则匹配/执行计数归零 + 内存增量丢弃由 resolver 协同 RuleStatsService.resetAll()。
   */
  async clearAllStats(options: { bannedIps: boolean; bannedDevices: boolean; auditLogs: boolean; crawlerMarks: boolean }): Promise<Record<string, number>> {
    const detail: Record<string, number> = {};
    // 固定清空的运行时/统计表
    detail.sessions = await this.prisma.session.deleteMany().then((r) => r.count);
    detail.trafficLogs = await this.prisma.trafficLog.deleteMany().then((r) => r.count);
    await this.reclaimDisk(detail.trafficLogs);
    detail.deviceIdentities = await this.prisma.deviceIdentity.deleteMany().then((r) => r.count);
    detail.ipMeta = await this.prisma.ipMeta.deleteMany().then((r) => r.count);
    detail.authAttempts = await this.prisma.authAttempt.deleteMany().then((r) => r.count);
    // 可选（默认不清）：封禁名单 / 审计留痕 / 爬虫路径标记
    if (options.bannedIps) detail.bannedIps = await this.prisma.bannedIp.deleteMany().then((r) => r.count);
    if (options.bannedDevices) detail.bannedDevices = await this.prisma.bannedDevice.deleteMany().then((r) => r.count);
    if (options.auditLogs) detail.auditLogs = await this.prisma.auditLog.deleteMany().then((r) => r.count);
    if (options.crawlerMarks) detail.crawlerPathMarks = await this.prisma.crawlerPathMark.deleteMany().then((r) => r.count);
    // 规则匹配/执行双口径计数归零
    const rules = await this.prisma.rule.updateMany({ data: { matchCount: 0, execCount: 0, lastMatchAt: null } });
    detail.ruleCountersReset = rules.count;
    return detail;
  }

  /**
   * 按筛选条件导出响应 JSON（上限 500 条，避免大详情拖垮内存）。
   * 敏感头（authorization/cookie/token 等）用 <redacted> 占位。
   */
  async exportResponses(filter: TrafficFilter): Promise<string> {
    const rows = await this.prisma.trafficLog.findMany({
      where: this.buildWhere(filter),
      orderBy: { ts: 'desc' },
      take: 500,
    });
    const items = rows.map((row) => ({
      id: row.id,
      ts: row.ts.toISOString(),
      method: row.method,
      path: row.path,
      status: row.status,
      durationMs: row.durationMs,
      contentType: row.contentType,
      reqHeaders: redactHeadersForExport(row.reqHeaders),
      respHeaders: redactHeadersForExport(row.respHeaders),
      reqBody: row.reqBody,
      respBody: row.respBody,
      bodyIsBinary: row.bodyIsBinary,
      matchedRuleId: row.matchedRuleId,
      userName: row.userName,
    }));
    return JSON.stringify(
      { version: 1, exportedAt: new Date().toISOString(), count: items.length, items },
      null,
      2,
    );
  }
}
