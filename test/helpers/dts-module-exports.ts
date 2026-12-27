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
 * fail-closed（PR #1140 review + 合后复审 P2-1/2/3）：凡是静态核对不了 / 运行时 shim 表达不了的
 * 导出形态一律抛错或显式记录，绝不静默跳过——
 * - `export { … }` / `export { … } from '…'` 按导出的名字计入具名导出（别名取导出名），
 *   导出名为 `default` 时置 `hasDefaultExport`；type-only(`export type { … }` / `export { type X }`) 跳过；
 * - 无 source 的 `export { X }` 指向块内本地纯类型（interface / type alias，且没有同名值声明或 import 绑定）时，
 *   TS 语义就是纯类型导出：不计入 namedExports、不置 hasDefaultExport（P2-1）；
 * - 非 type-only 的 `export *`（含 `export * as ns`）抛错（运行期 shim 不导出这些名字）；
 * - `export =`、`export as namespace` 抛错；
 * - `export default` 必须是值声明，`export default interface` 等纯类型默认导出抛错；
 *   `export default client` / `export { client as default }` 会回溯块内 `const client: T` 的简单类型注解
 *   记入 `defaultTypeName`（`any` / 无注解 / 非简单标识符 / class|function|表达式 → undefined，调用方据此拒绝，P2-2）；
 * - 接口字段收集：严格接口带 `extends` 继承子句抛错；索引签名 / 调用签名 / 构造签名 / 无法取名的成员
 *   对所有被收集接口一律抛错（不再静默跳过，P2-3）。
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
  /**
   * `export default` 实际绑定的类型名：仅当默认导出是块内 `const x: T`（或 `export const x: T`）的
   * 简单 `TSTypeReference` 标识符（`export default x` / `export { x as default }`）时给出，
   * 如 `const client: PiBotClientSdk;` → `'PiBotClientSdk'`。
   * `any` / 无类型注解 / 非简单标识符（字面量类型、qualified name、带泛型实参的引用）/
   * `export default class|function|表达式` → `undefined`。调用方必须断言它等于期望的 SDK 接口名。
   */
  defaultTypeName: string | undefined;
}

export interface ParseAmbientModuleExportsOptions {
  /**
   * 需要严格 fail-closed 核对 `extends` 的接口名（默认：全部被收集的 `export interface`）。
   * 被列为严格的接口若带 `extends` 继承子句 → 抛错（继承来的成员无法静态计入 interfaceFields）。
   * 真实 `pi-bot-client.d.ts` 里 React Props 等接口带 extends 但与被测 default 导出无关，
   * 五方测试只把 `PiBotClientSdk` 列为严格接口；未列出的接口只收集自身声明的字段。
   * 未支持成员（索引/调用/构造签名等）与无法取名的成员对所有被收集接口都抛错。
   */
  strictInterfaces?: readonly string[];
}

const VALUE_DECLARATION_TYPES = new Set([
  'VariableDeclaration',
  'FunctionDeclaration',
  'TSDeclareFunction',
  'ClassDeclaration',
  'TSEnumDeclaration',
]);

const TYPE_ONLY_DECLARATION_TYPES = new Set(['TSInterfaceDeclaration', 'TSTypeAliasDeclaration']);

const SUPPORTED_INTERFACE_MEMBER_TYPES = new Set(['TSPropertySignature', 'TSMethodSignature']);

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

/** 只认简单 `TSTypeReference`（`Identifier` 且无泛型实参）：`const x: Foo` → `'Foo'`，其它一律 undefined。 */
function simpleTypeReferenceName(typeNode: AstNode | null | undefined): string | undefined {
  if (!typeNode || typeNode.type !== 'TSTypeReference') return undefined;
  if (typeNode.typeArguments != null) return undefined;
  const typeName = typeNode.typeName;
  if (!typeName || typeName.type !== 'Identifier') return undefined;
  return typeof typeName.name === 'string' && typeName.name.length > 0 ? typeName.name : undefined;
}

function annotatedTypeNameOf(id: AstNode | null | undefined): string | undefined {
  if (!id || id.type !== 'Identifier') return undefined;
  const annotation = id.typeAnnotation;
  if (!annotation || annotation.type !== 'TSTypeAnnotation') return undefined;
  return simpleTypeReferenceName(annotation.typeAnnotation);
}

