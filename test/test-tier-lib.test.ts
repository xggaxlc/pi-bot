import assert from 'node:assert/strict';
import test from 'node:test';
import {
  balanceShards,
  parseShardSpec,
  selectRelatedSlowTests,
  verifyShardBuckets,
  verifyTierManifest,
} from '../scripts/test-tier-lib.mjs';
import {
  mergeTimings,
  parseLogTimings,
  serializeManifestJson,
  serializeTimingsJson,
  syncTierManifest,
} from '../scripts/update-test-timings.mjs';

const ALL = [
  'test/alpha.test.ts',
  'test/beta.test.ts',
  'test/gamma.test.ts',
  'test/delta.test.ts',
];

function manifestOf(fast: string[], slow: string[]) {
  return { fast: [...fast].sort(), slow: [...slow].sort() };
}

test('tier manifest guard: accepts exact fast+slow partition', () => {
  const m = manifestOf(ALL.slice(0, 2), ALL.slice(2));
  const r = verifyTierManifest(ALL, m);
  assert.deepEqual(r.fastFiles, m.fast);
  assert.deepEqual(r.slowFiles, m.slow);
});

test('tier manifest guard: rejects omitted files (漏掉)', () => {
  const m = manifestOf(['test/alpha.test.ts'], ['test/beta.test.ts']);
  assert.throws(() => verifyTierManifest(ALL, m), /missing test files/);
});

test('tier manifest guard: rejects duplicates within one list (重复)', () => {
  const m = {
    fast: ['test/alpha.test.ts', 'test/alpha.test.ts', 'test/beta.test.ts', 'test/gamma.test.ts'],
    slow: ['test/delta.test.ts'],
  };
  assert.throws(() => verifyTierManifest(ALL, m), /duplicate entry/);
});

test('tier manifest guard: rejects same file listed in both fast and slow', () => {
  const m = {
    fast: ['test/alpha.test.ts', 'test/beta.test.ts'],
    slow: ['test/alpha.test.ts', 'test/delta.test.ts', 'test/gamma.test.ts'],
  };
  assert.throws(() => verifyTierManifest(ALL, m), /overlap/);
});

test('tier manifest guard: rejects stale or non-test entries', () => {
  const m = manifestOf(['test/alpha.test.ts', 'test/beta.test.ts', 'test/gone.test.ts'], ['test/gamma.test.ts', 'test/delta.test.ts']);
  assert.throws(() => verifyTierManifest(ALL, m), /non-existent/);
  const bad = manifestOf(['test/alpha.test.ts', 'test/beta.test.ts', 'src/db.ts'], ['test/gamma.test.ts', 'test/delta.test.ts']);
  assert.throws(() => verifyTierManifest(ALL, bad), /invalid test path/);
});

test('weighted shards balance by duration rather than file count, and are deterministic & disjoint', () => {
  const files = [
    'test/big-1.test.ts',
    'test/big-2.test.ts',
    'test/big-3.test.ts',
    ...Array.from({ length: 30 }, (_, i) => `test/small-${String(i).padStart(2, '0')}.test.ts`),
  ];
  const timings = {
    defaultMs: 1000,
    files: {
      'test/big-1.test.ts': 60000,
      'test/big-2.test.ts': 55000,
      'test/big-3.test.ts': 50000,
    },
  };
  const a = balanceShards(files, 3, timings);
  const b = balanceShards([...files].reverse(), 3, timings);
  verifyShardBuckets(files, a);
  assert.deepEqual(a.map((x) => [...x].sort()), b.map((x) => [...x].sort()), 'partition independent of input order');

  // Naive round-robin on this list would put all three heavy files in shard 1; LPT spreads them 1 per shard.
  const heavyCount = a.map((bucket) => bucket.filter((f) => f.startsWith('test/big-')).length);
  assert.deepEqual(heavyCount, [1, 1, 1]);
  const sums = a.map((b) => b.reduce((s, f) => s + (timings.files[f] ?? timings.defaultMs), 0));
  assert.ok(Math.max(...sums) - Math.min(...sums) <= 1000, `shard sums should be close: ${sums.join(',')}`);
  assert.throws(() => verifyShardBuckets(files, [['test/big-1.test.ts'], [], files.filter((f) => f !== 'test/big-1.test.ts')]), /empty/);
});

