import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const testDir = path.join(root, 'test');

const INTEGRATION_PATTERNS = [
  /['"]\.\.\/src\/server\.js['"]/,
  /['"]\.\.\/src\/runtime\/platform\.js['"]/,
  /\bnew\s+Platform\s*\(/,
  /\bcreateServer\s*\(/,
  /\bopenDb\s*\(/,
  /\bfrom\s+['"]node:(?:http|https|net|child_process)['"]/,
  /\bnode:sqlite\b/,
];

function classifyTestFile(filePath) {
  const source = fs.readFileSync(filePath, 'utf8');
  for (const pattern of INTEGRATION_PATTERNS) {
    if (pattern.test(source)) return 'integration';
  }
  return 'unit';
}

function listAllTestFiles() {
  return fs
    .readdirSync(testDir)
    .filter((name) => name.endsWith('.test.ts'))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    .map((name) => `test/${name}`);
}

function parseArgs(argv) {
  let tier = 'all';
  let shard = null;
  let listOnly = false;
  let checkPartition = false;
  let concurrency = 8;

  for (const arg of argv) {
    if (arg.startsWith('--tier=')) {
      tier = arg.slice('--tier='.length);
    } else if (arg.startsWith('--shard=')) {
      shard = arg.slice('--shard='.length);
    } else if (arg === '--list') {
      listOnly = true;
    } else if (arg === '--check-partition') {
      checkPartition = true;
    } else if (arg.startsWith('--concurrency=')) {
      const raw = arg.slice('--concurrency='.length);
      const parsed = Number(raw);
      if (!Number.isInteger(parsed) || parsed <= 0) {
        throw new Error(`Invalid --concurrency=${raw} (positive integer required)`);
      }
      concurrency = parsed;
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!['all', 'unit', 'integration'].includes(tier)) {
    throw new Error(`Invalid --tier=${tier} (expected all | unit | integration)`);
  }

  let shardIndex = null;
  let shardTotal = null;
  if (shard !== null) {
    const match = /^(\d+)\/(\d+)$/.exec(shard);
    if (!match) throw new Error(`Invalid --shard=${shard} (expected i/N, e.g. 1/3)`);
    shardIndex = Number(match[1]);
    shardTotal = Number(match[2]);
    if (shardTotal < 1 || shardIndex < 1 || shardIndex > shardTotal) {
      throw new Error(`Invalid --shard=${shard} (1 <= i <= N required)`);
    }
  }

  return { tier, shardIndex, shardTotal, listOnly, checkPartition, concurrency };
}

function verifyPartitions(allFiles, shardTotal = 3) {
  if (allFiles.length === 0) {
    throw new Error('No test files discovered under test/');
  }

  const unitFiles = allFiles.filter((rel) => classifyTestFile(path.join(root, rel)) === 'unit');
  const integrationFiles = allFiles.filter((rel) => classifyTestFile(path.join(root, rel)) === 'integration');
  const unitSet = new Set(unitFiles);
  const integrationSet = new Set(integrationFiles);

  if (unitFiles.length === 0 || integrationFiles.length === 0) {
    throw new Error(`Tier partition has an empty bucket: unit=${unitFiles.length}, integration=${integrationFiles.length}`);
  }
  for (const file of unitSet) {
    if (integrationSet.has(file)) {
      throw new Error(`Tier partition overlap: ${file}`);
    }
  }
  const tierUnion = new Set([...unitSet, ...integrationSet]);
  if (tierUnion.size !== allFiles.length) {
    throw new Error(`Tier partition mismatch: union=${tierUnion.size}, total=${allFiles.length}`);
  }

  const shardUnion = new Set();
  const counts = [];
  for (let i = 1; i <= shardTotal; i += 1) {
    const bucket = allFiles.filter((_, idx) => idx % shardTotal === i - 1);
    if (bucket.length === 0) {
      throw new Error(`Shard ${i}/${shardTotal} is empty`);
    }
    counts.push(bucket.length);
    for (const file of bucket) {
      if (shardUnion.has(file)) {
        throw new Error(`Shard partition overlap: ${file}`);
      }
      shardUnion.add(file);
    }
  }
  if (shardUnion.size !== allFiles.length) {
    throw new Error(`Shard partition mismatch: union=${shardUnion.size}, total=${allFiles.length}`);
  }

  console.log(
    `[run-test-tier] partition check passed: total=${allFiles.length}, unit=${unitFiles.length}, integration=${integrationFiles.length}, shards(${shardTotal})=${counts.join('/')}`,
  );
}

function main() {
  const { tier, shardIndex, shardTotal, listOnly, checkPartition, concurrency } = parseArgs(process.argv.slice(2));
  const allFiles = listAllTestFiles();

  if (checkPartition) {
    verifyPartitions(allFiles, shardTotal ?? 3);
    return;
  }

  let selected =
    tier === 'all'
      ? allFiles
      : allFiles.filter((rel) => classifyTestFile(path.join(root, rel)) === tier);

  if (shardIndex !== null && shardTotal !== null) {
    // Round-robin over sorted names balances clustered feature files evenly across shards.
    selected = selected.filter((_, idx) => idx % shardTotal === shardIndex - 1);
  }

  if (listOnly) {
    for (const file of selected) {
      console.log(file);
    }
    console.error(`[run-test-tier] tier=${tier}${shardIndex ? ` shard=${shardIndex}/${shardTotal}` : ''} selected=${selected.length}/${allFiles.length}`);
    return;
  }

  if (selected.length === 0) {
    console.error(`[run-test-tier] No test files matched (tier=${tier}${shardIndex ? ` shard=${shardIndex}/${shardTotal}` : ''})`);
    process.exitCode = 1;
    return;
  }

  const createdTempData = !process.env.PI_BOT_DATA;
  const dataDir = process.env.PI_BOT_DATA || fs.mkdtempSync(path.join(os.tmpdir(), 'pibot-test-'));
  const tsxBin = path.join(root, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');

  console.log(
    `[run-test-tier] Running ${selected.length} test file(s) (tier=${tier}${shardIndex ? `, shard=${shardIndex}/${shardTotal}` : ''}, concurrency=${concurrency})`,
  );

  try {
    const result = spawnSync(
      tsxBin,
      ['--test', `--test-concurrency=${concurrency}`, '--import', './test/helpers/tmp-cleanup.ts', ...selected],
      {
        cwd: root,
        stdio: 'inherit',
        env: {
          ...process.env,
          PI_BOT_DATA: dataDir,
          PI_BOT_TEST: '1',
        },
      },
    );
    if (result.error) throw result.error;
    process.exitCode = result.status ?? 1;
  } finally {
    if (createdTempData) {
      fs.rmSync(dataDir, { recursive: true, force: true });
    }
  }
}

main();