interface ModuleBlockScope {
  /** 块内带运行时值绑定的本地名字（const/function/class/enum/namespace/import/默认 class|function）。 */
  valueBoundNames: Set<string>;
  /** 块内纯类型声明的本地名字（interface / type alias）；是否纯类型导出还要排除同名值绑定。 */
  typeOnlyNames: Set<string>;
  /** 本地变量声明的简单类型注解名（`const client: PiBotClientSdk` → `client` → `'PiBotClientSdk'`）。 */
  variableTypeNames: Map<string, string>;
}

interface InterfaceCollectionContext {
  fileName: string;
  interfaceFields: Record<string, string[]>;
  /** null = 全部接口严格核对 extends（默认）。 */
  strictInterfaces: ReadonlySet<string> | null;
}

function describeHeritageClause(heritage: AstNode): string {
  const expr = heritage?.expression;
  if (expr?.type === 'Identifier' && typeof expr.name === 'string') return expr.name;
  if (expr?.type === 'MemberExpression') {
    const objectName = expr.object?.type === 'Identifier' ? expr.object.name : (expr.object?.type ?? '?');
    const propertyName = staticNameOf(expr.property);
    return propertyName ? `${objectName}.${propertyName}` : 'MemberExpression';
  }
  return expr?.type ?? 'unknown';
}

function collectInterfaceFields(decl: AstNode, ctx: InterfaceCollectionContext): void {
  const name = decl.id?.name;
  if (typeof name !== 'string' || name.length === 0) {
    throw new Error(`${ctx.fileName} 中存在无法取名的 export interface`);
  }
  const heritage = (decl.extends ?? []) as AstNode[];
  const strict = ctx.strictInterfaces === null || ctx.strictInterfaces.has(name);
  if (strict && heritage.length > 0) {
    throw new Error(
      `${ctx.fileName} 的接口 ${name} 带 extends 继承子句（${heritage.map(describeHeritageClause).join(', ')}），` +
        '继承来的成员无法静态计入 interfaceFields（fail-closed）',
    );
  }
  const fields = ctx.interfaceFields[name] ?? (ctx.interfaceFields[name] = []);
  for (const member of decl.body?.body ?? []) {
    if (!SUPPORTED_INTERFACE_MEMBER_TYPES.has(member.type)) {
      throw new Error(
        `${ctx.fileName} 的接口 ${name} 含未支持的成员类型 ${member.type}（索引/调用/构造签名无法静态核对字段集合，fail-closed）`,
      );
    }
    const keyName = staticNameOf(member.key);
    if (typeof keyName !== 'string' || keyName.length === 0) {
      throw new Error(
        `${ctx.fileName} 的接口 ${name} 含无法静态取名的成员（${member.key?.type ?? 'missing'}），fail-closed`,
      );
    }
    fields.push(keyName);
  }
}

function registerVariableDeclarations(decl: AstNode, scope: ModuleBlockScope, fileName: string): void {
  for (const declarator of decl.declarations ?? []) {
    for (const name of collectBindingNames(declarator.id, fileName)) {
      scope.valueBoundNames.add(name);
    }
    if (declarator.id?.type === 'Identifier') {
      const typeName = annotatedTypeNameOf(declarator.id);
      if (typeof typeName === 'string') scope.variableTypeNames.set(declarator.id.name, typeName);
    }
  }
}

function registerDeclaration(
  decl: AstNode,
  scope: ModuleBlockScope,
  fileName: string,
  interfaceCtx: InterfaceCollectionContext,
  exported: boolean,
): void {
  switch (decl.type) {
    case 'TSInterfaceDeclaration': {
      const name = decl.id?.name;
      if (typeof name === 'string' && name.length > 0) scope.typeOnlyNames.add(name);
      if (exported) collectInterfaceFields(decl, interfaceCtx);
      return;
    }
    case 'TSTypeAliasDeclaration': {
      const name = decl.id?.name;
      if (typeof name === 'string' && name.length > 0) scope.typeOnlyNames.add(name);
      return;
    }
    case 'VariableDeclaration':
      registerVariableDeclarations(decl, scope, fileName);
      return;
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
    case 'ClassDeclaration':
    case 'TSEnumDeclaration': {
      const name = decl.id?.name;
      if (typeof name === 'string' && name.length > 0) scope.valueBoundNames.add(name);
      return;
    }
    case 'TSModuleDeclaration': {
      const id = decl.id;
      if (id?.type === 'Identifier' && typeof id.name === 'string') scope.valueBoundNames.add(id.name);
      return;
    }
    case 'TSImportEqualsDeclaration': {
      const id = decl.id;
      if (id?.type === 'Identifier' && typeof id.name === 'string') scope.valueBoundNames.add(id.name);
      return;
    }
    default:
      return;
  }
}

