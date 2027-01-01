#!/usr/bin/env node
// 本地快检与 pre-commit 的「选测」逻辑：从本次改动挑出最相关的测试文件。
//
// 背景：全量测试门禁由 CI 跑（master push 在全新空 HOME 下跑全量）；正式发版默认由 release-prepare.sh 复用基线 CI，
// 仅显式 `--full-gate` 才在发版本机跑三条全量门禁；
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

const SKIP_TOP_LEVEL_TEST_DIRS = new Set(['helpers', 'fixtures', '__snapshots__']);

export const REPO_ROOT = path.resolve(HERE, '..');
export const TEST_FILE_RE = new RegExp(
  `^test\\/(?!(?:${[...SKIP_TOP_LEVEL_TEST_DIRS].join('|')})\\/)(?:(?!\\.{1,2}\\/)[^/\\\\]+\\/)*[^/\\\\]+\\.test\\.ts$`,
);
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

// 泛 basename：不能拿裸 index/service/state 等词去匹配测试文件名主干（否则 service.ts 误选一堆无关 *-service 测试）。
const GENERIC_STEMS = new Set([
  'index',
  'service',
  'state',
  'utils',
  'util',
  'types',
  'type',
  'constants',
  'common',
  'helper',
  'helpers',
  'core',
  'base',
  'main',
  'plugin',
  'manifest',
]);

function fileStem(file) {
  return path.posix.basename(file).replace(/\.[^.]+$/, '');
}

function isGenericStem(file) {
  return GENERIC_STEMS.has(fileStem(file).toLowerCase());
}

/** `src/domain/scheduler.ts` → ['domain/scheduler']；`.../x/index.ts` 再加一条去尾变体。
 *  同时剥掉 `test/` 前缀，让 `test/helpers/x.ts` → `helpers/x`，从而匹配 `./helpers/x.js` 反向引用。
 *  若剥完只剩裸泛词（如 `src/main.ts` → `main`）则保留前缀（`src/main`），避免匹配无关文本。 */
export function moduleFragments(file) {
  const withoutExt = file.replace(/\.(ts|tsx|mts|cts|js|jsx|mjs|cjs)$/, '');
  const fragments = [];
  const push = (candidate) => {
    const stripped = candidate.replace(/^(src|web\/src|test)\//, '');
    const fragment = !stripped.includes('/') && GENERIC_STEMS.has(stripped.toLowerCase()) ? candidate : stripped;
    if (fragment && !fragments.includes(fragment)) fragments.push(fragment);
  };
  push(withoutExt);
  push(withoutExt.replace(/\/index$/, ''));
  // 扩展代码常在测试里以 `path.join(extDir, 'sw/commands.js')` 引用，额外给出扩展内相对路径片段。
  const extRel = /^tools\/browser-extension\/(.+)$/.exec(withoutExt);
  if (extRel && extRel[1].includes('/')) push(extRel[1]);
  return fragments;
}

function loadSlowTestSet(rootDir) {
  try {
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'scripts', 'test-tiers.json'), 'utf8'));
    return new Set(Array.isArray(manifest.slow) ? manifest.slow : []);
  } catch {
    return new Set();
  }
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

/**
 * 递归列出 `test/` 下所有 `*.test.ts`（跳过顶层 `helpers/`、`fixtures/`、`__snapshots__/` 与任意层 `node_modules/`），
 * 返回按 POSIX `/` 分隔、确定性字典序排列的相对路径。
 */
