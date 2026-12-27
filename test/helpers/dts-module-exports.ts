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
 * PR #1143 第三轮（Gemini 复核）起改为**严格白名单（fail-closed）**，不再手工模拟 TS 类型/值空间：
 * `declare module '<specifier>'` 块内只接受真实 `kernel-plugins/types/pi-bot-client.d.ts` 使用的语句形态，
 * 其余任何 TS 语法一律抛错——
 * - 只允许 `import type …`（`stmt.importKind === 'type'`；非 type 的 import 抛错），且来源须在白名单内（当前仅 `'react'`）；
 * - 只允许带 declaration、无 specifiers、无 source 的 `export`，且声明仅限：
 *   `export interface`（收集 interfaceFields，不计入 namedExports）、`export type`、
 *   `export const x: T;`（简单标识符 + 类型注解）、`export function`（.d.ts 里解析为 TSDeclareFunction，
 *   也兼容 FunctionDeclaration）、`export class Name …`（允许 extends）；
 *   `export { … }` / `export { … } from` / `export type { … }` / `export *` / `export enum` /
 *   `export let|var` / `export declare …` / `export namespace` 等一律抛错；
 * - 非导出语句只允许带类型注解的简单 `const x: T;`（如 `const client: PiBotClientSdk;`）；
 *   非导出 interface/type/class/function/enum、namespace（含点号 `namespace A.B`）、`import X =`、
 *   `export =`、`export as namespace`、`declare global` 及其它语句一律抛错；
 * - `export default` 只允许 `<Identifier>` 形态（解析到块内 `const x: T` 的简单 `TSTypeReference`
 *   记入 `defaultTypeName`；`any` / 非简单类型 / 未声明的名字 → undefined，由调用方断言拒绝）；
 *   表达式 / class / function / interface / type 默认导出、多个 `export default` 一律抛错；
 * - 接口字段收集：`strictInterfaces`（默认全部 `export interface`）带 `extends` 抛错；索引签名 / 调用签名 /
 *   构造签名 / 非字面量计算属性键 / 无法取名的成员 / 严格接口的只写 setter 成员一律抛错；
 * - 重名遮蔽 fail-closed：`import type` 本地绑定与 export interface / strictInterfaces 同名、`export type`
 *   与 export interface 同名（无论先后）或重复 `export type`、重复 `const`（含 `export const` 混用，不论顺序）
 *   一律抛错；
 * - 模块块识别递归扫描整棵 AST：只允许**顶层** `declare module '<specifier>'`；嵌套的
 *   `module '<specifier>' { … }`（写在 `declare global` / 其它 `declare module` / 目标块内 / export 包装内）
 *   会被 TS binder 合并进目标模块，一律抛错；其它任何 `TSModuleDeclaration`（`declare global`、
 *   `declare module 'other'`、`declare namespace`、点号 namespace 等）无论顶层还是嵌套一律抛错
 *   （PR #1143 合后复审 P2）；
 * - 块外顶层语句：`program.body` 只允许目标 `declare module '<specifier>'` 块（真实文件形态：
 *   kind=module、declare=true）；块外任何其它顶层语句（export / export default / import / type /
 *   interface / let / class / function / enum / 表达式 / 裸语句…）一律抛错（#1147 合后复审 P2）；
 * - 三斜线 `/// <reference …>` 指令不进 AST 但能拉入外部声明合并进目标模块：入口按原始源码文本直接抛错
 *   （大小写不敏感 `/i`：`/// <Reference …>` / `///<reference …>` / tab 分隔 / CR 行尾等变体一视同仁）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';

/** 真实 kernel-plugins/types/pi-bot-client.d.ts 唯一合法的 `import type` 来源（第 12 行）。 */
const ALLOWED_IMPORT_TYPE_SOURCES = new Set(['react']);

type AstNode = { type: string; [key: string]: any };

