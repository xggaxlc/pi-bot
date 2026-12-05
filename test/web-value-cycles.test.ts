/**
 * `web/src` 的**运行期值循环**回归测试（T5）。
 *
 * 背景：`lib/api/client.ts` 需要 `lib/auth.ts` 的 `markAuthRequired()`（401 时锁屏），而 `lib/auth.ts` 又直接
 * import 了三个缓存模块的清理函数 —— 其中 `lib/subagentsFetch.ts` 依赖桶文件 `lib/api.ts`，桶文件
 * `export * from './api/client'`。于是 `auth → subagentsFetch → api → api/client → auth` 成环，整条链把
 * `lib/api/*.ts` 十一个文件一起带进了同一个强连通分量（13 文件）。运行期环的害处不是「编译不过」而是
 * 「初始化顺序一变就拿到半截模块」：谁先被求值取决于入口 import 顺序，改一行无关代码就可能让某个调用方
 * 拿到 `undefined`。
 *
 * 修法：`lib/auth.ts` 只暴露 `onAuthRequired(cb)`，三个缓存模块在初始化时注册自己的清理函数。依赖方向只剩
 * 「缓存 → auth」一条边，环消失。
 *
 * 本文件钉住两件事：
 * 1. **依赖图里没有值循环**（SCC 全为单点）。只看运行期边：`import type` 编译后擦除、`import()` 调用时才求值，
 *    两者都不参与模块初始化顺序，所以不算值边 —— 这也正是与 madge 的差异：它把两种边都当静态依赖，
 *    于是把 `markdownRuntime ↔ markdownRuntimeImpl`（纯 type + 动态 import）误报成环。
 * 2. **锁屏仍然真的清缓存**：观察者注册是个反向依赖，最容易的回归就是「注册漏了一半」，所以每条缓存各自
 *    塞一份数据，`markAuthRequired()` 之后必须全空。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { listWebSources, parseText, parseWebSource, walk } from './helpers/web-ast.js';
import { importWeb, webSrcRoot } from './helpers/web.js';

/** 样式表和其他非模块。文件确实存在，但不是值图里的节点。 */
const NON_MODULE = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|mp4|webm|json|md)$/i;

/**
 * 相对 `root` 的说明符 → 归一化后的相对路径（`.js` 写法也能找到 `.ts` / `.tsx`）。
 *
 * 必须是**文件**。`existsSync` 把同名目录也当成命中：`lib/api.ts` 旁边正好有 `lib/api/`，于是
 * `import './api'` 被解析成目录 `lib/api`，桶文件和它的再导出整桶掉出图外，环就看不见了。
 * `.css` 这类非模块在这里直接放弃，否则「图必须闭合」会把样式表当成一个没有出边的模块。
 */
