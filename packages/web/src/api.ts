import { hmacSha256Hex, randomNonce, sha256Hex } from './utils/hmac';
import { CONSOLE_BASE, withBase } from './base';
import type {
  BatchResult,
  ClearResult,
  ClearTrafficInput,
  ConfigDiff,
  DbSizeInfo,
  ConfigModel,
  DeviceIdentity,
  DeviceLookupResult,
  DeviceUserInput,
  DnsRecord,
  DnsRecordInput,
  DnsZone,
  ExportResult,
  GenerateStepInput,
  IpIdentityFilter,
  IpIdentityRange,
  IpIdentityRow,
  IpIdentitySort,
  CrawlerPathMark,
  HostHtmlInput,
  IdentityMergeResult,
  JsonSample,
  KickResult,
  ManagedFile,
  ManagedFileDeleteResult,
  ManagedFileStat,
  ManagedFileUploadResult,
  ManagedFolder,
  OtaSource,
  ReplayInput,
  ReplayResult,
  RewritePreview,
  Rule,
  RuleAssetUploadResult,
  RuleGroup,
  RuleGroupInput,
  StepPreview,
  StrategyCatalog,
  StrategyDiffResult,
  StrategyGenerateResult,
  StrategyLookupResult,
  StrategyParseResult,
  StrategyTemplate,
  TrafficFilter,
  TrafficNear,
  TrafficPage,
  TrafficRow,
  UnderAttackStatus,
  WafAccessRule,
  WafAccessRuleInput,
  WafImportResult,
} from './types';

/**
 * 兼容旧引用：时间 / 字节格式化工具仍可从 api.ts 导入
 * （实现放在 utils/time.ts，便于跨层复用）。
 */
export { formatBytes, formatMs, formatRelative, formatTime } from './utils/time';

export class ApiError extends Error {
  status: number;

  constructor(message: string, status = 0) {
    super(message);
    this.status = status;
  }
}

interface SessionHooks {
  /** 当前会话签名密钥（由 auth store 注入；其持久化在 sessionStorage） */
  getSignKey: () => string | null;
  /** 401 时清空登录态并跳登录页（同时清掉 sessionStorage 里的密钥） */
  onUnauthorized: () => void;
}

let hooks: SessionHooks = {
  getSignKey: () => null,
  onUnauthorized: () => undefined,
};

/**
 * 由 auth store 在初始化时注入。用 hook 而不是直接 import store，
 * 避免 api ⇄ store 的循环依赖。
 */
export function setSessionHooks(next: SessionHooks): void {
  hooks = next;
}

/** 豁免签名的路径（登录前没有 signKey；/raw 供浏览器直接下载） */
const HMAC_EXEMPT_PATHS: readonly string[] = ['/health', '/auth/login', '/raw'];

function isHmacExempt(pathname: string): boolean {
  // 去掉控制台前缀后再比对（服务端的豁免规则也是按去前缀后的路径判定）
  const p =
    CONSOLE_BASE && (pathname === CONSOLE_BASE || pathname.startsWith(`${CONSOLE_BASE}/`))
      ? pathname.slice(CONSOLE_BASE.length) || '/'
      : pathname;
  return HMAC_EXEMPT_PATHS.some((e) => p === e || p.startsWith(`${e}/`));
}

export interface AuthFetchOptions {
  /** 静默模式：401 不触发全局跳转（用于探测登录态） */
  silent?: boolean;
}

/**
 * 控制台统一请求入口。
 *
 * - 自动带 cookie（credentials: include）
 * - 若持有 signKey（store 内存态，刷新后来自 sessionStorage）且路径不在豁免列表，
 *   计算 HMAC 并追加三个头
 * - 401 时清空登录态与本地密钥并跳登录页（silent 除外）
 */
export async function authFetch(
  input: string,
  init: RequestInit = {},
  opts: AuthFetchOptions = {},
): Promise<Response> {
  // 控制台所有请求都带前缀（/_console），签名也用带前缀的完整路径
  const url = new URL(withBase(input), location.origin);
  const headers = new Headers(init.headers ?? {});
  const method = (init.method ?? 'GET').toUpperCase();
  const signKey = hooks.getSignKey();

  if (signKey && !isHmacExempt(url.pathname)) {
    const timestamp = String(Date.now());
    const nonce = randomNonce();
    // 只对字符串 body 签名；GraphQL / replay 都是序列化后的 JSON 字符串
    const rawBody = typeof init.body === 'string' ? init.body : '';
    const stringToSign = `${method}\n${url.pathname}\n${timestamp}\n${nonce}\n${sha256Hex(rawBody)}`;
    headers.set('x-timestamp', timestamp);
    headers.set('x-nonce', nonce);
    headers.set('x-signature', hmacSha256Hex(signKey, stringToSign));
  }

  const res = await fetch(`${url.pathname}${url.search}`, {
    credentials: 'include',
    ...init,
    method,
    headers,
  });

  if (res.status === 401 && !opts.silent && !isHmacExempt(url.pathname)) {
    hooks.onUnauthorized();
  }
  return res;
}

interface GraphQLResponse<T> {
  data?: T;
  errors?: Array<{ message: string; extensions?: { code?: string } }>;
}

/** 执行一次 GraphQL 查询 / 变更 */
export async function gql<T>(query: string, variables?: Record<string, unknown>): Promise<T> {
  const body = JSON.stringify({ query, variables });
  const res = await authFetch('/graphql', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body,
  });

  if (res.status === 401) throw new ApiError('unauthorized', 401);

  let json: GraphQLResponse<T>;
  try {
    json = (await res.json()) as GraphQLResponse<T>;
  } catch {
    throw new ApiError(`HTTP ${res.status}`, res.status);
  }

  if (json.errors?.length) {
    const code = json.errors[0].extensions?.code;
    if (code === 'UNAUTHENTICATED') hooks.onUnauthorized();
    throw new ApiError(json.errors[0].message, res.status);
  }
  if (!json.data) throw new ApiError(`HTTP ${res.status}`, res.status);
  return json.data;
}

/** 批量查询的一项：query 必须是 query（不支持 mutation 合批） */
export interface BatchQueryItem {
  query: string;
  variables?: Record<string, unknown>;
}

/** 按顶层逗号切分（GraphQL 变量定义里的 `[ID!]!` 不含逗号，简单实现足够） */
function splitTopLevel(text: string, sep: string): string[] {
  const out: string[] = [];
  let depth = 0;
  let buf = '';
  for (const ch of text) {
    if (ch === '(' || ch === '[' || ch === '{') depth += 1;
    if (ch === ')' || ch === ']' || ch === '}') depth -= 1;
    if (ch === sep && depth === 0) {
      out.push(buf);
      buf = '';
    } else {
      buf += ch;
    }
  }
  if (buf.trim()) out.push(buf);
  return out;
}

/**
 * 合并多个只读查询为一次 HTTP 请求。
 *
 * 为什么需要：控制台一屏往往要同时拉 stats / config / 列表，
 * 逐个 POST 会在弱网下串行排队（HTTP/1.1 同域 6 连接），首屏明显变慢。
 * 这里把每个查询的顶层字段加别名 `b0/b1/...`，变量统一加前缀后拼成一个
 * `query Batch(...)`，服务端一次解析执行，前端再按顺序拆回。
 *
 * 约束：只支持 query；每个 document 只能有一个顶层选择集（常规写法）；
 * 不改变各字段原有的参数与变量类型。
 */
