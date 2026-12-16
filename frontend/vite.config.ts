import { defineConfig } from 'vite'
import vue from '@vitejs/plugin-vue'
import UnoCSS from 'unocss/vite'

// 开发时把 /api 代理到本地后端（rp serve 默认 8080）；
// 构建产物由后端在 /_console 下托管（hash 路由，不依赖部署前缀）。
export default defineConfig({
  base: './',
  plugins: [vue(), UnoCSS()],
  server: {
    port: 5173,
    proxy: {
      '/api': { target: 'http://127.0.0.1:8080', changeOrigin: true },
    },
  },
  build: {
    outDir: 'dist',
    chunkSizeWarningLimit: 2000,
  },
})
