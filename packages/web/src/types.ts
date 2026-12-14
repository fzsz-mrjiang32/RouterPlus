/** 全局共享的数据结构（与 GraphQL schema 对齐，字段可为空的都用 | null）。 */

import type { UiDensity } from './composables/useUiDensity';

/** 一条流量记录（GraphQL `TrafficLog`） */
export interface TrafficRow {
  id: string;
  ts: string;
  method: string;
  path: string;
  /** 入站协议（v2.0.0-a2；历史行可能为 null） */
  scheme?: string | null;
  /** 入站 Host 头原值，可能含端口（v2.0.0-a2；历史行可能为 null） */
  host?: string | null;
  query: string | null;
  reqHeaders: string;
  reqBody: string | null;
  status: number;
  respHeaders: string;
  respBody: string | null;
  /** v2.0.0-a3 源站侧真实请求/响应（与客户端侧分开；null=未记录，前端隐藏该块） */
  origReqHeaders?: string | null;
  origReqBody?: string | null;
  origRespHeaders?: string | null;
  origRespBody?: string | null;
  durationMs: number;
  matchedRuleId: string | null;
  /** 命中规则名称（后端按 id 解析，规则已删时为 id） */
  matchedRuleName: string | null;
  /**
   * 地址匹配到的全部规则 + 执行状态（JSON 字符串）。
   * 后端返回数组的序列化结果，用 parseRuleTrace 解析。
   */
  matchedRules?: string | null;
  upstreamUrl: string | null;
  contentType: string | null;
  bodyIsBinary: boolean;
  timingRuleMs: number | null;
  timingUpstreamMs: number | null;
  timingBodyMs: number | null;
  reqSize: number | null;
  respSize: number | null;
  errorType: string | null;
  errorMessage: string | null;
  clientIp: string | null;
  /** 客户端 IP 归属地文本（内网为「内网」） */
  clientIpGeo: string | null;
  upstreamIp: string | null;
  upstreamPort: number | null;
  /** 本机监听 IP（v0.9.5 链路卡；null = 未记录） */
  listenIp?: string | null;
  /** 本机监听端口（v0.9.5 链路卡；null = 未记录） */
  listenPort?: number | null;
  /** 本机实际出口 IP（v0.9.5 链路卡；null = 未探测/历史记录） */
  egressIp?: string | null;
  /** 本机出口 IP 归属（v0.9.5 链路卡） */
  egressIpGeo?: string | null;
  /** 上游解析 IP 归属（v0.9.5 链路卡；历史记录为空串） */
  upstreamIpGeo?: string | null;
  httpVersion: string | null;
  tlsVersion: string | null;
  timingDnsMs: number | null;
  timingTcpMs: number | null;
  timingTlsMs: number | null;
  timingTtfbMs: number | null;
  timingDownloadMs: number | null;
  reqContentType: string | null;
  userName: string | null;
  accountKey: string | null;
  deviceKey?: string | null;
  tokenHash: string | null;
  siteName?: string | null;
  siteId?: string | null;
  kind: string | null;
  /** F10.9：本次请求提取到的业务设备号（JSON 数组文本，≤5 个） */
  deviceIds?: string | null;
  /** F10.15：入站 TLS 握手耗时（ms）；仅 HTTPS 且网关已打点时有值 */
  timingInboundTlsMs?: number | null;
  /** v0.11.8：上游复用了 keep-alive 连接；为 true 时 dns/tcp/tls 三列为 0 不代表握手耗时 */
  connectionReused?: boolean | null;
  /** F10.19：地址匹配到的规则 id 全集（JSON 数组文本）；执行子集见 matchedRules */
  hitRuleIds?: string | null;
  /** F10.22：WAF 访问控制命中说明（JSON 文本 {list,kind,ruleId,method,action,...}） */
  wafHit?: string | null;
  /**
   * v0.11.7：拦截原因（JSON 文本；仅被拦截的行有值）。
   * 结构见 utils/block-reason.ts：{ source, method, reason, ruleId, ruleName, waf, expiresAt, active, note }
   */
  blockReason?: string | null;
  /** 以下四项由后端 @ResolveField 实时计算；列表未请求时为 undefined */
  crawlerScore?: number;
  crawlerLabel?: string;
  crawlerHits?: string;
  crawlerManualFlag?: boolean;
}