export async function gqlBatch<T extends unknown[] = unknown[]>(items: BatchQueryItem[]): Promise<T> {
  if (items.length === 0) return [] as unknown as T;
  if (items.length === 1) {
    return [await gql(items[0].query, items[0].variables)] as unknown as T;
  }
  const defs: string[] = [];
  const fields: string[] = [];
  const vars: Record<string, unknown> = {};

  items.forEach((item, i) => {
    const q = item.query.trim();
    const brace = q.indexOf('{');
    if (brace < 0) throw new ApiError('批量查询格式不合法');
    const header = q.slice(0, brace);
    const body = q.slice(brace + 1, q.lastIndexOf('}'));
    let bodyText = body;
    const defMatch = header.match(/\(([\s\S]*)\)\s*$/);
    if (defMatch) {
      for (const raw of splitTopLevel(defMatch[1], ',')) {
        const m = raw.trim().match(/^\$(\w+)\s*:\s*([\s\S]+)$/);
        if (!m) continue;
        const [, name, type] = m;
        const alias = `b${i}_${name}`;
        defs.push(`$${alias}: ${type.trim()}`);
        bodyText = bodyText.replace(new RegExp(`\\$${name}\\b`, 'g'), `$${alias}`);
        vars[alias] = item.variables?.[name] ?? null;
      }
    }
    // 别名后必须直接跟字段：b0: ipIdentities(...) { ... }
    // 之前写成 b0: { ... } 是非法文档，会报 "Expected Name, found '{'"
    fields.push(`b${i}: ${bodyText.trim()}`);
  });

  const doc = `query Batch(${defs.join(', ')}) {\n${fields.join('\n')}\n}`;
  const data = await gql<Record<string, unknown>>(doc, vars);
  return items.map((_, i) => data[`b${i}`]) as unknown as T;
}

export interface LoginResponse {
  ok: boolean;
  expiresIn: number;
  signKey: string;
}

/**
 * 登录：返回 signKey，由 auth store 写入 sessionStorage（刷新可复用）。
 * 登录接口本身豁免签名。
 */
export async function loginRequest(password: string): Promise<LoginResponse> {
  const res = await fetch(withBase('/auth/login'), {
    method: 'POST',
    credentials: 'include',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ password }),
  });
  const data = (await res.json().catch(() => ({}))) as {
    msg?: string;
    message?: string;
    ok?: boolean;
    expiresIn?: number;
    signKey?: string;
  };
  if (!res.ok) throw new ApiError(data.msg ?? data.message ?? `HTTP ${res.status}`, res.status);
  if (!data.signKey) throw new ApiError('missing signKey', res.status);
  return { ok: true, expiresIn: data.expiresIn ?? 0, signKey: data.signKey };
}

/** 登出：撤销服务端会话（失败忽略，前端照样清状态） */
export async function logoutRequest(): Promise<void> {
  try {
    await authFetch('/auth/logout', { method: 'POST' }, { silent: true });
  } catch {
    /* 网络异常时忽略 */
  }
}

/** 探测登录态（静默：401 不跳转） */
export async function meRequest(): Promise<boolean> {
  try {
    const res = await authFetch('/auth/me', { method: 'GET' }, { silent: true });
    return res.ok;
  } catch {
    return false;
  }
}

/** 取重放预填头：30min 内返回真实头，过期返回脱敏头（complete=false） */
export async function replayHeaders(
  id: string,
): Promise<{ headers: Record<string, string>; complete: boolean }> {
  const res = await authFetch(`/replay/${encodeURIComponent(id)}/headers`, { method: 'GET' });
  const data = (await res.json().catch(() => ({}))) as {
    headers?: Record<string, string>;
    complete?: boolean;
    msg?: string;
  };
  if (!res.ok) throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  return { headers: data.headers ?? {}, complete: data.complete === true };
}

/** 重放一次请求（POST /replay，自动签名） */
export async function replayRequest(input: ReplayInput): Promise<ReplayResult> {
  const res = await authFetch('/replay', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(input),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<ReplayResult> & { msg?: string };
  if (!res.ok) throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  return data as ReplayResult;
}

/* ---------------------------- 可视化改写工具 ---------------------------- */

/** 取该规则最近一次命中的 JSON 响应作为样例（样例全部来自真实流量） */
export async function ruleJsonSample(ruleId: string, pathContains?: string): Promise<JsonSample> {
  const filter = typeof pathContains === 'string' ? pathContains.trim() : '';
  const data = await gql<{ ruleJsonSample: JsonSample }>(
    `query RuleJsonSample($ruleId: ID!, $pathContains: String) {
      ruleJsonSample(ruleId: $ruleId, pathContains: $pathContains) {
        ok body contentType capturedAt trafficId
      }
    }`,
    { ruleId, pathContains: filter === '' ? null : filter },
  );
  return data.ruleJsonSample;
}

/** 按样例 + 点路径生成一条 jsonPath 改写步骤（服务端纯计算，不落库） */
export async function generateRewriteStep(input: GenerateStepInput): Promise<StepPreview> {
  const data = await gql<{ generateRewriteStep: StepPreview }>(
    `mutation GenerateRewriteStep($input: JsonStepInput!) {
      generateRewriteStep(input: $input) { ok step patched error }
    }`,
    {
      input: {
        jsonSample: input.jsonSample,
        path: input.path,
        valueMode: input.valueMode || 'literal',
        value: input.value ?? '',
      },
    },
  );
  return data.generateRewriteStep;
}

/**
 * 追加一条改写步骤到规则。
 * mode='replace' 表示整组替换；服务端会把 rewriteMode 提升为 STEPS。
 */
export async function appendRewriteStep(
  ruleId: string,
  step: string,
  mode: 'append' | 'replace' = 'append',
): Promise<boolean> {
  const data = await gql<{ appendRewriteStep: boolean }>(
    `mutation AppendRewriteStep($ruleId: ID!, $step: String!, $mode: String) {
      appendRewriteStep(ruleId: $ruleId, step: $step, mode: $mode)
    }`,
    { ruleId, step, mode },
  );
  return data.appendRewriteStep;
}

/** 用给定样例跑一遍整组步骤，返回改写前后的 JSON 文本 */
export async function previewRewrite(ruleId: string, jsonSample: string): Promise<RewritePreview> {
  const data = await gql<{ previewRewrite: RewritePreview }>(
    `mutation PreviewRewrite($ruleId: ID!, $jsonSample: String!) {
      previewRewrite(ruleId: $ruleId, jsonSample: $jsonSample) { ok before after stepsApplied error }
    }`,
    { ruleId, jsonSample },
  );
  return data.previewRewrite;
}

/**
 * 上传规则响应文件（base64）。
 * 路径为相对控制台根，authFetch 内部已拼 withBase，因此不要再自己加前缀。
 */
export async function uploadRuleAsset(filename: string, base64: string): Promise<RuleAssetUploadResult> {
  const res = await authFetch('/rule-asset/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename, base64 }),
  });
  const data = (await res.json().catch(() => ({}))) as Partial<RuleAssetUploadResult> & { msg?: string };
  if (!res.ok) throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  return {
    ok: data.ok === true,
    name: typeof data.name === 'string' ? data.name : '',
    size: typeof data.size === 'number' ? data.size : 0,
    contentType: typeof data.contentType === 'string' ? data.contentType : '',
  };
}

