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

export function createFacadeProxy<T extends object>(
  raw: T,
  read: (target: T, prop: PropertyKey) => unknown,
  hidden?: ReadonlySet<PropertyKey>,
): T {
  return new Proxy(raw, {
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
  }) as T;
}
