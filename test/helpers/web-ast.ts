/**
 * `web/src` 源码的 **AST 断言**工具箱（D226，D225 的 P1）。
 *
 * 为什么不用正则：`test/web-*.test.ts` 里有 40+ 条「钉源码结构」的断言（调用顺序、祖先/包裹关系、条件挂载、
 * 导出接线），一直写成 `readWebSource()` + 正则。这类断言有两个毛病：
 *
 * 1. **形变即红**：#301 拆壳（`App.tsx` 拆成 `AppShell` / `ChatArea` …）红了 23 条，产品行为一点没变；
 *    缩进、换行、多包一层括号、把三元改成 `&&`，正则会碎。
 * 2. **正则给你假绿**（D225 实测）：`App.tsx` 的 `{createGroupOpen ? …}` 根本没登记在名单里；
 *    `Sidebar.tsx` 的条件是 `{onRenameGroup && groupToRename ? …}`（`LogicalExpression`，`cond ?` 表达不了）；
 *    `QueuedMessagesPanel` 的 `fallback={displayedQueue.map(...)}` 不是 `JSXElement`。
 *    最刺眼的一条：把 `fallback={<ModalSkeleton/>}` 改成 `fallback={null}`，**旧正则版 8/8 全绿**。
 *
 * 这里因此只做「结构查询」，不做「文本匹配」：
 *
 * ```ts
 * const mounts = findMounts('app/App.tsx', 'SettingsModal');   // → [{ condition: 'settingsOpen', skeleton: 'ModalSkeleton', … }]
 * const wi = findCalls(program, 'setInterval');                // → []（不排定时器）
 * ```
 *
 * 纪律：
 * - **纯文案/字符串断言不要搬进来**。文案原文、类名存在与否继续用 `readWebSource()` + `assert.ok(html.includes(…))`：
 *   那是「内容」不是「拓扑」，AST 只会让它更难读。
 * - 拓扑类才用：**调用顺序、祖先/包裹关系、条件挂载、导出接线**（D226 的适用范围）。
 * - 解析结果按相对路径缓存，同一进程里多次查询只解析一次；`webAstStats()` 给解析开销一个可量化的出口。
 */
import fs from 'node:fs';
import path from 'node:path';

import { parseSync } from 'oxc-parser';
import type { Program } from 'oxc-parser';

import { webModule, webSrcRoot } from './web.js';

/**
 * 结构化视图下的 AST 节点。oxc 的节点形状本仓库只用得到「类型 + 子节点 + 源码区间」，
 * 用宽松的结构类型比逐个对齐 `@oxc-project/types` 的联合类型更省事，也让这些 helper 不跟着版本漂。
 */
export type AstNode = {
  type: string;
  /** 源码起始偏移（字节无关，UTF-16 code unit）。 */
  start: number;
  /** 源码结束偏移。 */
  end: number;
  [key: string]: any;
};

export interface WebAst {
  /** 相对 `web/src` 的路径（与 `readWebSource` 同口径）。 */
  relPath: string;
  /** 绝对路径。 */
  file: string;
  /** 源码原文。 */
  text: string;
  /** oxc 解析出的 program。 */
  program: Program;
}

const cache = new Map<string, WebAst>();
let parses = 0;
let parseMs = 0;

/** 到目前为止真实解析过多少个文件、累计多少毫秒 —— 命中缓存的不算。 */
export function webAstStats(): { parses: number; parseMs: number; cached: number } {
  return { parses, parseMs, cached: cache.size };
}

/**
 * 解析 `web/src` 下的一个模块，返回 `WebAst`（带源码原文，供 `textOf` 取节点原文）。
 *
 * 解析失败**直接抛错**：源码本身语法错了，后面所有拓扑断言都失去意义（宁可红在解析这一步，
 * 也不要让 8 条断言在残树上「全绿」）。`.ts` 走 TS、`.tsx` 走 TSX，由 `oxc-parser` 按扩展名判定。
 */