/** 复制文本：优先 Clipboard API，非 secure context 回退 execCommand */export async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text);
  } catch {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    document.execCommand('copy');
    document.body.removeChild(ta);
  }
}

/** 触发浏览器下载 */
export function downloadText(filename: string, content: string, type = 'application/json'): void {
  const blob = new Blob([content], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = filename;
  a.click();
  URL.revokeObjectURL(a.href);
}

/* ---------------------------- IP 身份 ---------------------------- */

/** IP 身份列表（F10.3 筛选/排序在服务端完成；F10.9 行内带多用户绑定全集） */
export async function fetchIpIdentities(params: {
  range?: IpIdentityRange;
  keyword?: string;
  onlyBound?: boolean;
  take?: number;
  filter?: IpIdentityFilter;
  sort?: IpIdentitySort;
}): Promise<IpIdentityRow[]> {
  const data = await gql<{ ipIdentities: IpIdentityRow[] }>(
    `query IpIdentities(
        $range: String, $keyword: String, $onlyBound: Boolean, $take: Int,
        $filter: IpIdentityFilterInput, $sort: IpIdentitySortInput
      ) {
      ipIdentities(range: $range, keyword: $keyword, onlyBound: $onlyBound, take: $take, filter: $filter, sort: $sort) {
        ip count lastSeen geo userName accountKey banned banExpiresAt whitelisted
        users { userName accountKey lastSeen }
      }
    }`,
    {
      range: params.range ?? null,
      keyword: params.keyword && params.keyword.trim() ? params.keyword.trim() : null,
      onlyBound: params.onlyBound === true,
      take: typeof params.take === 'number' ? params.take : null,
      filter: params.filter ?? null,
      sort: params.sort ?? null,
    },
  );
  return data.ipIdentities;
}

/** 封禁 IP（复用网关页已有的 banIp mutation）；method: drop=丢弃连接 / status403=返回 403，缺省用全局默认 */
export async function banIp(ip: string, reason?: string, method?: string): Promise<boolean> {
  const data = await gql<{ banIp: { id: string } | null }>(
    `mutation BanIp($ip: String!, $reason: String, $method: String) { banIp(ip: $ip, reason: $reason, method: $method) { id } }`,
    {
      ip,
      reason: reason && reason.trim() ? reason.trim() : null,
      method: method === 'drop' || method === 'status403' ? method : null,
    },
  );
  return Boolean(data.banIp);
}

/** 解封 IP */
export async function unbanIp(ip: string): Promise<boolean> {
  const data = await gql<{ unbanIp: boolean }>(`mutation UnbanIp($ip: String!) { unbanIp(ip: $ip) }`, { ip });
  return data.unbanIp;
}

/* ---------------------------- DNS（Cloudflare） ---------------------------- */

const DNS_RECORD_FIELDS = 'id type name content ttl proxied modifiedOn';

export async function fetchDnsZones(accountId: string): Promise<DnsZone[]> {
  const data = await gql<{ dnsZones: DnsZone[] }>(
    `query DnsZones($accountId: String!) { dnsZones(accountId: $accountId) { id name status } }`,
    { accountId },
  );
  return data.dnsZones;
}

export async function fetchDnsRecords(accountId: string, zoneId: string): Promise<DnsRecord[]> {
  const data = await gql<{ dnsRecords: DnsRecord[] }>(
    `query DnsRecords($accountId: String!, $zoneId: String!) {
      dnsRecords(accountId: $accountId, zoneId: $zoneId) { ${DNS_RECORD_FIELDS} }
    }`,
    { accountId, zoneId },
  );
  return data.dnsRecords;
}

export async function upsertDnsRecord(
  accountId: string,
  zoneId: string,
  input: DnsRecordInput,
): Promise<DnsRecord> {
  const data = await gql<{ upsertDnsRecord: DnsRecord }>(
    `mutation UpsertDnsRecord($accountId: String!, $zoneId: String!, $input: DnsRecordInput!) {
      upsertDnsRecord(accountId: $accountId, zoneId: $zoneId, input: $input) { ${DNS_RECORD_FIELDS} }
    }`,
    { accountId, zoneId, input },
  );
  return data.upsertDnsRecord;
}

export async function deleteDnsRecord(accountId: string, zoneId: string, recordId: string): Promise<boolean> {
  const data = await gql<{ deleteDnsRecord: boolean }>(
    `mutation DeleteDnsRecord($accountId: String!, $zoneId: String!, $recordId: String!) {
      deleteDnsRecord(accountId: $accountId, zoneId: $zoneId, recordId: $recordId)
    }`,
    { accountId, zoneId, recordId },
  );
  return data.deleteDnsRecord;
}

/* ---------------------------- 流量详情 v1（T03） ---------------------------- */

const CRAWLER_MARK_FIELDS = 'id path matchType note createdAt';

/** 列出手动标记的爬虫路径 */
export async function fetchCrawlerPathMarks(): Promise<CrawlerPathMark[]> {
  const data = await gql<{ crawlerPathMarks: CrawlerPathMark[] }>(
    `query CrawlerPathMarks { crawlerPathMarks { ${CRAWLER_MARK_FIELDS} } }`,
  );
  return data.crawlerPathMarks;
}

/** 新增爬虫路径标记（同 path + matchType 重复时服务端返回 CONFLICT） */
export async function addCrawlerPathMark(
  path: string,
  matchType: string,
  note?: string | null,
): Promise<CrawlerPathMark> {
  const data = await gql<{ addCrawlerPathMark: CrawlerPathMark }>(
    `mutation AddCrawlerPathMark($path: String!, $matchType: String!, $note: String) {
      addCrawlerPathMark(path: $path, matchType: $matchType, note: $note) { ${CRAWLER_MARK_FIELDS} }
    }`,
    { path, matchType, note: note ?? null },
  );
  return data.addCrawlerPathMark;
}

/** 删除爬虫路径标记 */
export async function removeCrawlerPathMark(id: string): Promise<boolean> {
  const data = await gql<{ removeCrawlerPathMark: boolean }>(
    `mutation RemoveCrawlerPathMark($id: ID!) { removeCrawlerPathMark(id: $id) }`,
    { id },
  );
  return data.removeCrawlerPathMark;
}

/**
 * 给单条流量打手动标记。
 * 后端真实签名只有 `id` 一个参数（置 crawlerManualFlag=true），不接受 `marked`；
 * 该标记仅作审计快照，不参与实时评分（评分只认路径标记库）。
 */
export async function markTrafficCrawler(id: string): Promise<boolean> {
  const data = await gql<{ markTrafficCrawler: boolean }>(
    `mutation MarkTrafficCrawler($id: ID!) { markTrafficCrawler(id: $id) }`,
    { id },
  );
  return data.markTrafficCrawler;
}

/** 一键托管 HTML：上传文件 + 建组 + 建路径规则（重复路径需 overwrite=true） */
export async function createHtmlHostRule(input: HostHtmlInput): Promise<Rule> {
  const data = await gql<{ createHtmlHostRule: Rule }>(
    `mutation CreateHtmlHostRule($input: HostHtmlInput!) {
      createHtmlHostRule(input: $input) {
        id name enabled priority matchPath action mockStatus responseFile
        responseFileType smartContentType ruleGroupId
      }
    }`,
    { input },
  );
  return data.createHtmlHostRule;
}

/** 按筛选条件导出响应 JSON（后端对敏感头做 <redacted> 占位并写审计） */
export async function exportTrafficResponses(filter: TrafficFilter): Promise<string> {
  const data = await gql<{ exportTrafficResponses: { json: string } }>(
    `mutation ExportTrafficResponses($filter: TrafficFilterInput!) {
      exportTrafficResponses(filter: $filter) { json }
    }`,
    { filter },
  );
  return data.exportTrafficResponses.json;
}

/**
 * 流量字段投影：列表默认不取爬虫字段（避免每行一次标记库查询），
 * 打开「显示爬虫分数」或加载详情时才补上。
 */
const TRAFFIC_CORE_FIELDS = `id ts method path scheme host query status
  durationMs matchedRuleId matchedRuleName matchedRules upstreamUrl contentType bodyIsBinary
  timingRuleMs timingUpstreamMs timingBodyMs reqSize respSize errorType errorMessage
  clientIp clientIpGeo upstreamIp upstreamPort listenIp listenPort egressIp egressIpGeo upstreamIpGeo httpVersion tlsVersion
  timingDnsMs timingTcpMs timingTlsMs timingTtfbMs timingDownloadMs
  reqContentType userName accountKey deviceKey tokenHash kind siteName siteId note
  deviceIds timingInboundTlsMs connectionReused hitRuleIds wafHit blockReason`;
const TRAFFIC_CRAWLER_FIELDS = 'crawlerScore crawlerLabel crawlerHits crawlerManualFlag';
const TRAFFIC_DETAIL_FIELDS = `${TRAFFIC_CORE_FIELDS} reqHeaders reqBody respHeaders respBody origReqHeaders origReqBody origRespHeaders origRespBody ${TRAFFIC_CRAWLER_FIELDS}`;

/** 流量列表（F9.4 的 filter 直接透传，含 statusPattern / fuzzyFields / fuzzyText / deviceId / userId / hitRuleId） */
export async function fetchTrafficPage(filter: TrafficFilter, withCrawler = false): Promise<TrafficPage> {
  const fields = withCrawler ? `${TRAFFIC_CORE_FIELDS} crawlerScore crawlerLabel` : TRAFFIC_CORE_FIELDS;
  const data = await gql<{ traffic: TrafficPage }>(
    `query Traffic($filter: TrafficFilterInput) { traffic(filter: $filter) { total hasMore matchMode items { ${fields} } } }`,
    { filter },
  );
  return data.traffic;
}

/** F10.9：按设备号查身份（出现过哪些 IP / 绑定过哪些用户） */
export async function fetchDeviceIdentity(deviceId: string): Promise<DeviceIdentity | null> {
  const data = await gql<{ deviceIdentity: DeviceIdentity | null }>(
    `query DeviceIdentity($deviceId: String!) {
      deviceIdentity(deviceId: $deviceId) {
        id deviceId firstSeenAt lastSeenAt hitCount ips users lastGeo
      }
    }`,
    { deviceId },
  );
  return data.deviceIdentity;
}

/** 单条详情：按需拉取头/体与实时爬虫评分 */
export async function fetchTrafficDetail(id: string): Promise<TrafficRow> {
  const data = await gql<{ trafficDetail: TrafficRow }>(
    `query TrafficDetail($id: ID!) { trafficDetail(id: $id) { ${TRAFFIC_DETAIL_FIELDS} } }`,
    { id },
  );
  return data.trafficDetail;
}

/** 同路径历史（请求对比 / 单点回溯共用） */
export async function fetchTrafficNear(id: string, radius = 12): Promise<TrafficNear> {
  const data = await gql<{ trafficNear: TrafficNear }>(
    `query TrafficNear($id: ID!, $radius: Int) {
      trafficNear(id: $id, radius: $radius) {
        anchorIndex
        items { ${TRAFFIC_CORE_FIELDS} }
      }
    }`,
    { id, radius },
  );
  return data.trafficNear;
}

/** 用户筛选的远程 suggestions（DISTINCT userName） */
export async function fetchTrafficUserOptions(search?: string): Promise<string[]> {
  const data = await gql<{ trafficUserOptions: string[] }>(
    `query TrafficUserOptions($search: String) { trafficUserOptions(search: $search) }`,
    { search: search && search.trim() ? search.trim() : null },
  );
  return data.trafficUserOptions;
}

/**
 * Q5：永久拦截该路由。新建一条启用、无过期时间的 drop 路径规则。
 * 只在用户二次确认后调用，规则名与备注明确标注来源流量。
 */
export async function createTrafficInterceptRule(row: TrafficRow): Promise<Rule> {
  const data = await gql<{ createRule: Rule }>(
    `mutation CreateTrafficInterceptRule($input: CreateRuleInput!) { createRule(input: $input) { id name } }`,
    {
      input: {
        name: `永久拦截 /${row.path}`.slice(0, 120),
        enabled: true,
        priority: 5,
        matchMethod: '*',
        // v0.10.1：规则路径一律带前导斜杠（流量 path 本身不带，这里补上）
        matchPath: `/${String(row.path ?? '').replace(/^\/+/, '')}`,
        action: 'drop',
        note: `由流量详情一键创建（${row.method} /${row.path}）`.slice(0, 500),
      },
    },
  );
  return data.createRule;
}

/**
 * 全能编辑器：把编辑好的接口响应一键生成 mock 规则。
 * 规则默认禁用（enabled=false），运维确认无误后在规则页启用，避免误伤线上流量。
 */
export async function createMockRuleFromEditor(input: {
  name: string;
  matchMethod: string;
  matchPath: string;
  mockStatus: number;
  mockBody: string;
  note: string;
}): Promise<Rule> {
  const data = await gql<{ createRule: Rule }>(
    `mutation CreateMockRuleFromEditor($input: CreateRuleInput!) { createRule(input: $input) { id name } }`,
    {
      input: {
        name: input.name.slice(0, 120),
        enabled: false,
        priority: 100,
        matchMethod: input.matchMethod,
        matchPath: input.matchPath,
        action: 'mock',
        mockStatus: input.mockStatus,
        mockBody: input.mockBody,
        note: input.note.slice(0, 500),
      },
    },
  );
  return data.createRule;
}

/* ---------------------------- 管理类页面（T04） ---------------------------- */

const CONFIG_FIELDS = `upstreamBase loginExpiredStatus loginExpiredMessage consolePath consoleEnabled
  consolePort defaultProxy theme minErrorSamples bannedDefaultMethod banScope otaBaseUrl otaShareCode
  otaFullUrl cookieSecure corsOrigins trustedProxies maskSensitiveBody
  wafTrustedIps deviceLookupEnabled deviceLookupUrl deviceLookupParamTemplate deviceLookupProtocol deviceLookupUserFields
  maxUploadBytes dragPressMs defaultUpstreamFolder unmatchedSiteRule`;
const CONFIG_DIFF_FIELDS = 'version exportedAt changes { field current incoming changed }';
const RULE_GROUP_FIELDS = 'id name description color defaultParams priority matchCountSum execCountSum createdAt';

/** 读取完整配置（含 otaFullUrl 计算字段） */
export async function fetchConfig(): Promise<ConfigModel> {
  const data = await gql<{ config: ConfigModel }>(`query { config { ${CONFIG_FIELDS} } }`);
  return data.config;
}

/** v2.0.0-a5：OTA 权威源预设（GitHub + 国内加速站）及实时延迟 */
export async function fetchOtaSources(): Promise<OtaSource[]> {
  const data = await gql<{ otaSources: OtaSource[] }>(
    `query { otaSources { id label baseUrl accelerated latencyMs reachable } }`,
  );
  return data.otaSources;
}

/** OTA 单输入框：完整 URL 交给后端拆成 base + sharecode */
export async function updateOtaFullUrl(url: string): Promise<ConfigModel> {
  const data = await gql<{ updateOtaFullUrl: ConfigModel }>(
    `mutation($url: String!) { updateOtaFullUrl(url: $url) { ${CONFIG_FIELDS} } }`,
    { url },
  );
  return data.updateOtaFullUrl;
}

/** 口令加密导出：返回 envelope 文本，由调用方下载 */
export async function exportConfig(passphrase: string): Promise<string> {
  const data = await gql<{ exportConfig: string }>(
    `query($passphrase: String!) { exportConfig(passphrase: $passphrase) }`,
    { passphrase },
  );
  return data.exportConfig;
}

/** 恢复前差异预览：只解密比对，不落库 */
export async function previewConfigImport(passphrase: string, payload: string): Promise<ConfigDiff> {
  const data = await gql<{ previewConfigImport: ConfigDiff }>(
    `query($passphrase: String!, $payload: String!) {
      previewConfigImport(passphrase: $passphrase, payload: $payload) { ${CONFIG_DIFF_FIELDS} }
    }`,
    { passphrase, payload },
  );
  return data.previewConfigImport;
}

/** 恢复配置：apply=false 只预览，apply=true 写库并审计 */
export async function importConfig(passphrase: string, payload: string, apply: boolean): Promise<ConfigDiff> {
  const data = await gql<{ importConfig: ConfigDiff }>(
    `mutation($passphrase: String!, $payload: String!, $apply: Boolean!) {
      importConfig(passphrase: $passphrase, payload: $payload, apply: $apply) { ${CONFIG_DIFF_FIELDS} }
    }`,
    { passphrase, payload, apply },
  );
  return data.importConfig;
}

/* ================= v0.10.3 完整备份（配置 + 业务表） ================= */

const BACKUP_COUNT_FIELDS = 'table rows';

/** 完整备份预览结果 */
export interface BackupPreview {
  version: number;
  exportedAt: string;
  counts: Array<{ table: string; rows: number }>;
}

/** 完整备份恢复结果 */
export interface BackupRestoreResult {
  tables: Array<{ table: string; rows: number }>;
  totalWritten: number;
}

/** 完整导出：配置 + 规则/规则组/会话/封禁/证书 等业务表，口令加密 */
export async function exportBackup(passphrase: string): Promise<string> {
  const data = await gql<{ exportBackup: string }>(
    `query($passphrase: String!) { exportBackup(passphrase: $passphrase) }`,
    { passphrase },
  );
  return data.exportBackup;
}

/** 恢复前预览：各表行数，不落库 */
export async function previewBackup(passphrase: string, payload: string): Promise<BackupPreview> {
  const data = await gql<{ previewBackup: BackupPreview }>(
    `query($passphrase: String!, $payload: String!) {
      previewBackup(passphrase: $passphrase, payload: $payload) {
        version exportedAt counts { ${BACKUP_COUNT_FIELDS} }
      }
    }`,
    { passphrase, payload },
  );
  return data.previewBackup;
}

/** 完整恢复：业务表单事务 + 配置白名单写回 */
export async function restoreBackup(
  passphrase: string,
  payload: string,
  apply: boolean,
): Promise<BackupRestoreResult> {
  const data = await gql<{ restoreBackup: BackupRestoreResult }>(
    `mutation($passphrase: String!, $payload: String!, $apply: Boolean!) {
      restoreBackup(passphrase: $passphrase, payload: $payload, apply: $apply) {
        totalWritten tables { ${BACKUP_COUNT_FIELDS} }
      }
    }`,
    { passphrase, payload, apply },
  );
  return data.restoreBackup;
}

/** 数据库占用：总大小 + 各表逻辑大小（设置 → 统计饼图） */
export async function fetchDatabaseSizes(): Promise<DbSizeInfo> {
  const data = await gql<{ databaseSizes: DbSizeInfo }>(
    `query { databaseSizes { totalBytes otherBytes file rows { name label bytes rows } } }`,
  );
  return data.databaseSizes;
}

/** 统计将影响的响应记录数（清空前二次确认用） */
export async function countTrafficToClear(input: ClearTrafficInput): Promise<number> {
  const data = await gql<{ countTrafficToClear: number }>(
    `query($input: ClearTrafficInput!) { countTrafficToClear(input: $input) }`,
    { input },
  );
  return data.countTrafficToClear;
}

/** 两模式清空：delete=物理删记录 / clear_body=仅清响应体 */
export async function clearTrafficResponses(input: ClearTrafficInput): Promise<ClearResult> {
  const data = await gql<{ clearTrafficResponses: ClearResult }>(
    `mutation($input: ClearTrafficInput!) { clearTrafficResponses(input: $input) { count mode } }`,
    { input },
  );
  return data.clearTrafficResponses;
}

/* ---------------------------- 文件管理 REST ---------------------------- */

function parseRestJson<T>(res: Response, fallback: T): Promise<T> {
  return res.json().then((raw) => raw as T).catch(() => fallback);
}

/** 已上传文件列表（含引用它的规则名与归属文件夹）；v0.9.5 支持按上传通道过滤 */
export async function listManagedFiles(scope?: 'files' | 'ruleAssets' | 'all'): Promise<ManagedFile[]> {
  const res = await authFetch(scope ? `/managed-files?scope=${encodeURIComponent(scope)}` : '/managed-files');
  if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
  return (await parseRestJson<ManagedFile[]>(res, [])) ?? [];
}

/** 文件夹列表（单层，附文件数；F11.4） */
export async function listManagedFolders(): Promise<ManagedFolder[]> {
  const res = await authFetch('/managed-files/folders');
  if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
  return (await parseRestJson<ManagedFolder[]>(res, [])) ?? [];
}

/** 新建文件夹；重名时服务端返回 409 + msg（F11.4） */
export async function createManagedFolder(name: string): Promise<ManagedFolder> {
  const res = await authFetch('/managed-files/folders', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name }),
  });
  const data = await parseRestJson<Partial<ManagedFolder> & { msg?: string }>(res, {});
  if (!res.ok || !data.id) throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  return {
    id: String(data.id),
    name: String(data.name ?? name),
    fileCount: typeof data.fileCount === 'number' ? data.fileCount : 0,
    createdAt: String(data.createdAt ?? ''),
  };
}

