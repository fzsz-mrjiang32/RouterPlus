/**
 * 流量链路卡（本机 / 代理 / 源站）字段归一（v0.9.5 任务六）。
 *
 * 目标：三卡逐行展示 域名 / IP / 端口 / 属地，geo 与域名各取对的字段——
 * 源站卡属地取 upstreamIpGeo（上游解析 IP 的归属），绝不再把上游域名错填进属地；
 * 解析 IP 只取 upstreamIp（缺失显示 —，不回退域名）。
 *
 * 纯函数：不依赖 Vue / Element Plus。服务端单测以逐字复制方式覆盖
 * （packages/server/test/traffic-links.spec.ts，两处保持同步）。
 */
import { parseHeaderPairs } from './traffic-display';
import type { TrafficRow } from '../types';

/** 本机入站完整域名：请求 Host 头（含端口原样保留，如 a.com:8443）；无 → '' */
export function hostOf(row: Pick<TrafficRow, 'reqHeaders'>): string {
  const pairs = parseHeaderPairs(row.reqHeaders);
  const host = pairs.find((p) => p.key.toLowerCase() === 'host')?.value ?? '';
  return String(host).trim();
}

/** 本机监听 IP:端口 文本；任一缺失则只显示另一项，全缺 → '' */
export function listenAddrOf(row: Pick<TrafficRow, 'listenIp' | 'listenPort'>): string {
  const ip = String(row.listenIp ?? '').trim();
  const port = row.listenPort;
  if (ip && typeof port === 'number' && port > 0) return `${ip}:${port}`;
  if (ip) return ip;
  if (typeof port === 'number' && port > 0) return `:${port}`;
  return '';
}

/** 本机实际出口 IP 文本（代理卡）；未探测 / 历史记录 → '' */
export function egressIpOf(row: Pick<TrafficRow, 'egressIp'>): string {
  return String(row.egressIp ?? '').trim();
}

/** 上游完整域名（upstreamUrl 的 host，可含端口）；无上游 → '' */
export function originHostOf(row: Pick<TrafficRow, 'upstreamUrl'>): string {
  const url = row.upstreamUrl;
  if (!url) return '';
  try {
    return new URL(url).host;
  } catch {
    return '';
  }
}

/** 源站解析 IP 文本：只取 upstreamIp，绝不回退成域名；缺失 → '' */
export function originIpOf(row: Pick<TrafficRow, 'upstreamIp'>): string {
  return String(row.upstreamIp ?? '').trim();
}

/** 源站连接端口文本；缺失 → '' */
export function originPortOf(row: Pick<TrafficRow, 'upstreamPort'>): string {
  const port = row.upstreamPort;
  return typeof port === 'number' && port > 0 ? String(port) : '';
}

/** 源站 IP 属地：取 upstreamIpGeo（geo 文本或 JSON），绝不回退上游域名；缺失 → '' */
export function originGeoOf(row: Pick<TrafficRow, 'upstreamIpGeo'>, geoText: (raw: string | null | undefined) => string): string {
  const raw = row.upstreamIpGeo;
  if (!raw || !String(raw).trim()) return '';
  return geoText(raw);
}

/** 出口 IP 属地：取 egressIpGeo；缺失 → '' */
export function egressGeoOf(row: Pick<TrafficRow, 'egressIpGeo'>, geoText: (raw: string | null | undefined) => string): string {
  const raw = row.egressIpGeo;
  if (!raw || !String(raw).trim()) return '';
  return geoText(raw);
}
