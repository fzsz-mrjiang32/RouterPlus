/**
 * 透明代理原始目标解析（一期：优雅降级）。
 *
 * Linux 透明代理需要 SO_ORIGINAL_DST（getsockopt SOL_IP / IPPROTO_TCP），
 * Node 标准库无此 API，需要原生 addon 或外部工具。一期定义统一接口：
 * - 若环境注入了原生解析器（globalThis.__rpplusOriginalDst），用它取原始 host:port；
 * - 否则返回 null，ListenerManager 对该连接拒绝并告警，绝不当成普通 HTTP 误处理。
 * 这样不引入编译期原生依赖，同时保留二期接入点。
 */

export interface OriginalDst {
  host: string;
  port: number;
}

type OriginalDstResolver = (fd: number) => OriginalDst | null;

declare global {
  // eslint-disable-next-line no-var
  var __rpplusOriginalDst: OriginalDstResolver | undefined;
}

/**
 * 从 socket 取原始目的地址。
 * @param fd 底层文件描述符（net.Socket._handle.fd）
 */
export function resolveOriginalDst(fd: number | undefined): OriginalDst | null {
  if (typeof fd !== 'number' || fd < 0) return null;
  const resolver = globalThis.__rpplusOriginalDst;
  if (typeof resolver !== 'function') return null;
  try {
    const dst = resolver(fd);
    if (dst && typeof dst.host === 'string' && Number.isInteger(dst.port) && dst.port > 0 && dst.port <= 65535) {
      return dst;
    }
  } catch {
    /* 解析失败按不可用处理 */
  }
  return null;
}

/** 是否具备透明代理解析能力（用于启动时提示） */
export function hasOriginalDstSupport(): boolean {
  return typeof globalThis.__rpplusOriginalDst === 'function';
}
