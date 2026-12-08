import os from 'node:os';

/**
 * 判断某个 IP 是否属于「本机」。
 *
 * 封禁本机 IP 等于把管理员自己锁在门外：控制台和代理往往同机部署，
 * 浏览器访问的源地址可能是 127.0.0.1、::1，也可能是本机的某块网卡地址。
 * 这里统一收口，任何封禁入口都必须先过这一关。
 */

/** 去掉 IPv4-mapped 前缀、IPv6 zone id、首尾空白，统一小写 */
export function normalizeIp(raw: string): string {
  return String(raw ?? '')
    .trim()
    .replace(/^::ffff:/i, '')
    .replace(/%.+$/, '')
    .toLowerCase();
}

/** 本机所有网卡地址（含 IPv4 / IPv6，去掉 zone id） */
function localAddresses(): Set<string> {
  const out = new Set<string>(['127.0.0.1', '::1', '0.0.0.0', '::']);
  try {
    const ifaces = os.networkInterfaces();
    for (const list of Object.values(ifaces)) {
      for (const item of list ?? []) {
        const addr = normalizeIp(item.address);
        if (addr) out.add(addr);
      }
    }
  } catch {
    /* 取网卡失败时至少保留回环地址 */
  }
  return out;
}

/**
 * 私有 / 链路本地网段（IPv4 前缀 + IPv6 前缀）。
 *
 * 控制台与代理几乎总是部署在同一内网：封禁 192.168.x、10.x、172.16-31.x、
 * 169.254.x 或 fe80:: 的客户端，极大概率波及管理员自己或内部探活。
 * 宁可拦截后让用户走解封流程，也不允许一键锁死自己。
 */
const V4_LOCAL_PREFIXES = ['10.', '192.168.', '169.254.', '172.16.', '172.17.', '172.18.', '172.19.', '172.20.', '172.21.', '172.22.', '172.23.', '172.24.', '172.25.', '172.26.', '172.27.', '172.28.', '172.29.', '172.30.', '172.31.'];
const V6_LOCAL_PREFIXES = ['fe80:', 'fc', 'fd'];

/** 是否本机地址（回环 / 本机网卡 / 未指定地址 / 内网与链路本地网段） */
export function isLocalMachineIp(raw: string | null | undefined): boolean {
  const ip = normalizeIp(raw ?? '');
  if (!ip) return false;
  if (ip === 'localhost') return true;
  if (ip.startsWith('127.')) return true;
  if (ip === '::1' || ip === '::' || ip === '0.0.0.0') return true;
  if (V4_LOCAL_PREFIXES.some((p) => ip.startsWith(p))) return true;
  if (ip.includes(':') && V6_LOCAL_PREFIXES.some((p) => ip.startsWith(p))) return true;
  return localAddresses().has(ip);
}

/** 给前端复用：本机地址列表（只读快照） */
export function listLocalMachineIps(): string[] {
  return [...localAddresses()].sort();
}
