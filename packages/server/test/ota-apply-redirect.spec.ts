/**
 * 「立即更新」拉 manifest / update.sh 的下载链路回归测试。
 *
 * 根因：GitHub release 下载接口固定 302 到 CDN，而 requestUpstream 底层是
 * node 原生 http/https request，不像 fetch/curl 自动跟随重定向；旧实现直接把
 * 302 当失败 → 上层返回 502，导致「立即更新」不可用。同时 update.sh 只请求
 * 历史别名 `update-script`，与发布脚本实际上传的 `update.sh` 不符 → 404 → 502。
 *
 * 本测试覆盖：
 *   1. 302 跟随到权威 CDN 后取到正文（成功路径）；
 *   2. 重定向到不可信主机被拒（开放重定向防护）；
 *   3. 重定向超过上限被拒（防环）；
 *   4. update.sh 404 时回退到 update-script；
 *   5. 两者都 404 时明确失败。
 */
import { describe, expect, it, vi, beforeEach } from 'vitest';
import { createHash } from 'node:crypto';
import type { UpstreamResponse } from '../src/proxy/upstream-client';

const requestUpstreamMock = vi.fn();
vi.mock('../src/proxy/upstream-client', () => ({
  requestUpstream: (...args: unknown[]) => requestUpstreamMock(...args),
}));

// 在 import controller 之前完成 mock 提升；vi.mock 会被 vitest 提升到顶部执行
import { OtaController } from '../src/ota/ota.controller';
import { isTrustedOtaAssetHost } from '../src/config/app-config.service';

function mockUp(status: number, body = '', location?: string): UpstreamResponse {
  return {
    status,
    headers: location ? { location } : {},
    body: Buffer.from(body),
    remoteIp: '1.2.3.4',
    remotePort: 443,
    httpVersion: '1.1',
    tlsVersion: 'TLSv1.3',
    reused: false,
    timing: { dnsMs: 0, tcpMs: 0, tlsMs: 0, ttfbMs: 0, downloadMs: 0, totalMs: 0 },
  };
}

const SCRIPT_BODY = '#!/bin/bash\necho rpplus-ota\n';
const SCRIPT_SHA = createHash('sha256').update(Buffer.from(SCRIPT_BODY, 'utf8')).digest('hex');
const VALID_MANIFEST = JSON.stringify({
  version: '2.0.0-a10',
  generatedAt: '2026-12-14T09:27:20.835+08:00',
  files: { 'update.sh': SCRIPT_SHA, 'project.b64': 'b'.repeat(64) },
});

function makeController(baseUrl = 'https://github.com/fzsz-mrjiang32/RouterPlus/releases/download/v2.0.0-a10') {
  const appConfig = {
    getOtaSource: vi.fn().mockResolvedValue({ baseUrl, shareCode: '' }),
  };
  const versionService = { clearCache: vi.fn() };
  // 只需要 controller 用到的两个依赖，用最小类型断言绕过 Nest 构造签名
  const controller = new OtaController(appConfig as never, versionService as never);
  return { controller, appConfig, versionService };
}

describe('isTrustedOtaAssetHost（重定向落点校验）', () => {
  it('放行 GitHub release 资产 CDN 与 gh-proxy 镜像', () => {
    expect(isTrustedOtaAssetHost('https://release-assets.githubusercontent.com/github-production-release-asset/1?x=y')).toBe(true);
    expect(isTrustedOtaAssetHost('https://objects.githubusercontent.com/x')).toBe(true);
    expect(isTrustedOtaAssetHost('https://cdn.gh-proxy.com/https://github.com/x')).toBe(true);
  });

  it('拒绝任意第三方主机与 file 协议', () => {
    expect(isTrustedOtaAssetHost('https://evil.com/update.sh')).toBe(false);
    expect(isTrustedOtaAssetHost('file:///etc/passwd')).toBe(false);
  });
});

describe('OtaController.apply 下载链路', () => {
  beforeEach(() => {
    requestUpstreamMock.mockReset();
    // 默认关闭应急放行，确保开放重定向防护生效
    delete process.env.OTA_ALLOW_ANY_SOURCE;
  });

  it('跟随 302 到权威 CDN 后成功启动更新', async () => {
    const cdn = 'https://release-assets.githubusercontent.com/asset/1';
    requestUpstreamMock
      // manifest：先 302 再 200
      .mockResolvedValueOnce(mockUp(302, '', cdn))
      .mockResolvedValueOnce(mockUp(200, VALID_MANIFEST))
      // update.sh：先 302 再 200，正文哈希与 manifest 一致
      .mockResolvedValueOnce(mockUp(302, '', cdn))
      .mockResolvedValueOnce(mockUp(200, SCRIPT_BODY));

    const { controller } = makeController();
    const result = await controller.apply();
    expect(result.ok).toBe(true);
    expect(result.version).toBe('2.0.0-a10');
  });

  it('重定向到不可信主机时拒绝（502）', async () => {
    requestUpstreamMock.mockResolvedValueOnce(mockUp(302, '', 'https://evil.com/mirror/manifest.json'));
    const { controller } = makeController();
    await expect(controller.apply()).rejects.toMatchObject({
      status: 502,
      response: { msg: expect.stringContaining('不可信主机') },
    });
  });

  it('重定向超过上限时拒绝（防环）', async () => {
    // 每次都 302 到同一个权威 CDN，靠跳数上限终止
    const cdn = 'https://objects.githubusercontent.com/loop';
    requestUpstreamMock.mockResolvedValue(mockUp(302, '', cdn));
    const { controller } = makeController();
    await expect(controller.apply()).rejects.toMatchObject({ status: 502 });
  });

  it('update.sh 404 时回退到 update-script 成功', async () => {
    requestUpstreamMock
      .mockResolvedValueOnce(mockUp(200, VALID_MANIFEST))
      // update.sh 404
      .mockResolvedValueOnce(mockUp(404))
      // update-script 命中
      .mockResolvedValueOnce(mockUp(200, SCRIPT_BODY));

    const { controller } = makeController();
    const result = await controller.apply();
    expect(result.ok).toBe(true);
  });

  it('update.sh 与 update-script 都失败时明确报错', async () => {
    requestUpstreamMock
      .mockResolvedValueOnce(mockUp(200, VALID_MANIFEST))
      .mockResolvedValueOnce(mockUp(404))
      .mockResolvedValueOnce(mockUp(404));

    const { controller } = makeController();
    await expect(controller.apply()).rejects.toMatchObject({
      status: 502,
      response: { msg: expect.stringContaining('ota_script_failed') },
    });
  });
});
