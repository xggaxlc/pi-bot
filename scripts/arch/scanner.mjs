/**
 * 源码树遍历与单遍扫描：收集文件行数、模块依赖边、悬空边与 contracts 禁用外部依赖。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';
import { isFile, readAliases, resolveSpecifiers } from './aliases.mjs';
import { classifyDeclaration, extractSpecifier, walkAst } from './ast-imports.mjs';
import { CONTRACTS_FORBIDDEN_EXTERNAL, IMPORT_EXTENSIONS, ROOTS, SOURCE_EXTENSIONS } from './rules.mjs';

function walkSources(root, extensions, directory = root) {
  const absolute = path.join(root, directory);
  if (!fs.existsSync(absolute)) return [];
  const found = [];
  for (const entry of fs.readdirSync(absolute, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name.startsWith('.')) continue;
    const child = path.join(directory, entry.name);
    if (entry.isDirectory()) found.push(...walkSources(root, extensions, child));
    else if (extensions.some((extension) => entry.name.endsWith(extension))) found.push(child);
  }
  return found;
}

/**
 * 一次遍历收齐两件事：**依赖边**（给跨层规则）与**行数**（给棘轮）。两棵树的每个文件只读一次、只解析一次。
 */
export function scan(root) {
  const files = new Map(); // 相对路径 → 行数
  const edges = []; // { from, to, kind, specifier }
  const contractExternals = []; // { from, specifier }
  const aliases = readAliases(root);

  for (const directory of ROOTS) {
    for (const relative of walkSources(root, SOURCE_EXTENSIONS, directory)) {
      const absolute = path.join(root, relative);
      const text = fs.readFileSync(absolute, 'utf-8');
      // 与 `wc -l` 同一个口径：数换行符。末尾没换行的最后一行不算，正是 `wc -l` 的行为，基线才对得上。
      files.set(relative, (text.match(/\n/g) ?? []).length);
      if (!IMPORT_EXTENSIONS.some((extension) => relative.endsWith(extension))) continue;

      const { program } = parseSync(absolute, text);
      if (!program) continue;
      walkAst(program, (node, requireShadowed) => {
        const kind = classifyDeclaration(node, requireShadowed);
        if (kind === undefined) return;
        const specifier = extractSpecifier(node);
        if (typeof specifier !== 'string') return;
        if (/^src\/contracts(?:\.ts$|\/)/.test(relative) && CONTRACTS_FORBIDDEN_EXTERNAL.test(specifier)) {
          contractExternals.push({ from: relative, specifier });
        }
        for (const to of resolveSpecifiers(root, relative, specifier, aliases)) {
          edges.push({ from: relative, to, kind, specifier });
        }
      });
    }
  }

  // 图必须闭合：每条边的目标都得是扫到的模块文件。落到目录（同名目录遮蔽）、落到扫不到的扩展名（`.cjs`、
  // `.d.ts`）、或者压根不存在，都意味着这条边在图上是个没有出边也没有入边的幽灵 —— 环会从它身上漏过去。
  // 所以这里不静默丢弃，一律登记下来交给 main 报错。
  const dangling = edges
    .filter((edge) => !files.has(edge.to))
    .map((edge) => ({ ...edge, existsAsFile: isFile(path.join(root, edge.to)) }));

  return { files, edges, dangling, contractExternals };
}