export function webAst(relPath: string): WebAst {
  const cached = cache.get(relPath);
  if (cached !== undefined) return cached;

  const file = webModule(relPath);
  const text = fs.readFileSync(file, 'utf8');
  const begin = performance.now();
  const parsed = parseSync(file, text);
  const elapsed = performance.now() - begin;
  parses += 1;
  parseMs += elapsed;

  const failures = (parsed.errors ?? []).filter((error: any) => (error?.severity ?? 'Error') === 'Error');
  if (failures.length > 0) {
    const first: any = failures[0];
    throw new Error(
      `oxc-parser 解析 ${relPath} 失败（共 ${failures.length} 条）：${first.message}` +
        (first.codeframe ? `\n${first.codeframe}` : ''),
    );
  }

  const ast: WebAst = { relPath, file, text, program: parsed.program };
  cache.set(relPath, ast);
  return ast;
}

/**
 * 解析一段**文本**（不读盘、不进缓存）—— 给 helper 自己的单测和解析开销断言用。
 * 文件名只用来判定 TS / TSX，不必真实存在。
 */
export function parseText(relPath: string, text: string): WebAst {
  const file = path.join(webSrcRoot, relPath);
  const parsed = parseSync(file, text);
  const failures = (parsed.errors ?? []).filter((error: any) => (error?.severity ?? 'Error') === 'Error');
  if (failures.length > 0) {
    const first: any = failures[0];
    throw new Error(`oxc-parser 解析 ${relPath} 失败：${first.message}`);
  }
  return { relPath, file, text, program: parsed.program };
}

/** 同 {@link webAst}，只要 program（D225 里约定的入口签名）。 */
export function parseWebSource(relPath: string): Program {
  return webAst(relPath).program;
}

/** `web/src` 下的全部 `.ts` / `.tsx`（相对路径，排序稳定）。 */
export function listWebSources(): string[] {
  const walkDir = (dir: string): string[] =>
    fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) return walkDir(full);
      if (!/\.tsx?$/.test(entry.name)) return [];
      return [path.relative(webSrcRoot, full).split(path.sep).join('/')];
    });
  return walkDir(webSrcRoot).sort();
}

/** 节点原文。 */
export function textOf(relPath: string, node: AstNode | null | undefined): string {
  if (!node) return '';
  return webAst(relPath).text.slice(node.start, node.end);
}

/**
 * 剥掉**语义上是透明**的外壳。`preserveParens` 默认 true，所以 `{cond ? ( <ErrorBoundary>` 的
 * consequent 是 `ParenthesizedExpression` —— 不剥的话「挂载点上包了什么」会全部判断错（D225 的坑）。
 */
const TRANSPARENT = new Set([
  'ParenthesizedExpression',
  'TSAsExpression',
  'TSSatisfiesExpression',
  'TSNonNullExpression',
  'TSTypeAssertion',
  'TSInstantiationExpression',
]);

export function unwrap<T extends AstNode | null | undefined>(node: T): AstNode | undefined {
  let current: AstNode | null | undefined = node;
  while (current !== null && current !== undefined && TRANSPARENT.has(current.type)) {
    current = current.expression;
  }
  return current ?? undefined;
}

/**
 * 深度优先遍历，`visit` 拿到 `(node, ancestors)`；返回 `false` 就不再进这棵子树。
 *
 * `ancestors` 不含当前节点，**由内到外**（`ancestors[0]` 是父节点）。oxc 不提供 `parent` 指针，
 * 「这个 JSX 挂在什么条件里 / 外面包了谁」只能靠遍历时自己维护这条链。
 */
export function walk(
  root: unknown,
  visit: (node: AstNode, ancestors: AstNode[]) => void | boolean,
): void {
  const ancestors: AstNode[] = [];
  const step = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) step(item);
      return;
    }
    if (value === null || typeof value !== 'object') return;
    const node = value as AstNode;
    if (typeof node.type !== 'string') return;
    if (visit(node, ancestors) === false) return;
    ancestors.unshift(node);
    for (const [key, child] of Object.entries(node)) {
      if (key === 'type' || key === 'start' || key === 'end') continue;
      if (child === null || typeof child !== 'object') continue;
      step(child);
    }
    ancestors.shift();
  };
  step(root);
}

