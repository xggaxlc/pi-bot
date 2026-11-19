import { evalSafeExpr, renderSafeTemplate } from '../../../src/domain/extensions-expr.js';
import type { EntryTelemetry, ExtensionScope, ExtensionView, UiBlock, UiTone } from '../types';

export { evalSafeExpr, renderSafeTemplate };

export interface EvaluatedFooterBadge {
  key: string;
  extId: string;
  label?: string;
  text: string;
  tone: UiTone;
  tooltip?: string;
}

/** Browser-safe per-Bot scope predicate mirroring `isExtensionEnabledForBot`. */
export function isExtensionEnabledForBot(
  ext: Pick<ExtensionView, 'enabled' | 'status' | 'scope'>,
  botId: string | null | undefined,
): boolean {
  if (!ext.enabled || ext.status === 'disabled' || ext.status === 'error' || ext.status === 'tripped') {
    return false;
  }
  const scope: ExtensionScope | undefined = ext.scope;
  if (!scope || scope.scope === 'off') return false;
  if (!botId) return scope.scope === 'global';
  if (scope.scope === 'global') {
    return !(scope.deny ?? []).includes(botId);
  }
  if (scope.scope === 'selected') {
    return (scope.bots ?? []).includes(botId) && !(scope.deny ?? []).includes(botId);
  }
  return false;
}

/**
 * Evaluate declarative `ui.messageFooter` badge rules for an assistant entry.
 * Never throws; missing/null/NaN telemetry fields are silently omitted.
 */
export function evaluateMessageFooterBadges(
  extensions: readonly ExtensionView[] | undefined,
  botId: string | null | undefined,
  telemetry: EntryTelemetry | undefined,
): EvaluatedFooterBadge[] {
  if (!extensions || extensions.length === 0 || !telemetry) return [];
  const badges: EvaluatedFooterBadge[] = [];

  for (const ext of extensions) {
    if (!isExtensionEnabledForBot(ext, botId)) continue;
    const footer = ext.ui?.messageFooter;
    if (!footer || !Array.isArray(footer.items) || footer.items.length === 0) continue;

    const context: Record<string, unknown> = {
      telemetry,
      config: ext.config ?? {},
    };

    if (footer.when) {
      const guard = evalSafeExpr(footer.when, context);
      if (!guard.ok || !guard.value) continue;
    }

    for (let i = 0; i < footer.items.length; i += 1) {
      const item = footer.items[i]!;
      if (item.when) {
        const passed = evalSafeExpr(item.when, context);
        if (!passed.ok || !passed.value) continue;
      }
      const rendered = renderSafeTemplate(item.template, context);
      if (!rendered || !rendered.trim()) continue;
      badges.push({
        key: `${ext.id}:${i}`,
        extId: ext.id,
        label: item.label,
        text: rendered.trim(),
        tone: item.tone ?? 'neutral',
        tooltip: item.tooltip,
      });
    }
  }

  return badges;
}

/** Stable composite cache key for `ext_state` entries stored in the app store. */
export function extStateCacheKey(
  extId: string,
  scopeType: 'global' | 'bot' | 'conversation',
  scopeId: string,
  key: string,
): string {
  return `${extId}\u0000${scopeType}\u0000${scopeId}\u0000${key}`;
}

/**
 * Extracts `UiBlock[]` from an `ext_state` payload (`UiBlock[]` or `{ blocks: UiBlock[] }`).
 * Returns `null` when the payload does not follow a block list shape.
 */
export function normalizeUiBlocks(value: unknown): UiBlock[] | null {
  if (Array.isArray(value)) {
    return value.filter((item): item is UiBlock => Boolean(item && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string'));
  }
  if (value && typeof value === 'object' && Array.isArray((value as { blocks?: unknown }).blocks)) {
    const raw = (value as { blocks: unknown[] }).blocks;
    return raw.filter((item): item is UiBlock => Boolean(item && typeof item === 'object' && typeof (item as { type?: unknown }).type === 'string'));
  }
  return null;
}
