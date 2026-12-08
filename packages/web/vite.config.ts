import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import { readFileSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

// vite.config.ts 是 ESM，__dirname 不存在（tsconfig 无 node 类型，故用 import.meta.url 推导）
const configDir = dirname(fileURLToPath(import.meta.url));

const target = process.env.VITE_API_TARGET ?? 'http://localhost:8080';

/**
 * v0.10.3：版本号单一来源。
 * 仓库根 version.json 是唯一真相（服务端 gen-build-version.mjs 也读它），
 * 这里在构建期把同一个值注入前端，杜绝「前端手写常量忘改」。
 * 读不到时注入空串，version.ts 会回退到 v0.0.0-dev 便于识别。
 */
function readRepoVersion(): string {
  try {
    const raw = readFileSync(resolve(configDir, '../../version.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' ? parsed.version.trim() : '';
  } catch {
    return '';
  }
}

export default defineConfig({
  plugins: [vue()],
  define: {
    __APP_VERSION__: JSON.stringify(readRepoVersion()),
  },
  // 相对路径：打包后资源按当前目录解析，控制台前缀可随时改（/_console、/x9f2...）
  base: './',
  server: {
    host: '0.0.0.0',
    port: 5173,
    proxy: {
      '/_console': { target, changeOrigin: true },
      '/health': { target, changeOrigin: true },
    },
  },
  build: {
    // Monaco 单 chunk 体积较大，放宽告警阈值（构建成功即可）
    chunkSizeWarningLimit: 4000,
  },
  worker: {
    format: 'es',
  },
});