/** 按节点类型（+ 可选谓词）收集，文档顺序。 */
export function findAll(
  root: unknown,
  type: string | string[],
  predicate?: (node: AstNode, ancestors: AstNode[]) => boolean,
): AstNode[] {
  const wanted = typeof type === 'string' ? new Set([type]) : new Set(type);
  const found: AstNode[] = [];
  walk(root, (node, ancestors) => {
    if (!wanted.has(node.type)) return;
    if (predicate === undefined || predicate(node, ancestors)) found.push(node);
  });
  return found;
}

/** 第一条命中。 */
export function findFirst(
  root: unknown,
  type: string | string[],
  predicate?: (node: AstNode, ancestors: AstNode[]) => boolean,
): AstNode | undefined {
  return findAll(root, type, predicate)[0];
}

/**
 * 成员访问路径：`es.addEventListener` / `scrollRef.current` / `document.getElementById`。
 * 计算属性（`a[b]`）与带调用的中间节点（`f().b`）给不出路径，返回 undefined —— 那种形状本来就
 * 不该出现在「接线」断言里。
 */
export function memberPath(node: AstNode | undefined): string | undefined {
  const target = unwrap(node);
  if (target === undefined) return undefined;
  if (target.type === 'ChainExpression') return memberPath(target.expression);
  if (target.type === 'Identifier') return target.name;
  if (target.type !== 'MemberExpression' || target.computed) return undefined;
  const object = memberPath(target.object);
  const property = target.property?.type === 'Identifier' ? target.property.name : undefined;
  return object !== undefined && property !== undefined ? `${object}.${property}` : undefined;
}

/** 一次调用的被调路径（`es.addEventListener(...)` → `es.addEventListener`）。 */
export function calleePath(call: AstNode | undefined): string | undefined {
  const target = unwrap(call);
  if (target === undefined) return undefined;
  if (target.type === 'ChainExpression') return calleePath(target.expression);
  if (target.type !== 'CallExpression') return undefined;
  return memberPath(target.callee);
}

/** 所有「被调路径」匹配的调用（字符串是精确匹配，正则用 `test`）。 */
export function findCalls(root: unknown, callee: string | RegExp): AstNode[] {
  const matches = (value: string | undefined): boolean =>
    value !== undefined && (typeof callee === 'string' ? value === callee : callee.test(value));
  return findAll(root, 'CallExpression', (node) => matches(calleePath(node)));
}

/** `a` 是否严格排在 `b` 之前（源码位置）。调用顺序断言用。 */
export function appearsBefore(a: AstNode, b: AstNode): boolean {
  return a.start < b.start;
}

/**
 * JSX 标签名；`Dialog.Root` 这种成员表达式拼成 `Dialog.Root`，fragment 是空字符串。
 *
 * **不剥外壳**：`ParenthesizedExpression` 包着的 JSX 会返回 undefined。这一条是刻意的 ——
 * 剥了外壳就会把同一个挂载点数成两次（paren 一次、里面的 `JSXElement` 一次），
 * `{cond ? (<X/>) : null}` 立刻变成两个挂载点。要剥请自己 `unwrap`。
 */
export function jsxTagOf(node: AstNode | undefined): string | undefined {
  const target = node;
  if (target === undefined) return undefined;
  if (target.type === 'JSXFragment') return '';
  if (target.type !== 'JSXElement') return undefined;
  const name: AstNode | undefined = target.openingElement?.name;
  if (name === undefined || name === null) return undefined;
  if (name.type === 'JSXIdentifier') return name.name;
  if (name.type === 'JSXMemberExpression') {
    const object = memberPath(name.object);
    return object !== undefined ? `${object}.${name.property?.name}` : undefined;
  }
  return undefined;
}

