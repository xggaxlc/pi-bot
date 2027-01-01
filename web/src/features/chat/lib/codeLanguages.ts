/**
 * 代码高亮的**固定语言集**（W-b，07-web-perf F2）。
 *
 * 为什么不用 `import { Prism } from 'react-syntax-highlighter'`：`Prism` 会把 refractor 的**全部语言**
 * 注册进来（07-web-perf §1.2 实测 ≈998 KiB 压缩前，是入口 chunk 里最大的一块）。聊天里出现的代码块
 * 基本就是下面这些语言，所以改用 `PrismLight` + 固定集合，未注册的语言按**纯文本**渲染。
 *
 * 三条纪律：
 *
 * 1. **只加实际用得到的语言。** 这些 grammar 由 `MessageRenderer` 静态引用，每加一个都直接进入口 chunk
 *    （这正是 W-b 要压的东西）。要加之前先看 07-web-perf §1.2 的数据。
 * 2. **未注册的语言不能报错。** `refractor.highlight()` 遇到未知语言会抛 `Unknown language`
 *    （`refractor/core.js` 的 `highlight()`），`react-syntax-highlighter` 在 `getCodeTree()` 里 try/catch
 *    掉之后回退成纯文本——能跑，但是**靠抛异常兜底**且静默。这里先用 {@link resolveCodeLanguage} 显式判一次：
 *    判不出来就走纯文本分支，不抛异常，行为也能被渲染测试钉住。
 * 3. **别名在这里补齐。** refractor 的语言模块只自带一部分别名（实测 `ts` / `py` / `yml` / `md` 自带，
 *    `sh` / `zsh` / `rs` / `golang` / `patch` 没有），补一张表把它们映射到规范名。
 *
 * `refractor/core` 自己已经注册了 `markup`（含 `html` / `xml` / `svg` 等别名）、`css`、`clike`、
 * `javascript`（含 `js`），所以这几个不用 import。**不要**为了判断“注册了没有”去直接 import
 * `refractor/core`：它是 `react-syntax-highlighter` 的传递依赖，不在 `web/package.json` 里，
 * 直接引用等于给自己加了一个没声明的依赖。
 *
 * 注意入口走的是**深路径** `react-syntax-highlighter/dist/esm/prism-light`，不是包名的桶文件：桶文件把
 * `Light` / `LightAsync` / `PrismAsync*` 也 re-export 了，它们会拖进 `lowlight` + `highlight.js`
 * （W-b 实测：换成深路径后多出 `lowlight` / `highlight.js` 两个包进了包体）。
 */
import PrismLight from 'react-syntax-highlighter/dist/esm/prism-light';
import bash from 'react-syntax-highlighter/dist/esm/languages/prism/bash';
import diff from 'react-syntax-highlighter/dist/esm/languages/prism/diff';
import go from 'react-syntax-highlighter/dist/esm/languages/prism/go';
import json from 'react-syntax-highlighter/dist/esm/languages/prism/json';
import jsx from 'react-syntax-highlighter/dist/esm/languages/prism/jsx';
import markdown from 'react-syntax-highlighter/dist/esm/languages/prism/markdown';
import python from 'react-syntax-highlighter/dist/esm/languages/prism/python';
import rust from 'react-syntax-highlighter/dist/esm/languages/prism/rust';
import sql from 'react-syntax-highlighter/dist/esm/languages/prism/sql';
import tsx from 'react-syntax-highlighter/dist/esm/languages/prism/tsx';
import typescript from 'react-syntax-highlighter/dist/esm/languages/prism/typescript';
import yaml from 'react-syntax-highlighter/dist/esm/languages/prism/yaml';

interface LanguageSpec {
  /** 传给 refractor 的规范名（= 语言模块的 `displayName`）。 */
  canonical: string;
  /** 额外要 import 的 grammar；`null` 表示 refractor/core 已经注册过。 */
  grammar: unknown;
  /** 用户 / 模型常写、但 refractor 不自带的别名。 */
  aliases: readonly string[];
}

/** 固定语言集。新增前先量入口 chunk gzip（`npm run check:web` 会把每个 chunk 打出来）。 */
export const CODE_LANGUAGES: readonly LanguageSpec[] = [
  { canonical: 'typescript', grammar: typescript, aliases: ['ts'] },
  { canonical: 'tsx', grammar: tsx, aliases: [] },
  { canonical: 'jsx', grammar: jsx, aliases: [] },
  { canonical: 'json', grammar: json, aliases: [] },
  { canonical: 'bash', grammar: bash, aliases: ['sh', 'zsh', 'shell', 'console'] },
  { canonical: 'python', grammar: python, aliases: ['py'] },
  { canonical: 'yaml', grammar: yaml, aliases: ['yml'] },
  { canonical: 'markdown', grammar: markdown, aliases: ['md'] },
  { canonical: 'diff', grammar: diff, aliases: ['patch'] },
  { canonical: 'sql', grammar: sql, aliases: [] },
  { canonical: 'go', grammar: go, aliases: ['golang'] },
  { canonical: 'rust', grammar: rust, aliases: ['rs'] },
];

/**
 * refractor/core 自带注册的语言（不需要我们 import，但**算支持**）。
 * 值来自实测：`refractor.listLanguages()` 未注册任何额外 grammar 时是
 * `plain, plaintext, text, txt, markup, html, mathml, svg, xml, ssml, atom, rss, css, clike, javascript, js`。
 */
const BUILT_IN_LANGUAGES: readonly string[] = [
  'css',
  'javascript',
  'js',
  'clike',
  'markup',
  'html',
  'xml',
  'svg',
  'mathml',
  'ssml',
  'atom',
  'rss',
];

for (const spec of CODE_LANGUAGES) {
  PrismLight.registerLanguage(spec.canonical, spec.grammar);
}

const ALIAS_TO_CANONICAL = new Map<string, string>();
for (const spec of CODE_LANGUAGES) {
  ALIAS_TO_CANONICAL.set(spec.canonical, spec.canonical);
  for (const alias of spec.aliases) ALIAS_TO_CANONICAL.set(alias, spec.canonical);
}
for (const language of BUILT_IN_LANGUAGES) ALIAS_TO_CANONICAL.set(language, language);

/** 支持的语言（规范名 + 内置），用于文档与测试；不含别名。 */
export const SUPPORTED_CODE_LANGUAGES: readonly string[] = [
  ...BUILT_IN_LANGUAGES,
  ...CODE_LANGUAGES.map((spec) => spec.canonical),
].sort();

/**
 * 把 markdown 代码围栏上的语言标签解析成**已注册**的规范语言名。
 *
 * 无法解析（未注册的语言、空标签、`text` / `plaintext`）时返回 `null` —— 调用方把它渲染成纯文本，
 * **不要**把原始标签直接传给 `SyntaxHighlighter`：那会让 refractor 每次都抛一次
 * `Unknown language` 再被内部 catch 掉。
 */
export function resolveCodeLanguage(requested: string | null | undefined): string | null {
  if (typeof requested !== 'string') return null;
  const normalized = requested.trim().toLowerCase();
  if (normalized === '') return null;
  return ALIAS_TO_CANONICAL.get(normalized) ?? null;
}
