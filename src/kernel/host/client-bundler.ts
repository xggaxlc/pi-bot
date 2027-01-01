import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { isPathInside, realpathIfExists, samePath } from '../../domain/path-normalize.js';
import {
  PI_BOT_CLIENT_EXPORTS,
  STALE_HOST_SHARED_MODULE_ERROR_CODE,
  STALE_HOST_SHARED_MODULE_ERROR_NAME,
} from '../../contracts/kernel-client.js';

export const MAX_CLIENT_BUNDLE_BYTES = 2 * 1024 * 1024;

const CLIENT_ENTRY_EXT_RE = /\.(?:tsx|ts|mts|jsx|js|mjs)$/i;
const LOCAL_MODULE_EXT_RE = /\.(?:tsx|ts|mts|jsx|js|mjs|cjs|json|css)$/i;
const STRIPPABLE_EXT_RE = /\.(?:js|jsx|mjs|cjs|ts|tsx|mts)$/i;
const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.cjs', '.json', '.css'] as const;

const SHARED_SHIMS: Readonly<Record<string, string>> = {
  react: buildSharedShim(
    'react',
    [
      'useState',
      'useEffect',
      'useMemo',
      'useCallback',
      'useRef',
      'useContext',
      'useReducer',
      'useLayoutEffect',
      'useId',
      'useSyncExternalStore',
      'createElement',
      'Fragment',
      'memo',
      'forwardRef',
      'Suspense',
      'createContext',
      'Children',
      'cloneElement',
      'isValidElement',
      'startTransition',
      'useTransition',
      'useDeferredValue',
    ],
    true,
  ),
  'react/jsx-runtime': buildSharedShim('react/jsx-runtime', ['jsx', 'jsxs', 'Fragment'], false),
  'react-dom': buildSharedShim('react-dom', ['createPortal', 'flushSync'], true),
  'motion/react': buildSharedShim(
    'motion/react',
    ['motion', 'AnimatePresence', 'useReducedMotion', 'LayoutGroup', 'MotionConfig'],
    false,
  ),
  'pi-bot/client': buildSharedShim('pi-bot/client', PI_BOT_CLIENT_EXPORTS, true),
};

const SHARED_MODULE_FILTER = /^(?:react|react\/jsx-runtime|react-dom|motion\/react|pi-bot\/client)$/;

function buildSharedShim(
  specifier: string,
  namedExports: readonly string[],
  hasDefault: boolean,
): string {
  const specJson = JSON.stringify(specifier);
  const codeJson = JSON.stringify(STALE_HOST_SHARED_MODULE_ERROR_CODE);
  const nameJson = JSON.stringify(STALE_HOST_SHARED_MODULE_ERROR_NAME);
  const lines = [
    `const __mod = globalThis.__PI_BOT_MODULES__?.[${specJson}];`,
    `const __staleErr = (msg, missing) => Object.assign(new Error(msg), { name: ${nameJson}, code: ${codeJson}, specifier: ${specJson}, missingExports: missing });`,
    `if (!__mod || (typeof __mod !== 'object' && typeof __mod !== 'function')) {`,
    `  throw __staleErr(${JSON.stringify(`Host page is outdated: missing shared module '${specifier}' on globalThis.__PI_BOT_MODULES__. Please refresh the page.`)}, []);`,
    `}`,
  ];
  if (namedExports.length > 0) {
    lines.push(
      `const __pick = (k) => {`,
      `  if (!(k in __mod) || __mod[k] === undefined) {`,
      `    throw __staleErr(${JSON.stringify(`Host page is outdated: shared module '${specifier}' is missing required export(s): `)} + k + ". Please refresh the page.", [k]);`,
      `  }`,
      `  return __mod[k];`,
      `};`,
    );
  }
  if (hasDefault && namedExports.length > 0) {
    const namedMapJson = JSON.stringify(Object.fromEntries(namedExports.map((name) => [name, 1])));
    lines.push(
      `const __def = () => new Proxy(__mod.default ?? __mod, { get: (t, k) => Object.hasOwn(${namedMapJson}, k) ? __pick(k) : t[k] });`,
      'export default /* @__PURE__ */ __def();',
    );
  } else if (hasDefault) {
    lines.push('export default __mod.default ?? __mod;');
  }
  for (const name of namedExports) {
    lines.push(`export const ${name} = /* @__PURE__ */ __pick(${JSON.stringify(name)});`);
  }
  return `${lines.join('\n')}\n`;
}

