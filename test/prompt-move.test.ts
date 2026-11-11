import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPrompts, renderPrompt, resetPromptCache } from '../src/prompts/render.js';

/**
 * 搬迁表的逐条核对（T-d，`docs/refactor/08-spec-prompt-move.md`）。
 *
 * 分两半：
 *
 *   - **进 system 的段**（§1.1）由 `npm run prompt:snapshot` 逐字守着 —— 那是真正发给模型的字节，快照一致就是
 *     搬对了。这里只钉几条**结构性**约定（标签由谁加、列表由谁拼、末尾换行），避免以后有人把标签也搬进 md。
 *   - **按事件写进对话的文字**（§1.3）快照看不到，等式只能写在这里：期望值是从旧 TS 字面量抄下来的，改期望值就是
 *     改行为，本 PR 内不许动。
 */

const NO_VARIABLE = [
  'kernel/capabilities-header',
  'kernel/conversation',
  'kernel/peers',
  'kernel/recent-work',
  'kernel/send-file',
  'kernel/skills-index',
  'memory/guide',
  'thread/dm',
] as const;

test('名单里的文件都在、剥掉末尾一个换行后非空', () => {
  resetPromptCache();
  assert.doesNotThrow(() => assertPrompts());
});

test('无变量的固定句渲染后没有模板残留，也没有末尾换行', () => {
  for (const name of NO_VARIABLE) {
    const text = renderPrompt(name);
    assert.ok(text.length > 0, `${name} 是空的`);
    assert.ok(!text.includes('{{'), `${name} 里还有 {{`);
    assert.ok(!text.endsWith('\n'), `${name} 的末尾换行没剥干净`);
  }
});

test('memory/guide 不带 <memory-guide> 标签（标签仍由 section() 加）', () => {
  const text = renderPrompt('memory/guide');
  assert.ok(!text.includes('<memory-guide>'));
  assert.ok(!text.includes('</memory-guide>'));
  assert.ok(text.startsWith('记忆有两个作用域'));
});

test('kernel/skills-index 只有一行：技能列表仍由 renderSkill 拼在后面', () => {
  const text = renderPrompt('kernel/skills-index');
  assert.equal(text.split('\n').length, 1);
  assert.equal(text, '可用技能（用 skill_read <name> 读取全文）：');
});

test('kernel/peers 只有句头，名单仍由 TS 用 \\n 接在后面', () => {
  assert.equal(renderPrompt('kernel/peers'), '其他 Bot：');
});
