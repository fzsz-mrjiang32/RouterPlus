/**
 * OTA 更新源预设 + 测速（v2.0.0-a14）。
 *
 * 背景：此前更新源是设置页手填任意 URL，用户容易填错/填到不可信地址，且不知道哪个快。
 * 现在锁定为「GitHub 官方 + 国内加速站」这一组权威源（全部指向同一官方仓库 release），
 * 并对每个源并发探测 `/version.json` 计时，UI 展示延迟，一键切换。
 *
 * 安全：候选源全部来自本文件的白名单常量，不接受前端传入任意地址；
 * 切换仍复用 updateOtaFullUrl → parseOtaFullUrl → normalize 系列/白名单 校验链。
 */

/** 官方仓库 slug（与 config.resolver / scripts 同口径） */
const REPO_SLUG = 'fzsz-mrjiang32/RouterPlus';
/** 预设的 tag：指向最新正式预发布；实际以各源 version.json 为准 */
const RELEASE_TAG = 'v2.0.0-b1-1';

export interface OtaSourcePreset {
  /** 稳定标识（前端 key） */
  id: string;
  /** 展示名 */
  label: string;
  /** 完整 base URL（指向 release 资产目录） */
  baseUrl: string;
  /** 是否国内加速站 */
  accelerated: boolean;
}

/** GitHub 官方 + 国内加速站。所有 URL 都带官方仓库 slug，满足 isTrustedOtaSource 的路径校验。 */
export const OTA_SOURCE_PRESETS: readonly OtaSourcePreset[] = [
  {
    id: 'github',
    label: 'GitHub 官方',
    baseUrl: `https://github.com/${REPO_SLUG}/releases/download/${RELEASE_TAG}`,
    accelerated: false,
  },
  {
    id: 'ghproxy',
    label: 'gh-proxy 加速',
    baseUrl: `https://gh-proxy.com/https://github.com/${REPO_SLUG}/releases/download/${RELEASE_TAG}`,
    accelerated: true,
  },
  {
    id: 'ghfast',
    label: 'ghfast 加速',
    baseUrl: `https://ghfast.top/https://github.com/${REPO_SLUG}/releases/download/${RELEASE_TAG}`,
    accelerated: true,
  },
  {
    id: 'moeyy',
    label: 'moeyy 加速',
    baseUrl: `https://github.moeyy.xyz/https://github.com/${REPO_SLUG}/releases/download/${RELEASE_TAG}`,
    accelerated: true,
  },
];

export interface OtaSourceLatency {
  id: string;
  label: string;
  baseUrl: string;
  accelerated: boolean;
  /** 探测延迟（ms）；-1 表示失败/超时 */
  latencyMs: number;
  reachable: boolean;
}

const PROBE_TIMEOUT_MS = 4000;

/** 探测单个源的响应延迟：GET {baseUrl}/version.json，测到首字节视为可达。 */
export async function probeOtaSource(src: OtaSourcePreset): Promise<OtaSourceLatency> {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetch(`${src.baseUrl}/version.json`, {
      signal: controller.signal,
      redirect: 'follow',
    });
    // 404 也说明源可达（只是该 tag 无 version.json），仍算 reachable
    const reachable = res.ok || res.status === 404;
    return {
      id: src.id,
      label: src.label,
      baseUrl: src.baseUrl,
      accelerated: src.accelerated,
      latencyMs: Date.now() - started,
      reachable,
    };
  } catch {
    return {
      id: src.id,
      label: src.label,
      baseUrl: src.baseUrl,
      accelerated: src.accelerated,
      latencyMs: -1,
      reachable: false,
    };
  } finally {
    clearTimeout(timer);
  }
}

/** 并发探测全部预设源；顺序与预设一致（前端稳定展示）。 */
export async function probeAllOtaSources(): Promise<OtaSourceLatency[]> {
  return Promise.all(OTA_SOURCE_PRESETS.map(probeOtaSource));
}