export interface AmbientModuleExports {
  /** 具名值导出（白名单下只来自 export const / export function / export class），保留声明顺序与重复项。 */
  namedExports: string[];
  /** 是否声明了运行时 `export default`（白名单只接受 `export default <Identifier>`）。 */
  hasDefaultExport: boolean;
  /** 同名 `declare module '<specifier>'` 块的数量（单引号 / 双引号写法都算）。 */
  moduleBlockCount: number;
  /** 该模块块里 `export interface` 的字段名（按接口名索引），用于核对 SDK 默认导出接口的漂移。 */
  interfaceFields: Record<string, string[]>;
  /**
   * `export default` 实际绑定的类型名：仅当默认导出是 `export default <Identifier>` 且该名字是块内
   * `const x: T` / `export const x: T` 的简单 `TSTypeReference` 标识符（无泛型实参、非 qualified name）时给出，
   * 如 `const client: PiBotClientSdk;` → `'PiBotClientSdk'`。
   * `any` / 非简单标识符 / 未声明的名字 → `undefined`。调用方必须断言它等于期望的 SDK 接口名。
   */
  defaultTypeName: string | undefined;
}

export interface ParseAmbientModuleExportsOptions {
  /**
   * 需要严格 fail-closed 核对 `extends` 的接口名（默认：全部被收集的 `export interface`）。
   * 被列为严格的接口若带 `extends` 继承子句 → 抛错（继承来的成员无法静态计入 interfaceFields）。
   * 真实 `pi-bot-client.d.ts` 里 React Props 等接口带 extends 但与被测 default 导出无关，
   * 五方测试只把 `PiBotClientSdk` 列为严格接口；未列出的接口只收集自身声明的字段。
   * 未支持成员（索引/调用/构造签名、非字面量计算键、无法取名成员、严格接口的只写 setter）对所有被收集接口都抛错。
   * 显式传空数组（`[]`）会静默关闭全部 extends 核对 → 直接抛错。
   */
  strictInterfaces?: readonly string[];
}

const SUPPORTED_INTERFACE_MEMBER_TYPES = new Set(['TSPropertySignature', 'TSMethodSignature']);

function staticNameOf(node: AstNode | null | undefined): string | undefined {
  if (!node) return undefined;
  if (node.type === 'Identifier') return node.name;
  if (node.type === 'Literal' || node.type === 'StringLiteral') {
    return typeof node.value === 'string' ? node.value : undefined;
  }
  return undefined;
}

function requireIdentifierName(node: AstNode | null | undefined, fileName: string, what: string): string {
  if (!node || node.type !== 'Identifier' || typeof node.name !== 'string' || node.name.length === 0) {
    throw new Error(`${fileName} 的 ${what} 必须是简单标识符（fail-closed 白名单）`);
  }
  return node.name;
}

