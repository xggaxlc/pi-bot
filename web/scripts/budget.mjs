#!/usr/bin/env node
/**
 * 前端**体积预算**校验（W-b，07-web-perf F12 / §5）。
 *
 * 为什么要有这个脚本：入口 chunk 从 496 kB（gzip）掉到 236 kB 靠的是「`PrismLight` 固定语言集 + 弹窗懒加载 +
 * vendor 拆分」三件事，任何一件被后人无意识地改回去，体积都会**悄悄**涨回来——没有任何功能会坏，所以只能靠
 * 数字守住。`precompress.mjs` 只保证 `.gz` / `.br` 齐全（漏了会让 serveStatic 静默回退），它不看大小。
 *
 * ## 口径
 *
 * - **入口 chunk**：`index.html` 里 `<script type="module">` 指向的那个 JS（vite manifest 里 `isEntry` 的那条）。
 * - **首屏 JS 合计**：入口 chunk + 它的**静态 import 闭包**（`manualChunks` 拆出来的 vendor chunk 都算首屏，
 *   因为浏览器一打开就要下载并解析它们）。**这个数才是真正的“首屏体积”**：只卡入口 chunk 的话，把代码全挪进
 *   vendor chunk 就能骗过去，所以两条都卡。
 * - **CSS 合计**：manifest 里入口 CSS。
 * - **最大的单个懒加载 chunk**：防止有人把东西全塞进一个 `React.lazy` 的 chunk 里，首屏数字好看、点开却等半天。
 *
 * 大小一律用 **gzip level 9** 现算（和 `precompress.mjs` 生成 `.gz` 的参数一致，也与 07-web-perf §1 的
 * “gzip” 口径一致）；`.br` 有就顺带显示，不作为预算口径（brotli 质量 11 太慢，不适合每次构建都现算全部）。
 *
 * ## 用法
 *
 *   node scripts/budget.mjs <outDir>                        # 用同目录的 ../budget.json
 *   node scripts/budget.mjs <outDir> --budget <file.json>   # 指定预算文件（测试用）
 *   node scripts/budget.mjs <outDir> --json                 # 只打一行 JSON 摘要
 *
 * 超预算时以非零码退出，并在 stderr 里逐条列出「哪一项 / 现在多少 / 预算多少 / 超了多少」。
 * 预算值在 `web/budget.json`，键名见 {@link CHECKS}；缺某个键就跳过那一项检查（方便局部收紧）。
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const USAGE = `用法：node scripts/budget.mjs <outDir> [--budget <file.json>] [--json]

  <outDir>            vite 的实际输出目录（含 .vite/manifest.json）
  --budget <file>     预算文件，默认 web/budget.json
  --json              只输出一行 JSON 摘要（给工具用）

超预算（入口 chunk / 首屏 JS 合计 / CSS / 最大的懒加载 chunk 的 gzip）时以非零码退出。`;

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_BUDGET_PATH = path.join(SCRIPT_DIR, '..', 'budget.json');

const GZIP_LEVEL = 9;
const ASSET_RE = /\.(?:js|css)$/;

const args = process.argv.slice(2);
if (args.includes('-h') || args.includes('--help')) {
  console.log(USAGE);
  process.exit(0);
}

let budgetPath = DEFAULT_BUDGET_PATH;
let jsonOnly = false;
const positional = [];
for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];
  if (arg === '--budget') {
    budgetPath = path.resolve(args[i + 1] ?? '');
    i += 1;
  } else if (arg === '--json') {
    jsonOnly = true;
  } else if (arg.startsWith('-')) {
    console.error(`budget: 未知参数 ${arg}\n\n${USAGE}`);
    process.exit(2);
  } else {
    positional.push(arg);
  }
}
if (positional.length !== 1) {
  console.error(USAGE);
  process.exit(2);
}

const outDir = path.resolve(positional[0]);

const fail = (message) => {
  console.error(`budget: ${message}`);
  process.exit(1);
};
const kib = (bytes) => bytes / 1024;
const fmt = (kb) => `${kb.toFixed(1)} KiB`;

/** 找 vite manifest：vite 6 写在 `<outDir>/.vite/manifest.json`。 */
function readManifest() {
  const candidates = [path.join(outDir, '.vite', 'manifest.json'), path.join(outDir, 'manifest.json')];
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return JSON.parse(fs.readFileSync(candidate, 'utf8'));
  }
  fail(
    `${outDir} 里没有 .vite/manifest.json —— 这不像一份带 manifest 的 vite 产物。` +
      'web/vite.config.ts 里 build.manifest 必须为 true（预算靠它认入口 chunk 与静态 import 闭包）。',
  );
  return null;
}