/** 上传文件（服务端生成资产名；上限由 AppConfig.maxUploadBytes 校验，超限 413）。
 * v0.9.5：scope 决定浏览层归属（files = 文件管理；ruleAssets = 规则上传位置），磁盘同目录。 */
export async function uploadManagedFile(
  filename: string,
  base64: string,
  folderId?: string | null,
  scope?: 'files' | 'ruleAssets',
): Promise<ManagedFileUploadResult> {
  const res = await authFetch('/managed-files/upload', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ filename, base64, folderId: folderId ?? null, scope: scope ?? 'files' }),
  });
  const data = await parseRestJson<Partial<ManagedFileUploadResult> & { msg?: string }>(res, {});
  if (!res.ok || data.ok !== true) throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  return {
    ok: true,
    name: typeof data.name === 'string' ? data.name : '',
    size: typeof data.size === 'number' ? data.size : 0,
    contentType: typeof data.contentType === 'string' ? data.contentType : '',
  };
}

/** 重命名（只改显示名；F11.4） */
export async function renameManagedFile(assetName: string, newName: string): Promise<void> {
  const res = await authFetch(`/managed-files/${encodeURIComponent(assetName)}/rename`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: newName }),
  });
  if (!res.ok) {
    const data = await parseRestJson<{ msg?: string }>(res, {});
    throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  }
}

