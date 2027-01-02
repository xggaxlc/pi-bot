import type { Context } from '@earendil-works/chord/context';
import { getOrThrow, type ExecutionEnv } from '@earendil-works/pi-durable/env';
import { normalizeToolPath, stripLocalToolPathPrefix } from '../../domain/path-normalize.js';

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
 * In 1.10.0 and earlier, upstream called `env.absolutePath(normalizeToolPath(args.path))`, folding Unicode spaces and
 * stripping leading `@`. In 1.11.0+, upstream passes `args.path` verbatim. Matching `upstreamArgPath`, `expected`
 * (the legacy normalized spelling), and `abs` keeps local leading-`@` stripping and remote/Unicode-space path handling
 * strictly aligned with `expandToolPath`, `resolveRemoteFsScope`, and `approvals.ts` without falling back to an ASCII
 * sibling directory.
 */
export function withExactToolPathEnv(env: ExecutionEnv, abs: string, upstreamArgPath: string): ExecutionEnv {
  const expected = normalizeToolPath(upstreamArgPath);
  return new Proxy(env, {
    get(target, prop, receiver) {
      if (prop === 'absolutePath') {
        return async (pathArg: string, context: Context) => {
          if (pathArg === upstreamArgPath || pathArg === expected || pathArg === abs) {
            return { ok: true as const, value: abs };
          }
          return target.absolutePath(pathArg, context);
        };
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
