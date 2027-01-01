/**
 * 依赖图分析与棘轮判定：值循环（Tarjan 强连通分量）、跨层导入违规与单文件行数棘轮。
 */
import { IMPORT_RULES, MAX_LINES } from './rules.mjs';

/**
 * Tarjan。返回「A 求值时可能需要 B，而 B 求值时可能需要 A」的集合：
 *
 * - size > 1 的强连通分量；
 * - size === 1 **且自己有一条指向自己的边**的分量 —— 自环（文件 import 自己），初始化照样拿不到东西。
 *
 * 第二类必须显式判断：Tarjan 给自环的也是一个单点分量，和「没环的孤立节点」长得一模一样。旧代码一句
 * `length > 1` 把它们一起丢了 —— 注释写着算自环，代码不算，说的就是这种洞。
 */
function stronglyConnectedComponents(graph) {
  let counter = 0;
  const index = new Map();
  const low = new Map();
  const onStack = new Set();
  const stack = [];
  const components = [];

  const connect = (node) => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);

    for (const next of graph.get(node) ?? []) {
      if (!index.has(next)) {
        connect(next);
        low.set(node, Math.min(low.get(node), low.get(next)));
      } else if (onStack.has(next)) {
        low.set(node, Math.min(low.get(node), index.get(next)));
      }
    }

    if (low.get(node) === index.get(node)) {
      const component = [];
      let popped;
      do {
        popped = stack.pop();
        onStack.delete(popped);
        component.push(popped);
      } while (popped !== node);
      components.push(component.sort());
    }
  };

  for (const node of graph.keys()) {
    if (!index.has(node)) connect(node);
  }
  return components.filter(
    (component) => component.length > 1 || (graph.get(component[0]) ?? []).includes(component[0]),
  );
}

/** 一个循环怎么念：多点是 `A ↕ B`；自环必须点名，否则读起来像个普通文件。 */
export function describeCycle(component, separator) {
  if (component.length === 1) return `${component[0]}（import 自己）`;
  return component.join(separator);
}

export function checkValueCycles(edges) {
  const graph = new Map();
  for (const edge of edges) {
    // 只有 value 边参与初始化顺序：type 边被擦除，dynamic 边调用时才求值。
    if (edge.kind !== 'value') continue;
    const outgoing = graph.get(edge.from) ?? [];
    if (!outgoing.includes(edge.to)) outgoing.push(edge.to);
    graph.set(edge.from, outgoing);
  }
  return stronglyConnectedComponents(graph);
}

/**
 * 违规的跨层边，按 `from -> to` 收拢。
 *
 * 同一条边可能既被 `import {x}` 又被 `import type {T}` 命中；基线记的是**种类集合**，所以「type 升级成
 * value」这种变坏也能被抓到（见 {@link isCoveredByBaseline}）。
 */
export function collectImportViolations(edges) {
  const violations = new Map(); // 'from -> to' → { from, to, kinds:Set, rules:Set }
  for (const edge of edges) {
    for (const rule of IMPORT_RULES) {
      if (!rule.from.some((pattern) => pattern.test(edge.from))) continue;
      if (!rule.to.some((pattern) => pattern.test(edge.to))) continue;
      if (rule.allow.some((pattern) => pattern.test(edge.to))) continue;
      const key = `${edge.from} -> ${edge.to}`;
      const existing = violations.get(key) ?? { from: edge.from, to: edge.to, kinds: new Set(), rules: new Set() };
      existing.kinds.add(edge.kind);
      existing.rules.add(rule.id);
      violations.set(key, existing);
    }
  }
  return violations;
}

/**
 * 基线覆盖判定。`value` 覆盖 `type`（value 意味着更强的依赖），反过来不行。
 *
 * 所以：`import type` 改成真 import 会红；在已有 value 违规旁边再加一条 `import type` 不会红 —— 那条边本来就
 * 已经在基线里了，多一种更弱的写法没有让架构更糟。
 */
export function isCoveredByBaseline(baselineKinds, actualKinds) {
  const covered = new Set(baselineKinds);
  if (covered.has('value')) covered.add('type');
  return actualKinds.every((kind) => covered.has(kind));
}

export function collectLineViolations(files, baseline) {
  const grown = []; // 基线里的文件又长了
  const added = []; // 不在基线里的文件超过阈值
  const stale = []; // 基线里的文件已经掉到阈值以下，条目该划掉

  for (const [relative, lines] of files) {
    const bound = baseline[relative];
    if (bound === undefined) {
      if (lines > MAX_LINES) added.push({ relative, lines });
      continue;
    }
    if (lines > bound) grown.push({ relative, lines, bound });
    else if (lines <= MAX_LINES) stale.push({ relative, lines });
  }

  // 基线里有、仓库里已经没有的文件同样是过时条目。
  for (const relative of Object.keys(baseline)) {
    if (!files.has(relative)) stale.push({ relative, lines: 0, missing: true });
  }

  return { grown, added, stale };
}
