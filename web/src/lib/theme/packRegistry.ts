import { sanitizeTokenDict } from './tokens';
import type { ThemeMode, ThemePack, ThemePresetId } from './types';

interface RegistryStackEntry {
  token: object;
  pack: ThemePack;
}

const registryStacks = new Map<string, RegistryStackEntry[]>();
let registeredListSnapshot: readonly ThemePack[] = [];
let registeredListDirty = true;

export function isValidThemeMode(value: unknown): value is ThemeMode {
  return value === 'auto' || value === 'light' || value === 'dark';
}

/** 非空合法字符串即可（允许异步主题插件稍后注册的 id，不做死白名单限制）。 */
export function isValidThemePreset(value: unknown): value is ThemePresetId {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= 128;
}

export function getRegisteredThemePacks(): readonly ThemePack[] {
  if (registeredListDirty) {
    const list: ThemePack[] = [];
    for (const stack of registryStacks.values()) {
      const top = stack[stack.length - 1];
      if (top) list.push(top.pack);
    }
    registeredListSnapshot = list;
    registeredListDirty = false;
  }
  return registeredListSnapshot;
}

export function getEffectivePack(packId: string): ThemePack | undefined {
  const stack = registryStacks.get(packId);
  return stack && stack.length > 0 ? stack[stack.length - 1]!.pack : undefined;
}

export function pushThemePackEntry(pack: ThemePack): {
  id: string;
  dispose: () => boolean;
} {
  if (!pack || typeof pack !== 'object' || !isValidThemePreset(pack.id)) {
    throw new Error('registerThemePack: pack.id must be a non-empty string');
  }
  const normalizedPack: ThemePack = {
    ...pack,
    id: pack.id.trim(),
    label: typeof pack.label === 'string' && pack.label.trim() ? pack.label : pack.id.trim(),
    description: typeof pack.description === 'string' ? pack.description : '',
    light: sanitizeTokenDict(pack.light),
    dark: sanitizeTokenDict(pack.dark),
  };
  const token = {};
  let stack = registryStacks.get(normalizedPack.id);
  if (!stack) {
    stack = [];
    registryStacks.set(normalizedPack.id, stack);
  }
  stack.push({ token, pack: normalizedPack });
  registeredListDirty = true;

  let disposed = false;
  return {
    id: normalizedPack.id,
    dispose: () => {
      if (disposed) return false;
      disposed = true;
      const currentStack = registryStacks.get(normalizedPack.id);
      if (!currentStack) return false;
      const idx = currentStack.findIndex((entry) => entry.token === token);
      if (idx === -1) return false;
      currentStack.splice(idx, 1);
      if (currentStack.length === 0) registryStacks.delete(normalizedPack.id);
      registeredListDirty = true;
      return true;
    },
  };
}

export function notifySubscribers(listeners: Set<() => void>): void {
  for (const listener of Array.from(listeners)) {
    try {
      listener();
    } catch {
      // A throwing listener must not break other theme subscribers.
    }
  }
}
