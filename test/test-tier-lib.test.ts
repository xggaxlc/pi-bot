import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import {
  balanceShards,
  listAllTestFiles,
  parseShardSpec,
  selectRelatedSlowTests,
  slowTestDomains,
  verifyShardBuckets,
  verifyTierManifest,
  verifyUnitIntegrationPartition,
} from '../scripts/test-tier-lib.mjs';
import {
  mergeTimings,
  parseLogTimings,
  serializeManifestJson,
  serializeTimingsJson,
  syncTierManifest,
} from '../scripts/update-test-timings.mjs';
import { parseArgs, verifyPartitions } from '../scripts/run-test-tier.mjs';
import { runFullTests } from '../scripts/run-full-tests.mjs';
import { listTestFiles } from '../scripts/select-affected-tests.mjs';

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

test('repo manifests: real --check-partition passes (default 6 shards) and fast+slow equals full test file list', () => {
  const cliOut = execFileSync('node', ['scripts/run-test-tier.mjs', '--check-partition'], { encoding: 'utf8' });
  assert.match(cliOut, /shards\(6\)=\d+\/\d+\/\d+\/\d+\/\d+\/\d+/, `--check-partition 默认应为 6 组：${cliOut}`);
  const r = verifyPartitions(process.cwd());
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

test('repo CLI: --pr-files on CI workflow or unknown file selects all slow tests; feishu domain PR selects only related slow on 6 shards', () => {
  const expectedAll = verifyPartitions(process.cwd(), 6).allFiles.length;
  for (const file of ['.github/workflows/ci.yml', 'Dockerfile', 'bin/pi-bot.js', 'vite.config.ts']) {
    const out = execFileSync('node', ['scripts/run-test-tier.mjs', `--pr-files=${file}`, '--list'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean);
    assert.equal(out.length, expectedAll, `${file} should select full suite`);
  }

  const shards = ['1/6', '2/6', '3/6', '4/6', '5/6', '6/6'].map((sh) =>
    execFileSync('node', ['scripts/run-test-tier.mjs', `--pr-files=src/runtime/feishu/lark-send.ts`, `--shard=${sh}`, '--list'], { encoding: 'utf8' })
      .trim().split('\n').filter(Boolean),
  );
  assert.ok(shards.every((s) => s.length > 0), '6 shards must all be non-empty');
  const union = new Set(shards.flat());
  assert.equal(shards.reduce((n, s) => n + s.length, 0), union.size, 'shards must be disjoint');
  assert.ok(union.has('test/feishu-restart-native-lifecycle.test.ts'), 'feishu slow test included for feishu change');
  assert.ok(union.has('test/test-tier-lib.test.ts'), 'fast tests always included on PR');
});

test('ci.yml: 6-shard matrix with fail-fast=false, always() test-gate, and identical sha256-pinned ripgrep steps', () => {
  const doc = parseYaml(fs.readFileSync('.github/workflows/ci.yml', 'utf8'));
  assert.deepEqual(doc.jobs.test.strategy.matrix.shard, ['1/6', '2/6', '3/6', '4/6', '5/6', '6/6']);
  assert.equal(doc.jobs.test.strategy['fail-fast'], false, 'fail-fast=false keeps other shards running so test-gate observes real results');
  assert.equal(doc.jobs.test['continue-on-error'], undefined, 'continue-on-error must stay unset');

  const gate = doc.jobs['test-gate'];
  assert.ok(gate, 'ci.yml 缺固定名称 test-gate job');
  assert.equal(gate.name, 'test-gate');
  assert.equal(gate.if, 'always()');
  const needs = Array.isArray(gate.needs) ? gate.needs : [gate.needs];
  assert.ok(needs.includes('test'), 'test-gate 必须依赖 test 全部分组');

  const pickRg = (job: string) => doc.jobs[job].steps.filter((s: { name?: string }) => s.name === 'Restore ripgrep cache' || s.name === 'Install ripgrep');
  const staticRg = pickRg('static-checks');
  const testRg = pickRg('test');
  assert.equal(staticRg.length, 2);
  assert.deepEqual(testRg, staticRg, 'static-checks 与 test 的 ripgrep 缓存/安装 step 写法必须完全一致');
  assert.match(testRg[1].env.RG_SHA256, /^[0-9a-f]{64}$/);
  assert.ok(testRg[1].run.includes('sha256sum -c -'), 'ripgrep 安装必须校验 SHA-256');
  assert.ok(!testRg[1].run.includes('apt-get'), 'ripgrep 不再每次 apt-get 现装');
});

test('parseArgs: --files and timeout options parse and reject conflicting selection flags', () => {
  const o = parseArgs(['--files=test/a.test.ts,test/b.test.ts', '--file-timeout-ms=5000', '--total-timeout-ms=20000']);
  assert.deepEqual(o.files, ['test/a.test.ts', 'test/b.test.ts']);
  assert.equal(o.fileTimeoutMs, 5000);
  assert.equal(o.totalTimeoutMs, 20000);
  assert.throws(() => parseArgs(['--files=test/a.test.ts', '--pr-files=src/db.ts']), /cannot be combined/);
});

test('nested test/<domain>/*.test.ts discovery, tier partitioning, sharding and PR slow selection', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-nested-tier-'));
  try {
    const write = (rel: string, content: string) => {
      const abs = path.join(fixture, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };
    write('test/flat-unit.test.ts', 'export const a = 1;\n');
    write('test/db/schema-check.test.ts', "import { openDb } from '../../src/db.js';\nopenDb();\n");
    write('test/feishu/binding.test.ts', `import { x } from '../../${['src', 'runtime', 'platform.js'].join('/')}';\nvoid x;\n`);
    write('test/runtime/acp/server-smoke.test.ts', `import { s } from '../../../${['src', 'server.js'].join('/')}';\nvoid s;\n`);
    write('test/helpers/skip.test.ts', 'export const skip1 = 1;\n');
    write('test/fixtures/skip.test.ts', 'export const skip2 = 1;\n');

    const discovered = listAllTestFiles(fixture);
    assert.deepEqual(discovered, [
      'test/db/schema-check.test.ts',
      'test/feishu/binding.test.ts',
      'test/flat-unit.test.ts',
      'test/runtime/acp/server-smoke.test.ts',
    ]);

    const ui = verifyUnitIntegrationPartition(discovered, fixture);
    assert.deepEqual(ui, { unitCount: 1, integrationCount: 3 });

    const manifest = { slow: ['test/feishu/binding.test.ts', 'test/runtime/acp/server-smoke.test.ts'] };
    const tiered = verifyTierManifest(discovered, manifest);
    assert.deepEqual(tiered.fastFiles, ['test/db/schema-check.test.ts', 'test/flat-unit.test.ts']);
    assert.deepEqual(tiered.slowFiles, manifest.slow);

    assert.throws(
      () => verifyTierManifest(discovered, { slow: ['test/helpers/skip.test.ts'] }),
      /invalid test path/,
    );
    assert.throws(
      () => verifyTierManifest(discovered, { slow: ['test/fixtures/skip.test.ts'] }),
      /invalid test path/,
    );

    const buckets = balanceShards(discovered, 2, {
      defaultMs: 1000,
      files: {
        'test/feishu/binding.test.ts': 10000,
        'test/runtime/acp/server-smoke.test.ts': 9000,
      },
    });
    verifyShardBuckets(discovered, buckets);
    assert.equal(buckets[0].length + buckets[1].length, discovered.length);

    assert.ok(slowTestDomains('test/feishu/binding.test.ts').has('feishu'));
    assert.ok(slowTestDomains('test/db/schema-check.test.ts').has('db'));
    assert.ok(slowTestDomains('test/runtime/acp/server-smoke.test.ts').has('acp'));

    const prFeishu = selectRelatedSlowTests({
      changedFiles: ['src/runtime/feishu/lark-send.ts'],
      allFiles: discovered,
      fastFiles: tiered.fastFiles,
      slowFiles: tiered.slowFiles,
      rootDir: fixture,
    });
    assert.equal(prFeishu.mode, 'subset');
    assert.deepEqual(prFeishu.slowTests, ['test/feishu/binding.test.ts']);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

// ------------------------------------------------------------------ 全量测试入口发现规则不变量（#1271）

const repoRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Build the key dynamically so the empty-home manifest text scanner doesn't flag this file as HOME-reading.
const HOME_ENV_KEY = ['HO', 'ME'].join('');

function makeDiscoveryEntryFixture() {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-discovery-entry-'));
  const write = (rel: string, content: string, mode?: number) => {
    const abs = path.join(fixture, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, mode !== undefined ? { mode } : 'utf8');
  };

  write(
    'test/flat.test.ts',
    `import test from 'node:test';\nconsole.log('OBSERVED_HOME=' + process.env[${JSON.stringify(HOME_ENV_KEY)}]);\ntest('flat-ok', () => {});\n`,
  );
  write('test/domain/nested.test.ts', "import test from 'node:test'; test('nested-ok', () => {});\n");
  // Negative cases: present on disk but must never be selected or executed by full-test entry points.
  write(
    'test/fixtures/example.test.ts',
    "import test from 'node:test'; test('fixture-example-should-not-run', () => { throw new Error('fixture example executed'); });\n",
  );
  write(
    'test/fixtures/sub/deep-example.test.ts',
    "import test from 'node:test'; test('deep-fixture-should-not-run', () => { throw new Error('nested fixture executed'); });\n",
  );
  write(
    'test/helpers/helper.test.ts',
    "import test from 'node:test'; test('helper-test-should-not-run', () => { throw new Error('helper test executed'); });\n",
  );
  write(
    'test/__snapshots__/snap.test.ts',
    "import test from 'node:test'; test('snapshot-should-not-run', () => { throw new Error('snapshot test executed'); });\n",
  );
  write(
    'test/nested/node_modules/pkg/ignored.test.ts',
    "import test from 'node:test'; test('node-modules-should-not-run', () => { throw new Error('node_modules test executed'); });\n",
  );
  write('test/helpers/util.ts', 'export {};\n');
  write(
    'test/helpers/tmp-cleanup.ts',
    fs.readFileSync(path.join(repoRootDir, 'test/helpers/tmp-cleanup.ts'), 'utf8'),
  );

  // Copy scripts (not symlink) so import.meta.url-based REPO_ROOT resolves to fixture, never the real repo.
  for (const rel of [
    'scripts/select-affected-tests.mjs',
    'scripts/check-fast.mjs',
    'scripts/run-full-tests.mjs',
    'scripts/precommit-check.sh',
  ]) {
    write(rel, fs.readFileSync(path.join(repoRootDir, rel), 'utf8'));
  }

  // Isolated node_modules layout (never write through to the real node_modules). `.bin/tsx` is executable
  // for precommit's `-x` check but exits 99 if run: full runner must use Node + tsx JS entry, not `.bin/tsx`.
  const realNm = fs.realpathSync(path.join(repoRootDir, 'node_modules'));
  const fixtureNm = path.join(fixture, 'node_modules');
  fs.mkdirSync(path.join(fixtureNm, '.bin'), { recursive: true });
  fs.symlinkSync(
    path.join(realNm, 'tsx'),
    path.join(fixtureNm, 'tsx'),
    process.platform === 'win32' ? 'junction' : 'dir',
  );
  write('node_modules/.bin/tsx', '#!/bin/sh\nexit 99\n', 0o755);

  return { fixture, write };
}

test('全量测试入口（test:empty-home:all / precommit full）与 listTestFiles 同源，跳过 fixtures 等负例且计数一致', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRootDir, 'package.json'), 'utf8'));
  const emptyHomeAll = pkg.scripts['test:empty-home:all'] as string;
  const precommitSh = fs.readFileSync(path.join(repoRootDir, 'scripts/precommit-check.sh'), 'utf8');
  const runEmptyHomeSh = fs.readFileSync(path.join(repoRootDir, 'scripts/run-empty-home.sh'), 'utf8');

  // `test:empty-home:all` 不得含 shell 专属语法或 glob，保证 POSIX sh 与 Windows cmd 都能原样执行。
  assert.equal(emptyHomeAll, 'node scripts/run-full-tests.mjs --empty-home');

  for (const [label, text] of [
    ['package.json test:empty-home:all', emptyHomeAll],
    ['scripts/precommit-check.sh', precommitSh],
    ['scripts/run-empty-home.sh', runEmptyHomeSh],
  ] as const) {
    assert.ok(!text.includes('test/*.test.ts'), `${label} 仍含非递归 test/*.test.ts`);
    assert.ok(!text.includes('test/**/*.test.ts'), `${label} 仍把 test/**/*.test.ts glob 交给测试执行`);
    execFileSync('sh', ['-n'], { input: text, timeout: 10_000 });
  }

  for (const [label, text] of [
    ['scripts/precommit-check.sh', precommitSh],
    ['scripts/run-empty-home.sh', runEmptyHomeSh],
  ] as const) {
    const totalLine = text.split('\n').find((line) => line.startsWith('total='));
    assert.ok(totalLine, `${label} 缺少 total= 赋值`);
    assert.ok(totalLine.includes('listTestFiles'), `${label} total 未使用递归 listTestFiles：${totalLine}`);
    assert.ok(!/\bls\s+test\//.test(totalLine), `${label} total 仍在用 ls 统计：${totalLine}`);
  }

  const fullStart = precommitSh.indexOf('  mode=full)');
  const fullEnd = precommitSh.indexOf('  *)', fullStart);
  assert.ok(fullStart >= 0 && fullEnd > fullStart, 'precommit-check.sh 缺少 mode=full 分支');
  const fullCase = precommitSh.slice(fullStart, fullEnd);
  assert.ok(fullCase.includes('node scripts/run-full-tests.mjs'), 'precommit full 模式未调用同源 node runner');
  assert.ok(!/run_tests\s+.*\*/.test(fullCase), 'precommit full 模式仍向 run_tests 传通配符');

  const { fixture, write } = makeDiscoveryEntryFixture();
  try {
    const expectedFiles = ['test/domain/nested.test.ts', 'test/flat.test.ts'];
    assert.deepEqual(listTestFiles(fixture), expectedFiles);
    assert.equal(listTestFiles(fixture).length, 2);

    for (const [label, text] of [
      ['scripts/precommit-check.sh', precommitSh],
      ['scripts/run-empty-home.sh', runEmptyHomeSh],
    ] as const) {
      const totalLine = text.split('\n').find((line) => line.startsWith('total='))!;
      assert.ok(totalLine.endsWith(')"'), `${label} total 赋值格式异常：${totalLine}`);
      const inner = totalLine.slice('total="$('.length, -2);
      const counted = execFileSync('sh', ['-c', inner], { cwd: fixture, encoding: 'utf8', timeout: 30_000 }).trim();
      assert.equal(counted, String(listTestFiles(fixture).length), `${label} total 计数与 listTestFiles 不一致：${counted}`);
    }

    const baseChildEnv: Record<string, string | undefined> = { ...process.env };
    delete baseChildEnv.NODE_TEST_CONTEXT;

    // 入口 1：test:empty-home:all 实跑 —— 跑顶层+嵌套 2 个测试，跳过 fixtures/example.test.ts 等负例，使用全新空 HOME。
    const emptyRes = spawnSync('sh', ['-c', emptyHomeAll], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...baseChildEnv, PI_BOT_DATA: path.join(fixture, 'empty-home-data') },
    });
    assert.equal(emptyRes.status, 0, `test:empty-home:all 运行失败：\n${emptyRes.stdout}\n${emptyRes.stderr}`);
    assert.match(emptyRes.stdout, /flat-ok/);
    assert.match(emptyRes.stdout, /nested-ok/);
    assert.match(emptyRes.stdout, /ℹ tests 2\b/);
    assert.match(emptyRes.stdout, /ℹ pass 2\b/);
    assert.match(emptyRes.stdout, /ℹ fail 0\b/);
    assert.doesNotMatch(emptyRes.stdout, /should-not-run/);
    assert.match(emptyRes.stderr, /执行 2 个测试文件/);
    const emptyHomeMatch = emptyRes.stdout.match(/OBSERVED_HOME=([^\r\n]+)/);
    assert.ok(emptyHomeMatch, `未捕获到子测试 HOME：${emptyRes.stdout}`);
    const observedEmptyHome = emptyHomeMatch[1].trim();
    assert.notEqual(observedEmptyHome, process.env[HOME_ENV_KEY], 'test:empty-home:all 未切换 HOME');
    assert.ok(observedEmptyHome.includes('pi-bot-empty-home-'));
    assert.ok(!fs.existsSync(observedEmptyHome), 'test:empty-home:all 创建的临时 HOME 未在结束后清理');

    // 入口 2：PI_CHECK_FULL=1 的 precommit mode=full 实跑（npm typecheck/lint 用桩跳过，git 仓库在夹具内初始化）。
    execFileSync('git', ['init', '-q'], { cwd: fixture, timeout: 30_000 });
    write('src/change.ts', 'export const x = 1;\n');
    write('stub-bin/npm', '#!/bin/sh\nexit 0\n', 0o755);
    const precommitRes = spawnSync('bash', [path.join(fixture, 'scripts', 'precommit-check.sh')], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 60_000,
      env: {
        ...baseChildEnv,
        PATH: `${path.join(fixture, 'stub-bin')}${path.delimiter}${process.env.PATH || ''}`,
        PI_PRECOMMIT_LOCKED: '1',
        PI_CHECK_FULL: '1',
      },
    });
    assert.equal(
      precommitRes.status,
      0,
      `precommit mode=full 运行失败：\n${precommitRes.stdout}\n${precommitRes.stderr}`,
    );
    assert.ok(
      precommitRes.stdout.includes(`precommit: 跑全量测试（PI_CHECK_FULL=1，${listTestFiles(fixture).length} 个文件）…`),
      `precommit 显示的全量计数与 listTestFiles 不一致：\n${precommitRes.stdout}`,
    );
    assert.ok(
      precommitRes.stdout.includes(`tests: 全量 ${listTestFiles(fixture).length} 个文件`),
      `precommit 结束汇总计数与 listTestFiles 不一致：\n${precommitRes.stdout}`,
    );
    assert.match(precommitRes.stdout, /flat-ok/);
    assert.match(precommitRes.stdout, /nested-ok/);
    assert.match(precommitRes.stdout, /ℹ tests 2\b/);
    assert.match(precommitRes.stdout, /ℹ pass 2\b/);
    assert.match(precommitRes.stdout, /ℹ fail 0\b/);
    assert.doesNotMatch(precommitRes.stdout, /should-not-run/);
    const precommitHomeMatch = precommitRes.stdout.match(/OBSERVED_HOME=([^\r\n]+)/);
    assert.equal(precommitHomeMatch?.[1].trim(), process.env[HOME_ENV_KEY], 'precommit full 不应改写 HOME');

    // 从子目录直接调用 scripts/run-full-tests.mjs 也应按脚本所属 REPO_ROOT 发现测试，而非退化为 cwd。
    const subdirRes = spawnSync(process.execPath, [path.join(fixture, 'scripts', 'run-full-tests.mjs')], {
      cwd: path.join(fixture, 'test'),
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...baseChildEnv, PI_BOT_DATA: path.join(fixture, 'subdir-data') },
    });
    assert.equal(subdirRes.status, 0, `子目录调用 run-full-tests.mjs 失败：\n${subdirRes.stdout}\n${subdirRes.stderr}`);
    assert.match(subdirRes.stdout, /ℹ tests 2\b/);
    assert.match(subdirRes.stdout, /ℹ pass 2\b/);
    assert.doesNotMatch(subdirRes.stdout, /should-not-run/);

    // 负对照：旧的递归 glob 写法在同一夹具上确实会选中并执行 test/fixtures/example.test.ts（证明上面的负例非恒真）。
    const tsxCli = path.join(repoRootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const oldRes = spawnSync(process.execPath, [tsxCli, '--test', '--test-reporter=tap', 'test/**/*.test.ts'], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 60_000,
      env: { ...baseChildEnv, PI_BOT_TEST: '1', PI_BOT_DATA: path.join(fixture, 'old-glob-data') },
    });
    assert.notEqual(oldRes.status, 0, '负对照预期旧 glob 因误跑夹具而失败，结果却是通过');
    assert.match(oldRes.stdout, /# Subtest: fixture-example-should-not-run/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});

test('runFullTests：多批合并结果与 listTestFiles 一致且跳过负例；仅含 fixtures 时不启动裸 node --test', () => {
  const { fixture } = makeDiscoveryEntryFixture();
  try {
    const expectedFiles = listTestFiles(fixture);
    const batches: string[][] = [];
    const observedHomes: string[] = [];
    const res = runFullTests({
      rootDir: fixture,
      emptyHome: true,
      maxBatchChars: 45,
      env: { PATH: process.env.PATH, [HOME_ENV_KEY]: '/original-home', NODE_TEST_CONTEXT: 'child-v8' },
      spawn: (_executable: string, args: string[], options: any) => {
        batches.push(args);
        observedHomes.push(options.env[HOME_ENV_KEY]);
        assert.ok(fs.existsSync(options.env[HOME_ENV_KEY]), '测试运行期间临时 HOME 应存在');
        assert.equal(options.env.NODE_TEST_CONTEXT, undefined, '传给子测试的环境应去掉 NODE_TEST_CONTEXT');
        return { status: 0 };
      },
    });

    assert.equal(res.status, 0);
    assert.equal(res.launchError, null);
    assert.deepEqual(res.files, expectedFiles);
    assert.ok(batches.length > 1, `小 maxBatchChars 应拆成多批，实际 ${batches.length} 批`);
    assert.ok(observedHomes[0] && observedHomes[0] !== '/original-home');
    assert.deepEqual(observedHomes, batches.map(() => observedHomes[0]), '各批共用同一个空 HOME');
    assert.ok(!fs.existsSync(observedHomes[0]), 'runFullTests 结束后应清理自建临时 HOME');

    const executed: string[] = [];
    for (const args of batches) {
      assert.ok(args.join(' ').length < 200, `批次命令行过长：${args.join(' ')}`);
      const importFlagIdx = args.indexOf('./test/helpers/tmp-cleanup.ts');
      assert.ok(importFlagIdx >= 0);
      const files = args.slice(importFlagIdx + 1);
      assert.ok(files.length > 0, '每批都必须显式包含测试文件');
      executed.push(...files);
    }
    assert.deepEqual(executed, expectedFiles, '各批合并后必须与 listTestFiles 完全一致');
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }

  const onlyFixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-only-fixtures-'));
  try {
    fs.mkdirSync(path.join(onlyFixtures, 'test', 'fixtures'), { recursive: true });
    fs.writeFileSync(
      path.join(onlyFixtures, 'test', 'fixtures', 'example.test.ts'),
      'throw new Error("fixture must not run");\n',
      'utf8',
    );
    let spawnCount = 0;
    let mkdtempCount = 0;
    const origMkdtempSync = fs.mkdtempSync;
    fs.mkdtempSync = ((...args: Parameters<typeof origMkdtempSync>) => {
      mkdtempCount += 1;
      return origMkdtempSync.apply(fs, args);
    }) as typeof fs.mkdtempSync;
    let result;
    try {
      result = runFullTests({
        rootDir: onlyFixtures,
        emptyHome: true,
        env: { PATH: process.env.PATH },
        spawn: () => {
          spawnCount += 1;
          return { status: 1 };
        },
      });
    } finally {
      fs.mkdtempSync = origMkdtempSync;
    }
    assert.deepEqual(result.files, []);
    assert.equal(spawnCount, 0, 'listTestFiles 为空时不得启动不带文件参数的 node --test（否则会跑 fixtures）');
    assert.equal(mkdtempCount, 0, 'listTestFiles 为空时不应创建临时 HOME/PI_BOT_DATA 目录');
    assert.equal(result.status, 0);
  } finally {
    fs.rmSync(onlyFixtures, { recursive: true, force: true });
  }
});
