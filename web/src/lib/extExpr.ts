import { evalSafeExpr, renderSafeTemplate } from '../../../src/domain/extensions-expr.js';
import type { EntryTelemetry, ExtensionScope, ExtensionView, LiveStateView, UiBlock, UiTone } from '../types';
import { t as translate, type MessageKey, type UiLocale } from './i18n';

export { evalSafeExpr, renderSafeTemplate };

const VALID_TONES = new Set<UiTone>(['neutral', 'info', 'success', 'warning', 'danger']);

/**
 * 内置 perf-metrics 是平台自带清单，展示文案由前端按语言生成；第三方扩展仍显示作者自己的
 * `label` / `tooltip`，这里只按「扩展 id + 条目 id/原文」精确命中，不做「看到中文就翻译」。
 */
const PERF_METRICS_EXT_ID = 'perf-metrics';

const PERF_FOOTER_LABEL_KEYS: Record<string, MessageKey> = {
  '缓存': 'ws.ext.perf.footerCache',
  '首字': 'ws.ext.perf.footerTtft',
  '速度': 'ws.ext.perf.footerTps',
  '工具': 'ws.ext.perf.footerTools',
};

const PERF_FOOTER_TOOLTIP_RULES: Record<string, { key: MessageKey; source: string; prefix?: boolean }> = {
  '缓存': { key: 'ws.ext.perf.tooltipCacheRead', source: '缓存读取', prefix: true },
  '首字': { key: 'ws.ext.perf.tooltipTtft', source: '首字耗时（TTFT）' },
  '速度': { key: 'ws.ext.perf.tooltipTps', source: '生成速度（TPS）' },
  '工具': { key: 'ws.ext.perf.tooltipTools', source: '本轮工具调用次数' },
};

const PERF_RUNTIME_ITEM_KEYS: Record<
  string,
  { label: MessageKey; shortLabel: MessageKey; summaryPrefix?: MessageKey; summarySource?: string }
> = {
  'runtime-cache-hit': {
    label: 'ws.ext.perf.runtimeCacheHit',
    shortLabel: 'ws.ext.perf.runtimeCacheHitShort',
    summaryPrefix: 'ws.ext.perf.summaryCache',
    summarySource: '缓存 ',
  },
  'runtime-ttft': {
    label: 'ws.ext.perf.runtimeTtft',
    shortLabel: 'ws.ext.perf.runtimeTtftShort',
    summaryPrefix: 'ws.ext.perf.summaryTtft',
    summarySource: '首字 ',
  },
  'runtime-tps': {
    label: 'ws.ext.perf.runtimeTps',
    shortLabel: 'ws.ext.perf.runtimeTpsShort',
  },
};

function localizePerfFooterLabel(label: string | undefined, locale: UiLocale | undefined): string | undefined {
  if (!label) return label;
  const key = PERF_FOOTER_LABEL_KEYS[label];
  return key ? translate(key, undefined, locale) : label;
}

function localizePerfFooterTooltip(
  label: string | undefined,
  tooltip: string | undefined,
  locale: UiLocale | undefined,
): string | undefined {
  if (!label || !tooltip) return tooltip;
  const rule = PERF_FOOTER_TOOLTIP_RULES[label];
  if (!rule) return tooltip;
  const translated = translate(rule.key, undefined, locale);
  if (rule.prefix) {
    return tooltip.startsWith(rule.source) ? translated + tooltip.slice(rule.source.length) : tooltip;
  }
  return tooltip === rule.source ? translated : tooltip;
}

/** perf-metrics 的工具调用次数模板带中文量词「次」；单位不属于 manifest 文案，按语言补上。 */
function localizePerfFooterText(label: string | undefined, text: string, locale: UiLocale | undefined): string {
  if (label !== '工具' || !text.endsWith(' 次')) return text;
  return `${text.slice(0, -2)} ${translate('ws.ext.perf.toolCallsUnit', undefined, locale)}`;
}

function localizePerfRuntimeSummary(
  itemId: string,
  summary: string | undefined,
  locale: UiLocale | undefined,
): string | undefined {
  if (!summary) return summary;
  const rule = PERF_RUNTIME_ITEM_KEYS[itemId];
  if (!rule?.summaryPrefix || !rule.summarySource || !summary.startsWith(rule.summarySource)) return summary;
  return `${translate(rule.summaryPrefix, undefined, locale)} ${summary.slice(rule.summarySource.length)}`;
}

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
  shortLabel?: string;
  icon?: string;
  meta?: string;
  value: string | null;
  unit?: string;
  emptyText: string;
  tone: UiTone;
  summary?: string;
  spanFullOnTwoCol?: boolean;
}

