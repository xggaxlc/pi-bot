import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import * as esbuild from 'esbuild';
import { isPathInside, realpathIfExists, samePath } from '../domain/path-normalize.js';

export const MAX_CLIENT_BUNDLE_BYTES = 512 * 1024;

const CLIENT_ENTRY_EXT_RE = /\.(?:tsx|ts|mts|jsx|js|mjs)$/i;
const LOCAL_MODULE_EXT_RE = /\.(?:tsx|ts|mts|jsx|js|mjs|json)$/i;
const STRIPPABLE_EXT_RE = /\.(?:js|jsx|mjs|ts|tsx|mts)$/i;
const RESOLVE_EXTENSIONS = ['.tsx', '.ts', '.mts', '.jsx', '.js', '.mjs', '.json'] as const;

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
  'pi-bot/client': buildSharedShim(
    'pi-bot/client',
    [
      'slots',
      'api',
      'useSlice',
      'useI18n',
      'Button',
      'Switch',
      'ErrorBoundary',
      'defineClientPlugin',
    ],
    true,
  ),
};

const SHARED_MODULE_FILTER = /^(?:react|react\/jsx-runtime|react-dom|pi-bot\/client)$/;

function buildSharedShim(
  specifier: string,
  namedExports: readonly string[],
  hasDefault: boolean,
): string {
  const lines = [
    `const __mod = globalThis.__PI_BOT_MODULES__?.['${specifier}'];`,
    `if (!__mod) throw new Error(${JSON.stringify(`Missing shared module '${specifier}' on globalThis.__PI_BOT_MODULES__`)});`,
  ];
  if (hasDefault) {
    lines.push('export default __mod.default ?? __mod;');
  }
  if (namedExports.length > 0) {
    lines.push(`export const { ${namedExports.join(', ')} } = __mod;`);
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

function createSharedPlugin(realDir: string, realEntry: string): esbuild.Plugin {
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

      build.onResolve({ filter: /.*/ }, (args) => {
        if (args.namespace === 'pibot-shared') {
          return { errors: [{ text: `Unexpected import '${args.path}' from shared shim` }] };
        }
        if (args.kind === 'entry-point') {
          try {
            return { path: resolveContainedFile(realDir, realEntry, 'Client entry') };
          } catch (error) {
            return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
          }
        }
        if (!args.path.startsWith('.') && !path.isAbsolute(args.path)) {
          return {
            errors: [
              {
                text: `Unsupported bare import '${args.path}' in client plugin bundle`,
              },
            ],
          };
        }

        const resolveDir = args.resolveDir || realDir;
        const candidate = resolveLocalModuleCandidate(resolveDir, args.path);
        if (!candidate) {
          const attempted = path.resolve(resolveDir, args.path);
          if (!isContainedInDir(realDir, attempted)) {
            return { errors: [{ text: `Import escapes plugin directory: ${args.path}` }] };
          }
          return { errors: [{ text: `Cannot resolve relative import '${args.path}'` }] };
        }

        let realTarget: string;
        try {
          realTarget = resolveContainedFile(realDir, candidate, `Import '${args.path}'`);
        } catch (error) {
          return { errors: [{ text: error instanceof Error ? error.message : String(error) }] };
        }

        if (!LOCAL_MODULE_EXT_RE.test(realTarget)) {
          return { errors: [{ text: `Unsupported import extension in client bundle: ${args.path}` }] };
        }

        return { path: realTarget };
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
 * - Rewrites shared host modules (`react`, `react/jsx-runtime`, `react-dom`, `pi-bot/client`)
 *   to read from `globalThis.__PI_BOT_MODULES__[...]`.
 * - Enforces strict `realpathSync` containment inside `pluginDir` for entry and all imports.
 * - Caps compiled output size at 512 KiB and caches by `pluginId` with SHA-256 content hash.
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
      plugins: [createSharedPlugin(realDir, realEntry)],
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
