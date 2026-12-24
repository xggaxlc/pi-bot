/**
 * Shared Feature Extension DTOs, Manifest schema, declarative UiBlock DSL, and EntryTelemetry.
 *
 * Single source of truth imported by both backend (`src/contracts/index.ts`) and frontend (`web/src/types/index.ts`).
 */

export type ExtensionRuntimeMode = 'none' | 'node';

export type ExtensionScopeMode = 'global' | 'selected' | 'off';

export interface ExtensionScope {
  scope: ExtensionScopeMode;
  bots?: string[];
  deny?: string[];
}

export type ExtensionToolRisk = 'read' | 'write';

export interface ExtensionToolManifest {
  /** Tool local name (`^[a-z][a-z0-9_]{0,47}$`, no `__`). Registered as `ext__<extId>__<name>`. */
  name: string;
  description: string;
  /** Defaults to `'write'` (fail-closed) when omitted. */
  risk?: ExtensionToolRisk;
  /** Whether the tool is deferred (`tool_search` on demand). Defaults to `true` when omitted; set `false` for resident tools. */
  deferred?: boolean;
  /** JSON Schema object for tool parameters. */
  parameters: Record<string, unknown>;
}

export type UiTone = 'neutral' | 'info' | 'success' | 'warning' | 'danger';

export interface UiBadgeItem {
  label: string;
  value?: string;
  tone?: UiTone;
  tooltip?: string;
}

export interface UiKvItem {
  key: string;
  value: string;
  copyable?: boolean;
  monospace?: boolean;
}

export interface UiListItem {
  id: string;
  text: string;
  secondary?: string;
  badge?: string;
  actionId?: string;
}

export type UiChecklistStatus = 'pending' | 'in_progress' | 'completed' | 'blocked';

export interface UiChecklistItem {
  id: string;
  text: string;
  status: UiChecklistStatus;
  actionId?: string;
}

export interface UiTableColumn {
  key: string;
  label: string;
}

export interface UiActionItem {
  id: string;
  label: string;
  variant?: 'primary' | 'secondary' | 'danger' | 'ghost';
  disabled?: boolean;
}

export interface UiChoiceOption {
  id: string;
  label: string;
  description?: string;
}

export type UiFormFieldType = 'text' | 'textarea' | 'number' | 'select' | 'toggle' | 'secret';

export interface UiFormField {
  name: string;
  label: string;
  type: UiFormFieldType;
  placeholder?: string;
  description?: string;
  required?: boolean;
  defaultValue?: string | number | boolean;
  options?: Array<{ value: string; label: string }>;
  /** Optional hint for `type: 'secret'` fields (e.g., suggested vault key name). */
  secretKeyHint?: string;
}

/**
 * Declarative UI building blocks rendered natively by React in `ExtCardRow` and `InspectorExtensionsSection`.
 * Strictly data-only (no raw HTML/JS execution) so plugins work safely across light/dark themes and mobile.
 */
export type UiBlock =
  | { type: 'markdown'; content: string }
  | { type: 'badge_row'; items: UiBadgeItem[] }
  | { type: 'kv'; items: UiKvItem[] }
  | { type: 'list'; title?: string; items: UiListItem[] }
  | { type: 'checklist'; title?: string; items: UiChecklistItem[] }
  | { type: 'table'; columns: UiTableColumn[]; rows: Array<Record<string, string | number | boolean>> }
  | { type: 'progress'; label?: string; value: number; max: number; tone?: UiTone; detail?: string }
  | { type: 'callout'; tone?: Exclude<UiTone, 'neutral'>; title?: string; content: string }
  | { type: 'actions'; items: UiActionItem[] }
  | {
      type: 'choice';
      id: string;
      prompt?: string;
      multiSelect?: boolean;
      allowCustom?: boolean;
      customPlaceholder?: string;
      options: UiChoiceOption[];
    }
  | {
      type: 'form';
      id: string;
      submitLabel?: string;
      cancelLabel?: string;
      fields: UiFormField[];
    }
  | {
      type: 'iframe';
      /** Stable widget id used to tag outbound postMessage actions and resize events. */
      id: string;
      /** Optional accessible iframe title. */
      title?: string;
      /** Self-contained HTML document/fragment rendered in `<iframe sandbox="allow-scripts allow-forms" srcdoc>`. */
      html: string;
      /** Initial height in pixels (clamped to 80..640, default 220). */
      height?: number;
      /** Structured state passed into the iframe via `postMessage` (`pi-bot:init` / `pi-bot:update`). */
      data?: Record<string, unknown>;
    };

export interface ExtensionFooterBadgeRule {
  label?: string;
  /** Safe template containing `{{ expr }}` expressions evaluated against `{ telemetry, config }`. */
  template: string;
  tone?: UiTone;
  tooltip?: string;
  /** Optional safe boolean expression; badge is omitted when falsy or when any variable is null/undefined/NaN. */
  when?: string;
}

export interface ExtensionFooterRule {
  /** Optional safe boolean expression guarding the entire footer rule. */
  when?: string;
  items: ExtensionFooterBadgeRule[];
}

