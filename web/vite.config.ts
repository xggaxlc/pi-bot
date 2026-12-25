import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';
import path from 'path';

const apiTarget = process.env.VITE_API_TARGET || 'http://localhost:3210';

/**
 * 从模块 id 里取 npm 包名（`…/node_modules/@radix-ui/react-dialog/dist/…` → `@radix-ui/react-dialog`）。
 * 取不到（业务代码、虚拟模块）返回 `null`。
 */
function packageNameOf(id: string): string | null {
  const marker = '/node_modules/';
  const index = id.lastIndexOf(marker);
  if (index === -1) return null;
  const rest = id.slice(index + marker.length);
  if (rest.startsWith('@')) return rest.split('/').slice(0, 2).join('/');
  return rest.split('/')[0];
}

/**
 * vendor 分组（W-b，07-web-perf F3）。
 *
 * 目的有两个：
 * 1. **发版缓存**：业务代码一变，入口 chunk 的 hash 就变，但 react / markdown / 高亮这些 vendor 的 hash 不变，
 *    浏览器直接命中 `immutable` 缓存。不做拆分时全站只有一个 chunk，每次发版都得重下全部依赖。
 * 2. **并行下载**：入口 chunk 变小，几个 vendor chunk 可以并行取。
 *
 * 三条纪律：
 * - **按包名归组**（`packages` 精确名 + `prefixes` 明确前缀），不做路径 substring 硬匹配。
 * - **`react` 只在一个 chunk 里**：react / react-dom / scheduler 必须同组，否则两个 chunk 各带一份 React →
 *   hooks 直接报错。用精确相等判断，避免 `react-markdown` / `react-syntax-highlighter` 这类“名字以 react
 *   开头”的包被误收进来。
 * - **不能出现循环 chunk**：每个 vendor chunk 只允许单向依赖 `vendor-react`。下面每组都把该组自己的运行时
 *   依赖闭包算进去了（`refractor` 依赖的 `hastscript` / `parse-entities` 归 markdown；`@radix-ui/*` 依赖的
 *   `aria-hidden` / `react-remove-scroll` 系列归 radix），否则 rollup 会报 `Circular chunk: A -> B -> A`，
 *   运行时可能有 TDZ。**改这里之后必须确认构建输出里没有这条警告。**
 *
 * 业务代码（`web/src/**`）永远留在入口 / 各个 `React.lazy` 的异步 chunk 里。
 */
const VENDOR_GROUPS: ReadonlyArray<{
  name: string;
  packages: readonly string[];
  prefixes?: readonly string[];
}> = [
  { name: 'vendor-react', packages: ['react', 'react-dom', 'scheduler'] },
  {
    name: 'vendor-highlight',
    packages: [
      'react-syntax-highlighter',
      'refractor',
      'prismjs',
      'lowlight',
      'highlight.js',
      'fault',
      '@babel/runtime',
    ],
  },
  {
    name: 'vendor-markdown',
    packages: [
      'react-markdown',
      'remark-gfm',
      'remark-cjk-friendly',
      // micromark-extension-cjk-friendly-util 的依赖：不列进来会被归进首屏的 vendor-misc。
      'get-east-asian-width',
      'unified',
      'vfile',
      'vfile-message',
      'bail',
      'trough',
      'devlop',
      'zwitch',
      'is-plain-obj',
      'extend',
      'ccount',
      'longest-streak',
      'markdown-table',
      'trim-lines',
      'property-information',
      'hastscript',
      'parse-entities',
      'decode-named-character-reference',
      'character-entities',
      'character-entities-html4',
      'character-entities-legacy',
      'character-reference-invalid',
      'is-alphabetical',
      'is-alphanumerical',
      'is-decimal',
      'is-hexadecimal',
      'stringify-entities',
      'space-separated-tokens',
      'comma-separated-tokens',
      'html-url-attributes',
      'style-to-object',
      'inline-style-parser',
      'web-namespaces',
      'estree-util-is-identifier-name',
      'escape-string-regexp',
      '@ungap/structured-clone',
    ],
    // micromark-* / mdast-* / hast-* / unist-* / remark-* 是 markdown 的主干，按前缀收。
    prefixes: ['remark-', 'micromark', 'mdast-', 'hast-', 'unist-'],
  },
  {
    name: 'vendor-radix',
    packages: [
      'aria-hidden',
      'react-remove-scroll',
      'react-remove-scroll-bar',
      'react-style-singleton',
      'react-focus-lock',
      'react-clientside-effect',
      'focus-lock',
      'use-sidecar',
      'use-callback-ref',
      'get-nonce',
      'detect-node-es',
      'tslib',
    ],
    prefixes: ['@radix-ui/', '@floating-ui/'],
  },
];

