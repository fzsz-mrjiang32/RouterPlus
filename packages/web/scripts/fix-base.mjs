import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * 构建后处理：把 index.html 里的相对资源路径改为「控制台前缀占位符 + 绝对路径」。
 *
 * 为什么需要：vite 的 base 是 './'（控制台前缀可配置，构建期未知），
 * 但用户直接打开 /settings/logs 这类子路由时，`./assets/...` 会被浏览器
 * 解析成 `/settings/assets/...` → 404 → 白屏。服务端渲染 index.html 时
 * 会把 __CONSOLE_BASE_TOKEN__ 替换成实际前缀，资源即可正确加载。
 */
const file = join(process.cwd(), 'dist', 'index.html');
let html = readFileSync(file, 'utf8');
let changed = 0;
for (const attr of ['src="./assets/', 'href="./assets/']) {
  const token = attr.replace('./assets/', '__CONSOLE_BASE_TOKEN__/assets/');
  while (html.includes(attr)) {
    html = html.replace(attr, token);
    changed += 1;
  }
}
writeFileSync(file, html);
console.log(`[fix-base] replaced ${changed} relative asset path(s) with __CONSOLE_BASE_TOKEN__`);
