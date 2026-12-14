import { connect as netConnect, type Socket } from 'node:net';
import type { Duplex } from 'node:stream';

/** TCP 双向字节透传；任一方关闭/出错时销毁对端。返回解除清理的函数。 */
export function pipeTunnel(client: Duplex, upstream: Socket): () => void {
  const cleanup = (): void => {
    try { client.destroy(); } catch { /* 忽略 */ }
    try { upstream.destroy(); } catch { /* 忽略 */ }
  };
  client.on('error', cleanup);
  upstream.on('error', cleanup);
  client.on('close', () => { try { upstream.destroy(); } catch { /* 忽略 */ } });
  upstream.on('close', () => { try { client.destroy(); } catch { /* 忽略 */ } });
  client.pipe(upstream);
  upstream.pipe(client);
  return cleanup;
}

/** 建立到目标的 TCP 连接（失败时回调 error） */
export function connectTarget(host: string, port: number, onConnect: (upstream: Socket) => void, onError: () => void): Socket {
  const upstream = netConnect({ host, port });
  upstream.once('connect', () => onConnect(upstream));
  upstream.once('error', onError);
  return upstream;
}
