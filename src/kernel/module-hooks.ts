import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const require = createRequire(import.meta.url);

let installed = false;
let resolvedMap: Map<string, string> | undefined;
const pluginRoots = new Set<string>();

function toFileUrl(specifierOrPath: string): string {
  if (specifierOrPath.startsWith('file://')) return specifierOrPath;
  return pathToFileURL(specifierOrPath).href;
}

function formatForPath(filePath: string): 'module-typescript' | 'module' {
  return /\.(?:ts|mts)$/i.test(filePath) ? 'module-typescript' : 'module';
}

function buildSingletonMap(): Map<string, string> {
  const map = new Map<string, string>();
  const kernelPublicPath = path.resolve(import.meta.dirname, 'public.ts');
  map.set('pi-bot/kernel', toFileUrl(kernelPublicPath));

  // Resolve shared runtime singletons from Pi-Bot's own dependency graph so plugins
  // living anywhere on disk (e.g. ~/.pi-bot/kernel-plugins/<id>) share exact instances
  // of Cordis, Hono, pi-durable, and pi-schema.
  const sharedPackages = [
    'cordis',
    'hono',
    '@earendil-works/pi-durable',
    '@earendil-works/pi-schema',
  ] as const;

  for (const pkg of sharedPackages) {
    try {
      const resolved = import.meta.resolve(pkg);
      map.set(pkg, toFileUrl(resolved));
    } catch {
      try {
        const resolved = require.resolve(pkg);
        map.set(pkg, toFileUrl(resolved));
      } catch {
        // Leave unresolved if package is not present in this environment.
      }
    }
  }
  return map;
}

/**
 * Converts a `file://` URL (possibly carrying `?v=...` or tsx's encoded `%3Fv=...`) into
 * a clean local path if and only if it resides inside a registered plugin root.
 */
function cleanFilePathFromUrl(rawUrl: string): string | undefined {
  if (!rawUrl.startsWith('file://') || pluginRoots.size === 0) return undefined;
  const noQuery = rawUrl.split(/[?#]/, 1)[0]!;
  let filePath: string;
  try {
    filePath = fileURLToPath(noQuery);
  } catch {
    return undefined;
  }
  // Handle tsx rewriting `index.ts?v=1` into `index.ts%3Fv=1?v=1&tsx-commonjs-virtual-query=1`.
  const qIdx = filePath.indexOf('?');
  if (qIdx >= 0) filePath = filePath.slice(0, qIdx);
  const resolved = path.resolve(filePath);
  for (const root of pluginRoots) {
    const rel = path.relative(root, resolved);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      return resolved;
    }
  }
  return undefined;
}

/** Register a plugin's real directory so its `.ts`/`.js` files load as ESM even without a local `package.json`. */
export function registerKernelPluginRoot(realDir: string): void {
  pluginRoots.add(path.resolve(realDir));
}

/**
 * Installs synchronous Node 24 module hooks (idempotent) so external kernel plugins:
 * 1. Import `'pi-bot/kernel'`, `'cordis'`, `'hono'`, `'@earendil-works/pi-durable'`, and
 *    `'@earendil-works/pi-schema'` as exact host singletons;
 * 2. Load `.ts` / `.mts` / `.js` / `.mjs` modules as ESM with native Node 24 type stripping
 *    even when the plugin folder has no `package.json` (`"type": "module"`).
 */
export function installKernelModuleHooks(): void {
  if (installed) return;
  installed = true;
  resolvedMap = buildSingletonMap();

  registerHooks({
    resolve(specifier, context, nextResolve) {
      const target = resolvedMap?.get(specifier);
      if (target) {
        return {
          url: target,
          format: formatForPath(target),
          shortCircuit: true,
        };
      }

      if (specifier.startsWith('file://')) {
        const cleanPath = cleanFilePathFromUrl(specifier);
        if (cleanPath && /\.(?:ts|mts|js|mjs)$/i.test(cleanPath) && fs.existsSync(cleanPath)) {
          return {
            url: specifier,
            format: formatForPath(cleanPath),
            shortCircuit: true,
          };
        }
      }

      if (
        (specifier.startsWith('./') || specifier.startsWith('../')) &&
        context.parentURL &&
        cleanFilePathFromUrl(context.parentURL)
      ) {
        const parentBase = context.parentURL.split(/[?#]/, 1)[0]!;
        const decodedParent = parentBase.replace(/%3f[^/]*$/i, '');
        const candidateUrl = new URL(specifier, decodedParent).href;
        const cleanCandidate = cleanFilePathFromUrl(candidateUrl);
        if (cleanCandidate && fs.existsSync(cleanCandidate) && /\.(?:ts|mts|js|mjs)$/i.test(cleanCandidate)) {
          return {
            url: candidateUrl,
            format: formatForPath(cleanCandidate),
            shortCircuit: true,
          };
        }
        if (cleanCandidate && /\.js$/i.test(cleanCandidate)) {
          const tsCandidate = cleanCandidate.replace(/\.js$/i, '.ts');
          if (fs.existsSync(tsCandidate)) {
            return {
              url: toFileUrl(tsCandidate),
              format: 'module-typescript',
              shortCircuit: true,
            };
          }
        }
      }

      return nextResolve(specifier, context);
    },
    load(url, context, nextLoad) {
      const pluginFile = cleanFilePathFromUrl(url);
      if (pluginFile && /\.(?:ts|mts|js|mjs)$/i.test(pluginFile) && fs.existsSync(pluginFile)) {
        return {
          format: formatForPath(pluginFile),
          source: fs.readFileSync(pluginFile, 'utf8'),
          shortCircuit: true,
        };
      }
      return nextLoad(url, context);
    },
  });
}

/** Exposed for unit tests inspecting which singleton URLs are mapped. */
export function getKernelSingletonSpecifiers(): string[] {
  return [...(resolvedMap ?? buildSingletonMap()).keys()];
}
