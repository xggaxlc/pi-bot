import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  resetUnreleased,
  splitUnreleased,
  unreleasedItemCount,
} from '../scripts/changelog-reset-unreleased.mjs';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const SAMPLE = `# CHANGELOG

> 说明段落。

## 未发布

### 更新内容

- 新功能 A
- 新功能 B

### 升级须知

- 要重启

### 技术细节

- 内部细节

## v0.40.30 — 2026-12-04

### 更新内容

- 已发布的功能
`;

test('unreleasedItemCount 数出「未发布」段里的条目', () => {
  const parts = splitUnreleased(SAMPLE);
  assert.ok(parts);
  assert.equal(unreleasedItemCount(parts.section), 4);
});

test('resetUnreleased 清空「未发布」但保留三段骨架与之后的版本段落', () => {
  const out = resetUnreleased(SAMPLE);
  const parts = splitUnreleased(out);
  assert.ok(parts);
  assert.equal(unreleasedItemCount(parts.section), 0, '清空后不该再有条目');
  // 三段标题必须留下，否则下次写 notes 没有落点
  for (const heading of ['### 更新内容', '### 升级须知', '### 技术细节']) {
    assert.ok(parts.section.includes(heading), `缺 ${heading}`);
  }
  // 引用说明与已发布段落逐字不动
  assert.ok(out.startsWith('# CHANGELOG\n\n> 说明段落。\n'));
  assert.ok(out.includes('## v0.40.30 — 2026-12-04'));
  assert.ok(out.includes('- 已发布的功能'));
});

test('resetUnreleased 幂等：已是空壳时再跑一遍不变', () => {
  const once = resetUnreleased(SAMPLE);
  assert.equal(resetUnreleased(once), once);
});

test('splitUnreleased 在没有「未发布」段时返回 null', () => {
  assert.equal(splitUnreleased('# CHANGELOG\n\n## v1.0.0\n\n- x\n'), null);
});

/**
 * 真正咬住的那个 bug：release-prepare.sh 只往第一个 `## v` 前插新段落、从不清理
 * 「未发布」。于是发版后「未发布」里的内容会和新版本段落逐字重复。
 *
 * 这里模拟一次发版：把「未发布」原样搬到新版本标题下（正是旧脚本的行为），
 * 断言「不清理 → 有重复」「清理 → 没重复」。负对照成立才说明这个守卫有用。
 */
test('发版时不清空「未发布」会导致新旧段落重复（负对照），清了就不重复', () => {
  const notes = splitUnreleased(SAMPLE)!.section
    .split('\n')
    .filter((line) => !line.startsWith('### ') && !line.startsWith('## '))
    .join('\n')
    .trim();

  // 旧脚本行为：直接插在第一个 `## v` 前，未发布段原样保留
  const idx = SAMPLE.search(/^## v[0-9]/m);
  const naive = `${SAMPLE.slice(0, idx)}## v0.40.31 — 2026-12-05\n\n${notes}\n\n${SAMPLE.slice(idx)}`;
  const naiveDup = countDuplicateItems(naive);
  assert.ok(naiveDup > 0, '负对照失败：旧行为本应产生重复条目');

  // 新流程：先清空「未发布」再插
  const cleaned = resetUnreleased(SAMPLE);
  const idx2 = cleaned.search(/^## v[0-9]/m);
  const fixed = `${cleaned.slice(0, idx2)}## v0.40.31 — 2026-12-05\n\n${notes}\n\n${cleaned.slice(idx2)}`;
  assert.equal(countDuplicateItems(fixed), 0, '清空后不该还有重复条目');
});

test('仓库里的 CHANGELOG「未发布」段是空的（发版后不会重复）', () => {
  const changelogPath = path.join(repoRoot, 'CHANGELOG.md');
  const parts = splitUnreleased(fs.readFileSync(changelogPath, 'utf8'));
  assert.ok(parts, 'CHANGELOG.md 应该有 `## 未发布` 段');
  assert.equal(
    unreleasedItemCount(parts.section),
    0,
    '「未发布」段还有条目，发版后会与新版本段落重复；跑 node scripts/changelog-reset-unreleased.mjs',
  );
});

/** 统计「未发布」段与它下面第一个版本段里重复出现的条目前缀数。 */
function countDuplicateItems(text) {
  const parts = splitUnreleased(text);
  if (!parts) return 0;
  const key = (line) => line.replace(/^- /, '').slice(0, 40);
  const unreleased = new Set(
    parts.section.split('\n').filter((l) => l.startsWith('- ')).map(key),
  );
  const published = parts.after
    .split('\n')
    .filter((l) => l.startsWith('- '))
    .map(key);
  return published.filter((k) => unreleased.has(k)).length;
}