const budget = JSON.parse(fs.readFileSync(budgetPath, 'utf8'));
const manifest = readManifest();

const entries = Object.entries(manifest).filter(([, record]) => record && record.isEntry);
if (entries.length !== 1) {
  fail(`manifest 里应当正好有 1 个 isEntry 条目，实际 ${entries.length} 个（${entries.map(([k]) => k).join(', ')}）`);
}
const [entryKey, entryRecord] = entries[0];

/** 入口 + 静态 import 闭包里的所有 chunk key。 */
function initialChunkKeys() {
  const seen = new Set();
  const queue = [entryKey];
  while (queue.length > 0) {
    const key = queue.shift();
    if (seen.has(key)) continue;
    seen.add(key);
    const record = manifest[key];
    if (!record) continue;
    for (const imported of record.imports ?? []) queue.push(imported);
  }
  return seen;
}

const initialKeys = initialChunkKeys();
const initialJsFiles = new Set();
const initialCssFiles = new Set();
for (const key of initialKeys) {
  const record = manifest[key];
  if (!record) continue;
  if (typeof record.file === 'string' && record.file.endsWith('.js')) initialJsFiles.add(record.file);
  for (const css of record.css ?? []) initialCssFiles.add(css);
}

// 只统计真正存在的文件（manifest 里可能引用 `__vite__` 之类的虚拟条目）。
const stat = (rel) => {
  const absolute = path.join(outDir, rel);
  try {
    const stats = fs.statSync(absolute);
    return stats.isFile() ? { absolute, size: stats.size } : null;
  } catch {
    return null;
  }
};

const measure = (rel) => {
  const info = stat(rel);
  if (!info) return null;
  const buffer = fs.readFileSync(info.absolute);
  const gzip = zlib.gzipSync(buffer, { level: GZIP_LEVEL }).length;
  const brFile = stat(`${rel}.br`);
  return { rel, raw: info.size, gzip, br: brFile ? brFile.size : null };
};

const assetsDir = path.join(outDir, 'assets');
const assetNames = fs.existsSync(assetsDir)
  ? fs
      .readdirSync(assetsDir)
      .filter((name) => ASSET_RE.test(name))
      .sort()
  : [];
if (assetNames.length === 0) fail(`${assetsDir} 里没有 .js / .css —— outDir 写错了？`);

const rows = assetNames.map((name) => ({ ...measure(path.posix.join('assets', name)), name }));

const sum = (rowsToSum, field) => rowsToSum.reduce((total, row) => total + (row?.[field] ?? 0), 0);

const entryRow = rows.find((row) => entryRecord.file?.endsWith(row.name));
if (!entryRow) fail(`入口 chunk ${entryRecord.file} 不在 assets/ 里`);

const isInitial = (row) => initialJsFiles.has(path.posix.join('assets', row.name));
const isInitialCss = (row) => initialCssFiles.has(path.posix.join('assets', row.name));

const initialJsRows = rows.filter((row) => row.name.endsWith('.js') && isInitial(row));
const lazyRows = rows.filter((row) => row.name.endsWith('.js') && !isInitial(row));
const cssRows = rows.filter((row) => row.name.endsWith('.css'));

const entryKb = kib(entryRow.gzip);
const initialJsKb = kib(sum(initialJsRows, 'gzip'));
const cssKb = kib(sum(cssRows.filter(isInitialCss), 'gzip') || sum(cssRows, 'gzip'));
const largestLazyKb = kib(Math.max(0, ...lazyRows.map((row) => row.gzip)));