export function listTestFiles(rootDir = REPO_ROOT) {
  const testRoot = path.join(rootDir, 'test');
  if (!fs.existsSync(testRoot)) return [];
  const results = [];
  const walk = (absDir, relPrefix) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (entry.name === 'node_modules') continue;
        if (relPrefix === '' && SKIP_TOP_LEVEL_TEST_DIRS.has(entry.name)) continue;
        const nextRel = relPrefix === '' ? entry.name : `${relPrefix}/${entry.name}`;
        walk(path.join(absDir, entry.name), nextRel);
        continue;
      }
      if (entry.isFile() && entry.name.endsWith('.test.ts')) {
        const rel = relPrefix === '' ? `test/${entry.name}` : `test/${relPrefix}/${entry.name}`;
        results.push(rel);
      }
    }
  };
  walk(testRoot, '');
  return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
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
    if (
      file === 'scripts/check-arch.mjs' ||
      file.startsWith('scripts/arch/') ||
      file === 'scripts/check-arch-baseline.json'
    ) {
      addIfPresent('test/check-arch.test.ts');
    }
    if (
      file === 'scripts/select-affected-tests.mjs' ||
      file === 'scripts/precommit-check.sh' ||
      file === 'scripts/check-fast.mjs'
    ) {
      addIfPresent('test/select-affected-tests.test.ts');
    }
    // 核心测试基建脚本的显式对应测试（即使某脚本被改名/包装导致路径字符串未直接出现在测试里也能选中）。
    const SCRIPT_TEST_MAP = {
      'scripts/select-affected-tests.mjs': ['test/select-affected-tests.test.ts'],
      'scripts/run-test-tier.mjs': ['test/test-tier-lib.test.ts'],
      'scripts/test-tier-lib.mjs': ['test/test-tier-lib.test.ts'],
      'scripts/update-test-timings.mjs': ['test/test-tier-lib.test.ts'],
      'scripts/test-pool.mjs': ['test/test-pool.test.ts'],
      'scripts/check-fast.mjs': ['test/check-fast-invocation.test.ts', 'test/select-affected-tests.test.ts'],
      'scripts/run-full-tests.mjs': ['test/test-tier-lib.test.ts'],
    };
    for (const rel of SCRIPT_TEST_MAP[file] || []) addIfPresent(rel);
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

  const slowTestSet = loadSlowTestSet(rootDir);
  // 本地快检预算有限：同等相关性下快测试排在慢测试前面，避免慢测试占满 MAX_FAST_TESTS 把快测试挤掉。
  const preferFastThenAlpha = (list) =>
    [...list].sort((a, b) => Number(slowTestSet.has(a)) - Number(slowTestSet.has(b)) || (a < b ? -1 : a > b ? 1 : 0));

  const REVERSE_REF_PREFIXES = ['src/', 'web/src/', 'test/helpers/', 'scripts/', 'kernel-plugins/', 'tools/'];

  const matchReverseRefs = (files) => {
    for (const file of files) {
      if (!REVERSE_REF_PREFIXES.some((prefix) => file.startsWith(prefix))) continue;
      let fragments = moduleFragments(file);
      if (isGenericStem(file)) {
        // 泛 basename 只用含上级目录的路径型 fragment，杜绝裸 service/state/index 命中正文单词。
        fragments = fragments.filter((fragment) => fragment.includes('/'));
      }
      const matchers = fragments.map((fragment) => ({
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
  };

  const matchDomainRules = (files) => {
    for (const file of files) {
      // tools/browser-extension/：扩展目录下任何改动都优先覆盖全部 browser-ext-* 测试（全是快测试）。
      if (file.startsWith('tools/browser-extension/')) {
        for (const testFile of testFiles) {
          if (testFile.startsWith('test/browser-ext-') || testFile.startsWith('test/browser-ext/')) {
            addSelected(testFile, '浏览器扩展域映射');
          }
        }
        continue;
      }

      // kernel-plugins/<id>/：引用该插件目录的测试 + 测试文件名含插件 id（词边界）的测试。
      const pluginMatch = /^kernel-plugins\/([^/]+)\//.exec(file);
      if (pluginMatch) {
        const pluginId = pluginMatch[1].toLowerCase();
        const idPattern = new RegExp(`(^|[^a-z0-9])${escapeRegExp(pluginId)}([^a-z0-9]|$)`);
        // 先收集候选并按「引用该插件目录的测试 + 快测试优先」排序，保证截断时核心测试不被挤掉。
        const candidates = [];
        for (const testFile of testFiles) {
          if (selected.has(testFile)) continue;
          const body = readTest(testFile);
          const byRef = buildFragmentMatcher(`kernel-plugins/${pluginMatch[1]}`).test(body);
          const byName = idPattern.test(testStem(testFile).toLowerCase());
          if (byRef || byName) candidates.push(testFile);
        }
        for (const testFile of preferFastThenAlpha(candidates)) {
          addSelected(testFile, `内核插件域 ${pluginMatch[1]}`);
        }

        // app-skins 额外纳入文件名含 skin(s)/theme(s) 的主题/皮肤测试（词边界匹配，不扫正文防误伤）。
        if (pluginMatch[1] === 'app-skins') {
          const skinThemeRe = /(^|[^a-z0-9])(?:skins?|themes?)([^a-z0-9]|$)/;
          for (const testFile of testFiles) {
            if (!selected.has(testFile) && skinThemeRe.test(testStem(testFile).toLowerCase())) {
              addSelected(testFile, 'app-skins 主题/皮肤域映射');
            }
          }
        }
      }
    }
  };

  const matchNameStems = (files) => {
    // 规则 b：名字相近（改动文件主干以词边界出现在测试文件名里）；泛 basename 禁用裸词主干匹配。
    for (const file of files) {
      if (isGenericStem(file)) continue;
      const stem = fileStem(file);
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

  // 3. 先按非热点改动选，再按热点改动补（受 maxTests 限制时确保非热点改动不被挤掉）。
  // 每批内部按「具体文件反向引用 → 域映射 → 非泛词文件名相近」排序，截断时优先保住直接相关测试。
  const regularFiles = changed.filter((file) => !isHotspotFile(file));
  const runBatch = (batch) => {
    matchReverseRefs(batch);
    matchDomainRules(batch);
    matchNameStems(batch);
  };
  runBatch(regularFiles);
  runBatch(hotspots);

  if (ordered.length === 0) {
    return {
      mode: 'none',
      reason: '未匹配到直接相关测试（全量留给 CI / 发版 npm run check）',
      tests: [],
    };
  }

  // 截断优先级：直接改动的测试 > 不变量守卫 > 反向引用该文件的测试 > 域/名字映射；同档内快测试优先于慢测试。
  const priorityOf = (testFile) => {
    const source = sources.get(testFile) || '';
    if (source === '本文件被改动') return 0;
    if (source === '命中不变量守卫') return 1;
    if (source.startsWith('引用 ')) return 2;
    return 3;
  };
  const ranked = [...ordered].sort(
    (a, b) =>
      priorityOf(a) - priorityOf(b) ||
      Number(slowTestSet.has(a)) - Number(slowTestSet.has(b)) ||
      (a < b ? -1 : a > b ? 1 : 0),
  );

  const totalMatched = ranked.length;
  const truncated = totalMatched > maxTests;
  const tests = (truncated ? ranked.slice(0, maxTests) : ranked).sort();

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
