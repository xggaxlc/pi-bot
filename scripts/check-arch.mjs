#!/usr/bin/env node
/**
 * 架构守卫（T7）。三条规则各自只能用一种方式变绿：**修掉**，不能靠「再多一条也能过」。
 *
 * 1. **运行期值循环必须为 0**（`src/` 与 `web/src/`）。只算值边：`import type` 编译后擦除、`import()` 调用时才
 *    求值，两者都不参与模块初始化顺序。所以这里真解析 AST，不用正则扫 import 文本 —— `import type` 会被
 *    当成普通 import，动态 import 会整个漏掉，两种错判都让守卫变成安慰剂。这条**没有基线**：现在是 0，就该
 *    永远是 0。
 *
 *    **但「0 个环」只有在依赖图闭合时才说明问题**：一条边解析不到真实模块文件，它就从图里消失，环也跟着
 *    消失 —— 那种「由红转绿」不是修好了，是守卫瞎了。所以解析器只认**文件**（同名目录不是模块，`index.*`
 *    排在裸路径之前），并且解析不出来的相对 import 一律报错，不静默丢弃。
 *
 *    完整才叫闭合：`web/src` 里的 `@/…` 别名（`resolve.alias` / `tsconfig.paths`）也必须是图里的边 ——
 *    按 vite 习惯写 import 的人拿到的环不能因为「不是相对路径」而消失；`.d.ts` 也必须能命中，一个纯类型
 *    边界文件不该把门禁变红。
 * 2. **禁止的跨层导入**（`src/db → src/runtime`、`src/runtime → plugins/{external-content,net-guard}`、
 *    `src/routes|src/runtime|src/server → src/cli`）。这三条现在**都有存量违规**，所以走基线登记：基线里有的照旧，
 *    新增一条就红；修掉一条却忘了从基线里划掉，也红（否则守卫留着一个洞，以后可以悄悄还回来）。
 * 3. **单文件行数棘轮**。已在基线里的文件不许再长，不在基线里的文件不许新增超过 {@link MAX_LINES} 行。
 *    掉到阈值以下的行数条目算过时，必须划掉。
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
import fs from 'node:fs';
import path from 'node:path';
import { parseSync } from 'oxc-parser';

/** 单文件行数上限：不在基线里的文件到了这个数就该拆了。 */
const MAX_LINES = 800;

/** 要扫的目录（相对 `<root>`）。缺的目录直接跳过，夹具不需要把三棵树都建出来。 */
const ROOTS = ['src', 'web/src', 'kernel-plugins'];

/** 行数规则看哪些扩展名。CSS 也算 —— 一个 1500 行的 `index.css` 和一个 1500 行的 `.ts` 一样难读。 */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs', '.css'];

/** 依赖规则看哪些扩展名（CSS 没有 import 图）。 */
const IMPORT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.js', '.jsx', '.mjs'];

/**
 * 跨层导入规则。
 *
 * `from` matches the barrel file (`src/db.ts`) as well as the directory (`src/db/…`). A pattern that only
 * has the trailing slash misses the file that is easiest to grow a backwards dependency in. `to` 侧同理：
 * 只写 `^src/runtime/` 会漏掉将来可能出现的 `src/runtime.ts` barrel —— 那正是最容易长出反向依赖的地方。
 *
 * `allow` 是**永久的**合法例外（纯工具、装配入口），不是「暂时先这样」的地方 —— 存量违规一律进基线，
 * 这样它们的数量只会减不会增，而 `allow` 里的每一条都要能说清为什么它不破坏分层。
 */
