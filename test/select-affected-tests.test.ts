import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  listTestFiles,
  MAX_FAST_TESTS,
  REPO_ROOT,
  selectAffectedTests,
  TEST_FILE_RE,
} from '../scripts/select-affected-tests.mjs';

const tempDirs: string[] = [];

function makeFixtureRepo(files: Record<string, string>): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-select-tests-'));
  tempDirs.push(dir);
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  return dir;
}

after(() => {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('selectAffectedTests：纯文档改动返回 mode=docs 且跳过测试', () => {
  const res = selectAffectedTests(['README.md', 'docs/guide.md', 'CHANGELOG.md'], REPO_ROOT, {
    allowFull: false,
  });
  assert.equal(res.mode, 'docs');
  assert.deepEqual(res.tests, []);
});

test('selectAffectedTests：路径边界反向引用匹配，不误伤包含相似子串的测试', () => {
  const fixture = makeFixtureRepo({
    'test/alpha.test.ts': "import { openDb } from '../src/db.js';\n",
    'test/feedback.test.ts': "const feature = 'user feedback loop';\n",
    'test/chat-panel.test.ts': "const ui = importWeb('features/chat/ChatArea');\n",
    'test/unrelated.test.ts': "const note = 'hello world';\n",
  });

  const dbSel = selectAffectedTests(['src/db.ts'], fixture, { allowFull: false });
  assert.equal(dbSel.mode, 'subset');
  assert.deepEqual(dbSel.tests, ['test/alpha.test.ts']);

  const webSel = selectAffectedTests(['web/src/features/chat/ChatArea.tsx'], fixture, { allowFull: false });
  assert.equal(webSel.mode, 'subset');
  assert.deepEqual(webSel.tests, ['test/chat-panel.test.ts']);
});

test('selectAffectedTests：热点文件默认不回退全量，仅在 allowFull=true 时全量', () => {
  const schemaSel = selectAffectedTests(['src/db/schema.ts'], REPO_ROOT, { allowFull: false });
  assert.equal(schemaSel.mode, 'subset');
  assert.ok(schemaSel.tests.includes('test/db-schema-version.test.ts'));
  assert.ok(schemaSel.tests.length <= MAX_FAST_TESTS);

  const promptSel = selectAffectedTests(['prompts/tools/bash.md'], REPO_ROOT, { allowFull: false });
  assert.equal(promptSel.mode, 'subset');
  for (const gate of [
    'test/prompt-move.test.ts',
    'test/prompt-dedup.test.ts',
    'test/prompt-terms.test.ts',
    'test/tool-description-norm.test.ts',
    'test/prompt-resident-tools.test.ts',
    'test/prompt-snapshot.test.ts',
  ]) {
    assert.ok(promptSel.tests.includes(gate), `missing prompt gate ${gate}`);
  }

  const pkgSel = selectAffectedTests(['package.json'], REPO_ROOT, { allowFull: false });
  assert.notEqual(pkgSel.mode, 'full');

  const fullSel = selectAffectedTests(['src/db.ts'], REPO_ROOT, { allowFull: true });
  assert.equal(fullSel.mode, 'full');
  assert.deepEqual(fullSel.tests, []);
});

test('selectAffectedTests：超过 maxTests 时优先保留直接改动的测试并标记 truncated', () => {
  const fixture = makeFixtureRepo({
    'test/edited.test.ts': "const ok = true;\n",
    'test/r1.test.ts': "import { x } from '../src/shared/core.js';\n",
    'test/r2.test.ts': "import { y } from '../src/shared/core.js';\n",
    'test/r3.test.ts': "import { z } from '../src/shared/core.js';\n",
  });

  const sel = selectAffectedTests(['test/edited.test.ts', 'src/shared/core.ts'], fixture, {
    allowFull: false,
    maxTests: 2,
  });
  assert.equal(sel.mode, 'subset');
  assert.equal(sel.truncated, true);
  assert.equal(sel.totalMatched, 4);
  assert.equal(sel.tests.length, 2);
  assert.ok(sel.tests.includes('test/edited.test.ts'));
});

test('selectAffectedTests：未匹配到相关测试时默认返回 mode=none，allowFull=true 返回 mode=full', () => {
  const fixture = makeFixtureRepo({
    'test/alpha.test.ts': "const x = 1;\n",
  });

  const noneSel = selectAffectedTests(['src/brand-new-isolated-module.ts'], fixture, { allowFull: false });
  assert.equal(noneSel.mode, 'none');
  assert.deepEqual(noneSel.tests, []);

  const fullSel = selectAffectedTests(['src/brand-new-isolated-module.ts'], fixture, { allowFull: true });
  assert.equal(fullSel.mode, 'full');
});

test('selectAffectedTests：PI_CHECK_FULL=1 对非热点源码文件同样回退全量', () => {
  const prev = process.env.PI_CHECK_FULL;
  try {
    process.env.PI_CHECK_FULL = '1';
    const full = selectAffectedTests(['src/scheduler.ts'], REPO_ROOT);
    assert.equal(full.mode, 'full');
    assert.deepEqual(full.tests, []);

    const fullViaCli = selectAffectedTests(['src/scheduler.ts'], REPO_ROOT, { allowFull: true });
    assert.equal(fullViaCli.mode, 'full');
    assert.deepEqual(fullViaCli.tests, []);
  } finally {
    if (prev === undefined) delete process.env.PI_CHECK_FULL;
    else process.env.PI_CHECK_FULL = prev;
  }

  // 关掉开关后同一非热点文件必须回到子集选择，证明 full 确由逃生口触发
  const subset = selectAffectedTests(['src/scheduler.ts'], REPO_ROOT, { allowFull: false });
  assert.equal(subset.mode, 'subset');
  assert.ok(subset.tests.length > 0);
});

test('selectAffectedTests：test/helpers 公共文件被引用时选中引用它的测试', () => {
  const fixture = makeFixtureRepo({
    'test/helpers/shared.ts': 'export const shared = 1;\n',
    'test/uses-helper.test.ts': "import { shared } from './helpers/shared.js';\n",
    'test/unrelated.test.ts': "const x = 1;\n",
  });

  const sel = selectAffectedTests(['test/helpers/shared.ts'], fixture, { allowFull: false });
  assert.equal(sel.mode, 'subset');
  assert.ok(sel.tests.includes('test/uses-helper.test.ts'), '应选中引用 helpers 的测试');
  assert.ok(!sel.tests.includes('test/unrelated.test.ts'), '不应选中未引用 helpers 的测试');
});

test('selectAffectedTests：真实仓库 test/helpers 公共文件不再 mode=none（反向引用 ./helpers/x.js）', () => {
  // 用大上限避开 25 个截断，断言确切的引用方被选中
  const hermetic = selectAffectedTests(['test/helpers/hermetic-models.ts'], REPO_ROOT, {
    allowFull: false,
    maxTests: 1000,
  });
  assert.equal(hermetic.mode, 'subset');
  assert.ok(hermetic.tests.includes('test/acp-first-class.test.ts'));

  const ledger = selectAffectedTests(['test/helpers/workitems-ledger.ts'], REPO_ROOT, {
    allowFull: false,
    maxTests: 1000,
  });
  assert.equal(ledger.mode, 'subset');
  assert.ok(ledger.tests.includes('test/db-workitems.test.ts'));
});

test('selectAffectedTests：改 prompts/**/*.md 会选中 prompt-snapshot', () => {
  const sel = selectAffectedTests(['prompts/tools/bash.md'], REPO_ROOT, { allowFull: false });
  assert.equal(sel.mode, 'subset');
  assert.ok(sel.tests.includes('test/prompt-snapshot.test.ts'));
});

test('selectAffectedTests：反向引用覆盖 scripts/、kernel-plugins/、tools/，且路径片段精确匹配 .mjs/.js', () => {
  const fixture = makeFixtureRepo({
    'test/tier-runner.test.ts': "import { parseArgs } from '../scripts/run-test-tier.mjs';\n",
    'test/plugin-svc.test.ts': "const svc = await import('../kernel-plugins/feishu/server/service.js');\n",
    'test/cmds.test.ts': "const src = readFileSync('../tools/browser-extension/sw/commands.js', 'utf8');\n",
    'test/word-only.test.ts': "const note = 'run-test-tier commands state service';\n",
  });

  const runTier = selectAffectedTests(['scripts/run-test-tier.mjs'], fixture, { allowFull: false });
  assert.equal(runTier.mode, 'subset');
  assert.ok(runTier.tests.includes('test/tier-runner.test.ts'));
  assert.ok(!runTier.tests.includes('test/word-only.test.ts'), '纯文本提到词干不算引用');

  const plugin = selectAffectedTests(['kernel-plugins/feishu/server/service.ts'], fixture, { allowFull: false });
  assert.ok(plugin.tests.includes('test/plugin-svc.test.ts'));

  const cmds = selectAffectedTests(['tools/browser-extension/sw/commands.js'], fixture, { allowFull: false });
  assert.ok(cmds.tests.includes('test/cmds.test.ts'));
});

test('selectAffectedTests：泛 basename（index/service/state/utils 等）禁止裸词主干匹配测试文件名', () => {
  const fixture = makeFixtureRepo({
    'test/receipt-state-machine.test.ts': "const s = 'receipt state machine';\n",
    'test/mg-memory-service.test.ts': "const s = 'memory service';\n",
    'test/dm-topics-index.test.ts': "const s = 'dm topics index';\n",
    'test/utils-helper.test.ts': "const s = 'utils helper';\n",
  });

  for (const genericFile of [
    'tools/browser-extension/sw/state.js',
    'kernel-plugins/feishu/server/service.ts',
    'kernel-plugins/feishu/index.ts',
    'src/runtime/work/utils.ts',
  ]) {
    const sel = selectAffectedTests([genericFile], fixture, { allowFull: false });
    assert.equal(sel.mode, 'none', `${genericFile} 无引用方时不应靠泛 basename 误选测试`);
    assert.deepEqual(sel.tests, []);
  }

  // src 下非泛 basename 仍保留文件名主干匹配
  const stemSel = selectAffectedTests(['src/runtime/custom-scheduler.ts'], fixture, { allowFull: false });
  assert.equal(stemSel.mode, 'none');
  const namedFixture = makeFixtureRepo({
    'test/custom-scheduler.test.ts': "export {};\n",
  });
  const namedSel = selectAffectedTests(['src/runtime/custom-scheduler.ts'], namedFixture, { allowFull: false });
  assert.deepEqual(namedSel.tests, ['test/custom-scheduler.test.ts']);
});

test('selectAffectedTests：真实仓库实测漏选/误选样本的确定性断言', () => {
  const allTests = new Set(
    fs.readdirSync(path.join(REPO_ROOT, 'test'))
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => `test/${f}`),
  );
  const run = (files: string[]) => {
    const sel = selectAffectedTests(files, REPO_ROOT, { allowFull: false, maxTests: 1000 });
    assert.equal(sel.mode, 'subset', `${files.join(',')} 应选出子集`);
    for (const t of sel.tests) assert.ok(allTests.has(t), `选出的 ${t} 必须真实存在`);
    return sel.tests;
  };

  // 1. tools/browser-extension/sw/commands.js → 选中扩展测试（含新增 browser-ext-hover）
  const commands = run(['tools/browser-extension/sw/commands.js']);
  assert.ok(commands.some((t) => t.startsWith('test/browser-ext-')), 'commands.js 应选中 browser-ext-* 测试');
  assert.ok(commands.includes('test/browser-ext-hover.test.ts'));
  assert.ok(!commands.includes('test/receipt-state-exhaustive.test.ts'));

  // 2. tools/browser-extension/sw/state.js → 选中 browser-ext-*，不含 receipt-state-*，且默认 25 上限内不被截掉
  const stateUnlimited = run(['tools/browser-extension/sw/state.js']);
  assert.ok(stateUnlimited.some((t) => t.startsWith('test/browser-ext-')), 'state.js 应选中 browser-ext-* 测试');
  assert.ok(!stateUnlimited.some((t) => t.includes('receipt-state')), `不应误选 receipt-state-*：${stateUnlimited.join(',')}`);
  const stateDefault = selectAffectedTests(['tools/browser-extension/sw/state.js'], REPO_ROOT, { allowFull: false });
  assert.ok(stateDefault.tests.some((t) => t.startsWith('test/browser-ext-')), '默认 maxTests 截断后仍保留 browser-ext 测试');
  assert.ok(!stateDefault.tests.some((t) => t.includes('receipt-state')));

  // 3. kernel-plugins/feishu/server/service.ts → 含 feishu 测试（含直接引用 service.js 的 feishu-bind-race），不含 mg-memory-service / desktop-service
  const feishuService = run(['kernel-plugins/feishu/server/service.ts']);
  assert.ok(feishuService.some((t) => t.includes('feishu')), `应含 feishu 测试：${feishuService.join(',')}`);
  assert.ok(feishuService.includes('test/feishu-bind-race.test.ts'));
  assert.ok(!feishuService.includes('test/mg-memory-service.test.ts'));
  assert.ok(!feishuService.includes('test/desktop-service-and-routes.test.ts'));


  // 本地 check:fast 默认预算下不应被慢测试（如 feishu-binding-e2e ~156s）挤满而丢掉快测试
  const slowSet = new Set(
    (JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'scripts/test-tiers.json'), 'utf8')) as { slow: string[] }).slow,
  );
  const feishuDefault = selectAffectedTests(['kernel-plugins/feishu/server/service.ts'], REPO_ROOT, { allowFull: false });
  assert.ok(feishuDefault.tests.some((t) => t.includes('feishu')));
  assert.ok(!feishuDefault.tests.includes('test/mg-memory-service.test.ts'));
  assert.ok(!feishuDefault.tests.includes('test/dm-topics-index.test.ts'));
  // 全部 feishu 快测试必须在默认 25 个名额内全部保留（不被慢测试挤掉）；富余名额补相关慢测试而不是无关测试
  const allFastFeishu = [...allTests].filter((t) => t.includes('feishu') && !slowSet.has(t));
  for (const t of allFastFeishu) {
    assert.ok(feishuDefault.tests.includes(t), `默认上限内必须保留 feishu 快测试 ${t}`);
  }
  for (const t of feishuDefault.tests.filter((x) => slowSet.has(x))) {
    assert.ok(t.includes('feishu'), `补入的慢测试也必须属于 feishu 域：${t}`);
  }

  // 4. kernel-plugins/feishu/index.ts → 含 feishu 测试，不含 dm-topics-index
  const feishuIndex = run(['kernel-plugins/feishu/index.ts']);
  assert.ok(feishuIndex.some((t) => t.includes('feishu')), `feishu/index.ts 应含 feishu 测试：${feishuIndex.join(',')}`);
  assert.ok(!feishuIndex.includes('test/dm-topics-index.test.ts'), '不应误选 dm-topics-index');

  // 5. kernel-plugins/app-skins/index.ts → 含主题/皮肤测试，不误伤无关 index 测试
  const appSkins = run(['kernel-plugins/app-skins/index.ts']);
  for (const expected of [
    'test/app-skins-segmented-scope.test.ts',
    'test/web-theme.test.ts',
    'test/theme-cross-tab-and-prefs.test.ts',
  ]) {
    assert.ok(appSkins.includes(expected), `app-skins 改动应选中 ${expected}`);
  }
  assert.ok(!appSkins.includes('test/dm-topics-index.test.ts'));

  // 6. scripts/run-test-tier.mjs → 含 test-tier-lib.test.ts；核心测试基建脚本各有对应测试
  assert.ok(run(['scripts/run-test-tier.mjs']).includes('test/test-tier-lib.test.ts'));
  assert.ok(run(['scripts/test-pool.mjs']).includes('test/test-pool.test.ts'));
  assert.ok(run(['scripts/test-tier-lib.mjs']).includes('test/test-tier-lib.test.ts'));
  assert.ok(run(['scripts/select-affected-tests.mjs']).includes('test/select-affected-tests.test.ts'));
  assert.ok(run(['scripts/check-fast.mjs']).includes('test/check-fast-invocation.test.ts'));
  assert.ok(run(['scripts/run-full-tests.mjs']).includes('test/test-tier-lib.test.ts'));
});

