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

// ------------------------------------------------------------------ 全量测试入口递归发现不变量

const repoRootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('全量测试入口（test:empty-home:all / precommit / run-empty-home）不再用裸 test/*.test.ts，计数与 glob 均递归且不被 shell 展开', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(repoRootDir, 'package.json'), 'utf8'));
  const emptyHomeAll = pkg.scripts['test:empty-home:all'] as string;
  const precommitSh = fs.readFileSync(path.join(repoRootDir, 'scripts/precommit-check.sh'), 'utf8');
  const runEmptyHomeSh = fs.readFileSync(path.join(repoRootDir, 'scripts/run-empty-home.sh'), 'utf8');

  for (const [label, text] of [
    ['package.json test:empty-home:all', emptyHomeAll],
    ['scripts/precommit-check.sh', precommitSh],
    ['scripts/run-empty-home.sh', runEmptyHomeSh],
  ] as const) {
    assert.ok(!text.includes('test/*.test.ts'), `${label} 仍含非递归 test/*.test.ts`);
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

  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-recursive-entry-'));
  try {
    fs.mkdirSync(path.join(fixture, 'test', 'domain'), { recursive: true });
    fs.mkdirSync(path.join(fixture, 'test', 'helpers'), { recursive: true });
    fs.symlinkSync(path.join(repoRootDir, 'scripts'), path.join(fixture, 'scripts'), 'dir');
    fs.writeFileSync(
      path.join(fixture, 'test', 'flat.test.ts'),
      "import test from 'node:test'; test('flat-ok', () => {});\n",
      'utf8',
    );
    fs.writeFileSync(
      path.join(fixture, 'test', 'domain', 'nested.test.ts'),
      "import test from 'node:test'; test('nested-ok', () => {});\n",
      'utf8',
    );
    fs.writeFileSync(path.join(fixture, 'test', 'helpers', 'util.ts'), 'export {};\n', 'utf8');

    for (const [label, text] of [
      ['scripts/precommit-check.sh', precommitSh],
      ['scripts/run-empty-home.sh', runEmptyHomeSh],
    ] as const) {
      const totalLine = text.split('\n').find((line) => line.startsWith('total='))!;
      assert.ok(totalLine.endsWith(')"'), `${label} total 赋值格式异常：${totalLine}`);
      const inner = totalLine.slice('total="$('.length, -2);
      const counted = execFileSync('sh', ['-c', inner], { cwd: fixture, encoding: 'utf8', timeout: 30_000 }).trim();
      assert.equal(counted, '2', `${label} 的 total 计数未递归统计嵌套测试文件：${counted}`);
    }

    const globToken = emptyHomeAll.trim().split(/\s+/).pop()!;
    const precommitFullCase = precommitSh.slice(precommitSh.indexOf('  mode=full)'));
    const precommitFullLine = precommitFullCase
      .split('\n')
      .map((l) => l.trim())
      .find((l) => l.startsWith('run_tests '))!;
    const precommitToken = precommitFullLine.slice('run_tests '.length).trim();

    for (const token of [globToken, precommitToken]) {
      assert.equal(token, "'test/**/*.test.ts'", 'glob 参数必须带单引号，防止 bash/POSIX sh 展开 ** 退化为单层');
      const printed = execFileSync('sh', ['-c', `printf '%s\\n' ${token}`], {
        cwd: fixture,
        encoding: 'utf8',
        timeout: 10_000,
      });
      assert.equal(printed.trim(), 'test/**/*.test.ts', `shell 不应展开带引号的 glob token：${token}`);
    }

    // 用字面量 glob 实际跑一次 tsx --test，验证 Node --test 自身递归展开同时覆盖顶层与嵌套目录。
    const tsxCli = path.join(repoRootDir, 'node_modules', 'tsx', 'dist', 'cli.mjs');
    const childEnv: Record<string, string | undefined> = {
      ...process.env,
      PI_BOT_TEST: '1',
      PI_BOT_DATA: path.join(fixture, 'data'),
    };
    // 当前进程本身跑在 node:test 里，去掉 NODE_TEST_CONTEXT 防止子进程进入 runner IPC 模式而不输出 TAP。
    delete childEnv.NODE_TEST_CONTEXT;
    const res = spawnSync(process.execPath, [tsxCli, '--test', '--test-reporter=tap', 'test/**/*.test.ts'], {
      cwd: fixture,
      encoding: 'utf8',
      timeout: 30_000,
      env: childEnv,
    });
    assert.equal(res.status, 0, `tsx --test 递归 glob 运行失败：\n${res.stdout}\n${res.stderr}`);
    assert.match(res.stdout, /# Subtest: flat-ok/);
    assert.match(res.stdout, /# Subtest: nested-ok/);
    assert.match(res.stdout, /# pass 2/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
