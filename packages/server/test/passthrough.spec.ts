import { describe, expect, it } from 'vitest';
import { computePassthroughTarget } from '../src/proxy/proxy.middleware';
import { validateExternalTargetUrl } from '../src/common/ssrf';

describe('computePassthroughTarget：透传三种 pathMode（F10.17）', () => {
  const base = { passthroughUrl: 'https://target.example.com/v2' };

  it('prefix：带原请求路径与查询串', () => {
    const url = computePassthroughTarget(base, 'user/login', 'a=1&deviceId=abc');
    expect(url?.toString()).toBe('https://target.example.com/v2/user/login?a=1&deviceId=abc');
  });

  it('custom：指定前缀拼接原路径', () => {
    const url = computePassthroughTarget({ ...base, passthroughPathMode: 'custom', passthroughPathPrefix: '/gateway' }, 'user/info', '');
    expect(url?.toString()).toBe('https://target.example.com/v2/gatewayuser/info');
  });

  it('fixed：固定路径不拼接原路径，仅保留查询串', () => {
    const url = computePassthroughTarget({ ...base, passthroughPathMode: 'fixed', passthroughPathPrefix: 'health' }, 'user/info', 'q=1');
    expect(url?.toString()).toBe('https://target.example.com/v2/health?q=1');
  });

  it('非法 URL / 非法协议 → null（调用方降级 inherit）', () => {
    expect(computePassthroughTarget({ passthroughUrl: '' }, 'a', '')).toBeNull();
    expect(computePassthroughTarget({ passthroughUrl: 'not-a-url' }, 'a', '')).toBeNull();
    expect(computePassthroughTarget({ passthroughUrl: 'ftp://x.com' }, 'a', '')).toBeNull();
  });

  it('计算异常不 throw（畸形前缀）', () => {
    expect(() => computePassthroughTarget({ ...base, passthroughPathPrefix: '///' }, '', '')).not.toThrow();
  });
});

describe('validateExternalTargetUrl：SSRF 防护（保存时校验）', () => {
  it('公网 http/https 通过并归一化', () => {
    expect(validateExternalTargetUrl('https://api.example.com/base')).toBe('https://api.example.com/base');
    expect(validateExternalTargetUrl('http://1.2.3.4:8080/x')).toBe('http://1.2.3.4:8080/x');
  });

  it('私网 / 本机 / 内部域名一律拒绝', () => {
    for (const bad of [
      'http://127.0.0.1:8080',
      'http://10.0.0.5',
      'http://192.168.1.1',
      'http://172.16.0.9',
      'http://169.254.169.254',
      'http://localhost',
      'http://[::1]',
      'https://svc.internal',
      'http://0.0.0.0',
    ]) {
      expect(() => validateExternalTargetUrl(bad)).toThrow();
    }
  });

  it('非 http/https 协议拒绝', () => {
    expect(() => validateExternalTargetUrl('file:///etc/passwd')).toThrow();
    expect(() => validateExternalTargetUrl('javascript:alert(1)')).toThrow();
  });

  it('空值返回空串（inherit 模式合法）', () => {
    expect(validateExternalTargetUrl('')).toBe('');
    expect(validateExternalTargetUrl(null)).toBe('');
  });
});
