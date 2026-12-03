#!/usr/bin/env node
// 「空 HOME」覆盖清单的守卫。
//
// 背景：`npm run test:empty-home` 用空 HOME 跑测试，防的是「测试偷偷依赖了本机状态」——
// 开发机上绿、CI 上红（模型目录就是这么中枪的，见 D152 / docs/ops/dev-workflow.md §2.2）。
// 但它原来和 `npm test` 共用 `test/*.test.ts` 整套 glob，等于把全部测试文件跑第二遍；
// 其中还有一大批文件根本不读 HOME（例如 test/receipt-state-exhaustive.test.ts 的序列穷举
// 单文件就要 128 秒）。现在它只跑**真的会读 HOME** 的文件，清单落在 test/empty-home-files.txt。
//
// 这个脚本从源码重新计算「哪些测试文件需要空 HOME 覆盖」，再和清单比对，防止清单过期：
//
//   node scripts/check-empty-home-manifest.mjs           # 校验：计算集必须 ⊆ 清单
//   node scripts/check-empty-home-manifest.mjs --print   # 只打印清单路径（供 npm script 拼接文件列表）
//   node scripts/check-empty-home-manifest.mjs --update  # 把计算结果合并写回清单
//
// 计算规则刻意**宽松**（纯文字匹配，命中任一即收）：
//   1. 测试文件自身出现读 home 的信号（os.homedir / process.env.HOME / '~/.pi …）；
//   2. 测试文件里出现「调用期会读 HOME 的模块」的路径片段（domain/providers、cli/doctor …）。
// 取舍：**多收一个文件只多花几秒；漏收意味着一个读 HOME 的测试只在 CI 上红——那才是真风险。**
// 所以宁可误收（例如 test/cli-doctor.test.ts 只是注释里写了 `~/.pi-bot` 的错误文案），
// 也不做语义分析去精确判定。收窄的目标是「砍掉明显的浪费」，不是「零误收」。
//
// `npm test` 里的 test/empty-home-manifest.test.ts 会复用本文件导出的计算函数做同样的断言，
// 所以清单过期在普通测试里就会变红，不用等到合并点。

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_ROOT = path.resolve(HERE, '..');
export const MANIFEST_REL = 'test/empty-home-files.txt';
export const TEST_FILE_RE = /^test\/[^/\\]+\.test\.ts$/;

// 规则 1：测试文件自身读 home 的文字信号。顺序有意义：靠前的先命中，报错原因更好读。
export const SOURCE_SIGNALS = [
  'os.homedir',
  'homedir(',
  'process.env.HOME',
  "env['HOME']",
  'env["HOME"]',
  'env.HOME',
  "'~/.pi",
  '"~/.pi',
  "'~/.agents",
  'os.userInfo',
  'expandTilde',
];

// 规则 2：调用期会读 HOME 的模块路径片段。测试里只要引用了它们，就必须在空 HOME 下验证。
export const HOME_MODULE_HINTS = [
  'domain/providers',
  'domain/skills',
  'domain/environments',
  'runtime/shell-isolation',
  'runtime/desktop/env',
  'cli/doctor',
  'cli/daemon',
  'cli/logs',
  'cli/rollback-check',
  'cli/upgrade-backup',
  'cli/index',
  'src/server',
  'routes/editor',
];

export const MANIFEST_HEADER = [
  '# 「空 HOME」覆盖清单：`npm run test:empty-home` 只跑这些测试文件。',
  '#',
  '# 由 `node scripts/check-empty-home-manifest.mjs --update` 生成/合并；',
  '# `npm test` 里的 test/empty-home-manifest.test.ts 会守住它与源码一致。',
  '#',
  '# 取舍：多收一个文件只是多花几秒；漏收意味着一个读 HOME 的测试',
  '# 在开发机上绿、CI 上红——那才是真风险。所以宁可多收。',
];

/** test/ 下的全部测试文件（相对仓库根，已排序）。 */
export function listTestFiles(rootDir = DEFAULT_ROOT) {
  const dir = path.join(rootDir, 'test');
  return fs
    .readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.test.ts'))
    .map((entry) => `test/${entry.name}`)
    .sort();
}

/**
 * 从源码计算「需要空 HOME 覆盖」的测试文件。
 * @returns {{ file: string, reason: string }[]} 按 file 排序
 */
export function computeHomeSensitiveTests(rootDir = DEFAULT_ROOT) {
  const results = [];
  for (const file of listTestFiles(rootDir)) {
    const source = fs.readFileSync(path.join(rootDir, file), 'utf8');
    const signal = SOURCE_SIGNALS.find((entry) => source.includes(entry));
    if (signal) {
      results.push({ file, reason: `命中源码信号 \`${signal}\`` });
      continue;
    }
    const hint = HOME_MODULE_HINTS.find((entry) => source.includes(entry));
    if (hint) results.push({ file, reason: `引用读 home 的模块 \`${hint}\`` });
  }
  return results;
}

