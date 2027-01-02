/**
 * AST 依赖提取与 `require` 词法遮蔽追踪。
 *
 * 使用 `oxc-parser` 产出的 AST 节点（「类型 + 子节点」）遍历模块依赖，
 * 区分 `value`、`dynamic` 与 `type` 三类边，并追踪当前作用域是否绑定了同名 `require`。
 */

/** 判定一个值绑定模式是否绑定了名为 `targetName` 的标识符（不进入类型注解）。 */
function patternBindsName(pattern, targetName) {
  if (!pattern || typeof pattern !== 'object') return false;
  switch (pattern.type) {
    case 'Identifier':
      return pattern.name === targetName;
    case 'AssignmentPattern':
      return patternBindsName(pattern.left, targetName);
    case 'RestElement':
      return patternBindsName(pattern.argument, targetName);
    case 'ArrayPattern':
      return Array.isArray(pattern.elements) && pattern.elements.some((element) => patternBindsName(element, targetName));
    case 'ObjectPattern':
      return Array.isArray(pattern.properties) && pattern.properties.some((property) => (
        property?.type === 'RestElement'
          ? patternBindsName(property.argument, targetName)
          : patternBindsName(property?.value, targetName)
      ));
    case 'TSParameterProperty':
      return patternBindsName(pattern.parameter, targetName);
    default:
      return false;
  }
}

const EMPTY_LOADER_SOURCES = {
  createRequireNames: new Set(),
  moduleNamespaces: new Set(),
};

/** 收集顶层从 `node:module` / `module` 引入的 `createRequire` 与模块默认/命名空间导入名。 */
function collectCreateRequireSources(program) {
  const createRequireNames = new Set();
  const moduleNamespaces = new Set();
  if (program?.type !== 'Program' || !Array.isArray(program.body)) {
    return EMPTY_LOADER_SOURCES;
  }
  for (const statement of program.body) {
    if (statement?.type !== 'ImportDeclaration' || statement.importKind === 'type') continue;
    const source = statement.source?.value;
    if ((source !== 'node:module' && source !== 'module') || !Array.isArray(statement.specifiers)) continue;
    for (const specifier of statement.specifiers) {
      if (specifier?.importKind === 'type' || specifier?.local?.type !== 'Identifier') continue;
      if (specifier.type === 'ImportSpecifier') {
        const imported = specifier.imported?.type === 'Identifier'
          ? specifier.imported.name
          : specifier.imported?.value;
        if (imported === 'createRequire') createRequireNames.add(specifier.local.name);
      } else if (specifier.type === 'ImportDefaultSpecifier' || specifier.type === 'ImportNamespaceSpecifier') {
        moduleNamespaces.add(specifier.local.name);
      }
    }
  }
  return createRequireNames.size === 0 && moduleNamespaces.size === 0
    ? EMPTY_LOADER_SOURCES
    : { createRequireNames, moduleNamespaces };
}

/** 判定变量声明项是否由 `node:module` 的 `createRequire(...)` 初始化（真实加载器，不算遮蔽）。 */
function isCreateRequireDeclarator(declarator, loaderSources) {
  if (!declarator || loaderSources === EMPTY_LOADER_SOURCES) return false;
  if (declarator.id?.type !== 'Identifier' || declarator.id.name !== 'require') return false;
  let init = declarator.init;
  while (
    init
    && (init.type === 'ParenthesizedExpression'
      || init.type === 'TSAsExpression'
      || init.type === 'TSSatisfiesExpression'
      || init.type === 'TSNonNullExpression')
  ) {
    init = init.expression;
  }
  if (!init || init.type !== 'CallExpression') return false;
  const callee = init.callee;
  if (callee?.type === 'Identifier') {
    return loaderSources.createRequireNames.has(callee.name);
  }
  if (callee?.type === 'MemberExpression' && !callee.computed && callee.object?.type === 'Identifier') {
    return loaderSources.moduleNamespaces.has(callee.object.name)
      && callee.property?.type === 'Identifier'
      && callee.property.name === 'createRequire';
  }
  return false;
}

