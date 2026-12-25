import type { ClientPluginDefinition } from './types';

export function defineClientPlugin<T extends ClientPluginDefinition>(definition: T): T {
  return definition;
}
