/**
 * 入站 TLS 握手打点（F10.16 / Q9 拍板口径）。
 *
 * 代理侧只能观测 `secureConnect` 单点：TLS1.2/1.3 的 ClientHello / ServerHello /
 * 密钥交换细分在 MITM 终结侧不可观测 —— 因此只给「TLS 握手合计」，不做伪造细分。
 * - listener.manager 在 https server 上挂 `connection`（记录握手起点）与
 *   `secureConnection`（记录握手耗时）；
 * - proxy.middleware 在落库前从 req.socket 读该值（不可观测为 null）。
 */

/** socket 上挂时间数据的属性键（Symbol 避免与业务字段冲突） */
export const INBOUND_TLS_MS = Symbol('cloudctl.inboundTlsMs');
export const INBOUND_TLS_STARTED_AT = Symbol('cloudctl.inboundTlsStartedAt');

type TlsMetaSocket = {
  [INBOUND_TLS_MS]?: number;
  [INBOUND_TLS_STARTED_AT]?: number;
};

/** 记录 TLS 握手起点（server 'connection' / 'secureConnection' 前的 TCP 建立时刻） */
export function markInboundTlsStart(socket: unknown): void {
  try {
    (socket as TlsMetaSocket)[INBOUND_TLS_STARTED_AT] = Date.now();
  } catch {
    /* 打点失败不影响转发 */
  }
}

/** secureConnection：TLS 握手完成，记录合计耗时 */
export function markInboundTlsDone(socket: unknown): void {
  try {
    const s = socket as TlsMetaSocket;
    const started = s[INBOUND_TLS_STARTED_AT];
    if (typeof started === 'number') s[INBOUND_TLS_MS] = Date.now() - started;
  } catch {
    /* 打点失败不影响转发 */
  }
}

/** 从请求 socket 读入站 TLS 握手耗时；不可观测（明文入站/取值失败）返回 null */
export function readInboundTlsMs(req: unknown): number | null {
  try {
    const socket = (req as { socket?: TlsMetaSocket })?.socket;
    const value = socket?.[INBOUND_TLS_MS];
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;
  } catch {
    return null;
  }
}
