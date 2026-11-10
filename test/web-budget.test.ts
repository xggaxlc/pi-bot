/**
 * 体积预算脚本（W-b，07-web-perf F12）与 `check:web` 的 outDir 唯一化。
 *
 * 为什么要测：预算是**唯一**能挡住“体积悄悄涨回去”的东西（功能测试全绿不代表没变大），而预算脚本自己写错
 * （口径错、认错入口 chunk、超了却退出 0）就等于没有。这里用**造出来的最小产物**跑真脚本，不依赖一次真构建
 * （真构建 16 秒，单元测试里跑不起）。
 *
 * 覆盖：
 * 1. 宽松预算 → 0，并且每个 `assets/*.js|css` 的原始 / gzip 都打出来了；
 * 2. 入口 chunk 超预算 → 非零退出，报错文案点名是哪一项、现在多少、预算多少；
 * 3. **首屏 JS 合计**超预算 → 非零退出（这条是防作弊的：只卡入口 chunk 的话，把代码全挪进 vendor chunk 就骗过去了）；
 * 4. gzip 口径 = zlib level 9（和 `precompress.mjs` 生成 `.gz` 的参数一致）；
 * 5. 没有 manifest（`web/vite.config.ts` 的 `build.manifest` 被关掉）→ 非零退出 + 可操作的提示；
 * 6. `check:web` / `build` 的接线：走 `scripts/check-web.mjs`（唯一 outDir），build 也过预算。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

import { repoRoot } from './helpers/web.js';

const WEB_DIR = path.join(repoRoot, 'web');
const BUDGET_SCRIPT = path.join(WEB_DIR, 'scripts', 'budget.mjs');
const CHECK_WEB_SCRIPT = path.join(WEB_DIR, 'scripts', 'check-web.mjs');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-web-budget-'));
test.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

/** 压缩率接近 1 的伪随机可打印文本，用来精确地“凑出”某个体积。 */
function filler(size: number, seed: number): string {
  let state = seed >>> 0;
  let out = '';
  while (out.length < size) {
    state = (state * 1103515245 + 12345) % 2147483648;
    out += String.fromCharCode(33 + (state % 90));
  }
  return out;
}

interface Fixture {
  dir: string;
  files: Record<string, number>;
}

/** 造一份最小 vite 产物：`index.html` + `assets/*.js|css` + `.vite/manifest.json`。 */
function makeFixture(name: string): Fixture {
  const dir = path.join(tmpRoot, name);
  fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.vite'), { recursive: true });

  const sizes: Record<string, number> = {
    'assets/index-entry.js': 6000,
    'assets/vendor-react.js': 12000,
    'assets/index-style.css': 4000,
    'assets/SettingsModal-lazy.js': 20000,
  };
  Object.entries(sizes).forEach(([rel, size], index) => {
    fs.writeFileSync(path.join(dir, rel), filler(size, 17 + index));
  });
  fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><script type="module" src="/assets/index-entry.js"></script>');

  fs.writeFileSync(
    path.join(dir, '.vite', 'manifest.json'),
    JSON.stringify(
      {
        'index.html': {
          file: 'assets/index-entry.js',
          isEntry: true,
          imports: ['_vendor-react.js'],
          css: ['assets/index-style.css'],
          dynamicImports: ['src/components/SettingsModal.tsx'],
        },
        '_vendor-react.js': { file: 'assets/vendor-react.js' },
        'src/components/SettingsModal.tsx': { file: 'assets/SettingsModal-lazy.js', imports: ['index.html'] },
      },
      null,
      2,
    ),
  );
  return { dir, files: sizes };
}

function writeBudget(name: string, budget: Record<string, unknown>): string {
  const file = path.join(tmpRoot, `${name}.json`);
  fs.writeFileSync(file, JSON.stringify(budget, null, 2));
  return file;
}

const WIDE = { entryJsGzipKb: 100, initialJsGzipKb: 300, cssGzipKb: 100, lazyChunkJsGzipKb: 100 };

function runBudget(outDir: string, budgetPath: string, ...extra: string[]) {
  return spawnSync(process.execPath, [BUDGET_SCRIPT, outDir, '--budget', budgetPath, ...extra], { encoding: 'utf8' });
}

/** `--json` 只打一行摘要，直接 parse。 */
function summary(outDir: string, budgetPath: string) {
  const result = runBudget(outDir, budgetPath, '--json');
  return JSON.parse(result.stdout.trim().split('\n').pop() ?? '{}');
}

const fixture = makeFixture('wide');
const wideBudget = writeBudget('wide', WIDE);

