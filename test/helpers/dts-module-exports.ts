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
 */
import { parseSync } from 'oxc-parser';

type AstNode = { type: string; [key: string]: any };

export interface AmbientModuleExports {
  /** 具名值导出（export const/let/var/function/class/enum，含 export declare …），保留声明顺序与重复项。 */
  namedExports: string[];
  /** 是否声明了 `export default`（值导出，不计入 namedExports）。 */
  hasDefaultExport: boolean;
  /** 同名 `declare module '<specifier>'` 块的数量（单引号 / 双引号写法都算）。 */
  moduleBlockCount: number;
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
  let hasDefaultExport = false;
  let moduleBlockCount = 0;

  for (const node of program.body as AstNode[]) {
    if (node.type !== 'TSModuleDeclaration') continue;
    const id = node.id;
    const moduleName =
      id?.type === 'Literal' || id?.type === 'StringLiteral'
        ? id.value
        : id?.type === 'Identifier'
          ? id.name
          : undefined;
    if (moduleName !== specifier) continue;
    moduleBlockCount += 1;
    const block = node.body;
    if (!block || block.type !== 'TSModuleBlock') continue;

    for (const stmt of block.body as AstNode[]) {
      if (stmt.type === 'ExportDefaultDeclaration') {
        hasDefaultExport = true;
        continue;
      }
      if (stmt.type !== 'ExportNamedDeclaration') continue;
      const decl = stmt.declaration;
      if (!decl) continue; // `export { … }` 不在本 helper 的具名值导出口径内
      if (TYPE_ONLY_DECLARATION_TYPES.has(decl.type)) continue;
      if (VALUE_DECLARATION_TYPES.has(decl.type)) {
        if (decl.type === 'VariableDeclaration') {
          for (const declarator of decl.declarations ?? []) {
            namedExports.push(...collectBindingNames(declarator.id, fileName));
          }
        } else {
          const name = decl.id?.name;
          if (typeof name !== 'string' || name.length === 0) {
            throw new Error(`${fileName} 中存在无法取名的 ${decl.type} 具名导出`);
          }
          namedExports.push(name);
        }
        continue;
      }
      throw new Error(`${fileName} 中出现未支持的导出声明类型：${decl.type}`);
    }
  }

  return { namedExports, hasDefaultExport, moduleBlockCount };
}
