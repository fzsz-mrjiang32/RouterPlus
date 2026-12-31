import type { Cert, Site } from '../api'

/** Host 归一化：小写、去尾点（与数据面 state.rs::find_host 同一口径） */
export function normalizeHost(raw: string): string {
  return raw.trim().toLowerCase().replace(/\.$/, '')
}

/** 证书覆盖某个 Host：精确匹配或 `*.` 通配后缀匹配（证书 altNames 也算） */
export function certCoversHost(cert: Cert, host: string): boolean {
  const target = normalizeHost(host)
  if (!target) return false
  const names = [cert.domain, ...(cert.altNames ?? [])].map(normalizeHost)
  return names.some((name) => {
    if (name.startsWith('*.')) {
      const suffix = name.slice(2)
      return target !== suffix && target.endsWith(`.${suffix}`)
    }
    return name === target
  })
}

/** 证书被哪些站点使用，以及是否通过通配命中 */
export function sitesUsingCert(cert: Cert, sites: Site[]): Array<{ site: Site; wildcard: boolean }> {
  const out: Array<{ site: Site; wildcard: boolean }> = []
  for (const site of sites) {
    if (site.system) continue
    for (const host of site.serverNames ?? []) {
      const names = [cert.domain, ...(cert.altNames ?? [])].map(normalizeHost)
      const wildcard = names.some(
        (n) => n.startsWith('*.') && normalizeHost(host).endsWith(`.${n.slice(2)}`),
      )
      if (certCoversHost(cert, host)) {
        out.push({ site, wildcard })
        break
      }
    }
  }
  return out
}

/** 站点命中了哪些证书（含通配标记） */
export function certsForSite(site: Site, certs: Cert[]): Array<{ cert: Cert; wildcard: boolean }> {
  const out: Array<{ cert: Cert; wildcard: boolean }> = []
  for (const cert of certs) {
    for (const host of site.serverNames ?? []) {
      const names = [cert.domain, ...(cert.altNames ?? [])].map(normalizeHost)
      const wildcard = names.some(
        (n) => n.startsWith('*.') && normalizeHost(host).endsWith(`.${n.slice(2)}`),
      )
      if (certCoversHost(cert, host)) {
        out.push({ cert, wildcard })
        break
      }
    }
  }
  return out
}

/** 剩余天数按后端 expiresAt（Unix 秒）算；<=0 为已过期 */
export function daysLeft(expiresAt?: number | null): number {
  if (!expiresAt) return -1
  return Math.ceil((expiresAt - Date.now() / 1000) / 86400)
}

/** 剩余天数分级：>30 正常 / 7..30 提醒 / <7 已过期或临期警示 */
export function certTone(expiresAt?: number | null): 'ok' | 'warn' | 'bad' {
  const left = daysLeft(expiresAt)
  if (left < 7) return 'bad'
  if (left <= 30) return 'warn'
  return 'ok'
}
