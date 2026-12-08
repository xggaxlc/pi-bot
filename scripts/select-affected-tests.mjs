#!/usr/bin/env node
// 本地快检与 pre-commit 的「选测」逻辑：从本次改动挑出最相关的测试文件。
//
// 背景：全量门禁（`npm run check` + `npm run test:empty-home`）只在 CI 与发版准备时跑一次；
// 日常开发、pre-commit 与提 PR 前通过 `npm run check:fast` 兜住「静态检查 + 与改动直接相关的测试」，
// 默认不再因命中共享文件或未命中而回退成跑 490+ 个全量测试文件（需强制全量时传 `--allow-full` 或 `PI_CHECK_FULL=1`）。
//
// 输出（stdout）：第一行是模式，后面是测试文件（相对仓库根，每行一个）
//   mode=docs      纯文档 / 无改动：只需 lint
//   mode=none      未选出直接相关测试：静态检查 + lint 即可，全量留给 CI / 发版
//   mode=subset    只跑列出的文件（默认上限 MAX_FAST_TESTS）
//   mode=full      回退全量测试（仅 PI_CHECK_FULL=1 / --allow-full 时触发）
// 人读的说明一律走 stderr（stdout 只有机器可读的几行，bash 侧好解析）。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(HERE, '..');
export const TEST_FILE_RE = /^test\/[^/\\]+\.test\.ts$/;
export const MAX_FAST_TESTS = 25;

// 纯文档 / 非代码改动：不需要 typecheck，也不需要测试。
const DOC_PATTERNS = [
  /\.md$/i,
  /\.mdx$/i,
  /\.txt$/i,
  /\.png$/i,
  /\.jpe?g$/i,
  /\.gif$/i,
  /\.webp$/i,
  /\.svg$/i,
  /\.ico$/i,
  /\.pdf$/i,
  /^docs\//,
  /^LICENSE$/,
  /^\.gitignore$/,
  /^\.gitattributes$/,
  /^\.editorconfig$/,
];

// 热点文件：影响面宽，默认本地快检按优先级挑精准守卫与相关子集，仅显式 allowFull 时回退全量。
const HOTSPOT_FILES = new Set([
  'src/config.ts',
  'src/db.ts',
  'src/db/schema.ts',
  'src/domain/types.ts',
  'src/domain/settings.ts',
  'package.json',
  'package-lock.json',
  'web/package.json',
  'web/package-lock.json',
]);

const PROMPT_GATE_TESTS = [
  'test/prompt-move.test.ts',
  'test/prompt-dedup.test.ts',
  'test/prompt-terms.test.ts',
  'test/tool-description-norm.test.ts',
  'test/prompt-resident-tools.test.ts',
  'test/prompt-snapshot.test.ts',
];

export function isDocFile(file) {
  if (file.startsWith('prompts/')) return false;
  return DOC_PATTERNS.some((pattern) => pattern.test(file));
}

export function isHotspotFile(file) {
  if (HOTSPOT_FILES.has(file)) return true;
  if (file.startsWith('test/helpers/')) return true;
  if (file.startsWith('src/contracts/')) return true;
  if (file.startsWith('.githooks/')) return true;
  if (file.startsWith('scripts/')) return true;
  // tsconfig.json / tsconfig.app.json / web/tsconfig.json …
  if (/^tsconfig[^/]*\.json$/.test(path.posix.basename(file))) return true;
  return false;
}

/** `src/domain/scheduler.ts` → ['domain/scheduler']；`.../x/index.ts` 再加一条去尾变体。
 *  同时剥掉 `test/` 前缀，让 `test/helpers/x.ts` → `helpers/x`，从而匹配 `./helpers/x.js` 反向引用。 */
export function moduleFragments(file) {
  const withoutExt = file.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, '');
  const fragments = [];
  const push = (candidate) => {
    const fragment = candidate.replace(/^(src|web\/src|test)\//, '');
    if (fragment && !fragments.includes(fragment)) fragments.push(fragment);
  };
  push(withoutExt);
  push(withoutExt.replace(/\/index$/, ''));
  return fragments;
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function testStem(testFile) {
  return testFile.slice('test/'.length).replace(/\.test\.ts$/, '');
}

function buildFragmentMatcher(fragment) {
  return new RegExp(`(?:^|[/'"\`])${escapeRegExp(fragment)}(?:\\.(?:[cm]?[jt]sx?)|['"\`/])`);
}

export function listTestFiles(rootDir = REPO_ROOT) {
  const dir = path.join(rootDir, 'test');
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `test/${entry.name}`)
    .sort();
}

