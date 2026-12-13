/**
 * 应用内「检查更新」的版本元数据源（v2.0.0-a6）。
 *
 * 根因：此前 VersionService 从 OTA 下载源 baseUrl/{version.json,version} 拉版本，
 * 而 baseUrl 指向带 tag 的 release 资产目录（releases/download/<tag>/），
 * 该目录只有 manifest.json / update.sh / project.b64 —— 没有 version.json，
 * 导致应用内「检查更新」永远 404、latest 显示「—」。
 *
 * 修复：把版本元数据放到仓库根目录的 versions.json，用 raw.githubusercontent.com
 * 的稳定 URL（main 分支、不带 tag）拉取，与下载源解耦。国内用加速镜像兜底。
 *
 * 安全：URL 全部来自本模块常量 + 白名单 env，不接受前端传任意地址；
 * 与 ota-sources.ts 一样要求路径含官方 slug（isTrustedOtaSource）。
 */
import { isTrustedOtaSource } from '../config/app-config.service';

export const VERSION_META_FILENAME = 'versions.json';
export const OFFICIAL_REPO_SLUG = 'fzsz-mrjiang32/RouterPlus';
const FETCH_TIMEOUT_MS = 4000;
const MAX_META_BYTES = 512 * 1024;

export interface VersionMetaEntry {
  version: string;
  versionCode: number;
  tag?: string;
  changelog?: string;
  releasedAt?: string;
}

export interface VersionMetaDoc {
  latest: VersionMetaEntry;
  versions?: VersionMetaEntry[];
}

/** 官方仓库 slug：与 config.resolver / ota-sources 同口径，允许 fork 用 env 覆盖 */
function officialSlug(): string {
  return (
    (process.env.OTA_TRUSTED_REPOS || OFFICIAL_REPO_SLUG)
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean)[0] || OFFICIAL_REPO_SLUG
  );
}

/**
 * 版本元数据的候选 URL：env 覆盖（需过白名单）→ 官方 raw → 国内加速镜像。
 * 全部指向同一个仓库根目录的 versions.json（main 分支，稳定不带 tag）。
 */
export function versionMetaCandidateUrls(): string[] {
  const rawUrl = `https://raw.githubusercontent.com/${officialSlug()}/main/${VERSION_META_FILENAME}`;
  const envUrls = (process.env.OTA_VERSION_META_URL || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((u) => isTrustedOtaSource(u));
  const mirrorUrls = [
    `https://gh-proxy.com/${rawUrl}`,
    `https://ghfast.top/${rawUrl}`,
    `https://github.moeyy.xyz/${rawUrl}`,
  ];
  // 去重保序：env 优先，其次官方 raw，最后加速镜像
  return Array.from(new Set([...envUrls, rawUrl, ...mirrorUrls]));
}

/** 归一化 versions.json：接受 { latest: {...} } 与扁平 {...} 两种形状 */
export function normalizeVersionMeta(data: unknown): VersionMetaEntry | null {
  if (!data || typeof data !== 'object') return null;
  const obj = data as Record<string, unknown>;
  const candidate = (
    obj.latest && typeof obj.latest === 'object' ? obj.latest : obj
  ) as Record<string, unknown>;
  const version = typeof candidate.version === 'string' ? candidate.version.trim() : '';
  const code = candidate.versionCode;
  if (!version || !Number.isInteger(code) || (code as number) <= 0) return null;
  return {
    version,
    versionCode: code as number,
    tag: typeof candidate.tag === 'string' ? candidate.tag : undefined,
    changelog: typeof candidate.changelog === 'string' ? candidate.changelog : undefined,
    releasedAt: typeof candidate.releasedAt === 'string' ? candidate.releasedAt : undefined,
  };
}

export interface FetchVersionMetaOptions {
  /** 便于测试注入；运行时用全局 fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

/** 顺序探测候选 URL，返回第一个有效的版本元数据；任一源失败/超时换下一个。 */
export async function fetchVersionMeta(options: FetchVersionMetaOptions = {}): Promise<VersionMetaEntry | null> {
  const doFetch = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? FETCH_TIMEOUT_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    for (const url of versionMetaCandidateUrls()) {
      try {
        const res = await doFetch(url, { signal: controller.signal, redirect: 'follow' });
        if (!res.ok) continue;
        const text = await res.text();
        if (text.length > MAX_META_BYTES) continue;
        const entry = normalizeVersionMeta(JSON.parse(text));
        if (entry) return entry;
      } catch {
        // 单源失败/超时 → 换下一个候选，不影响整体
      }
    }
    return null;
  } finally {
    clearTimeout(timer);
  }
}
