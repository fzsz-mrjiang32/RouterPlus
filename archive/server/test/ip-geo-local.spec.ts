import { describe, expect, it } from 'vitest';
import {
  isPrivateIp,
  localGeo,
  lookupGeo,
  normalizeCountry,
  normalizeRegion,
} from '../src/common/ip-geo';

/**
 * v0.11.8.1：IP 属地改本地离线库（ip2region）+ 归一化到前端/WAF 英文口径。
 * 这里钉住归一化口径一致性与私网/缓存/开关行为，确保「中国 IP 不再被白名单误拦」。
 */
describe('本地 IP 属地归一化（前后端口径一致）', () => {
  it('ISO 码与中文国名都归一到前端英文标准名', () => {
    expect(normalizeCountry('中国', 'CN')).toBe('China');
    expect(normalizeCountry('中国', '')).toBe('China');
    expect(normalizeCountry('United States', 'US')).toBe('United States');
    expect(normalizeCountry('中国香港', 'HK')).toBe('Hong Kong');
    expect(normalizeCountry('中国台湾', 'TW')).toBe('Taiwan');
    expect(normalizeCountry('中国澳门', 'MO')).toBe('Macao');
    expect(normalizeCountry('Germany', 'DE')).toBe('Germany');
    // 未知国家保留原名，不臆造
    expect(normalizeCountry('Wakanda', 'WK')).toBe('Wakanda');
  });

  it('中国省份中文名归一到前端候选表拼音（省/市/自治区后缀去除）', () => {
    expect(normalizeRegion('China', '浙江省')).toBe('Zhejiang');
    expect(normalizeRegion('China', '北京市')).toBe('Beijing');
    expect(normalizeRegion('China', '广东省')).toBe('Guangdong');
    expect(normalizeRegion('China', '内蒙古自治区')).toBe('Inner Mongolia');
    expect(normalizeRegion('China', '广西壮族自治区')).toBe('Guangxi');
    expect(normalizeRegion('China', '新疆维吾尔自治区')).toBe('Xinjiang');
    expect(normalizeRegion('China', '西藏自治区')).toBe('Tibet');
  });

  it('其他国家地区名原样保留（本地库已是英文）', () => {
    expect(normalizeRegion('United States', 'California')).toBe('California');
    expect(normalizeRegion('Germany', 'Bavaria')).toBe('Bavaria');
  });

  it('空值与占位符 0 归一为空串', () => {
    expect(normalizeRegion('China', '')).toBe('');
    expect(normalizeRegion('China', '0')).toBe('');
  });
});

describe('私网判定不查库', () => {
  it('私网/回环/ULA 判定为内网', () => {
    // fe80 链路本地地址由 isLocalMachineIp 单独判定，不属于 isPrivateIp 范畴
    for (const ip of ['127.0.0.1', '10.1.2.3', '172.20.0.3', '192.168.1.9', '::1', 'fc00::1', 'fd12::1', '::ffff:127.0.0.1']) {
      expect(isPrivateIp(ip), ip).toBe(true);
    }
  });

  it('公网 IP 不判为内网', () => {
    expect(isPrivateIp('59.82.83.38')).toBe(false);
    expect(isPrivateIp('8.8.8.8')).toBe(false);
    expect(isPrivateIp('2606:4700::1111')).toBe(false);
  });

  it('localGeo 返回内网归属', async () => {
    expect(localGeo('10.0.0.5')).toMatchObject({ country: '内网', source: 'private' });
    expect(await lookupGeo('10.0.0.5')).toMatchObject({ country: '内网', source: 'private' });
  });
});

describe('本地库查询与开关', () => {
  it('IP_GEO_ENABLED=0 时公网返回 null（不查库）', async () => {
    const prev = process.env.IP_GEO_ENABLED;
    process.env.IP_GEO_ENABLED = '0';
    try {
      expect(await lookupGeo('203.0.113.77')).toBeNull();
    } finally {
      if (prev === undefined) delete process.env.IP_GEO_ENABLED;
      else process.env.IP_GEO_ENABLED = prev;
    }
  });

  it('空 IP 返回 null', async () => {
    expect(await lookupGeo('')).toBeNull();
    expect(await lookupGeo('   ')).toBeNull();
  });

  it('真实本地库查询：中国/美国 IP 归一化到前端口径', async () => {
    // ip2region 自带离线数据，查询无需联网。用固定 IP 钉住口径。
    const cn = await lookupGeo('120.24.78.68');
    expect(cn).not.toBeNull();
    expect(cn?.country).toBe('China');
    expect(cn?.region).toBe('Guangdong');
    expect(cn?.source).toBe('local');

    const us = await lookupGeo('8.8.8.8');
    expect(us).not.toBeNull();
    expect(us?.country).toBe('United States');
    expect(us?.source).toBe('local');
  });
});
