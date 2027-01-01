/**
 * 基线文件读写与诊断报告格式化。
 */
import fs from 'node:fs';
import path from 'node:path';
import { collectLineViolations, describeCycle, isCoveredByBaseline } from './graph.mjs';
import { BASELINE_RELATIVE, IMPORT_RULES, MAX_LINES } from './rules.mjs';

export function readBaseline(root) {
  const file = path.join(root, BASELINE_RELATIVE);
  if (!fs.existsSync(file)) return { imports: {}, fileLines: {} };
  const parsed = JSON.parse(fs.readFileSync(file, 'utf-8'));
  return {
    imports: parsed.imports ?? {},
    fileLines: parsed.fileLines ?? {},
  };
}

/**
 * 重写基线。**只在修掉违规之后跑**：它会把当前状态当成新基线，所以跑之前先确认 diff 里只有变少的东西。
 *
 * 行数只在超过阈值时登记，写成当前值 —— 半修的文件（2487 → 2000）因此会把棘轮收紧到 2000，不会白送回去。
 */
export function writeBaseline(root, { violations, files }) {
  const imports = {};
  for (const key of [...violations.keys()].sort()) {
    imports[key] = [...violations.get(key).kinds].sort();
  }
  const fileLines = {};
  for (const relative of [...files.keys()].sort()) {
    const lines = files.get(relative);
    if (lines > MAX_LINES) fileLines[relative] = lines;
  }
  const file = path.join(root, BASELINE_RELATIVE);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify({ imports, fileLines }, null, 2)}\n`);
  return { imports, fileLines };
}

/** 汇总所有违反项为可读的错误段落数组；返回空数组表示全部通过。 */
export function collectProblems({ files, dangling, cycles, contractExternals, violations, baseline }) {
  const problems = [];

  // --- 前条件：依赖图必须闭合。解析不出来的边一旦静默丢弃，环就跟着消失，规则 1 就成了安慰剂。
  if (dangling.length > 0) {
    problems.push(
      `${dangling.length} 条依赖边解析不到模块文件（这些边不在图里，环会从它们身上漏掉）：\n`
        + dangling
          .map(({ from, specifier, to, existsAsFile }) => `    ${from} → ${specifier}（解析成 ${to}，${existsAsFile ? '是文件但不在扫描范围' : '不是文件'}）`)
          .join('\n'),
    );
  }

  // --- 规则 1
  if (cycles.length > 0) {
    problems.push(
      `${cycles.length} 个运行期值循环（初始化顺序会决定拿到完整模块还是 undefined）：\n`
        + cycles.map((component) => `    ${describeCycle(component, '\n    ↕ ')}`).join('\n'),
    );
  }

  if (contractExternals.length > 0) {
    problems.push(
      `${contractExternals.length} 条 src/contracts 禁止的外部运行时依赖（不得引入 node:* / hono / @earendil-works/*）：\n`
        + contractExternals.map(({ from, specifier }) => `    ${from} → ${specifier}`).join('\n'),
    );
  }

  // --- 规则 2
  const newImports = [];
  const upgradedImports = [];
  for (const [key, violation] of violations) {
    const baselineKinds = baseline.imports[key];
    if (baselineKinds === undefined) {
      newImports.push({ key, violation });
    } else if (!isCoveredByBaseline(baselineKinds, [...violation.kinds])) {
      upgradedImports.push({ key, violation, baselineKinds });
    }
  }
  const staleImports = Object.keys(baseline.imports).filter((key) => !violations.has(key)).sort();

  const ruleOf = (id) => IMPORT_RULES.find((rule) => rule.id === id);
  if (newImports.length > 0) {
    problems.push(
      `${newImports.length} 条新的跨层导入：\n`
        + newImports
          .map(({ key, violation }) => {
            const rule = ruleOf([...violation.rules][0]);
            return `    ${key}  [${[...violation.kinds].join('+')}]\n      ${rule.title} —— ${rule.why}`;
          })
          .join('\n'),
    );
  }
  if (upgradedImports.length > 0) {
    problems.push(
      `${upgradedImports.length} 条跨层导入从 type 升级成了运行期依赖：\n`
        + upgradedImports
          .map(({ key, violation, baselineKinds }) => `    ${key}  基线 ${baselineKinds.join('+')} → 现在 ${[...violation.kinds].join('+')}`)
          .join('\n'),
    );
  }
  if (staleImports.length > 0) {
    problems.push(
      `${staleImports.length} 条基线里的跨层违规已经不存在了，请从基线里划掉（否则这个洞以后可以悄悄还回来）：\n`
        + staleImports.map((key) => `    ${key}`).join('\n')
        + '\n  修掉违规后跑 `node scripts/check-arch.mjs --update`。',
    );
  }

  // --- 规则 3
  const { grown, added, stale } = collectLineViolations(files, baseline.fileLines);
  if (grown.length > 0) {
    problems.push(
      `${grown.length} 个基线文件又长了：\n`
        + grown.map(({ relative, lines, bound }) => `    ${relative}  ${lines} 行（基线 ${bound}，多了 ${lines - bound}）`).join('\n'),
    );
  }
  if (added.length > 0) {
    problems.push(
      `${added.length} 个文件超过 ${MAX_LINES} 行且不在基线里：\n`
        + added.map(({ relative, lines }) => `    ${relative}  ${lines} 行`).join('\n'),
    );
  }
  if (stale.length > 0) {
    problems.push(
      `${stale.length} 个行数基线条目已经过时（文件已不超 ${MAX_LINES} 行或已删除），请划掉：\n`
        + stale.map(({ relative, lines, missing }) => `    ${relative}  ${missing ? '文件不存在' : `${lines} 行`}`).join('\n'),
    );
  }

  return problems;
}
