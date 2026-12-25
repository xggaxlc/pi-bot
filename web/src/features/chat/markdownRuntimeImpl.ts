/**
 * markdown + 代码高亮的**重库本体**（首屏瘦身：从入口的静态 import 闭包里拆出去）。
 *
 * 只允许经 `lib/markdownRuntime.ts` 的 `loadMarkdownRuntime()` 动态 import —— 任何业务模块静态 import 这里
 * （或者直接 import `react-markdown` / `remark-gfm` / `remark-cjk-friendly` / `react-syntax-highlighter`），`vendor-markdown` 与
 * `vendor-highlight` 两个 chunk 就会被拖回首屏闭包，`web/budget.json` 的首屏预算会直接红。
 *
 * `codeLanguages` 在这里一起进来：它 import 了 `PrismLight` 并在模块求值时注册语言，同样是高亮的一部分。
 */
import ReactMarkdown from 'react-markdown';
import remarkCjkFriendly from 'remark-cjk-friendly';
import remarkGfm from 'remark-gfm';
// 深路径而不是包名的桶文件：桶文件 re-export 了 `Light` / `LightAsync` / `PrismAsync*`，会把 `lowlight` +
// `highlight.js` 也拖进包体（W-b 实测）。语言注册在 `lib/codeLanguages.ts`，那里 import 的是同一个模块。
import SyntaxHighlighter from 'react-syntax-highlighter/dist/esm/prism-light';
// 深路径而不是 `…/styles/prism` 的桶文件：桶里有 40 多个主题，靠 tree-shaking 甩掉它们不如根本不引用。
import vscDarkPlus from 'react-syntax-highlighter/dist/esm/styles/prism/vsc-dark-plus';
import { resolveCodeLanguage } from '../../lib/codeLanguages';
import type { MarkdownRuntime } from '../../lib/markdownRuntime';

export const markdownRuntime: MarkdownRuntime = {
  ReactMarkdown,
  remarkPlugins: [remarkGfm, remarkCjkFriendly],
  SyntaxHighlighter,
  codeStyle: vscDarkPlus,
  resolveCodeLanguage,
};