/** 一个 JSX 挂载点。**所有字段都是从源码里读出来的**，没有手写名单。 */
export interface JsxMount {
  /** 挂载点的标签名（`findMounts` 传了多个标签时用来区分）。 */
  tag: string;
  /** 所在文件（相对 `web/src`）。 */
  relPath: string;
  /**
   * 挂载条件原文：`settingsOpen` / `onRenameGroup && groupToRename` / `!(x)`。
   * 三元与 `cond && …` 两种写法都能认出来；无条件挂载是 undefined。
   */
  condition?: string;
  /** `Suspense` 的 `fallback` 原文（压成一行）；没有 `Suspense` 就是 undefined。 */
  fallback?: string;
  /** `fallback` 里出现的组件标签，按出现顺序（`fallback={null}` 是空数组）。 */
  skeletonTags: string[];
  /** 等于 `skeletonTags[0]`，方便断言「兜底是哪个骨架」。 */
  skeleton?: string;
  /** 挂载点外面包了 `Suspense`。 */
  suspense: boolean;
  /** 没 `Suspense`、没写 `fallback`、或 `fallback` 就是 `null` —— 这时 chunk 没到会白屏一下。 */
  bareFallback: boolean;
  /** 包住挂载点的组件，**由内到外**（含 `Suspense` / `ErrorBoundary`）。 */
  wrappers: string[];
  /** 既不在三元里、也不在 `&&` 右边 —— 一进页面就会渲染。 */
  unconditional: boolean;
  /** 行号（1 起），断言失败时好定位。 */
  line: number;
  /** 挂载点自己的节点（只有 `{ withAncestors: true }` 时给）。 */
  node?: AstNode;
  /** 由内到外的祖先链（只有 `{ withAncestors: true }` 时给）：要在包裹层上读属性、查子元素时用。 */
  ancestors?: AstNode[];
}

const lineOf = (text: string, offset: number): number => text.slice(0, offset).split('\n').length;

/** JSX 元素的某个属性原文（`<ErrorBoundary title=…>` 里那句）；没有这个属性返回 undefined。 */
export function jsxAttrText(relPath: string, element: AstNode | undefined, name: string): string | undefined {
  if (element === undefined) return undefined;
  const value = jsxAttribute(element, name);
  if (value === undefined) return undefined;
  if (value.type === 'Literal' && typeof value.value === 'string') return value.value;
  return textOf(relPath, value).replace(/^\{|\}$/g, '').trim();
}

/** `element` 的**直接**子元素标签（空白文本、表达式容器都不算）。 */
export function jsxChildTags(element: AstNode): string[] {
  const children: AstNode[] = element.children ?? [];
  return children.map((child) => jsxTagOf(child)).filter((tag): tag is string => tag !== undefined && tag !== '');
}

/** JSX 属性里取某个 prop 的值节点。 */
function jsxAttribute(element: AstNode, name: string): AstNode | undefined {
  const attributes: AstNode[] = element.openingElement?.attributes ?? [];
  const attribute = attributes.find(
    (item) => item.type === 'JSXAttribute' && (item.name?.name === name || item.name?.value === name),
  );
  return attribute?.value ?? undefined;
}

/**
 * 找一个 JSX 挂载点：条件（三元 / `&&`）、外面的包裹组件、`Suspense` 的兜底。
 *
 * 三个必须认出来的形状（D225 判定的「正则表达不了」清单）：
 * - `{cond ? ( <ErrorBoundary>…<Suspense fallback={<ModalSkeleton/>}><X/></Suspense>… ) : null}`
 * - `{onRenameGroup && groupToRename ? ( … ) : null}` —— 条件本身是 `LogicalExpression`
 * - `<Suspense fallback={queue.map((item) => <QueuedRowSkeleton/>)}><X/></Suspense>` —— 兜底不是一个 JSX 元素
 */
export function findMounts(
  relPath: string,
  tag: string | string[],
  options: { withAncestors?: boolean } = {},
): JsxMount[] {
  return findMountsIn(webAst(relPath), tag, options);
}

