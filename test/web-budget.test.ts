/**
 * `check:web` 的 outDir 唯一化、预压缩接线、预算门禁移除校验，以及构建文档路径约定。
 *
 * 原体积预算脚本（`web/scripts/budget.mjs` 与 `web/budget.json`）已按需求移除；本测试继续守住：
 * 1. `check:web` 走 `scripts/check-web.mjs`（`mkdtempSync` 唯一临时目录，成功即清理），顺序为 `tsc → vite → precompress.mjs`；
 * 2. `web/package.json` 的 `build` 脚本跑 `scripts/build-public.mjs`（构建到临时目录 → 预压缩 → 原子替换
 *    `public/`；预压缩仍然必须做，否则线上会退回到未压缩的产物）；
 * 3. `web/scripts/budget.mjs` 与 `web/budget.json` 已清理且不再被构建链路引用；
 * 4. 内部文档（AGENTS.md / docs/）不再把 `/tmp/pi-bot-web-check` 写成固定输出路径；README 面向用户，不参与这类内部实现词检查。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import { repoRoot } from './helpers/web.js';

const WEB_DIR = path.join(repoRoot, 'web');
const CHECK_WEB_SCRIPT = path.join(WEB_DIR, 'scripts', 'check-web.mjs');

test('前端体积预算门禁已移除：不再保留 budget.mjs / budget.json', () => {
  assert.equal(fs.existsSync(path.join(WEB_DIR, 'scripts', 'budget.mjs')), false, 'web/scripts/budget.mjs 应已移除');
  assert.equal(fs.existsSync(path.join(WEB_DIR, 'budget.json')), false, 'web/budget.json 应已移除');
});

test('check:web 走 scripts/check-web.mjs（唯一临时 outDir），不再用全局单例路径', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  assert.equal(pkg.scripts['check:web'], 'cd web && node scripts/check-web.mjs');

  const source = fs.readFileSync(CHECK_WEB_SCRIPT, 'utf8');
  assert.match(source, /mkdtempSync/, '必须用 mkdtemp 拿唯一目录，否则并发跑会互删');
  assert.match(source, /rmSync\(outDir/, '成功时要清理临时产物');
  assert.doesNotMatch(source, /budget\.mjs/, 'check-web.mjs 不应再调用 budget.mjs');

  // 顺序固定：类型检查 → 构建 → 预压缩。
  const order = ['tsc', 'vite', 'precompress.mjs'].map((needle) => source.indexOf(needle));
  assert.ok(order.every((idx) => idx >= 0), 'check-web.mjs 必须包含 tsc、vite、precompress.mjs');
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b),
    '步骤顺序必须是 tsc → vite build → precompress',
  );
});

test('生产构建（web/package.json 的 build）保留 precompress 且不再调用 budget.mjs', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(WEB_DIR, 'package.json'), 'utf8'));
  // 构建必须经过 build-public.mjs：它先在 public/ 旁边的临时目录里出全套产物（含预压缩件），再原子换上去。
  // 直接跑 `vite build --outDir ../public` 是 `emptyOutDir: true` 的先清空再写，中途被打断线上就白屏了。
  assert.equal(pkg.scripts.build, 'node scripts/build-public.mjs');
  const source = fs.readFileSync(path.join(WEB_DIR, 'scripts', 'build-public.mjs'), 'utf8');
  assert.match(source, /precompress\.mjs/, '预压缩件必须跟着产物一起做（线上读的是 .br/.gz）');
  assert.doesNotMatch(source, /budget\.mjs/);
});

test('文档不再把 /tmp/pi-bot-web-check 写成“产物就在这”的固定路径（并发会互删的那个坑）', () => {
  const docs = [
    'AGENTS.md',
    path.join('docs', 'ops', 'dev-workflow.md'),
    path.join('docs', 'architecture', 'backend-structure.md'),
    path.join('docs', 'architecture', 'pitfalls.md'),
  ];
  for (const doc of docs) {
    const full = path.join(repoRoot, doc);
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8');
    assert.doesNotMatch(source, /--outDir\s+`?\/tmp\/pi-bot-web-check(?![\w-])/, `${doc} 又把 outDir 写回固定路径了`);
    assert.doesNotMatch(
      source,
      /(?:产物|落|写入|输出)[^\n]{0,12}`?\/tmp\/pi-bot-web-check(?![\w-])/,
      `${doc} 还在说产物落在固定路径 /tmp/pi-bot-web-check`,
    );
  }
  for (const doc of [
    path.join('docs', 'ops', 'dev-workflow.md'),
    path.join('docs', 'architecture', 'backend-structure.md'),
  ]) {
    const full = path.join(repoRoot, doc);
    if (!fs.existsSync(full)) continue;
    const source = fs.readFileSync(full, 'utf8');
    assert.match(source, /check-web\.mjs|mkdtemp/, `${doc} 应当指向 check:web 的唯一临时目录（check-web.mjs / mkdtemp）`);
  }
});
