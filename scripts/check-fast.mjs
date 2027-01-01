#!/usr/bin/env node
/**
 * 本地快检 runner（`npm run check:fast`）：
 * 在静态全检之后，按当前分支相对 master + 未提交改动挑选受影响测试子集并执行。
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectChangedFiles, listTestFiles, REPO_ROOT, selectAffectedTests } from './select-affected-tests.mjs';

/**
 * 解析 tsx 真正的 JS 入口（`node_modules/tsx/dist/cli.mjs`）。
 *
 * 为什么不直接执行 `node_modules/.bin/tsx`：Windows 下 `npm ci` 生成的无后缀 `tsx` 是 POSIX shell
 * 包装脚本，不是可执行文件，`spawnSync` 不走 shell 时直接启动失败；而且这种失败和测试断言失败看起来
 * 一样。读取 tsx 的 `package.json#bin` 拿到 JS 入口，交给当前 Node 执行，跨平台一致。
 */
export function resolveTsxEntry(repoRoot) {
  const packageJson = path.join(repoRoot, 'node_modules/tsx/package.json');
  try {
    const pkg = JSON.parse(fs.readFileSync(packageJson, 'utf8'));
    const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.tsx;
    if (typeof bin === 'string' && bin) {
      const entry = path.resolve(path.dirname(packageJson), bin);
      if (fs.existsSync(entry)) return entry;
    }
  } catch {
    // tsx 未安装或 package.json 不可读：回退到已知布局，让 spawn 报出真实错误。
  }
  return path.join(repoRoot, 'node_modules/tsx/dist/cli.mjs');
}

/**
 * 单批测试目标路径的最大总字符数（含分隔符余量）。
 * Windows CreateProcess 命令行上限为 32767 字符，全量 780+ 个路径塞进一次 argv 已达 ~26.6KB；
 * 按 8000 字符分批既远离 Windows 上限，也保证跑到的文件集合与 `listTestFiles` 完全一致。
 */
export const MAX_TEST_TARGETS_CHARS_PER_BATCH = 8000;

function resolveTestTargets(selection, repoRoot = REPO_ROOT) {
  if (selection.mode === 'full') {
    return fs.existsSync(path.join(repoRoot, 'test')) ? listTestFiles(repoRoot) : [];
  }
  return selection.tests;
}

/** 把测试目标按总字符数预算分批（不截断单个文件路径，也不依赖 shell / glob 展开差异）。 */
export function chunkTestTargets(targets, maxChars = MAX_TEST_TARGETS_CHARS_PER_BATCH) {
  const batches = [];
  let current = [];
  let currentChars = 0;
  for (const target of targets) {
    const cost = target.length + 4;
    if (current.length > 0 && currentChars + cost > maxChars) {
      batches.push(current);
      current = [];
      currentChars = 0;
    }
    current.push(target);
    currentChars += cost;
  }
  if (current.length > 0) batches.push(current);
  return batches;
}

/** 组装一次测试运行参数（`--test ...` + 选中的测试文件 / 全量测试文件清单或某一批次）。 */
export function buildTestArgs(selection, repoRoot = REPO_ROOT, targets) {
  const resolved = targets ?? resolveTestTargets(selection, repoRoot);
  return [
    '--test',
    '--test-concurrency=8',
    '--import',
    './test/helpers/tmp-cleanup.ts',
    ...resolved,
  ];
}

/**
 * 构造 tsx 调用：始终是「当前 Node + tsx 的 JS 入口」。
 * 即使模拟 Windows 也不执行 `.bin/tsx` 的无后缀 shell 包装。
 */
export function buildTsxInvocation(repoRoot, selection, targets) {
  return {
    executable: process.execPath,
    args: [resolveTsxEntry(repoRoot), ...buildTestArgs(selection, repoRoot, targets)],
    shell: false,
  };
}

/**
 * 执行选中的测试（必要时按 argv 长度预算分批顺序执行）。`spawn` 可注入，便于断言「启动失败」与「断言失败」如何区分：
 * - 启动失败：`res.error` 非空 → 返回 `launchError`，退出码 1；
 * - 断言失败：`res.status` 非 0 但没有 `res.error` → `launchError` 为空，只透传退出码。
 */
export function runTests(selection, repoRoot, options = {}) {
  const spawn = options.spawn ?? spawnSync;
  const baseEnv = options.env ?? process.env;
  const batches = chunkTestTargets(
    resolveTestTargets(selection, repoRoot),
    options.maxBatchChars ?? MAX_TEST_TARGETS_CHARS_PER_BATCH,
  );
  if (batches.length === 0) {
    return { status: 0, launchError: null, invocation: buildTsxInvocation(repoRoot, selection, []) };
  }

  let lastInvocation = buildTsxInvocation(repoRoot, selection, batches[0]);
  for (const batch of batches) {
    const invocation = buildTsxInvocation(repoRoot, selection, batch);
    lastInvocation = invocation;
    const res = spawn(invocation.executable, invocation.args, {
      cwd: repoRoot,
      stdio: 'inherit',
      env: {
        ...baseEnv,
        PI_BOT_DATA: baseEnv.PI_BOT_DATA || options.tempDataDir,
        PI_BOT_TEST: '1',
      },
    });
    if (res.error) {
      return {
        status: 1,
        launchError: `check:fast: 启动测试进程失败：${res.error.message}`,
        invocation,
      };
    }
    if ((res.status ?? 1) !== 0) {
      return { status: res.status ?? 1, launchError: null, invocation };
    }
  }
  return { status: 0, launchError: null, invocation: lastInvocation };
}

function main() {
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

  const tempDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-check-fast-'));
  try {
    const result = runTests(selection, REPO_ROOT, { tempDataDir });
    if (result.launchError) console.error(result.launchError);
    process.exitCode = result.status;
  } finally {
    fs.rmSync(tempDataDir, { recursive: true, force: true });
  }
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  main();
}