/** 权限信息查看（所有者 / 权限位 / 大小 / 时间；F11.4） */
export async function statManagedFile(assetName: string): Promise<ManagedFileStat> {
  const res = await authFetch(`/managed-files/${encodeURIComponent(assetName)}/stat`);
  if (!res.ok) {
    const data = await parseRestJson<{ msg?: string }>(res, {});
    throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  }
  const data = await parseRestJson<Partial<ManagedFileStat>>(res, {});
  return {
    size: typeof data.size === 'number' ? data.size : 0,
    mode: typeof data.mode === 'string' ? data.mode : '',
    uid: typeof data.uid === 'number' ? data.uid : -1,
    gid: typeof data.gid === 'number' ? data.gid : -1,
    createdAt: typeof data.createdAt === 'string' ? data.createdAt : '',
    modifiedAt: typeof data.modifiedAt === 'string' ? data.modifiedAt : '',
    accessedAt: typeof data.accessedAt === 'string' ? data.accessedAt : '',
  };
}

/** 删除文件；被规则引用时服务端返回 FORBIDDEN + 引用规则名 */
export async function deleteManagedFile(name: string): Promise<ManagedFileDeleteResult> {
  const res = await authFetch(`/managed-files/${encodeURIComponent(name)}`, { method: 'DELETE' });
  const data = await parseRestJson<Partial<ManagedFileDeleteResult> & { msg?: string }>(res, {});
  if (!res.ok) throw new ApiError(data.msg ?? `HTTP ${res.status}`, res.status);
  return { ok: data.ok === true, referenced: data.referenced === true };
}

