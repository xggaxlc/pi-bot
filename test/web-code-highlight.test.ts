/**
 * 代码高亮的固定语言集（W-b，07-web-perf F2）。
 *
 * 钉住三件事：
 * 1. **固定集合不算大**：`PrismLight` 只注册实际用到的语言。这个清单是入口 chunk 的体积开关——加一门语言
 *    就是往首屏塞 grammar（07-web-perf §1.2：全部 Prism 语言 ≈998 KiB 压缩前），所以新增必须先改这里的期望值，
 *    强迫作者在 diff 里看见它。
 * 2. **别名可用**：`ts` / `sh` / `rs` / `golang` 这些模型和用户都会写，refractor 只自带一部分。
 * 3. **未注册语言走纯文本、不报错、也不靠抛异常兜底**：渲染出来的 HTML 里没有 Prism 的 `token` span，
 *    但代码正文在。
 */
import assert from 'node:assert/strict';
import test from 'node:test';

import { h, importWeb, renderUi } from './helpers/web.js';

const { resolveCodeLanguage, SUPPORTED_CODE_LANGUAGES, CODE_LANGUAGES } = await importWeb<{
  resolveCodeLanguage: (requested: string | null | undefined) => string | null;
  SUPPORTED_CODE_LANGUAGES: readonly string[];
  CODE_LANGUAGES: readonly { canonical: string; aliases: readonly string[] }[];
}>('features/chat/lib/codeLanguages');
const { MessageRenderer } = await importWeb<{ MessageRenderer: any }>('features/chat/MessageRenderer');

const fence = (language: string, code: string) => '```' + language + '\n' + code + '\n```';

test('固定语言集：只注册用得上的那些语言（加一个就改这里，并在 PR 里给 gzip 前后）', () => {
  // 前 12 个是 refractor/core 自带的（markup 家族 + css + clike + javascript），后 12 个是 W-b 显式注册的。
  assert.deepEqual(SUPPORTED_CODE_LANGUAGES, [
    'atom',
    'bash',
    'clike',
    'css',
    'diff',
    'go',
    'html',
    'javascript',
    'js',
    'json',
    'jsx',
    'markdown',
    'markup',
    'mathml',
    'python',
    'rss',
    'rust',
    'sql',
    'ssml',
    'svg',
    'tsx',
    'typescript',
    'xml',
    'yaml',
  ]);
  // 每个规范名 + 别名都必须能解析回自己（表写错时这里先红）。
  for (const spec of CODE_LANGUAGES) {
    assert.equal(resolveCodeLanguage(spec.canonical), spec.canonical);
    for (const alias of spec.aliases) assert.equal(resolveCodeLanguage(alias), spec.canonical, `${alias} → ${spec.canonical}`);
  }
});

test('别名：模型/用户常写但 refractor 不自带的写法都映射到规范名', () => {
  const cases: Record<string, string> = {
    ts: 'typescript',
    TS: 'typescript',
    ' typescript ': 'typescript',
    sh: 'bash',
    zsh: 'bash',
    shell: 'bash',
    console: 'bash',
    py: 'python',
    yml: 'yaml',
    md: 'markdown',
    patch: 'diff',
    golang: 'go',
    rs: 'rust',
    js: 'js',
    javascript: 'javascript',
    css: 'css',
    html: 'html',
  };
  for (const [requested, expected] of Object.entries(cases)) {
    assert.equal(resolveCodeLanguage(requested), expected, `${requested} 应当解析成 ${expected}`);
  }
});

test('未注册 / 空标签一律返回 null（调用方走纯文本分支，不把未知语言丢给 refractor 抛异常）', () => {
  for (const requested of ['mermaid', 'toml', 'dockerfile', 'plantuml', 'text', 'plaintext', '', '   ', null, undefined]) {
    assert.equal(resolveCodeLanguage(requested as any), null, `${String(requested)} 不该被当成已注册语言`);
  }
});

test('已注册语言：真的跑 Prism 高亮（渲染出 token span），别名也解析成规范名', async () => {
  const html = await renderUi(h(MessageRenderer, { content: fence('ts', 'const answer: number = 42;') }));
  assert.match(html, /class="token"/, '已注册语言必须真的高亮');
  // 围栏写 `ts`、实际高亮用 `typescript`：类名是规范名（别名成立的证据），块头仍显示用户写的 `ts`。
  assert.match(html, /class="language-typescript"/, '别名 ts 应当解析成规范名 typescript');
  assert.match(html, />ts<\/span>/, '块头仍然显示原始语言标签');
});

test('未注册语言：退化成纯文本，代码正文仍可见、没有 token span', async () => {
  const html = await renderUi(h(MessageRenderer, { content: fence('mermaid', 'graph TD; A-->B;') }));
  assert.match(html, /graph TD; A--&gt;B;|graph TD; A-->B;/, '代码正文必须在');
  assert.doesNotMatch(html, /class="token"/, '未注册语言不该出现 Prism 的 token span');
  assert.match(html, /mermaid/, '块头仍然显示原始语言标签，用户能看出这是什么');
});

test('单行无语言标签的围栏代码块渲染为完整 CodeBlock（不再嵌套浅灰行内胶囊）', async () => {
  const html = await renderUi(h(MessageRenderer, { content: 'Drive 内容：\n\n```\npibot-2026-12-20 ... 12-26（7 个）\n```\n' }));
  assert.match(html, /data-code-block/, '单行无语言围栏代码必须走 CodeBlock');
  assert.match(html, /pibot-2026-12-20/, '代码正文必须保留');
  assert.doesNotMatch(html, /<pre[^>]*>\s*<code[^>]*bg-\[var\(--bg-surface-2\)\]/, '<pre> 内不得出现行内浅底胶囊 code');
  // 外层不应再包裸 `<pre>` 产生双层边框/黑底缝
  assert.doesNotMatch(html, /<pre[^>]*>\s*<div[^>]*data-code-block/, 'CodeBlock 外层不应再套一层裸 <pre>');
});

test('真正的行内代码（含带语言样式类或无空格短标识符）仍渲染为紧凑行内胶囊', async () => {
  const html = await renderUi(h(MessageRenderer, { content: '输出 `done` 和 `copies=7`，单字母 `o` 不换行。' }));
  assert.doesNotMatch(html, /data-code-block/, '行内代码不得渲染成大代码块');
  const matches = html.match(/<code[^>]*bg-\[var\(--bg-surface-2\)\][^>]*>/g) || [];
  assert.equal(matches.length, 3, '三个行内标识符都应有紧凑胶囊样式');
});
