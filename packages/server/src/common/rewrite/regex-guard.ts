/**
 * 用户正则的安全闸门。
 *
 * 用户配置的 pattern 直接进 RegExp 构造函数，若不加限制可能造成 CPU 拒绝服务
 * （灾难性回溯）或语法异常打断转发。这里只做可机械验证的硬约束：
 * - pattern 长度 ≤ 256
 * - flags 只能来自 gims
 * - 编译失败返回 null，由调用方跳过该条规则
 */
const MAX_PATTERN_LENGTH = 256;
const ALLOWED_FLAGS = new Set(['g', 'i', 'm', 's']);

/**
 * 编译用户正则；不安全或非法时返回 null。
 *
 * @param pattern 用户提供的正则源码
 * @param flags   标志位，只允许 g/i/m/s
 */
export function safeRegExp(pattern: string, flags = ''): RegExp | null {
  if (typeof pattern !== 'string' || pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) return null;
  if (typeof flags !== 'string') return null;
  for (const flag of flags) {
    if (!ALLOWED_FLAGS.has(flag)) return null;
  }
  try {
    return new RegExp(pattern, flags);
  } catch {
    return null;
  }
}
