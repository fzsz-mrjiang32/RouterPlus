/**
 * 应用内「检查更新」版本元数据回归（v2.0.0-a6）。
 *
 * 钉住两条约定：
 *   1. 应用内从仓库根目录 versions.json（raw.githubusercontent.com 稳定 URL）读最新版本，
 *      不再依赖带 tag 的 release 资产目录（那里没有 version.json → 404）。
 *   2. 候选 URL 全部过白名单；fetch 失败/非法数据一律安全返回 null，不阻塞控制台。
 */
import { describe, expect, it, vi } from 'vitest';
import {
  fetchVersionMeta,
  normalizeVersionMeta,
  versionMetaCandidateUrls,
  OFFICIAL_REPO_SLUG,
} from '../src/version/version-meta';

function mockResponse(ok: boolean, body: string) {
  return { ok, status: ok ? 200 : 404, text: async () => body } as unknown as Response;
}

describe('versionMetaCandidateUrls', () => {
  it('首选官方 raw 稳定 URL（main/versions.json，不带 tag），含国内加速镜像兜底', () => {
    const urls = versionMetaCandidateUrls();
    expect(urls[0]).toBe(`https://raw.githubusercontent.com/${OFFICIAL_REPO_SLUG}/main/versions.json`);
    expect(urls.length).toBeGreaterThan(1);
    expect(urls.some((u) => u.includes('gh-proxy.com'))).toBe(true);
    for (const u of urls) expect(u).toContain('versions.json');
  });

  it('OTA_VERSION_META_URL 覆盖源必须过仓库白名单，否则忽略', () => {
    const prev = process.env.OTA_VERSION_META_URL;
    try {
      process.env.OTA_VERSION_META_URL = 'https://evil.com/main/versions.json,https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/versions.json';
      const urls = versionMetaCandidateUrls();
      expect(urls[0]).toBe('https://raw.githubusercontent.com/fzsz-mrjiang32/RouterPlus/main/versions.json');
      expect(urls.every((u) => !u.includes('evil.com'))).toBe(true);
    } finally {
      if (prev === undefined) delete process.env.OTA_VERSION_META_URL;
      else process.env.OTA_VERSION_META_URL = prev;
    }
  });
});

describe('normalizeVersionMeta', () => {
  it('接受 { latest: {...} } 与扁平 {...} 两种形状', () => {
    const latest = { version: '2.0.0-a6', versionCode: 105, tag: 'v2.0.0-a6', changelog: '修复' };
    expect(normalizeVersionMeta({ latest, versions: [] })?.versionCode).toBe(105);
    expect(normalizeVersionMeta(latest)?.version).toBe('2.0.0-a6');
  });

  it('versionCode 非法或 version 缺失返回 null（数字优先判据）', () => {
    expect(normalizeVersionMeta({ version: '2.0.0-a6' })).toBeNull();
    expect(normalizeVersionMeta({ versionCode: 105 })).toBeNull();
    expect(normalizeVersionMeta({ version: '2.0.0-a6', versionCode: 0 })).toBeNull();
    expect(normalizeVersionMeta(null)).toBeNull();
  });
});

describe('fetchVersionMeta', () => {
  it('第一个候选源返回有效元数据即采用，不再请求后续镜像', async () => {
    const body = JSON.stringify({ latest: { version: '2.0.0-a6', versionCode: 105, changelog: '修版本检查' } });
    const doFetch = vi.fn(async () => mockResponse(true, body));
    const entry = await fetchVersionMeta({ fetchImpl: doFetch as unknown as typeof fetch });
    expect(entry?.version).toBe('2.0.0-a6');
    expect(entry?.versionCode).toBe(105);
    expect(doFetch).toHaveBeenCalledTimes(1);
  });

  it('首源 404 时依次回退到镜像；全部失败返回 null', async () => {
    let call = 0;
    const body = JSON.stringify({ latest: { version: '2.0.0-a6', versionCode: 105 } });
    const doFetch = vi.fn(async () => {
      call += 1;
      return mockResponse(call === 2, call === 2 ? body : 'not found');
    });
    const entry = await fetchVersionMeta({ fetchImpl: doFetch as unknown as typeof fetch });
    expect(entry?.versionCode).toBe(105);
    expect(call).toBe(2);

    const allFail = vi.fn(async () => mockResponse(false, ''));
    expect(await fetchVersionMeta({ fetchImpl: allFail as unknown as typeof fetch })).toBeNull();
  });
});
