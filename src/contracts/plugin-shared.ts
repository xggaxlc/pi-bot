/**
 * Shared scope and configuration-field contracts used by Cordis Kernel Plugins
 * and plugin management APIs/UI.
 *
 * Pure TypeScript contract module (no `node:*`, `hono`, or `@earendil-works/*` imports).
 * Re-exported by both `src/contracts/index.ts` and `web/src/types/index.ts`.
 */

export type ExtensionScopeMode = 'global' | 'selected' | 'off';

export interface ExtensionScope {
  scope: ExtensionScopeMode;
  bots?: string[];
  deny?: string[];
}

export interface ExtensionConfigField {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  default?: string | number | boolean;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}
