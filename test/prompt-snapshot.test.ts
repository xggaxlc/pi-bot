/**
 * T-a：提示词黄金快照 + 长度预算的门禁（`docs/archive/refactor/08-prompts.md` §4）。
 *
 * 真正的观测逻辑在 `scripts/prompt-snapshot.ts`：它用假 provider（openai-completions）在临时数据目录里跑 5 个
 * 场景，把**实际发给模型的** system（按段）与 tools 归一化后写进 `test/__snapshots__/prompts/*.txt`。
 *
 * 这里只验三件事，都用子进程跑，不污染测试进程：
 *   1. 默认模式（只比对）能绿 —— 也就是「代码里的提示词 == 入库的快照」；
 *   2. 改了提示词却没更新快照 → 退出码 1，且 diff 指名道姓点到那一行；
 *   3. 某个场景的长度超过 `prompts/budget.json` 的上限 → 退出码 1。
 *
 * 2 / 3 都只跑 `assistant-dm` 一个场景（`--only`），单次约 5 秒；全量 5 个场景约 8 秒。
 */
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SCRIPT = path.join(REPO_ROOT, 'scripts/prompt-snapshot.ts');
const SNAPSHOTS = path.join(REPO_ROOT, 'test/__snapshots__/prompts');
const SCENARIOS = ['assistant-dm', 'dev-dm', 'subagent', 'work-order', 'routine'];

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-prompt-snapshot-test-'));

after(() => {
  fs.rmSync(scratch, { recursive: true, force: true });
});

/** 跑一次 CLI，返回退出码与合并输出（失败时把输出贴进断言消息，省得再去翻日志）。 */
function runCli(args: string[]): { status: number | null; output: string } {
  const result = spawnSync(process.execPath, ['--import', 'tsx', SCRIPT, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    timeout: 240_000,
    // 脚本自己会建临时数据目录；这里显式带上测试隔离开关，单文件跑也不会指到生产目录。
    env: { ...process.env, PI_BOT_TEST: '1' },
  });
  const output = `${result.stdout ?? ''}${result.stderr ?? ''}`;
  assert.equal(result.error, undefined, `CLI 没跑起来：${String(result.error)}\n${output}`);
  return { status: result.status, output };
}

test('5 个场景的 system / tools 与入库快照一致，且都在预算内', () => {
  const { status, output } = runCli([]);
  assert.equal(status, 0, output.slice(-4000));
  for (const name of SCENARIOS) {
    assert.match(output, new RegExp(`^${name}\\s+system \\d+ 字符 · tools \\d+ 个 / \\d+ 字符`, 'm'), `${name} 没有打印长度`);
    assert.ok(fs.existsSync(path.join(SNAPSHOTS, `${name}.txt`)), `缺快照文件 ${name}.txt`);
  }
  assert.match(output, /个场景与快照一致，全部在预算内/);
});

test('快照里 `<memory-guide>` 只有一层，刚性规则不写死 `~/.pi-bot`（T-b）', () => {
  for (const name of SCENARIOS) {
    const text = fs.readFileSync(path.join(SNAPSHOTS, `${name}.txt`), 'utf-8');

    // 段边界：`memory-guide` 到下一个段头之前。以前 `section()` 包一层、GUIDE 自带一层，模型看到两层。
    const guide = text.match(/=== system · memory-guide[\s\S]*?\n\n===/)?.[0] ?? '';
    assert.ok(guide, `${name}: 应该有 memory-guide 段`);
    assert.equal((guide.match(/<memory-guide>/g) ?? []).length, 1, `${name}: <memory-guide> 只有一层`);
    assert.equal((guide.match(/<\/memory-guide>/g) ?? []).length, 1, `${name}: </memory-guide> 只有一层`);

    // 数据目录来自 `PATHS.data`，不是写死的 `~/.pi-bot`；归一化后它应该正好是 `<DATA>`。
    assert.ok(!text.includes('~/.pi-bot'), `${name}: 提示词里不该再有 ~/.pi-bot 字面量`);
    assert.match(text, /不要私自修改系统数据目录（`<DATA>` 下/, `${name}: 数据目录来自 PATHS.data`);
  }
});

test('提示词改了但没重新生成快照 → 退出码 1，diff 点到那一行', () => {
  const dir = path.join(scratch, 'stale');
  fs.cpSync(SNAPSHOTS, dir, { recursive: true });
  const file = path.join(dir, 'assistant-dm.txt');
  const original = fs.readFileSync(file, 'utf-8');
  const mutated = original.replace('\n<soul>\n', '\n<soul>\n这一行只存在于快照里\n');
  assert.notEqual(mutated, original, '快照里应当有 <soul> 段可以拿来改');
  fs.writeFileSync(file, mutated);

  const { status, output } = runCli(['--snapshots', dir, '--only', 'assistant-dm']);
  assert.equal(status, 1, output.slice(-4000));
  assert.match(output, /快照和当前提示词不一致/);
  assert.match(output, /这一行只存在于快照里/);
  assert.match(output, /system · soul/);
  assert.match(output, /npm run prompt:snapshot -- --update/);
});

test('场景长度超过 prompts/budget.json 的上限 → 退出码 1', () => {
  const budget = path.join(scratch, 'budget-tight.json');
  fs.writeFileSync(budget, `${JSON.stringify({ scenarios: { 'assistant-dm': 1000 } }, null, 2)}\n`);

  const { status, output } = runCli(['--budget', budget, '--only', 'assistant-dm']);
  assert.equal(status, 1, output.slice(-4000));
  assert.match(output, /超过预算 1000/);
});
