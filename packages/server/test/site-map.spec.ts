import { describe, expect, it } from 'vitest';
import { engineCanServeSite, toEngineSite, toEngineSites } from '../src/engine/site-map';

/**
 * v2.0.0-a3：DB Site → engine SiteRoute 映射。
 * 关键边界：page/folder 上游需要本地文件服务，Rust 数据面不支持，必须过滤掉。
 */
describe('DB Site → engine SiteRoute 映射', () => {
  const base = {
    serverNames: 'a.example.com,*.b.example.com',
    sourcePath: '/fzsz',
    targetScheme: 'https',
    targetHost: 'up.example.com',
    targetPort: 8443,
    targetPath: '/logs',
    preserveHost: false,
  };

  it('url 类型站点完整映射（snake_case 字段对齐 Rust serde）', () => {
    expect(toEngineSite(base)).toEqual({
      server_names: 'a.example.com,*.b.example.com',
      source_path: '/fzsz',
      target_scheme: 'https',
      target_host: 'up.example.com',
      target_port: 8443,
      target_path: '/logs',
      preserve_host: false,
    });
  });

  it('空上游类型按 legacy url 处理；缺端口回退 scheme 默认端口', () => {
    expect(toEngineSite({ ...base, upstreamKind: '', targetPort: null })).toMatchObject({
      target_scheme: 'https',
      target_port: 443,
    });
    expect(toEngineSite({ ...base, targetScheme: 'http', targetPort: 0 })).toMatchObject({
      target_scheme: 'http',
      target_port: 80,
    });
  });

  it('page/folder 上游与无 host 站点被过滤，不下发给 engine', () => {
    expect(engineCanServeSite({ ...base, upstreamKind: 'page', upstreamRef: 'p1' } as never)).toBe(false);
    expect(engineCanServeSite({ ...base, upstreamKind: 'folder' })).toBe(false);
    expect(engineCanServeSite({ ...base, targetHost: '' })).toBe(false);
    const mapped = toEngineSites([
      base,
      { ...base, upstreamKind: 'page', targetHost: 'p.example.com' },
      { ...base, targetHost: '' },
    ]);
    expect(mapped).toHaveLength(1);
    expect(mapped[0].target_host).toBe('up.example.com');
  });
});
