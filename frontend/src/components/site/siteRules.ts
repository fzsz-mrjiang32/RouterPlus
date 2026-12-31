import type { SiteInput } from '../../api'

/** 站点字段的本地校验：与后端 store.rs::validate_site 同一口径，错误落在对应控件下。 */
export const SITE_NAME_MAX = 64

export function normalizeHostText(text: string): string[] {
  const out: string[] = []
  for (const raw of text.split(',')) {
    const host = raw.trim().toLowerCase().replace(/\.$/, '')
    if (host && !out.includes(host)) out.push(host)
  }
  return out
}

/** 返回错误文案；空串表示合法。 */
export function hostProblem(host: string): string {
  if (!host) return 'Host 不能为空'
  if (host.includes('://')) return 'Host 只填主机名，不要带 http:// 或 https://'
  if (host.includes('/') || /:\d+$/.test(host)) return 'Host 只填主机名，不要带端口或路径'
  if (host.includes('*') && !host.startsWith('*.')) return '通配符只能写在最前面，如 *.example.com'
  if (!/^(\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)*$/.test(host)) return 'Host 含非法字符，只能用字母、数字、- 和 .'
  if (host.startsWith('*.') && !host.slice(2).includes('.')) return '通配符后面要跟完整域名，如 *.example.com'
  return ''
}

export function hostsProblem(names: string[]): string {
  if (!names.length) return '至少填一个 Host（逗号分隔）'
  for (const h of names) {
    const err = hostProblem(h)
    if (err) return `${h}：${err}`
  }
  return ''
}

export function upstreamProblem(model: SiteInput): { upstreamHost?: string; upstreamPort?: string; upstreamScheme?: string } {
  const out: { upstreamHost?: string; upstreamPort?: string; upstreamScheme?: string } = {}
  const host = (model.upstreamHost ?? '').trim()
  if (!host) {
    out.upstreamHost = '上游主机不能为空（纯跳转站点可留空，由跳转规则接手）'
  } else if (host.includes('://') || host.includes('/') || /\s/.test(host)) {
    out.upstreamHost = '上游主机只写主机名（127.0.0.1 或 example.com），不要带协议或路径'
  }
  const port = Number(model.upstreamPort ?? 0)
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    out.upstreamPort = '端口要在 1 到 65535 之间'
  }
  if (model.upstreamScheme && !['http', 'https'].includes(model.upstreamScheme)) {
    out.upstreamScheme = '上游协议只支持 http 或 https'
  }
  return out
}

export function hostsMatch(a: string, b: string): boolean {
  const norm = (s: string) => s.trim().toLowerCase().replace(/\.$/, '')
  const x = norm(a)
  const y = norm(b)
  if (x.startsWith('*.')) return y.endsWith(x.slice(1))
  if (y.startsWith('*.')) return x.endsWith(y.slice(1))
  return x === y
}
