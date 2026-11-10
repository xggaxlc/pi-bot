import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const apiTarget = process.env.VITE_API_TARGET || 'http://localhost:3210';

export default defineConfig({
  plugins: [react()],
  resolve: {
    alias: {
      '@': path.resolve(__dirname, './src'),
    },
  },
  server: {
    port: 5173,
    proxy: {
      '/api': {
        target: apiTarget,
        changeOrigin: true,
        // changeOrigin 把 Host 改成了后端地址，而浏览器的 Origin 还是 dev server 自己：后端写接口按
        // 「Origin 等于 Host」放行（G-1），不改 Origin 本地开发会被自己 403。只有页面与 dev server 同源时才改写成
        // 后端 origin；别的站点经代理打过来，Origin 原样转发，照样被后端拒绝。
        configure: (proxy) => {
          proxy.on('proxyReq', (proxyReq, req) => {
            const origin = req.headers.origin;
            if (!origin || !req.headers.host) return;
            try {
              if (new URL(origin).host === new URL(`http://${req.headers.host}`).host) {
                proxyReq.setHeader('origin', new URL(apiTarget).origin);
              }
            } catch {
              // 非法 Origin 原样转发，交给后端拒绝
            }
          });
        },
      },
    },
  },
  build: {
    outDir: '../public',
    emptyOutDir: true, // public/ 下只剩构建产物；index.legacy.html 已删除，安全清空
  },
});
