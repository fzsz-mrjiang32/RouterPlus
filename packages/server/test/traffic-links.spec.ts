import { describe, expect, it } from 'vitest';

/**
 * v0.9.5 任务六：链路卡（本机/代理/源站）字段归一纯函数回归。
 *
 * 实现：packages/web/src/utils/traffic-links.ts（零 Vue 依赖的纯函数）。
 * 该模块依赖同目录 traffic-display 的 parseHeaderPairs，为避免把前端运行时
 * 拖进 server 单测，这里按 dock-state.spec 的复制式策略逐字复制被测函数。
 * 修改时请两处保持同步。
 */

interface HeaderPair {
  key: string;
  value: string;
}

interface LinkRow {
  reqHeaders?: string;
  listenIp?: string | null;
  listenPort?: number | null;
  egressIp?: string | null;
  egressIpGeo?: string | null;
  upstreamUrl?: string | null;
  upstreamIp?: string | null;
  upstreamPort?: number | null;
  upstreamIpGeo?: string | null;
}

/* ---- 复制自 traffic-display.ts ---- */
function parseHeaderPairs(raw: string | null | undefined): HeaderPair[] {
  if (!raw) return [];
  const text = String(raw).trim();
  if (!text) return [];
  try {
    const value = JSON.parse(text) as unknown;
    if (value && typeof value === 'object' && !Array.isArray(value)) {
      return Object.entries(value as Record<string, unknown>).map(([key, item]) => ({
        key,
        value: Array.isArray(item) ? item.join(', ') : item === null || item === undefined ? '' : String(item),
      }));
    }
  } catch {
    /* 非 JSON：按原始头逐行解析 */
  }
  return text.split(/\r?\n/).reduce<HeaderPair[]>((out, line) => {
    const idx = line.indexOf(':');
    if (idx > 0) out.push({ key: line.slice(0, idx).trim(), value: line.slice(idx + 1).trim() });
    return out;
  }, []);
}

function geoTextShim(raw: string | null | undefined): string {
  if (!raw) return '';
  const value = String(raw).trim();
  if (!value) return '';
  try {
    const parsed = JSON.parse(value) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      return [obj.country, obj.region, obj.city]
        .filter((part): part is string => typeof part === 'string' && part.length > 0)
        .join(' ');
    }
    return typeof parsed === 'string' ? parsed : '';
  } catch {
    return value;
  }
}

/* ---- 复制自 traffic-links.ts ---- */
function hostOf(row: Pick<LinkRow, 'reqHeaders'>): string {
  const pairs = parseHeaderPairs(row.reqHeaders);
  const host = pairs.find((p) => p.key.toLowerCase() === 'host')?.value ?? '';
  return String(host).trim();
}

function listenAddrOf(row: Pick<LinkRow, 'listenIp' | 'listenPort'>): string {
  const ip = String(row.listenIp ?? '').trim();
  const port = row.listenPort;
  if (ip && typeof port === 'number' && port > 0) return `${ip}:${port}`;
  if (ip) return ip;
  if (typeof port === 'number' && port > 0) return `:${port}`;
  return '';
}

function egressIpOf(row: Pick<LinkRow, 'egressIp'>): string {
  return String(row.egressIp ?? '').trim();
}