/** 代理规则（GraphQL `Rule`） */
export interface Rule {
  id: string;
  name: string;
  enabled: boolean;
  priority: number;
  matchMethod: string | null;
  matchPath: string;
  action: string;
  mockStatus: number | null;
  mockBody: string | null;
  rewritePatch: string | null;
  rewriteJsonPatch: string | null;
  rewriteReqBody: string | null;
  delayMs: number | null;
  note: string | null;
  /** 作用域：JSON 数组存 siteId；'[]' 表示全局 */
  scopeSiteIds: string | null;
  rewriteMode: string;
  rewriteResHeaders: string | null;
  rewriteReqHeaders: string | null;
  rewriteSteps: string | null;
  rewriteVariables: string | null;
  ruleGroupId: string | null;
  userGroupScope: string;
  /** drop 动作的断开方式：silent=直接销毁｜reset=RST 复位后关闭 */
  dropMode: string;
  /** redirect 动作的目标，支持 {{path}} {{query}} {{host}} 模板 */
  redirectTo: string | null;
  /** redirect 动作状态码，仅 301/302/307/308 */
  redirectStatus: number;
  /** 覆盖上游响应码，null=不覆盖 */
  overrideStatus: number | null;
  /** 触发条件 DSL JSON 文本，''=恒真 */
  condition: string;
  /** 响应文件资产名（rule-assets 目录下由服务端生成） */
  responseFile: string | null;
  /** 响应文件声明的 content-type（smartContentType=false 时生效） */
  responseFileType: string | null;
  /** 是否按扩展名智能推断 content-type */
  smartContentType: boolean;
  /** F10.17：透传模式 inherit=走站点配置｜url=转发到指定上游 */
  passthroughMode?: string;
  /** F10.17：透传目标 URL（passthroughMode=url 时有效） */
  passthroughUrl?: string;
  /** F10.17：路径处理 inherit=原样｜prefix=去掉前缀｜custom=整段替换｜fixed=固定路径 */
  passthroughPathMode?: string;
  /** F10.17：pathMode=prefix 时要剥掉的前缀 */
  passthroughPathPrefix?: string;
  /** F10.19：条件评估命中次数（双口径之一，由 RuleStatsService 聚合） */
  matchCount?: number;
  /** F10.19：实际执行次数 */
  execCount?: number;
  /** F10.19：最近一次命中时间 */
  lastMatchAt?: string | null;
}

/** 规则组（T04 扩展：描述 / 颜色 / 组内默认参数 A 组 8 项） */
export interface RuleGroup {
  id: string;
  name: string;
  description: string;
  color: string;
  /** JSON 文本，白名单字段见 DEFAULT_PARAM_FIELDS */
  defaultParams: string;
  /** F10.16：组优先级（数字越小越靠前，组级先于组内规则） */
  priority?: number;
  /** F10.19：组内规则 matchCount 求和 */
  matchCountSum?: number;
  /** F10.19：组内规则 execCount 求和 */
  execCountSum?: number;
  createdAt: string;
}

/** 新建/编辑规则组入参（GraphQL RuleGroupInput） */
export interface RuleGroupInput {
  name: string;
  description?: string;
  color?: string;
  defaultParams?: string;
}

/** 用户组 */
export interface UserGroup {
  id: string;
  name: string;
  createdAt: string;
}

/** 批量操作结果 */
export interface BatchResult {
  count: number;
}

/** 导出结果（JSON 文本） */
export interface ExportResult {
  json: string;
}

/** 踢人结果 */
export interface KickResult {
  id: string;
  ok: boolean;
  reason: string | null;
}

/** IP 黑名单条目 */
export interface BannedIp {
  id: string;
  ip: string;
  reason: string | null;
  createdAt: string;
  expiresAt: string | null;
}

/** 审计日志 */
export interface AuditLog {
  id: string;
  action: string;
  target: string | null;
  operator: string;
  sourceIp: string | null;
  /** 来源 IP 归属（国家/省/市） */
  geo: string;
  detail: string;
  createdAt: string;
}

/** 版本信息 */
export interface VersionInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  changelog: string;
  checkedAt: string | null;
  /** 本次检查使用的更新源；null = 未配置（在线更新关闭） */
  source?: string | null;
  /** 第2条：整型版本号，OTA 判据 */
  currentCode: number;
  latestCode?: number | null;
}

/** v2.0.0-a5：OTA 更新源预设 + 实时延迟 */
export interface OtaSource {
  id: string;
  label: string;
  baseUrl: string;
  accelerated: boolean;
  /** 探测延迟（ms）；-1 = 不可达 */
  latencyMs: number;
  reachable: boolean;
}