function isContainedInDir(realDir: string, realTarget: string): boolean {
  return !samePath(realDir, realTarget) && isPathInside(realDir, realTarget);
}

function pathExistsOrSymlink(target: string): boolean {
  try {
    fs.lstatSync(target);
    return true;
  } catch {
    return false;
  }
}

function resolvePluginNodeModulesDir(realDir: string): string | undefined {
  const candidate = path.join(realDir, 'node_modules');
  if (!pathExistsOrSymlink(candidate)) return undefined;
  try {
    const stat = fs.lstatSync(candidate);
    if (stat.isSymbolicLink() || !stat.isDirectory()) return undefined;
    const realNm = realpathIfExists(candidate);
    if (!realNm || !isContainedInDir(realDir, realNm)) return undefined;
    return realNm;
  } catch {
    return undefined;
  }
}

function resolveContainedFile(realDir: string, candidate: string, label: string): string {
  if (!pathExistsOrSymlink(candidate)) {
    throw new Error(`${label} not found`);
  }
  const realTarget = realpathIfExists(candidate);
  if (!realTarget) {
    throw new Error(`${label} not found`);
  }
  if (!isContainedInDir(realDir, realTarget)) {
    throw new Error(`${label} escapes plugin directory`);
  }
  if (!fs.statSync(realTarget).isFile()) {
    throw new Error(`${label} is not a file`);
  }
  return realTarget;
}