/** 下载/预览文件字节；inline=1 时浏览器内联展示 */
export async function downloadManagedFile(name: string, inline = false): Promise<Blob> {
  const query = inline ? '?inline=1' : '';
  const res = await authFetch(`/managed-files/${encodeURIComponent(name)}/download${query}`);
  if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
  return res.blob();
}

/* ---------------------------- 会话批量（F9.1） ---------------------------- */

export async function batchBanSessions(ids: string[], reason?: string): Promise<BatchResult> {
  const data = await gql<{ result: BatchResult }>(
    `mutation($ids: [ID!]!, $reason: String) { result: batchBanSessions(ids: $ids, reason: $reason) { count } }`,
    { ids, reason: reason ?? null },
  );
  return data.result;
}

export async function batchUnbanSessions(ids: string[]): Promise<BatchResult> {
  const data = await gql<{ result: BatchResult }>(
    `mutation($ids: [ID!]!) { result: batchUnbanSessions(ids: $ids) { count } }`,
    { ids },
  );
  return data.result;
}

/** 批量导出所选会话的流量响应（敏感头已由后端占位） */
export async function exportSessionsResponses(ids: string[]): Promise<string> {
  const data = await gql<{ exportSessionsResponses: ExportResult }>(
    `mutation($ids: [ID!]!) { exportSessionsResponses(ids: $ids) { json } }`,
    { ids },
  );
  return data.exportSessionsResponses.json;
}

/** 批量封禁关联设备与 IP（受保护 IP / 白名单 IP 由后端跳过） */
export async function banSessionDevices(ids: string[], reason?: string): Promise<BatchResult> {
  const data = await gql<{ result: BatchResult }>(
    `mutation($ids: [ID!]!, $reason: String) { result: banSessionDevices(ids: $ids, reason: $reason) { count } }`,
    { ids, reason: reason ?? null },
  );
  return data.result;
}

/** 批量踢下线：[KickResult!]!（不是 BatchResult，注意单独处理） */
export async function kickSessions(ids: string[]): Promise<KickResult[]> {
  const data = await gql<{ kickSessions: KickResult[] }>(
    `mutation($ids: [ID!]!) { kickSessions(ids: $ids) { id ok reason } }`,
    { ids },
  );
  return data.kickSessions;
}

/* ---------------------------- IP 批量（F9.2） ---------------------------- */

export async function banIps(ips: string[], method?: string): Promise<BatchResult> {
  const data = await gql<{ banIps: BatchResult }>(
    `mutation($ips: [String!]!, $method: String) { banIps(ips: $ips, method: $method) { count } }`,
    { ips, method: method ?? null },
  );
  return data.banIps;
}

export async function unbanIps(ips: string[]): Promise<BatchResult> {
  const data = await gql<{ unbanIps: BatchResult }>(
    `mutation($ips: [String!]!) { unbanIps(ips: $ips) { count } }`,
    { ips },
  );
  return data.unbanIps;
}

export async function tagIps(ips: string[], tag: string): Promise<BatchResult> {
  const data = await gql<{ tagIps: BatchResult }>(
    `mutation($ips: [String!]!, $tag: String) { tagIps(ips: $ips, tag: $tag) { count } }`,
    { ips, tag },
  );
  return data.tagIps;
}

export async function whitelistIps(ips: string[], enabled: boolean): Promise<BatchResult> {
  const data = await gql<{ whitelistIps: BatchResult }>(
    `mutation($ips: [String!]!, $enabled: Boolean!) { whitelistIps(ips: $ips, enabled: $enabled) { count } }`,
    { ips, enabled },
  );
  return data.whitelistIps;
}

/* ---------------------------- 规则组管理（F7） ---------------------------- */

export async function fetchRuleGroups(): Promise<RuleGroup[]> {
  const data = await gql<{ ruleGroups: RuleGroup[] }>(
    `query { ruleGroups { ${RULE_GROUP_FIELDS} } }`,
  );
  return data.ruleGroups;
}

/** 新建规则组：签名是 input: RuleGroupInput!（不是 name） */
export async function createRuleGroup(input: RuleGroupInput): Promise<RuleGroup> {
  const data = await gql<{ createRuleGroup: RuleGroup }>(
    `mutation($input: RuleGroupInput!) { createRuleGroup(input: $input) { ${RULE_GROUP_FIELDS} } }`,
    { input },
  );
  return data.createRuleGroup;
}

export async function updateRuleGroup(id: string, input: RuleGroupInput): Promise<RuleGroup> {
  const data = await gql<{ updateRuleGroup: RuleGroup }>(
    `mutation($id: ID!, $input: RuleGroupInput!) { updateRuleGroup(id: $id, input: $input) { ${RULE_GROUP_FIELDS} } }`,
    { id, input },
  );
  return data.updateRuleGroup;
}

/** mode=detach 保留规则仅解除分组；cascade 连同组内规则一并删除 */
export async function deleteRuleGroup(id: string, mode: 'detach' | 'cascade'): Promise<boolean> {
  const data = await gql<{ deleteRuleGroup: boolean }>(
    `mutation($id: ID!, $mode: String) { deleteRuleGroup(id: $id, mode: $mode) }`,
    { id, mode },
  );
  return data.deleteRuleGroup;
}