/** 同 {@link findMounts}，但对一份已经解析好的 `WebAst` 干活（helper 自测就是喂 `parseText` 的结果）。 */
export function findMountsIn(
  ast: WebAst,
  tag: string | string[],
  options: { withAncestors?: boolean } = {},
): JsxMount[] {
  const wanted = new Set(typeof tag === 'string' ? [tag] : tag);
  const { text, program, relPath } = ast;
  const mounts: JsxMount[] = [];

  walk(program, (node, ancestors) => {
    const name = jsxTagOf(node);
    if (name === undefined || !wanted.has(name)) return;

    let condition: string | undefined;
    const wrappers: string[] = [];
    let fallback: string | undefined;
    let skeletonTags: string[] = [];
    let suspense = false;
    const flatten = (target: AstNode): string => text.slice(target.start, target.end).replace(/\s+/g, ' ').trim();
    /** 我们是不是从这一支下来的（`ancestors` 里出现过，或者这一支剥掉外壳就是当前节点）。 */
    const fromBranch = (branch: AstNode | null | undefined): boolean =>
      branch !== null && branch !== undefined && (ancestors.includes(branch) || unwrap(branch) === node);

    for (const ancestor of ancestors) {
      const wrapperTag = jsxTagOf(ancestor);
      if (wrapperTag !== undefined) {
        if (wrapperTag !== '') wrappers.push(wrapperTag);
        if (wrapperTag === 'ModalBoundary') {
          // ChatAreaModals 的共用包裹：ErrorBoundary + Suspense + ModalSkeleton（删除各点复制的包裹）。
          suspense = true;
          if (fallback === undefined) {
            const value = jsxAttribute(ancestor, 'fallbackLabel');
            fallback = value !== undefined ? flatten(value) : 'ModalSkeleton';
            skeletonTags = ['ModalSkeleton'];
          }
        }
        if (wrapperTag === 'Suspense') {
          suspense = true;
          if (fallback === undefined) {
            const value = jsxAttribute(ancestor, 'fallback');
            if (value !== undefined) {
              fallback = flatten(value);
              skeletonTags = findAll(value, 'JSXElement')
                .map((element) => jsxTagOf(element))
                .filter((item): item is string => item !== undefined && item !== '');
            }
          }
        }
        continue;
      }
      if (condition !== undefined) continue;
      if (ancestor.type === 'ConditionalExpression') {
        // 只在「我们就是从那一支下来的」时候认条件，避免把属性里的三元算进来。
        if (fromBranch(ancestor.consequent)) condition = flatten(ancestor.test);
        else if (fromBranch(ancestor.alternate)) condition = `!(${flatten(ancestor.test)})`;
      } else if (ancestor.type === 'LogicalExpression' && ancestor.operator === '&&') {
        if (fromBranch(ancestor.right)) condition = flatten(ancestor.left);
      } else if (ancestor.type === 'IfStatement') {
        // `if (tab === 'providers') return (<Suspense>…)` —— 早退分支就是条件挂载（设置页签那 9 个）。
        if (fromBranch(ancestor.consequent)) condition = `if (${flatten(ancestor.test)})`;
        else if (fromBranch(ancestor.alternate)) condition = `if (!(${flatten(ancestor.test)}))`;
      }
    }

    mounts.push({
      tag: name,
      relPath,
      ...(condition === undefined ? {} : { condition }),
      ...(fallback === undefined ? {} : { fallback }),
      skeletonTags,
      ...(skeletonTags[0] === undefined ? {} : { skeleton: skeletonTags[0] }),
      wrappers,
      suspense,
      bareFallback: !suspense || fallback === undefined || fallback === '{null}',
      unconditional: condition === undefined,
      line: lineOf(text, node.start),
      ...(options.withAncestors === true ? { node, ancestors: [...ancestors] } : {}),
    });
  });

  return mounts;
}

/**
 * 全 `web/src` 扫一遍，按标签名归集挂载点。
 *
 * **这是「不再维护手写名单」的关键**：新加一条 `lazy()` 接线、或新加一个挂载点，只要进了源码就自动进索引；
 * 反过来，源码里有 `lazy()` 却找不到挂载点，`web-lazy-modals` 会直接红。
 */