function originHostOf(row: Pick<LinkRow, 'upstreamUrl'>): string {
  const url = row.upstreamUrl;
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

function originIpOf(row: Pick<LinkRow, 'upstreamIp'>): string {
  return String(row.upstreamIp ?? '').trim();
}

function originPortOf(row: Pick<LinkRow, 'upstreamPort'>): string {
  const port = row.upstreamPort;
  return typeof port === 'number' && port > 0 ? String(port) : '';
}

function originGeoOf(row: Pick<LinkRow, 'upstreamIpGeo'>, geoText: (raw: string | null | undefined) => string): string {
  const raw = row.upstreamIpGeo;
  if (!raw || !String(raw).trim()) return '';
  return geoText(raw);
}

function egressGeoOf(row: Pick<LinkRow, 'egressIpGeo'>, geoText: (raw: string | null | undefined) => string): string {
  const raw = row.egressIpGeo;
  if (!raw || !String(raw).trim()) return '';
  return geoText(raw);
}

describe('traffic-links（链路卡字段归一）', () => {
  it('hostOf：从 reqHeaders host 头取完整入站域名', () => {
    expect(hostOf({ reqHeaders: '{"host":"logs.boeyu.com","user-agent":"x"}' })).toBe('logs.boeyu.com');
    expect(hostOf({ reqHeaders: '{"Host":"a.com:8443"}' })).toBe('a.com:8443');
    expect(hostOf({ reqHeaders: '' })).toBe('');
    expect(hostOf({ reqHeaders: '{"user-agent":"x"}' })).toBe('');
  });

  it('listenAddrOf：监听 IP 与端口组合显示，缺失项各自兜底', () => {
    expect(listenAddrOf({ listenIp: '0.0.0.0', listenPort: 8443 })).toBe('0.0.0.0:8443');
    expect(listenAddrOf({ listenIp: '10.0.0.5' })).toBe('10.0.0.5');
    expect(listenAddrOf({ listenPort: 8080 })).toBe(':8080');
    expect(listenAddrOf({ listenIp: '', listenPort: 0 })).toBe('');
    expect(listenAddrOf({})).toBe('');
  });

  it('egressIpOf：出口 IP 取 egressIp 字段', () => {
    expect(egressIpOf({ egressIp: '203.0.113.7' })).toBe('203.0.113.7');
    expect(egressIpOf({ egressIp: null })).toBe('');
    expect(egressIpOf({})).toBe('');
  });

  it('originHostOf：上游完整域名取 upstreamUrl host', () => {
    expect(originHostOf({ upstreamUrl: 'https://s.boeyu.com/boeyuLogs/x' })).toBe('s.boeyu.com');
    expect(originHostOf({ upstreamUrl: 'http://10.0.0.9:9000/api' })).toBe('10.0.0.9:9000');
    expect(originHostOf({ upstreamUrl: null })).toBe('');
  });

  it('originIpOf：解析 IP 只取 upstreamIp，绝不回退域名（修复源站卡错填域名）', () => {
    expect(originIpOf({ upstreamIp: '104.21.5.10' })).toBe('104.21.5.10');
    expect(originIpOf({ upstreamIp: null })).toBe('');
    expect(originIpOf({})).toBe('');
  });

  it('originPortOf：端口显示，0/缺失为空', () => {
    expect(originPortOf({ upstreamPort: 443 })).toBe('443');
    expect(originPortOf({ upstreamPort: 0 })).toBe('');
    expect(originPortOf({})).toBe('');
  });

  it('originGeoOf：属地取 upstreamIpGeo（geo 字段），与上游域名分别取对的字段', () => {
    const row = { upstreamUrl: 'https://s.boeyu.com/x', upstreamIp: '104.21.5.10', upstreamIpGeo: '美国 加州' };
    expect(originGeoOf(row, geoTextShim)).toBe('美国 加州');
    // 属地绝不等于上游域名（修复错填）
    expect(originGeoOf(row, geoTextShim)).not.toBe('s.boeyu.com');
    expect(originGeoOf({ upstreamIpGeo: '{"country":"日本","city":"东京"}' }, geoTextShim)).toBe('日本 东京');
    expect(originGeoOf({}, geoTextShim)).toBe('');
    expect(originGeoOf({ upstreamIpGeo: '' }, geoTextShim)).toBe('');
  });

  it('egressGeoOf：出口属地取 egressIpGeo', () => {
    expect(egressGeoOf({ egressIpGeo: '中国 广东 深圳' }, geoTextShim)).toBe('中国 广东 深圳');
    expect(egressGeoOf({ egressIpGeo: null }, geoTextShim)).toBe('');
    expect(egressGeoOf({}, geoTextShim)).toBe('');
  });
});
