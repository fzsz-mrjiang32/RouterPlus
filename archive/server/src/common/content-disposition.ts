/**
 * 构造 HTTP `Content-Disposition` 响应头（单一事实来源）。
 *
 * 背景（v2.0.0-a14 修复）：文件管理里"口令.html"这类**非 ASCII 文件名**直接写进
 * `filename="..."` 会让 Node 的 `res.setHeader()` 抛 ERR_INVALID_CHAR → HTTP 500，
 * 下载/预览全部失败。
 *
 * 规范（RFC 6266 / RFC 5987）：
 * - `filename` 只放 ASCII 安全字符，非 ASCII / 控制字符用 '_' 兜底，保证老浏览器可用；
 * - `filename*=UTF-8''...` 用 percent-encoding 携带原始 UTF-8 名称，现代浏览器优先采用；
 * - CRLF / 引号 / 反斜杠一律剔除，杜绝响应头注入。
 */
export function contentDisposition(originalName: string, inline = false): string {
  const disposition = inline ? 'inline' : 'attachment';
  const base = typeof originalName === 'string' && originalName.length > 0 ? originalName : 'download';
  // basename：既防路径分隔符，也兼容 Windows 反斜杠
  const clean = base.split(/[\\/]/).pop() || 'download';

  // ASCII 安全名：只保留字母 / 数字 / . _ -，其余（含中文、空格、冒号、控制字符）用 '_' 兜底。
  // 取最保守子集，既杜绝响应头注入，也让兜底名在老浏览器里可读。
  const ascii = clean
    .split('')
    .map((ch) => (/[A-Za-z0-9._-]/.test(ch) ? ch : '_'))
    .join('');

  // RFC 5987：UTF-8 百分号编码；encodeURIComponent 不编码 ! ' ( ) * - . _ ~，
  // 其中 * 和 ' 在 ext-value 里有语义，需额外转义。
  const encoded = encodeURIComponent(clean)
    .replace(/\*/g, '%2A')
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');

  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`;
}
