import type { Context } from '@earendil-works/chord/context';
import { getOrThrow, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { stripLocalToolPathPrefix } from '../../domain/path-normalize.js';

export interface ExactToolPathOptions {
  /** Override whether a single leading `@` is stripped. Defaults to local env (`env.id === 'node:local'`). */
  stripAt?: boolean;
}

/**
 * Prepare a tool's raw `path` argument without folding Unicode spaces (e.g. U+3000, U+00A0).
 * Local file tools keep stripping a single leading `@`; remote environments treat `@` as a literal filename character.
 */
export function prepareToolPathArg(env: ExecutionEnv, rawPath: string, options?: ExactToolPathOptions): string {
  const stripAt = options?.stripAt ?? env.id === 'node:local';
  return stripAt ? stripLocalToolPathPrefix(rawPath) : rawPath;
}

/**
 * Resolve a tool's `path` argument to an absolute path via `env.absolutePath` without folding Unicode spaces.
 */
export async function resolveExactToolPath(
  env: ExecutionEnv,
  rawPath: string,
  ctx: Context,
  options?: ExactToolPathOptions,
): Promise<string> {
  return getOrThrow(await env.absolutePath(prepareToolPathArg(env, rawPath, options), ctx));
}

/** Return a Proxy over `api` with only `env` replaced so all other members pass through untouched. */
export function withEnv<T extends { env?: ExecutionEnv }>(api: T, env: ExecutionEnv): T {
  return new Proxy(api, {
    get(target, prop, receiver) {
      if (prop === 'env') return env;
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

/**
 * Wrap `env` so upstream `@earendil-works/pi-durable` file tools (`read`/`write`/`edit`) always resolve to the exact
 * `abs` already verified by `resolveExactToolPath`.
 *
 * In 1.11.0+, upstream `resolveReadToolPath` probes alternate spellings when `args.path` does not exist verbatim
 * (` AM.`/` PM.` → U+202F, NFD, straight `'` → U+2019, Unicode-space-folded forms, and segment-encoded `file://` URLs).
 * Because `read`/`write`/`edit` only ever resolve the single target path, returning `abs` unconditionally from
 * `env.absolutePath` deduplicates every probe and prevents opening or editing an unapproved sibling spelling.
 */
export function withExactToolPathEnv(env: ExecutionEnv, abs: string, _upstreamArgPath?: string): ExecutionEnv {
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'absolutePath') {
        return async () => ({ ok: true as const, value: abs });
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as ExecutionEnv;
}

/** Convenience wrapper combining `withEnv` and `withExactToolPathEnv`. */
export function withExactToolPathApi<T extends { env?: ExecutionEnv }>(
  api: T,
  abs: string,
  upstreamArgPath: string,
): T {
  return withEnv(api, withExactToolPathEnv(api.env!, abs, upstreamArgPath));
}