export async function setGroupRulesEnabled(groupId: string, enabled: boolean): Promise<BatchResult> {
  const data = await gql<{ setGroupRulesEnabled: BatchResult }>(
    `mutation($groupId: ID!, $enabled: Boolean!) { setGroupRulesEnabled(groupId: $groupId, enabled: $enabled) { count } }`,
    { groupId, enabled },
  );
  return data.setGroupRulesEnabled;
}

/** F10.16：规则组拖拽排序（按列表顺序重排 priority） */
export async function reorderRuleGroups(items: Array<{ id: string; priority: number }>): Promise<boolean> {
  const data = await gql<{ reorderRuleGroups: boolean }>(
    `mutation($items: [PriorityInput!]!) { reorderRuleGroups(items: $items) }`,
    { items },
  );
  return data.reorderRuleGroups;
}

/* ---------------------------- v0.9.0 T07 增量 ---------------------------- */

/** WAF 访问控制黑白名单（F10.22） */
export async function fetchWafAccessRules(list?: string, kind?: string): Promise<WafAccessRule[]> {
  const data = await gql<{ wafAccessRules: WafAccessRule[] }>(
    `query WafAccessRules($list: String, $kind: String) {
      wafAccessRules(list: $list, kind: $kind) {
        id list kind pattern country region method note enabled createdAt updatedAt
      }
    }`,
    { list: list ?? null, kind: kind ?? null },
  );
  return data.wafAccessRules;
}

/** 受保护 IP 可见入口：活跃管理会话 IP + wafTrustedIps + 本机 */
export async function fetchWafProtectedIps(): Promise<string[]> {
  const data = await gql<{ wafProtectedIps: string[] }>(`query WafProtectedIps { wafProtectedIps }`);
  return data.wafProtectedIps;
}

export async function createWafAccessRule(input: WafAccessRuleInput): Promise<WafAccessRule> {
  const data = await gql<{ createWafAccessRule: WafAccessRule }>(
    `mutation CreateWafAccessRule($input: WafAccessRuleInput!) {
      createWafAccessRule(input: $input) { id list kind pattern country region method note enabled }
    }`,
    { input },
  );
  return data.createWafAccessRule;
}

export async function updateWafAccessRule(id: string, input: WafAccessRuleInput): Promise<WafAccessRule> {
  const data = await gql<{ updateWafAccessRule: WafAccessRule }>(
    `mutation UpdateWafAccessRule($id: String!, $input: WafAccessRuleInput!) {
      updateWafAccessRule(id: $id, input: $input) { id list kind pattern country region method note enabled }
    }`,
    { id, input },
  );
  return data.updateWafAccessRule;
}

export async function toggleWafAccessRule(id: string, enabled: boolean): Promise<WafAccessRule> {
  const data = await gql<{ toggleWafAccessRule: WafAccessRule }>(
    `mutation ToggleWafAccessRule($id: String!, $enabled: Boolean!) {
      toggleWafAccessRule(id: $id, enabled: $enabled) { id list kind pattern country region method note enabled }
    }`,
    { id, enabled },
  );
  return data.toggleWafAccessRule;
}

export async function deleteWafAccessRule(id: string): Promise<boolean> {
  const data = await gql<{ deleteWafAccessRule: boolean }>(
    `mutation DeleteWafAccessRule($id: String!) { deleteWafAccessRule(id: $id) }`,
    { id },
  );
  return data.deleteWafAccessRule;
}

/** 批量导入（每行一条 CIDR/地域项，非法行 skipped 不中断） */
export async function importWafAccessRules(
  list: string,
  kind: string,
  lines: string[],
): Promise<WafImportResult> {
  const data = await gql<{ importWafAccessRules: WafImportResult }>(
    `mutation ImportWafAccessRules($list: String!, $kind: String!, $lines: [String!]!) {
      importWafAccessRules(list: $list, kind: $kind, lines: $lines) { imported skipped }
    }`,
    { list, kind, lines },
  );
  return data.importWafAccessRules;
}

/** 原文下载一次性 token（60s / jti 用后即焚 / tid 绑定；F10.28） */
export async function createRawDownloadToken(id: string): Promise<string> {
  const data = await gql<{ createRawDownloadToken: string }>(
    `mutation CreateRawDownloadToken($id: ID!) { createRawDownloadToken(id: $id) }`,
    { id },
  );
  return data.createRawDownloadToken;
}

/** 原文查看审计（打开查看弹窗时记录；F10.28） */
export async function markRawViewed(id: string): Promise<void> {
  await gql(`mutation MarkRawViewed($id: ID!) { markRawViewed(id: $id) }`, { id }).catch(() => undefined);
}

/** 原文 Blob 直下（携带控制台凭据；文本/小文件首选，F10.28） */
export async function downloadRaw(id: string, side: 'req' | 'resp' = 'resp'): Promise<{ blob: Blob; filename: string; contentType: string }> {
  const res = await authFetch(`/raw/${encodeURIComponent(id)}?side=${side}`);
  if (!res.ok) throw new ApiError(`HTTP ${res.status}`, res.status);
  const disposition = res.headers.get('content-disposition') ?? '';
  const m = /filename="([^"]+)"/.exec(disposition);
  return {
    blob: await res.blob(),
    filename: m?.[1] ?? `traffic-${id}.bin`,
    contentType: res.headers.get('content-type') ?? 'application/octet-stream',
  };
}

/** 生成一次性下载短链（供「复制链接」；60s 有效、单次使用，裸 URL 已废除） */
export async function rawDownloadUrl(id: string, side: 'req' | 'resp' = 'resp'): Promise<string> {
  const token = await createRawDownloadToken(id);
  return `${location.origin}${withBase(`/raw/${encodeURIComponent(id)}?side=${side}&token=${encodeURIComponent(token)}`)}`;
}

/** 清空全部统计数据（quickfix）：运行时表必清，可选项见 ClearAllStatsInput */
export async function clearAllStats(options: { bannedIps?: boolean; bannedDevices?: boolean; auditLogs?: boolean; crawlerMarks?: boolean }): Promise<Record<string, number | string>> {
  const data = await gql<{ clearAllStats: { detail: string } }>(
    `mutation ClearAllStats($input: ClearAllStatsInput!) { clearAllStats(input: $input) { detail } }`,
    { input: options },
  );
  try {
    return JSON.parse(data.clearAllStats.detail) as Record<string, number | string>;
  } catch {
    return { detail: data.clearAllStats.detail };
  }
}

/** deviceId 反查绑定用户（仅 query 类接口，严禁登录；F10.27/F12.3 协议分发） */
export async function lookupDeviceUsers(deviceId: string): Promise<DeviceLookupResult> {
  const data = await gql<{ lookupDeviceUsers: DeviceLookupResult }>(
    `mutation LookupDeviceUsers($deviceId: String!) { lookupDeviceUsers(deviceId: $deviceId) { ok message users { userName accountKey name organName } } }`,
    { deviceId },
  );
  return data.lookupDeviceUsers;
}

/** v0.9.6：后台重试 deviceId 反查真人 + 历史批量归集 */
export async function retryDeviceLookup(deviceId: string): Promise<IdentityMergeResult> {
  const data = await gql<{ retryDeviceLookup: IdentityMergeResult }>(
    `mutation RetryDeviceLookup($deviceId: String!) {
      retryDeviceLookup(deviceId: $deviceId) {
        ok message deviceId accountKey userName encryptedToken matched
      }
    }`,
    { deviceId },
  );
  return data.retryDeviceLookup;
}

