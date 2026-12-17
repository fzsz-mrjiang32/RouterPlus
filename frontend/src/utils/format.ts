/** 字节数 → 人类可读 */
export function formatBytes(n: number | undefined | null): string {
  const v = Number(n ?? 0)
  if (!Number.isFinite(v) || v <= 0) return '0 B'
  const units = ['B', 'KB', 'MB', 'GB', 'TB']
  const i = Math.min(units.length - 1, Math.floor(Math.log(v) / Math.log(1024)))
  return `${(v / Math.pow(1024, i)).toFixed(i === 0 ? 0 : 1)} ${units[i]}`
}

/** Unix 秒 → 本地时间字符串 */
export function formatTime(ts: number | undefined | null): string {
  if (!ts) return '-'
  const d = new Date(ts * 1000)
  const pad = (x: number) => String(x).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`
}

/** Unix 秒 → 剩余时长（用于封禁到期） */
export function formatRemain(ts: number | undefined | null): string {
  if (!ts) return '永久'
  const left = ts - Math.floor(Date.now() / 1000)
  if (left <= 0) return '已过期'
  if (left < 60) return `${left} 秒`
  if (left < 3600) return `${Math.floor(left / 60)} 分钟`
  if (left < 86400) return `${Math.floor(left / 3600)} 小时`
  return `${Math.floor(left / 86400)} 天`
}

/** HTTP 状态码 → naive-ui Tag type */
export function statusType(status: number): 'success' | 'warning' | 'error' | 'info' | 'default' {
  if (status >= 200 && status < 300) return 'success'
  if (status >= 300 && status < 400) return 'info'
  if (status >= 400 && status < 500) return 'warning'
  if (status >= 500) return 'error'
  return 'default'
}