/** 许可证信息（GraphQL `LicenseInfo`，关于页展示） */
export interface LicenseInfo {
  /** SPDX 标识，如 GPL-3.0-or-later */
  spdx: string;
  /** 人类可读名称 */
  name: string;
  /** 版权声明行 */
  copyright: string;
  /** 许可证官方地址 */
  url: string;
  /** LICENSE 全文；null = 读不到文件，前端只显示元信息 */
  text: string | null;
}

/** 设备会话（GraphQL `Session`） */
export interface SessionRow {
  id: string;
  accountKey: string;
  userName: string | null;
  deviceKey: string | null;
  source: string;
  token: string | null;
  lastSeenAt: string;
  active: boolean;
  banned: boolean;
  banReason: string | null;
  userGroupId: string | null;
}

/** 24 小时统计（GraphQL `Stats`） */
export interface StatsBucket {
  hour: string;
  total: number;
  matched: number;
}

/** 状态码分布（2xx / 3xx / 4xx / 5xx / blocked 计数；999 单列不计入 5xx） */
export interface StatusBuckets {
  s2xx: number;
  s3xx: number;
  s4xx: number;
  s5xx: number;
  sBlocked: number;
}

/** 按小时明细（hour 为 ISO 字符串） */
export interface HourlyBucket {
  hour: string;
  total: number;
  matched: number;
  p95: number;
  /** v0.11.6 按小时流量消耗（字节）：请求体 / 响应体 */
  bytesIn: number;
  bytesOut: number;
}

export interface Stats {
  total: number;
  matched: number;
  avgDurationMs: number;
  errorRate: number;
  /** 样本是否足够；false 时前端应显示「样本不足」 */
  errorRateReady: boolean;
  rangeHours: number;
  /** 延迟分位（ms） */
  p50: number;
  p95: number;
  p99: number;
  /** 平均吞吐（请求数 / 秒） */
  reqPerSec: number;
  /** v0.11.4 流量消耗（字节）：请求体 / 响应体 / 合计 */
  bytesIn: number;
  bytesOut: number;
  bytesTotal: number;
  statusBuckets: StatusBuckets;
  /** 请求方法分布（最多 8 项） */
  byMethod: Array<{ method: string; count: number }>;
  /** 状态码精确分布（最多 10 项） */
  byStatus: Array<{ status: number; count: number }>;
  /** 命中规则排行（最多 10 项；name 为空表示规则已删） */
  topRules: Array<{ ruleId: string; name: string; count: number }>;
  series: StatsBucket[];
  /** 按小时明细，最多 24 桶 */
  hourly: HourlyBucket[];
  /** Top 路径：path=裸路径（筛选用），route=统一表示 http(s)://host[:port]/path（展示用） */
  topPaths: Array<{ path: string; route: string; count: number }>;
}

/** 数据库大小（设置 → 统计） */
export interface DbSizeRow {
  name: string;
  label: string;
  bytes: number;
  rows: number;
}

export interface DbSizeInfo {
  totalBytes: number;
  rows: DbSizeRow[];
  otherBytes: number;
  file: string;
}

/** 流量筛选条件 */
export interface TrafficFilter {
  /** v0.11.7：按流量 ID 精确筛选 */
  id?: string;
  path?: string;
  userName?: string;
  userNames?: string[];
  method?: string;
  kind?: string;
  /** 封禁访问：only=只看 / all=全部（默认）/ hide=隐藏 */
  banned?: string;
  status?: number;
  /** F9.4：状态码范围语法（5xx / 2xx / 500-599），非法值后端忽略 */
  statusPattern?: string;
  /** F9.4：模糊搜索字段白名单（path/userName/deviceKey/reqBody/respBody/sourceIp/ipLocation） */
  fuzzyFields?: string[];
  /** F9.4：模糊搜索文本；仅当 fuzzyFields 非空时生效 */
  fuzzyText?: string;
  deviceKey?: string;
  deviceKeys?: string[];
  /** F10.9：业务设备号筛选（deviceIds 数组 OR 旧 deviceKey 轴） */
  deviceId?: string;
  /** v0.11.7：来源 IP（contains） */
  clientIp?: string;
  /** v0.11.7：站点名（contains） */
  siteName?: string;
  /** F10.9：用户（accountKey）筛选，ID 优先 + IP 推测回退 userName */
  userId?: string;
  /** F10.19：命中规则筛选（服务端带引号 contains） */
  hitRuleId?: string;
  from?: string;
  to?: string;
  limit?: number;
  offset?: number;
}