export function buildMountIndex(tags: Iterable<string>): Map<string, JsxMount[]> {
  const wanted = new Set(tags);
  const index = new Map<string, JsxMount[]>();
  for (const name of wanted) index.set(name, []);
  if (wanted.size === 0) return index;
  for (const relPath of listWebSources()) {
    for (const mount of findMounts(relPath, [...wanted])) {
      index.get(mount.tag)?.push(mount);
    }
  }
  return index;
}

export interface LazyWiring {
  /** 源码里的 const 名（也是 JSX 标签名）。 */
  tag: string;
  /** 相对 `web/src` 的模块路径（已按源码文件所在目录归一化，不带扩展名）。 */
  module: string;
  /** `.then` 里取的具名导出；写 `lazy(() => import('…'))` 没 `.then` 时是 `default`。 */
  exportName: string;
  /** 接线所在的文件（相对 `web/src`）。 */
  relPath: string;
  /** 行号（1 起）。 */
  line: number;
}

/**
 * 抓 `const X = lazy(() => import('./y/Z').then((m) => ({ default: m.Z })))`，
 * 含多行、`async () =>`、`React.lazy` 三种写法。
 */
export function findLazyWirings(relPath: string): LazyWiring[] {
  const { text, program } = webAst(relPath);
  const wirings: LazyWiring[] = [];

  walk(program, (node) => {
    if (node.type !== 'VariableDeclarator' || node.id?.type !== 'Identifier') return;
    const init = unwrap(node.init);
    if (init?.type !== 'CallExpression') return;
    const callee = memberPath(init.callee);
    if (callee !== 'lazy' && callee !== 'React.lazy') return;

    const factory = unwrap(init.arguments?.[0]);
    if (factory?.type !== 'ArrowFunctionExpression' && factory?.type !== 'FunctionExpression') return;

    const body = unwrap(factory.body);
    let exportName = 'default';
    let specifier: string | undefined;

    const importSource = (candidate: AstNode | undefined): string | undefined => {
      const target = unwrap(candidate);
      if (target?.type === 'ImportExpression') {
        const source = unwrap(target.source);
        return typeof source?.value === 'string' ? source.value : undefined;
      }
      return undefined;
    };

    if (body?.type === 'CallExpression') {
      const thenCallee = unwrap(body.callee);
      specifier = importSource(thenCallee?.object) ?? importSource(body.callee);
      const callback = unwrap(body.arguments?.[0]);
      const object = unwrap(callback?.body);
      if (object?.type === 'ObjectExpression') {
        const property = object.properties.find(
          (item: AstNode) => item.type === 'Property' && (item.key?.name ?? item.key?.value) === 'default',
        );
        const value = unwrap(property?.value);
        if (value?.type === 'MemberExpression' && value.property?.type === 'Identifier') {
          exportName = value.property.name;
        }
      }
    } else {
      specifier = importSource(body);
    }

    if (specifier === undefined) return;
    const base = relPath.includes('/') ? relPath.slice(0, relPath.lastIndexOf('/')) : '';
    const modulePath = path.posix.normalize(base === '' ? specifier : path.posix.join(base, specifier));
    wirings.push({
      tag: node.id.name,
      module: modulePath,
      exportName,
      relPath,
      line: lineOf(text, node.start),
    });
  });

  return wirings;
}

export interface StaticImport {
  /** 模块说明符原文。 */
  source: string;
  /** 具名导入的本地名（`import { A as B }` 记 `B`）。 */
  names: string[];
  /** `import type …`（不产生运行期依赖）。 */
  typeOnly: boolean;
  line: number;
}

/** 静态 `import` 声明（类型导入单独标出来）。 */
export function findStaticImports(relPath: string): StaticImport[] {
  const { text, program } = webAst(relPath);
  return findAll(program, ['ImportDeclaration', 'ExportNamedDeclaration', 'ExportAllDeclaration']).flatMap((node) => {
    const source = unwrap(node.source);
    if (typeof source?.value !== 'string') return [];
    const names: string[] = [];
    for (const specifier of node.specifiers ?? []) {
      // 解构取值：写成「specifier 点 local」会被 `check:deploy-facts` 的 mDNS 规则当成主机名（D226 实测踩到）。
      const { local, exported } = specifier;
      if (local?.type === 'Identifier') names.push(local.name);
      else if (exported?.type === 'Identifier') names.push(exported.name);
    }
    return [{ source: source.value, names, typeOnly: node.importKind === 'type' || node.exportKind === 'type', line: lineOf(text, node.start) }];
  });
}


