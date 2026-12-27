/**
 * Ambient `.d.ts` 模块导出的 AST 解析（供「pi-bot/client 五方一致性」第 5 方使用）。
 *
 * 为什么不用正则 + `indexOf('\n}')` 切片（#1133 合后复审实测的两个假绿）：
 * - 注释 / 字符串里写 `export const LayoutGroup: …` 也能被正则扫到，真声明被注释掉测试照样绿；
 * - TypeScript 会把多个同名 `declare module 'pi-bot/client'` 块合并成一个模块，但只切首块
 *   看不到后续块里追加的导出（tsc 也过，运行时 shim 却不导出它）。
 *
 * 这里用 `oxc-parser` 只看真正的语句节点，并把**所有**同名模块块都收集出来：
 * 具名值导出按合并后的集合返回，块数由调用方断言（只允许一块）。
 *
 * fail-closed（PR #1140 review）：凡是静态核对不了 / 运行时 shim 表达不了的导出形态一律抛错，
 * 绝不静默跳过——
 * - `export { … }` / `export { … } from '…'` 按导出的名字计入具名导出（别名取导出名），
 *   导出名为 `default` 时置 `hasDefaultExport`；type-only(`export type { … }` / `export { type X }`) 跳过；
 * - 非 type-only 的 `export *`（含 `export * as ns`）抛错（运行期 shim 不导出这些名字）；
 * - `export =`、`export as namespace` 抛错；
 * - `export default` 必须是值声明，`export default interface` 等纯类型默认导出抛错。
 */
import { parseSync } from 'oxc-parser';

type AstNode = { type: string; [key: string]: any };

export interface AmbientModuleExports {
  /** 具名值导出（export const/let/var/function/class/enum、export { … } 重导出），保留声明顺序与重复项。 */
  namedExports: string[];
  /** 是否声明了运行时 `export default`（含 `export { x as default }`；纯类型默认导出会抛错而不是置 true）。 */
  hasDefaultExport: boolean;
  /** 同名 `declare module '<specifier>'` 块的数量（单引号 / 双引号写法都算）。 */
  moduleBlockCount: number;
  /** 该模块块里 `export interface` 的字段名（按接口名索引），用于核对 SDK 默认导出接口的漂移。 */
  interfaceFields: Record<string, string[]>;
}

const VALUE_DECLARATION_TYPES = new Set([
  'VariableDeclaration',
  'FunctionDeclaration',
  'TSDeclareFunction',
  'ClassDeclaration',
  'TSEnumDeclaration',
]);

const TYPE_ONLY_DECLARATION_TYPES = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration']);

function collectBindingNames(pattern: AstNode | null | undefined, fileName: string): string[] {
  if (!pattern) return [];
  switch (pattern.type) {
    case 'Identifier':
      return [pattern.name];
    case 'ObjectPattern':
      return (pattern.properties ?? []).flatMap((prop: AstNode) =>
        prop.type === 'RestElement'
          ? collectBindingNames(prop.argument, fileName)
          : collectBindingNames(prop.value ?? prop.key, fileName),
      );
    case 'ArrayPattern':
      return (pattern.elements ?? []).flatMap((el: AstNode | null) =>
        el ? collectBindingNames(el.type === 'RestElement' ? el.argument : el, fileName) : [],
      );
    case 'AssignmentPattern':
      return collectBindingNames(pattern.left, fileName);
    case 'RestElement':
      return collectBindingNames(pattern.argument, fileName);
    default:
      throw new Error(`${fileName} 中出现不支持的绑定模式：${pattern.type}`);
  }
}

function staticNameOf(node: AstNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' || node.type === 'StringLiteral') {
    return typeof node.value === 'string' ? node.value : undefined;
  }
  return undefined;
}

function collectInterfaceFields(decl: AstNode, interfaceFields: Record<string, string[]>): void {
  const name = decl.id?.name;
  if (typeof name !== 'string' || name.length === 0) return;
  const fields = interfaceFields[name] ?? (interfaceFields[name] = []);
  for (const member of decl.body?.body ?? []) {
    if (member.type !== 'TSPropertySignature' && member.type !== 'TSMethodSignature') continue;
    const keyName = staticNameOf(member.key);
    if (typeof keyName === 'string') fields.push(keyName);
  }
}