/** 流量分页结果 */
export interface TrafficPage {
  total: number;
  hasMore: boolean;
  items: TrafficRow[];
  /** F10.9：本页命中的身份匹配口径（deviceId / deviceId+ip / userName），由服务端推导 */
  matchMode?: string | null;
}

/** 同路径历史（单点回溯） */
export interface TrafficNear {
  anchorIndex: number;
  items: TrafficRow[];
}

/** 重放请求体（POST /replay） */
export interface ReplayInput {
  trafficId?: string;
  method?: string;
  path?: string;
  query?: string;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: boolean;
}

/** 重放结果（POST /replay 响应） */
export interface ReplayResult {
  status: number;
  headers: Record<string, string>;
  body: string;
  bodyBase64: string | null;
  isBinary: boolean;
  durationMs: number;
  timing: {
    dnsMs: number;
    tcpMs: number;
    tlsMs: number;
    ttfbMs: number;
    downloadMs: number;
    totalMs: number;
  };
  upstreamUrl: string;
}

/** 转发站点（GraphQL `Site`） */
export interface Site {
  id: string;
  name: string;
  enabled: boolean;
  listenPort: number;
  tlsPort: number;
  /** both | http | https | legacy */
  protocols: string;
  /** v0.10.0：多端口绑定 JSON 文本；空=回退旧字段 */
  portBindings?: string | null;
  serverNames: string;
  /** 入站路径前缀，如 /fzsz */
  sourcePath: string;
  tls: boolean;
  certificateId: string | null;
  targetScheme: string;
  targetHost: string;
  targetPort: number;
  targetPath: string;
  preserveHost: boolean;
  identityModuleId: string | null;
  extraHeaders: string;
  isConsole: boolean;
  /** 网络选项：拦截常见漏洞探测（.git/.env/wp-admin 等） */
  blockExploits: boolean;
  /** 网络选项：拒绝 WebSocket 升级 */
  blockWebsocket: boolean;
  /** 网络选项：HTTP/2（已保存，当前运行时未启用） */
  http2: boolean;
  /** 网络选项：响应缓存 */
  cacheEnabled: boolean;
  /** 响应缓存 TTL（秒） */
  cacheTtl: number;
  orderNo: number;
  note: string | null;
  publicUrls: string[];
  upstream: string;
  createdAt: string;
  updatedAt: string;
}

/** 证书详情（PEM 解析结果，解析失败时解析字段为空串） */
export interface CertificateDetail {
  id: string;
  domain: string;
  altNames: string;
  provider: string;
  challenge: string;
  status: string;
  keyType: string;
  autoRenew: boolean;
  hasKey: boolean;
  expiresAt: string | null;
  daysLeft: number | null;
  lastError: string | null;
  subject: string;
  issuer: string;
  serialNumber: string;
  signatureAlgorithm: string;
  validFrom: string;
  validTo: string;
  subjectAltNames: string;
  publicKey: string;
  chainCount: number;
}

/** TLS 证书 */
export interface CertificateRow {
  id: string;
  domain: string;
  altNames: string;
  provider: string;
  challenge: string;
  status: string;
  expiresAt: string | null;
  lastError: string | null;
  dnsAccountId: string | null;
  /** 私钥类型：ec-256 | ec-384 | rsa-2048 */
  keyType: string;
  autoRenew: boolean;
  hasKey: boolean;
  daysLeft: number | null;
  note: string | null;
  createdAt: string;
}

/** Cloudflare 账号 */
export interface DnsAccount {
  id: string;
  name: string;
  provider: string;
  apiTokenMasked: string;
  zoneId: string;
  autoDns: boolean;
  publicIp: string;
  note: string | null;
  createdAt: string;
}

/** 身份模块 */
export interface IdentityModule {
  id: string;
  name: string;
  kind: string;
  config: string;
  enabled: boolean;
  note: string | null;
  siteIds: string[];
  createdAt: string;
}

/** 插件 */
export interface PluginInfo {
  id: string;
  name: string;
  version: string;
  enabled: boolean;
  config: string;
  /** 配置表单定义（JSON 数组字符串） */
  configSchema?: string;
  note: string | null;
  capabilities: string[];
  description: string | null;
  /** v0.11.6：true=内嵌实现随包分发；false=外部协议插件（当前仅 boeyu） */
  builtin: boolean;
  /** v0.11.6：该插件注册的内核切点 */
  hooks: string[];
  /** v0.11.6：该插件订阅的事件 */
  listens: string[];
}