test('shard arg validation', () => {
  assert.deepEqual(parseShardSpec('2/3'), { index: 1, total: 3 });
  assert.throws(() => parseShardSpec('0/3'), /Invalid --shard/);
  assert.throws(() => parseShardSpec('4/3'), /Invalid --shard/);
  assert.throws(() => parseShardSpec('abc'), /Invalid --shard/);
});

// ------------------------------------------------------------------ PR slow-test selection

const SEL_ALL = [
  'test/feishu-restart.test.ts',
  'test/feishu-flow.test.ts',
  'test/acp-manager.test.ts',
  'test/acp-timeout.test.ts',
  'test/queue-composer-edit.test.ts',
  'test/receipt-state-exhaustive.test.ts',
  'test/upgrade-guard.test.ts',
  'test/watch-check.test.ts',
  'test/web-transfer-ui.test.ts',
  'test/fast-one.test.ts',
];
const SEL_SLOW = SEL_ALL.filter((f) => f !== 'test/fast-one.test.ts');
const SEL_FAST = ['test/fast-one.test.ts'];

function selectFor(changed: string[] | null) {
  return selectRelatedSlowTests({
    changedFiles: changed,
    allFiles: SEL_ALL,
    fastFiles: SEL_FAST,
    slowFiles: SEL_SLOW,
    rootDir: process.cwd(),
  });
}

test('PR slow selection: CI config, package deps, scripts, test helpers and kernel/contracts trigger all slow', () => {
  for (const file of [
    '.github/workflows/ci.yml',
    'package.json',
    'package-lock.json',
    'scripts/run-test-tier.mjs',
    'test/helpers/web.ts',
    'src/contracts/foo.ts',
    'src/kernel/loader.ts',
  ]) {
    const r = selectFor([file]);
    assert.equal(r.mode, 'all', `${file} should trigger all slow`);
    assert.deepEqual(r.slowTests, [...SEL_SLOW].sort());
  }
});

test('PR slow selection: domain directories select matching slow tests plus reverse-reference matches', () => {
  const feishu = selectFor(['src/runtime/feishu/lark-send.ts']);
  assert.equal(feishu.mode, 'subset');
  assert.ok(feishu.slowTests.includes('test/feishu-restart.test.ts'));
  assert.ok(!feishu.slowTests.includes('test/acp-manager.test.ts'), 'feishu-only change should not pull unrelated acp-only slow tests');

  const acp = selectFor(['src/runtime/acp-manager.ts']);
  assert.equal(acp.mode, 'subset');
  assert.ok(acp.slowTests.includes('test/acp-manager.test.ts'));
  assert.ok(!acp.slowTests.includes('test/feishu-flow.test.ts'));

  const gitFail = selectFor(null);
  assert.equal(gitFail.mode, 'all');
  const emptyDiff = selectFor([]);
  assert.equal(emptyDiff.mode, 'all');
});

test('PR slow selection: directly changed slow test file runs; docs-only change adds no slow tests', () => {
  const changedSlow = selectFor(['test/upgrade-guard.test.ts']);
  assert.ok(changedSlow.slowTests.includes('test/upgrade-guard.test.ts'));

  const docs = selectFor(['AGENTS.md', 'docs/guide.md', 'skills/swarm/SKILL.md']);
  assert.equal(docs.mode, 'subset');
  assert.deepEqual(docs.slowTests, []);
});

// ------------------------------------------------------------------ timings update helpers

