import { BadRequestException } from '@nestjs/common';
import { normalizeOtaBaseUrl, normalizeOtaShareCode } from './app-config.service';

/** 完整更新 URL 解析结果（仍拆两字段存库，历史配置零迁移） */
export interface OtaFullUrlParts {
  baseUrl: string;
  shareCode: string;
}

function bad(message: string): never {
  throw new BadRequestException({ status: 400, msg: message, data: null });
}

/**
 * 完整 OTA URL → { baseUrl, shareCode }。
 *
 * 安全约束（沿用现有 normalize* 链，确保拼进 bash 脚本时不越出字符串上下文）：
 * - 只接受 http/https；
 * - 拒绝 # 片段与 sharecode 之外的 query 参数；
 * - sharecode 只允许出现一次，且只放行 URL-safe 字符；
 * - base 复用 normalizeOtaBaseUrl 的字符白名单与长度上限。
 */
export function parseOtaFullUrl(raw: string): OtaFullUrlParts {
  const input = typeof raw === 'string' ? raw.trim() : '';
  if (!input) return { baseUrl: '', shareCode: '' };
  if (input.length > 500) bad('OTA 地址过长（上限 500 字符）');

  let url: URL;
  try {
    url = new URL(input);
  } catch {
    bad('OTA 地址不是合法 URL（需形如 https://example.com/path?sharecode=xxx）');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') bad('OTA 地址只支持 http / https');
  if (url.hash) bad('OTA 地址不允许包含 # 片段');

  const params = Array.from(url.searchParams.entries());
  const extra = params.filter(([key]) => key.toLowerCase() !== 'sharecode');
  if (extra.length > 0) bad('OTA 地址只允许 sharecode 一个参数');
  const codes = params.filter(([key]) => key.toLowerCase() === 'sharecode').map(([, value]) => value);
  if (codes.length > 1) bad('OTA 地址 sharecode 只能出现一次');

  // normalize* 抛的是普通 Error；统一转成 BAD_REQUEST，符合 API 错误码约定
  let baseUrl: string;
  let shareCode: string;
  try {
    baseUrl = normalizeOtaBaseUrl(`${url.protocol}//${url.host}${url.pathname}`);
    shareCode = codes.length > 0 ? normalizeOtaShareCode(codes[0]) : '';
  } catch (e) {
    bad(String(e instanceof Error ? e.message : e));
  }
  return { baseUrl, shareCode };
}

/**
 * 两字段 → 完整 URL（设置页单输入框回填用）。
 * URLSearchParams 不用在这里：shareCode 已经过 normalizeOtaShareCode 白名单，直接拼接即可。
 */
export function toOtaFullUrl(baseUrl: string, shareCode: string): string {
  const base = typeof baseUrl === 'string' ? baseUrl.trim() : '';
  if (!base) return '';
  const code = typeof shareCode === 'string' ? shareCode.trim() : '';
  return code ? `${base}?sharecode=${code}` : base;
}
