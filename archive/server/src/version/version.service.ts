import { Injectable, Logger } from '@nestjs/common';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tryResolveRepoPath } from '../common/paths';
import { AppConfigService } from '../config/app-config.service';
import { BUILD_VERSION, BUILD_VERSION_CODE } from './build-version';
import { fetchVersionMeta } from './version-meta';

const CACHE_TTL_MS = 60 * 60 * 1000;
const DEFAULT_VERSION = '0.7.3';

export interface VersionInfo {
  current: string;
  latest: string | null;
  updateAvailable: boolean;
  changelog: string;
  checkedAt: Date | null;
  /** 本次检查实际使用的更新源；未配置时为 null，前端据此提示去设置页填写 */
  source: string | null;
  /** 第2条：整型版本号——展示版本含预发布后缀(2.0.0-a1)，OTA 判据只用这个整数 */
  currentCode: number;
  latestCode: number | null;
}

interface RemoteVersion {
  version?: string;
  versionCode?: number;
  changelog?: string;
}

/**
 * 版本信息：current 读本地 version.json，latest 走 OTA 接口，1h 缓存。
 * 更新源地址从 AppConfig 读取（设置页可改），不再硬编码在源码里。
 * 远端失败一律静默返回 null，绝不阻塞控制台。
 */
@Injectable()
export class VersionService {
  private readonly logger = new Logger(VersionService.name);
  private cache: { value: RemoteVersion | null; at: number; baseUrl: string } | null = null;
  private inflight: Promise<RemoteVersion | null> | null = null;

  constructor(private readonly appConfig: AppConfigService) {}

  private versionFile(): string {
    return tryResolveRepoPath('version.json') ?? path.resolve(process.cwd(), 'version.json');
  }

