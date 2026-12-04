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

const WITH_ITEMS = `# CHANGELOG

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

const EMPTY_SHELL = `# CHANGELOG

> 说明段落。

## 未发布

### 更新内容

### 升级须知

### 技术细节

## v0.40.30 — 2026-12-04

### 更新内容

- 已发布的功能
`;

test('unreleasedItemCount 数出「未发布」段里的条目', () => {
  const parts = splitUnreleased(WITH_ITEMS);
  assert.ok(parts);
  assert.equal(unreleasedItemCount(parts.section), 4);
});

test('resetUnreleased 整段删掉「未发布」，保留引用说明与版本段落', () => {
  const out = resetUnreleased(WITH_ITEMS);
  assert.equal(splitUnreleased(out), null, '删完不该还有 `## 未发布`');
  assert.ok(out.includes('## v0.40.30 — 2026-12-04'), '版本段落必须还在');
  assert.ok(out.includes('- 已发布的功能'));
  // 文件头的引用说明逐字保留
  assert.ok(out.startsWith('# CHANGELOG\n\n> 说明段落。\n'));
  // 空行归一：版本段落前正好两个换行
  assert.match(out, /> 说明段落。\n\n## v0\.40\.30/);
});

/**
 * 真正咬住的那个坑：留一个只有三个空 `### ` 标题的壳子，会被
 * `extractAllChangelogText()` 当成一个 `## ` 段落渲染出来 —— 用户在
 * 「关于 → 更新说明」顶部看到「未发布 / 更新内容 / 升级须知 / 技术细节」
 * 五个光秃秃的标题（v0.40.31 实测）。所以这个脚本必须整段删，不许保留空壳。
 */
test('空壳也必须删掉（保留空壳会渲染成五个空标题）', () => {
  const parts = splitUnreleased(EMPTY_SHELL);
  assert.ok(parts, '前置：夹具里确实有一个空的「未发布」段');
  assert.equal(unreleasedItemCount(parts.section), 0, '前置：这个空壳没有条目');

  const out = resetUnreleased(EMPTY_SHELL);
  assert.equal(
    splitUnreleased(out),
    null,
    '空壳同样要删：没有条目不等于可以留着，它照样会被渲染成一串空标题',
  );
  assert.ok(out.includes('## v0.40.30'));
});

test('resetUnreleased 幂等：没有该段时再跑一遍不变', () => {
  const once = resetUnreleased(WITH_ITEMS);
  assert.equal(resetUnreleased(once), once);
});

test('splitUnreleased 在没有「未发布」段时返回 null', () => {
  assert.equal(splitUnreleased('# CHANGELOG\n\n## v1.0.0\n\n- x\n'), null);
});

/**
 * 单元测试里模拟旧行为：直接按旧脚本方式插段落、不清「未发布」，
 * 会产生重复条目；先删掉则不产生。负对照成立才说明这个守卫有用。
 */
test('不清「未发布」会让新旧段落重复（负对照），删掉就不重复', () => {
  const notes = splitUnreleased(WITH_ITEMS)!.section
    .split('\n')
    .filter((line) => !line.startsWith('### ') && !line.startsWith('## '))
    .join('\n')
    .trim();

  // 旧脚本行为：直接插在第一个 `## v` 前，未发布段原样保留
  const idx = WITH_ITEMS.search(/^## v[0-9]/m);
  const naive = `${WITH_ITEMS.slice(0, idx)}## v0.40.31 — 2026-12-05\n\n${notes}\n\n${WITH_ITEMS.slice(idx)}`;
  assert.ok(countDuplicateItems(naive) > 0, '负对照失败：旧行为本应产生重复条目');

  // 新流程：先删「未发布」再插
  const cleaned = resetUnreleased(WITH_ITEMS);
  const idx2 = cleaned.search(/^## v[0-9]/m);
  const fixed = `${cleaned.slice(0, idx2)}## v0.40.31 — 2026-12-05\n\n${notes}\n\n${cleaned.slice(idx2)}`;
  assert.equal(countDuplicateItems(fixed), 0, '删掉后不该还有重复条目');
});

test('仓库里的 CHANGELOG 没有 `## 未发布` 段（发版后不会重复、也不会渲染空标题）', () => {
  const text = fs.readFileSync(path.join(repoRoot, 'CHANGELOG.md'), 'utf8');
  assert.equal(
    splitUnreleased(text),
    null,
    'CHANGELOG.md 里还有 `## 未发布` 段：发版后会与新版段落重复，且会被渲染成一串空标题。' +
      '跑 node scripts/changelog-reset-unreleased.mjs 删掉它。',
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
