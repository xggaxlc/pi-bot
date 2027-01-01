/**
 * 项目路径别名（JSONC `tsconfig.json` `paths` 与 `web/vite.config.ts` `resolve.alias`）
 * 与模块文件解析。
 */
import fs from 'node:fs';
import path from 'node:path';

/**
 * 非模块资源：样式、图片、字体、音视频、JSON、Markdown。它们确实存在（`.css` 还要数行数），但没有初始化顺序，
 * 所以不是值图里的节点 —— 也不能被当成「解析失败」。
 */
const NON_MODULE = /\.(css|scss|sass|less|svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|mp4|webm|json|md)$/i;

const NODE_MODULES_SEGMENT = /(?:^|\/)node_modules(?:\/|$)/;

/** 是不是一个**文件**。`fs.existsSync` 对同名目录也返回 true —— 那正是这个守卫瞎过的原因。 */
export function isFile(absolute) {
  try {
    return fs.statSync(absolute).isFile();
  } catch {
    return false;
  }
}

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
export function parseJsonc(raw) {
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
export function readAliases(root) {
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
export function resolveSpecifiers(root, fromRelative, specifier, aliases) {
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
