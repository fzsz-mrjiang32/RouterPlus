/**
 * 身份值渲染过滤（F12.1 前端侧）。
 *
 * 存量落库数据不做迁移回写，所以前端渲染会话/IP 身份时用与服务端
 * （packages/server/src/common/identity-sanitize.ts）同一套启发式过滤：
 * RSA 加密 deviceKey 长串一律不展示，其余超长值截断 + tooltip。
 * 判定口径必须与服务端保持一致（identity-sanitize.spec.ts 有 parity 断言）。
 */

/** 值长度下限：超过才进入加密串判定（与服务端同值） */
export const ENCRYPTED_BLOB_MIN_LENGTH = 96;
/** RSA 密文特征：连续无空格 base64 字符的最少个数（与服务端同值） */
export const RSA_CIPHER_RUN_MIN = 60;

const PURE_BASE64_RE = /^[A-Za-z0-9+/=]+$/;
const BASE64_RUN_RE = new RegExp(`[A-Za-z0-9+/=]{${RSA_CIPHER_RUN_MIN},}`);

/** 加密串判定（与服务端 isEncryptedBlob 同口径，勿单方面修改） */
export function isEncryptedBlob(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const v = value.trim();
  if (v.length <= ENCRYPTED_BLOB_MIN_LENGTH) return false;
  if (PURE_BASE64_RE.test(v)) return true;
  return BASE64_RUN_RE.test(v);
}

/**
 * 安全身份值：空值 → null；加密串（存量污染）→ null 不渲染；
 * 其余 trim 后原样返回。
 */
export function safeIdentity(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const v = value.trim();
  if (!v) return null;
  if (isEncryptedBlob(v)) return null;
  return v;
}

/** v0.9.6：16 位 hex = boeyu_device_id（未反查到真人时显示 did + 「待识别」） */
export const SHORT_DEVICE_ID_RE = /^[0-9a-f]{16}$/i;

/** 是否待反查的设备号（32 位 uid / FZ 账号 / 中文名均不命中） */
export function isPendingDeviceIdentity(value: string | null | undefined): boolean {
  const v = safeIdentity(value);
  return Boolean(v && SHORT_DEVICE_ID_RE.test(v));
}

/** 身份展示：待识别设备号追加标注，避免运维把 did 当真人账号 */
export function displayIdentityWithPending(
  value: string | null | undefined,
  pendingLabel: string,
): string {
  const v = safeIdentity(value);
  if (!v) return '';
  return isPendingDeviceIdentity(v) ? `${v}（${pendingLabel}）` : v;
}

/** 卡片内超长值的展示截断长度（超出部分走 tooltip 看全文） */
export const IDENTITY_MAX_DISPLAY = 48;

/** 渲染用截断：过滤后仍超长的值截到 max 字符并加省略号（全文交给 tooltip） */
export function truncateIdentity(value: string | null | undefined, max: number = IDENTITY_MAX_DISPLAY): string {
  const v = safeIdentity(value);
  if (!v) return '';
  return v.length > max ? `${v.slice(0, max)}…` : v;
}
