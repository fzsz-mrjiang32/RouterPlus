import { t } from '../i18n';

/** 绝对时间：YYYY-MM-DD HH:mm:ss（本地时区） */
export function formatTime(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/**
 * 紧凑时间：MM-DD HH:mm:ss（本地时区）。
 * 用于日志流等窄列场景——完整 formatTime 有 19 字符，塞进固定窄列 + nowrap
 * 会溢出压到相邻列（如日志等级标签）。去掉年份但保留日期，跨天也能分辨，
 * 完整时间由调用方放 title 供 hover 查看。
 */
export function formatCompactTime(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  if (Number.isNaN(d.getTime())) return String(iso);
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

/** 相对时间：3 分钟前 / 2 小时前（用于会话「最近活跃」列） */
export function formatRelative(iso: string | Date): string {
  const d = typeof iso === 'string' ? new Date(iso) : iso;
  const ts = d.getTime();
  if (Number.isNaN(ts)) return String(iso);
  const diff = Math.max(0, Date.now() - ts);
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return t('common.justNow');
  if (sec < 60) return t('common.secondsAgo', { n: sec });
  const min = Math.floor(sec / 60);
  if (min < 60) return t('common.minutesAgo', { n: min });
  const hour = Math.floor(min / 60);
  if (hour < 24) return t('common.hoursAgo', { n: hour });
  return t('common.daysAgo', { n: Math.floor(hour / 24) });
}

/** 字节数 → 人类可读（1.2 KB / 3.4 MB） */
export function formatBytes(n: number | null | undefined): string {
  if (!n || n <= 0) return '0 B';
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** 毫秒 → 简短文本（12ms / 1.24s） */
export function formatMs(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return '—';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}