/** 判定单个声明节点是否在所在词法/函数作用域绑定 `targetName`（排除 `declare` 环境声明、纯类型导入与真实 `createRequire(...)` 加载器）。 */
function declarationBindsName(node, targetName, { includeVar = false, includeLexical = true, loaderSources = EMPTY_LOADER_SOURCES } = {}) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
    return declarationBindsName(node.declaration, targetName, { includeVar, includeLexical, loaderSources });
  }
  if (node.type === 'VariableDeclaration') {
    if (node.declare) return false;
    const isVar = node.kind === 'var';
    if (isVar ? !includeVar : !includeLexical) return false;
    return Array.isArray(node.declarations) && node.declarations.some((declarator) => (
      patternBindsName(declarator?.id, targetName)
      && !(targetName === 'require' && isCreateRequireDeclarator(declarator, loaderSources))
    ));
  }
  if (!includeLexical) return false;
  if (
    (node.type === 'FunctionDeclaration' || node.type === 'ClassDeclaration' || node.type === 'TSEnumDeclaration' || node.type === 'TSModuleDeclaration')
    && !node.declare
  ) {
    return node.id?.type === 'Identifier' && node.id.name === targetName;
  }
  if (node.type === 'ImportDeclaration') {
    if (node.importKind === 'type' || !Array.isArray(node.specifiers)) return false;
    return node.specifiers.some((specifier) => (
      specifier?.importKind !== 'type' && specifier?.local?.type === 'Identifier' && specifier.local.name === targetName
    ));
  }
  if (node.type === 'TSImportEqualsDeclaration') {
    return node.importKind !== 'type' && node.id?.type === 'Identifier' && node.id.name === targetName;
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

/** 在当前函数/模块/静态块作用域内查找被提升的 `var` 同名绑定（不跨入内层作用域）。 */
function subtreeVarBindsName(node, targetName, loaderSources = EMPTY_LOADER_SOURCES) {
  if (!node || typeof node !== 'object') return false;
  if (Array.isArray(node)) return node.some((child) => subtreeVarBindsName(child, targetName, loaderSources));
  if (node.type === 'VariableDeclaration' && !node.declare && node.kind === 'var') {
    return declarationBindsName(node, targetName, { includeVar: true, includeLexical: false, loaderSources });
  }
  // 内层块里的 `const make = ...` 会遮蔽同块内被提升的 `var require = make(...)`。
  const nextLoaderSources = targetName === 'require' && node.type !== 'Program' && loaderSources !== EMPTY_LOADER_SOURCES
    ? pruneLoaderSources(node, false, loaderSources)
    : loaderSources;
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (!value || typeof value !== 'object') continue;
    if (Array.isArray(value)) {
      if (value.some((child) => !VAR_SCOPE_BOUNDARIES.has(child?.type) && subtreeVarBindsName(child, targetName, nextLoaderSources))) return true;
    } else if (!VAR_SCOPE_BOUNDARIES.has(value.type) && subtreeVarBindsName(value, targetName, nextLoaderSources)) {
      return true;
    }
  }
  return false;
}

/** 判定节点自身是否为 `targetName` 创建新的词法/函数级绑定作用域。 */
function nodeBindsName(node, targetName, isFunctionBody = false, loaderSources = EMPTY_LOADER_SOURCES) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'Program' || node.type === 'StaticBlock' || node.type === 'TSModuleBlock') {
    if (Array.isArray(node.body) && node.body.some((statement) => declarationBindsName(statement, targetName, { loaderSources }))) return true;
    return subtreeVarBindsName(node, targetName, loaderSources);
  }
  if (node.type === 'BlockStatement') {
    if (Array.isArray(node.body) && node.body.some((statement) => declarationBindsName(statement, targetName, { loaderSources }))) return true;
    return isFunctionBody && subtreeVarBindsName(node, targetName, loaderSources);
  }
  if (node.type === 'SwitchStatement') {
    return Array.isArray(node.cases) && node.cases.some(
      (switchCase) => Array.isArray(switchCase?.consequent)
        && switchCase.consequent.some((statement) => declarationBindsName(statement, targetName, { loaderSources })),
    );
  }
  if (node.type === 'FunctionDeclaration' || node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') {
    if (
      (node.type === 'FunctionExpression' || node.type === 'FunctionDeclaration')
      && !node.declare
      && node.id?.type === 'Identifier'
      && node.id.name === targetName
    ) {
      return true;
    }
    return Array.isArray(node.params) && node.params.some((param) => patternBindsName(param, targetName));
  }
  if (node.type === 'ClassExpression') {
    return !node.declare && node.id?.type === 'Identifier' && node.id.name === targetName;
  }
  if (node.type === 'CatchClause') {
    return patternBindsName(node.param, targetName);
  }
  if (node.type === 'ForStatement') {
    return declarationBindsName(node.init, targetName, { includeVar: false, includeLexical: true, loaderSources });
  }
  if (node.type === 'ForInStatement' || node.type === 'ForOfStatement') {
    return declarationBindsName(node.left, targetName, { includeVar: false, includeLexical: true, loaderSources });
  }
  return false;
}

/** 判定单个声明节点是否在当前作用域直接声明了真实 `createRequire(...)` 加载器（排除 `declare` 环境声明）。 */
function declarationBindsCreateRequire(node, { includeVar = false, includeLexical = true, loaderSources = EMPTY_LOADER_SOURCES } = {}) {
  if (!node || typeof node !== 'object' || loaderSources === EMPTY_LOADER_SOURCES) return false;
  if (node.type === 'ExportNamedDeclaration' || node.type === 'ExportDefaultDeclaration') {
    return declarationBindsCreateRequire(node.declaration, { includeVar, includeLexical, loaderSources });
  }
  if (node.type !== 'VariableDeclaration' || node.declare) return false;
  const isVar = node.kind === 'var';
  if (isVar ? !includeVar : !includeLexical) return false;
  return Array.isArray(node.declarations) && node.declarations.some(
    (declarator) => isCreateRequireDeclarator(declarator, loaderSources),
  );
}

