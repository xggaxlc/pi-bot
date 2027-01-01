/**
 * AST 依赖提取与 `require` 词法遮蔽追踪。
 *
 * 使用 `oxc-parser` 产出的 AST 节点（「类型 + 子节点」）遍历模块依赖，
 * 区分 `value`、`dynamic` 与 `type` 三类边，并追踪当前作用域是否绑定了同名 `require`。
 */

/** 判定一个值绑定模式是否绑定了名为 `require` 的标识符（不进入类型注解）。 */
function patternBindsRequire(pattern) {
  if (!pattern || typeof pattern !== 'object') return false;
  switch (pattern.type) {
    case 'Identifier':
      return pattern.name === 'require';
    case 'AssignmentPattern':
      return patternBindsRequire(pattern.left);
    case 'RestElement':
      return patternBindsRequire(pattern.argument);
    case 'ArrayPattern':
      return Array.isArray(pattern.elements) && pattern.elements.some((element) => patternBindsRequire(element));
    case 'ObjectPattern':
      return Array.isArray(pattern.properties) && pattern.properties.some((property) => (
        property?.type === 'RestElement'
          ? patternBindsRequire(property.argument)
          : patternBindsRequire(property?.value)
      ));
    case 'TSParameterProperty':
      return patternBindsRequire(pattern.parameter);
    default:
      return false;
  }
}

/** 判定单个声明节点是否在所在词法/函数作用域绑定 `require`（排除 `declare` 环境声明与纯类型导入）。 */
function declarationBindsRequire(node, { includeVar = false, includeLexical = true } = {}) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
    return declarationBindsRequire(node.declaration, { includeVar, includeLexical });
  }
  if (node.type === 'VariableDeclaration') {
    if (node.declare) return false;
    const isVar = node.kind === 'var';
    if (isVar ? !includeVar : !includeLexical) return false;
    return Array.isArray(node.declarations) && node.declarations.some((declarator) => patternBindsRequire(declarator?.id));
  }
  if (!includeLexical) return false;
  if (
    (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration' || node.type === 'TSEnumDeclaration' || node.type === 'TSModuleDeclaration')
    && !node.declare
  ) {
    return node.id?.type === 'Identifier' && node.id.name === 'require';
  }
  if (node.type === 'ImportDeclaration') {
    if (node.importKind === 'type' || !Array.isArray(node.specifiers)) return false;
    return node.specifiers.some((specifier) => (
      specifier?.importKind !== 'type' && specifier?.local?.type === 'Identifier' && specifier.local.name === 'require'
    ));
  }
  if (node.type === 'TSImportEqualsDeclaration') {
    return node.importKind !== 'type' && node.id?.type === 'Identifier' && node.id.name === 'require';
  }
  return false;
}

const VAR_SCOPE_BOUNDARIES = new Set([
  'Program',
  'FunctionDeclaration',
  'FunctionExpression',
  'ArrowFunctionExpression',
  'StaticBlock',
  'TSModuleBlock',
]);

/** 在当前函数/模块/静态块作用域内查找被提升的 `var require` 绑定（不跨入内层作用域）。 */
function subtreeVarBindsRequire(node) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((child) => subtreeVarBindsRequire(child));
  if (node.type === 'VariableDeclaration' && !node.declare && node.kind === 'var') {
    return declarationBindsRequire(node, { includeVar: true, includeLexical: false });
  }
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      if (value.some((child) => !VAR_SCOPE_BOUNDARIES.has(child?.type) && subtreeVarBindsRequire(child))) return true;
    } else if (!VAR_SCOPE_BOUNDARIES.has(value.type) && subtreeVarBindsRequire(value)) {
      return true;
    }
  }
  return false;
}

