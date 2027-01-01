#!/usr/bin/env node
/**
 * 架构守卫（T7）。三条规则各自只能用一种方式变绿：**修掉**，不能靠「再多一条也能过」。
 *
 * 1. **运行期值循环必须为 0**（`src/` 与 `web/src/`）。真解析 AST（区分 `value`、`dynamic` 与 `type`），
 *    并且要求依赖图闭合 —— 解析不出来的相对/别名 import 一律报错，不静默丢弃。
 * 2. **禁止的跨层导入**（规则表见 `./arch/rules.mjs`），走基线登记（新增红、升级红、过时红）。
 * 3. **单文件行数棘轮**（阈值见 `./arch/rules.mjs` 的 `MAX_LINES`）。
 *
 * 用法：
 *
 * ```
 * node scripts/check-arch.mjs                  # 查（CI / pre-commit 用这个）
 * node scripts/check-arch.mjs --update         # 按当前状态重写基线（只在修掉违规时用）
 *                                              # 有悬空边或值循环时拒绝重写 —— 那两样都不该被「登记」掉
 * node scripts/check-arch.mjs --root <dir>     # 换根目录（测试用真实脚本跑夹具）
 * ```
 *
 * 退出码：0 通过，1 有违规，2 用法错误。基线文件默认是 `<root>/scripts/check-arch-baseline.json`。
 *
 * 为什么是 `.mjs` 而不是 `.ts`：它进 `npm run check`，且排在最前面 —— 启动开销就是门禁的第一笔成本。
 * 实测纯 node 跑完两棵树约 0.7 秒，套一层 tsx 要多付一次转译器启动。
 */
import path from 'node:path';
import { checkValueCycles, collectImportViolations, describeCycle } from './arch/graph.mjs';
import { collectProblems, readBaseline, writeBaseline } from './arch/report.mjs';
import { BASELINE_RELATIVE, MAX_LINES, ROOTS } from './arch/rules.mjs';
import { scan } from './arch/scanner.mjs';

function parseArgs(argv) {
  const options = { root: process.cwd(), update: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') options.update = true;
    else if (arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) usage('--root 需要一个目录');
      options.root = path.resolve(value);
      i += 1;
    } else if (arg === '--help' || arg === '-h') {
      usage();
    } else {
      usage(`未知参数 ${arg}`);
    }
  }
  return options;
}

function usage(message) {
  if (message) console.error(`check-arch: ${message}`);
  console.error('用法: node scripts/check-arch.mjs [--root <dir>] [--update]');
  process.exit(2);
}

function main() {
  const options = parseArgs(process.argv.slice(2));
  const { files, edges, dangling, contractExternals } = scan(options.root);

  if (files.size === 0) {
    console.error(`check-arch: ${options.root} 下没有扫到源码（${ROOTS.join(' / ')}），不给一个空树发合格证`);
    process.exit(2);
  }

  const cycles = checkValueCycles(edges);
  const violations = collectImportViolations(edges);

  if (options.update) {
    // 图不闭合时**连基线都不写**：少算的边会少算违规，写下去的基线于是比真相小 —— 下次「基线条目已不存在」
    // 反而变成噪声，最糟的情况下把一条真违规悄悄洗白。先修解析，再重写基线。
    if (dangling.length > 0) {
      console.error(`check-arch: ✖ ${dangling.length} 条依赖边解析不到模块文件，拒绝重写基线（会少算违规）：`);
      for (const { from, specifier, to } of dangling) console.error(`  ${from} → ${specifier}（解析成 ${to}）`);
      process.exit(1);
    }
    const written = writeBaseline(options.root, { violations, files });
    console.log(
      `check-arch: 基线已重写（${Object.keys(written.imports).length} 条跨层违规，`
        + `${Object.keys(written.fileLines).length} 个文件超过 ${MAX_LINES} 行）`,
    );
    // 值循环不是「存量问题」，塞不进基线；重写完照样要红。
    if (cycles.length > 0) {
      console.error(`check-arch: 注意 —— 还有 ${cycles.length} 个值循环，基线救不了它们：`);
      for (const component of cycles) console.error(`  ${describeCycle(component, ' ↕ ')}`);
      process.exit(1);
    }
    process.exit(0);
  }

  const baseline = readBaseline(options.root);
  const problems = collectProblems({ files, dangling, cycles, contractExternals, violations, baseline });

  if (problems.length > 0) {
    console.error(`check-arch: ✖ ${problems.length} 组问题\n`);
    console.error(problems.join('\n\n'));
    console.error(`\n共 ${files.size} 个文件、${edges.length} 条依赖边；基线 ${path.join(options.root, BASELINE_RELATIVE)}`);
    process.exit(1);
  }

  console.log(
    `check-arch: ✓ ${files.size} 个文件、${edges.length} 条依赖边、0 个值循环；`
      + `${Object.keys(baseline.imports).length} 条跨层违规、${Object.keys(baseline.fileLines).length} 个超长文件（都在基线里）`,
  );
  process.exit(0);
}

main();
