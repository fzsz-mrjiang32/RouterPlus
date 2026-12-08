/**
 * 文本安全闸门（纯函数）。
 *
 * 用于"要写进响应头 / 落库前"的字符串检查：控制字符一律视为非法
 * （HTTP 头字段不允许 CR/LF/NUL，写进去会被 Node 拒绝甚至造成头注入）。
 * 用 charCode 逐字符判断而不是正则字面量，避免 no-control-regex 规则误报。
 */

/** 是否包含控制字符（0x00-0x1F 与 0x7F） */
export function hasControlChar(text: string): boolean {
  if (typeof text !== 'string' || text === '') return false;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return true;
  }
  return false;
}
