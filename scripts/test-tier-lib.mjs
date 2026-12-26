/**
 * Pure helpers for test tiering (fast / slow), manifest partition guards,
 * timing-weighted shard balancing and PR related-slow-test selection.
 *
 * Kept free of side effects and child-process spawning so unit tests can cover
 * partition guards, selection and balancing directly.
 */
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { isDocFile, selectAffectedTests } from './select-affected-tests.mjs';

const INTEGRATION_PATTERNS = [
  /['"]\.\.\/src\/server\.js['"]/,
  /['"]\.\.\/src\/runtime\/platform\.js['"]/,
  /\bnew\s+Platform\s*\(/,
  /\bcreateServer\s*\(/,
  /\bopenDb\s*\(/,
  /\bfrom\s+['"]node:(?:http|https|net|child_process)['"]/,
  /\bnode:sqlite\b/,
];

export const DEFAULT_FILE_WEIGHT_MS = 2000;

export function classifyTestFile(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  for (const pattern of INTEGRATION_PATTERNS) {
    if (pattern.test(source)) return 'integration';
  }
  return 'unit';
}

/** List top-level test/*.test.ts relative posix paths, sorted. */
export function listAllTestFiles(rootDir) {
  const testDir = path.join(rootDir, 'test');
  return fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith('.test.ts') && fs.statSync(path.join(testDir, name)).isFile())
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => `test/${name}`);
}

export function readJsonFile(filePath) {
  return JSON.parse(fs.readFileSync(filePath, 'utf8'));
}

function checkSortedUnique(list, label) {
  if (!Array.isArray(list)) {
    throw new Error(`Tier manifest ${label} must be an array`);
  }
  const seen = new Set();
  for (let i = 0; i < list.length; i += 1) {
    const item = list[i];
    if (typeof item !== 'string' || !item.startsWith('test/') || !item.endsWith('.test.ts')) {
      throw new Error(`Tier manifest ${label} has invalid test path: ${String(item)}`);
    }
    if (seen.has(item)) {
      throw new Error(`Tier manifest duplicate entry in ${label}: ${item}`);
    }
    seen.add(item);
    if (i > 0 && list[i - 1] > item) {
      throw new Error(`Tier manifest ${label} is not sorted (found "${item}" after "${list[i - 1]}"); sort it`);
    }
  }
  return seen;
}

/**
 * Verify the slow-only tier manifest: slow entries must be sorted, unique and exist on disk;
 * every other test/*.test.ts on disk is implicitly classified as fast so adding a new test
 * file never requires editing scripts/test-tiers.json.
 */
export function verifyTierManifest(allFiles, manifest) {
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('Tier manifest must be an object with a "slow" array');
  }
  if ('fast' in manifest) {
    throw new Error('Tier manifest must only list "slow"; remove "fast" (all other test/*.test.ts are fast automatically)');
  }
  const slowSet = checkSortedUnique(manifest.slow, 'slow');
  const allSet = new Set(allFiles);
  const unknown = [...slowSet].filter((f) => !allSet.has(f)).sort();
  if (unknown.length > 0) {
    throw new Error(`Tier manifest lists non-existent test files: ${unknown.slice(0, 10).join(', ')}`);
  }
  const slowFiles = [...slowSet].sort();
  const fastFiles = [...allSet].filter((f) => !slowSet.has(f)).sort();
  if (
    allFiles.length !== allSet.size ||
    fastFiles.length + slowFiles.length !== allSet.size ||
    new Set([...fastFiles, ...slowFiles]).size !== allSet.size
  ) {
    throw new Error(`Tier manifest partition mismatch: fast=${fastFiles.length}, slow=${slowFiles.length}, total=${allFiles.length}`);
  }
  return { fastFiles, slowFiles };
}

export function verifyUnitIntegrationPartition(allFiles, rootDir) {
  const unitFiles = allFiles.filter((rel) => classifyTestFile(path.join(rootDir, rel)) === 'unit');
  const integrationFiles = allFiles.filter((rel) => classifyTestFile(path.join(rootDir, rel)) === 'integration');
  const unitSet = new Set(unitFiles);
  const integrationSet = new Set(integrationFiles);
  if (unitFiles.length === 0 || integrationFiles.length === 0) {
    throw new Error(`Unit/integration partition has an empty bucket: unit=${unitFiles.length}, integration=${integrationFiles.length}`);
  }
  for (const file of unitSet) {
    if (integrationSet.has(file)) throw new Error(`Unit/integration partition overlap: ${file}`);
  }
  if (new Set([...unitSet, ...integrationSet]).size !== allFiles.length) {
    throw new Error(`Unit/integration partition mismatch: union=${new Set([...unitSet, ...integrationSet]).size}, total=${allFiles.length}`);
  }
  return { unitCount: unitFiles.length, integrationCount: integrationFiles.length };
}

/** Load timing weights; unknown files fall back to defaultMs. */
export function loadTestTimings(filePath) {
  if (!fs.existsSync(filePath)) {
    return { defaultMs: DEFAULT_FILE_WEIGHT_MS, files: {} };
  }
  const raw = readJsonFile(filePath);
  const defaultMs =
    Number.isFinite(raw?.defaultMs) && raw.defaultMs > 0 ? raw.defaultMs : DEFAULT_FILE_WEIGHT_MS;
  const files = {};
  for (const [key, value] of Object.entries(raw?.files ?? {})) {
    if (Number.isFinite(value) && value > 0) files[key] = Math.round(value);
  }
  return { defaultMs, files };
}

export function weightOf(file, timings) {
  const w = timings?.files?.[file];
  return Number.isFinite(w) && w > 0 ? w : (timings?.defaultMs ?? DEFAULT_FILE_WEIGHT_MS);
}

/**
 * Deterministic LPT (longest processing time first) bin-packing into `shardTotal` buckets.
 * Every shard computes the exact same partition independently. Within each bucket
 * files are ordered heaviest-first so big files start running immediately.
 */
export function balanceShards(files, shardTotal, timings = { defaultMs: DEFAULT_FILE_WEIGHT_MS, files: {} }) {
  if (!Number.isInteger(shardTotal) || shardTotal < 1) {
    throw new Error(`Invalid shardTotal: ${shardTotal}`);
  }
  const ordered = [...new Set(files)].sort((a, b) => {
    const diff = weightOf(b, timings) - weightOf(a, timings);
    return diff !== 0 ? diff : (a < b ? -1 : a > b ? 1 : 0);
  });
  const buckets = Array.from({ length: shardTotal }, () => []);
  const loads = new Array(shardTotal).fill(0);
  for (const file of ordered) {
    let best = 0;
    for (let i = 1; i < shardTotal; i += 1) {
      if (loads[i] < loads[best]) best = i;
    }
    buckets[best].push(file);
    loads[best] += weightOf(file, timings);
  }
  return buckets;
}

export function verifyShardBuckets(files, buckets, label = 'shard') {
  const allSet = new Set(files);
  const seen = new Set();
  for (let i = 0; i < buckets.length; i += 1) {
    const bucket = buckets[i];
    if (bucket.length === 0) {
      throw new Error(`${label} ${i + 1}/${buckets.length} is empty`);
    }
    for (const file of bucket) {
      if (!allSet.has(file)) throw new Error(`${label} contains unknown file: ${file}`);
      if (seen.has(file)) throw new Error(`${label} overlap: ${file}`);
      seen.add(file);
    }
  }
  if (seen.size !== files.length) {
    throw new Error(`${label} mismatch: union=${seen.size}, total=${files.length}`);
  }
}

/** Parse `--shard=i/N` into { index, total } (index 0-based). */
export function parseShardSpec(spec) {
  const match = /^(\d+)\/(\d+)$/.exec(spec);
  if (!match) throw new Error(`Invalid --shard=${spec} (expected i/N, e.g. 1/3)`);
  const total = Number(match[2]);
  const num = Number(match[1]);
  if (total < 1 || num < 1 || num > total) {
    throw new Error(`Invalid --shard=${spec} (1 <= i <= N required)`);
  }
  return { index: num - 1, total };
}

// ------------------------------------------------------------------ PR related slow tests

const ALWAYS_FULL_SLOW_EXACT = new Set([
  'package.json',
  'package-lock.json',
  'web/package.json',
  'web/package-lock.json',
  'src/config.ts',
  'src/server.ts',
  'src/db.ts',
]);

const ALWAYS_FULL_SLOW_PREFIXES = [
  '.github/',
  '.githooks/',
  'scripts/',
  'test/helpers/',
  'test/fixtures/',
  'src/contracts/',
  'src/kernel/',
  'src/util/',
  'src/db/',
];

function isAlwaysFullSlowFile(file) {
  if (ALWAYS_FULL_SLOW_EXACT.has(file)) return true;
  if (ALWAYS_FULL_SLOW_PREFIXES.some((p) => file.startsWith(p))) return true;
  if (/(^|\/)tsconfig[^/]*\.json$/.test(file)) return true;
  // Non-test files under test/ or other non-source root config files are unsafe to guess.
  if (file.startsWith('test/') && !file.endsWith('.test.ts')) return true;
  return false;
}

/** Classify a changed path into source domains used for slow-test relevance. */
function changedFileDomains(file) {
  const domains = new Set();
  if (/^kernel-plugins\/feishu(?:\/|$)/i.test(file) || /feishu|lark/i.test(file)) domains.add('feishu');
  if (/acp|codebuddy|codex/i.test(file)) domains.add('acp');
  if (/queue|delivery|receipt|composer|steering/i.test(file)) domains.add('queue');
  if (/upgrade|restart|recovery|transfer|backup|trash|crash/i.test(file)) domains.add('recovery');
  if (/^src\/db(?:\/|\.ts$)/i.test(file)) domains.add('db');
  return domains;
}

/** Tags for a slow test file; runtime tag covers non-feishu/non-acp slow tests broadly. */
export function slowTestDomains(relFile) {
  const base = relFile.split('/').pop() || relFile;
  const tags = new Set();
  if (/feishu|lark/i.test(base)) tags.add('feishu');
  if (/acp|codebuddy|codex/i.test(base)) tags.add('acp');
  if (/queue|composer|receipt|delivery|steering|turn|interjection|immediate-work|subagent|work-wire|card-turn|dialog-batch/i.test(base)) tags.add('queue');
  if (/upgrade|restart|recovery|transfer|backup|interrupt|trash|cli-update/i.test(base)) tags.add('recovery');
  if (/db-|sqlite|migration|schema|backup|transfer/i.test(base)) tags.add('db');
  if (!tags.has('feishu') && !tags.has('acp')) tags.add('runtime');
  return tags;
}

/**
 * Select slow tests to run alongside all fast tests on a PR.
 *
 * Conservative by design:
 * - CI config, dependencies, scripts, test helpers/fixtures, public contracts/kernel/util,
 *   DB core (`src/db/`), or any git diff failure -> run ALL slow tests.
 * - Domain directories (feishu, acp, queue, recovery, db, runtime) run their domain slow tests,
 *   unioned with reverse-reference matches from `selectAffectedTests` (same selector as check:fast).
 * - Unknown source files that yield neither a domain nor any related test -> run ALL slow tests.
 *
 * @param {{ changedFiles: string[] | null, allFiles: string[], fastFiles: string[], slowFiles: string[], rootDir: string }} input
 */
export function selectRelatedSlowTests({ changedFiles, allFiles, fastFiles, slowFiles, rootDir }) {
  const slowSet = new Set(slowFiles);
  const selected = new Set();
  const reasons = [];

  if (changedFiles === null) {
    return { mode: 'all', slowTests: [...slowFiles].sort(), reason: '无法获取 PR 改动文件列表，保守运行全部慢测试' };
  }

  const changed = [...new Set(changedFiles.map((f) => f.trim()).filter(Boolean))].sort();
  if (changed.length === 0) {
    return { mode: 'all', slowTests: [...slowFiles].sort(), reason: '未获取到改动文件（空 diff 可能是浅克隆导致），保守运行全部慢测试' };
  }

  const addIfSlow = (rel) => {
    if (slowSet.has(rel)) {
      selected.add(rel);
      return true;
    }
    return false;
  };

  let needAll = false;
  for (const file of changed) {
    // `skills/` is the repo's built-in skills root (REPO_BUILTIN_SKILLS_DIR), read by prompt-snapshot;
    // `prompts/` is likewise validated by prompt-snapshot. Check both before isDocFile so skills/**/*.md
    // is never skipped as pure docs.
    if (file.startsWith('skills/') || file.startsWith('prompts/')) {
      const hitSnapshot = addIfSlow('test/prompt-snapshot.test.ts');
      const hitInvariants = addIfSlow('test/repo-invariants.test.ts');
      const related = selectAffectedTests([file], rootDir, { allowFull: false, maxTests: 100000 });
      const relatedSlow = (related.tests || []).filter((t) => slowSet.has(t));
      for (const t of relatedSlow) selected.add(t);
      if (!hitSnapshot && !hitInvariants && relatedSlow.length === 0) {
        needAll = true;
        reasons.push(`无法判断 ${file} 对应的慢测试范围，保守运行全部慢测试`);
      }
      continue;
    }

    if (isDocFile(file)) continue;

    if (isAlwaysFullSlowFile(file)) {
      needAll = true;
      reasons.push(`公共底层/测试工具/CI/依赖改动 (${file})`);
      continue;
    }

    if (slowSet.has(file)) selected.add(file);

    if (file.startsWith('test/') && file.endsWith('.test.ts')) {
      // Directly changed test file: if it is fast, it already runs in the fast suite; if slow, it was added above.
      continue;
    }

    // Verified against all 65 slow tests (2026-12-26): zero slow tests reference `tools/browser-extension`,
    // `browser-ext-package`, or `routes/browser-ext`. All 20+ browser extension tests run in the fast suite.
    if (file.startsWith('tools/browser-extension/')) {
      const related = selectAffectedTests([file], rootDir, { allowFull: false, maxTests: 100000 });
      for (const t of related.tests || []) addIfSlow(t);
      continue;
    }

    // Pure CSS files under web/src/** only need style-related slow tests, not the full slow suite.
    if (file.startsWith('web/src/') && file.endsWith('.css')) {
      const hitCss = addIfSlow('test/web-tailwind-color-mix.test.ts');
      const related = selectAffectedTests([file], rootDir, { allowFull: false, maxTests: 100000 });
      const relatedSlow = (related.tests || []).filter((t) => slowSet.has(t));
      for (const t of relatedSlow) selected.add(t);
      if (!hitCss && relatedSlow.length === 0) {
        needAll = true;
        reasons.push(`无法判断 ${file} 对应的慢测试范围，保守运行全部慢测试`);
      }
      continue;
    }

    let matchedDomain = false;
    if (file.startsWith('kernel-plugins/') || file.startsWith('examples/kernel-plugins/')) {
      for (const slow of slowFiles) {
        const base = slow.split('/').pop() || slow;
        if (base.startsWith('kernel-')) {
          selected.add(slow);
          matchedDomain = true;
        }
      }
    }

    const domains = changedFileDomains(file);
    // Non-feishu/acp files under src/runtime/ conservatively map to broad runtime slow tests.
    if (file.startsWith('src/runtime/')) domains.add('runtime');

    if (domains.size > 0) {
      for (const slow of slowFiles) {
        const tags = slowTestDomains(slow);
        for (const d of domains) {
          if (tags.has(d)) {
            selected.add(slow);
            matchedDomain = true;
            break;
          }
        }
      }
    }

    // Reuse check:fast's selector for reverse-reference and filename-stem matches.
    const related = selectAffectedTests([file], rootDir, { allowFull: false, maxTests: 100000 });
    const relatedSlow = (related.tests || []).filter((t) => slowSet.has(t));
    for (const t of relatedSlow) selected.add(t);

    if (!needAll && !matchedDomain && relatedSlow.length === 0) {
      if (file.startsWith('web/src/') && related.mode === 'subset' && related.tests.length > 0) {
        // Web UI change with matched fast tests only: judged, no extra slow files needed.
        continue;
      }
      needAll = true;
      reasons.push(`无法判断 ${file} 对应的慢测试范围，保守运行全部慢测试`);
    }
  }

  if (needAll) {
    return { mode: 'all', slowTests: [...slowFiles].sort(), reason: `运行全部慢测试：${reasons.slice(0, 3).join('；')}` };
  }
  const slowTests = slowFiles.filter((f) => selected.has(f)).sort();
  return {
    mode: 'subset',
    slowTests,
    reason: `运行全部快测试 (${fastFiles.length}) + 相关慢测试 (${slowTests.length}/${slowFiles.length})`,
  };
}

/** Collect changed files relative to base ref (merge-base three-dot, fallback two-dot). Null on git error. */
export function collectBaseChangedFiles(rootDir, baseRef) {
  const run = (args) => {
    try {
      return execFileSync('git', args, {
        cwd: rootDir,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 30_000,
      })
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
    } catch {
      return null;
    }
  };
  const threeDot = run(['diff', '--name-only', `${baseRef}...HEAD`]);
  if (threeDot !== null) return threeDot;
  return run(['diff', '--name-only', baseRef, 'HEAD']);
}