/** 只认简单 `TSTypeReference`（`Identifier` 且无泛型实参）：`const x: Foo` → `'Foo'`，其它一律 undefined。 */
function simpleTypeReferenceName(typeNode: AstNode | null | undefined): string | undefined {
  if (!typeNode || typeNode.type !== 'TSTypeReference') return undefined;
  if (typeNode.typeArguments != null) return undefined;
  const typeName = typeNode.typeName;
  if (!typeName || typeName.type !== 'Identifier') return undefined;
  return typeof typeName.name === 'string' && typeName.name.length > 0 ? typeName.name : undefined;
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

/** 非计算属性键或字面量计算属性键才算可静态取名；计算属性 Identifier 等无法静态核对。 */
function hasStaticMemberKey(member: AstNode): boolean {
  if (member.computed !== true) return true;
  const keyType = member.key?.type;
  return keyType === 'Literal' || keyType === 'StringLiteral';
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
  const members = (decl.body?.body ?? []) as AstNode[];
  // 同时有 get/set 访问器的属性是普通可读字段（getter 已计入）；只有只写 setter 才算无法核对的成员。
  const getterNames = new Set<string>();
  for (const member of members) {
    if (member.type === 'TSMethodSignature' && member.kind === 'get' && hasStaticMemberKey(member)) {
      const getterName = staticNameOf(member.key);
      if (typeof getterName === 'string') getterNames.add(getterName);
    }
  }
  const fields = ctx.interfaceFields[name] ?? (ctx.interfaceFields[name] = []);
  for (const member of members) {
    if (!SUPPORTED_INTERFACE_MEMBER_TYPES.has(member.type)) {
      throw new Error(
        `${ctx.fileName} 的接口 ${name} 含未支持的成员类型 ${member.type}（索引/调用/构造签名无法静态核对字段集合，fail-closed）`,
      );
    }
    if (!hasStaticMemberKey(member)) {
      throw new Error(
        `${ctx.fileName} 的接口 ${name} 含计算属性键成员（${member.key?.type ?? 'missing'}），` +
          '无法静态核对字段名（fail-closed）',
      );
    }
    const keyName = staticNameOf(member.key);
    if (typeof keyName !== 'string' || keyName.length === 0) {
      throw new Error(
        `${ctx.fileName} 的接口 ${name} 含无法静态取名的成员（${member.key?.type ?? 'missing'}），fail-closed`,
      );
    }
    if (member.type === 'TSMethodSignature' && member.kind === 'set') {
      if (getterNames.has(keyName)) continue; // 与同名 getter 配对的 setter：getter 已计入该字段
      if (strict) {
        throw new Error(
          `${ctx.fileName} 的接口 ${name} 含只写 setter 成员 ${keyName}（严格接口无法核对可读字段，fail-closed）`,
        );
      }
    }
    fields.push(keyName);
  }
}

/** 非导出/导出 `const` 白名单：只接受带类型注解、无初始值的简单标识符声明（如 `const client: PiBotClientSdk;`）。 */
function registerTypedConstDeclaration(
  decl: AstNode,
  variableTypeNames: Map<string, string>,
  seenConstNames: Set<string>,
  fileName: string,
): string[] {
  if (decl.declare === true) {
    throw new Error(`${fileName} 不允许 declare 修饰的变量声明（fail-closed 白名单）`);
  }
  if (decl.kind !== 'const') {
    throw new Error(`${fileName} 只允许 const 变量声明（发现 ${decl.kind}，fail-closed 白名单）`);
  }
  const names: string[] = [];
  for (const declarator of decl.declarations ?? []) {
    const name = requireIdentifierName(declarator.id, fileName, 'const 声明绑定');
    // TS 同名 const 声明在 skipLibCheck 下的取舍不确定（实测取首声明），直接 fail-closed 拒绝。
    if (seenConstNames.has(name)) {
      throw new Error(`${fileName} 出现重复的 const 声明 ${name}（同名 const 语义不确定，fail-closed）`);
    }
    seenConstNames.add(name);
    const annotation = declarator.id?.typeAnnotation;
    if (!annotation || annotation.type !== 'TSTypeAnnotation') {
      throw new Error(`${fileName} 的 const ${name} 必须带类型注解（fail-closed 白名单）`);
    }
    if (declarator.init != null) {
      throw new Error(`${fileName} 的 const ${name} 不允许初始值（.d.ts 白名单只接受类型注解声明）`);
    }
    const typeName = simpleTypeReferenceName(annotation.typeAnnotation);
    if (typeof typeName === 'string') variableTypeNames.set(name, typeName);
    names.push(name);
  }
  return names;
}

function collectNamedExportDeclaration(
  stmt: AstNode,
  fileName: string,
  interfaceCtx: InterfaceCollectionContext,
  variableTypeNames: Map<string, string>,
  seenConstNames: Set<string>,
  typeAliasNames: Set<string>,
  namedExports: string[],
): void {
  if ((stmt.specifiers ?? []).length > 0 || stmt.source != null) {
    throw new Error(
      `${fileName} 不允许 export { … } / export { … } from / export type { … } 形式` +
        '（fail-closed 白名单只接受 export <declaration>）',
    );
  }
  const decl = stmt.declaration;
  if (!decl) {
    throw new Error(`${fileName} 的 export 缺少声明（fail-closed 白名单只接受 export <declaration>）`);
  }
  if (decl.declare === true) {
    throw new Error(`${fileName} 不允许 export declare …（fail-closed 白名单）`);
  }
  switch (decl.type) {
    case 'TSInterfaceDeclaration':
      collectInterfaceFields(decl, interfaceCtx);
      return;
    case 'TSTypeAliasDeclaration': {
      const aliasName = requireIdentifierName(decl.id, fileName, 'export type 声明');
      if (typeAliasNames.has(aliasName)) {
        throw new Error(`${fileName} 出现重复的 export type ${aliasName}（fail-closed）`);
      }
      typeAliasNames.add(aliasName);
      return;
    }
    case 'VariableDeclaration':
      namedExports.push(...registerTypedConstDeclaration(decl, variableTypeNames, seenConstNames, fileName));
      return;
    case 'FunctionDeclaration':
    case 'TSDeclareFunction':
      namedExports.push(requireIdentifierName(decl.id, fileName, 'export function 声明'));
      return;
    case 'ClassDeclaration':
      namedExports.push(requireIdentifierName(decl.id, fileName, 'export class 声明'));
      return;
    default:
      throw new Error(
        `${fileName} 的 export 声明类型 ${decl.type} 不在 fail-closed 白名单内` +
          '（只允许 interface / type / const / function / class）',
      );
  }
}

/**
 * 递归扫描整棵 program AST 找出所有 `TSModuleDeclaration`（PR #1143 合后复审 P2 + #1147 合后复审 P2）：
 * - 顶层只允许 `declare module '<specifier>'`（string literal id、kind module、declare true），
 *   且 `program.body` 不允许任何其它顶层语句（块外 export/import/type/let/… 会改变文件模块形状并暴露给
 *   消费者，skipLibCheck 下 tsc 不报错但运行时 shim 没有这些导出）；
 * - 嵌套的 `module '<specifier>' { … }`（写在 `declare global` / 其它 `declare module` / 目标块内 /
 *   顶层 export 包装里）会被 TS binder 合并进目标模块，一律抛错；
 * - 其它任何 `TSModuleDeclaration`（`declare global`、`declare module 'other'`、`declare namespace`、
 *   点号 namespace）无论顶层还是嵌套一律抛错。
 */
function collectModuleBlocks(
  programBody: AstNode[],
  specifier: string,
  fileName: string,
): { blocks: AstNode[]; moduleBlockCount: number } {
  const blocks: AstNode[] = [];
  let moduleBlockCount = 0;

  const scanNestedStatements = (node: any): void => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) {
      for (const child of node) scanNestedStatements(child);
      return;
    }
    if (typeof node.type !== 'string') return;
    if (node.type === 'TSModuleDeclaration') {
      const id = node.id;
      const isStringLiteral = id?.type === 'Literal' || id?.type === 'StringLiteral';
      if (!isStringLiteral || id.value !== specifier) {
        throw new Error(
          `${fileName} 出现不在 fail-closed 白名单内的 TSModuleDeclaration` +
            `（只接受顶层 declare module '${specifier}'；declare global / 其它 module / namespace 一律不允许）`,
        );
      }
      throw new Error(
        `${fileName} 出现嵌套的 module '${specifier}' 块（会被 TS 声明合并进目标模块，fail-closed）`,
      );
    }
    for (const key of Object.keys(node)) {
      if (key === 'type' || key === 'start' || key === 'end' || key === 'span') continue;
      scanNestedStatements(node[key]);
    }
  };

  for (const stmt of programBody) {
    if (stmt.type !== 'TSModuleDeclaration') {
      // 块外顶层语句一律不允许；先递归看是否藏有 module 声明，以便给出更具体的「嵌套块」错误。
      scanNestedStatements(stmt);
      throw new Error(
        `${fileName} 出现不在 fail-closed 白名单内的顶层语句 ${stmt.type}` +
          `（declare module '${specifier}' 块外不允许任何其它顶层语句，fail-closed）`,
      );
    }
    const id = stmt.id;
    const isStringLiteral = id?.type === 'Literal' || id?.type === 'StringLiteral';
    if (!isStringLiteral || id.value !== specifier) {
      throw new Error(
        `${fileName} 出现不在 fail-closed 白名单内的 TSModuleDeclaration` +
          `（只接受顶层 declare module '${specifier}'；declare global / 其它 module / namespace 一律不允许）`,
      );
    }
    if (stmt.kind !== 'module' || stmt.declare !== true) {
      throw new Error(
        `${fileName} 顶层 module '${specifier}' 必须是 declare module 形态` +
          `（kind=${stmt.kind ?? 'missing'}, declare=${stmt.declare}，fail-closed）`,
      );
    }
    moduleBlockCount += 1;
    const block = stmt.body;
    if (!block || block.type !== 'TSModuleBlock') {
      throw new Error(
        `${fileName} 的 declare module '${specifier}' 不是普通模块块（body=${block?.type ?? 'missing'}）`,
      );
    }
    blocks.push(block);
    // 匹配块的内部语句由白名单逐条校验（块内出现 TSModuleDeclaration 会以「不在白名单内的语句」被拒绝）。
  }

  return { blocks, moduleBlockCount };
}