function invariantTestsFor(changedFiles, testFileSet) {
  const hits = new Set();
  const addIfPresent = (rel) => {
    if (testFileSet.has(rel)) hits.add(rel);
  };

  for (const file of changedFiles) {
    if (file === 'src/db/schema.ts' || file === 'test/fixtures/bot-db-schema.json') {
      addIfPresent('test/db-schema-version.test.ts');
    }
    if (file.startsWith('prompts/') || file.startsWith('src/prompts/')) {
      for (const promptTest of PROMPT_GATE_TESTS) addIfPresent(promptTest);
    }
    if (file === 'scripts/check-arch.mjs' || file === 'scripts/check-arch-baseline.json') {
      addIfPresent('test/check-arch.test.ts');
    }
    if (
      file === 'scripts/select-affected-tests.mjs' ||
      file === 'scripts/precommit-check.sh' ||
      file === 'scripts/check-fast.mjs'
    ) {
      addIfPresent('test/select-affected-tests.test.ts');
    }
  }
  return [...hits];
}

/**
 * @param {string[]} changedFiles 改动文件（相对仓库根）
 * @param {string} [rootDir]
 * @param {{ allowFull?: boolean; maxTests?: number }} [options]
 * @returns {{
 *   mode: 'docs'|'none'|'full'|'subset',
 *   reason: string,
 *   tests: string[],
 *   truncated?: boolean,
 *   totalMatched?: number,
 * }}
 */
