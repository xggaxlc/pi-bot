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

export interface ExtensionInspectorPanelManifest {
  title: string;
  icon?: string;
  /** State key read from `ext_state` (`{ blocks: UiBlock[] }` or `UiBlock[]`). Defaults to `'panel'`. */
  stateKey?: string;
  /** Which state scope to read for the active thread. Defaults to `'conversation'`. */
  scope?: 'global' | 'bot' | 'conversation';
  emptyText?: string;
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
  tools?: ExtensionToolManifest[];
  ui?: {
    messageFooter?: ExtensionFooterRule;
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