export function parseAmbientModuleExports(
  source: string,
  specifier: string,
  fileName = 'ambient.d.ts',
): AmbientModuleExports {
  const { program, errors } = parseSync(fileName, source);
  const fatal = (errors ?? []).filter((e: any) => (e?.severity ?? 'Error') === 'Error');
  if (fatal.length > 0) {
    const first: any = fatal[0];
    throw new Error(
      `oxc-parser 解析 ${fileName} 失败（共 ${fatal.length} 条）：${first.message}` +
        (first.codeframe ? `\n${first.codeframe}` : ''),
    );
  }

  const namedExports: string[] = [];
  const interfaceFields: Record<string, string[]> = {};
  let hasDefaultExport = false;
  let moduleBlockCount = 0;

  for (const node of program.body as AstNode[]) {
    if (node.type !== 'TSModuleDeclaration') continue;
    const id = node.id;
    // 只认 string literal 的 `declare module '…'`（单/双引号都归一为同一个字符串值），
    // 不认 `declare namespace` / identifier 写法。
    if (id?.type !== 'Literal' && id?.type !== 'StringLiteral') continue;
    if (id.value !== specifier) continue;
    moduleBlockCount += 1;
    const block = node.body;
    if (!block || block.type !== 'TSModuleBlock') {
      throw new Error(
        `${fileName} 的 declare module '${specifier}' 不是普通模块块（body=${block?.type ?? 'missing'}）`,
      );
    }

    for (const stmt of block.body as AstNode[]) {
      if (stmt.type === 'ExportDefaultDeclaration') {
        const decl = stmt.declaration;
        if (!decl) throw new Error(`${fileName} 的 export default 缺少声明`);
        if (TYPE_ONLY_DECLARATION_TYPES.has(decl.type)) {
          throw new Error(
            `${fileName} 的 export default 必须是值声明，不能是纯类型 ${decl.type}（没有运行时默认导出）`,
          );
        }
        hasDefaultExport = true;
        continue;
      }

      if (stmt.type === 'ExportNamedDeclaration') {
        const decl = stmt.declaration;
        if (decl) {
          // 注意：oxc 会把 `export declare const x` 的 stmt.exportKind 标成 'type'，
          // 带声明的导出只能看声明节点类型，不能按 exportKind 过滤。
          if (TYPE_ONLY_DECLARATION_TYPES.has(decl.type)) {
            if (decl.type === 'TSInterfaceDeclaration') collectInterfaceFields(decl, interfaceFields);
            continue;
          }
          if (!VALUE_DECLARATION_TYPES.has(decl.type)) {
            throw new Error(`${fileName} 中出现未支持的导出声明类型：${decl.type}`);
          }
          if (decl.type === 'VariableDeclaration') {
            for (const declarator of decl.declarations ?? []) {
              namedExports.push(...collectBindingNames(declarator.id, fileName));
            }
          } else {
            // `export const enum` 也按具名值导出计入（fail-closed：任何额外名字都会被集合比对照出）。
            const name = staticNameOf(decl.id);
            if (typeof name !== 'string' || name.length === 0) {
              throw new Error(`${fileName} 中存在无法取名的 ${decl.type} 具名导出`);
            }
            namedExports.push(name);
          }
          continue;
        }

        // `export { … }` / `export { … } from '…'`：按导出名计入（别名取 as 后的名字）。
        if (stmt.exportKind === 'type') continue; // `export type { … }`
        for (const spec of stmt.specifiers ?? []) {
          if (spec.type !== 'ExportSpecifier') {
            throw new Error(`${fileName} 中出现未支持的导出说明符：${spec.type}`);
          }
          if (spec.exportKind === 'type') continue; // 行内 `export { type X }`
          const name = staticNameOf(spec.exported);
          if (typeof name !== 'string' || name.length === 0) {
            throw new Error(`${fileName} 的导出说明符缺少导出名`);
          }
          if (name === 'default') {
            hasDefaultExport = true;
          } else {
            namedExports.push(name);
          }
        }
        continue;
      }

      if (stmt.type === 'ExportAllDeclaration') {
        if (stmt.exportKind === 'type') continue; // `export type *` / `export type * as ns`：纯类型，无运行时值
        throw new Error(
          `${fileName} 出现非 type-only 的 export *（含 export * as）：运行期 shim 不导出这些名字，无法静态核对导出集合`,
        );
      }

      if (stmt.type === 'TSExportAssignment') {
        throw new Error(`${fileName} 不支持 export =：导出的具体名字无法静态核对`);
      }

      if (stmt.type === 'TSNamespaceExportDeclaration') {
        throw new Error(`${fileName} 不支持 export as namespace：这是全局 UMD 命名空间声明，无法核对模块导出清单`);
      }
    }
  }

  return { namedExports, hasDefaultExport, moduleBlockCount, interfaceFields };
}
