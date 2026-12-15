/**
 * 响应文件资产的内容类型推断（纯函数，便于单测）。
 *
 * 只做扩展名 → MIME 的静态映射，不读文件、不猜内容；
 * 未命中一律 application/octet-stream（浏览器按下载处理，不会误当 HTML 执行）。
 */

/** 扩展名 → content-type；key 全小写、不含点 */
const EXT_TO_TYPE: Readonly<Record<string, string>> = {
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  json: 'application/json; charset=utf-8',
  xml: 'application/xml',
  css: 'text/css; charset=utf-8',
  js: 'application/javascript; charset=utf-8',
  mjs: 'application/javascript; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  csv: 'text/csv',
  svg: 'image/svg+xml',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  ico: 'image/x-icon',
  pdf: 'application/pdf',
  woff2: 'font/woff2',
  woff: 'font/woff',
  ttf: 'font/ttf',
  wasm: 'application/wasm',
};

export const OCTET_STREAM = 'application/octet-stream';

/**
 * 取文件名扩展名（小写、不含点）。
 * 'a/b/c.PNG' → 'png'；无扩展名 / 以点结尾 → ''。
 */
export function extOf(filename: string): string {
  const text = typeof filename === 'string' ? filename.trim() : '';
  if (!text) return '';
  const base = text.split(/[\\/]/).pop() ?? '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase();
}

/** 扩展名 → content-type；未命中 → application/octet-stream */
export function inferContentType(ext: string): string {
  const key = typeof ext === 'string' ? ext.trim().toLowerCase().replace(/^\./, '') : '';
  return EXT_TO_TYPE[key] ?? OCTET_STREAM;
}

/**
 * 是否二进制类型：非 text/*、且不是 json/xml/js 系。
 * 用于判断能否安全地跑文本改写步骤。
 */
export function isBinaryType(ct: string): boolean {
  const base = typeof ct === 'string' ? ct.split(';')[0].trim().toLowerCase() : '';
  if (!base) return true;
  if (base.startsWith('text/')) return false;
  if (base === 'application/json' || base.endsWith('+json')) return false;
  if (base === 'application/xml' || base === 'text/xml' || base.endsWith('+xml')) return false;
  if (
    base === 'application/javascript' ||
    base === 'application/x-javascript' ||
    base === 'text/javascript' ||
    base === 'application/ecmascript'
  )
    return false;
  if (base === 'application/x-www-form-urlencoded') return false;
  return true;
}