function registerStatementDeclarations(
  stmt: AstNode,
  scope: ModuleBlockScope,
  fileName: string,
  interfaceCtx: InterfaceCollectionContext,
): void {
  switch (stmt.type) {
    case 'ExportNamedDeclaration': {
      const decl = stmt.declaration;
      if (decl) registerDeclaration(decl, scope, fileName, interfaceCtx, true);
      return;
    }
    case 'ExportDefaultDeclaration': {
      const decl = stmt.declaration;
      if (decl && (decl.type === 'ClassDeclaration' || decl.type === 'FunctionDeclaration')) {
        const name = decl.id?.name;
        if (typeof name === 'string' && name.length > 0) scope.valueBoundNames.add(name);
      }
      return;
    }
    case 'ImportDeclaration': {
      for (const spec of stmt.specifiers ?? []) {
        const localName = spec?.local?.name;
        if (typeof localName === 'string' && localName.length > 0) scope.valueBoundNames.add(localName);
      }
      return;
    }
    default:
      // 非导出语句（本地 interface/type/const/function/…）：只登记本地绑定，不参与导出清单。
      registerDeclaration(stmt, scope, fileName, interfaceCtx, false);
  }
}

function isLocalTypeOnlyBinding(name: string, scope: ModuleBlockScope): boolean {
  return scope.typeOnlyNames.has(name) && !scope.valueBoundNames.has(name);
}

export function parseAmbientModuleExports(
  source: string,
  specifier: string,
  fileName = 'ambient.d.ts',
  options: ParseAmbientModuleExportsOptions = {},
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
  let defaultTypeName: string | undefined;
  let moduleBlockCount = 0;

  const blocks: AstNode[] = [];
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
    blocks.push(block);
  }

  const strictInterfaces = options.strictInterfaces ? new Set(options.strictInterfaces) : null;
  const interfaceCtx: InterfaceCollectionContext = { fileName, interfaceFields, strictInterfaces };
  const scope: ModuleBlockScope = {
    valueBoundNames: new Set(),
    typeOnlyNames: new Set(),
    variableTypeNames: new Map(),
  };

  // 第一遍：收集所有同名块里的本地声明与接口字段（TS 声明合并，跨块也可见）。
  for (const block of blocks) {
    for (const stmt of block.body as AstNode[]) {
      registerStatementDeclarations(stmt, scope, fileName, interfaceCtx);
    }
  }

  if (strictInterfaces) {
    for (const name of strictInterfaces) {
      if (!Object.prototype.hasOwnProperty.call(interfaceFields, name)) {
        throw new Error(
          `${fileName} 指定的严格接口 ${name} 未声明为 export interface，无法完成 fail-closed 核对`,
        );
      }
    }
  }

  // 第二遍：按声明顺序核对导出形态。
  for (const block of blocks) {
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
        if (decl.type === 'Identifier' && typeof decl.name === 'string') {
          if (isLocalTypeOnlyBinding(decl.name, scope)) {
            throw new Error(`${fileName} 的 export default 指向本地纯类型 ${decl.name}（没有运行时默认导出）`);
          }
          defaultTypeName = scope.variableTypeNames.get(decl.name);
        }
        continue;
      }

      if (stmt.type === 'ExportNamedDeclaration') {
        const decl = stmt.declaration;
        if (decl) {
          // 注意：oxc 会把 `export declare const x` 的 stmt.exportKind 标成 'type'，
          // 带声明的导出只能看声明节点类型，不能按 exportKind 过滤。
          if (TYPE_ONLY_DECLARATION_TYPES.has(decl.type)) continue; // 字段已在第一遍收集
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
          const { local: localBinding } = spec as { local?: AstNode };
          const localName = staticNameOf(localBinding);
          // 无 source 的 `export { X }` 指向块内本地纯类型（interface / type alias，且无同名值绑定）时，
          // TS 语义就是纯类型导出：运行时 shim 没有这个值，不能计入 namedExports / hasDefaultExport。
          if (!stmt.source && typeof localName === 'string' && isLocalTypeOnlyBinding(localName, scope)) {
            continue;
          }
          const name = staticNameOf(spec.exported);
          if (typeof name !== 'string' || name.length === 0) {
            throw new Error(`${fileName} 的导出说明符缺少导出名`);
          }
          if (name === 'default') {
            hasDefaultExport = true;
            defaultTypeName =
              !stmt.source && typeof localName === 'string'
                ? scope.variableTypeNames.get(localName)
                : undefined;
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

  return { namedExports, hasDefaultExport, moduleBlockCount, interfaceFields, defaultTypeName };
}
