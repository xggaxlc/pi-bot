import { Context, type Fiber } from 'cordis';

/**
 * Centralized access to Cordis runtime internals used by the kernel host.
 *
 * IMPORTANT: these helpers depend on PRIVATE / `@experimental @hidden` contracts of
 * `cordis@4.0.0-rc.16` (pinned in package.json):
 * - the internal `store` map of `ctx[Context.services]` (ServiceRegistry) holding `Impl` records
 *   (`{ name, value, ctx, check, isolate, dependents }`), marked `@experimental @hidden`;
 * - `Fiber._provisions` (TypeScript `private readonly` set of service implementations the
 *   fiber currently holds);
 * - assignment/monkey-patching of `fiber.dispose` (overridden per plugin fiber to wrap the
 *   original disposer);
 * - `ctx[Context.components].on('status', listener)` — the ComponentRegistry status event
 *   this module subscribes to in order to mirror Cordis fiber lifecycle into kernel records.
 *
 * NOT private contracts (documented / symbol-level public surface; stay as direct calls and
 * do not need these helpers): `fiber.snapshot`, `fiber.settle()`, `root.fiber.dispose()`, and
 * accessing `ctx[Context.services]` / `ctx[Context.components]` themselves (only the internals
 * returned by them — `.store` contents, `_provisions`, patched `dispose` — are private).
 *
 * Upgrading cordis requires running `test/kernel-cordis-compat-contract.test.ts`, which
 * exercises these helpers against real Cordis Context / Fiber instances and fails loudly if
 * any structure above shifts.
 */

/** Structural view of a Cordis service implementation record (`Impl` in cordis internals). */
export interface CordisServiceImpl {
  name: string;
  value?: unknown;
  ctx?: Context;
  isolate: symbol;
  check?: () => boolean;
  dependents?: Set<unknown>;
  release?: () => void;
}

/** Cordis' internal service store map: isolation realm symbol -> implementation record. */
export type CordisServiceStore = Record<symbol, CordisServiceImpl | undefined>;

/**
 * Read the raw service store of the root/any context (`ctx[Context.services].store`).
 * Only valid for reading internal `Impl` records — prefer the semantic helpers below.
 */
export function getCordisServiceStore(ctx: Context): CordisServiceStore {
  const registry = ctx[Context.services] as unknown as { store?: CordisServiceStore } | undefined;
  return registry?.store ?? (Object.create(null) as CordisServiceStore);
}

/**
 * List all currently provided service implementation records on `ctx`.
 * Mirrors `Reflect.ownKeys(store)` order; filters out malformed entries without a string name.
 */
export function listCordisServiceImpls(ctx: Context): CordisServiceImpl[] {
  const store = getCordisServiceStore(ctx);
  const out: CordisServiceImpl[] = [];
  for (const key of Reflect.ownKeys(store)) {
    const impl = store[key as symbol];
    if (!impl || typeof impl.name !== 'string') continue;
    out.push(impl);
  }
  return out;
}

/** Name of the fiber that provides a service implementation (`impl.ctx?.fiber?.name`). */
export function cordisServiceProviderFiberName(impl: CordisServiceImpl): string | undefined {
  const name = impl.ctx?.fiber?.name;
  return typeof name === 'string' ? name : undefined;
}

/**
 * Read the `_provisions` set of a Cordis fiber: service implementations whose disposal is
 * still owned by that fiber (used to defensively release provisions of a timed-out fiber).
 */
export function getCordisFiberProvisions(fiber: Fiber | undefined): Set<CordisServiceImpl> | undefined {
  if (!fiber) return undefined;
  return (fiber as unknown as { _provisions?: Set<CordisServiceImpl> })._provisions;
}

/**
 * Wrap and install a replacement `fiber.dispose` on a Cordis fiber, keeping the original
 * disposer callable from inside the wrapper. Returns the installed function.
 */
export function wrapCordisFiberDispose(
  fiber: Fiber,
  wrap: (previousDispose: () => Promise<void>) => () => Promise<void>,
): () => Promise<void> {
  const previousDispose = fiber.dispose;
  const nextDispose = wrap(previousDispose);
  Object.defineProperty(fiber, 'dispose', { configurable: true, value: nextDispose });
  return nextDispose;
}

/**
 * Subscribe to Cordis' component-registry fiber `status` events
 * (`ctx[Context.components].on('status', listener)`). Returns the unwatch function.
 */
export function onCordisFiberStatus(root: Context, listener: (fiber: Fiber) => void): () => void {
  return root[Context.components].on('status', listener);
}

/**
 * Defensively release every service provision still owned by `fiber` (used when a plugin fiber
 * timed out, e.g. from `new Service(ctx, name)` before `Service.init()` hung). Drops the live
 * store entry for matching implementations, notifies the isolated realm so dependents
 * re-evaluate, invokes the pending release callback if any, and removes the implementation
 * from the fiber's `_provisions` set. Returns the number of released provisions.
 */
export function releaseCordisFiberProvisions(root: Context, fiber: Fiber | undefined): number {
  const provisions = getCordisFiberProvisions(fiber);
  if (!provisions || provisions.size === 0) return 0;
  const store = getCordisServiceStore(root);
  let released = 0;
  for (const impl of Array.from(provisions)) {
    if (store[impl.isolate] === impl) {
      delete store[impl.isolate];
      root.isolate(impl.name, impl.isolate)[Context.services].notify([impl.name]);
    }
    impl.release?.();
    provisions.delete(impl);
    released += 1;
  }
  return released;
}
