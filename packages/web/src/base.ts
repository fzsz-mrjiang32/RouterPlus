/**
 * 控制台基路径。
 *
 * 生产：服务端渲染 index.html 时把占位符替换成实际前缀（默认 /_console）。
 * 开发：固定 /_console，vite proxy 会把请求转给后端。
 *
 * 之所以要运行时注入而不是编译进产物：控制台前缀是"防爆破"手段，
 * 允许用户在设置里改成任意随机串，改完重启即生效，不需要重新构建前端。
 */
const RAW = typeof window !== 'undefined' ? (window as unknown as { __CONSOLE_BASE__?: string }).__CONSOLE_BASE__ : '';

export const CONSOLE_BASE: string = import.meta.env.DEV
  ? '/_console'
  : (() => {
      const raw = String(RAW ?? '').trim();
      if (!raw || raw.includes('__CONSOLE_BASE_TOKEN__')) return '';
      return raw.replace(/\/+$/, '');
    })();

/** 拼接控制台绝对路径：withBase('/graphql') -> '/_console/graphql' */
export function withBase(path: string): string {
  const p = path.startsWith('/') ? path : `/${path}`;
  return CONSOLE_BASE ? `${CONSOLE_BASE}${p}` : p;
}