function resolveSpecifier(root: string, fromRelPath: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  if (NON_MODULE.test(specifier)) return undefined;
  const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelPath), specifier));
  if (base.startsWith('..') || path.posix.isAbsolute(base)) return undefined;
  const stem = base.replace(/\.(js|jsx|ts|tsx)$/, '');
  const candidates = [
    base,
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.js`,
    `${stem}.jsx`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
  ];
  return candidates.find((candidate) => {
    if (candidate.startsWith('..') || path.posix.isAbsolute(candidate)) return false;
    if (!/\.(js|jsx|ts|tsx)$/.test(candidate)) return false;
    try {
      return fs.statSync(path.join(root, candidate)).isFile();
    } catch {
      return false;
    }
  });
}

type Program = ReturnType<typeof parseWebSource>;

/**
 * 只收集**运行期值边**。
 *
 * - 整条 `import type …` / `export type … from` → 擦除，跳过；
 * - `import(…)` 是 `ImportExpression`，不是 `ImportDeclaration`，天然不进这里；
 * - 混合写法 `import { A, type B } from './x'` 只取其中的值名（`A` 是值边，`B` 不是）。
 */
function collectValueEdges(program: Program, fromRelPath: string, root: string): string[] {
  const edges: string[] = [];
  walk(program, (node) => {
    if (
      node.type !== 'ImportDeclaration' &&
      node.type !== 'ExportNamedDeclaration' &&
      node.type !== 'ExportAllDeclaration'
    ) {
      return;
    }
    const source: { value?: unknown } | undefined = node.source;
    if (typeof source?.value !== 'string') return;
    // 整条声明被标成 type（`import type { X }` / `export type { X } from`）→ 擦除，没有值边。
    if (node.importKind === 'type' || node.exportKind === 'type') return;

    // 混合写法：只要里面还有值名，这条声明在运行期仍然存在（要拿那个值），边成立。
    const specifiers: Array<{ importKind?: string; exportKind?: string }> = node.specifiers ?? [];
    const hasValueSpecifier = specifiers.some(
      (specifier) => specifier.importKind !== 'type' && specifier.exportKind !== 'type',
    );
    if (specifiers.length > 0 && !hasValueSpecifier) return;

    const target = resolveSpecifier(root, fromRelPath, source.value);
    if (target !== undefined) edges.push(target);
  });
  return edges;
}

function valueImportGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const relPath of listWebSources()) {
    graph.set(relPath, collectValueEdges(parseWebSource(relPath), relPath, webSrcRoot));
  }
  return graph;
}

/** 边的两端都必须是图里的真实模块。解析到目录、样式表或图外文件时，这条边就是漏网的。 */
function danglingEdges(graph: Map<string, string[]>): string[] {
  const modules = new Set(graph.keys());
  const dangling: string[] = [];
  for (const [from, edges] of graph) {
    for (const to of edges) {
      if (!modules.has(to)) dangling.push(`${from} → ${to}`);
    }
  }
  return dangling;
}

/** Tarjan：返回所有 size > 1 的强连通分量。 */
function stronglyConnectedComponents(graph: Map<string, string[]>): string[][] {
  let counter = 0;
  const index = new Map<string, number>();
  const low = new Map<string, number>();
  const onStack = new Set<string>();
  const stack: string[] = [];
  const components: string[][] = [];

  const connect = (node: string): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);

    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        connect(next);
        low.set(node, Math.min(low.get(node)!, low.get(next)!));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node)!, index.get(next)!));
      }
    }

    if (low.get(node) === index.get(node)) {
      const component: string[] = [];
      let popped: string;
      do {
        popped = stack.pop()!;
        onStack.delete(popped);
        component.push(popped);
      } while (popped !== node);
      components.push(component.sort());
    }
  };

  for (const node of graph.keys()) {
    if (!index.has(node)) connect(node);
  }
  return components.filter((component) => component.length > 1);
}

test('web/src 没有运行期值循环（import type 与动态 import 不算边）', () => {
  const graph = valueImportGraph();
  assert.ok(graph.size > 300, `应当扫到整个 web/src（实际 ${graph.size} 个模块）`);

  const dangling = danglingEdges(graph);
  assert.deepEqual(
    dangling,
    [],
    `依赖图没有闭合（边落到了非模块，环会从这些边上漏掉）：\n${dangling.join('\n')}`,
  );

  const cycles = stronglyConnectedComponents(graph);
  assert.deepEqual(
    cycles,
    [],
    `发现运行期值循环（初始化顺序会决定拿到的是完整模块还是 undefined）：\n${cycles
      .map((component) => component.join('\n  ↕ '))
      .join('\n---\n')}`,
  );

  // 反控：真正的问题边确实被检测逻辑看见了 —— auth 不能再 import 那三个缓存模块。
  const authEdges = graph.get('lib/auth.ts') ?? [];
  for (const forbidden of ['lib/dmThreadCache.ts', 'lib/subagentsFetch.ts', 'lib/transcriptCache.ts']) {
    assert.equal(authEdges.includes(forbidden), false, `lib/auth.ts 不许 import ${forbidden}（会让 13 文件环复活）`);
  }
});

test('同名目录不算模块：auth → api → api/client → auth 这种环必须被抓住', () => {
  // 真实仓库里 `lib/api.ts` 旁边就有 `lib/api/`。旧解析器用 existsSync，`./api` 先命中目录，
  // 桶文件掉出图外，下面这个环会报 cycles=0。这里把那一幕缩成一个临时目录。
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-value-cycle-'));
  try {
    fs.mkdirSync(path.join(root, 'api'));
    fs.writeFileSync(path.join(root, 'auth.css'), 'body{}\n');
    fs.writeFileSync(
      path.join(root, 'auth.ts'),
      "import { api } from './api';\nimport './auth.css';\nexport const auth = api;\n",
    );
    fs.writeFileSync(
      path.join(root, 'api.ts'),
      "export { client } from './api/client';\nexport const api = 1;\n",
    );
    fs.writeFileSync(
      path.join(root, 'api/client.ts'),
      "import { auth } from '../auth';\nexport const client = auth;\n",
    );

    const files = ['auth.ts', 'api.ts', 'api/client.ts'];
    const graph = new Map<string, string[]>();
    for (const relPath of files) {
      const text = fs.readFileSync(path.join(root, relPath), 'utf8');
      graph.set(relPath, collectValueEdges(parseText(relPath, text).program, relPath, root));
    }

    assert.deepEqual(danglingEdges(graph), [], '夹具图的每条边两端都必须是模块文件');
    assert.deepEqual(graph.get('auth.ts'), ['api.ts'], './api 必须落到 api.ts；auth.css 不是值边');
    const cycles = stronglyConnectedComponents(graph);
    assert.deepEqual(cycles, [['api.ts', 'api/client.ts', 'auth.ts']]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('锁屏 / 退出登录仍然清空全部内存缓存（onAuthRequired 的注册没漏）', async () => {
  const auth = await importWeb<{
    markAuthRequired: () => void;
    resetAuthState: () => void;
    onAuthRequired: (cleanup: () => void) => () => void;
  }>('lib/auth');
  const transcriptCache = await importWeb<any>('lib/transcriptCache');
  const dmCache = await importWeb<any>('lib/dmThreadCache');
  const subagents = await importWeb<any>('lib/subagentsFetch');

  auth.resetAuthState();

  transcriptCache.putMemoryCachedTranscript({
    botId: 'bot-lock',
    conversationId: 'c-lock',
    entries: [{ id: 'e1', seq: 1 }],
    truncated: false,
    entriesCursor: null,
  });
  dmCache.setCachedDmConversationId('bot-lock', 'c-lock');

  assert.ok(transcriptCache.getMemoryCachedTranscript('bot-lock', 'c-lock'), '会话正文缓存应当先有内容');
  assert.equal(dmCache.getCachedDmConversationId('bot-lock'), 'c-lock');

  auth.markAuthRequired();

  assert.equal(transcriptCache.getMemoryCachedTranscript('bot-lock', 'c-lock'), null, '锁屏必须清空会话正文 LRU');
  assert.equal(dmCache.getCachedDmConversationId('bot-lock'), null, '锁屏必须清空 DM cid 缓存');

  auth.resetAuthState();

  // 观察者本身可注销（测试与将来可能的动态卸载用）。
  const calls: string[] = [];
  const off = auth.onAuthRequired(() => calls.push('hit'));
  auth.markAuthRequired();
  assert.deepEqual(calls, ['hit'], '注册的清理函数必须在锁屏时被调用');
  off();
  auth.resetAuthState();
  auth.markAuthRequired();
  assert.deepEqual(calls, ['hit'], '注销之后不该再被调用');

  // `clearSubagentInflightCache` 仍是可用的公开出口（测试与 store 复位在用）。
  assert.equal(typeof subagents.clearSubagentInflightCache, 'function');
  auth.resetAuthState();
});
