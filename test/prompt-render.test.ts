import assert from 'node:assert/strict';
import test from 'node:test';
import { assertPrompts, renderPrompt, renderTemplate, resetPromptCache } from '../src/prompts/render.js';

/**
 * `src/prompts/render.ts` 的门禁（T-d，`docs/archive/refactor/08-spec-prompt-move.md` §2）。
 *
 * 夹具用**内联字符串**走 `renderTemplate`：模板语义要能单独锁住，不能靠「现在恰好没有哪个 md 用到 `{{#if}}`」
 * 来蒙混。真文件（末尾换行、点路径取值）在 `prompt-templates.test.ts` 里按搬迁表逐条对，那边随 manifest 一起长。
 */

// -----------------------------------------------------------------------------
// 1. {{a.b}} 替换
// -----------------------------------------------------------------------------

test('renderTemplate 按点路径取值', () => {
  assert.equal(renderTemplate('t', '当前工作目录：{{paths.cwd}}', { paths: { cwd: '/repo' } }), '当前工作目录：/repo');
  assert.equal(
    renderTemplate('t', '{{bot.name}}（id: {{bot.id}}）', { bot: { name: '豆见', id: 'bot-1' } }),
    '豆见（id: bot-1）',
  );
});

test('renderTemplate 缺变量抛错，不当假值', () => {
  assert.throws(() => renderTemplate('t', '{{a.b}}', {}), /prompt t: missing \{\{a\.b\}\}/);
  assert.throws(() => renderTemplate('t', '{{a}}', { a: undefined as never }), /prompt t: missing \{\{a\}\}/);
  assert.throws(() => renderTemplate('t', '{{a.b.c}}', { a: { b: {} } }), /prompt t: missing \{\{a\.b\.c\}\}/);
});

test('renderTemplate 的 0 为真并渲染成 0，空串渲染成空', () => {
  assert.equal(renderTemplate('t', '委派深度 {{task.depth}}', { task: { depth: 0 } }), '委派深度 0');
  assert.equal(renderTemplate('t', '值：[{{x}}]', { x: '' }), '值：[]');
  assert.equal(renderTemplate('t', '值：{{x}}', { x: false }), '值：false');
});

test('renderTemplate 只收 string / number / boolean', () => {
  assert.throws(() => renderTemplate('t', '{{a}}', { a: { b: 'c' } as never }), /必须是 string \/ number \/ boolean/);
});

test('renderTemplate 单次替换：代入的正文里的 {{ 不再扫描', () => {
  // 用户正文 / 工具返回里带 `{{` 是常事（模板文档、mcp 名单里也有），二次扫描会吃掉一个变量名。
  const vars = { spec: '把 {{run.title}} 当字面量读，别展开' };
  assert.equal(renderTemplate('t', '正文：{{spec}}', vars), '正文：把 {{run.title}} 当字面量读，别展开');
  // 真缺的变量不会因为上一条代入过就不再报。
  assert.throws(() => renderTemplate('t', '{{spec}}\n{{run.title}}', vars), /missing \{\{run\.title\}\}/);
});

test('renderTemplate 拒绝不认识的模板标记', () => {
  assert.throws(() => renderTemplate('t', '{{a b}}', { a: 'x' }), /不认识的模板标记/);
  assert.throws(() => renderTemplate('t', '{{#unless a}}', { a: 'x' }), /不认识的模板标记/);
});

// -----------------------------------------------------------------------------
// 2. {{#if}} … {{/if}}
// -----------------------------------------------------------------------------

test('renderTemplate 的 {{#if}} 真时原样留下中间字节，假时整段丢掉', () => {
  const template = 'A\n{{#if yes}}\nB1\n\nB2\n{{/if}}\nC';
  assert.equal(renderTemplate('t', template, { yes: true }), 'A\nB1\n\nB2\nC');
  assert.equal(renderTemplate('t', template, { yes: false }), 'A\nC');
  // 假值只有 '' 和 false。
  assert.equal(renderTemplate('t', template, { yes: '' }), 'A\nC');
  // 0 为真。
  assert.equal(renderTemplate('t', template, { yes: 0 }), 'A\nB1\n\nB2\nC');
});

test('renderTemplate 的 {{#if}} 条件缺变量也抛错', () => {
  assert.throws(() => renderTemplate('t', '{{#if a.b}}\nx\n{{/if}}', {}), /missing \{\{a\.b\}\}/);
});

test('renderTemplate 的 {{#if}} 必须独占一行、不嵌套、要配对', () => {
  assert.throws(() => renderTemplate('t', '前缀 {{#if a}}\nx\n{{/if}}', { a: true }), /必须独占一行/);
  assert.throws(() => renderTemplate('t', '{{#if a}}\n{{#if b}}\nx\n{{/if}}\n{{/if}}', { a: true, b: true }), /不支持嵌套/);
  assert.throws(() => renderTemplate('t', '{{#if a}}\nx', { a: true }), /没有配对的/);
  assert.throws(() => renderTemplate('t', 'x\n{{/if}}', {}), /多了一个/);
});

// -----------------------------------------------------------------------------
// 3. renderPrompt / assertPrompts（名单与包根）
// -----------------------------------------------------------------------------

test('assertPrompts 在名单为空时通过', () => {
  resetPromptCache();
  assert.doesNotThrow(() => assertPrompts());
});

test('renderPrompt 不认名单外的名字（不做磁盘兜底）', () => {
  resetPromptCache();
  assert.throws(() => renderPrompt('kernel/does-not-exist'), /prompts\/manifest\.ts 里没有这个名字/);
  assert.throws(() => renderPrompt('没有斜杠'), /prompts\/manifest\.ts 里没有这个名字/);
});

// -----------------------------------------------------------------------------
// 4. 换行：CRLF 检出与 LF 检出必须渲染出同一份字节
// -----------------------------------------------------------------------------

test('renderTemplate 统一换行：CRLF 夹具与 LF 夹具同字节，不漏 \r', () => {
  // 夹具是内联字符串、不读文件：这条在 LF 检出与 CRLF 检出（core.autocrlf=true）下跑的是同一份断言。
  const lf = renderTemplate('t', 'A\nB\n{{x}}\n\nC\n', { x: 'X' });
  const crlf = renderTemplate('t', 'A\r\nB\r\n{{x}}\r\n\r\nC\r\n', { x: 'X' });
  assert.equal(crlf, lf, 'CRLF 输入不能把 \r 漏进渲染结果');
  assert.ok(!crlf.includes('\r'));
  assert.equal(crlf, 'A\nB\nX\n\nC\n');

  // 裸 CR（老式 Mac 换行）走同一条规则。
  assert.equal(renderTemplate('t', 'A\rB', {}), 'A\nB');

  // `{{#if}}` 的独占行判定发生在归一之后：CRLF 夹具里的 `{{#if yes}}` 必须仍然被认出来（真 / 假两条都走）。
  const conditional = 'A\r\n{{#if yes}}\r\nB\r\n{{/if}}\r\nC';
  assert.equal(renderTemplate('t', conditional, { yes: true }), 'A\nB\nC');
  assert.equal(renderTemplate('t', conditional, { yes: false }), 'A\nC');
});
