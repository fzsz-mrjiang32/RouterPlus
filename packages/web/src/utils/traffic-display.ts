import { formatBytes } from './time';
import type { HeaderPair } from '../types';

/** IP 属地可能是纯文本，也可能是后端序列化的 JSON（country/region/city）。 */
export function geoText(raw: string | null | undefined): string {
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

/**
 * 体大小口径（需求 1.9）：未知 / 未采集 → 「—」，真空体 → 0 B。
 * 不能直接调用 formatBytes(null)，后者会把 null 当成 0。
 */
export function sizeText(size: number | null | undefined): string {
  if (size === null || size === undefined || !Number.isFinite(size) || size < 0) return '—';
  return formatBytes(size);
}

/**
 * 状态码文本。
 * - 0 / 缺失 → 「—」（没有收到响应，不误导成 0）；
 * - 999 → 「拒绝访问」（第6条：drop 是内部落库约定码，不对用户暴露裸数字）；
 * - 其余原样显示。
 * deniedLabel 由调用方传 i18n 文案；缺省给中文，保证纯函数单测也能独立运行。
 */
export function statusText(
  status: number | null | undefined,
  deniedLabel: string = '拒绝访问',
): string {
  if (typeof status !== 'number' || !Number.isFinite(status) || status <= 0) return '—';
  if (status === 999) return deniedLabel;
  return String(status);
}

/**
 * 客户端 IP 是否内网 / 回环来源。
 *
 * 面板上出现 `10.x` / `192.168.x` / `127.0.0.1` 时用户第一反应是「数据错了」，
 * 实际多为：同局域网访问、本机健康检查、内网穿透（frp）回环。
 * 这里只做展示标注，判定口径与后端 `common/client-ip.ts` 的 `isPrivateIp` 保持一致
 * （去掉 `::ffff:` 前缀后按网段判断），不参与任何拦截逻辑。
 */
export function isPrivateIpText(raw: string | null | undefined): boolean {
  if (!raw) return false;
  const ip = String(raw).trim().replace(/^::ffff:/i, '');
  if (!ip) return false;
  if (ip === '::1' || ip === '::' || ip === '0.0.0.0') return true;
  if (ip.startsWith('127.')) return true;
  if (/^10\./.test(ip)) return true;
  if (/^192\.168\./.test(ip)) return true;
  if (/^172\.(1[6-9]|2\d|3[01])\./.test(ip)) return true;
  if (/^169\.254\./.test(ip)) return true;
  if (/^f[cd][0-9a-f]{2}:/i.test(ip)) return true;
  if (/^fe[89ab][0-9a-f]:/i.test(ip)) return true;
  return false;
}

/**
 * 请求路径展示口径。
 *
 * 服务端 normalizePath('/') 会去掉首尾斜杠得到空串——根路径请求入库后 path 是 ''，
 * 列表里直接渲染 row.path 就是一片空白，用户以为「流量不显示根目录 /」。
 * 这里统一把空 / 纯斜杠归一为 '/'，桌面表格与移动卡片共用，杜绝一处漏改。
 */
export function pathText(path: string | null | undefined): string {
  const value = String(path ?? '').trim();
  if (!value || /^\/+$/.test(value)) return '/';
  return value;
}

/** 请求/响应头：后端统一存 JSON 文本，兼容原始 "Key: Value" 行。 */
export function parseHeaderPairs(raw: string | null | undefined): HeaderPair[] {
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

export function headerValue(pairs: readonly HeaderPair[], name: string): string {
  return pairs.find((p) => p.key.toLowerCase() === name.toLowerCase())?.value ?? '';
}

/**
 * 客户端设备类型（D1 主机图标语义）：从请求头 UA 判断手机 / 电脑。
 * 只在拿不到 UA 时回退电脑——入站请求绝大多数来自桌面端或客户端 App。
 */
/**
 * v0.11.4：流量详情图标单一来源。
 *
 * 同一实体在「左侧 rail（tabber）」和「概览节点卡（按钮）」两处出现，
 * 过去各写一套（rail 用 monitor-smartphone / hard-drive，卡片用 route / database），
 * 同一个「源站」两处图标不一样，看起来像两个功能。这里统一到一处定义。
 */
export const TRAFFIC_NODE_ICONS = {
  overview: 'layout-dashboard',
  proxy: 'route',
  origin: 'database',
} as const;

export function clientIconOf(reqHeaders: string | null | undefined): 'smartphone' | 'monitor' {
  const ua = headerValue(parseHeaderPairs(reqHeaders), 'user-agent');
  return /android|iphone|ipod|ipad|mobile|windows phone|harmonyos/i.test(ua) ? 'smartphone' : 'monitor';
}

export function looksJson(text: string | null | undefined): boolean {
  if (!text) return false;
  const value = String(text).trim();
  if (!value.startsWith('{') && !value.startsWith('[')) return false;
  try {
    JSON.parse(value);
    return true;
  } catch {
    return false;
  }
}

export function prettyText(text: string | null | undefined): string {
  if (!text) return '';
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return String(text);
  }
}

export function languageOf(contentType: string | null | undefined, body: string | null | undefined): string {
  const ct = String(contentType ?? '').toLowerCase();
  if (ct.includes('json') || looksJson(body)) return 'json';
  if (ct.includes('html')) return 'html';
  if (ct.includes('xml')) return 'xml';
  if (ct.includes('javascript') || ct.includes('ecmascript')) return 'javascript';
  return 'plaintext';
}

export function shortCt(contentType: string | null | undefined): string {
  if (!contentType) return '';
  return String(contentType).split(';')[0].trim();
}

/**
 * v0.10.0 G11b：Prettier 风格格式化。
 * JSON → 2 空格缩进；URL 查询串 → 每个参数一行；x-www-form-urlencoded → key = value 逐行。
 * 其它内容原样返回（不破坏 HTML/纯文本）。
 */
export function formatPretty(text: string | null | undefined): string {
  if (!text) return '';
  const raw = String(text);
  // JSON
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    // 继续尝试查询串
  }
  // URL（完整地址或纯 query）
  if (/^(https?:\/\/|\/)/i.test(raw) || raw.includes('=')) {
    const qIdx = raw.indexOf('?');
    const query = qIdx >= 0 ? raw.slice(qIdx + 1) : raw.includes('=') ? raw : '';
    if (query && !/[{}<>]/.test(query)) {
      const pairs = query.split('&').filter(Boolean);
      if (pairs.length > 1 || (pairs.length === 1 && pairs[0].includes('='))) {
        const base = qIdx >= 0 ? raw.slice(0, qIdx + 1) : '';
        return base + pairs.join('\n  ').replace(/=/g, ' = ');
      }
    }
  }
  return raw;
}