  current(): string {
    // 优先上报「本进程构建时」的版本：磁盘 version.json 会被 OTA 覆盖为新值，
    // 旧进程若未重启会谎报新版本，导致 OTA 后无法验证进程是否真的重启过。
    // String() 展宽字面量类型：BUILD_VERSION 烘焙为具体版本号（如 '0.9.5'）时，
    // 与 '0.0.0-dev' 的字面量比较会被 TS2367 误判为恒真。
    const baked = String(BUILD_VERSION);
    if (baked && baked !== '0.0.0-dev') return baked;
    const file = this.versionFile();
    if (!existsSync(file)) {
      try {
        writeFileSync(file, JSON.stringify({ version: DEFAULT_VERSION }, null, 2) + '\n', 'utf8');
      } catch (e) {
        this.logger.warn(`创建 version.json 失败: ${String(e)}`);
      }
      return DEFAULT_VERSION;
    }
    try {
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: string };
      return typeof parsed.version === 'string' && parsed.version.trim() ? parsed.version.trim() : DEFAULT_VERSION;
    } catch {
      return DEFAULT_VERSION;
    }
  }

  /** 第2条：当前进程构建时的整型版本号。与 current() 同理，优先用烘焙值。 */
  currentCode(): number {
    if (Number.isInteger(BUILD_VERSION_CODE) && BUILD_VERSION_CODE > 0) return BUILD_VERSION_CODE;
    // 兜底：烘焙缺失时读磁盘 version.json（老构建可能没有 BUILD_VERSION_CODE）
    try {
      const parsed = JSON.parse(readFileSync(this.versionFile(), 'utf8')) as { versionCode?: unknown };
      return Number.isInteger(parsed.versionCode) ? (parsed.versionCode as number) : 0;
    } catch {
      return 0;
    }
  }

  /**
   * 拉取远端最新版本元数据。
   *
   * v2.0.0-a6 修复「应用内 OTA 无法获取版本」：
   * 旧实现从 baseUrl/{version.json,version} 拉，而 baseUrl 指向带 tag 的 release 资产目录
   * （releases/download/<tag>/），那里只有 manifest.json/update.sh/project.b64 —— 没有
   * version.json，导致永远 404、latest 显示「—」。
   * 新实现优先从仓库根目录的 versions.json（raw.githubusercontent.com 稳定 URL）读取，
   * 与下载源彻底解耦；失败时才回退到 OTA 源路径（兼容自建源 / 老版离线分发）。
   */
  private async fetchLatest(): Promise<RemoteVersion | null> {
    // 1) 主路径：仓库根目录 versions.json（稳定 raw URL + 加速镜像兜底）
    const meta = await fetchVersionMeta();
    if (meta) {
      return {
        version: meta.version,
        versionCode: meta.versionCode,
        changelog: meta.changelog,
      };
    }

    // 2) 回退：自建/老源仍从 baseUrl/{version.json,version} 读（兼容 OTA_ALLOW_ANY_SOURCE 场景）
    const source = await this.appConfig.getOtaSource();
    if (!source) {
      this.logger.debug('未配置 OTA 更新源且根目录版本元数据不可达，跳过版本检查');
      return null;
    }
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 4000);
      const query = source.shareCode ? `?sharecode=${source.shareCode}` : '';
      try {
        for (const endpoint of ['/version.json', '/version']) {
          const res = await fetch(`${source.baseUrl}${endpoint}${query}`, { signal: controller.signal });
          if (res.status === 404) continue;
          if (!res.ok) return null;
          const data = (await res.json()) as RemoteVersion;
          const hasCode = Number.isInteger(data.versionCode);
          const hasVersion = typeof data.version === 'string' && data.version.trim().length > 0;
          return hasCode || hasVersion ? data : null;
        }
        return null;
      } finally {
        clearTimeout(timer);
      }
    } catch (e) {
      this.logger.warn(`检查版本失败: ${String(e)}`);
      return null;
    }
  }

  async latest(): Promise<string | null> {
    const value = await this.fetchCached();
    return value?.version ?? null;
  }

  private async fetchCached(): Promise<RemoteVersion | null> {
    const source = await this.appConfig.getOtaSource();
    const baseUrl = source?.baseUrl ?? '';
    // 更新源换了就立刻作废缓存，否则改完地址还显示旧源的版本号
    if (this.cache && this.cache.baseUrl === baseUrl && Date.now() - this.cache.at < CACHE_TTL_MS) {
      return this.cache.value;
    }
    if (this.inflight) return this.inflight;
    this.inflight = this.fetchLatest()
      .then((value) => {
        this.cache = { value, at: Date.now(), baseUrl };
        return value;
      })
      .catch(() => null)
      .finally(() => {
        this.inflight = null;
      });
    return this.inflight;
  }

  /** 清空远端版本缓存（关于页「检查更新」强制回源用） */
  clearCache(): void {
    this.cache = null;
  }

  async info(): Promise<VersionInfo> {
    const remote = await this.fetchCached();
    const current = this.current();
    const latest = remote?.version ?? null;
    const currentCode = this.currentCode();
    const latestCode = Number.isInteger(remote?.versionCode) ? (remote!.versionCode as number) : null;
    const source = await this.appConfig.getOtaSource();
    const updateAvailable = isUpdateAvailable(currentCode, latestCode, latest, current);
    return {
      current,
      latest,
      updateAvailable,
      changelog: typeof remote?.changelog === 'string' ? remote.changelog : '',
      checkedAt: remote ? new Date() : null,
      source: source?.baseUrl ?? null,
      currentCode,
      latestCode,
    };
  }
}

/**
 * 第2条：更新判据——优先用整型 versionCode；两端都有 code 时只比整数
 *（展示版本含 -a1 等预发布后缀不适用字典序）。任一端缺 code 时回退语义版本字符串比较。
 */
export function isUpdateAvailable(
  currentCode: number,
  latestCode: number | null,
  latest: string | null,
  current: string,
): boolean {
  if (currentCode > 0 && latestCode !== null) return latestCode > currentCode;
  return !!latest && compareVersions(latest, current) > 0;
}

/** 简单语义化版本比较：0.4.1 > 0.4.0；仅用于兼容无 versionCode 的老源 */
export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((x) => Number.parseInt(x, 10) || 0);
  const pb = b.split('.').map((x) => Number.parseInt(x, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}
