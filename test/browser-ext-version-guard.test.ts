/**
 * 扩展版本守卫的纯函数：改了 `tools/browser-extension` 下的运行代码却没 bump `manifest.version` → 要红。
 *
 * 三类必测场景（任务口径）：文档改动不触发、bump 了就通过、只改 README 不触发；另外把
 * `manifest.json` 的权限/命令改动、`sw/`、`content/`、`lib/`、`popup.*`、`content.js` 逐项确认会触发。
 * 真实 git diff 与退出码由 `npm run check:browser-ext-version` 端到端跑（交付回执里有负对照输出）。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

const { isExtensionCodeFile, needsVersionBump } = await import('../scripts/check-browser-ext-version.mjs');

const SW = 'tools/browser-extension/sw/connection.js';
const LIB = 'tools/browser-extension/lib/logic.js';
const CONTENT = 'tools/browser-extension/content/collector.js';
const MANIFEST = 'tools/browser-extension/manifest.json';
const README = 'tools/browser-extension/README.md';

test('needsVersionBump: 只改文档 / 图标 → 不触发', () => {
  const verdict = needsVersionBump({
    changedFiles: [README, 'tools/browser-extension/icons/icon-16.png', 'docs/whatever.md'],
    oldVersion: '0.2.0',
    newVersion: '0.2.0',
  });
  assert.equal(verdict.required, false);
  assert.deepEqual(verdict.codeFiles, []);
  assert.equal(verdict.reason, 'no-code-change');
});

test('needsVersionBump: 改了代码且 bump 了版本 → 通过', () => {
  const verdict = needsVersionBump({
    changedFiles: [SW, README, 'src/runtime/browser-ext-relay.ts'],
    oldVersion: '0.1.0',
    newVersion: '0.2.0',
  });
  assert.equal(verdict.required, false);
  assert.deepEqual(verdict.codeFiles, [SW], '只有扩展运行代码算触发文件（README / 平台侧代码不算）');
  assert.equal(verdict.reason, 'version-bumped');
});

test('needsVersionBump: 改了代码但版本没动 → 要红（只改 README 不触发那半条也在这里）', () => {
  const verdict = needsVersionBump({
    changedFiles: [SW, README],
    oldVersion: '0.1.0',
    newVersion: '0.1.0',
  });
  assert.equal(verdict.required, true);
  assert.deepEqual(verdict.codeFiles, [SW]);
  assert.equal(verdict.reason, 'version-unchanged');
});

test('needsVersionBump: manifest 权限/命令改动同样算代码改动', () => {
  const verdict = needsVersionBump({
    changedFiles: [MANIFEST],
    oldVersion: '0.1.0',
    newVersion: '0.1.0',
  });
  assert.equal(verdict.required, true);
  assert.deepEqual(verdict.codeFiles, [MANIFEST]);
});

test('needsVersionBump: 读不到版本时只跳过判断，不误红', () => {
  const missingBase = needsVersionBump({ changedFiles: [SW], oldVersion: '', newVersion: '0.2.0' });
  assert.equal(missingBase.required, false);
  assert.equal(missingBase.reason, 'version-unreadable');
  const missingHead = needsVersionBump({ changedFiles: [CONTENT], oldVersion: '0.2.0', newVersion: '' });
  assert.equal(missingHead.required, false);
});

test('isExtensionCodeFile: 运行文件逐个命中，文档/平台侧文件不命中', () => {
  for (const file of [
    'tools/browser-extension/sw.js',
    'tools/browser-extension/sw/connection.js',
    'tools/browser-extension/sw/cdp/session.js',
    'tools/browser-extension/content.js',
    'tools/browser-extension/content/console-main.js',
    'tools/browser-extension/lib/logic.js',
    'tools/browser-extension/popup.js',
    'tools/browser-extension/popup.html',
    'tools/browser-extension/popup.css',
    MANIFEST,
    './tools/browser-extension/sw.js',
  ]) {
    assert.equal(isExtensionCodeFile(file), true, `${file} 应算扩展运行代码`);
  }
  for (const file of [
    README,
    'tools/browser-extension/icons/icon-128.png',
    'src/runtime/browser-ext-relay.ts',
    'web/src/features/settings/BrowserPairingCard.tsx',
    'tools/browser-extension',
    '',
  ]) {
    assert.equal(isExtensionCodeFile(file), false, `${file} 不应算扩展运行代码`);
  }
});

test('needsVersionBump: popup.css / content.js / lib 各自单独改也会触发', () => {
  for (const file of ['tools/browser-extension/popup.css', 'tools/browser-extension/content.js', LIB]) {
    const verdict = needsVersionBump({ changedFiles: [file], oldVersion: '0.2.0', newVersion: '0.2.0' });
    assert.equal(verdict.required, true, `${file} 改动没 bump 版本应当报错`);
  }
});