test('宽松预算：0 退出，并逐条打印每个 assets 文件的原始 / gzip 体积', () => {
  const result = runBudget(fixture.dir, wideBudget);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /全部通过/);
  for (const rel of Object.keys(fixture.files)) {
    assert.ok(result.stdout.includes(path.basename(rel)), `${rel} 应当在体积表里`);
  }
  assert.match(result.stdout, /→ gz\s+\d+\.\d KiB/, '每个文件都要有 gzip 数字');
});

test('入口 chunk 超预算：非零退出，文案点名「入口 chunk」与超出的数量', () => {
  const tight = writeBudget('entry-tight', { ...WIDE, entryJsGzipKb: 0.5 });
  const result = runBudget(fixture.dir, tight);
  assert.notEqual(result.status, 0, '超预算必须让 check:web 失败');
  assert.match(result.stderr, /入口 chunk JS/);
  assert.match(result.stderr, /超出预算/);
});

test('首屏 JS 合计超预算也会失败（防止把代码全挪进 vendor chunk 骗过入口那一项）', () => {
  const wide = summary(fixture.dir, wideBudget);
  assert.ok(wide.initialJs > wide.entry * 1.5, 'fixture 里 vendor chunk 参与首屏合计');
  const tight = writeBudget('initial-tight', {
    ...WIDE,
    entryJsGzipKb: 100,
    initialJsGzipKb: Number((wide.entry * 1.2).toFixed(2)),
  });
  const result = runBudget(fixture.dir, tight);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /首屏 JS 合计/);
  // 入口那一项本身是过的：证明失败来自合计，不是入口。
  assert.doesNotMatch(result.stderr, /入口 chunk JS/);
});

/** 取某一项预算的整行输出（`  ✅ 首屏 JS 合计…`），用来钉标记本身而不是整段 stdout。 */
function budgetRow(stdout: string, label: string): string {
  return stdout.split('\n').find((line) => line.includes(label)) ?? '';
}

test('⚠️ 的口径是「距上限不足 8%」，不是「用掉 90%」（边界两侧各一例，⚠️ 不影响退出码）', () => {
  // 07-spec-web-batch2 §4.3。旧口径 `used > 90` 会把余量还有 9% 的 91% 也亮成 ⚠️，预警失去意义。
  // 这一项在夹具里是入口 + vendor-react 的合计，数值稳定，用它做边界两侧。
  const wide = summary(fixture.dir, wideBudget);
  const LABEL = '首屏 JS 合计';
  // 预算写成「实测 / (1 - 余量)」，保留 4 位小数（JSON 里的数本来就带小数），误差 ≪ 1 个百分点。
  const limitAtHeadroom = (headroom: number) => Number((wide.initialJs / (1 - headroom)).toFixed(4));

  // 余量 9%：还没到 8%，应当是 ✅（旧口径这里是 ⚠️，这条就是那条的回归）。
  const nine = writeBudget('headroom-9', { ...WIDE, initialJsGzipKb: limitAtHeadroom(0.09) });
  const nineResult = runBudget(fixture.dir, nine);
  assert.equal(nineResult.status, 0, nineResult.stderr);
  assert.match(budgetRow(nineResult.stdout, LABEL), /✅/, `余量 9% 应当 ✅：${budgetRow(nineResult.stdout, LABEL)}`);

  // 余量 7%：不足 8%，应当 ⚠️ 但**不是**失败（退出码仍 0，构建不挂）。
  const seven = writeBudget('headroom-7', { ...WIDE, initialJsGzipKb: limitAtHeadroom(0.07) });
  const sevenResult = runBudget(fixture.dir, seven);
  assert.equal(sevenResult.status, 0, '⚠️ 是提示，不是构建失败');
  assert.match(budgetRow(sevenResult.stdout, LABEL), /⚠️/, `余量 7% 应当 ⚠️：${budgetRow(sevenResult.stdout, LABEL)}`);
  assert.match(sevenResult.stdout, /全部通过/, '⚠️ 不影响「全部通过」这句');

  // 超预算仍是 ❌ + 非零退出（新的余量口径不能把超预算吞成 ⚠️）。
  const over = writeBudget('headroom-over', { ...WIDE, initialJsGzipKb: Number((wide.initialJs * 0.9).toFixed(4)) });
  const overResult = runBudget(fixture.dir, over);
  assert.notEqual(overResult.status, 0);
  assert.match(budgetRow(overResult.stdout, LABEL), /❌/, '超预算必须是 ❌');
  assert.doesNotMatch(budgetRow(overResult.stdout, LABEL), /⚠️/, '超预算不要再同时亮 ⚠️');
});