/** 反查预览一键写入 DeviceIdentity.users（合并去重上限 20） */
export async function bindDeviceIdentityUsers(
  deviceId: string,
  users: DeviceUserInput[],
): Promise<DeviceIdentity | null> {
  const data = await gql<{ bindDeviceIdentityUsers: DeviceIdentity | null }>(
    `mutation BindDeviceIdentityUsers($deviceId: String!, $users: [DeviceUserInput!]!) {
      bindDeviceIdentityUsers(deviceId: $deviceId, users: $users) {
        id deviceId firstSeenAt lastSeenAt hitCount ips users lastGeo
      }
    }`,
    { deviceId, users },
  );
  return data.bindDeviceIdentityUsers;
}

/** 删除设备身份记录（F12.4）：删 DeviceIdentity 行 + 审计 device.delete；不存在返回 false */
export async function deleteDeviceIdentity(deviceId: string): Promise<boolean> {
  const data = await gql<{ deleteDeviceIdentity: boolean }>(
    `mutation DeleteDeviceIdentity($deviceId: String!) { deleteDeviceIdentity(deviceId: $deviceId) }`,
    { deviceId },
  );
  return data.deleteDeviceIdentity;
}

// ---------- 策略编辑器（F13） ----------

const STRATEGY_ISSUE_FIELDS = 'level path message';

/** 字段目录 + 组件码表（前端按 schema 渲染表单，不硬编码字段） */
export async function fetchStrategyCatalog(): Promise<StrategyCatalog> {
  const data = await gql<{ strategyCatalog: { json: string } }>(`{ strategyCatalog { json } }`);
  return JSON.parse(data.strategyCatalog.json) as StrategyCatalog;
}

/** 反查设备号归属（服务端复用 ygk 协议，前端只传设备号，不传端点） */
export async function lookupStrategyOwner(deviceId: string): Promise<StrategyLookupResult> {
  const data = await gql<{ lookupStrategyOwner: StrategyLookupResult }>(
    `query LookupStrategyOwner($input: StrategyLookupInput) {
      lookupStrategyOwner(input: $input) {
        ok message deviceId cached
        identities { accountKey displayName name organName }
      }
    }`,
    { input: { deviceId } },
  );
  return data.lookupStrategyOwner;
}

/** 解析一段策略 JSON（完整信封 / 裸 data / 双重编码都能吃） */
export async function parseStrategy(raw: string): Promise<StrategyParseResult> {
  const data = await gql<{ parseStrategy: StrategyParseResult }>(
    `query ParseStrategy($raw: String!) { parseStrategy(raw: $raw) { ok hadEnvelope policyJson envelopeJson issues { ${STRATEGY_ISSUE_FIELDS} } } }`,
    { raw },
  );
  return data.parseStrategy;
}

/** 以原策略为基底 + 覆盖项生成新策略（自动换 randomNum） */
export async function generateStrategy(
  originalRaw: string,
  overridesJson?: string,
  bumpRandomNum?: boolean,
): Promise<StrategyGenerateResult> {
  const data = await gql<{ generateStrategy: StrategyGenerateResult }>(
    `query GenerateStrategy($originalRaw: String!, $overridesJson: String, $bumpRandomNum: Boolean) {
      generateStrategy(originalRaw: $originalRaw, overridesJson: $overridesJson, bumpRandomNum: $bumpRandomNum) {
        json policyJson changed notes issues { ${STRATEGY_ISSUE_FIELDS} }
      }
    }`,
    { originalRaw, overridesJson, bumpRandomNum },
  );
  return data.generateStrategy;
}

/** 两份策略 JSON 的字段级差异 */
export async function diffStrategy(before: string, after: string): Promise<StrategyDiffResult> {
  const data = await gql<{ diffStrategy: StrategyDiffResult }>(
    `query DiffStrategy($before: String!, $after: String!) {
      diffStrategy(before: $before, after: $after) { ok changes { path beforeJson afterJson } issues { ${STRATEGY_ISSUE_FIELDS} } }
    }`,
    { before, after },
  );
  return data.diffStrategy;
}

/** 从流量记录导入策略原文 */
export async function strategyFromTraffic(trafficId: string): Promise<StrategyParseResult> {
  const data = await gql<{ strategyFromTraffic: StrategyParseResult }>(
    `query StrategyFromTraffic($trafficId: ID!) { strategyFromTraffic(trafficId: $trafficId) { ok hadEnvelope policyJson envelopeJson issues { ${STRATEGY_ISSUE_FIELDS} } } }`,
    { trafficId },
  );
  return data.strategyFromTraffic;
}

const STRATEGY_TEMPLATE_FIELDS = 'id name source originalJson draftJson note createdAt updatedAt';

export async function fetchStrategyTemplates(limit = 50, offset = 0): Promise<{ items: StrategyTemplate[]; total: number; hasMore: boolean }> {
  const data = await gql<{ strategyTemplates: { items: StrategyTemplate[]; total: number; hasMore: boolean } }>(
    `query StrategyTemplates($limit: Int, $offset: Int) { strategyTemplates(limit: $limit, offset: $offset) { items { ${STRATEGY_TEMPLATE_FIELDS} } total hasMore } }`,
    { limit, offset },
  );
  return data.strategyTemplates;
}

export async function createStrategyTemplate(input: {
  name: string;
  raw: string;
  note?: string | null;
  source?: string;
}): Promise<StrategyTemplate> {
  const data = await gql<{ createStrategyTemplate: StrategyTemplate }>(
    `mutation CreateStrategyTemplate($input: CreateStrategyTemplateInput!) { createStrategyTemplate(input: $input) { ${STRATEGY_TEMPLATE_FIELDS} } }`,
    { input },
  );
  return data.createStrategyTemplate;
}

export async function updateStrategyTemplate(input: {
  id: string;
  name?: string | null;
  draftJson?: string | null;
  note?: string | null;
}): Promise<StrategyTemplate> {
  const data = await gql<{ updateStrategyTemplate: StrategyTemplate }>(
    `mutation UpdateStrategyTemplate($input: UpdateStrategyTemplateInput!) { updateStrategyTemplate(input: $input) { ${STRATEGY_TEMPLATE_FIELDS} } }`,
    { input },
  );
  return data.updateStrategyTemplate;
}

export async function deleteStrategyTemplate(id: string): Promise<boolean> {
  const data = await gql<{ deleteStrategyTemplate: boolean }>(
    `mutation DeleteStrategyTemplate($id: ID!) { deleteStrategyTemplate(id: $id) }`,
    { id },
  );
  return data.deleteStrategyTemplate;
}

/** Under Attack 应急模式：查询状态 */
export async function getUnderAttack(): Promise<UnderAttackStatus> {
  const data = await gql<{ underAttack: UnderAttackStatus }>(
    `query UnderAttack { underAttack { enabled blockedTotal limitedIps rpm } }`,
  );
  return data.underAttack;
}

/** Under Attack 应急模式：开启 / 关闭（热生效，重启后恢复默认关闭） */
export async function setUnderAttack(enabled: boolean): Promise<UnderAttackStatus> {
  const data = await gql<{ setUnderAttack: UnderAttackStatus }>(
    `mutation SetUnderAttack($enabled: Boolean!) { setUnderAttack(enabled: $enabled) { enabled blockedTotal limitedIps rpm } }`,
    { enabled },
  );
  return data.setUnderAttack;
}
