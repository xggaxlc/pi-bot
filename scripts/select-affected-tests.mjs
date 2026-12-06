#!/usr/bin/env node
// pre-commit 快检的「选测」逻辑：从本次改动挑出需要跑的测试文件。
//
// 背景：`.githooks/pre-commit` 原来每次 commit 都跑全量门禁（typecheck + lint + 438 个
// 测试文件，jp-arm 上 400–510 秒）。全量门禁已经挪到合并 / 发版前由 mac 门禁跑一次
// （`npm run check` + `npm run test:empty-home`），单次 commit 只需要兜住「我改的这坨没炸」。
//
// 输出（stdout）：第一行是模式，后面是测试文件（相对仓库根，每行一个）
//   mode=docs      纯文档 / 无改动：只需 lint
//   mode=full      回退全量测试
//   mode=subset    只跑列出的文件
// 人读的说明一律走 stderr（stdout 只有机器可读的几行，bash 侧好解析）。
//
// 分类规则（宁可多选，选多了只是慢一点，选漏了才是事故）：
//   1. 全是文档/非代码 → docs；
//   2. 命中热点文件（跨模块共享的根节点）→ full。这类文件一改，谁都可能受影响，
//      局部选测没有意义；
//   3. 其它 → 两条并集：
//      a. 反向引用：改动的 src/**、web/src/** 模块路径片段出现在哪些测试文件里；
//      b. 名字相近：改动文件的名字主干出现在测试文件名里（scheduler.ts → scheduler-*.test.ts）；
//   4. 一条都没选出来 → full，并且明确打印原因（不能默默放过）。
//
// 退出码永远是 0（除非 node 自身崩了）：模式判断失败也走 full，不阻断提交。

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const REPO_ROOT = path.resolve(HERE, '..');
export const TEST_FILE_RE = /^test\/[^/\\]+\.test\.ts$/;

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

// 热点文件：改动它们就等于改动了几乎所有测试的前提，局部选测没有意义，直接全量。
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

export function isDocFile(file) {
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

/** `src/domain/scheduler.ts` → ['domain/scheduler']；`.../x/index.ts` 再加一条去尾变体。 */
export function moduleFragments(file) {
  const withoutExt = file.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, '');
  const fragments = [];
  const push = (candidate) => {
    const fragment = candidate.replace(/^(src|web\/src)\//, '');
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

export function listTestFiles(rootDir = REPO_ROOT) {
  const dir = path.join(rootDir, 'test');
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `test/${entry.name}`)
    .sort();
}

/**
 * @param {string[]} changedFiles 改动文件（相对仓库根）
 * @returns {{ mode: 'docs'|'full'|'subset', reason: string, tests: string[] }}
 */
export function selectAffectedTests(changedFiles, rootDir = REPO_ROOT) {
  const changed = [...new Set(changedFiles.map((file) => file.trim()).filter(Boolean))].sort();
  if (changed.length === 0) {
    return { mode: 'docs', reason: '没有改动文件', tests: [] };
  }

  if (changed.every(isDocFile)) {
    return { mode: 'docs', reason: '纯文档改动', tests: [] };
  }

  const hotspots = changed.filter(isHotspotFile);
  if (hotspots.length > 0) {
    return { mode: 'full', reason: `命中热点文件：${hotspots.join(', ')}`, tests: [] };
  }

  const testFiles = listTestFiles(rootDir);
  const selected = new Set();
  const sources = new Map(); // 测试文件 → 挑选原因

  // 直接改测试文件：当然要跑它自己。
  for (const file of changed) {
    if (TEST_FILE_RE.test(file)) {
      selected.add(file);
      sources.set(file, '本文件被改动');
    }
  }

  // 规则 a：反向引用（模块路径片段出现在测试源码里）。
  const contents = new Map();
  const readTest = (file) => {
    if (!contents.has(file)) contents.set(file, fs.readFileSync(path.join(rootDir, file), 'utf8'));
    return contents.get(file);
  };
  for (const file of changed) {
    if (!file.startsWith('src/') && !file.startsWith('web/src/')) continue;
    const fragments = moduleFragments(file);
    for (const testFile of testFiles) {
      if (selected.has(testFile)) continue;
      const hit = fragments.find((fragment) => readTest(testFile).includes(fragment));
      if (hit) {
        selected.add(testFile);
        sources.set(testFile, `引用 ${hit}`);
      }
    }
  }

  // 规则 b：名字相近（改动文件主干以词边界出现在测试文件名里）。
  for (const file of changed) {
    const stem = path.posix.basename(file).replace(/\.[^.]+$/, '');
    if (stem.length < 3) continue;
    const pattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(stem.toLowerCase())}([^a-z0-9]|$)`);
    for (const testFile of testFiles) {
      if (selected.has(testFile)) continue;
      if (pattern.test(testStem(testFile).toLowerCase())) {
        selected.add(testFile);
        sources.set(testFile, `名字相近 ${stem}`);
      }
    }
  }

  if (selected.size === 0) {
    return { mode: 'full', reason: '未匹配到相关测试', tests: [] };
  }

  const tests = [...selected].sort();
  return {
    mode: 'subset',
    reason: `改动 ${changed.length} 个文件 → 选中 ${tests.length} 个测试文件`,
    tests,
  };
}

/** 读 git 算本次的改动集：工作区 + 暂存区 + 未跟踪（首次提交）。 */
export function collectChangedFiles(rootDir = REPO_ROOT) {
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
  return [...changed].sort();
}

function main(argv) {
  const changed = argv.length > 0 ? argv : collectChangedFiles();
  const selection = selectAffectedTests(changed);

  if (selection.mode === 'docs') {
    process.stderr.write(`precommit: ${selection.reason}，跳过 typecheck 与测试\n`);
  } else if (selection.mode === 'full') {
    process.stderr.write(`precommit: ${selection.reason}，回退全量测试\n`);
  } else {
    process.stderr.write(`precommit: ${selection.reason}\n`);
    for (const testFile of selection.tests.slice(0, 15)) process.stderr.write(`  · ${testFile}\n`);
    if (selection.tests.length > 15) {
      process.stderr.write(`  · …等共 ${selection.tests.length} 个\n`);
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
