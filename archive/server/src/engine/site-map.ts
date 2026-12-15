/**
 * DB Site → engine SiteRoute 载荷的纯映射（v2.0.0-a3）。
 *
 * 单独成文件的原因（与 rule-map.ts 一致）：
 * 1. engine.service.ts 依赖 Nest / Prisma，脚本与单测无法直接 import；
 * 2. 语义口径必须与 Nest 代理层（gateway/site.service.ts）一致，否则
 *    「同一条站点在 Nest 内核与 Rust 引擎里命中不同上游」会造成切流抖动。
 *
 * 边界（重要）：
 * - engine 数据面只做 HTTP 转发，不具备 Page / ManagedFolder 的本地文件服务能力。
 *   upstreamKind=page/folder 的站点不下发；在 Rust 引擎里视为不存在（回落默认上游）。
 *   这类站点应留在 nest 稳定档位。仅 url（含空=legacy）类型站点正常下发。
 * - targetPort 保留 Site 存储的原值，engine 直接拼 host:port（对齐 siteUpstreamBase）；
 *   非法端口回退到 scheme 默认端口（http=80 / https=443）。
 */

/** engine SiteRoute 的 JSON 表示（Rust serde 字段名，snake_case） */
export interface EngineSitePayload {
  server_names: string;
  source_path: string;
  target_scheme: string;
  target_host: string;
  target_port: number;
  target_path: string;
  preserve_host: boolean;
}

/** 参与映射的站点字段（不依赖 Prisma 生成类型，便于脚本/测试复用） */
export interface EngineSiteSource {
  serverNames?: string | null;
  sourcePath?: string | null;
  targetScheme?: string | null;
  targetHost?: string | null;
  targetPort?: number | null;
  targetPath?: string | null;
  preserveHost?: boolean | null;
  upstreamKind?: string | null;
}

/** 该站点是否能被 engine 数据面转发（仅 url 类型 + 有目标 host） */
export function engineCanServeSite(site: EngineSiteSource): boolean {
  const kind = String(site.upstreamKind ?? 'url').trim().toLowerCase();
  return (kind === '' || kind === 'url') && !!String(site.targetHost ?? '').trim();
}

/** 单条 Site → engine SiteRoute 载荷；不可服务的站点返回 null。 */
export function toEngineSite(site: EngineSiteSource): EngineSitePayload | null {
  if (!engineCanServeSite(site)) return null;
  const schemeRaw = String(site.targetScheme ?? 'https').trim().toLowerCase();
  const scheme: 'http' | 'https' = schemeRaw === 'http' ? 'http' : 'https';
  const portRaw = Number(site.targetPort);
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535
    ? portRaw
    : scheme === 'https' ? 443 : 80;
  return {
    server_names: String(site.serverNames ?? ''),
    source_path: String(site.sourcePath ?? ''),
    target_scheme: scheme,
    target_host: String(site.targetHost ?? '').trim(),
    target_port: port,
    target_path: String(site.targetPath ?? ''),
    preserve_host: site.preserveHost === true,
  };
}

/** 批量映射：过滤掉不可服务的站点（page/folder/无 host）。 */
export function toEngineSites(sites: EngineSiteSource[]): EngineSitePayload[] {
  return sites
    .map(toEngineSite)
    .filter((s): s is EngineSitePayload => s !== null);
}
