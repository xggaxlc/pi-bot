import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import {
  MAX_FAST_TESTS,
  REPO_ROOT,
  selectAffectedTests,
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