/** 判定节点自身是否为 `require` 创建新的词法/函数级绑定作用域。 */
function nodeBindsRequire(node, isFunctionBody = false) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Program' || node.type === 'StaticBlock' || node.type === 'TSModuleBlock') {
    if (Array.isArray(node.body) && node.body.some((statement) => declarationBindsRequire(statement))) return true;
    return subtreeVarBindsRequire(node);
  }
  if (node.type === 'BlockStatement') {
    if (Array.isArray(node.body) && node.body.some((statement) => declarationBindsRequire(statement))) return true;
    return isFunctionBody && subtreeVarBindsRequire(node);
  }
  if (node.type === 'SwitchStatement') {
    return Array.isArray(node.cases) && node.cases.some(
      (switchCase) => Array.isArray(switchCase?.consequent)
        && switchCase.consequent.some((statement) => declarationBindsRequire(statement)),
    );
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    if (node.type === 'FunctionExpression' && node.id?.type === 'Identifier' && node.id.name === 'require') return true;
    return Array.isArray(node.params) && node.params.some((param) => patternBindsRequire(param));
  }
  if (node.type === 'ClassExpression') {
    return !node.declare && node.id?.type === 'Identifier' && node.id.name === 'require';
  }
  if (node.type === 'CatchClause') {
    return patternBindsRequire(node.param);
  }
  if (node.type === 'ForStatement') {
    return declarationBindsRequire(node.init, { includeVar: false, includeLexical: true });
  }
  if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
    return declarationBindsRequire(node.left, { includeVar: false, includeLexical: true });
  }
  return false;
}

/** 深度优先遍历 AST，同时追踪词法作用域是否遮蔽了 `require`。oxc 的节点都是「类型 + 子节点」，够用且不跟版本漂。 */
export function walkAst(node, visit, requireShadowed = false, isFunctionBody = false) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visit, requireShadowed);
    return;
  }
  const nextShadowed = requireShadowed || nodeBindsRequire(node, isFunctionBody);
  if (typeof node.type === 'string') visit(node, nextShadowed);
  const isFunction = node.type === 'FunctionDeclaration'
    || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression';
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (value && typeof value === 'object') {
      walkAst(value, visit, nextShadowed, isFunction && key === 'body');
    }
  }
}

/**
 * 提取字面量 `require('...')`（含无插值模板字面量）的 specifier；其余调用返回 undefined。
 */
function extractRequireSpecifier(node) {
  if (node.type !== 'CallExpression') return undefined;
  if (node.callee?.type !== 'Identifier' || node.callee.name !== 'require') return undefined;
  if (!Array.isArray(node.arguments) || node.arguments.length !== 1) return undefined;
  const arg = node.arguments[0];
  if (arg?.type === 'Literal' && typeof arg.value === 'string') return arg.value;
  if (
    arg?.type === 'TemplateLiteral'
    && Array.isArray(arg.expressions)
    && arg.expressions.length === 0
    && Array.isArray(arg.quasis)
    && arg.quasis.length === 1
  ) {
    return arg.quasis[0]?.value?.cooked ?? arg.quasis[0]?.value?.raw;
  }
  return undefined;
}

/**
 * 一条 import/export/require 声明在运行期是什么：
 *
 * - `type`：整条被擦除（`import type`、`export type … from`、`import('...').Type`、
 *   `import type x = require('...')`、以及全是 `type` 名的混合写法）；
 * - `value`：运行期真的要求值（含 `import x = require('...')` 与字面量 `require('...')`）；
 * - `dynamic`：`import()`，调用时才求值。
 *
 * `value`、`dynamic` 与 `type` 都按规则参与跨层检查；只有 `value` 参与初始化顺序（环检测只看它）。
 */
export function classifyDeclaration(node, requireShadowed = false) {
  if (node.type === 'ImportExpression') return 'dynamic';
  if (node.type === 'TSImportType') return 'type';
  if (node.type === 'TSImportEqualsDeclaration') {
    if (node.moduleReference?.type !== 'TSExternalModuleReference') return undefined;
    return node.importKind === 'type' ? 'type' : 'value';
  }
  if (node.type === 'CallExpression') {
    return !requireShadowed && extractRequireSpecifier(node) !== undefined ? 'value' : undefined;
  }
  if (node.type !== 'ImportDeclaration' && node.type !== 'ExportNamedDeclaration' && node.type !== 'ExportAllDeclaration') {
    return undefined;
  }
  if (node.importKind === 'type' || node.exportKind === 'type') return 'type';
  const specifiers = node.specifiers ?? [];
  const hasValueSpecifier = specifiers.some(
    (specifier) => specifier.importKind !== 'type' && specifier.exportKind !== 'type',
  );
  return specifiers.length > 0 && !hasValueSpecifier ? 'type' : 'value';
}

export function extractSpecifier(node) {
  if (node.type === 'TSImportEqualsDeclaration') {
    return node.moduleReference?.expression?.value;
  }
  if (node.type === 'CallExpression') {
    return extractRequireSpecifier(node);
  }
  return node.source?.value;
}
