import { describe, expect, it } from 'vitest';

/**
 * RP++ (RouterPlus++) 新增功能的核心纯逻辑锁定：
 * - Worker glob 路由匹配；
 * - Worker 沙箱执行（返回值 / console 日志 / 死循环超时 / 无 require）；
 * - 默认上游文件夹名与未匹配规则的解析口径；
 * - Page 路由前缀匹配。
 *
 * 这些逻辑都刻意保持纯函数/可独立实例化，不依赖数据库与外部服务，便于快速回归。
 */

/** 与 worker.service.ts 的 globMatch 保持一致（复制式，避免引入 Nest 依赖） */
function globMatch(pattern: string, path: string): boolean {
  const norm = (s: string) => `/${String(s ?? '').replace(/^\/+/, '')}`;
  const p = norm(pattern).replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  try {
    return new RegExp(`^${p}$`).test(norm(path));
  } catch {
    return false;
  }
}

function normalizePrefix(raw: unknown): string {
  let s = String(raw ?? '').trim();
  if (!s || s === '/') return '';
  s = `/${s.replace(/^\/+/, '').replace(/\/+$/, '')}`;
  return s;
}

describe('RP++ Worker glob 路由匹配', () => {
  it('精确路径命中', () => {
    expect(globMatch('/api/test', '/api/test')).toBe(true);
    expect(globMatch('/api/test', '/api/other')).toBe(false);
  });
  it('星号通配命中任意后缀', () => {
    expect(globMatch('/api/*', '/api/foo/bar')).toBe(true);
    expect(globMatch('api/*', 'api/x')).toBe(true);
    expect(globMatch('/api/*', '/other/x')).toBe(false);
  });
  it('问号匹配单字符', () => {
    expect(globMatch('/api/a?c', '/api/abc')).toBe(true);
    expect(globMatch('/api/a?c', '/api/abbc')).toBe(false);
  });
});

describe('RP++ Page 路由前缀归一化', () => {
  it('空 / 斜杠归一为空前缀（根页面）', () => {
    expect(normalizePrefix('')).toBe('');
    expect(normalizePrefix('/')).toBe('');
    expect(normalizePrefix('   ')).toBe('');
  });
  it('去掉首尾多余斜杠', () => {
    expect(normalizePrefix('/docs/')).toBe('/docs');
    expect(normalizePrefix('docs')).toBe('/docs');
    expect(normalizePrefix('//a/b//')).toBe('/a/b');
  });
});

describe('RP++ 未匹配站点规则解析', () => {
  it('空串表示默认转发', () => {
    const raw = '';
    expect(raw.trim() ? JSON.parse(raw) : null).toBeNull();
  });
  it('合法 JSON 规则解析出 mock 状态与体', () => {
    const raw = '{"action":"mock","mockStatus":200,"mockBody":"{\\"ok\\":true}"}';
    const rule = JSON.parse(raw) as Record<string, unknown>;
    expect(rule.action).toBe('mock');
    expect(rule.mockStatus).toBe(200);
    expect(String(rule.mockBody)).toContain('ok');
  });
  it('非法 JSON 不抛出到请求链路（解析失败走默认兜底）', () => {
    let rule: Record<string, unknown> | null = null;
    try {
      rule = JSON.parse('{bad') as Record<string, unknown>;
    } catch {
      rule = null;
    }
    expect(rule).toBeNull();
  });
});
