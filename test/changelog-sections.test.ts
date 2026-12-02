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
import { compareSemver, readUpgradeNotesFromText, splitChangelogSections } from '../src/cli/changelog-notes.js';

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

/**
 * Windows 的 `core.autocrlf=true` 检出把每一行都写成 `\r\n`（本仓 CHANGELOG.md 就是 2107 个 CRLF、0 个裸 LF）。
 * `versionFromChangelogHeading` 的 `/^##\s+(.+)$/` 里 `.` 不匹配 `\r`，标题行于是永远匹配不上，段落版本号全变
 * `null` → `readUpgradeNotes()` 返回 `found:false` → 升级说明为空、G-10a 在 Windows 上必红。夹具钉住这条。
 */
test('CRLF 检出也认得出段落：标题行不算多一个 \r，升级说明不为空', () => {
  const lf = [
    '## v1.2.3 — 2026-12-01',
    '',
    '这一版新增了什么。',
    '',
    '### 升级须知',
    '',
    '超过 10 分钟的命令会被杀。',
    '',
    '## v1.2.2 — 2026-11-30',
    '',
    '旧的一行。',
    '',
  ].join('\n');
  const crlf = lf.replace(/\n/g, '\r\n');

  const sections = splitChangelogSections(crlf);
  assert.deepEqual(
    sections.map((section) => section.version),
    ['1.2.3', '1.2.2'],
    'CRLF 下也要切出两段并认出版本号',
  );

  const notes = readUpgradeNotesFromText(crlf, '1.2.3');
  assert.equal(notes.found, true, 'CRLF 的 CHANGELOG 必须能读出本版本段落');
  assert.ok(notes.text.includes('超过 10 分钟的命令会被杀'), `段落正文要完整: ${notes.text}`);
  assert.ok(notes.text.includes('升级须知'));

  // 段落文本按行渲染：行尾不该残留 `\r`（换行在切段前已统一）。
  assert.equal(notes.text.includes('\r'), false, '段落文本里不该有 \r');
  // LF 与 CRLF 读到的是同一份内容。
  assert.deepEqual(readUpgradeNotesFromText(lf, '1.2.3'), notes);
});