/** v0.11.6：插件内核可观测快照（pluginKernel 查询返回的 JSON） */
export interface PluginKernelSnapshot {
  ready: boolean;
  builtin: number;
  external: number;
  hookPoints: string[];
  /** 第4条：当前装配模块提供的能力 */
  capabilities?: string[];
  /** 全部已知能力（用于展示已装配/未装配） */
  allCapabilities?: string[];
  hooks: Array<{ point: string; plugins: string[] }>;
  events: Array<{ event: string; subscribers: string[] }>;
  recent: Array<{ name: string; payload: Record<string, unknown>; at: number }>;
  metrics: Record<string, number>;
}

/** 端口管理一行（声明 + 运行时状态） */
export interface GatewayPortRow {
  id: string;
  port: number;
  tls: boolean;
  enabled: boolean;
  note: string | null;
  listening: boolean;
  sites: number;
  console: boolean;
  error: string | null;
  source: 'declared' | 'site' | 'console';
}

/** 端口状态 */
export interface PortStatus {
  port: number;
  tls: boolean;
  sites: number;
  console: boolean;
  listening: boolean;
  error: string | null;
  /** 入站协议：http | socks5 | transparent（v2.0.0-a14） */
  protocol?: string | null;
  note?: string | null;
  declared?: boolean;
}

/* ---------------------------- 可视化改写（rewrite tools） ---------------------------- */

/** 规则最近一次命中的 JSON 响应样例 */
export interface JsonSample {
  ok: boolean;
  body: string | null;
  contentType: string | null;
  capturedAt: string | null;
  trafficId: string | null;
}

/** 单步改写生成结果：step 可直接贴进 rewriteSteps */
export interface StepPreview {
  ok: boolean;
  step: string | null;
  patched: string | null;
  error: string | null;
}

/** 整组改写预览：before / after 为 JSON 文本 */
export interface RewritePreview {
  ok: boolean;
  before: string | null;
  after: string | null;
  stepsApplied: number | null;
  error: string | null;
}

/** 生成改写步骤的入参（与 GraphQL JsonStepInput 对齐） */
export interface GenerateStepInput {
  jsonSample: string;
  path: string;
  /** literal=按字面量写入｜type-preserve=按样例原类型转换 */
  valueMode: 'literal' | 'type-preserve';
  value: string;
}

/* ---------------------------- 规则响应文件上传 ---------------------------- */

/** POST /rule-asset/upload 的返回 */
export interface RuleAssetUploadResult {
  ok: boolean;
  name: string;
  size: number;
  contentType: string;
}

/* ---------------------------- WAF 预设组 ---------------------------- */

/** 一个 WAF 预设的启用状态（GraphQL WafPresetInfo） */
export interface WafPresetInfo {
  key: string;
  name: string;
  description: string;
  enabled: boolean;
  ruleCount: number;
}

/* ---------------------------- IP 身份 ---------------------------- */

/** 时间范围（与后端 range 参数一致） */
export type IpIdentityRange = '1h' | '24h' | '7d' | '30d';

/** IP 身份视图一行（GraphQL IpIdentity） */
export interface IpIdentityRow {
  ip: string;
  count: number;
  lastSeen: string;
  /** 归属地文本，未知为空串 */
  geo: string;
  userName: string | null;
  accountKey: string | null;
  banned: boolean;
  banExpiresAt: string | null;
  /** F9.2 批量标记/备注，未标记为 null */
  tag?: string | null;
  /** F9.2 白名单：命中封禁也放行 */
  whitelisted?: boolean;
  /** F10.9：绑定用户全集（按 lastSeen 新→旧），由服务端合并 */
  users?: IpUserBinding[];
}

/** F10.9：IP 绑定的单个用户（同一 IP 多用户场景） */
export interface IpUserBinding {
  userName: string | null;
  accountKey: string | null;
  /** 该 (ip, 用户) 组合最近一次出现时间 */
  lastSeen: string;
}

/** F10.3：IP 身份筛选条件（服务端过滤） */
export interface IpIdentityFilter {
  ip?: string;
  tag?: string;
  banned?: boolean;
  whitelisted?: boolean;
  onlyBound?: boolean;
  /** 国家多选（F10.21）：geo 文本 startsWith（country 恒在首位）；geo='' 恒不匹配 */
  countries?: string[];
  /** 省/州级单选（F10.21）：与 countries 叠加 */
  region?: string;
}

/** F10.3：IP 身份排序（field: lastSeen | count | ip | tag） */
export interface IpIdentitySort {
  field: string;
  order?: 'asc' | 'desc';
}

