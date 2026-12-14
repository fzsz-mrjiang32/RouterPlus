import { defineConfig } from 'vite';
import vue from '@vitejs/plugin-vue';
import UnoCSS from 'unocss/vite';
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
interface RepoVersion {
  display: string;
  code: number;
}

function readRepoVersion(): RepoVersion {
  try {
    const raw = readFileSync(resolve(configDir, '../../version.json'), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown; versionCode?: unknown };
    return {
      display: typeof parsed.version === 'string' ? parsed.version.trim() : '',
      code: Number.isInteger(parsed.versionCode) ? (parsed.versionCode as number) : 0,
    };
  } catch {
    return { display: '', code: 0 };
  }
}

const repoVersion = readRepoVersion();

export default defineConfig({
  plugins: [vue(), UnoCSS()],
  define: {
    __APP_VERSION__: JSON.stringify(repoVersion.display),
    __APP_VERSION_CODE__: JSON.stringify(repoVersion.code),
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
    /**
     * 手动分包（v1.0.1 首屏优化）。
     *
     * 之前 Element Plus、Vue 运行时和业务代码全被塞进同一个 index-*.js（1.1MB），
     * 任何一次业务改动都会让整个文件哈希变化——用户每次升级都要重下全部依赖。
     * 按「变动频率」拆开：
     * - vendor-vue：Vue 全家桶，几乎不变，可长期缓存；
     * - vendor-element：Element Plus，只在升级 EP 时变；
     * - 其余业务代码留主包。
     * 三者并行下载，且命中缓存时首屏只需拉主包。
     */
    rollupOptions: {
      output: {
        manualChunks(id: string) {
          if (!id.includes('node_modules')) return undefined;
          if (id.includes('element-plus') || id.includes('@element-plus')) return 'vendor-element';
          if (
            id.includes('/vue/') ||
            id.includes('@vue/') ||
            id.includes('vue-router') ||
            id.includes('pinia')
          ) {
            return 'vendor-vue';
          }
          return undefined;
        },
      },
    },
  },
  worker: {
    format: 'es',
  },
});