/** 读清单：忽略空行与 `#` 注释，返回排序去重后的相对路径。 */
export function readManifest(rootDir = DEFAULT_ROOT) {
  const manifestPath = path.join(rootDir, MANIFEST_REL);
  if (!fs.existsSync(manifestPath)) return [];
  const lines = fs.readFileSync(manifestPath, 'utf8').split('\n');
  const entries = [];
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!entries.includes(trimmed)) entries.push(trimmed);
  }
  return entries.sort();
}

export function writeManifest(entries, rootDir = DEFAULT_ROOT) {
  const body = [...new Set(entries)].sort();
  const text = `${[...MANIFEST_HEADER, ...body].join('\n')}\n`;
  fs.writeFileSync(path.join(rootDir, MANIFEST_REL), text, 'utf8');
  return body;
}

/** 校验清单：计算集 ⊆ 清单、清单路径真实存在且形如 test/*.test.ts。 */
export function validateManifest(computed, manifest, rootDir = DEFAULT_ROOT) {
  const problems = [];
  const listed = new Set(manifest);

  const missing = computed.filter((entry) => !listed.has(entry.file));
  if (missing.length > 0) {
    problems.push(
      `清单缺少 ${missing.length} 个文件，请追加到 ${MANIFEST_REL}（或运行 --update）：\n` +
        missing.map((entry) => ` + ${entry.file}（原因：${entry.reason}）`).join('\n'),
    );
  }

  const notTestFile = manifest.filter((file) => !TEST_FILE_RE.test(file));
  if (notTestFile.length > 0) {
    problems.push(
      `清单里有 ${notTestFile.length} 个路径不属于 \`test/*.test.ts\`，请删除：\n` +
        notTestFile.map((file) => ` - ${file}`).join('\n'),
    );
  }

  const missingOnDisk = manifest.filter(
    (file) => TEST_FILE_RE.test(file) && !fs.existsSync(path.join(rootDir, file)),
  );
  if (missingOnDisk.length > 0) {
    problems.push(
      `清单里有 ${missingOnDisk.length} 个文件已不存在，请删除（或运行 --update）：\n` +
        missingOnDisk.map((file) => ` - ${file}`).join('\n'),
    );
  }

  return problems;
}

function main(argv) {
  const rootDir = DEFAULT_ROOT;
  const mode = argv.includes('--update')
    ? 'update'
    : argv.includes('--print')
      ? 'print'
      : argv.includes('--help') || argv.includes('-h')
        ? 'help'
        : 'check';

  if (mode === 'help') {
    console.log(
      [
        '用法: node scripts/check-empty-home-manifest.mjs [--print|--update]',
        '',
        '  （无参数）  校验清单是否覆盖全部读 HOME 的测试文件',
        '  --print     只打印清单路径（每行一个），不校验、不写文件',
        '  --update    把源码计算结果合并写回清单（排序、去重、保留已有行）',
      ].join('\n'),
    );
    return 0;
  }

  if (mode === 'print') {
    for (const file of readManifest(rootDir)) console.log(file);
    return 0;
  }

  const computed = computeHomeSensitiveTests(rootDir);
  const manifest = readManifest(rootDir);

  if (mode === 'update') {
    const onDisk = manifest.filter((file) => !TEST_FILE_RE.test(file) || fs.existsSync(path.join(rootDir, file)));
    const before = new Set(manifest);
    const merged = writeManifest(
      [...onDisk, ...computed.map((entry) => entry.file)],
      rootDir,
    );
    const added = merged.filter((file) => !before.has(file));
    const removed = manifest.filter((file) => !merged.includes(file));
    console.log(
      `check-empty-home-manifest: 写入 ${merged.length} 个文件（新增 ${added.length}，删除 ${removed.length}）`,
    );
    for (const file of added) {
      const reason = computed.find((entry) => entry.file === file)?.reason ?? '';
      console.log(` + ${file}${reason ? `（原因：${reason}）` : ''}`);
    }
    for (const file of removed) console.log(` - ${file}`);
    return 0;
  }

  const problems = validateManifest(computed, manifest, rootDir);
  if (problems.length > 0) {
    for (const problem of problems) console.error(problem);
    return 1;
  }
  console.log(
    `check-empty-home-manifest: ok（清单 ${manifest.length} 个文件，计算集 ${computed.length} 个）`,
  );
  return 0;
}

const invokedDirectly =
  process.argv[1] !== undefined && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (invokedDirectly) {
  process.exitCode = main(process.argv.slice(2));
}