export interface ExtensionRuntimeMetricItem {
  /** Stable card id rendered as `data-ui` (e.g. `runtime-cache-hit`). */
  id: string;
  label: string;
  /** Optional compact label used in narrow 3-column mobile containers when full `label` would clip. */
  shortLabel?: string;
  /** Optional semantic icon key (`cache` | `timer` | `flame` | `gauge` | `activity` | `zap`). */
  icon?: string;
  /** Optional safe template for top-right metadata evaluated against `{ live, config }`. */
  metaTemplate?: string;
  /** Safe template for primary metric value evaluated against `{ live, config }`. */
  valueTemplate: string;
  /** Optional muted unit suffix displayed beside a non-empty value (e.g. `tok/s`). */
  unit?: string;
  /** Fallback text rendered when `valueTemplate` evaluates to missing/empty. Defaults to `—`. */
  emptyText?: string;
  /** Static tone for the value text. */
  tone?: UiTone;
  /** Optional safe expression returning a `UiTone` string (`success` | `info` | `warning` | `danger` | `neutral`). */
  toneExpr?: string;
  /** Optional safe template contributed to the collapsed runtime summary when non-empty. */
  summaryTemplate?: string;
  /** Optional safe boolean expression; card is omitted when falsy. */
  when?: string;
  /** When true, spans the full row in 2-column narrow container layout. */
  spanFullOnTwoCol?: boolean;
}

export interface ExtensionRuntimeMetricsRule {
  /** Optional safe boolean expression guarding all runtime metric cards (`{ live, config }`). */
  when?: string;
  items: ExtensionRuntimeMetricItem[];
}

export interface ExtensionInspectorPanelManifest {
  title: string;
  icon?: string;
  /** State key read from `ext_state` (`{ blocks: UiBlock[] }` or `UiBlock[]`). Defaults to `'panel'`. */
  stateKey?: string;
  /** Which state scope to read for the active thread. Defaults to `'conversation'`. */
  scope?: 'global' | 'bot' | 'conversation';
  emptyText?: string;
  /** Optional single-file self-contained `.html` path inside the extension dir for sandboxed `srcdoc` iframe fallback. */
  htmlFile?: string;
  /** Optional initial iframe height in pixels (clamped to 80..640) when `htmlFile` is used. */
  height?: number;
}

export interface ExtensionConfigField {
  key: string;
  label: string;
  type: 'string' | 'number' | 'boolean' | 'select';
  default?: string | number | boolean;
  description?: string;
  options?: Array<{ value: string; label: string }>;
}

export interface ExtensionCommandManifest {
  name: string;
  title: string;
  description?: string;
  promptTemplate?: string;
  actionId?: string;
}

export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  runtime: ExtensionRuntimeMode;
  /** Entry script relative to extension directory (required when `runtime === 'node'`). */
  entry?: string;
  /** Keep subprocess running continuously with backoff instead of on-demand idle reaping. */
  daemon?: boolean;
  /** Opt into the External Channels Host API instead of the ordinary extension Host API. */
  channelAdapter?: boolean;
  tools?: ExtensionToolManifest[];
  ui?: {
    messageFooter?: ExtensionFooterRule;
    runtimeMetrics?: ExtensionRuntimeMetricsRule;
    inspectorPanel?: ExtensionInspectorPanelManifest;
  };
  configSchema?: ExtensionConfigField[];
  commands?: ExtensionCommandManifest[];
}

/**
 * Read-only per-message runtime telemetry projected onto assistant `ThreadEntry` objects.
 * Persisted in `extensions.db` (`entry_telemetry`) so metrics survive restarts and LRU eviction.
 */
export interface EntryTelemetry {
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheHitRatio?: number;
  ttftMs?: number;
  tokensPerSecond?: number;
  model?: string;
  provider?: string;
  durationMs?: number;
  thinkingDurationMs?: number;
  toolCallCount?: number;
}

export type ExtCardStatus = 'active' | 'resolved' | 'closed' | 'expired';

export interface ExtCardView {
  cardId: string;
  extId: string;
  conversationId: string;
  title?: string;
  status: ExtCardStatus;
  blocks: UiBlock[];
  closeOnUserMessage?: boolean;
  closedReason?: string;
  resolvedText?: string;
  updatedAt: number;
}

export type ExtensionStatus = 'idle' | 'starting' | 'running' | 'crashed' | 'tripped' | 'disabled' | 'error';

export interface ExtensionToolView {
  name: string;
  fullName: string;
  description: string;
  risk: ExtensionToolRisk;
  deferred?: boolean;
}

export interface ExtensionSourceInfo {
  kind: 'local' | 'draft' | 'zip' | 'git';
  ref?: string;
}

export interface ExtensionView {
  id: string;
  name: string;
  version: string;
  description: string;
  runtime: ExtensionRuntimeMode;
  daemon?: boolean;
  /** True when loaded from the repository-shipped built-in `extensions/` directory. */
  builtin?: boolean;
  enabled: boolean;
  scope: ExtensionScope;
  config: Record<string, unknown>;
  status: ExtensionStatus;
  error?: string;
  tools: ExtensionToolView[];
  ui?: ExtensionManifest['ui'];
  configSchema?: ExtensionConfigField[];
  commands?: ExtensionCommandManifest[];
  installedAt: number;
  updatedAt: number;
}

export interface ExtensionActionPayload {
  actionId: string;
  values?: Record<string, unknown>;
  selectedIds?: string[];
  customText?: string;
}

export interface ExtensionCardActionResult {
  ok: boolean;
  card?: ExtCardView;
  error?: string;
}

export interface ExtensionStateEventPayload {
  extId: string;
  scopeType: 'global' | 'bot' | 'conversation';
  scopeId: string;
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface ExtensionCardEventPayload {
  card: ExtCardView;
}