/**
 * v0.10.0 G11c：decodeURIComponent 查看，带容错。
 * 反复解码最多 3 次（应对多重编码），无法解码的片段原样保留。
 */
export function decodeSafely(text: string | null | undefined): string {
  if (!text) return '';
  let out = String(text);
  for (let i = 0; i < 3; i += 1) {
    try {
      const next = decodeURIComponent(out);
      if (next === out) break;
      out = next;
    } catch {
      break;
    }
  }
  return out;
}

/**
 * v2.0.0-a3：把字节渲染成经典 hex dump（左偏移 / 中十六进制 / 右 ASCII）。
 * 供流量详情的「HEX 查看模式」与原文弹窗共用，避免两处各写一份。
 */
export function hexDump(bytes: Uint8Array, bytesPerLine = 16): string {
  const lines: string[] = [];
  const step = Math.max(1, bytesPerLine);
  for (let i = 0; i < bytes.length; i += step) {
    const chunk = bytes.subarray(i, i + step);
    const hex = Array.from(chunk, (b) => b.toString(16).padStart(2, '0')).join(' ');
    const ascii = Array.from(chunk, (b) => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${i.toString(16).padStart(8, '0')}  ${hex.padEnd(step * 3 - 1, ' ')}  ${ascii}`);
  }
  return lines.join('\n');
}

/** 文本按 UTF-8 字节渲染为 hex dump（流量详情草稿多为文本，HEX 模式按原始 UTF-8 展示）。 */
export function textHexDump(text: string | null | undefined): string {
  return hexDump(new TextEncoder().encode(text ?? ''));
}
