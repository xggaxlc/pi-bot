#!/usr/bin/env node
/**
 * 本地快检 runner（`npm run check:fast`）：
 * 在静态全检之后，按当前分支相对 master + 未提交改动挑选受影响测试子集并执行。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { collectChangedFiles, REPO_ROOT, selectAffectedTests } from './select-affected-tests.mjs';

const allowFull = process.argv.slice(2).includes('--allow-full');
const changed = collectChangedFiles(REPO_ROOT, { includeBranch: true });
const selection = selectAffectedTests(changed, REPO_ROOT, allowFull ? { allowFull: true } : {});

console.error(`check:fast: ${selection.reason}`);
if (selection.mode === 'docs' || selection.mode === 'none') {
  console.error('check:fast: 无需运行全量测试（全量留给 CI / 发版 npm run check）');
  process.exit(0);
}

for (const file of selection.tests) {
  console.error(`  · ${file}`);
}
if (selection.truncated) {
  console.error(
    `check:fast: 其余 ${selection.totalMatched - selection.tests.length} 个命中测试留给 CI / 发版 npm run check`,
  );
}

const tsxBin = path.join(REPO_ROOT, 'node_modules/.bin/tsx');
const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-check-fast-'));

try {
  const args = [
    '--test',
    '--test-concurrency=8',
    '--import',
    './test/helpers/tmp-cleanup.ts',
    ...(selection.mode === 'full' ? ['test/*.test.ts'] : selection.tests),
  ];
  const res = spawnSync(tsxBin, args, {
    cwd: REPO_ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      PI_BOT_DATA: process.env.PI_BOT_DATA || tempDataDir,
      PI_BOT_TEST: '1',
    },
  });
  process.exitCode = res.status ?? 1;
} finally {
  fs.rmSync(tempDataDir, { recursive: true, force: true });
}