export interface DynamicImport {
  /** `import('…')` 的模块说明符原文。 */
  source: string;
  line: number;
}

/** 动态 `import()`（`ImportExpression`），用于按需加载接线。 */
export function findDynamicImports(relPath: string): DynamicImport[] {
  const { text, program } = webAst(relPath);
  return findAll(program, 'ImportExpression').flatMap((node) => {
    const source = unwrap(node.source);
    if (typeof source?.value !== 'string') return [];
    return [{ source: source.value, line: lineOf(text, node.start) }];
  });
}

function propertyKeyName(prop: AstNode): string | undefined {
  if (prop.type !== 'Property' && prop.type !== 'ObjectProperty') return undefined;
  if (prop.computed === true) return undefined;
  const key = unwrap(prop.key);
  if (!key) return undefined;
  if (key.type === 'Identifier') return key.name;
  if (typeof key.value === 'string') return key.value;
  return undefined;
}

/**
 * `x.addEventListener('connected', handler)` 这类接线的回调；拿不到返回 undefined。
 *
 * 也认穷举映射：`const handlers = { connected: (e) => { … } } satisfies Record<…>` 再
 * `for (const [type, handler] of Object.entries(handlers)) es.addEventListener(type, …)`。
 * 回调取映射里的函数，接收者取动态 `addEventListener` 调用的对象（通常是 `es`）。
 */
export function findEventListenerHandler(
  relPath: string,
  event: string,
  receiver?: string,
): { call: AstNode; handler: AstNode; receiver?: string } | undefined {
  const program = parseWebSource(relPath);
  for (const call of findCalls(program, /(^|\.)addEventListener$/)) {
    const args: AstNode[] = call.arguments ?? [];
    const first = unwrap(args[0]);
    const second = unwrap(args[1]);
    if (first?.value !== event || second === undefined) continue;
    const owner = memberPath(unwrap(call.callee)?.object);
    if (receiver !== undefined && owner !== receiver) continue;
    return { call, handler: second, ...(owner === undefined ? {} : { receiver: owner }) };
  }

  const dynamicCalls = findCalls(program, /(^|\.)addEventListener$/).filter((call) => {
    const first = unwrap(call.arguments?.[0]);
    return first?.type === 'Identifier' && typeof first.name === 'string';
  });
  if (dynamicCalls.length === 0) return undefined;

  const registeredObjects = new Map<string, { object: AstNode; call: AstNode; receiver?: string }>();
  for (const entriesCall of findCalls(program, 'Object.entries')) {
    const arg = unwrap(entriesCall.arguments?.[0]);
    if (arg?.type !== 'Identifier' || typeof arg.name !== 'string') continue;
    const call = dynamicCalls[0]!;
    const owner = memberPath(unwrap(call.callee)?.object);
    registeredObjects.set(arg.name, { object: arg, call, receiver: owner });
  }

  for (const decl of findAll(program, 'VariableDeclarator')) {
    const id = unwrap(decl.id);
    const name = id?.type === 'Identifier' ? id.name : undefined;
    if (!name || !registeredObjects.has(name)) continue;
    const object = unwrap(decl.init);
    if (object?.type !== 'ObjectExpression') continue;
    for (const prop of object.properties ?? []) {
      if (propertyKeyName(prop) !== event) continue;
      const handler = unwrap(prop.value);
      if (!handler) continue;
      if (handler.type !== 'ArrowFunctionExpression' && handler.type !== 'FunctionExpression') continue;
      const binding = registeredObjects.get(name)!;
      if (receiver !== undefined && binding.receiver !== receiver) continue;
      return {
        call: binding.call,
        handler,
        ...(binding.receiver === undefined ? {} : { receiver: binding.receiver }),
      };
    }
  }
  return undefined;
}
