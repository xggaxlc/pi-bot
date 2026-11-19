import { evalSafeExpr, renderSafeTemplate } from '../../../src/domain/extensions-expr.js';
import type { EntryTelemetry, ExtensionScope, ExtensionView, LiveStateView, UiBlock, UiTone } from '../types';

export { evalSafeExpr, renderSafeTemplate };

const VALID_TONES = new Set<UiTone>(['neutral', 'info', 'success', 'warning', 'danger']);

export interface EvaluatedFooterBadge {
  key: string;
  extId: string;
  label?: string;
  text: string;
  tone: UiTone;
  tooltip?: string;
}

export interface EvaluatedRuntimeMetricCard {
  key: string;
  extId: string;
  id: string;
  label: string;
  icon?: string;
  meta?: string;
  value: string | null;
  unit?: string;
  emptyText: string;
  tone: UiTone;
  summary?: string;
  spanFullOnTwoCol?: boolean;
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
      const tooltip = item.tooltip ? (renderSafeTemplate(item.tooltip, context)?.trim() || undefined) : undefined;
      badges.push({
        key: `${ext.id}:${i}`,
        extId: ext.id,
        label: item.label,
        text: rendered.trim(),
        tone: item.tone ?? 'neutral',
        tooltip,
      });
    }
  }

  return badges;
}

/**
 * Evaluate declarative `ui.runtimeMetrics` rules against active thread `liveState`.
 * Returns both metric cards for `RuntimeMetricsSlot` and non-empty summary snippets for collapsed `RuntimeSection`.
 */
export function evaluateRuntimeMetricCards(
  extensions: readonly ExtensionView[] | undefined,
  botId: string | null | undefined,
  liveState: LiveStateView | null | undefined,
): { cards: EvaluatedRuntimeMetricCard[]; summaryParts: string[] } {
  if (!extensions || extensions.length === 0) return { cards: [], summaryParts: [] };
  const cards: EvaluatedRuntimeMetricCard[] = [];
  const summaryParts: string[] = [];
  const liveObj: Record<string, unknown> = liveState ? (liveState as unknown as Record<string, unknown>) : {};

  for (const ext of extensions) {
    if (!isExtensionEnabledForBot(ext, botId)) continue;
    const rule = ext.ui?.runtimeMetrics;
    if (!rule || !Array.isArray(rule.items) || rule.items.length === 0) continue;

    const context: Record<string, unknown> = {
      live: liveObj,
      config: ext.config ?? {},
    };

    if (rule.when) {
      const guard = evalSafeExpr(rule.when, context);
      if (!guard.ok || !guard.value) continue;
    }

    for (let i = 0; i < rule.items.length; i += 1) {
      const item = rule.items[i]!;
      if (item.when) {
        const passed = evalSafeExpr(item.when, context);
        if (!passed.ok || !passed.value) continue;
      }

      const rawValue = renderSafeTemplate(item.valueTemplate, context);
      const value = rawValue && rawValue.trim() ? rawValue.trim() : null;
      const rawMeta = item.metaTemplate ? renderSafeTemplate(item.metaTemplate, context) : null;
      const meta = rawMeta && rawMeta.trim() ? rawMeta.trim() : undefined;

      let tone: UiTone = item.tone ?? 'neutral';
      if (item.toneExpr) {
        const evaluatedTone = evalSafeExpr(item.toneExpr, context);
        if (evaluatedTone.ok && typeof evaluatedTone.value === 'string' && VALID_TONES.has(evaluatedTone.value as UiTone)) {
          tone = evaluatedTone.value as UiTone;
        }
      }

      const rawSummary = item.summaryTemplate ? renderSafeTemplate(item.summaryTemplate, context) : null;
      const summary = rawSummary && rawSummary.trim() ? rawSummary.trim() : undefined;
      if (summary) summaryParts.push(summary);

      cards.push({
        key: `${ext.id}:${item.id}:${i}`,
        extId: ext.id,
        id: item.id,
        label: item.label,
        icon: item.icon,
        meta,
        value,
        unit: item.unit,
        emptyText: item.emptyText ?? '—',
        tone,
        summary,
        spanFullOnTwoCol: item.spanFullOnTwoCol,
      });
    }
  }

  return { cards, summaryParts };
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

/** Render-layer caps, mirroring `MAX_UI_BLOCKS` / `MAX_IFRAME_BLOCKS` in `src/domain/extensions-manifest.ts`. */
export const MAX_RENDERED_UI_BLOCKS = 50;
export const MAX_RENDERED_IFRAME_BLOCKS = 2;

export interface LimitedUiBlocks {
  blocks: UiBlock[];
  /** Blocks dropped by the total block cap. */
  droppedBlocks: number;
  /** Blocks dropped by the iframe cap. */
  droppedIframes: number;
}

/**
 * Truncates an over-large `UiBlock[]` before rendering: at most `maxBlocks` blocks in total and at most
 * `maxIframes` `type: 'iframe'` blocks. The server rejects such payloads up front; this is the last line of
 * defence for state written by older or misbehaving plugin versions.
 */
export function limitUiBlocks(
  blocks: readonly UiBlock[],
  options?: { maxBlocks?: number; maxIframes?: number },
): LimitedUiBlocks {
  const maxBlocks = options?.maxBlocks ?? MAX_RENDERED_UI_BLOCKS;
  const maxIframes = options?.maxIframes ?? MAX_RENDERED_IFRAME_BLOCKS;
  const kept: UiBlock[] = [];
  let droppedBlocks = 0;
  let droppedIframes = 0;
  let iframes = 0;
  for (const block of blocks) {
    if (kept.length >= maxBlocks) {
      droppedBlocks += 1;
      continue;
    }
    if (block && typeof block === 'object' && (block as { type?: unknown }).type === 'iframe') {
      if (iframes >= maxIframes) {
        droppedIframes += 1;
        continue;
      }
      iframes += 1;
    }
    kept.push(block);
  }
  return { blocks: kept, droppedBlocks, droppedIframes };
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
