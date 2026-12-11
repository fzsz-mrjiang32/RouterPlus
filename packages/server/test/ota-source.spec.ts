import { describe, expect, it } from 'vitest';
import {
  isTrustedOtaSource,
  normalizeOtaBaseUrl,
  normalizeOtaShareCode,
} from '../src/config/app-config.service';
import { buildOtaWrapperScript } from '../src/ota/ota.controller';

describe('normalizeOtaBaseUrl', () => {
  it('空输入表示关闭在线更新', () => {
    expect(normalizeOtaBaseUrl('')).toBe('');
    expect(normalizeOtaBaseUrl('   ')).toBe('');
    expect(normalizeOtaBaseUrl(null)).toBe('');
    expect(normalizeOtaBaseUrl(undefined)).toBe('');
  });

  it('保留协议、主机与子路径，去掉尾部斜杠', () => {
    expect(normalizeOtaBaseUrl('https://upd.example.com/dist/v1/')).toBe('https://upd.example.com/dist/v1');
    expect(normalizeOtaBaseUrl('http://10.0.0.2:9000')).toBe('http://10.0.0.2:9000');
  });

  it('丢掉 query 与 hash（分享码单独存，避免两处不一致）', () => {
    expect(normalizeOtaBaseUrl('https://upd.example.com/x?sharecode=abc#frag')).toBe('https://upd.example.com/x');
  });

  it('拒绝非 http/https 协议', () => {
    expect(() => normalizeOtaBaseUrl('file:///etc/passwd')).toThrow(/http/);
    expect(() => normalizeOtaBaseUrl('ftp://x.com')).toThrow(/http/);
    expect(() => normalizeOtaBaseUrl('javascript:alert(1)')).toThrow();
  });

  it('拒绝不是 URL 的输入', () => {
    expect(() => normalizeOtaBaseUrl('not a url')).toThrow(/合法 URL/);
  });

  // 这个值会被拼进一段 bash 脚本，所以 shell 元字符必须在入口就被挡掉，
  // 而不是依赖脚本里那对单引号兜底。
  it('拒绝 shell 元字符（命令分隔 / 替换 / 引用）', () => {
    for (const evil of [
      'https://evil.com/;rm -rf /',
      'https://evil.com/`id`',
      'https://evil.com/$(whoami)',
      "https://evil.com/a'b",
      'https://evil.com/a"b',
      'https://evil.com/a|b',
      'https://evil.com/a&b',
      'https://evil.com/a>b',
      'https://evil.com/%2e%2e%2f',
    ]) {
      expect(() => normalizeOtaBaseUrl(evil), evil).toThrow();
    }
  });

  // WHATWG URL 解析会静默剔除 tab / 换行，所以换行进不来 —— 断言「被去掉」而不是「被拒绝」
  it('换行与制表符被 URL 解析器剔除，不会残留到脚本里', () => {
    expect(normalizeOtaBaseUrl('https://evil.com/a\nb')).toBe('https://evil.com/ab');
    expect(normalizeOtaBaseUrl('https://evil.com/a\tb')).toBe('https://evil.com/ab');
  });

  it('拒绝超长地址', () => {
    expect(() => normalizeOtaBaseUrl('https://x.com/' + 'a'.repeat(400))).toThrow(/过长/);
  });
});

describe('normalizeOtaShareCode', () => {
  it('空值允许（= 不带 sharecode 参数）', () => {
    expect(normalizeOtaShareCode('')).toBe('');
    expect(normalizeOtaShareCode(undefined)).toBe('');
  });

  it('容忍用户把 sharecode= 前缀一起粘进来', () => {
    expect(normalizeOtaShareCode('sharecode=ABC123')).toBe('ABC123');
    expect(normalizeOtaShareCode('ABC-123_xyz')).toBe('ABC-123_xyz');
  });

  it('拒绝非 URL-safe 字符', () => {
    expect(() => normalizeOtaShareCode('abc&def=1')).toThrow();
    expect(() => normalizeOtaShareCode("a'b")).toThrow();
    expect(() => normalizeOtaShareCode('a b')).toThrow();
    expect(() => normalizeOtaShareCode('a'.repeat(200))).toThrow();
  });
});