test('CSS 与最大的懒加载 chunk 各有预算项', () => {
  const cssTight = writeBudget('css-tight', { ...WIDE, cssGzipKb: 0.5 });
  const cssResult = runBudget(fixture.dir, cssTight);
  assert.notEqual(cssResult.status, 0);
  assert.match(cssResult.stderr, /CSS/);

  const lazyTight = writeBudget('lazy-tight', { ...WIDE, lazyChunkJsGzipKb: 0.5 });
  const lazyResult = runBudget(fixture.dir, lazyTight);
  assert.notEqual(lazyResult.status, 0);
  assert.match(lazyResult.stderr, /懒加载 chunk/);
});

test('gzip 口径是 zlib level 9（与 precompress.mjs 生成 .gz 的参数一致）', () => {
  const wide = summary(fixture.dir, wideBudget);
  const raw = fs.readFileSync(path.join(fixture.dir, 'assets/index-entry.js'));
  const expected = zlib.gzipSync(raw, { level: 9 }).length / 1024;
  assert.ok(Math.abs(wide.entry - expected) < 0.001, `入口 gzip 应为 ${expected} KiB，实际 ${wide.entry}`);
});

test('产物里没有 manifest（build.manifest 被关掉）时失败，并说清怎么修', () => {
  const broken = path.join(tmpRoot, 'no-manifest');
  fs.mkdirSync(path.join(broken, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(broken, 'assets/index-entry.js'), filler(1000, 3));
  const result = runBudget(broken, wideBudget);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /manifest/);
  assert.match(result.stderr, /build\.manifest/);
});

test('check:web 走 scripts/check-web.mjs（唯一临时 outDir），不再用全局单例路径', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['check:web'], 'cd web && node scripts/check-web.mjs');

  const source = fs.readFileSync(CHECK_WEB_SCRIPT, 'utf8');
  assert.match(source, /mkdtempSync/, '必须用 mkdtemp 拿唯一目录，否则并发跑会互删');
  assert.match(source, /rmSync\(outDir/, '成功时要清理临时产物');
  // 顺序固定：类型检查 → 构建 → 预压缩 → 预算。
  const order = ['tsc', 'vite', 'precompress.mjs', 'budget.mjs'].map((needle) => source.indexOf(needle));
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    '步骤顺序必须是 tsc → vite build → precompress → budget',
  );
});

test('生产构建（web/package.json 的 build）也过预算', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'package.json'), 'utf8'));
  assert.match(pkg.scripts.build, /precompress\.mjs \.\.\/public/);
  assert.match(pkg.scripts.build, /budget\.mjs \.\.\/public/);
});

test('文档不再把 /tmp/pi-bot-web-check 写成“产物就在这”的固定路径（并发会互删的那个坑）', () => {
  // 允许在“历史坑”里提这个路径（认得出老问题是好事），不允许再把它当**用法**写下来：
  // 一是 `vite build --outDir /tmp/pi-bot-web-check`，二是“产物落/写到 /tmp/pi-bot-web-check”。
  // 现状口径（W-b 之后 master 的文档重构）：讲用法的细节在 `docs/architecture/backend-structure.md`
  // 与 `docs/ops/dev-workflow.md`，`AGENTS.md` 的坑表只留一行索引，所以分两层断言。
  const docs = [
    'AGENTS.md',
    'README.md',
    path.join('docs', 'ops', 'dev-workflow.md'),
    path.join('docs', 'architecture', 'backend-structure.md'),
    path.join('docs', 'architecture', 'pitfalls.md'),
  ];
  for (const doc of docs) {
    const source = fs.readFileSync(path.join(repoRoot, doc), 'utf8');
    assert.doesNotMatch(source, /--outDir\s+`?\/tmp\/pi-bot-web-check(?![\w-])/, `${doc} 又把 outDir 写回固定路径了`);
    assert.doesNotMatch(
      source,
      /(?:产物|落|写入|输出)[^\n]{0,12}`?\/tmp\/pi-bot-web-check(?![\w-])/,
      `${doc} 还在说产物落在固定路径 /tmp/pi-bot-web-check`,
    );
  }
  // 必须真有一份文档把「唯一临时目录」写清楚（只指 AGENTS.md 的索引行不够）
  for (const doc of [
    'README.md',
    path.join('docs', 'ops', 'dev-workflow.md'),
    path.join('docs', 'architecture', 'backend-structure.md'),
  ]) {
    const source = fs.readFileSync(path.join(repoRoot, doc), 'utf8');
    assert.match(source, /check-web\.mjs|mkdtemp/, `${doc} 应当指向 check:web 的唯一临时目录（check-web.mjs / mkdtemp）`);
  }
});