const IMPORT_RULES = [
  {
    id: 'db-no-runtime',
    title: 'src/db 不得依赖 src/runtime',
    from: [/^src\/db(?:\.ts$|\/)/],
    to: [/^src\/runtime(?:\.ts$|\/)/],
    allow: [],
    why: 'db 是存储层，runtime 是业务层。反过来的依赖会把「表怎么建」和「业务怎么跑」绑在一起，也让 db 无法单独测。',
  },
  {
    id: 'runtime-no-plugin-internals',
    title: 'src/runtime 不得依赖 plugins 的标记/防护实现',
    from: [/^src\/runtime(?:\.ts$|\/)/],
    // 这两份实现搬到了 `src/security/`（T8），那一层就是给 runtime 依赖的，所以只盯 `plugins/`：
    // 谁把它们搬回 plugins 就会被这条规则抓住。`src/security/` 不在匹配里 —— 搬家的意义正是让这些
    // 依赖变合法，如果仍然算违规，那 19 条边只是换了个路径继续待在基线里，等于没搬。
    to: [/(^|\/)plugins\/external-content\.ts$/, /(^|\/)plugins\/net-guard\.ts$/],
    allow: [],
    why: '这两份实现是安全边界（D150），只有装配入口能碰；散在业务层里调用，改一次策略要翻遍全仓。',
  },
  {
    id: 'no-cli-from-server',
    title: 'src/routes / src/runtime / src/server 不得依赖 src/cli',
    from: [/^src\/routes(?:\.ts$|\/)/, /^src\/runtime(?:\.ts$|\/)/, /^src\/server(?:\.ts$|\/)/],
    to: [/^src\/cli(?:\.ts$|\/)/],
    allow: [/^src\/cli\/git-executable\.ts$/],
    why: 'cli 是进程外壳（命令、升级、daemon）。服务端反向依赖它，就没法在不带 CLI 的环境里跑服务。'
      + ' 纯工具（如 git 可执行文件解析）例外。',
  },
  {
    id: 'routes-no-server',
    title: 'src/routes 不得依赖 src/server',
    from: [/^src\/routes(?:\.ts$|\/)/],
    to: [/^src\/server(?:\.ts$|\/)/],
    allow: [],
    why: '路由模块从 registerX(app, platform) 参数拿依赖，回指 server.ts 会形成环并破坏分层。',
  },
  {
    id: 'routes-no-platform',
    title: 'src/routes 不得依赖 src/runtime/platform.ts',
    from: [/^src\/routes(?:\.ts$|\/)/],
    to: [/^src\/runtime\/platform\.ts$/],
    allow: [],
    why: '路由模块只声明窄结构依赖（XxxRouteDeps），不得直接耦合全量 Platform（含 import type），以便单测与分层解耦。',
  },
  {
    id: 'contracts-no-internal',
    title: 'src/contracts 不得依赖契约目录外的仓库模块',
    from: [/^src\/contracts(?:\.ts$|\/)/],
    to: [/^(?!src\/contracts(?:\.ts$|\/)).+/],
    allow: [],
    why: 'src/contracts 是前后端共享的纯 TypeScript 契约，不得引入服务端域/存储/路由/运行时实现。',
  },
  {
    id: 'ops-no-upward',
    title: 'src/ops 不得依赖 src/cli / src/routes / src/runtime / src/server / src/config.ts',
    from: [/^src\/ops(?:\.ts$|\/)/],
    to: [
      /^src\/cli(?:\.ts$|\/)/,
      /^src\/routes(?:\.ts$|\/)/,
      /^src\/runtime(?:\.ts$|\/)/,
      /^src\/server(?:\.ts$|\/)/,
      /^src\/config\.ts$/,
    ],
    allow: [],
    why: 'src/ops 是无 config/runtime/cli 依赖的运维原语层（备份、升级守护、changelog、git/升级流水线），供 CLI 与服务端共用。'
      + ' 引入 config.ts 会在 PI_BOT_TEST=1 下触发模块加载期抛错，反向依赖上层会破坏分层。',
  },
  {
    id: 'kernel-plugins-no-host-internals',
    title: 'kernel-plugins 不得直接依赖宿主内部实现',
    from: [/^kernel-plugins\//],
    to: [/^(?!kernel-plugins\/|src\/contracts(?:\/|\.ts$)|src\/kernel\/public\.ts$).+/],
    allow: [],
    why: 'kernel-plugins 只能通过公开边界（pi-bot/kernel、pi-bot/client、src/contracts）与宿主交互，'
      + '不得直接耦合宿主内部实现。',
  },
];

const CONTRACTS_FORBIDDEN_EXTERNAL = /^(?:node:|hono(?:\/|$)|@earendil-works\/)/;

const BASELINE_RELATIVE = path.join('scripts', 'check-arch-baseline.json');

// ------------------------------------------------------------------ 用法

function parseArgs(argv) {
  const options = { root: process.cwd(), update: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--update') options.update = true;
    else if (arg === '--root') {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith('--')) usage(`--root 需要一个目录`);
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

// ------------------------------------------------------------------ 源码遍历与解析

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
function walkAst(node, visit, requireShadowed = false, isFunctionBody = false) {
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
function classifyDeclaration(node, requireShadowed = false) {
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

function extractSpecifier(node) {
  if (node.type === 'TSImportEqualsDeclaration') {
    return node.moduleReference?.expression?.value;
  }
  if (node.type === 'CallExpression') {
    return extractRequireSpecifier(node);
  }
  return node.source?.value;
}

/**
 * 非模块资源：样式、图片、字体、音视频、JSON、Markdown。它们确实存在（`.css` 还要数行数），但没有初始化顺序，
 * 所以不是值图里的节点 —— 也不能被当成「解析失败」。
 */
const NON_MODULE = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|mp4|webm|json|md)$/i;

/** 是不是一个**文件**。`fs.existsSync` 对同名目录也返回 true —— 那正是这个守卫瞎过的原因。 */
function isFile(absolute) {
  try {
    return fs.statSync(absolute).isFile();
  } catch {
    return false;
  }
}

const NODE_MODULES_SEGMENT = /(?:^|\/)node_modules(?:\/|$)/;

function normalizeAliasPattern(rawKey, isVite = false) {
  if (typeof rawKey !== 'string' || rawKey === '') return undefined;
  const starIndex = rawKey.indexOf('*');
  if (starIndex !== -1) {
    if (rawKey.indexOf('*', starIndex + 1) !== -1) return undefined;
    return {
      pattern: rawKey,
      prefix: rawKey.slice(0, starIndex),
      suffix: rawKey.slice(starIndex + 1),
      isWildcard: true,
    };
  }
  if (isVite) {
    const prefix = rawKey.endsWith('/') ? rawKey : `${rawKey}/`;
    return { pattern: `${prefix}*`, prefix, suffix: '', isWildcard: true };
  }
  return { pattern: rawKey, prefix: rawKey, suffix: '', isWildcard: false };
}

/**
 * 解析 tsconfig 允许的 JSONC 子集：可选 UTF-8 BOM、字符串外的 `//` 与块注释、以及 `}`/`]` 前的尾逗号。
 * 用状态机跳过双引号字符串与转义，避免破坏 `"@/*": ["./src/*"]`、`http://...` 等合法字符串内容。
 */
function parseJsonc(raw) {
  const text = raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  let uncommented = '';
  let inString = false;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (inString) {
      uncommented += ch;
      if (ch === '\\' && i + 1 < text.length) {
        i += 1;
        uncommented += text[i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      uncommented += ch;
      continue;
    }
    if (ch === '/' && text[i + 1] === '/') {
      i += 2;
      while (i < text.length && text[i] !== '\n' && text[i] !== '\r') i += 1;
      if (i < text.length) uncommented += text[i];
      continue;
    }
    if (ch === '/' && text[i + 1] === '*') {
      i += 2;
      let closed = false;
      while (i < text.length) {
        if (text[i] === '*' && text[i + 1] === '/') {
          i += 1;
          closed = true;
          break;
        }
        i += 1;
      }
      if (!closed) throw new SyntaxError('Unterminated block comment in tsconfig');
      uncommented += ' ';
      continue;
    }
    uncommented += ch;
  }

  let normalized = '';
  inString = false;
  for (let i = 0; i < uncommented.length; i += 1) {
    const ch = uncommented[i];
    if (inString) {
      normalized += ch;
      if (ch === '\\' && i + 1 < uncommented.length) {
        i += 1;
        normalized += uncommented[i];
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
      normalized += ch;
      continue;
    }
    if (ch === ',') {
      let j = i + 1;
      while (
        j < uncommented.length
        && (uncommented[j] === ' ' || uncommented[j] === '\t' || uncommented[j] === '\r' || uncommented[j] === '\n')
      ) {
        j += 1;
      }
      if (uncommented[j] === '}' || uncommented[j] === ']') continue;
    }
    normalized += ch;
  }
  return JSON.parse(normalized);
}

/**
 * 别名表：按项目（`web` / `kernel-plugins`）读取 `tsconfig.json` 的 `compilerOptions.paths`
 * 与 `web/vite.config.ts` 的 `resolve.alias`。支持精确键、通配符 `*` 与多 target，
 * 避免别名或后备 target 绕过跨层守卫。
 *
 * 别名是**项目内**的：匹配时要求 importer 所在的顶层目录与配置项目一致，
 * 否则服务端写一个 `@/x` 会被凭空解析成 `web/src/x`，图上多一条根本不存在的边。
 */
function readAliases(root) {
  const aliases = [];
  const byKey = new Map();
  const add = (project, rawKey, rawTarget, { isVite = false } = {}) => {
    if (typeof rawTarget !== 'string' || rawTarget === '') return;
    const spec = normalizeAliasPattern(rawKey, isVite);
    if (!spec) return;
    const id = `${project}\0${spec.pattern}`;
    let entry = byKey.get(id);
    if (!entry) {
      entry = { project, ...spec, targets: [], hasNodeModulesTarget: false };
      byKey.set(id, entry);
      aliases.push(entry);
    }
    const normalizedTarget = path.posix.normalize(path.posix.join(project, rawTarget));
    if (NODE_MODULES_SEGMENT.test(normalizedTarget)) {
      entry.hasNodeModulesTarget = true;
      return;
    }
    if (!entry.targets.includes(normalizedTarget)) entry.targets.push(normalizedTarget);
  };

  const readTsconfigPaths = (project) => {
    const tsconfig = path.join(root, project, 'tsconfig.json');
    if (!fs.existsSync(tsconfig)) return;
    try {
      const paths = parseJsonc(fs.readFileSync(tsconfig, 'utf-8')).compilerOptions?.paths ?? {};
      for (const [key, targets] of Object.entries(paths)) {
        if (!Array.isArray(targets)) continue;
        for (const target of targets) {
          if (typeof target === 'string') add(project, key, target);
        }
      }
    } catch {
      // 配置坏了不在这里报：tsc 自己会红，守卫不该抢它的活。
    }
  };

  readTsconfigPaths('web');

  const viteConfig = path.join(root, 'web', 'vite.config.ts');
  if (fs.existsSync(viteConfig)) {
    const text = fs.readFileSync(viteConfig, 'utf-8');
    // `'@': path.resolve(__dirname, './src')` / `"@": path.resolve(__dirname, "src")`
    const pattern = /(['"])([^'"]+)\1\s*:\s*path\.resolve\(\s*__dirname\s*,\s*(['"])([^'"]+)\3\s*\)/g;
    for (const match of text.matchAll(pattern)) {
      const rawTarget = match[4].replace(/\/?$/, '/*');
      add('web', match[2], rawTarget, { isVite: true });
    }
  }

  readTsconfigPaths('kernel-plugins');

  if (!aliases.some((alias) => alias.project === 'web')) {
    add('web', '@/*', './src/*');
  }

  // TS 匹配优先级：精确匹配先于通配；通配之间按 prefix 长度降序、suffix 长度降序。
  return aliases.sort((a, b) => {
    if (a.isWildcard !== b.isWildcard) return a.isWildcard ? 1 : -1;
    if (b.prefix.length !== a.prefix.length) return b.prefix.length - a.prefix.length;
    return b.suffix.length - a.suffix.length;
  });
}

function resolveModuleFile(root, base) {
  const stem = base.replace(/\.(js|jsx|ts|tsx|mjs|mts)$/, '');
  const candidates = [
    `${stem}.ts`,
    `${stem}.tsx`,
    `${stem}.mts`,
    `${stem}.d.ts`,
    `${stem}.js`,
    `${stem}.jsx`,
    `${stem}.mjs`,
    `${stem}/index.ts`,
    `${stem}/index.tsx`,
    `${stem}/index.mts`,
    `${stem}/index.d.ts`,
    `${stem}/index.js`,
    base,
  ];
  for (const candidate of candidates) {
    if (isFile(path.join(root, candidate))) return candidate;
  }
  return undefined;
}

function matchAlias(alias, specifier) {
  if (!alias.isWildcard) {
    return specifier === alias.prefix ? '' : undefined;
  }
  if (
    specifier.length < alias.prefix.length + alias.suffix.length
    || !specifier.startsWith(alias.prefix)
    || !specifier.endsWith(alias.suffix)
  ) {
    return undefined;
  }
  return specifier.slice(alias.prefix.length, specifier.length - alias.suffix.length);
}

/**
 * 解析一条 specifier，返回命中的目标路径数组（多 target 别名会收集所有存在的文件）。
 *
 * - 空数组：裸模块名（`node:fs`、`react`、`@radix-ui/react-dialog`）、非模块资源（样式表 / 图片 / `?raw`
 *   查询串）、或指向 `node_modules` / 无命中的 `*` 兜底别名。不是这张图的边，正常跳过。
 * - 非空：解析后的相对路径。是不是图里的节点由调用方拿文件集合去判 —— 解析不出来时返回原样路径，
 *   由调用方据此报错，而不是当作没写过。
 */
function resolveSpecifiers(root, fromRelative, specifier, aliases) {
  // `?raw` / `?url` / `?worker` 之类：Vite 把它变成字符串或构造函数，不是模块求值。
  if (specifier.includes('?') || specifier.includes('#')) return [];
  if (NON_MODULE.test(specifier)) return [];

  if (specifier.startsWith('.')) {
    const base = path.posix.normalize(path.posix.join(path.posix.dirname(fromRelative), specifier));
    return [resolveModuleFile(root, base) ?? base];
  }

  const project = fromRelative.split('/')[0];
  let matched;
  let captured;
  for (const alias of aliases) {
    if (alias.project !== project) continue;
    const hit = matchAlias(alias, specifier);
    if (hit !== undefined) {
      matched = alias;
      captured = hit;
      break;
    }
  }
  // 裸包名（`react`、`@radix-ui/…`），或别名不属于 importer 所在的项目（`src/` 里写 `@/x`：tsc 自己会报
  // TS2307，这里不去猜一个跨项目的目标）。
  if (matched === undefined) return [];

  const resolved = [];
  let firstBase;
  for (const target of matched.targets) {
    const substituted = target.includes('*') ? target.replace('*', () => captured) : target;
    const base = path.posix.normalize(substituted);
    if (NODE_MODULES_SEGMENT.test(base)) continue;
    if (firstBase === undefined) firstBase = base;
    const file = resolveModuleFile(root, base);
    if (file !== undefined && !resolved.includes(file)) resolved.push(file);
  }
  if (resolved.length > 0) return resolved;
  // 通配 "*" 兜底或含 node_modules 的别名没命中仓库文件时可能是 npm 包，不报悬空边。
  if (matched.pattern === '*' || matched.hasNodeModulesTarget || firstBase === undefined) return [];
  return [firstBase];
}

/**
 * 一次遍历收齐两件事：**依赖边**（给跨层规则）与**行数**（给棘轮）。两棵树的每个文件只读一次、只解析一次。
 */
function scan(root) {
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

// ------------------------------------------------------------------ 规则 1：值循环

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
function describeCycle(component, separator) {
  if (component.length === 1) return `${component[0]}（import 自己）`;
  return component.join(separator);
}

function checkValueCycles(edges) {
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

// ------------------------------------------------------------------ 规则 2：跨层导入

/**
 * 违规的跨层边，按 `from -> to` 收拢。
 *
 * 同一条边可能既被 `import {x}` 又被 `import type {T}` 命中；基线记的是**种类集合**，所以「type 升级成
 * value」这种变坏也能被抓到（见 {@link isCoveredByBaseline}）。
 */
function collectImportViolations(edges) {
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
function isCoveredByBaseline(baselineKinds, actualKinds) {
  const covered = new Set(baselineKinds);
  if (covered.has('value')) covered.add('type');
  return actualKinds.every((kind) => covered.has(kind));
}

// ------------------------------------------------------------------ 规则 3：行数棘轮

function collectLineViolations(files, baseline) {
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

// ------------------------------------------------------------------ 基线

function readBaseline(root) {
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
function writeBaseline(root, { violations, files }) {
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

// ------------------------------------------------------------------ 主流程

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
