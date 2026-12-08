/**
 * 响应体入库编解码（纯函数，便于单测）。
 * 约定：二进制以 base64 存入 respBody 并置 bodyIsBinary=true；文本直接存 UTF-8。
 */

export function decodeStoredBody(stored: string | null, binary: boolean): Buffer {
  return binary ? Buffer.from(stored ?? '', 'base64') : Buffer.from(stored ?? '', 'utf8');
}

export function encodeStoredBody(
  buf: Buffer,
  binary: boolean,
  maxBytes: number,
): { stored: string; truncated: boolean } {
  const truncated = buf.length > maxBytes;
  const slice = truncated ? buf.subarray(0, maxBytes) : buf;
  return { stored: binary ? slice.toString('base64') : slice.toString('utf8'), truncated };
}

/** content-type 无法判定且含 NUL 字节 → 视为二进制 */
export function looksBinary(contentType: string | null, buf: Buffer, isTextual: (ct: string) => boolean): boolean {
  if (contentType && isTextual(contentType)) return false;
  if (!contentType) return buf.includes(0);
  return true;
}
