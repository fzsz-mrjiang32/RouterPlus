import { describe, expect, it } from 'vitest';
import {
  DEVICE_ID_KEY_PATTERNS,
  extractDeviceIds,
  isDeviceIdKey,
  isValidDeviceIdValue,
  MAX_DEVICE_IDS_PER_REQUEST,
} from '../src/traffic/device-identity';

describe('DEVICE_ID_KEY_PATTERNS 命名清单（Q6 拍板：常量不可配置）', () => {
  it('常量包含 deviceid / device_id / device-id 三种词根', () => {
    expect(DEVICE_ID_KEY_PATTERNS).toContain('deviceid');
    expect(DEVICE_ID_KEY_PATTERNS).toContain('device_id');
    expect(DEVICE_ID_KEY_PATTERNS).toContain('device-id');
  });
});

describe('isDeviceIdKey（大小写不敏感 + 前缀/后缀匹配）', () => {
  it('精确与前缀命中', () => {
    expect(isDeviceIdKey('deviceId')).toBe(true);
    expect(isDeviceIdKey('DEVICEID')).toBe(true);
    expect(isDeviceIdKey('deviceIdXxx')).toBe(true);
  });
  it('后缀命中（xxxDeviceId）', () => {
    expect(isDeviceIdKey('clientDeviceId')).toBe(true);
    expect(isDeviceIdKey('device_id')).toBe(true);
    expect(isDeviceIdKey('Device-Id')).toBe(true);
  });
  it('无关键不命中', () => {
    expect(isDeviceIdKey('userId')).toBe(false);
    expect(isDeviceIdKey('token')).toBe(false);
    expect(isDeviceIdKey('')).toBe(false);
    expect(isDeviceIdKey('devices')).toBe(false);
  });
});

describe('isValidDeviceIdValue（非空、4~128、字符白名单）', () => {
  it('合法值', () => {
    expect(isValidDeviceIdValue('6C5B2636DF447485')).toBe(true);
    expect(isValidDeviceIdValue('a.b_c:d-e')).toBe(true);
  });
  it('过短 / 过长 / 非法字符拒绝', () => {
    expect(isValidDeviceIdValue('abc')).toBe(false);
    expect(isValidDeviceIdValue('a'.repeat(129))).toBe(false);
    expect(isValidDeviceIdValue('{"a":1}')).toBe(false);
    expect(isValidDeviceIdValue('a b')).toBe(false);
    expect(isValidDeviceIdValue('')).toBe(false);
    expect(isValidDeviceIdValue(123)).toBe(false);
  });
});

describe('extractDeviceIds 三来源提取', () => {
  it('URL 查询参数命中（deviceId / deviceIdXxx / xxxDeviceId）', () => {
    const out = extractDeviceIds({
      query: { deviceId: '6C5B2636DF447485', deviceIdType: 'AND', clientDeviceId: 'a.b-c_d:1' },
    });
    expect(out).toEqual(['6C5B2636DF447485', 'a.b-c_d:1']);
  });

  it('x-www-form-urlencoded 请求体命中；畸形体不 throw 返回空', () => {
    expect(
      extractDeviceIds({
        query: {},
        reqBodyText: 'userName=u1&deviceId=6C5B2636DF447485&pwd=x',
        reqContentType: 'application/x-www-form-urlencoded',
      }),
    ).toEqual(['6C5B2636DF447485']);
    // 畸形体（%zz 非法编码）：URLSearchParams 宽容处理，不抛错
    expect(() =>
      extractDeviceIds({
        query: {},
        reqBodyText: 'a=%zz&deviceId=abcdef',
        reqContentType: 'application/x-www-form-urlencoded',
      }),
    ).not.toThrow();
  });

  it('JSON 请求体两层内命中；深层不提取', () => {
    const body = JSON.stringify({ deviceId: '6C5B2636DF447485', data: { subDeviceId: 'abcdef1234', deep: { deviceId: 'deep9999' } } });
    const out = extractDeviceIds({ query: {}, reqBodyText: body, reqContentType: 'application/json' });
    expect(out).toContain('6C5B2636DF447485');
    expect(out).toContain('abcdef1234');
    expect(out).not.toContain('deep9999');
  });

  it('非法 JSON 体静默返回空（不 throw，转发不受影响）', () => {
    expect(
      extractDeviceIds({ query: {}, reqBodyText: '{not-json', reqContentType: 'application/json' }),
    ).toEqual([]);
  });

  it('同请求去重 + 单请求最多 5 个（防异常注入撑爆表）', () => {
    const query: Record<string, string> = {};
    for (let i = 0; i < 10; i++) query[`deviceId${i}`] = `aaaa${i}`;
    query.deviceId = 'aaaa0'; // 与 deviceId0 重复
    const out = extractDeviceIds({ query });
    expect(out.length).toBe(MAX_DEVICE_IDS_PER_REQUEST);
    expect(new Set(out).size).toBe(out.length);
  });

  it('值校验拒绝把整段 JSON 串当 deviceId', () => {
    expect(
      extractDeviceIds({ query: { deviceId: '{"huge":"object"}' } }),
    ).toEqual([]);
  });

  it('query 数组值也能提取', () => {
    expect(extractDeviceIds({ query: { deviceId: ['aaaa1', 'bbbb2'] } })).toEqual(['aaaa1', 'bbbb2']);
  });

  it('全空入参不 throw', () => {
    expect(extractDeviceIds({})).toEqual([]);
    expect(extractDeviceIds({ query: null, reqBodyText: null, reqContentType: null })).toEqual([]);
  });
});