/* ---------------------------- 设备身份（F10.9） ---------------------------- */

/** 设备身份（GraphQL DeviceIdentity，聚合由 DeviceIdentityService 维护） */
export interface DeviceIdentity {
  id: string;
  deviceId: string;
  firstSeenAt: string;
  lastSeenAt: string;
  hitCount: number;
  /** JSON 数组文本：出现过的 clientIp（≤50） */
  ips: string;
  /** JSON 数组文本：绑定用户 [{accountKey,userName,deviceKey,firstAt,lastAt}]（≤20） */
  users: string;
  lastGeo: string;
}

/** F10.6：规则 dry-run 结果 */
export interface RuleDryRunResult {
  /** 样本窗口内的请求总数 */
  total: number;
  /** 命中任意规则的样本数 */
  matchedCount: number;
  /** 命中的规则 id 去重集合 */
  matchedIds: string[];
  /** 样本列表（TrafficLog 投影） */
  samples: TrafficRow[];
}

/** F10.6：规则 dry-run 入参 */
export interface RuleDryRunInput {
  path?: string;
  clientIp?: string;
  userName?: string;
  deviceId?: string;
  windowHours?: number;
  limit?: number;
}

/* ---------------------------- DNS（Cloudflare） ---------------------------- */

export interface DnsZone {
  id: string;
  name: string;
  status: string;
}

export interface DnsRecord {
  id: string;
  type: string;
  name: string;
  content: string;
  /** 1 = Auto */
  ttl: number;
  proxied: boolean;
  modifiedOn: string | null;
}

export interface DnsRecordInput {
  id?: string | null;
  type: string;
  name: string;
  content: string;
  ttl?: number;
  proxied?: boolean;
}

/* ---------------------------- 流量详情 v1（T03） ---------------------------- */

/** 一条 HTTP 头（数组值在展示层合并为逗号串） */
export interface HeaderPair {
  key: string;
  value: string;
}

/** 爬虫单维度命中依据 */
export interface CrawlerDimensionHit {
  hit: boolean;
  evidence: string;
}

/** 请求侧三维明细（原 v0.8 三维归并进 request；字段可缺失，前端按兼容镜像回退） */
export interface CrawlerRequestHits {
  path?: CrawlerDimensionHit;
  header?: CrawlerDimensionHit;
  cors?: CrawlerDimensionHit;
}

/**
 * 爬虫七维命中明细（crawlerHits 的 JSON 结构）。
 * response(40)/body(15)/request(20)/ua(10)/behavior(8)/ipRange(4)/geo(3) 合计 100。
 * 顶层 path/header/cors 为 v0.8 兼容镜像（旧数据只有三维时回退用）。
 */
export interface CrawlerHits {
  response?: CrawlerDimensionHit;
  body?: CrawlerDimensionHit;
  request?: CrawlerRequestHits;
  ua?: CrawlerDimensionHit;
  behavior?: CrawlerDimensionHit;
  ipRange?: CrawlerDimensionHit;
  geo?: CrawlerDimensionHit;
  /** v0.8 兼容镜像 = request.* */
  path?: CrawlerDimensionHit;
  header?: CrawlerDimensionHit;
  cors?: CrawlerDimensionHit;
}

/** 爬虫等级（后端 label 对外是 String，前端收窄为三档） */
export type CrawlerLabel = 'high' | 'medium' | 'low';

/** 手动标记的爬虫路径（GraphQL `CrawlerPathMark`） */
export interface CrawlerPathMark {
  id: string;
  path: string;
  /** exact / prefix（本期禁止 regex，防 ReDoS） */
  matchType: string;
  note: string | null;
  createdAt: string;
}

/** 一键托管 HTML 入参（GraphQL `HostHtmlInput`） */
export interface HostHtmlInput {
  filename: string;
  base64: string;
  /** 目标路径，不带前导 / */
  path: string;
  status?: number;
  overwrite?: boolean;
}

/* ---------------------------- 管理类页面（T04） ---------------------------- */