export function selectAffectedTests(changedFiles, rootDir = REPO_ROOT, options = {}) {
  const allowFull = options.allowFull ?? process.env.PI_CHECK_FULL === '1';
  const maxTests =
    typeof options.maxTests === 'number' && Number.isFinite(options.maxTests) && options.maxTests > 0
      ? Math.trunc(options.maxTests)
      : MAX_FAST_TESTS;

  const changed = [...new Set(changedFiles.map((file) => file.trim()).filter(Boolean))].sort();
  if (changed.length === 0) {
    return { mode: 'docs', reason: '没有改动文件', tests: [] };
  }

  if (changed.every(isDocFile)) {
    return { mode: 'docs', reason: '纯文档改动', tests: [] };
  }

  // 显式全量逃生口：只要不是纯文档改动，PI_CHECK_FULL=1 / --allow-full 一律回退全量，
  // 不局限于热点文件（否则普通源码改动设了开关仍会走 subset）。
  if (allowFull) {
    return {
      mode: 'full',
      reason: '已开启 PI_CHECK_FULL=1 / --allow-full，回退全量测试',
      tests: [],
    };
  }

  const hotspots = changed.filter(isHotspotFile);

  const testFiles = listTestFiles(rootDir);
  const testFileSet = new Set(testFiles);
  const ordered = [];
  const selected = new Set();
  const sources = new Map(); // 测试文件 → 挑选原因

  const addSelected = (testFile, source) => {
    if (!testFileSet.has(testFile) || selected.has(testFile)) return;
    selected.add(testFile);
    ordered.push(testFile);
    sources.set(testFile, source);
  };

  // 1. 直接改动的测试文件：最高优先级
  for (const file of changed) {
    if (TEST_FILE_RE.test(file)) {
      addSelected(file, '本文件被改动');
    }
  }

  // 2. 确定性不变量测试（DB schema / prompts / check-arch / 选测脚本）
  for (const invariant of invariantTestsFor(changed, testFileSet)) {
    addSelected(invariant, '命中不变量守卫');
  }

  const contents = new Map();
  const readTest = (file) => {
    if (!contents.has(file)) contents.set(file, fs.readFileSync(path.join(rootDir, file), 'utf8'));
    return contents.get(file);
  };

  const matchChangedSubset = (files) => {
    // 规则 a：反向引用（路径边界匹配，防止 `db` 误匹配 `feedback` 等无关词）
    // 除 src/ 与 web/src/ 外，test/helpers/ 下的公共文件也要按反向引用选中引用它的测试。
    for (const file of files) {
      if (!file.startsWith('src/') && !file.startsWith('web/src/') && !file.startsWith('test/helpers/')) {
        continue;
      }
      const matchers = moduleFragments(file).map((fragment) => ({
        fragment,
        regex: buildFragmentMatcher(fragment),
      }));
      for (const testFile of testFiles) {
        if (selected.has(testFile)) continue;
        const body = readTest(testFile);
        const hit = matchers.find((m) => m.regex.test(body));
        if (hit) addSelected(testFile, `引用 ${hit.fragment}`);
      }
    }

    // 规则 b：名字相近（改动文件主干以词边界出现在测试文件名里）
    for (const file of files) {
      const stem = path.posix.basename(file).replace(/\.[^.]+$/, '');
      if (stem.length < 3) continue;
      const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(stem.toLowerCase())}([^a-z0-9]|$)`);
      for (const testFile of testFiles) {
        if (selected.has(testFile)) continue;
        if (pattern.test(testStem(testFile).toLowerCase())) {
          addSelected(testFile, `名字相近 ${stem}`);
        }
      }
    }
  };

  // 3. 先按非热点改动选，再按热点改动补（受 maxTests 限制时确保非热点改动不被挤掉）
  const regularFiles = changed.filter((file) => !isHotspotFile(file));
  matchChangedSubset(regularFiles);
  matchChangedSubset(hotspots);

  if (ordered.length === 0) {
    return {
      mode: 'none',
      reason: '未匹配到直接相关测试（全量留给 CI / 发版 npm run check）',
      tests: [],
    };
  }

  const totalMatched = ordered.length;
  const truncated = totalMatched > maxTests;
  const tests = (truncated ? ordered.slice(0, maxTests) : ordered).sort();

  return {
    mode: 'subset',
    reason: truncated
      ? `改动 ${changed.length} 个文件 → 选中 ${tests.length}/${totalMatched} 个测试文件（已按上限 ${maxTests} 截断）`
      : `改动 ${changed.length} 个文件 → 选中 ${tests.length} 个测试文件`,
    tests,
    truncated,
    totalMatched,
  };
}

function resolveBranchBase(run) {
  for (const ref of ['origin/master', 'master']) {
    if (run(['rev-parse', '--verify', '--quiet', ref]).trim()) {
      return ref;
    }
  }
  return null;
}

/**
 * 读 git 算本次的改动集：工作区 + 暂存区 + 未跟踪；
 * `includeBranch: true` 时额外并入相对 base 分支的分支提交改动（用于 `check:fast`）。
 *
 * @param {string} [rootDir]
 * @param {{ includeBranch?: boolean }} [options]
 */
export function collectChangedFiles(rootDir = REPO_ROOT, options = {}) {
  const run = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'ignore'],
      });
    } catch {
      return '';
    }
  };
  const lines = (text) => text.split('\n').map((line) => line.trim()).filter(Boolean);
  const changed = new Set([
    ...lines(run(['diff', '--name-only', 'HEAD'])),
    ...lines(run(['diff', '--name-only', '--cached'])),
    ...lines(run(['ls-files', '-o', '--exclude-standard'])),
  ]);

  if (options.includeBranch) {
    const base = resolveBranchBase(run);
    if (base) {
      const mergeBase = run(['merge-base', base, 'HEAD']).trim();
      if (mergeBase) {
        for (const file of lines(run(['diff', '--name-only', `${mergeBase}...HEAD`]))) {
          changed.add(file);
        }
      }
    }
  }

  return [...changed].sort();
}

function main(argv) {
  let includeBranch = false;
  let allowFull;
  const explicitFiles = [];

  for (const arg of argv) {
    if (arg === '--branch') includeBranch = true;
    else if (arg === '--allow-full') allowFull = true;
    else explicitFiles.push(arg);
  }

  const changed = explicitFiles.length > 0 ? explicitFiles : collectChangedFiles(REPO_ROOT, { includeBranch });
  const selection = selectAffectedTests(changed, REPO_ROOT, allowFull !== undefined ? { allowFull } : {});

  if (selection.mode === 'docs') {
    process.stderr.write(`check-fast: ${selection.reason}，跳过 typecheck 与测试\n`);
  } else if (selection.mode === 'none') {
    process.stderr.write(`check-fast: ${selection.reason}\n`);
  } else if (selection.mode === 'full') {
    process.stderr.write(`check-fast: ${selection.reason}，回退全量测试\n`);
  } else {
    process.stderr.write(`check-fast: ${selection.reason}\n`);
    for (const testFile of selection.tests.slice(0, 15)) process.stderr.write(`  · ${testFile}\n`);
    if (selection.tests.length > 15) {
      process.stderr.write(`  · …等共 ${selection.tests.length} 个\n`);
    }
    if (selection.truncated) {
      process.stderr.write(
        `check-fast: 其余 ${selection.totalMatched - selection.tests.length} 个测试留给 CI / 发版 npm run check\n`,
      );
    }
  }

  const lines = [`mode=${selection.mode}`, ...selection.tests];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