test('selectAffectedTests：对真实仓库代表性改动文件跑选择器均不抛异常且返回真实存在的测试路径', () => {
  const allTests = new Set(
    fs.readdirSync(path.join(REPO_ROOT, 'test'))
      .filter((f) => f.endsWith('.test.ts'))
      .map((f) => `test/${f}`),
  );
  const samples = [
    'src/config.ts',
    'src/db.ts',
    'src/runtime/scheduler.ts',
    'src/memory/service.ts',
    'src/runtime/swarm/service.ts',
    'src/plugins/index.ts',
    'web/src/main.tsx',
    'web/src/store/state.ts',
    'web/src/features/chat/ChatArea.tsx',
    'test/helpers/hermetic-models.ts',
    'prompts/tools/bash.md',
    'tools/browser-extension/manifest.json',
    'tools/browser-extension/lib/logic.js',
    'tools/browser-extension/content/collector.js',
    'kernel-plugins/desktop/index.ts',
    'kernel-plugins/perf-metrics/index.ts',
    'scripts/precommit-check.sh',
    'scripts/check-arch.mjs',
    'scripts/update-test-timings.mjs',
    '.githooks/pre-commit',
    'tsconfig.json',
  ];
  for (const sample of samples) {
    const sel = selectAffectedTests([sample], REPO_ROOT, { allowFull: false });
    assert.ok(['subset', 'none'].includes(sel.mode), `${sample} 不应回退全量`);
    assert.ok(sel.tests.length <= MAX_FAST_TESTS);
    for (const t of sel.tests) assert.ok(allTests.has(t), `${sample} 选中了不存在的 ${t}`);
  }
});

