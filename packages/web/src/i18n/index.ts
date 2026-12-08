import { reactive, computed } from 'vue';

export type Locale = 'zh' | 'en';

import zh from './zh';
import en from './en';

type Dict = { [key: string]: string | Dict };

const dicts: Record<Locale, Dict> = { zh, en };

const state = reactive<{ locale: Locale }>({
  locale: (localStorage.getItem('locale') as Locale) || 'zh',
});

/** 当前语言（响应式，供模板 / watch 使用） */
export const locale = computed(() => state.locale);

/** 把 <html lang> 与浏览器标签页标题同步到当前语言 */
function syncDocument(l: Locale): void {
  document.documentElement.setAttribute('lang', l === 'zh' ? 'zh-CN' : 'en');
  // index.html 里的中文 <title> 只作首屏兜底，切换语言后必须跟随字典
  document.title = t('app.name');
}

export function setLocale(l: Locale): void {
  state.locale = l;
  localStorage.setItem('locale', l);
  syncDocument(l);
}

/** 按 "a.b.c" 点路径取词条 */
function lookup(dict: Dict, key: string): string | undefined {
  const parts = key.split('.');
  let node: string | Dict | undefined = dict;
  for (const part of parts) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = node[part];
  }
  return typeof node === 'string' ? node : undefined;
}

/**
 * 取翻译文案。
 * @param key 点路径，如 `traffic.title`
 * @param vars 可选插值，替换 `{n}` 这类占位符
 */
export function t(key: string, vars?: Record<string, string | number>): string {
  const raw = lookup(dicts[state.locale], key) ?? lookup(dicts.zh, key) ?? key;
  if (!vars) return raw;
  return raw.replace(/\{(\w+)\}/g, (m, name: string) => (name in vars ? String(vars[name]) : m));
}

/** 初始化 html lang 与标签页标题（main.ts 调用） */
export function initLocale(): void {
  syncDocument(state.locale);
}
