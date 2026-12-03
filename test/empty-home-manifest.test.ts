/**
 * 「空 HOME」覆盖清单的完整性守卫。
 *
 * `npm run test:empty-home` 只跑 `test/empty-home-files.txt` 里的文件（见
 * `scripts/check-empty-home-manifest.mjs` 顶部注释）。清单是人维护的，所以必须有东西
 * 在**普通 `npm test`** 里替我们盯着它——否则新写的测试悄悄读了 HOME，只要没人想起
 * 去 `--update`，收窄后的门禁就再也抓不到「靠机器状态绿」的问题。
 *
 * 本文件里的断言全部复用守卫脚本 export 的计算函数，不重写一遍规则；
 * 它自己不读 HOME，也不进清单。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  computeHomeSensitiveTests,
  MANIFEST_REL,
  readManifest,
  TEST_FILE_RE,
} from '../scripts/check-empty-home-manifest.mjs';
import { repoRoot } from './helpers/web.js';

const computed = computeHomeSensitiveTests(repoRoot);
const manifest = readManifest(repoRoot);

test('清单覆盖全部「会读 HOME」的测试文件（缺一个就说明清单过期）', () => {
  const listed = new Set(manifest);
  const missing = computed.filter((entry) => !listed.has(entry.file));
  assert.deepEqual(
    missing.map((entry) => `${entry.file}（${entry.reason}）`),
    [],
    `清单缺少 ${missing.length} 个文件，请追加到 ${MANIFEST_REL}（或运行 --update）：\n` +
      missing.map((entry) => ` + ${entry.file}（原因：${entry.reason}）`).join('\n'),
  );
});

test('清单里每个路径都真实存在且形如 test/*.test.ts', () => {
  for (const file of manifest) {
    assert.match(file, TEST_FILE_RE, `清单里的路径必须是 test/*.test.ts：${file}`);
    assert.equal(
      fs.existsSync(path.join(repoRoot, file)),
      true,
      `清单里的文件已不存在，请从 ${MANIFEST_REL} 删除：${file}`,
    );
  }
});

test('清单非空且足够大（防止有人把清单清空当成「优化」）', () => {
  // 2026-12 v0.40.24 树上是三十多个文件；下限取 30 留余量，
  // 但只要有人写 `--update` 之外的手脚（比如整份清空）就会立刻红。
  assert.ok(manifest.length >= 30, `清单只有 ${manifest.length} 个文件，少于下限 30，疑似被清空`);
});
