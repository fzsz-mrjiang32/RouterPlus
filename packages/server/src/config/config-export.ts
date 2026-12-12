import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import type { AppConfigView } from './app-config.service';
import { CONFIG_SCHEMA_VERSION } from './config-crypto.service';

/**
 * 配置导出字段白名单。
 *
 * 只导出 AppConfig 的运行时字段（含 OTA 分享码等敏感项，但整体被口令加密）。
 * DnsAccount.apiToken / AdminUser.passwordHash / AdminSession.signKey 等旁支密钥
 * 属于独立表，不在白名单内——本期明确不导出。
 */
export const CONFIG_EXPORT_FIELDS = [
  'upstreamBase',
  'loginExpiredStatus',
  'loginExpiredMessage',
  'consolePath',
  'consoleEnabled',
  'consolePort',
  'defaultProxy',
  'theme',
  'minErrorSamples',
  'bannedDefaultMethod',
  'banScope',
  'otaBaseUrl',
  'otaShareCode',
  'cookieSecure',
  'corsOrigins',
  'trustedProxies',
  'maskSensitiveBody',
  'maskSensitiveHeaders',
  'wafTrustedIps',
  'deviceLookupEnabled',
  'deviceLookupUrl',
  'deviceLookupParamTemplate',
  'deviceLookupProtocol',
  'deviceLookupUserFields',
  'maxUploadBytes',
  'dragPressMs',
  'defaultUpstreamFolder',
  'unmatchedSiteRule',
  'uiDensity',
  'usePreviewEngine',
  'engineTier',
] as const;

export type ConfigField = (typeof CONFIG_EXPORT_FIELDS)[number];

/** 进程级字段：恢复后写入库，但运行时仍以 .env 为准，前端需提示"需重启" */
export const RESTART_REQUIRED_FIELDS: readonly ConfigField[] = [
  'consolePath',
  'consoleEnabled',
  'consolePort',
  'cookieSecure',
];

/** 差异预览时对这几个字段只显示类别，不泄露明文 */
const CLASSIFIED_FIELDS = new Set<string>(['otaShareCode']);

export interface ConfigPayload {
  version: number;
  exportedAt: string;
  config: Record<string, unknown>;
}

export interface ConfigDiffChange {
  field: string;
  current: string;
  incoming: string;
  changed: boolean;
}

export interface ConfigDiffView {
  version: string;
  exportedAt: string;
  changes: ConfigDiffChange[];
}

function bad(message: string): never {
  throw new BadRequestException({ status: 400, msg: message, data: null });
}

/** 当前配置 → 待加密 payload */
export function buildConfigPayload(view: AppConfigView, now = new Date()): ConfigPayload {
  const source = view as unknown as Record<string, unknown>;
  const config: Record<string, unknown> = {};
  for (const field of CONFIG_EXPORT_FIELDS) {
    config[field] = source[field] ?? null;
  }
  return { version: CONFIG_SCHEMA_VERSION, exportedAt: now.toISOString(), config };
}

/** 明文 payload 摘要（不含口令/密文，仅用于审计关联） */
export function payloadDigest(payload: ConfigPayload): string {
  return createHash('sha256').update(JSON.stringify(payload)).digest('hex');
}

/** 敏感值类别化：有值显示 <set>，空值显示 (空)，绝不输出明文 */
function displayValue(field: string, value: unknown): string {
  if (CLASSIFIED_FIELDS.has(field)) {
    return value === null || value === undefined || value === '' ? '(空)' : '<set>';
  }
  if (value === null || value === undefined) return '(空)';
  if (typeof value === 'object') return JSON.stringify(value);
  return String(value);
}

function checkedConfig(payload: ConfigPayload): Record<string, unknown> {
  if (!payload || typeof payload !== 'object') bad('配置内容格式错误');
  if (Number(payload.version) !== CONFIG_SCHEMA_VERSION) bad('配置版本不兼容');
  if (!payload.config || typeof payload.config !== 'object' || Array.isArray(payload.config)) {
    bad('配置内容格式错误');
  }
  return payload.config as Record<string, unknown>;
}

/** 逐字段差异预览（敏感值类别化，不落库） */
export function diffConfig(current: AppConfigView, payload: ConfigPayload): ConfigDiffView {
  const incoming = checkedConfig(payload);
  const source = current as unknown as Record<string, unknown>;
  const changes: ConfigDiffChange[] = CONFIG_EXPORT_FIELDS.map((field) => {
    const cur = source[field] ?? null;
    const inc = Object.prototype.hasOwnProperty.call(incoming, field) ? incoming[field] : cur;
    return {
      field,
      current: displayValue(field, cur),
      incoming: displayValue(field, inc),
      changed: JSON.stringify(cur) !== JSON.stringify(inc),
    };
  });
  return { version: String(payload.version), exportedAt: String(payload.exportedAt), changes };
}

/** 白名单过滤后的写回数据：未知字段一律忽略 */
export function sanitizeIncoming(payload: ConfigPayload): Partial<AppConfigView> {
  const incoming = checkedConfig(payload);
  const out: Record<string, unknown> = {};
  for (const field of CONFIG_EXPORT_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(incoming, field)) out[field] = incoming[field];
  }
  return out as Partial<AppConfigView>;
}

/** 本次变更中属于进程级、需要重启才生效的字段名 */
export function restartRequiredFields(diff: ConfigDiffView): string[] {
  return diff.changes.filter((c) => c.changed && (RESTART_REQUIRED_FIELDS as readonly string[]).includes(c.field)).map((c) => c.field);
}
