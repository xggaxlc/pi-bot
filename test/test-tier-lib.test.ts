import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
import { parseArgs, verifyPartitions } from '../scripts/run-test-tier.mjs';

const ALL = [
  'test/alpha.test.ts',
  'test/beta.test.ts',
  'test/gamma.test.ts',
  'test/delta.test.ts',
];

function manifestOf(slow: string[]) {
  return { slow: [...slow].sort() };
}

test('tier manifest guard: accepts slow-only manifest and treats all other files as fast', () => {
  const m = manifestOf(['test/delta.test.ts', 'test/gamma.test.ts']);
  const r = verifyTierManifest(ALL, m);
  assert.deepEqual(r.slowFiles, ['test/delta.test.ts', 'test/gamma.test.ts']);
  assert.deepEqual(r.fastFiles, ['test/alpha.test.ts', 'test/beta.test.ts']);
  // Adding a brand-new test file does not require editing the manifest — it becomes fast automatically.
  const withNew = verifyTierManifest([...ALL, 'test/epsilon.test.ts'], m);
  assert.ok(withNew.fastFiles.includes('test/epsilon.test.ts'));
  assert.equal(withNew.fastFiles.length + withNew.slowFiles.length, ALL.length + 1);
});

test('tier manifest guard: rejects legacy fast key, duplicates, unsorted slow and stale/invalid entries', () => {
  assert.throws(
    () => verifyTierManifest(ALL, { fast: ['test/alpha.test.ts'], slow: ['test/beta.test.ts'] }),
    /only list "slow"/,
  );
  assert.throws(
    () => verifyTierManifest(ALL, { slow: ['test/beta.test.ts', 'test/beta.test.ts'] }),
    /duplicate/,
  );
  assert.throws(
    () => verifyTierManifest(ALL, { slow: ['test/gamma.test.ts', 'test/beta.test.ts'] }),
    /not sorted/,
  );
  assert.throws(
    () => verifyTierManifest(ALL, manifestOf(['test/gamma.test.ts', 'test/gone.test.ts'])),
    /non-existent/,
  );
  assert.throws(
    () => verifyTierManifest(ALL, manifestOf(['src/db.ts'])),
    /invalid test path/,
  );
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
  const sums = a.map((bucket) => bucket.reduce((s, f) => s + (timings.files[f] ?? timings.defaultMs), 0));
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
  'test/feishu-restart-native-lifecycle.test.ts',
  'test/feishu-flow-native-basic.test.ts',
  'test/acp-manager.test.ts',
  'test/acp-timeout.test.ts',
  'test/kernel-channel-service.test.ts',
  'test/kernel-creator.test.ts',
  'test/prompt-snapshot.test.ts',
  'test/queue-composer-edit.test.ts',
  'test/receipt-state-exhaustive.test.ts',
  'test/repo-invariants.test.ts',
  'test/upgrade-guard.test.ts',
  'test/watch-check.test.ts',
  'test/web-tailwind-color-mix.test.ts',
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

test('PR slow selection: unknown non-doc paths fall back to all slow tests', () => {
  for (const file of ['bin/pi-bot.js', 'Dockerfile', 'vite.config.ts']) {
    const r = selectFor([file]);
    assert.equal(r.mode, 'all', `${file} should fall back to all slow tests`);
    assert.deepEqual(r.slowTests, [...SEL_SLOW].sort());
  }
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-tier-sel-'));
  try {
    fs.mkdirSync(path.join(fixture, 'test'), { recursive: true });
    fs.writeFileSync(path.join(fixture, 'test', 'alpha.test.ts'), 'export {};\n');
    const r = selectRelatedSlowTests({
      changedFiles: ['web/src/unreferenced-widget.tsx'],
      allFiles: SEL_ALL,
      fastFiles: SEL_FAST,
      slowFiles: SEL_SLOW,
      rootDir: fixture,
    });
    assert.equal(r.mode, 'all', 'unmatched web/src file should fall back to all slow tests');
    assert.deepEqual(r.slowTests, [...SEL_SLOW].sort());
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('PR slow selection: explicit exceptions cover web css, web fast-matched, browser-extension, kernel-plugins, skills and prompts', () => {
  const css = selectFor(['web/src/styles/swarm-flow.css']);
  assert.equal(css.mode, 'subset');
  assert.deepEqual(css.slowTests, ['test/web-tailwind-color-mix.test.ts']);

  const webMatched = selectFor(['web/src/lib/dispatchCollapse.ts']);
  assert.equal(webMatched.mode, 'subset');
  assert.ok(!webMatched.slowTests.includes('test/feishu-restart-native-lifecycle.test.ts'));

  const browserExt = selectFor(['tools/browser-extension/sw/nav.js']);
  assert.equal(browserExt.mode, 'subset');
  assert.deepEqual(browserExt.slowTests, []);

  for (const kp of ['kernel-plugins/desktop/index.ts', 'examples/kernel-plugins/x/index.ts']) {
    const r = selectFor([kp]);
    assert.equal(r.mode, 'subset', `${kp} should select kernel-* slow tests`);
    assert.deepEqual(r.slowTests, ['test/kernel-channel-service.test.ts', 'test/kernel-creator.test.ts']);
  }

  for (const sp of ['skills/swarm/SKILL.md', 'prompts/tools/bash.md']) {
    const r = selectFor([sp]);
    assert.equal(r.mode, 'subset', `${sp} must not be treated as pure docs`);
    assert.deepEqual(r.slowTests, ['test/prompt-snapshot.test.ts', 'test/repo-invariants.test.ts']);
  }
});

test('PR slow selection: domain directories select matching slow tests plus reverse-reference matches', () => {
  const feishu = selectFor(['src/runtime/feishu/lark-send.ts']);
  assert.equal(feishu.mode, 'subset');
  assert.ok(feishu.slowTests.includes('test/feishu-restart-native-lifecycle.test.ts'));
  assert.ok(!feishu.slowTests.includes('test/acp-manager.test.ts'), 'feishu-only change should not pull unrelated acp-only slow tests');

  const acp = selectFor(['src/runtime/acp-manager.ts']);
  assert.equal(acp.mode, 'subset');
  assert.ok(acp.slowTests.includes('test/acp-manager.test.ts'));
  assert.ok(!acp.slowTests.includes('test/feishu-flow-native-basic.test.ts'));

  const gitFail = selectFor(null);
  assert.equal(gitFail.mode, 'all');
  const emptyDiff = selectFor([]);
  assert.equal(emptyDiff.mode, 'all');
});

test('PR slow selection: directly changed slow test file runs; pure docs-only change adds no slow tests', () => {
  const changedSlow = selectFor(['test/upgrade-guard.test.ts']);
  assert.ok(changedSlow.slowTests.includes('test/upgrade-guard.test.ts'));

  const docs = selectFor(['AGENTS.md', 'docs/guide.md']);
  assert.equal(docs.mode, 'subset');
  assert.deepEqual(docs.slowTests, []);
});

// ------------------------------------------------------------------ timings update helpers

test('update-test-timings: parses runner log lines, merges JSON and syncs slow-only manifest without dropping existing slow', () => {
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

  const all = ['test/a.test.ts', 'test/b.test.ts', 'test/keep.test.ts', 'test/new-fast.test.ts'];
  const synced = syncTierManifest(
    all,
    { slow: ['test/b.test.ts'] },
    merged.files,
    { slowThresholdMs: 8000 },
  );
  assert.deepEqual(synced, { slow: ['test/a.test.ts', 'test/b.test.ts'] });

  const manifestJson = serializeManifestJson(synced);
  assert.deepEqual(JSON.parse(manifestJson), synced);
  assert.ok(!('fast' in JSON.parse(manifestJson)));
  const timingsJson = serializeTimingsJson(merged);
  assert.deepEqual(JSON.parse(timingsJson), merged);
  assert.ok(manifestJson.split('\n').length < 200);
});

test('repo manifests: real --check-partition passes and fast+slow equals full test file list', () => {
  const r = verifyPartitions(process.cwd(), 3);
  assert.equal(r.allFiles.length, r.fastFiles.length + r.slowFiles.length);
  assert.ok(r.slowFiles.length > 0 && r.fastFiles.length > 0);
  assert.ok(r.allFiles.includes('test/receipt-state-exhaustive.test.ts'));
  for (let i = 1; i <= 7; i += 1) assert.ok(r.slowFiles.includes(`test/receipt-state-exhaustive-seq-${i}.test.ts`));
  for (const splitFile of [
    'test/feishu-restart-native-lifecycle.test.ts',
    'test/feishu-restart-acp-send.test.ts',
    'test/feishu-flow-native-basic.test.ts',
    'test/feishu-flow-acp-queue.test.ts',
    'test/feishu-send-retry.test.ts',
    'test/feishu-send-timeouts.test.ts',
    'test/feishu-rebind-native-switch.test.ts',
    'test/feishu-rebind-native-queue.test.ts',
    'test/feishu-rebind-acp-queue.test.ts',
  ]) {
    assert.ok(r.slowFiles.includes(splitFile), `expected ${splitFile} in slow`);
  }
});

test('repo CLI: --pr-files on CI workflow or unknown file selects all slow tests; feishu domain PR selects only related slow on 3 shards', () => {
  const expectedAll = verifyPartitions(process.cwd(), 3).allFiles.length;
  for (const file of ['.github/workflows/ci.yml', 'Dockerfile', 'bin/pi-bot.js', 'vite.config.ts']) {
    const out = execFileSync('node', ['scripts/run-test-tier.mjs', `--pr-files=${file}`, '--list'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean);
    assert.equal(out.length, expectedAll, `${file} should select full suite`);
  }

  const shards = ['1/3', '2/3', '3/3'].map((sh) =>
    execFileSync('node', ['scripts/run-test-tier.mjs', `--pr-files=src/runtime/feishu/lark-send.ts`, `--shard=${sh}`, '--list'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean),
  );
  const union = new Set(shards.flat());
  assert.equal(shards.reduce((n, s) => n + s.length, 0), union.size, 'shards must be disjoint');
  assert.ok(union.has('test/feishu-restart-native-lifecycle.test.ts'), 'feishu slow test included for feishu change');
  assert.ok(union.has('test/test-tier-lib.test.ts'), 'fast tests always included on PR');
});

test('parseArgs: --files and timeout options parse and reject conflicting selection flags', () => {
  const o = parseArgs(['--files=test/a.test.ts,test/b.test.ts', '--file-timeout-ms=5000', '--total-timeout-ms=20000']);
  assert.deepEqual(o.files, ['test/a.test.ts', 'test/b.test.ts']);
  assert.equal(o.fileTimeoutMs, 5000);
  assert.equal(o.totalTimeoutMs, 20000);
  assert.throws(() => parseArgs(['--files=test/a.test.ts', '--pr-files=src/db.ts']), /cannot be combined/);
});
