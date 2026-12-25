/**
 * CJK 强调语法（remark-cjk-friendly）回归测试。
 *
 * 走项目真实的 `loadMarkdownRuntime().remarkPlugins` 与三大共用渲染器
 * （`MessageRenderer`、`InlineMarkdown`、`DecisionMarkdown`），不在测试里另拼插件列表。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { loadMarkdownRuntime } = await importWeb<{
  loadMarkdownRuntime: () => Promise<{
    ReactMarkdown: any;
    remarkPlugins: any[];
  }>;
}>('lib/markdownRuntime');

const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');
const { InlineMarkdown } = await importWeb<{ InlineMarkdown: any }>('components/InlineMarkdown');
const { DecisionMarkdown } = await importWeb<{ DecisionMarkdown: any }>('features/board/decision/DecisionMarkdown');

async function renderWithRealPlugins(markdown: string): Promise<string> {
  const { ReactMarkdown, remarkPlugins } = await loadMarkdownRuntime();
  return renderUi(h(ReactMarkdown, { remarkPlugins }, markdown));
}

test('remarkPlugins 真实配置：修复中文标点收尾紧接文字的粗体与斜体', async () => {
  const cases: Array<[string, string, string]> = [
    [
      '句号收尾粗体紧接中文',
      '**已经派给 Gemini 了，互不影响。**它在单独的目录里改',
      '<p><strong>已经派给 Gemini 了，互不影响。</strong>它在单独的目录里改</p>',
    ],
    ['省略号加句号收尾粗体', '**…。**它', '<p><strong>…。</strong>它</p>'],
    ['中文弯引号包裹粗体', '比如**“修回滚”**这种', '<p>比如<strong>“修回滚”</strong>这种</p>'],
    ['粗体内嵌行内代码', '用**`swarm`**来做', '<p>用<strong><code>swarm</code></strong>来做</p>'],
    [
      '表格单元格内粗体紧接中文',
      '| col |\n| --- |\n| **好。**它 |',
      '<table><thead><tr><th>col</th></tr></thead><tbody><tr><td><strong>好。</strong>它</td></tr></tbody></table>',
    ],
    ['句号收尾斜体紧接中文', '*斜体。*后面', '<p><em>斜体。</em>后面</p>'],
  ];

  for (const [label, input, expected] of cases) {
    assert.equal(await renderWithRealPlugins(input), expected, label);
  }
});

test('remarkPlugins 真实配置：非 CJK 或刻意保留字面的用例行为不变', async () => {
  const cases: Array<[string, string, string]> = [
    ['两侧带空格的星号', 'a ** b ** c', '<p>a ** b ** c</p>'],
    ['数字间星号维持原行为', '2**3**4', '<p>2<strong>3</strong>4</p>'],
    [
      '行内代码里的星号保持原样',
      '`**已经派给 Gemini 了，互不影响。**它` 和 `a ** b **`',
      '<p><code>**已经派给 Gemini 了，互不影响。**它</code> 和 <code>a ** b **</code></p>',
    ],
    ['常规粗体加空格', '**正常** 文字', '<p><strong>正常</strong> 文字</p>'],
    ['英文标点收尾粗体紧接字母', 'English **bold.**text', '<p>English **bold.**text</p>'],
  ];

  for (const [label, input, expected] of cases) {
    assert.equal(await renderWithRealPlugins(input), expected, label);
  }
});

test('MessageRenderer / InlineMarkdown / DecisionMarkdown 共用配置且均修复', async () => {
  const sample = '**已经派给 Gemini 了，互不影响。**它在单独的目录里改';
  const expectedPattern = /<strong\b[^>]*>已经派给 Gemini 了，互不影响。<\/strong>它在单独的目录里改/;

  const messageHtml = await renderUi(h(MessageRenderer, { content: sample }));
  assert.match(messageHtml, expectedPattern, `MessageRenderer: ${messageHtml}`);

  const inlineBlockHtml = await renderUi(h(InlineMarkdown, { text: sample }));
  assert.match(inlineBlockHtml, expectedPattern, `InlineMarkdown(block): ${inlineBlockHtml}`);

  const inlineHtml = await renderUi(h(InlineMarkdown, { text: sample, inline: true }));
  assert.match(inlineHtml, expectedPattern, `InlineMarkdown(inline): ${inlineHtml}`);

  const decisionBlockHtml = await renderUi(h(DecisionMarkdown, { content: sample }));
  assert.match(decisionBlockHtml, expectedPattern, `DecisionMarkdown(block): ${decisionBlockHtml}`);

  const decisionInlineHtml = await renderUi(h(DecisionMarkdown, { content: sample, inline: true }));
  assert.match(decisionInlineHtml, expectedPattern, `DecisionMarkdown(inline): ${decisionInlineHtml}`);
});

test('与 @Bot 提及插件共存：粗体内/紧邻 @Bot 正常，代码内仍不误伤', async () => {
  const bots = [
    { id: 'bot-zh', name: '助手' },
    { id: 'bot-cpp', name: 'C++' },
  ];

  const html = await renderUi(
    h(MessageRenderer, {
      content: '**已经派给 @助手 了，互不影响。**它交给 @C++，另看 **@助手。**后面 与 **好。**@助手',
      allBots: bots,
      onSelectBot: () => {},
    }),
  );

  const buttons = html.match(/<button\b[^>]*>[\s\S]*?<\/button>/g) ?? [];
  assert.equal(buttons.length, 4, `应渲染 4 个 mention 按钮，实际：${html}`);
  assert.match(buttons[0]!, />助手</);
  assert.match(buttons[1]!, />C\+\+</);
  assert.match(buttons[2]!, />助手</);
  assert.match(buttons[3]!, />助手</);
  assert.doesNotMatch(html, /data-bot-mention-id/, '内部标记属性不应泄漏到 DOM');
  assert.match(html, /<strong[^>]*>已经派给 <button\b[^>]*>[\s\S]*?>助手<[\s\S]*?<\/button> 了，互不影响。<\/strong>它交给 <button\b[^>]*>[\s\S]*?>C\+\+<[\s\S]*?<\/button>/);
  assert.match(html, /<strong[^>]*><button\b[^>]*>[\s\S]*?>助手<[\s\S]*?<\/button>。<\/strong>后面/);
  assert.match(html, /<strong[^>]*>好。<\/strong><button\b[^>]*>[\s\S]*?>助手<[\s\S]*?<\/button>/);

  const codeHtml = await renderUi(
    h(MessageRenderer, {
      content: '`**好。**@助手` 与 `@C++`',
      allBots: bots,
      onSelectBot: () => {},
    }),
  );
  assert.doesNotMatch(codeHtml, /<strong\b/, `行内代码不应加粗：${codeHtml}`);
  assert.doesNotMatch(codeHtml, /<button\b/, `行内代码不应生成 mention 按钮：${codeHtml}`);
  assert.ok(codeHtml.includes('**好。**@助手'));
});

test('流式未闭合粗体与收尾过程：无异常提前闭合，闭合后再续文字不回退', async () => {
  const steps: Array<[string, string]> = [
    ['正在处理**已经派给 Gemini 了，', '<p>正在处理**已经派给 Gemini 了，</p>'],
    ['正在处理**已经派给 Gemini 了。', '<p>正在处理**已经派给 Gemini 了。</p>'],
    ['正在处理**已经派给 Gemini 了。*', '<p>正在处理**已经派给 Gemini 了。*</p>'],
    ['正在处理**已经派给 Gemini 了。**', '<p>正在处理<strong>已经派给 Gemini 了。</strong></p>'],
    ['正在处理**已经派给 Gemini 了。**它', '<p>正在处理<strong>已经派给 Gemini 了。</strong>它</p>'],
  ];

  for (const [input, expected] of steps) {
    assert.equal(await renderWithRealPlugins(input), expected, input);
  }
});

test('代码块、链接、自动链接、删除线行为保持一致', async () => {
  assert.equal(
    await renderWithRealPlugins('```ts\nconst x = "**好。**它";\n```'),
    '<pre><code class="language-ts">const x = &quot;**好。**它&quot;;\n</code></pre>',
  );
  assert.equal(
    await renderWithRealPlugins('[**好。**它](https://example.com)'),
    '<p><a href="https://example.com"><strong>好。</strong>它</a></p>',
  );
  assert.equal(
    await renderWithRealPlugins('访问 https://example.com 查看'),
    '<p>访问 <a href="https://example.com">https://example.com</a> 查看</p>',
  );
  assert.equal(await renderWithRealPlugins('~~删除~~ 文字'), '<p><del>删除</del> 文字</p>');
  // 本次只接 remark-cjk-friendly，不含 remark-cjk-friendly-gfm-strikethrough。
  assert.equal(await renderWithRealPlugins('~~已经删掉了。~~它还在'), '<p>~~已经删掉了。~~它还在</p>');
});
