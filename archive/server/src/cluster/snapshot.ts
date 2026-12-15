/**
 * 集群配置快照构建器（纯函数，便于单测）。
 *
 * 安全底线（设计稿要求）：只下发「可安全复制到从节点」的配置。
 * 密钥类字段（API key / JWT secret / node token 哈希 / OTA 分享码 / 管理会话等）
 * 一律不进快照——采用白名单，新增字段默认不下发，避免误带敏感数据。
 */

/** 可从 master 下发到 slave 的 AppConfig 字段白名单 */
export const SAFE_CONFIG_FIELDS = [
  'upstreamBase',
  'consolePath',
  'defaultProxy',
  'minErrorSamples',
  'bannedDefaultMethod',
  'banScope',
  'cookieSecure',
  'corsOrigins',
  'trustedProxies',
  'maskSensitiveBody',
  'maskSensitiveHeaders',
  'wafTrustedIps',
  'wafWhitelistMode',
  'crawlerConfig',
  'deviceLookupEnabled',
  'deviceLookupUrl',
  'deviceLookupParamTemplate',
  'deviceLookupProtocol',
  'deviceLookupUserFields',
  'maxUploadBytes',
  'defaultUpstreamFolder',
  'unmatchedSiteRule',
] as const;

export type SafeConfig = Record<(typeof SAFE_CONFIG_FIELDS)[number], unknown>;

export interface SnapshotInput {
  config: Record<string, unknown> | null;
  rules: unknown[];
  sites: unknown[];
  strategies: unknown[];
  wafRules: unknown[];
  bannedIps: unknown[];
  pages: unknown[];
  workers: unknown[];
  configVersion: number;
  schemaVersion: string;
}

export interface ClusterSnapshot {
  configVersion: number;
  schemaVersion: string;
  config: SafeConfig;
  rules: unknown[];
  sites: unknown[];
  strategies: unknown[];
  wafRules: unknown[];
  bannedIps: unknown[];
  pages: unknown[];
  workers: unknown[];
}

/** 仅按白名单抽取安全配置字段；键不存在时置 null，绝不读取白名单外的键 */
export function pickSafeConfig(config: Record<string, unknown> | null): SafeConfig {
  const out: Record<string, unknown> = {};
  for (const key of SAFE_CONFIG_FIELDS) {
    out[key] = config && key in config ? config[key] : null;
  }
  return out as SafeConfig;
}

/** 组装完整快照：敏感字段在入口处就被白名单过滤掉 */
export function buildSnapshot(input: SnapshotInput): ClusterSnapshot {
  return {
    configVersion: input.configVersion,
    schemaVersion: input.schemaVersion,
    config: pickSafeConfig(input.config),
    rules: input.rules,
    sites: input.sites,
    strategies: input.strategies,
    wafRules: input.wafRules,
    bannedIps: input.bannedIps,
    pages: input.pages,
    workers: input.workers,
  };
}

/** slave 应用前校验：版本号必须是有限整数，schemaVersion 必须匹配，否则拒绝（保留上一版可用配置） */
export function canApplySnapshot(
  snapshot: ClusterSnapshot,
  currentVersion: number,
  localSchemaVersion: string,
): { ok: boolean; reason?: string } {
  if (!Number.isFinite(snapshot.configVersion)) {
    return { ok: false, reason: '快照 configVersion 非法' };
  }
  if (snapshot.configVersion < currentVersion) {
    return { ok: false, reason: '快照版本落后于本地，忽略（防乱序）' };
  }
  if (snapshot.schemaVersion !== localSchemaVersion) {
    return { ok: false, reason: `schema 版本不匹配（快照 ${snapshot.schemaVersion} / 本地 ${localSchemaVersion}）` };
  }
  return { ok: true };
}