/** 预算项：`key` 是 budget.json 里的键，`measure` 是当前值（KiB）。 */
const CHECKS = [
  { key: 'entryJsGzipKb', label: '入口 chunk JS（gzip）', actual: entryKb },
  { key: 'initialJsGzipKb', label: '首屏 JS 合计（入口 + 静态 vendor，gzip）', actual: initialJsKb },
  { key: 'cssGzipKb', label: 'CSS（gzip）', actual: cssKb },
  { key: 'lazyChunkJsGzipKb', label: '最大的单个懒加载 chunk JS（gzip）', actual: largestLazyKb },
];

const exceeded = [];
const skipped = [];
for (const check of CHECKS) {
  const limit = budget[check.key];
  if (typeof limit !== 'number') {
    skipped.push(check.key);
    continue;
  }
  if (check.actual > limit) exceeded.push({ ...check, limit });
}

if (jsonOnly) {
  console.log(
    JSON.stringify({
      outDir,
      budget: budgetPath,
      entry: entryKb,
      initialJs: initialJsKb,
      css: cssKb,
      largestLazy: largestLazyKb,
      exceeded: exceeded.map((item) => item.key),
    }),
  );
  process.exit(exceeded.length > 0 ? 1 : 0);
}

const role = (row) => {
  if (row.name === entryRow.name) return 'entry';
  if (row.name.endsWith('.css')) return isInitialCss(row) ? 'initial' : 'lazy';
  return isInitial(row) ? 'initial' : 'lazy';
};
const line = (row) =>
  `  ${role(row).padEnd(8)} ${row.name.padEnd(38)} ${fmt(kib(row.raw)).padStart(10)} → gz ${fmt(kib(row.gzip)).padStart(
    9,
  )}${row.br === null ? '' : ` / br ${fmt(kib(row.br)).padStart(9)}`}`;

console.log(`budget: 产物 ${outDir}`);
console.log('  —— 每个 assets 文件（原始 → gzip[ / brotli]）——');
for (const row of rows) console.log(line(row));
console.log('  —— 预算项 ——');
for (const check of CHECKS) {
  const limit = budget[check.key];
  if (typeof limit !== 'number') {
    console.log(`  ${check.label.padEnd(44)} ${fmt(check.actual).padStart(11)}   （预算文件没有 ${check.key}，跳过）`);
    continue;
  }
  const used = limit === 0 ? 100 : (check.actual / limit) * 100;
  // 预警口径（07-spec-web-batch2 §4.3）：「距上限不足 8%」才 ⚠️，不是「用掉 90%」。
  // 后者在 90–92% 这一段会一直亮着（余量还有一成，预警失去意义）。四项共用这一个判断。
  // ⚠️ 只是提示，**不影响退出码**；超预算仍是 ❌ + 退出码 1。
  const headroom = limit === 0 ? 0 : (limit - check.actual) / limit;
  const mark = check.actual > limit ? '❌' : headroom < 0.08 ? '⚠️ ' : '✅';
  console.log(
    `  ${mark} ${check.label.padEnd(44)} ${fmt(check.actual).padStart(11)} / ${fmt(limit).padStart(9)}  (${used.toFixed(
      0,
    )}%)`,
  );
}
if (skipped.length > 0) console.log(`budget: 跳过的预算项（budget.json 没写）：${skipped.join(', ')}`);

if (exceeded.length > 0) {
  console.error(`\nbudget: ${exceeded.length} 项超出预算 —— 这不是警告，构建到此失败：`);
  for (const item of exceeded) {
    console.error(
      `  - ${item.label}：现在 ${fmt(item.actual)}，预算 ${fmt(item.limit)}，超 ${fmt(item.actual - item.limit)}`,
    );
  }
  console.error(
    '\n要么把体积降回去（07-web-perf §3 的 F2/F3：`PrismLight` 固定语言集、弹窗 `React.lazy`、' +
      'vendor 拆分、别把 markdown 打进首屏），要么在 web/budget.json 里**说明理由**后调高并在 PR 里写前后数字。',
  );
  process.exit(1);
}

console.log(
  `budget: 全部通过（入口 ${fmt(entryKb)} / 首屏 JS 合计 ${fmt(initialJsKb)} / CSS ${fmt(cssKb)} / 最大懒加载 ${fmt(
    largestLazyKb,
  )}）`,
);
