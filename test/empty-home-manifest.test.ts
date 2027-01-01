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
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  computeHomeReadingModules,
  computeHomeSensitiveTests,
  MANIFEST_REL,
  readManifest,
  REQUIRED_HOME_MODULES,
  TEST_FILE_RE,
  validateHomeModuleScan,
  validateManifest,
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

test('扫描逻辑能发现已知读 HOME 的源码模块（扫描坏了要报错，不能安静地算出小清单）', () => {
  // 「读 HOME 的模块」是每次从 src/** 源码动态算的（不是硬编码清单），所以扫描逻辑本身
  // 必须有东西守着：新模块开始读 HOME 会自动拉进相关测试；反过来说，如果扫描哪天傻了，
  // 计算集会无声变小、清单跟着腐坏。这条断言要求它至少覆盖这几个已知读取者。
  const modules = computeHomeReadingModules(repoRoot);
  assert.deepEqual(validateHomeModuleScan(modules), []);
  const found = new Set(modules.map((entry) => entry.file));
  for (const file of REQUIRED_HOME_MODULES) assert.equal(found.has(file), true, `扫描没发现 ${file}`);
  assert.ok(modules.length >= REQUIRED_HOME_MODULES.length);
});

test('清单非空且足够大（防止有人把清单清空当成「优化」）', () => {
  // 2026-12 v0.40.24 树上是三十多个文件；下限取 30 留余量，
  // 但只要有人写 `--update` 之外的手脚（比如整份清空）就会立刻红。
  assert.ok(manifest.length >= 30, `清单只有 ${manifest.length} 个文件，少于下限 30，疑似被清空`);
});

test('支持嵌套 test/<domain>/*.test.ts 并排除 helpers/fixtures', () => {
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-empty-home-nested-'));
  try {
    const write = (rel: string, content: string) => {
      const abs = path.join(fixture, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    };
    const signal = ['os', 'homedir'].join('.');
    write('test/flat.test.ts', `export const x = ${signal}();\n`);
    write('test/domain/nested.test.ts', `export const y = ${signal}();\n`);
    write('test/helpers/skip.test.ts', `export const s = ${signal}();\n`);
    write('test/fixtures/skip.test.ts', `export const f = ${signal}();\n`);

    const found = computeHomeSensitiveTests(fixture).map((entry) => entry.file);
    assert.deepEqual(found, ['test/domain/nested.test.ts', 'test/flat.test.ts']);

    const okProblems = validateManifest(computeHomeSensitiveTests(fixture), found, fixture);
    assert.deepEqual(okProblems, []);

    const badProblems = validateManifest(
      computeHomeSensitiveTests(fixture),
      [...found, 'test/helpers/skip.test.ts', 'test/fixtures/skip.test.ts'],
      fixture,
    );
    assert.equal(badProblems.length, 1);
    assert.match(badProblems[0], /test\/helpers\/skip\.test\.ts/);
    assert.match(badProblems[0], /test\/fixtures\/skip\.test\.ts/);
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
});