test('update-test-timings: parses runner log lines, merges JSON and syncs manifest without dropping existing tiers', () => {
  const log = [
    '=== test/a.test.ts PASS (12.34s) ===',
    'noise line',
    '2026-12-25T00:00:00Z === test/b.test.ts PASS (0.50s) ===',
    '=== test/c.test.ts FAIL (exit=1, signal=null) in 3.0s ===',
  ].join('\n');
  const parsed = parseLogTimings(log);
  assert.deepEqual(parsed, { 'test/a.test.ts': 12340, 'test/b.test.ts': 500 });

  const merged = mergeTimings({ defaultMs: 2000, files: { 'test/keep.test.ts': 3000 } }, parsed);
  assert.equal(merged.defaultMs, 2000);
  assert.equal(merged.files['test/keep.test.ts'], 3000);
  assert.equal(merged.files['test/a.test.ts'], 12340);

  const all = ['test/a.test.ts', 'test/b.test.ts', 'test/keep.test.ts'];
  const synced = syncTierManifest(
    all,
    { fast: ['test/keep.test.ts'], slow: ['test/b.test.ts'] },
    merged.files,
    { slowThresholdMs: 8000 },
  );
  assert.deepEqual(synced.fast, ['test/keep.test.ts']);
  assert.deepEqual(synced.slow, ['test/a.test.ts', 'test/b.test.ts']);

  const manifestJson = serializeManifestJson(synced);
  assert.deepEqual(JSON.parse(manifestJson), synced);
  const timingsJson = serializeTimingsJson(merged);
  assert.deepEqual(JSON.parse(timingsJson), merged);
  assert.ok(manifestJson.split('\n').length < 800);
});

import { execFileSync } from 'node:child_process';
import { parseArgs, verifyPartitions } from '../scripts/run-test-tier.mjs';

test('repo manifests: real --check-partition passes and fast+slow equals full test file list', () => {
  const r = verifyPartitions(process.cwd(), 3);
  assert.equal(r.allFiles.length, r.fastFiles.length + r.slowFiles.length);
  assert.ok(r.slowFiles.length > 0 && r.fastFiles.length > 0);
  assert.ok(r.allFiles.includes('test/receipt-state-exhaustive.test.ts'));
  for (let i = 1; i <= 7; i += 1) assert.ok(r.slowFiles.includes(`test/receipt-state-exhaustive-seq-${i}.test.ts`));
});

test('repo CLI: --pr-files on CI workflow selects all slow tests; feishu domain PR selects only related slow on 3 shards', () => {
  const fullCi = execFileSync('node', ['scripts/run-test-tier.mjs', '--pr-files=.github/workflows/ci.yml', '--list'], { encoding: 'utf8' })
    .trim().split('\n').filter(Boolean);
  const expectedAll = balanceShards(verifyPartitions(process.cwd(), 3).allFiles, 1, loadTimingsForTest())[0].sort();
  assert.equal(fullCi.length, expectedAll.length);

  const shards = ['1/3', '2/3', '3/3'].map((sh) =>
    execFileSync('node', ['scripts/run-test-tier.mjs', `--pr-files=src/runtime/feishu/lark-send.ts`, `--shard=${sh}`, '--list'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean),
  );
  const union = new Set(shards.flat());
  assert.equal(shards.reduce((n, s) => n + s.length, 0), union.size, 'shards must be disjoint');
  assert.ok(union.has('test/feishu-restart.test.ts'), 'feishu slow test included for feishu change');
  assert.ok(union.has('test/test-tier-lib.test.ts'), 'fast tests always included on PR');
});

function loadTimingsForTest() {
  return { defaultMs: 2000, files: {} };
}

test('parseArgs: --files and timeout options parse and reject conflicting selection flags', () => {
  const o = parseArgs(['--files=test/a.test.ts,test/b.test.ts', '--file-timeout-ms=5000', '--total-timeout-ms=20000']);
  assert.deepEqual(o.files, ['test/a.test.ts', 'test/b.test.ts']);
  assert.equal(o.fileTimeoutMs, 5000);
  assert.equal(o.totalTimeoutMs, 20000);
  assert.throws(() => parseArgs(['--files=test/a.test.ts', '--pr-files=src/db.ts']), /cannot be combined/);
});
