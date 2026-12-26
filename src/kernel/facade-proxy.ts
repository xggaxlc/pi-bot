/**
 * Reflection-safe facade helpers for kernel plugin services.
 *
 * Facades forward selected methods to the raw host service, but must never expose the raw
 * instance's own fields (private runtime state, maps, DB handles, callbacks) through property
 * reads or `Object.getOwnPropertyDescriptor` / `Reflect.ownKeys` / prototype reflection.
 */

export function bindPublicFacadeProperty<T extends object>(
  raw: T,
  prop: PropertyKey,
  hidden?: ReadonlySet<PropertyKey>,
): unknown {
  if (typeof prop !== 'string' || prop === '__proto__' || prop === 'constructor' || hidden?.has(prop)) return undefined;
  const own = Reflect.getOwnPropertyDescriptor(raw, prop);
  if (own && typeof own.value !== 'function') return undefined;
  const value = Reflect.get(raw, prop, raw);
  if (typeof value !== 'function') return undefined;
  return value.bind(raw);
}

/** Mutation traps rejecting writes/defines/deletes/setPrototypeOf/preventExtensions on read-only proxies. */
export const READ_ONLY_TRAPS = {
  set: () => false,
  defineProperty: () => false,
  deleteProperty: () => false,
  setPrototypeOf: () => false,
  preventExtensions: () => false,
  isExtensible: (target: unknown) => Reflect.isExtensible(target as object),
};

export function createFacadeProxy<T extends object>(
  raw: T,
  read: (target: T, prop: PropertyKey) => unknown,
  hidden?: ReadonlySet<PropertyKey>,
): T {
  const handler: ProxyHandler<T> = {
    ...READ_ONLY_TRAPS,
    get(target, prop) {
      if (typeof prop === 'symbol') return undefined;
      if (hidden?.has(prop)) return undefined;
      return read(target, prop);
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop);
      if (!desc || !desc.configurable) return desc;
      return undefined;
    },
    ownKeys(target) {
      return Reflect.ownKeys(target).filter((key) => {
        const desc = Reflect.getOwnPropertyDescriptor(target, key);
        return Boolean(desc && !desc.configurable);
      });
    },
    getPrototypeOf() {
      return Object.prototype;
    },
  };
  return new Proxy(raw, handler) as T;
}

export function assertAllowedEventName(pluginId: string, op: string, name: unknown): void {
  const label = String(name);
  if (label.startsWith('internal/')) {
    throw new Error(`Kernel plugin '${pluginId}' cannot use internal event '${label}' (${op})`);
  }
}