test('selectAffectedTests：支持嵌套 test/<domain>/*.test.ts，跳过 helpers/fixtures 并按 POSIX 排序', () => {
  const fixture = makeFixtureRepo({
    'test/root-a.test.ts': "export const a = 1;\n",
    'test/db/schema-check.test.ts': "import { x } from '../../src/db/table.js';\n",
    'test/runtime/acp/watchdog.test.ts': "import { shared } from '../../helpers/shared.js';\n",
    'test/browser-ext/hover.test.ts': "export const h = 1;\n",
    'test/helpers/helper.test.ts': "import { x } from '../src/db/table.js';\n",
    'test/fixtures/fixture.test.ts': "import { x } from '../src/db/table.js';\n",
    'test/__snapshots__/snap.test.ts': "export const s = 1;\n",
    'test/nested/node_modules/pkg/ignored.test.ts': "export const n = 1;\n",
    'test/helpers/shared.ts': "export const shared = 1;\n",
    'test/check-arch.test.ts': "export const arch = 1;\n",
  });

  assert.deepEqual(listTestFiles(fixture), [
    'test/browser-ext/hover.test.ts',
    'test/check-arch.test.ts',
    'test/db/schema-check.test.ts',
    'test/root-a.test.ts',
    'test/runtime/acp/watchdog.test.ts',
  ]);

  assert.equal(TEST_FILE_RE.test('test/root-a.test.ts'), true);
  assert.equal(TEST_FILE_RE.test('test/db/schema-check.test.ts'), true);
  assert.equal(TEST_FILE_RE.test('test/runtime/acp/watchdog.test.ts'), true);
  assert.equal(TEST_FILE_RE.test('test/helpers/helper.test.ts'), false);
  assert.equal(TEST_FILE_RE.test('test/fixtures/fixture.test.ts'), false);
  assert.equal(TEST_FILE_RE.test('test/__snapshots__/snap.test.ts'), false);
  assert.equal(TEST_FILE_RE.test('test/../root-a.test.ts'), false);
  assert.equal(TEST_FILE_RE.test('test/db\\schema-check.test.ts'), false);

  const direct = selectAffectedTests(['test/db/schema-check.test.ts'], fixture, { allowFull: false });
  assert.deepEqual(direct.tests, ['test/db/schema-check.test.ts']);

  const reverseSrc = selectAffectedTests(['src/db/table.ts'], fixture, { allowFull: false });
  assert.deepEqual(reverseSrc.tests, ['test/db/schema-check.test.ts']);

  const reverseHelper = selectAffectedTests(['test/helpers/shared.ts'], fixture, { allowFull: false });
  assert.deepEqual(reverseHelper.tests, ['test/runtime/acp/watchdog.test.ts']);

  const browserExt = selectAffectedTests(['tools/browser-extension/sw/nav.js'], fixture, { allowFull: false });
  assert.deepEqual(browserExt.tests, ['test/browser-ext/hover.test.ts']);

  const archModule = selectAffectedTests(['scripts/arch/aliases.mjs'], fixture, { allowFull: false });
  assert.deepEqual(archModule.tests, ['test/check-arch.test.ts']);
});