function resolveLocalModuleCandidate(resolveDir: string, spec: string): string | undefined {
  const base = path.resolve(resolveDir, spec);
  const candidates = new Set<string>([base]);
  const stem = base.replace(STRIPPABLE_EXT_RE, '');
  for (const ext of RESOLVE_EXTENSIONS) {
    candidates.add(`${base}${ext}`);
    candidates.add(`${stem}${ext}`);
    candidates.add(path.join(base, `index${ext}`));
  }

  for (const candidate of candidates) {
    if (!pathExistsOrSymlink(candidate)) continue;
    try {
      const stat = fs.lstatSync(candidate);
      if (stat.isDirectory()) continue;
      return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function createSharedPlugin(pluginId: string, realDir: string, realEntry: string): esbuild.Plugin {
  const realNodeModulesDir = resolvePluginNodeModulesDir(realDir);

  return {
    name: 'pibot-shared',
    setup(build) {
      build.onResolve({ filter: SHARED_MODULE_FILTER }, (args) => ({
        path: args.path,
        namespace: 'pibot-shared',
      }));

      build.onLoad({ filter: /.*/, namespace: 'pibot-shared' }, (args) => {
        const contents = SHARED_SHIMS[args.path];
        if (!contents) {
          return { errors: [{ text: `Unknown shared module '${args.path}'` }] };
        }
        return { contents, loader: 'js' };
      });

      build.onResolve({ filter: /.*/ }, async (args) => {
        if (args.namespace === 'pibot-shared') {
          return { errors: [{ text: `Unexpected import '${args.path}' from shared shim` }] };
        }
        if (args.pluginData?.fromPluginNodeModules) {
          return undefined;
        }
        if (args.kind === 'entry-point') {
          try {
            return { path: resolveContainedFile(realDir, realEntry, 'Client entry') };
          } catch (error) {
            return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
          }
        }
        if (!args.path.startsWith('.') && !path.isAbsolute(args.path)) {
          if (!realNodeModulesDir) {
            return {
              errors: [
                {
                  text: `Unsupported bare import '${args.path}' in client plugin bundle`,
                },
              ],
            };
          }
          const resolved = await build.resolve(args.path, {
            resolveDir: args.resolveDir || realDir,
            kind: args.kind,
            pluginData: { fromPluginNodeModules: true },
          });
          if (resolved.errors.length > 0 || !resolved.path) {
            return {
              errors: [
                {
                  text: `Cannot resolve package '${args.path}' in plugin node_modules`,
                },
              ],
            };
          }
          const realResolved = realpathIfExists(resolved.path);
          if (!realResolved || !isContainedInDir(realNodeModulesDir, realResolved)) {
            return {
              errors: [
                {
                  text: `Package '${args.path}' escapes plugin node_modules directory`,
                },
              ],
            };
          }
          return { path: realResolved };
        }

        const resolveDir = args.resolveDir || realDir;
        const fromNodeModules = Boolean(
          realNodeModulesDir && (samePath(realNodeModulesDir, resolveDir) || isContainedInDir(realNodeModulesDir, resolveDir)),
        );
        const boundaryDir = fromNodeModules && realNodeModulesDir ? realNodeModulesDir : realDir;
        const candidate = resolveLocalModuleCandidate(resolveDir, args.path);
        if (!candidate) {
          if (fromNodeModules) {
            const resolved = await build.resolve(args.path, {
              resolveDir,
              kind: args.kind,
              pluginData: { fromPluginNodeModules: true },
            });
            if (resolved.errors.length === 0 && resolved.path) {
              const realResolved = realpathIfExists(resolved.path);
              if (realResolved && isContainedInDir(boundaryDir, realResolved)) {
                return { path: realResolved };
              }
              return { errors: [{ text: `Import escapes plugin directory: ${args.path}` }] };
            }
          }
          const attempted = path.resolve(resolveDir, args.path);
          if (!isContainedInDir(boundaryDir, attempted)) {
            return { errors: [{ text: `Import escapes plugin directory: ${args.path}` }] };
          }
          return { errors: [{ text: `Cannot resolve relative import '${args.path}'` }] };
        }

        let realTarget: string;
        try {
          realTarget = resolveContainedFile(boundaryDir, candidate, `Import '${args.path}'`);
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
        }

        if (!LOCAL_MODULE_EXT_RE.test(realTarget)) {
          return { errors: [{ text: `Unsupported import extension in client bundle: ${args.path}` }] };
        }

        return { path: realTarget };
      });

      build.onLoad({ filter: /\.css$/i, namespace: 'file' }, async (args) => {
        let realTarget: string;
        try {
          realTarget = resolveContainedFile(realDir, args.path, `Stylesheet '${path.basename(args.path)}'`);
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
        }
        try {
          const rawCss = fs.readFileSync(realTarget, 'utf8');
          // CSS is injected into a <style> tag on the host page. Block file:// URLs so a
          // stylesheet cannot reference local filesystem URLs (http(s)/data/relative URLs are
          // resolved by the browser over HTTP, never from host disk).
          if (/url\(\s*['"]?\s*file:/i.test(rawCss) || /@import\s+['"]?\s*file:/i.test(rawCss)) {
            throw new Error(`Stylesheet '${path.basename(realTarget)}' must not reference file:// URLs`);
          }
          const transformed = await esbuild.transform(rawCss, {
            loader: 'css',
            minify: true,
            logLevel: 'silent',
          });
          const contents = [
            `const __css = ${JSON.stringify(transformed.code)};`,
            `const __reg = globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__;`,
            `if (typeof __reg === 'function') __reg(${JSON.stringify(pluginId)}, __css, import.meta.url);`,
            `export default __css;`,
          ].join('\n');
          return { contents, loader: 'js' };
        } catch (error) {
          return { errors: [{ text: `CSS transform failed for '${path.basename(args.path)}': ${error instanceof Error ? error.message : String(error)}` }] };
        }
      });

      build.onLoad({ filter: /.*/, namespace: 'file' }, (args) => {
        try {
          resolveContainedFile(realDir, args.path, `Module '${path.basename(args.path)}'`);
          return undefined;
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
        }
      });
    },
  };
}

export interface CompiledClientBundle {
  code: string;
  hash: string;
  bytes: number;
  entry: string;
  pluginDir: string;
}

/**
 * In-process esbuild bundler for Cordis kernel plugin client entries.
 *
 * - Compiles `<pluginDir>/<manifest.clientEntry>` (TSX/TS/JSX/JS) into browser ESM.
 * - Rewrites shared host modules (`react`, `react/jsx-runtime`, `react-dom`, `motion/react`, `pi-bot/client`)
 *   to read from `globalThis.__PI_BOT_MODULES__[...]`.
 * - Resolves bare npm packages strictly from `<pluginDir>/node_modules/` when present.
 * - Inlines plugin `.css` imports via `globalThis.__PI_BOT_REGISTER_PLUGIN_CSS__`.
 * - Enforces strict `realpathSync` containment inside `pluginDir` for entry and all imports.
 * - Caps compiled output size at 2 MiB and caches by `pluginId` with SHA-256 content hash.
 */
export class KernelClientBundler {
  private readonly cache = new Map<string, CompiledClientBundle>();

  async bundle(
    pluginId: string,
    pluginDir: string,
    clientEntry: string,
  ): Promise<CompiledClientBundle> {
    const cached = this.cache.get(pluginId);
    if (cached && cached.pluginDir === pluginDir && cached.entry === clientEntry) {
      return cached;
    }

    const trimmed = clientEntry.trim();
    if (
      !trimmed
      || trimmed.includes('\0')
      || trimmed.includes('\\')
      || path.isAbsolute(trimmed)
      || trimmed.includes('..')
      || !CLIENT_ENTRY_EXT_RE.test(trimmed)
    ) {
      throw new Error(`Invalid clientEntry path: ${clientEntry}`);
    }

    const realDir = realpathIfExists(pluginDir);
    if (!realDir) {
      throw new Error(`Plugin directory not found: ${pluginDir}`);
    }
    const candidate = path.resolve(pluginDir, trimmed);
    const realEntry = resolveContainedFile(realDir, candidate, `Client entry '${trimmed}'`);

    const result = await esbuild.build({
      entryPoints: [realEntry],
      bundle: true,
      minify: true,
      write: false,
      format: 'esm',
      platform: 'browser',
      target: ['es2022'],
      jsx: 'automatic',
      jsxImportSource: 'react',
      absWorkingDir: realDir,
      tsconfigRaw: '{}',
      define: { 'process.env.NODE_ENV': '"production"' },
      logLevel: 'silent',
      plugins: [createSharedPlugin(pluginId, realDir, realEntry)],
    });

    const jsOutput = result.outputFiles.find((file) => file.path.endsWith('.js')) ?? result.outputFiles[0];
    if (!jsOutput) {
      throw new Error(`Client bundler produced no output for '${pluginId}'`);
    }

    const code = jsOutput.text;
    const bytes = Buffer.byteLength(code, 'utf8');
    if (bytes > MAX_CLIENT_BUNDLE_BYTES) {
      throw new Error(
        `Client bundle for '${pluginId}' exceeds max size (${bytes} bytes > ${MAX_CLIENT_BUNDLE_BYTES} bytes)`,
      );
    }

    const hash = crypto.createHash('sha256').update(code).digest('hex').slice(0, 12);
    const compiled: CompiledClientBundle = {
      code,
      hash,
      bytes,
      entry: clientEntry,
      pluginDir,
    };
    this.cache.set(pluginId, compiled);
    return compiled;
  }

  getCachedHash(pluginId: string): string | undefined {
    return this.cache.get(pluginId)?.hash;
  }

  invalidate(pluginId: string): void {
    this.cache.delete(pluginId);
  }

  clear(): void {
    this.cache.clear();
  }
}
