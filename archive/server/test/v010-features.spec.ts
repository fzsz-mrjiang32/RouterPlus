import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Site } from '@prisma/client';
import { normalizePolicy } from '../src/strategy/strategy.service';
import { parsePortBindings, sitePortBindings } from '../src/gateway/site.service';

const ROOT = path.resolve(fileURLToPath(import.meta.url), '../..');

describe('v0.10.0 G2 动态模块：未知字段（计划/原因）原样保留', () => {
  it('normalizePolicy 保留「计划」「原因」未知顶层字段', () => {
    const out = normalizePolicy({
      strategy: { strategyName: 'demo', strategyType: 1 },
      计划: '每周一更新',
      原因: '灰度验证',
    } as Record<string, unknown>);
    expect(out['计划']).toBe('每周一更新');
    expect(out['原因']).toBe('灰度验证');
  });

  it('未知对象字段也保留', () => {
    const out = normalizePolicy({
      strategy: { strategyName: 'demo', strategyType: 1 },
      customModule: { a: 1, b: [2, 3] },
    } as Record<string, unknown>);
    expect(out['customModule']).toEqual({ a: 1, b: [2, 3] });
  });
});

describe('v0.10.0 G9 站点多端口绑定', () => {
  function site(patch: Partial<Site>): Site {
    return {
      id: 's1', name: 'demo', enabled: true, listenPort: 80, tlsPort: 443,
      protocols: 'legacy', serverNames: 'a.example.com', sourcePath: '', tls: false,
      certificateId: null, targetScheme: 'https', targetHost: 'up', targetPort: 443,
      targetPath: '', preserveHost: false, identityModuleId: null, extraHeaders: '{}',
      isConsole: false, orderNo: 100, note: null, createdAt: new Date(0), updatedAt: new Date(0),
      ...patch,
    } as Site;
  }

  it('parsePortBindings 解析端口+证书，过滤非法端口', () => {
    const parsed = parsePortBindings(JSON.stringify([
      { port: 80, tls: false },
      { port: 443, tls: true, certificateId: 'cert-1' },
      { port: 99999, tls: true },
      { port: 0, tls: false },
    ]));
    expect(parsed).toHaveLength(2);
    expect(parsed[1]).toMatchObject({ port: 443, tls: true, certificateId: 'cert-1' });
  });

  it('sitePortBindings 优先用 portBindings，空时回退旧字段', () => {
    const multi = site({ portBindings: JSON.stringify([
      { port: 8080, tls: false },
      { port: 8443, tls: true, certificateId: 'c2' },
    ]) } as Partial<Site>);
    expect(sitePortBindings(multi).map((b) => b.port)).toEqual([8080, 8443]);

    const legacy = site({});
    expect(sitePortBindings(legacy)).toEqual([{ port: 80, tls: false }]);
  });

  it('非法 JSON 回退旧字段而不是抛错', () => {
    const bad = site({ portBindings: 'not-json' } as Partial<Site>);
    expect(() => sitePortBindings(bad)).not.toThrow();
    expect(sitePortBindings(bad).length).toBeGreaterThan(0);
  });
});

describe('v0.10.0 G3 OTA 保护 upload 目录', () => {
  const ota = readFileSync(path.join(ROOT, '..', '..', 'scripts', 'ota', 'update.sh'), 'utf8');
  const deploy = readFileSync(path.join(ROOT, '..', '..', 'scripts', 'deploy.sh'), 'utf8');

  it('OTA update.sh 的保留清单含 upload 目录', () => {
    expect(ota).toContain('packages/server/upload');
    expect(ota).toContain('packages/server/data/upload');
  });

  it('deploy.sh 备份 upload 目录', () => {
    expect(deploy).toContain('cp -a "$up" "$BK/upload.');
  });
});
