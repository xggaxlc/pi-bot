#!/usr/bin/env node
/**
 * Unified test runner for local full runs (`npm test`) and CI shards.
 *
 * Tiers:
 * - `--tier=all|unit|integration|fast|slow` (unit/integration keep the original source-based classification;
 *   fast/slow come from the explicit manifest `scripts/test-tiers.json` and must partition every file exactly once).
 * - `--pr-base=<ref>` (or `--pr-files=a,b`) selects all fast tests + related slow tests conservatively.
 * - `--shard=i/N` balances any selected set by measured timing weights (`scripts/test-timings.json`).
 * - Every file runs in its own child process via `scripts/test-pool.mjs` with per-file and global timeouts.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  balanceShards,
  collectBaseChangedFiles,
  classifyTestFile,
  listAllTestFiles,
  loadTestTimings,
  parseShardSpec,
  readJsonFile,
  selectRelatedSlowTests,
  verifyShardBuckets,
  verifyTierManifest,
  verifyUnitIntegrationPartition,
  weightOf,
} from './test-tier-lib.mjs';
import { runTestPool } from './test-pool.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export function parseArgs(argv) {
  const opts = {
    tier: 'all',
    shard: null,
    listOnly: false,
    checkPartition: false,
    concurrency: 8,
    fileTimeoutMs: Number(process.env.PI_TEST_FILE_TIMEOUT_MS || 600_000),
    totalTimeoutMs: Number(process.env.PI_TEST_TOTAL_TIMEOUT_MS || 900_000),
    prBase: null,
    prFiles: null,
    timingsOut: null,
    timingsPath: null,
    files: null,
  };

  for (const arg of argv) {
    if (arg.startsWith('--tier=')) {
      opts.tier = arg.slice('--tier='.length);
    } else if (arg.startsWith('--shard=')) {
      opts.shard = arg.slice('--shard='.length);
    } else if (arg === '--list') {
      opts.listOnly = true;
    } else if (arg === '--check-partition') {
      opts.checkPartition = true;
    } else if (arg.startsWith('--concurrency=')) {
      opts.concurrency = Number(arg.slice('--concurrency='.length));
    } else if (arg.startsWith('--file-timeout-ms=')) {
      opts.fileTimeoutMs = Number(arg.slice('--file-timeout-ms='.length));
    } else if (arg.startsWith('--total-timeout-ms=')) {
      opts.totalTimeoutMs = Number(arg.slice('--total-timeout-ms='.length));
    } else if (arg.startsWith('--pr-base=')) {
      opts.prBase = arg.slice('--pr-base='.length);
    } else if (arg.startsWith('--pr-files=')) {
      opts.prFiles = arg.slice('--pr-files='.length);
    } else if (arg.startsWith('--timings-out=')) {
      opts.timingsOut = arg.slice('--timings-out='.length);
    } else if (arg.startsWith('--files=')) {
      opts.files = arg.slice('--files='.length).split(',').map((s) => s.trim()).filter(Boolean);
    } else if (arg.startsWith('--timings=')) {
      opts.timingsPath = arg.slice('--timings='.length);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!['all', 'unit', 'integration', 'fast', 'slow'].includes(opts.tier)) {
    throw new Error(`Invalid --tier=${opts.tier} (expected all | unit | integration | fast | slow)`);
  }
  if (!Number.isInteger(opts.concurrency) || opts.concurrency <= 0) {
    throw new Error(`Invalid concurrency: ${opts.concurrency}`);
  }
  if (!Number.isFinite(opts.fileTimeoutMs) || opts.fileTimeoutMs <= 0 || !Number.isFinite(opts.totalTimeoutMs) || opts.totalTimeoutMs <= 0) {
    throw new Error('file-timeout-ms and total-timeout-ms must be positive numbers');
  }
  if (opts.prBase !== null && opts.prFiles !== null) {
    throw new Error('Use either --pr-base or --pr-files, not both');
  }
  if (opts.files !== null && (opts.prBase !== null || opts.prFiles !== null)) {
    throw new Error('--files cannot be combined with --pr-base or --pr-files');
  }

  const shardSpec = opts.shard ? parseShardSpec(opts.shard) : null;
  return { ...opts, shardSpec };
}

function loadManifest(rootDir) {
  return readJsonFile(path.join(rootDir, 'scripts', 'test-tiers.json'));
}

export function verifyPartitions(rootDir, shardTotal = 3) {
  const allFiles = listAllTestFiles(rootDir);
  if (allFiles.length === 0) throw new Error('No test files discovered under test/');

  const ui = verifyUnitIntegrationPartition(allFiles, rootDir);
  const { fastFiles, slowFiles } = verifyTierManifest(allFiles, loadManifest(rootDir));
  const timings = loadTestTimings(path.join(rootDir, 'scripts', 'test-timings.json'));

  const shardCounts = [];
  const shardWeights = [];
  for (const set of [allFiles, fastFiles, slowFiles]) {
    const buckets = balanceShards(set, shardTotal, timings);
    verifyShardBuckets(set, buckets, 'weighted shard');
    if (set === allFiles) {
      for (const b of buckets) {
        shardCounts.push(b.length);
        shardWeights.push(Math.round(b.reduce((acc, f) => acc + weightOf(f, timings), 0) / 1000));
      }
    }
  }

  console.log(
    `[run-test-tier] partition check passed: total=${allFiles.length}, fast=${fastFiles.length}, slow=${slowFiles.length}, unit=${ui.unitCount}, integration=${ui.integrationCount}, shards(${shardTotal})=${shardCounts.join('/')}, shardWeights=${shardWeights.join('/')}`,
  );
  return { allFiles, fastFiles, slowFiles };
}

function runMain() {
  const opts = parseArgs(process.argv.slice(2));

  if (opts.checkPartition) {
    verifyPartitions(root, opts.shardSpec?.total ?? 3);
    return;
  }

  const allFiles = listAllTestFiles(root);
  const manifest = loadManifest(root);
  const { fastFiles, slowFiles } = verifyTierManifest(allFiles, manifest);
  const timings = loadTestTimings(opts.timingsPath ? path.resolve(root, opts.timingsPath) : path.join(root, 'scripts', 'test-timings.json'));

  let selected;
  let modeLabel;

  if (opts.files !== null) {
    const allSet = new Set(allFiles);
    const unknown = opts.files.filter((f) => !allSet.has(f));
    if (unknown.length > 0) throw new Error(`--files lists non-existent test files: ${unknown.join(', ')}`);
    selected = allFiles.filter((f) => opts.files.includes(f));
    modeLabel = `explicit --files (${selected.length})`;
  } else if (opts.prBase !== null || opts.prFiles !== null) {
    let changedFiles = null;
    let baseReason = '';
    if (opts.prFiles !== null) {
      changedFiles = opts.prFiles.split(',').map((s) => s.trim()).filter(Boolean);
    } else {
      changedFiles = collectBaseChangedFiles(root, opts.prBase);
      baseReason = changedFiles === null ? `git diff against ${opts.prBase} failed` : `base=${opts.prBase}`;
    }
    const slowSelection = selectRelatedSlowTests({
      changedFiles,
      allFiles,
      fastFiles,
      slowFiles,
      rootDir: root,
    });
    const slowSet = new Set(slowSelection.slowTests);
    selected = allFiles.filter((f) => fastFiles.includes(f) || slowSet.has(f));
    modeLabel = `pr-slow (${baseReason ? `${baseReason}, ` : ''}${slowSelection.reason})`;
  } else if (opts.tier === 'fast') {
    selected = [...fastFiles];
    modeLabel = 'tier=fast';
  } else if (opts.tier === 'slow') {
    selected = [...slowFiles];
    modeLabel = 'tier=slow';
  } else if (opts.tier === 'unit' || opts.tier === 'integration') {
    selected = allFiles.filter((rel) => classifyTestFile(path.join(root, rel)) === opts.tier);
    modeLabel = `tier=${opts.tier}`;
  } else {
    selected = [...allFiles];
    modeLabel = 'tier=all (full suite)';
  }

  let shardInfo = '';
  if (opts.shardSpec) {
    const buckets = balanceShards(selected, opts.shardSpec.total, timings);
    selected = buckets[opts.shardSpec.index];
    shardInfo = `, shard=${opts.shardSpec.index + 1}/${opts.shardSpec.total}`;
  }

  if (opts.listOnly) {
    for (const file of selected) console.log(file);
    console.error(`[run-test-tier] mode=${modeLabel}${shardInfo} selected=${selected.length}/${allFiles.length}`);
    return;
  }

  if (selected.length === 0) {
    console.error(`[run-test-tier] No test files matched (mode=${modeLabel}${shardInfo}); refusing to report green on zero tests`);
    process.exitCode = 1;
    return;
  }

  const createdTempData = !process.env.PI_BOT_DATA;
  const dataDir = process.env.PI_BOT_DATA || fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-test-'));

  console.log(
    `[run-test-tier] Running ${selected.length} file(s) (${modeLabel}${shardInfo}, concurrency=${opts.concurrency}, fileTimeout=${Math.round(opts.fileTimeoutMs / 1000)}s, totalTimeout=${Math.round(opts.totalTimeoutMs / 1000)}s)`,
  );

  return runTestPool({
    files: selected,
    cwd: root,
    dataDir,
    concurrency: opts.concurrency,
    fileTimeoutMs: opts.fileTimeoutMs,
    totalTimeoutMs: opts.totalTimeoutMs,
    timings,
  }).then((res) => {
    const timingsOutData = {};
    for (const r of res.results) {
      if (!r.timedOut) timingsOutData[r.file] = r.durationMs;
    }
    if (opts.timingsOut) {
      fs.writeFileSync(opts.timingsOut, `${JSON.stringify(timingsOutData, null, 2)}\n`, 'utf8');
    }
    const passCount = res.results.filter((r) => r.status === 0).length;
    console.log(
      `[run-test-tier] Done: ${passCount}/${selected.length} passed (timedOut=${res.globalTimedOut}, interrupted=${res.interruptedSignal ?? 'no'})`,
    );
    process.exitCode = res.status;
  }).finally(() => {
    if (createdTempData) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  });
}

const invokedPath = process.argv[1] ? path.resolve(process.argv[1]) : '';
if (invokedPath === fileURLToPath(import.meta.url)) {
  Promise.resolve(runMain()).catch((err) => {
    console.error(`[run-test-tier] fatal: ${err?.stack || err}`);
    process.exitCode = 1;
  });
}
