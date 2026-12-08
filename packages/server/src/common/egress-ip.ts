/**
 * 本机实际出口 IP 探测（v0.9.5 任务六：链路卡「代理」卡）。
 *
 * 与 gateway/cloudflare.service 的 detectPublicIp 同源端点（ipify / CF trace），
 * 但独立成模块：流量落库路径不应依赖网关服务。进程级缓存——出口 IP 不会频繁变化，
 * 成功后本次进程生命周期内直接复用；失败不缓存，下次落库重试。
 */

let egressPromise: Promise<string | null> | null = null;

async function probe(): Promise<string | null> {
  const endpoints = ['https://api.ipify.org?format=json', 'https://api.cloudflare.com/cdn-cgi/trace'];
  for (const url of endpoints) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(8_000) });
      const text = await res.text();
      if (url.includes('ipify')) {
        const ip = (JSON.parse(text) as { ip?: string }).ip;
        if (ip) return ip;
      } else {
        const line = text.split('\n').find((l) => l.startsWith('ip='));
        if (line) return line.slice(3).trim();
      }
    } catch {
      /* 换下一个端点 */
    }
  }
  return null;
}

/** 取本机出口 IP；成功结果进程内缓存，失败返回 null（不缓存，下次重试） */
export function detectEgressIp(): Promise<string | null> {
  if (!egressPromise) {
    egressPromise = probe().then((ip) => {
      if (!ip) egressPromise = null; // 失败不缓存
      return ip;
    });
  }
  return egressPromise;
}

/** 单测用：清空进程级缓存 */
export function resetEgressCache(): void {
  egressPromise = null;
}
