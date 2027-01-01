import fs from 'node:fs';
import { createRequire, registerHooks } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isPathInside, realpathIfExists, samePath } from '../../domain/path-normalize.js';

const require = createRequire(import.meta.url);

let installed = false;
let resolvedMap: Map<string, string> | undefined;
const pluginRoots = new Set<string>();
const SHARED_SINGLETON_PACKAGES = [
  'cordis',
  'hono',
  '@earendil-works/pi-durable',
  '@earendil-works/pi-schema',
] as const;

function toFileUrl(specifierOrPath: string): string {
  if (specifierOrPath.startsWith('file://')) return specifierOrPath;
  return pathToFileURL(specifierOrPath).href;
}

function formatForPath(filePath: string): 'module-typescript' | 'module' {
  return /\.(?:ts|mts)$/i.test(filePath) ? 'module-typescript' : 'module';
}

function buildSingletonMap(): Map<string, string> {
  const map = new Map<string, string>();
  const kernelPublicPath = path.resolve(import.meta.dirname, '..', 'public.ts');
  map.set('pi-bot/kernel', toFileUrl(kernelPublicPath));

  // Resolve shared runtime singletons from Pi-Bot's own dependency graph so plugins
  // living anywhere on disk (e.g. ~/.pi-bot/kernel-plugins/<id>) share exact instances
  // of Cordis, Hono, pi-durable, and pi-schema.
  for (const pkg of SHARED_SINGLETON_PACKAGES) {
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

function isStrictlyInsideRoot(root: string, filePath: string): boolean {
  const resolved = path.resolve(filePath);
  if (samePath(root, resolved) || !isPathInside(root, resolved)) return false;
  const real = realpathIfExists(resolved);
  if (real && (samePath(root, real) || !isPathInside(root, real))) return false;
  return true;
}

function rawFilePathFromUrl(rawUrl: string): string | undefined {
  if (!rawUrl.startsWith('file://')) return undefined;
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
  return path.resolve(filePath);
}

function findOwningRoot(filePath: string): string | undefined {
  for (const root of pluginRoots) {
    if (isStrictlyInsideRoot(root, filePath)) return root;
  }
  return undefined;
}

function isInsidePluginNodeModules(root: string, filePath: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(filePath));
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const parts = rel.split(path.sep);
  return parts[0] === 'node_modules';
}

/**
 * Converts a `file://` URL (possibly carrying `?v=...` or tsx's encoded `%3Fv=...`) into
 * a clean local path if and only if it resides strictly inside the specified (or any registered) plugin root
 * and is NOT inside that plugin's `node_modules/` directory (which must use native Node ESM/CJS rules).
 */
function cleanFilePathFromUrl(rawUrl: string, requiredRoot?: string): string | undefined {
  if (pluginRoots.size === 0) return undefined;
  const resolved = rawFilePathFromUrl(rawUrl);
  if (!resolved) return undefined;
  if (requiredRoot) {
    if (!isStrictlyInsideRoot(requiredRoot, resolved)) return undefined;
    if (isInsidePluginNodeModules(requiredRoot, resolved)) return undefined;
    return resolved;
  }
  const owner = findOwningRoot(resolved);
  if (!owner || isInsidePluginNodeModules(owner, resolved)) return undefined;
  return resolved;
}

function extractCacheQuery(rawUrl: string): string {
  const qIdx = rawUrl.indexOf('?');
  if (qIdx >= 0) {
    const search = rawUrl.slice(qIdx + 1).split('#', 1)[0]!;
    const params = new URLSearchParams(search);
    const v = params.get('v');
    if (v) return `?v=${encodeURIComponent(v)}`;
    const ct = params.get('creatorTest');
    if (ct) return `?creatorTest=${encodeURIComponent(ct)}`;
  }
  const encMatch = rawUrl.match(/%3f([^?#]*)/i);
  if (encMatch) {
    try {
      const params = new URLSearchParams(decodeURIComponent(encMatch[1]!));
      const v = params.get('v');
      if (v) return `?v=${encodeURIComponent(v)}`;
      const ct = params.get('creatorTest');
      if (ct) return `?creatorTest=${encodeURIComponent(ct)}`;
    } catch {
      // ignore malformed encoding
    }
  }
  return '';
}

/** Register a plugin's real directory so its `.ts`/`.js` files load as ESM even without a local `package.json`. */
export function registerKernelPluginRoot(realDir: string): void {
  const normalized = realpathIfExists(realDir) ?? path.resolve(realDir);
  pluginRoots.add(normalized);
}

/** Unregister a plugin's directory when removed/unloaded. */
export function unregisterKernelPluginRoot(realDir: string): void {
  const normalized = realpathIfExists(realDir) ?? path.resolve(realDir);
  pluginRoots.delete(normalized);
  pluginRoots.delete(path.resolve(realDir));
}

/**
 * Installs synchronous Node 24 module hooks (idempotent) so external kernel plugins:
 * 1. Import `'pi-bot/kernel'`, `'cordis'`, `'hono'`, `'@earendil-works/pi-durable'`, and
 *    `'@earendil-works/pi-schema'` as exact host singletons;
 * 2. Load `.ts` / `.mts` / `.js` / `.mjs` modules as ESM with native Node 24 type stripping
 *    even when the plugin folder has no `package.json` (`"type": "module"`);
 * 3. Propagate cache-busting query tokens (`?v=...` / `?creatorTest=...`) onto relative imports
 *    and confine them strictly to the importing file's own plugin root.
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

      // Subpath imports of shared host packages (e.g. `hono/cors`, `hono/http-exception`)
      // must also resolve from the host's dependency graph so external plugins neither
      // fail with ERR_MODULE_NOT_FOUND nor load a second copy of Hono/Cordis internals.
      if (SHARED_SINGLETON_PACKAGES.some((pkg) => specifier.startsWith(`${pkg}/`))) {
        try {
          const subResolved = import.meta.resolve(specifier);
          if (subResolved.startsWith('file://')) {
            return {
              url: subResolved,
              format: formatForPath(fileURLToPath(subResolved)),
              shortCircuit: true,
            };
          }
        } catch {
          // Fall through to default resolution (e.g. package not exported subpath).
        }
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

      if ((specifier.startsWith('./') || specifier.startsWith('../')) && context.parentURL) {
        const parentPath = rawFilePathFromUrl(context.parentURL);
        const parentRoot = parentPath ? findOwningRoot(parentPath) : undefined;
        if (parentRoot && parentPath && !isInsidePluginNodeModules(parentRoot, parentPath)) {
          const parentBase = context.parentURL.split(/[?#]/, 1)[0]!;
          const decodedParent = parentBase.replace(/%3f[^/]*$/i, '');
          const candidateUrl = new URL(specifier, decodedParent).href;
          const cleanCandidate = cleanFilePathFromUrl(candidateUrl, parentRoot);
          if (!cleanCandidate) {
            throw new Error(`Relative import '${specifier}' escapes plugin directory`);
          }
          const cacheQuery = extractCacheQuery(context.parentURL);
          if (fs.existsSync(cleanCandidate) && /\.(?:ts|mts|js|mjs)$/i.test(cleanCandidate)) {
            const realCandidate = realpathIfExists(cleanCandidate);
            if (!realCandidate || !isStrictlyInsideRoot(parentRoot, realCandidate)) {
              throw new Error(`Relative import '${specifier}' escapes plugin directory`);
            }
            const cleanHref = `${toFileUrl(realCandidate)}${cacheQuery}`;
            return {
              url: cleanHref,
              format: formatForPath(realCandidate),
              shortCircuit: true,
            };
          }
          if (/\.js$/i.test(cleanCandidate)) {
            const tsCandidate = cleanCandidate.replace(/\.js$/i, '.ts');
            if (fs.existsSync(tsCandidate)) {
              const realTs = realpathIfExists(tsCandidate);
              if (!realTs || !isStrictlyInsideRoot(parentRoot, realTs)) {
                throw new Error(`Relative import '${specifier}' escapes plugin directory`);
              }
              return {
                url: `${toFileUrl(realTs)}${cacheQuery}`,
                format: 'module-typescript',
                shortCircuit: true,
              };
            }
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