/** 应用配置（GraphQL Config，含 otaFullUrl 计算字段） */
export interface ConfigModel {
  upstreamBase: string;
  loginExpiredStatus: number | null;
  loginExpiredMessage: string | null;
  consolePath: string;
  consoleEnabled: boolean;
  consolePort: number;
  defaultProxy: boolean;
  theme: string;
  minErrorSamples: number;
  bannedDefaultMethod: string;
  /** 封禁范围：user=只封用户/设备（默认）/ userAndIp=连带封禁关联 IP */
  banScope: string;
  otaBaseUrl: string;
  otaShareCode: string;
  otaFullUrl: string;
  cookieSecure: boolean;
  corsOrigins: string;
  trustedProxies: string;
  /** G10：请求/响应体脱敏开关（默认关=明文落库；请求/响应头恒打码） */
  maskSensitiveBody: boolean;
  /** WAF 持久受信管理 IP 列表（F10.22，逗号分隔 IP/CIDR） */
  wafTrustedIps: string;
  /** deviceId 反查总开关（F10.27） */
  deviceLookupEnabled: boolean;
  /** 反查查询端点；空串=未配置 */
  deviceLookupUrl: string;
  /** 参数模板：{deviceId} 占位符替换 */
  deviceLookupParamTemplate: string;
  /** 反查协议（F12.3）：'ygk'=协议真对接（默认）；'generic'=既有模板逻辑 */
  deviceLookupProtocol: string;
  /** 响应字段映射 JSON 文本 */
  deviceLookupUserFields: string;
  /** F11.3：文件管理上传单文件上限（字节；1MB–80MB，设置-安全 可调） */
  maxUploadBytes: number;
  /** v0.10.4：移动端长按拖拽门限（毫秒；40–600，设置-外观 可调） */
  dragPressMs: number;
  /** RP++ 默认上游文件夹；空串=内置默认 */
  defaultUpstreamFolder: string;
  /** RP++ 未匹配站点规则（JSON 文本） */
  unmatchedSiteRule: string;
  /** v1.0.1 控件尺寸档位：compact / cozy / large */
  uiDensity: UiDensity;
  /** v2.0.0：是否使用预览版 Rust engine 数据面（默认关闭） */
  usePreviewEngine: boolean;
}