/** 把一个模块 id 归到哪个 vendor chunk（业务代码返回 `undefined`，留在默认 chunk）。 */
function vendorGroupOf(id: string): string | undefined {
  const pkg = packageNameOf(id);
  if (!pkg) return undefined;
  // 首屏还债（候选 A，07-spec-web-batch2 §4.1）：`tailwind-merge` 只被懒加载的 `MemoryManagerModal`
  // 引用，返回 undefined 让它跟着那个异步 chunk 走。收进 `vendor-misc` 就等于又回首屏（省下的就是 0）。
  if (pkg === 'tailwind-merge' || pkg === 'qrcode-generator') return undefined;
  for (const group of VENDOR_GROUPS) {
    if (group.packages.includes(pkg)) return group.name;
    if (group.prefixes?.some((prefix) => pkg.startsWith(prefix))) return group.name;
  }
  return 'vendor-misc';
}

/**
 * rolldown 的分组配置（D224 换 `rolldown-vite` 时从 `manualChunks` 迁过来）。
 *
 * `manualChunks` 被 rolldown 当作 deprecated 兼容层接收，实测行为不等价：它会把
 * `vendor-markdown` / `vendor-highlight` 变成**入口的静态 import**（首屏 JS 216 KiB，预算红），
 * 也就是把按需加载的 markdown/高亮又拖回了首屏。所以用原生 `advancedChunks`：
 * 一组一个 `test(id)`，语义与原来的「按包名归组」一一对应。
 */
function vendorChunkGroups() {
  return VENDOR_GROUPS.map((group) => ({
    name: group.name,
    test: (id: string) => vendorGroupOf(id) === group.name,
  })).concat({
    name: 'vendor-misc',
    test: (id: string) => vendorGroupOf(id) === 'vendor-misc',
  });
}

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
        ws: true,
        // changeOrigin 把 Host 改成了后端地址，而浏览器的 Origin 还是 dev server 自己：后端写接口按
        // 「Origin 等于 Host」放行（G-1），不改 Origin 本地开发会被自己 403。只有页面与 dev server 同源时才改写成
        // 后端 origin；别的站点经代理打过来，Origin 原样转发，照样被后端拒绝。
        configure: (proxy) => {
          const rewriteOrigin = (
            proxyReq: { setHeader: (name: string, value: string) => void },
            req: { headers: { origin?: string; host?: string } },
          ) => {
            const origin = req.headers.origin;
            if (!origin || !req.headers.host) return;
            try {
              if (new URL(origin).host === new URL(`http://${req.headers.host}`).host) {
                proxyReq.setHeader('origin', new URL(apiTarget).origin);
              }
            } catch {
              // 非法 Origin 原样转发，交给后端拒绝
            }
          };
          proxy.on('proxyReq', rewriteOrigin);
          proxy.on('proxyReqWs', rewriteOrigin);
        },
      },
    },
  },
  build: {
    // 真正对外的那份由 `scripts/build-public.mjs` 换上去：它先把产物构建到 public/ 旁边的临时目录，成功了
    // 再原子替换。这里的 outDir 只是「单独跑 vite build」时的落点——`emptyOutDir` 是先清空再写，中途被打断
    // 就会让正在跑的服务没有前端（白屏），所以升级流水线一律走 `npm run build:web`。
    outDir: '../public',
    emptyOutDir: true,
    // 产物清单保存在 `<outDir>/.vite/manifest.json`（不进 `assets/`），便于体积巡检与静态引用核对。
    manifest: true,
    rollupOptions: {
      output: { advancedChunks: { groups: vendorChunkGroups() } },
    },
  },
});
