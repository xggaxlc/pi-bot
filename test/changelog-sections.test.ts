/**
 * `CHANGELOG.md` 的段落结构（D262 的升级须知依赖它）。
 *
 * 事故形状（v0.38.17 待发版时，PR #543 合并后）：#542 / #544 写了一段 `## v0.38.17 — 2026-11-28`，#543 又在它
 * 后面插了一段 `## v0.38.17 — 未发布`。后果有两条，都不报错：
 * 1. `joinChangelogRange()` 按版本号筛段、原样拼接 → 升级须知里同一个版本号出现两次标题，一段还标着「未发布」；
 * 2. `readUpgradeNotesFromText()` 用 `find()` 只取**第一段** → 升级成功后的 `report.notes` 永远看不到第二段的内容。
 *
 * 这两条都不是「多一段也无害」：先发版的人会看到一份自相矛盾的说明，另一个人看到的是半份。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import { compareSemver, splitChangelogSections } from '../src/cli/changelog-notes.js';

const markdown = fs.readFileSync(new URL('../CHANGELOG.md', import.meta.url), 'utf8');

const versions = (): string[] =>
  splitChangelogSections(markdown)
    .map((section) => section.version)
    .filter((version): version is string => version !== null);

test('一个版本只有一段 `## `（重号会让升级须知双份显示、后置 notes 只取第一段）', () => {
  const all = versions();
  assert.ok(all.length > 0, 'CHANGELOG 里至少要有一个带版本号的段');
  const duplicated = [...new Set(all.filter((version, index) => all.indexOf(version) !== index))];
  assert.deepEqual(duplicated, [], `这些版本号出现了不止一段：${duplicated.join(', ')}`);
});

test('版本段按版本号倒序（新的在上，升序会被区间筛选倒着拼出来）', () => {
  const all = versions();
  for (let index = 1; index < all.length; index += 1) {
    const comparison = compareSemver(all[index - 1]!, all[index]!);
    assert.notEqual(comparison, null, `不是严格 semver 的标题混进了版本段：${all[index]}`);
    assert.ok(comparison! > 0, `段落顺序错位：${all[index - 1]} 排在了 ${all[index]} 前面`);
  }
});
