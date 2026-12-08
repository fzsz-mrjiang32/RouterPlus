/**
 * 身份字段清洗（F12.1）：加密 deviceKey 长串不得污染身份展示。
 *
 * 背景：boeyu/ygk 客户端在 form/urlencoded 请求里携带的 device_key 字段值
 * 是 RSA 加密后的 base64 长串（1024bit 密文恒 ~172 字符）。旧链路会把它
 * 当成 userName / accountKey / token 记进会话与 IP 身份卡片，把排版撑爆。
 *
 * 修复规则（两层，Q 拍板）：
 *   1. 字段名层：字段名含 deviceKey / device_key（大小写不敏感）的一律
 *      不作为身份记录（userName / accountKey）；
 *   2. 值启发式：值长度 >96 且匹配纯 base64（^[A-Za-z0-9+/=]+$），或包含
 *      RSA 密文特征（连续 60+ 个无空格 base64 字符），视为加密串，直接丢弃。
 *
 * 铁律：纯函数、无 IO、不 throw；存量落库数据不做迁移回写，
 * 前端渲染层用同一启发式过滤（packages/web/src/utils/identity-display.ts）。
 */

/** 值长度下限：超过才进入加密串判定（UID/用户名远短于此） */
export const ENCRYPTED_BLOB_MIN_LENGTH = 96;
/** RSA 密文特征：连续无空格 base64 字符的最少个数 */
export const RSA_CIPHER_RUN_MIN = 60;

/** 纯 base64（含 + / = 填充），RSA 密文 base64 恒命中 */
const PURE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;
/** 连续 60+ base64 字符（RSA 密文特征，允许夹杂在其它内容里） */
const BASE64_RUN_RE = new RegExp(`[A-Za-z0-9+/=]{${RSA_CIPHER_RUN_MIN},}`);

/**
 * 纯 base64 加密串判定（严格口径：整串匹配 + 超长）。
 * token 提取用这个口径——JWT 串里有 `.` / `-` / `_`，不会被误伤。
 */
export function isPureBase64Blob(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length <= ENCRYPTED_BLOB_MIN_LENGTH) return false;
  return PURE_BASE64_RE.test(v);
}

/**
 * 加密串判定（完整启发式）：
 * - 长度 >96 且整串纯 base64；或
 * - 含连续 60+ 无空格 base64 字符（RSA 密文特征）。
 */
export function isEncryptedBlob(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length <= ENCRYPTED_BLOB_MIN_LENGTH) return false;
  if (PURE_BASE64_RE.test(v)) return true;
  return BASE64_RUN_RE.test(v);
}

/**
 * 字段名层判定：字段名含 deviceKey / device_key（大小写不敏感，
 * 兼容 device-key / device_Key 等写法）→ 一律不作为身份记录。
 */
export function isDeviceKeyField(rawKey: unknown): boolean {
  const key = String(rawKey ?? '').trim().toLowerCase().replace(/[\s_-]/g, '');
  return key.includes('devicekey');
}

/**
 * 身份展示值清洗：去空白 → 空串归 null → 加密串直接丢弃（返回 null）。
 * 用于 userName / accountKey 等"要展示给人看"的字段落库前的最后一道闸。
 */
export function sanitizeIdentityValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v) return null;
  if (isEncryptedBlob(v)) return null;
  return v;
}

/**
 * token 清洗：只按"整串纯 base64 超长"的严格口径丢弃。
 * 故意不用 60+ 连续段规则：JWT 的 base64url 分段可能连续 60+ 字符，
 * 误伤真 token 的代价远大于放过一段密文。
 */
export function sanitizeTokenValue(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v) return null;
  if (isPureBase64Blob(v)) return null;
  return v;
}

/** 明文设备号长度上限：客户端 deviceId 是 16 位 hex，任何超过 64 的值都不该当设备号存 */
export const PLAIN_DEVICE_KEY_MAX_LENGTH = 64;

/**
 * 落库用的 deviceKey（F13：加密 deviceKey 一律不记录）。
 *
 * 背景：客户端 `device_key` / `deviceKey` 参数历史上出现过 RSA 密文（1024bit，~172 字符 base64），
 * 这种值既不能反查、又会把会话表撑爆，还会被误当用户名展示。按使用者要求：
 * 用户名是唯一主键，加密 deviceKey 不落库，只保留客户端明文设备号做辅助线索。
 *
 * 判定：
 *   - 空值 / 非字符串 → null
 *   - 加密串（isEncryptedBlob）→ null
 *   - 长度 > 64 → null（明文设备号 16 位 hex，留足余量）
 *   - 其余 → 原样（trim 后）
 */
export function persistableDeviceKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v) return null;
  if (isEncryptedBlob(v)) return null;
  if (v.length > PLAIN_DEVICE_KEY_MAX_LENGTH) return null;
  return v;
}

/** 是否是被丢弃的加密 deviceKey（落库前判断用，便于日志说明"为什么没存"） */
export function isDroppedDeviceKey(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (!v) return false;
  return persistableDeviceKey(v) === null;
}
