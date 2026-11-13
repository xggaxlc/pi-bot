/**
 * P1：两个记忆提炼器的 user 提示从 `distill-trace.ts` 的数组拼接搬进 `prompts/memory/distill-*-user.md`。
 *
 * 期望值是**搬家之前**的实现对同一组输入的输出（逐字抄进来，不许为了迁就实现改它）：搬家 = 一个字节都不变。
 * 覆盖：任务提炼的「正常容量 / 接近上限 + 主题索引 + 空结论 / 空记忆 + 无轨迹」，私聊提炼的「正常 / 接近上限」。
 *
 * 例外（D228，有意改动）：接近上限那一行原来写死「>= 80%」，现在阈值来自 `CAPACITY_REPLACE_ONLY_PCT`、写成「≥」，
 * 与 `store.ts` 的 `>=` 判定一致。`taskNear` 的期望值因此改了这一处，其余仍逐字是搬家前的输出。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

process.env.PI_BOT_DATA ??= fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-distill-user-'));
process.env.PI_BOT_NO_SERVE = '1';
const { buildDistillMessages, buildDmDistillMessages } = await import('../src/memory/distill-trace.js');

type View = Parameters<typeof buildDistillMessages>[0]['memoryView'];
const view = (used: number, entries: string[], text = '', topics: string[] = []): View =>
  ({ entries, used, limit: 1000, text, topics }) as unknown as View;
const steps = [
  { callId: 'c1', name: 'bash', args: { command: 'ls' }, isError: false, output: 'a' },
  { callId: 'c2', name: 'read', args: { path: 'x' }, isError: true, output: 'err' },
];
const base = { taskTitle: '修 bug', taskSpec: '把 X 修好', taskAnswer: '修好了', botName: 'Dev', botId: 'dev', substantiveSteps: steps, now: 1 };
const win = [
  { role: 'user' as const, text: '记住我用 pnpm' },
  { role: 'assistant' as const, text: '好' },
];

function userText(messages: { content: unknown }[]): string {
  return (messages[1]!.content as { text: string }[])[0]!.text;
}

const EXPECTED: Record<string, string> = {
  taskNormal: '执行 Bot：Dev (dev)\n任务标题：修 bug\n任务要求：\n把 X 修好\n\n工具执行轨迹（共 2 次实质调用，其中报错 1 次）：\n1. [OK] bash(cmd="ls") -> a\n2. [ERROR] read(path="x") -> err\n\n任务最终结论：\n修好了\n\n--- 当前 Bot 记忆（bots/dev/memory/MEMORY.md）---\n当前容量：100/1000 字符（10%）。同主题单条请用 "replace" 合并；同模块积累 ≥2 条细节可优先用 "archive_to_topic" 下沉至主题文件。\n[1] a\n\n[2] b\n\n--- 现有 L3 主题文件索引（topics/*.md，不占 L1 容量）---\n（当前尚无主题文件）\n\n请仅输出一个 JSON 对象（none / add / replace / archive_to_topic）：',
  taskNear: '执行 Bot：Dev (dev)\n任务标题：修 bug\n任务要求：\n把 X 修好\n\n工具执行轨迹（共 2 次实质调用，其中报错 1 次）：\n1. [OK] bash(cmd="ls") -> a\n2. [ERROR] read(path="x") -> err\n\n任务最终结论：\n（无）\n\n--- 当前 Bot 记忆（bots/dev/memory/MEMORY.md）---\n⚠️ 容量已达 900/1000 字符（90% ≥ 80%）：禁止输出 action="add"，仅允许 "none"、"replace" 或 "archive_to_topic"（推荐将同模块多条归档至主题文件释放 L1 空间）。\n[1] a\n\n--- 现有 L3 主题文件索引（topics/*.md，不占 L1 容量）---\n- t.md\n\n请仅输出一个 JSON 对象（none / add / replace / archive_to_topic）：',
  taskEmpty: '执行 Bot：Dev (dev)\n任务标题：修 bug\n任务要求：\n把 X 修好\n\n工具执行轨迹（共 0 次实质调用，其中报错 0 次）：\n\n\n任务最终结论：\n修好了\n\n--- 当前 Bot 记忆（bots/dev/memory/MEMORY.md）---\n当前容量：0/1000 字符（0%）。同主题单条请用 "replace" 合并；同模块积累 ≥2 条细节可优先用 "archive_to_topic" 下沉至主题文件。\n（当前为空）\n\n--- 现有 L3 主题文件索引（topics/*.md，不占 L1 容量）---\n- x.md\n\n请仅输出一个 JSON 对象（none / add / replace / archive_to_topic）：',
  dmNormal: 'Bot：Dev\n触发原因：上下文压缩\n\n## Bot 现有记忆（仅 bot 作用域，按序号引用）\n[1] a\n当前容量：10/1000 字符。\n\n## 这条主对话最近 2 条正文（按时间顺序）\n用户：记住我用 pnpm\nBot：好\n\n请仅输出一个 JSON 对象。',
  dmNear: 'Bot：Dev\n触发原因：上下文重置\n\n## Bot 现有记忆（仅 bot 作用域，按序号引用）\n（空）\n⚠️ 容量已达 900/1000（≥80%）：禁止 add，只能 replace 或不动。\n\n## 这条主对话最近 2 条正文（按时间顺序）\n用户：记住我用 pnpm\nBot：好\n\n请仅输出一个 JSON 对象。',
};

test('任务提炼的 user 提示：搬进 md 之后逐字不变', () => {
  assert.equal(userText(buildDistillMessages({ ...base, memoryView: view(100, ['a', 'b']) }).messages), EXPECTED.taskNormal);
  assert.equal(
    userText(buildDistillMessages({ ...base, memoryView: view(900, ['a'], '<!-- topics -->\n- t.md'), taskAnswer: '' }).messages),
    EXPECTED.taskNear,
  );
  assert.equal(
    userText(buildDistillMessages({ ...base, memoryView: view(0, [], '', ['x.md']), substantiveSteps: [] }).messages),
    EXPECTED.taskEmpty,
  );
});

test('私聊提炼的 user 提示：搬进 md 之后逐字不变', () => {
  const dm = (nearCap: boolean, reason: 'compact' | 'reset', memoryView: View) =>
    userText(buildDmDistillMessages({ botName: 'Dev', reason, memoryView, nearCap, window: win, now: 1 }));
  assert.equal(dm(false, 'compact', view(10, ['a'])), EXPECTED.dmNormal);
  assert.equal(dm(true, 'reset', view(900, [])), EXPECTED.dmNear);
});