/** 判定节点自身是否直接声明了真实的 `createRequire(...)` 加载器 `require`（不向内层块递归）。 */
function nodeDeclaresCreateRequire(node, loaderSources = EMPTY_LOADER_SOURCES) {
  if (!node || typeof node !== 'object' || loaderSources === EMPTY_LOADER_SOURCES) return false;
  const options = { includeVar: true, includeLexical: true, loaderSources };
  if (node.type === 'Program' || node.type === 'StaticBlock' || node.type === 'TSModuleBlock' || node.type === 'BlockStatement') {
    return Array.isArray(node.body) && node.body.some((statement) => declarationBindsCreateRequire(statement, options));
  }
  if (node.type === 'SwitchStatement') {
    return Array.isArray(node.cases) && node.cases.some(
      (switchCase) => Array.isArray(switchCase?.consequent)
        && switchCase.consequent.some((statement) => declarationBindsCreateRequire(statement, options)),
    );
  }
  if (node.type === 'ForStatement') {
    return declarationBindsCreateRequire(node.init, options);
  }
  return false;
}

/** 计算当前节点子树内的 `require` 遮蔽状态：外层已遮蔽时，仅当本作用域直接声明真实加载器且未被同名绑定覆盖才恢复计边。 */
function nextRequireShadowed(node, requireShadowed, isFunctionBody, loaderSources) {
  if (nodeBindsName(node, 'require', isFunctionBody, loaderSources)) return true;
  if (!requireShadowed) return false;
  if (!nodeDeclaresCreateRequire(node, loaderSources)) return true;
  // 非函数块/switch/for 内直接声明 `var require = mod.createRequire(...)` 时，`nodeBindsName` 未扫同作用域的 `var require` 遮蔽。
  if (!isFunctionBody && subtreeVarBindsName(node, 'require', loaderSources)) return true;
  return false;
}

/** 移除当前作用域中已被局部绑定遮蔽的指定名称集合；未变化时返回原 Set。 */
function pruneNameSet(nameSet, node, isFunctionBody) {
  let next = nameSet;
  for (const name of nameSet) {
    if (!nodeBindsName(node, name, isFunctionBody)) continue;
    if (next === nameSet) next = new Set(nameSet);
    next.delete(name);
  }
  return next;
}

/** 移除当前作用域中已被局部绑定遮蔽的 `createRequire` 工厂名与 `module` 默认/命名空间名。 */
function pruneLoaderSources(node, isFunctionBody, loaderSources) {
  if (loaderSources === EMPTY_LOADER_SOURCES) return EMPTY_LOADER_SOURCES;
  const createRequireNames = pruneNameSet(loaderSources.createRequireNames, node, isFunctionBody);
  const moduleNamespaces = pruneNameSet(loaderSources.moduleNamespaces, node, isFunctionBody);
  if (createRequireNames === loaderSources.createRequireNames && moduleNamespaces === loaderSources.moduleNamespaces) {
    return loaderSources;
  }
  return createRequireNames.size === 0 && moduleNamespaces.size === 0
    ? EMPTY_LOADER_SOURCES
    : { createRequireNames, moduleNamespaces };
}

/** 深度优先遍历 AST，同时追踪 `require` 与 `createRequire` 工厂/命名空间名的词法遮蔽。oxc 的节点都是「类型 + 子节点」，够用且不跟版本漂。 */
export function walkAst(node, visit, requireShadowed = false, isFunctionBody = false, loaderSources = EMPTY_LOADER_SOURCES) {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const child of node) walkAst(child, visit, requireShadowed, false, loaderSources);
    return;
  }
  if (node.type === 'SwitchStatement') {
    visit(node, requireShadowed);
    if (node.discriminant && typeof node.discriminant === 'object') {
      walkAst(node.discriminant, visit, requireShadowed, false, loaderSources);
    }
    const casesLoaderSources = pruneLoaderSources(node, false, loaderSources);
    const casesShadowed = nextRequireShadowed(node, requireShadowed, false, casesLoaderSources);
    if (Array.isArray(node.cases)) {
      walkAst(node.cases, visit, casesShadowed, false, casesLoaderSources);
    }
    return;
  }
  // Program 刚从顶层 ImportDeclaration 收集出 loaderSources，不能把这些 import 自身当成遮蔽剪掉。
  const nextLoaderSources = node.type === 'Program'
    ? collectCreateRequireSources(node)
    : pruneLoaderSources(node, isFunctionBody, loaderSources);
  const nextShadowed = nextRequireShadowed(node, requireShadowed, isFunctionBody, nextLoaderSources);
  if (typeof node.type === 'string') visit(node, nextShadowed);
  const isFunction = node.type === 'FunctionDeclaration'
    || node.type === 'FunctionExpression'
    || node.type === 'ArrowFunctionExpression';
  for (const key of Object.keys(node)) {
    if (key === 'type' || key === 'start' || key === 'end') continue;
    const value = node[key];
    if (value && typeof value === 'object') {
      walkAst(value, visit, nextShadowed, isFunction && key === 'body', nextLoaderSources);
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
