import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { Hono } from 'hono';

import {
  EMPTY_CHANGELOG_MESSAGE,
  extractAllChangelogText,
  joinChangelogRange,
  mergeChangelogForDisplay,
  MISSING_CHANGELOG_MESSAGE,
} from '../src/contracts/changelog.js';
import { readAllChangelog } from '../src/cli/changelog-notes.js';
import { registerSystemChangelog } from '../src/routes/system-changelog.js';
import { h, importWeb, installSsrDialogPortal, readWebSource, renderUi, repoRoot } from './helpers/web.js';

const SAMPLE_CHANGELOG = [
  '# CHANGELOG',
  '',
  '> 内部说明：发版前写完本段。',
  '',
  '## v1.3.0 — 2026-12-01',
  '',
  '### 更新内容',
  '',
  '- 新增功能 C',
  '',
  '## v1.2.0 — 2026-11-30',
  '',
  '### 更新内容',
  '',
  '- 新增功能 B',
  '',
  '## v1.1.0 — 2026-11-29',
  '',
  '### 更新内容',
  '',
  '- 新增功能 A',
  '',
  '## v1.0.0 — 2026-11-28',
  '',
  '### 更新内容',
  '',
  '- 初始版本',
  '',
].join('\n');

test('extractAllChangelogText / readAllChangelog: 跳过文件头贡献者说明，保留全部版本段落（倒序）', () => {
  const extracted = extractAllChangelogText(SAMPLE_CHANGELOG);
  assert.equal(extracted.includes('# CHANGELOG'), false, '不应把文件头 # CHANGELOG 渲染进卡片');
  assert.equal(extracted.includes('内部说明：发版前写完本段'), false, '不应把内部编写说明暴露给用户');
  assert.ok(extracted.startsWith('## v1.3.0 — 2026-12-01'));
  assert.ok(extracted.includes('## v1.2.0 — 2026-11-30'));
  assert.ok(extracted.includes('## v1.1.0 — 2026-11-29'));
  assert.ok(extracted.includes('## v1.0.0 — 2026-11-28'));

  // 真实仓库 CHANGELOG.md：从最新到最早都能一次取出
  const realAll = readAllChangelog(repoRoot);
  // 「## 未发布」是发版前的在途段落（发版时改名成 `## vX.Y.Z`），它本身就是第一个 `## ` 段落；
  // 有它的时候说明这一版还没发，About 页先展示在途说明、后面的历史版本序列不变。
  assert.ok(
    realAll.startsWith('## v') || realAll.startsWith('## 未发布'),
    '真实仓库 CHANGELOG 应直接从首个版本段落开始',
  );
  assert.ok(realAll.includes('## v0.40.7'), '应包含最新发版');
  assert.ok(realAll.includes('## v0.2.0'), '应包含最早发版供滚动查看');

  // 无 ## 段落时回退原文 trim；文件不存在时返回空串
  assert.equal(extractAllChangelogText('  plain note\n'), 'plain note');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-no-changelog-'));
  try {
    assert.equal(readAllChangelog(tmpDir), '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('mergeChangelogForDisplay: 无更新时展示全部本地版本；有跨版本更新时按版本倒序合并且不重复', () => {
  const localOnly = extractAllChangelogText(
    SAMPLE_CHANGELOG.replace(/## v1\.3\.0[\s\S]*?(?=## v1\.1\.0)/, ''),
  );
  // localOnly 包含 v1.1.0 和 v1.0.0
  const noUpdate = mergeChangelogForDisplay({ localText: localOnly, hasUpdate: false });
  assert.equal(noUpdate.pendingMissing, false);
  assert.ok(noUpdate.text.includes('## v1.1.0'));
  assert.ok(noUpdate.text.includes('## v1.0.0'));

  // 远端跳升多版（1.1.0 -> 1.3.0）：joinChangelogRange 是升序 (1.2.0, 1.3.0)，合并后必须严格倒序且不丢历史
  const ascendingPending = joinChangelogRange(SAMPLE_CHANGELOG, '1.1.0', '1.3.0');
  const merged = mergeChangelogForDisplay({
    localText: localOnly,
    pendingText: ascendingPending,
    hasUpdate: true,
  });
  assert.equal(merged.pendingMissing, false);
  const idx13 = merged.text.indexOf('## v1.3.0');
  const idx12 = merged.text.indexOf('## v1.2.0');
  const idx11 = merged.text.indexOf('## v1.1.0');
  const idx10 = merged.text.indexOf('## v1.0.0');
  assert.ok(idx13 >= 0 && idx12 > idx13 && idx11 > idx12 && idx10 > idx11, '应按 1.3.0 → 1.2.0 → 1.1.0 → 1.0.0 倒序排列');

  // 即使 pending 与 local 有版本重叠也不重复输出同一版本
  const overlap = mergeChangelogForDisplay({
    localText: extractAllChangelogText(SAMPLE_CHANGELOG),
    pendingText: ascendingPending,
    hasUpdate: true,
  });
  assert.equal(overlap.text.split('## v1.3.0').length - 1, 1);
  assert.equal(overlap.text.split('## v1.2.0').length - 1, 1);

  // 分支通道 git log 兜底（无 ## 标题）拼在历史前面
  const branchFallback = mergeChangelogForDisplay({
    localText: localOnly,
    pendingText: 'abc1234 feat: branch commit',
    hasUpdate: true,
  });
  assert.equal(branchFallback.pendingMissing, false);
  assert.ok(branchFallback.text.indexOf('abc1234 feat: branch commit') < branchFallback.text.indexOf('## v1.1.0'));

  // 有新版本但新 tag 没写更新说明时：pendingMissing=true，历史版本仍照常保留
  const missingPending = mergeChangelogForDisplay({
    localText: localOnly,
    pendingText: '',
    hasUpdate: true,
  });
  assert.equal(missingPending.pendingMissing, true);
  assert.ok(missingPending.text.includes('## v1.1.0'));
  assert.ok(missingPending.text.includes('## v1.0.0'));
});

test('GET /api/system/changelog: 返回完整版本说明；读取异常返回 500', async () => {
  const okApp = new Hono();
  registerSystemChangelog(okApp, { provider: () => '## v1.0.0\n\n- ok\n' });
  const okRes = await okApp.request('/api/system/changelog');
  assert.equal(okRes.status, 200);
  const okBody = (await okRes.json()) as { changelogText: string };
  assert.equal(okBody.changelogText, '## v1.0.0\n\n- ok\n');

  const failApp = new Hono();
  registerSystemChangelog(failApp, {
    provider: () => {
      throw new Error('EACCES');
    },
  });
  const failRes = await failApp.request('/api/system/changelog');
  assert.equal(failRes.status, 500);
  const failBody = (await failRes.json()) as { error: string };
  assert.equal(failBody.error, 'EACCES');
});

test('ChangelogDialog & AboutTab: 更新说明收进弹窗，默认不可见、打开后可见，按钮在「检查更新」右边', async () => {
  // Radix Portal 在 SSR 下渲染 null，必须先装直通桩才能断言弹窗本体（见 helpers/web.ts 说明）。
  // 必须在动态 import 任何弹窗模块之前调用。
  installSsrDialogPortal();
  const { ChangelogDialog } = await importWeb<{ ChangelogDialog: React.FC<any> }>(
    'features/settings/about/ChangelogDialog',
  );
  const { AboutTab } = await importWeb<{ AboutTab: React.FC<any> }>('features/settings/AboutTab');

  const multiVersion = extractAllChangelogText(SAMPLE_CHANGELOG);

  // 1. 默认（弹窗没开）：AboutTab 页面上看不到更新说明正文，只剩区块头的「更新说明」入口按钮。
  const aboutHtml = await renderUi(h(AboutTab));
  assert.ok(aboutHtml.includes('data-testid="changelog-open-button"'), '区块头应有「更新说明」按钮');
  assert.equal(aboutHtml.includes('data-testid="changelog-text"'), false, '默认不应内嵌更新说明正文');
  assert.equal(aboutHtml.includes('新增功能'), false, '默认不应在页面上看到任何一条更新内容');
  // 按钮顺序：「检查更新」在左，「更新说明」按钮在它右边。
  const checkIdx = aboutHtml.indexOf('检查更新');
  const changelogBtnIdx = aboutHtml.indexOf('data-testid="changelog-open-button"');
  assert.ok(checkIdx >= 0 && changelogBtnIdx > checkIdx, '「更新说明」按钮应在「检查更新」右边');

  // 2. 弹窗关闭态：即使已备好全文也不渲染正文（这就是上面静态页面看不到正文的原因）。
  const closedHtml = await renderUi(h(ChangelogDialog, { open: false, onOpenChange: () => {}, changelogText: multiVersion }));
  assert.equal(closedHtml.includes('新增功能 C'), false, '弹窗关闭时不应渲染更新内容');

  // 3. 打开态（即点按钮后 setChangelogOpen(true) 的状态）：对话框里能看到更新内容，正文在弹窗内滚动。
  const openHtml = await renderUi(h(ChangelogDialog, { open: true, onOpenChange: () => {}, changelogText: multiVersion, hasUpdate: false }));
  assert.ok(openHtml.includes('data-testid="changelog-dialog"'));
  assert.ok(openHtml.includes('data-testid="changelog-text"'));
  assert.ok(openHtml.includes('新增功能 C'), '打开弹窗应能看到更新内容，期望一条为证');
  assert.match(openHtml, /<h2>v1\.3\.0 — 2026-12-01<\/h2>/);
  assert.match(openHtml, /<h2>v1\.0\.0 — 2026-11-28<\/h2>/);
  assert.ok(openHtml.includes('detail-scrollbar'), '弹窗正文滚动条样式保留');

  // 4. pendingMissing + 历史记录：既提示新版本无新增说明，又不遮挡历史说明
  const pendingMissingHtml = await renderUi(
    h(ChangelogDialog, { open: true, onOpenChange: () => {}, changelogText: multiVersion, hasUpdate: true, pendingMissing: true }),
  );
  assert.ok(pendingMissingHtml.includes('data-testid="changelog-pending-missing"'));
  assert.ok(pendingMissingHtml.includes('data-testid="changelog-text"'));

  // 5. 加载态、失败态、空态（无更新时显示「暂无更新说明」，有更新时显示「该版本没有更新说明」）
  const openProps = { open: true, onOpenChange: () => {} };
  const loadingHtml = await renderUi(h(ChangelogDialog, { ...openProps, loading: true }));
  assert.ok(loadingHtml.includes('data-testid="changelog-loading"'));

  const errorHtml = await renderUi(h(ChangelogDialog, { ...openProps, error: 'HTTP 500', onRetry: () => {} }));
  assert.ok(errorHtml.includes('data-testid="changelog-error"'));
  assert.ok(errorHtml.includes('HTTP 500'));
  assert.ok(errorHtml.includes('重试'));

  const emptyNoUpdateHtml = await renderUi(h(ChangelogDialog, { ...openProps, hasUpdate: false }));
  assert.ok(emptyNoUpdateHtml.includes(EMPTY_CHANGELOG_MESSAGE));

  const emptyHasUpdateHtml = await renderUi(h(ChangelogDialog, { ...openProps, hasUpdate: true }));
  assert.ok(emptyHasUpdateHtml.includes(MISSING_CHANGELOG_MESSAGE));

  // 6. AboutTab 接线：按钮点击打开弹窗、弹窗 open 受控于同一状态，且页面不再内嵌 ChangelogCard。
  const aboutSource = readWebSource('features/settings/AboutTab.tsx');
  assert.match(aboutSource, /data-testid="changelog-open-button"/);
  assert.match(aboutSource, /onClick=\{\(\) => setChangelogOpen\(true\)\}/);
  assert.match(aboutSource, /<ChangelogDialog\s+open=\{changelogOpen\}/);
  assert.match(aboutSource, /onOpenChange=\{setChangelogOpen\}/);
  assert.equal(aboutSource.includes('ChangelogCard'), false, '页面不应再内嵌 ChangelogCard');
  assert.equal(aboutSource.includes("statusKind === 'has-update' || upgrading"), false);
  assert.match(aboutSource, /getSystemChangelog\(\)/);
  assert.match(aboutSource, /mergeChangelogForDisplay\(/);
  assert.equal(aboutSource.includes('有更新时会在下方展示对应版本的更新说明'), false);
});

/**
 * v0.40.31 实测：发版后 CHANGELOG 顶部残留一段只有三个空 `### ` 标题的 `## 未发布`，
 * 原样渲染出去，用户在「关于 → 更新说明」最上面看到
 * 「未发布 / 更新内容 / 升级须知 / 技术细节」五个光秃秃的标题。
 * 这里钉住：展示用文本里不许出现非版本段落。
 */
const WITH_UNRELEASED_SHELL = [
  "## 未发布",
  "",
  "### 更新内容",
  "",
  "### 升级须知",
  "",
  "### 技术细节",
  "",
  "## v1.2.0 — 2026-11-30",
  "",
  "### 更新内容",
  "",
  "- 新增功能 B",
  "",
  "## v1.1.0 — 2026-11-29",
  "",
  "### 更新内容",
  "",
  "- 新增功能 A",
  "",
].join("\n");

test("extractAllChangelogText: 不渲染非版本段落（`## 未发布` 空壳）", () => {
  const extracted = extractAllChangelogText(WITH_UNRELEASED_SHELL);
  assert.equal(extracted.includes("## 未发布"), false, "非版本段落不该出现在展示文本里");
  assert.ok(extracted.startsWith("## v1.2.0"), "第一个渲染出来的应是版本段落");
  assert.ok(extracted.includes("## v1.1.0"));
});

test("mergeChangelogForDisplay: 本地含非版本段落时也不渲染它", () => {
  const merged = mergeChangelogForDisplay({
    localText: WITH_UNRELEASED_SHELL,
    pendingText: "## v1.3.0 — 2026-12-01\n\n### 更新内容\n\n- 新增功能 C\n",
    hasUpdate: true,
  });
  assert.equal(merged.pendingMissing, false);
  assert.equal(merged.text.includes("## 未发布"), false);
  assert.ok(merged.text.startsWith("## v1.3.0"));
  assert.ok(merged.text.includes("## v1.2.0"), "本地历史版本不能被丢掉");
});