describe('v0.11.8.1：OTA 权威源白名单（替代签名验签）', () => {
  const SLUG = 'fzsz-mrjiang32/node-proxy-mitm';

  it('GitHub / GitHubusercontent / gh-proxy 权威域名放行', () => {
    for (const url of [
      'https://github.com/fzsz-mrjiang32/node-proxy-mitm',
      'https://raw.githubusercontent.com/fzsz-mrjiang32/node-proxy-mitm/main',
      'https://api.github.com/repos/fzsz-mrjiang32/node-proxy-mitm/releases',
      'https://gh-proxy.com/https://github.com/fzsz-mrjiang32/node-proxy-mitm',
      'https://cdn.gh-proxy.com/https://raw.githubusercontent.com/fzsz-mrjiang32/node-proxy-mitm/main',
      'https://ghfast.top/https://github.com/fzsz-mrjiang32/node-proxy-mitm/releases/download/v0.11.8-rc1',
      'https://github.com/fzsz-mrjiang32/node-proxy-mitm/releases/latest/download',
    ]) {
      expect(isTrustedOtaSource(url), url).toBe(true);
    }
  });

  // 域名白名单只挡「别的网站」，挡不住「同一个 GitHub 上的别的仓库」——
  // 任何人都能建一个 releases 放自己的 manifest，所以路径必须带官方 slug。
  it('同域名下的其它仓库不放行（否则任意 GitHub 仓库都能当更新源）', () => {
    for (const url of [
      'https://github.com/some-attacker/evil-repo/releases/download/v1',
      'https://raw.githubusercontent.com/some-attacker/evil/main/ota',
      'https://gh-proxy.com/https://github.com/some-attacker/evil/releases/download/v1',
      'https://github.com/fzsz-mrjiang32/node-proxy-mitm-evil/releases/download/v1',
    ]) {
      expect(isTrustedOtaSource(url), url).toBe(false);
    }
  });

  it('fork 可通过 OTA_TRUSTED_REPOS / 显式入参换 slug', () => {
    const fork = 'myorg/my-fork';
    expect(isTrustedOtaSource('https://github.com/myorg/my-fork/releases/download/v1', [fork])).toBe(true);
    expect(isTrustedOtaSource('https://github.com/myorg/my-fork/releases/download/v1')).toBe(false);
    expect(isTrustedOtaSource('https://github.com/fzsz-mrjiang32/node-proxy-mitm', [SLUG])).toBe(true);
  });

  it('第三方域名一律拒绝（不可cfg任意源下发脚本）', () => {
    for (const url of [
      'https://evil.com/dist',
      'https://github.com.evil.com/dist',
      'https://notgithub.com/dist',
      'https://gh-proxy.com.evil.com/x',
      'ftp://github.com/fzsz-mrjiang32/node-proxy-mitm',
      'not a url',
    ]) {
      expect(isTrustedOtaSource(url), url).toBe(false);
    }
  });

  it('www 前缀被归一化，不影响判定', () => {
    expect(isTrustedOtaSource('https://www.github.com/fzsz-mrjiang32/node-proxy-mitm')).toBe(true);
    expect(isTrustedOtaSource('https://www.gh-proxy.com/https://github.com/fzsz-mrjiang32/node-proxy-mitm')).toBe(true);
  });
});

describe('buildOtaWrapperScript', () => {
  const files = {
    'update.sh': 'a'.repeat(64),
    'project.b64': 'b'.repeat(64),
  };

  it('包装脚本：project sha 与版本通过环境变量传给 update.sh，update.sh 不需要可执行位', () => {
    const script = buildOtaWrapperScript('/data/ota/update-1.sh', '/var/log/cloudctl-ota.log', files['project.b64'], '0.11.8-rc1');
    expect(script).toContain('set -euo pipefail');
    expect(script).toContain('/var/log/cloudctl-ota.log');
    expect(script).toContain(`OTA_PROJECT_SHA256='${files['project.b64']}'`);
    expect(script).toContain(`bash '/data/ota/update-1.sh'`);
    expect(script).not.toContain('/tmp/');
  });
});
