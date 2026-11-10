#!/usr/bin/env node
/**
 * 前端构建产物的预压缩（`.gz` / `.br`）+ 构建期校验。
 *
 * 为什么必须在构建里做：`serveStatic({ precompressed: true })` 找不到 `.gz` / `.br` 时会**静默回退**到
 * 未压缩的原文件，不报错（@hono/node-server 2.1.6 `dist/serve-static.mjs:100-113`）。所以预压缩文件一旦
 * 缺失，线上只会“悄悄变慢”，没有任何信号——唯一能兜住的就是让构建失败。
 *
 * 用法：
 *   node scripts/precompress.mjs <outDir>            # 生成缺失 / 过期的 .gz/.br，然后校验
 *   node scripts/precompress.mjs <outDir> --verify   # 只校验，不生成
 *
 * `<outDir>` 是 **vite 实际写出的目录**：`npm run build` 是 `../public`（见 `vite.config.ts` 的
 * `build.outDir`），`npm run check:web` 是 `mkdtemp` 出来的唯一临时目录
 * （`/tmp/pi-bot-web-check-XXXXXX`）。脚本不硬编码任何输出路径，只认参数，
 * 所以对任意 `--outDir` 都成立；目录不像一份 vite 产物（没有 `assets/`、或里面没有 js/css）时直接失败，
 * 写错路径不会“校验通过 0 个文件”。
 *
 * 目标文件：`assets/*.js`、`assets/*.css`，以及 `index.html`（入口文档，压了省一个往返 RTT 的字节）。
 * 带 hash 的图片 / 字体不压：已经是压缩过的二进制，预压缩只浪费磁盘。
 *
 * 只用 Node 自带 `zlib`，不引入依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const USAGE = `用法：node scripts/precompress.mjs <outDir> [--verify]

  <outDir>    vite 的实际输出目录（npm run build → ../public；npm run check:web → /tmp/pi-bot-web-check-XXXXXX）
  --verify    只校验，不生成

给 <outDir> 里的 assets/*.js、assets/*.css、index.html 生成 .gz（level 9）与 .br（quality 11），
并校验每个源文件都有非空的 .gz / .br；缺了就让进程以非零码退出。
`;

const ASSET_RE = /\.(?:js|css)$/;
const FORMATS = [
  { ext: '.gz', encode: (buf) => zlib.gzipSync(buf, { level: 9 }) },
  {
    ext: '.br',
    encode: (buf) =>
      zlib.brotliCompressSync(buf, {
        params: {
          [zlib.constants.BROTLI_PARAM_QUALITY]: 11,
          [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length,
        },
      }),
  },
];

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(USAGE);
  process.exit(0);
}
const verifyOnly = args.includes('--verify');
const positional = args.filter((arg) => !arg.startsWith('-'));
if (positional.length !== 1) {
  console.error(USAGE);
  process.exit(2);
}
const outDir = path.resolve(positional[0]);

const fail = (message) => {
  console.error(`precompress: ${message}`);
  process.exit(1);
};

const rel = (file) => path.relative(outDir, file) || path.basename(file);
const statOf = (file) => {
  try {
    return fs.statSync(file);
  } catch {
    return null;
  }
};
const sizeOf = (file) => {
  const stats = statOf(file);
  return stats && stats.isFile() ? stats.size : null;
};
const kib = (bytes) => `${(bytes / 1024).toFixed(1)} KiB`;
const ratio = (compressed, raw) => (raw === 0 ? '' : ` (−${Math.max(0, Math.round((1 - compressed / raw) * 100))}%)`);

/** 源文件 + 它必须齐全的预压缩文件。 */
function collectTargets(dir) {
  const assetsDir = path.join(dir, 'assets');
  const assetsStats = statOf(assetsDir);
  if (!assetsStats || !assetsStats.isDirectory()) {
    fail(`${dir} 里没有 assets/ 目录 —— 这不像一份 vite 构建产物（outDir 写错了？）`);
  }
  const assets = fs
    .readdirSync(assetsDir)
    .filter((name) => ASSET_RE.test(name))
    .sort();
  if (assets.length === 0) {
    fail(`${assetsDir} 里没有 .js / .css —— 这不像一份 vite 构建产物（outDir 写错了？）`);
  }
  const targets = assets.map((name) => path.join(assetsDir, name));
  const indexHtml = path.join(dir, 'index.html');
  if (sizeOf(indexHtml) !== null) targets.unshift(indexHtml);
  return targets;
}

/** 预压缩文件比源文件新且非空就复用（够用即可，不追求内容指纹）。 */
function isFresh(src, dest) {
  const destSize = sizeOf(dest);
  if (!destSize) return false;
  const destStats = statOf(dest);
  const srcStats = statOf(src);
  if (!destStats || !srcStats) return false;
  return destStats.mtimeMs >= srcStats.mtimeMs;
}

const started = Date.now();
const targets = collectTargets(outDir);
const rows = [];
let written = 0;
let skipped = 0;

if (!verifyOnly) {
  for (const src of targets) {
    const raw = fs.readFileSync(src);
    for (const format of FORMATS) {
      const dest = src + format.ext;
      if (isFresh(src, dest)) {
        skipped += 1;
        continue;
      }
      fs.writeFileSync(dest, format.encode(raw));
      written += 1;
    }
  }
}

// 校验放在生成之后：生成失败 / 有人手删 / 目录被当成别的东西，都在这里变成非零退出。
const missing = [];
for (const src of targets) {
  for (const format of FORMATS) {
    const dest = src + format.ext;
    const size = sizeOf(dest);
    if (size === null || size === 0) missing.push(rel(dest));
  }
}
if (missing.length > 0) {
  console.error(
    `precompress: 缺 ${missing.length} 个预压缩文件。serveStatic 找不到它们时会静默回退到未压缩的原文件，` +
      '线上只会悄悄变慢、不会报错，所以这里直接让构建失败：',
  );
  for (const name of missing) console.error(`  - ${name}`);
  process.exit(1);
}

for (const src of targets) {
  const raw = sizeOf(src) ?? 0;
  const gz = sizeOf(`${src}.gz`) ?? 0;
  const br = sizeOf(`${src}.br`) ?? 0;
  rows.push(`  ${rel(src).padEnd(34)} ${kib(raw).padStart(10)} → gz ${kib(gz).padStart(9)}${ratio(gz, raw)} / br ${kib(br).padStart(9)}${ratio(br, raw)}`);
}

const totalRaw = targets.reduce((sum, src) => sum + (sizeOf(src) ?? 0), 0);
const totalGz = targets.reduce((sum, src) => sum + (sizeOf(`${src}.gz`) ?? 0), 0);
const totalBr = targets.reduce((sum, src) => sum + (sizeOf(`${src}.br`) ?? 0), 0);
console.log(rows.join('\n'));
if (verifyOnly) {
  console.log(`precompress: 校验通过 —— ${targets.length} 个源文件都有非空的 .gz / .br（${rel(outDir) || '.'}）`);
} else {
  console.log(
    `precompress: ${targets.length} 个源文件，生成 ${written} 个预压缩文件，跳过 ${skipped} 个，${Date.now() - started} ms`,
  );
}
console.log(
  `precompress: 合计 ${kib(totalRaw)} → gzip ${kib(totalGz)}${ratio(totalGz, totalRaw)} / brotli ${kib(totalBr)}${ratio(totalBr, totalRaw)}`,
);