export function parseAmbientModuleExports(
  source: string,
  specifier: string,
  fileName = 'ambient.d.ts',
  options: ParseAmbientModuleExportsOptions = {},
): AmbientModuleExports {
  // 三斜线引用指令是注释、不进 AST，但可把其它 .d.ts 的 declare module 合并进目标模块（fail-closed 不支持）。
  if (/\/\/\/\s*<reference\s/i.test(source)) {
    throw new Error(
      `${fileName} 含有三斜线 /// <reference …> 指令（可拉入外部声明合并进目标模块，fail-closed 不支持）`,
    );
  }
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
  // 原型置空：接口名若是 `constructor` / `__proto__` 等也不会污染或命中 Object.prototype。
  const interfaceFields: Record<string, string[]> = Object.create(null) as Record<string, string[]>;
  const variableTypeNames = new Map<string, string>();
  const seenConstNames = new Set<string>();
  const typeAliasNames = new Set<string>();
  const importTypeLocalNames: string[] = [];
  let hasDefaultExport = false;
  let defaultTypeName: string | undefined;
  let defaultExportDeclared = false;
  let defaultBinding: string | undefined;

  const { blocks, moduleBlockCount } = collectModuleBlocks(program.body as AstNode[], specifier, fileName);

  const strictInterfaces =
    options.strictInterfaces === undefined ? null : new Set(options.strictInterfaces);
  if (strictInterfaces !== null && strictInterfaces.size === 0) {
    throw new Error(
      `${fileName} 的 strictInterfaces 不能是空数组（会静默关闭全部 extends 核对，fail-closed）`,
    );
  }
  const interfaceCtx: InterfaceCollectionContext = { fileName, interfaceFields, strictInterfaces };

  // 第一遍：逐语句做白名单校验，并收集 export interface 字段 / const 类型注解 / 具名值导出。
  for (const block of blocks) {
    for (const stmt of block.body as AstNode[]) {
      switch (stmt.type) {
        case 'ImportDeclaration': {
          if (stmt.importKind !== 'type') {
            throw new Error(
              `${fileName} 不允许非 type-only 的 import（fail-closed 白名单只接受 import type …）`,
            );
          }
          const sourceNode = stmt.source as AstNode | undefined;
          const sourceValue =
            sourceNode &&
            (sourceNode.type === 'Literal' || sourceNode.type === 'StringLiteral') &&
            typeof sourceNode.value === 'string'
              ? sourceNode.value
              : undefined;
          if (sourceValue === undefined || !ALLOWED_IMPORT_TYPE_SOURCES.has(sourceValue)) {
            throw new Error(
              `${fileName} 的 import type 来源 ${JSON.stringify(sourceValue ?? null)} 不在白名单内` +
                `（fail-closed；仅允许 ${[...ALLOWED_IMPORT_TYPE_SOURCES].sort().join(', ')}）`,
            );
          }
          for (const spec of stmt.specifiers ?? []) {
            const { local: localBinding } = spec as { local?: AstNode };
            const localName = localBinding?.name;
            if (typeof localName === 'string' && localName.length > 0) importTypeLocalNames.push(localName);
          }
          break;
        }
        case 'ExportNamedDeclaration':
          collectNamedExportDeclaration(
            stmt,
            fileName,
            interfaceCtx,
            variableTypeNames,
            seenConstNames,
            typeAliasNames,
            namedExports,
          );
          break;
        case 'ExportDefaultDeclaration': {
          const decl = stmt.declaration;
          if (!decl || decl.type !== 'Identifier' || typeof decl.name !== 'string' || decl.name.length === 0) {
            throw new Error(
              `${fileName} 的 export default 只允许 <Identifier>（解析到块内 const x: T；fail-closed 白名单）`,
            );
          }
          if (defaultExportDeclared) {
            throw new Error(`${fileName} 出现多个 export default（TS 只允许一个默认导出，fail-closed）`);
          }
          defaultExportDeclared = true;
          hasDefaultExport = true;
          defaultBinding = decl.name;
          break;
        }
        case 'VariableDeclaration':
          registerTypedConstDeclaration(stmt, variableTypeNames, seenConstNames, fileName);
          break;
        default:
          throw new Error(
            `${fileName} 出现不在 fail-closed 白名单内的语句 ${stmt.type}` +
              '（declare module 块只接受真实 pi-bot-client.d.ts 使用的语句形态）',
          );
      }
    }
  }

  if (defaultBinding !== undefined) defaultTypeName = variableTypeNames.get(defaultBinding);

  const isExportInterfaceName = (name: string) => Object.prototype.hasOwnProperty.call(interfaceFields, name);
  // 本地 import type 绑定与导出接口/严格接口同名会遮蔽消费端类型（skipLibCheck 下 tsc 不报错），fail-closed。
  for (const name of importTypeLocalNames) {
    if (isExportInterfaceName(name) || (strictInterfaces !== null && strictInterfaces.has(name))) {
      throw new Error(
        `${fileName} 的 import type 本地绑定 ${name} 与 export interface / strictInterfaces 同名（类型遮蔽，fail-closed）`,
      );
    }
  }
  // export type 与 export interface 同名（无论先后）同样会遮蔽；重复 export type 直接拒绝。
  for (const name of typeAliasNames) {
    if (isExportInterfaceName(name)) {
      throw new Error(`${fileName} 的 export type ${name} 与 export interface 同名（类型遮蔽，fail-closed）`);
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

  return { namedExports, hasDefaultExport, moduleBlockCount, interfaceFields, defaultTypeName };
}

function hasAmbientModuleDeclaration(node: any, specifier: string): boolean {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) {
    return node.some((child) => hasAmbientModuleDeclaration(child, specifier));
  }
  if (typeof node.type !== 'string') return false;
  if (node.type === 'TSModuleDeclaration') {
    const id = node.id;
    const isStringLiteral = id?.type === 'Literal' || id?.type === 'StringLiteral';
    if (isStringLiteral && id.value === specifier) {
      return true;
    }
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end' || key === 'span') continue;
    if (hasAmbientModuleDeclaration(node[key], specifier)) return true;
  }
  return false;
}

/**
 * 扫描 `rootDir` 下所有 `.d.ts`（含 `.d.mts` / `.d.cts` 与子目录），断言除
 * `allowedRelativePath` 外没有其它文件声明 `module '<specifier>'`（含嵌套块与三斜线引用，fail-closed）。
 * 防止在 `kernel-plugins/` 下新增 `.d.ts` 通过 TS 声明合并绕过五方一致性校验。
 */
export function assertNoOtherAmbientModuleDeclarations(
  rootDir: string,
  allowedRelativePath: string,
  specifier: string,
): void {
  const normalizedAllowed = allowedRelativePath.replace(/\\/g, '/');
  const violations: string[] = [];
  const visitedDirs = new Set<string>();

  const walk = (dir: string): void => {
    const realDir = fs.realpathSync(dir);
    if (visitedDirs.has(realDir)) return;
    visitedDirs.add(realDir);

    const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const fullPath = path.join(dir, entry.name);
      const rel = path.relative(rootDir, fullPath).replace(/\\/g, '/');
      let stat: fs.Stats;
      try {
        stat = fs.statSync(fullPath);
      } catch (err) {
        if (/\.d\.[cm]?ts$/i.test(entry.name)) {
          violations.push(`${rel} 无法读取（fail-closed）：${String(err)}`);
        }
        continue;
      }
      if (stat.isDirectory()) {
        walk(fullPath);
        continue;
      }
      if (!stat.isFile() || !/\.d\.[cm]?ts$/i.test(entry.name)) continue;
      if (rel === normalizedAllowed) continue;

      const source = fs.readFileSync(fullPath, 'utf8');
      if (/\/\/\/\s*<reference\s/i.test(source)) {
        violations.push(
          `${rel} 含有三斜线 /// <reference …> 指令（可能拉入外部声明合并进 '${specifier}'，fail-closed）`,
        );
        continue;
      }
      const { program, errors } = parseSync(fullPath, source);
      const fatal = (errors ?? []).filter((e: any) => (e?.severity ?? 'Error') === 'Error');
      if (fatal.length > 0) {
        const first: any = fatal[0];
        violations.push(`${rel} 解析失败（共 ${fatal.length} 条，fail-closed）：${first.message}`);
        continue;
      }
      if (hasAmbientModuleDeclaration(program, specifier)) {
        violations.push(
          `${rel} 声明了 module '${specifier}'（会与 ${normalizedAllowed} 发生 TS 声明合并，fail-closed）`,
        );
      }
    }
  };

  walk(rootDir);
  if (violations.length > 0) {
    throw new Error(
      `${rootDir} 发现可能绕过 '${specifier}' 声明守卫的额外类型文件：\n- ${violations.join('\n- ')}`,
    );
  }
}