/** RP++ 静态页面 */
export interface Page {
  id: string;
  name: string;
  folderName: string;
  routePrefix: string;
  /** 绑定主机（逗号分隔，支持 *.example.com）；空=不限主机 */
  hosts: string;
  indexFile: string;
  enabled: boolean;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

/** RP++ Worker */
export interface Worker {
  id: string;
  name: string;
  script: string;
  route: string;
  /** 绑定主机（逗号分隔，支持 *.example.com）；空=不限主机 */
  hosts: string;
  enabled: boolean;
  execCount: number;
  lastRunAt: string | null;
  /** 脚本超时（毫秒），0=全局默认 */
  timeoutMs: number;
  note: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface WorkerRunResult {
  ok: boolean;
  result: string;
  logs: string[];
  error?: string | null;
  durationMs: number;
  /** mitmproxy 风格 flow 快照 JSON */
  flowJson?: string | null;
}

export interface ResourceUsage {
  cpuPercent: number;
  memUsedMb: number;
  memTotalMb: number;
  memPercent: number;
  loadAvg: number[];
  uptimeSeconds: number;
  platform: string;
  nodeVersion: string;
}

/* ---------------------------- v0.9.0 T07 增量类型 ---------------------------- */

/** WAF 访问控制黑白名单规则（F10.22） */
export interface WafAccessRule {
  id: string;
  list: 'whitelist' | 'blacklist';
  kind: 'cidr' | 'geo';
  pattern: string;
  country: string;
  region: string;
  method: string;
  note?: string | null;
  enabled: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface WafAccessRuleInput {
  list?: string;
  kind?: string;
  pattern?: string;
  country?: string;
  region?: string;
  method?: string;
  note?: string;
  enabled?: boolean;
}

export interface WafImportResult {
  imported: number;
  skipped: string[];
}

/** deviceId 反查结果（失败 ok=false 不 throw） */
export interface DeviceLookupResult {
  ok: boolean;
  message?: string | null;
  users: Array<{ userName?: string | null; accountKey?: string | null; name?: string | null; organName?: string | null }>;
}

/** v0.9.6：deviceId 反查真人 + 历史批量归集结果 */
export interface IdentityMergeResult {
  ok: boolean;
  message?: string | null;
  deviceId: string;
  accountKey?: string | null;
  userName?: string | null;
  encryptedToken?: string | null;
  matched: number;
}

export interface DeviceUserInput {
  userName?: string | null;
  accountKey?: string | null;
  name?: string | null;
  organName?: string | null;
}

/** 配置差异预览中的单字段（敏感值只给类别，不泄露明文） */
export interface ConfigDiffField {
  field: string;
  current: string;
  incoming: string;
  changed: boolean;
}

/** 配置差异预览（GraphQL ConfigDiff） */
export interface ConfigDiff {
  version: string;
  exportedAt: string;
  changes: ConfigDiffField[];
}

/** 清空历史响应入参：before / all 二选一，mode=delete|clear_body */
export interface ClearTrafficInput {
  mode: 'delete' | 'clear_body';
  before?: string | null;
  all?: boolean;
}

/** 清空结果 */
export interface ClearResult {
  count: number;
  mode: string;
}

/** 文件管理列表项（REST /managed-files） */
export interface ManagedFile {
  id: string;
  assetName: string;
  originalName: string;
  contentType: string;
  size: number;
  uploadedAt: string;
  note: string | null;
  /** 归属文件夹（F11.4）；null = 根目录 */
  folderId: string | null;
  /** 上传通道（v0.9.5）：files = 文件管理；ruleAssets = 规则响应资产 */
  scope: string;
  /** 引用该文件的规则名（含 id） */
  referencedBy: string[];
}

/** 托管文件夹（F11.4 新建文件夹） */
export interface ManagedFolder {
  id: string;
  name: string;
  /** 文件夹内文件数 */
  fileCount: number;
  createdAt: string;
}

/** 文件权限信息（F11.4 只读查看） */
export interface ManagedFileStat {
  size: number;
  /** 八进制权限位，如 '644' */
  mode: string;
  uid: number;
  gid: number;
  createdAt: string;
  modifiedAt: string;
  accessedAt: string;
}

/** POST /managed-files/upload 返回 */
export interface ManagedFileUploadResult {
  ok: boolean;
  name: string;
  size: number;
  contentType: string;
}

/** DELETE /managed-files/:name 返回 */
export interface ManagedFileDeleteResult {
  ok: boolean;
  referenced: boolean;
}

// ---------- 策略编辑器（F13） ----------

/** 策略字段类型（与后端 strategy-schema 对齐） */
export type StrategyFieldType = 'string' | 'int' | 'long' | 'bool' | 'string[]' | 'object' | 'object[]';

export interface StrategyFieldDef {
  key: string;
  label: string;
  type: StrategyFieldType;
  fallback?: unknown;
  hint?: string;
  fields?: StrategyFieldDef[];
  options?: string[];
  aliases?: string[];
}

export interface StrategyFieldGroup {
  key: string;
  label: string;
  hint: string;
  fields: StrategyFieldDef[];
}

export interface StrategyComponentMeta {
  id: number;
  appId: string;
  appName: string;
  label: string;
}

export interface StrategyCatalog {
  groups: StrategyFieldGroup[];
  misc: StrategyFieldDef[];
  components: StrategyComponentMeta[];
  topLevelKeys: string[];
  deviceInterface: {
    count: number;
    idMin: number;
    idMax: number;
    groups: Array<{ key: string; label: string; switches: Array<{ id: number; label: string }> }>;
  };
  preference: {
    count: number;
    groups: Array<{
      key: string;
      label: string;
      fields: Array<{ key: string; label: string; type: string }>;
    }>;
    nestedObjects: Record<string, string[]>;
    mapFields: readonly string[];
    listFields: readonly string[];
    nullableBoolFields: readonly string[];
  };
  componentModes: Array<{ value: string; label: string }>;
  componentApps: Array<{ appName: string; appId: string; items: StrategyComponentMeta[] }>;
  originalInterfaceHint: string;
}

/** 反查设备归属（v0.9.8）：token 不落前端，只保留身份展示字段 */
export interface StrategyLookupResult {
  ok: boolean;
  message: string | null;
  identities: Array<{
    accountKey: string;
    displayName: string | null;
    name: string | null;
    organName: string | null;
  }>;
  deviceId: string;
  cached: boolean;
}

export interface StrategyIssue {
  level: string;
  path: string;
  message: string;
}

export interface StrategyParseResult {
  ok: boolean;
  hadEnvelope: boolean;
  policyJson: string;
  envelopeJson: string;
  issues: StrategyIssue[];
}

export interface StrategyGenerateResult {
  json: string;
  policyJson: string;
  changed: string[];
  notes: string[];
  issues: StrategyIssue[];
}

export interface StrategyChange {
  path: string;
  beforeJson: string;
  afterJson: string;
}

export interface StrategyDiffResult {
  ok: boolean;
  changes: StrategyChange[];
  issues: StrategyIssue[];
}

export interface StrategyTemplate {
  id: string;
  name: string;
  source: string;
  originalJson: string;
  draftJson: string;
  note?: string | null;
  createdAt: string;
  updatedAt: string;
}