/**
 * Browser-safe per-Bot scope predicate，与 `src/domain/extensions-manifest.ts` 的
 * `isExtensionEnabledForBot` 同一条判定：只看 `enabled` + `scope`（含 `deny`）。
 *
 * 运行时状态（`error` / `tripped` / `crashed`）**不**在这里排除：后端每一处判定（`extension-host.ts` 的
 * commands / ui 规则 / 卡片 / 工具）用的都是同一个 `enabled + scope` 谓词。前端多排除一条的后果是
 * 熔断或报错的扩展从工作台面板、消息底栏、命令菜单里静默消失，而设置页仍然写着「已启用」——
 * 同一个扩展两套说法。要告诉用户它停了，走 {@link isExtensionPaused} + {@link EXTENSION_PAUSED_NOTICE} 显式提示。
 */
export function isExtensionEnabledForBot(
  ext: Pick<ExtensionView, 'enabled' | 'scope'>,
  botId: string | null | undefined,
): boolean {
  if (!ext.enabled) {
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
 * 扩展处于「熔断 / 出错」状态：UI 不应该装作没事，也不该静默不画（那是旧行为）。
 *
 * 与 {@link isExtensionEnabledForBot} 分工：前者回答「该不该画」，这里回答「画了要不要说明它停了」。
 */
export function isExtensionPaused(ext: Pick<ExtensionView, 'status'>): boolean {
  return ext.status === 'error' || ext.status === 'tripped';
}

/** 面板 / 卡片共用的暂停提示文案（两处措辞不许各自漂）。 */
export const EXTENSION_PAUSED_NOTICE = '扩展已暂停（熔断/出错），恢复后自动继续';
export const getExtensionPausedNotice = (): string => translate('ws.ext.paused');

/**
 * Evaluate declarative `ui.messageFooter` badge rules for an assistant entry.
 * Never throws; missing/null/NaN telemetry fields are silently omitted.
 */
export function evaluateMessageFooterBadges(
  extensions: readonly ExtensionView[] | undefined,
  botId: string | null | undefined,
  telemetry: EntryTelemetry | undefined,
  locale?: UiLocale,
): EvaluatedFooterBadge[] {
  if (!extensions || extensions.length === 0 || !telemetry) return [];
  const badges: EvaluatedFooterBadge[] = [];

  for (const ext of extensions) {
    if (!isExtensionEnabledForBot(ext, botId)) continue;
    const footer = ext.ui?.messageFooter;
    if (!footer || !Array.isArray(footer.items) || footer.items.length === 0) continue;
    const isPerfMetrics = ext.id === PERF_METRICS_EXT_ID;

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
      const text = rendered.trim();
      badges.push({
        key: `${ext.id}:${i}`,
        extId: ext.id,
        label: isPerfMetrics ? localizePerfFooterLabel(item.label, locale) : item.label,
        text: isPerfMetrics ? localizePerfFooterText(item.label, text, locale) : text,
        tone: item.tone ?? 'neutral',
        tooltip: isPerfMetrics ? localizePerfFooterTooltip(item.label, tooltip, locale) : tooltip,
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
  locale?: UiLocale,
): { cards: EvaluatedRuntimeMetricCard[]; summaryParts: string[] } {
  if (!extensions || extensions.length === 0) return { cards: [], summaryParts: [] };
  const cards: EvaluatedRuntimeMetricCard[] = [];
  const summaryParts: string[] = [];
  const liveObj: Record<string, unknown> = liveState ? (liveState as unknown as Record<string, unknown>) : {};

  for (const ext of extensions) {
    if (!isExtensionEnabledForBot(ext, botId)) continue;
    const rule = ext.ui?.runtimeMetrics;
    if (!rule || !Array.isArray(rule.items) || rule.items.length === 0) continue;
    const isPerfMetrics = ext.id === PERF_METRICS_EXT_ID;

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
      const localizedSummary = isPerfMetrics ? localizePerfRuntimeSummary(item.id, summary, locale) : summary;
      if (localizedSummary) summaryParts.push(localizedSummary);
      const localizedKeys = isPerfMetrics ? PERF_RUNTIME_ITEM_KEYS[item.id] : undefined;

      cards.push({
        key: `${ext.id}:${item.id}:${i}`,
        extId: ext.id,
        id: item.id,
        label: localizedKeys ? translate(localizedKeys.label, undefined, locale) : item.label,
        shortLabel:
          localizedKeys && item.shortLabel ? translate(localizedKeys.shortLabel, undefined, locale) : item.shortLabel,
        icon: item.icon,
        meta,
        value,
        unit: item.unit,
        emptyText: item.emptyText ?? '—',
        tone,
        summary: localizedSummary,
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
