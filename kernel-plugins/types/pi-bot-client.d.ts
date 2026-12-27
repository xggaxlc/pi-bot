/**
 * Ambient type bridge for the host `'pi-bot/client'` shared module.
 *
 * Runtime resolution goes through `web/src/plugins/platformModules.ts` (injected by the
 * host client bundler). The host web app is intentionally NOT pulled into the
 * `kernel-plugins` TypeScript program; this file is the standalone declaration surface.
 *
 * The export list below must stay in sync with `src/contracts/kernel-client.ts`
 * (`PI_BOT_CLIENT_EXPORTS`), enforced by `test/web-plugin-primitives.test.ts`.
 */
declare module 'pi-bot/client' {
  import type * as React from 'react';

  // ---- shared domain types (structural minimum used by kernel plugin clients) ----

  export type UiLocale = 'zh-Hans' | 'zh-Hant' | 'en';
  export type TranslationParams = Record<string, string | number>;
  export type ExtensionScopeMode = 'global' | 'bots' | 'deny';

  export interface ExtensionScope {
    scope: ExtensionScopeMode;
    bots?: string[];
    deny?: string[];
  }

  export interface BotConfig {
    id: string;
    name: string;
    title?: string;
    [key: string]: unknown;
  }

  export interface ThreadAttachment {
    name: string;
    kind: 'image' | 'video' | 'text' | 'file';
    url: string;
    bytes?: number;
  }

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

  export interface LiveStateView {
    conversationId: string;
    running: boolean;
    waitingForUser?: boolean;
    partial?: string;
    partialThinking?: string;
    statusHint?: string;
    failure?: string;
    cacheReadTokens?: number;
    cacheHitRatio?: number | null;
    ttftMs?: number;
    tokensPerSecond?: number;
    toolCallCount?: number;
    [key: string]: unknown;
  }

  export interface ThreadEntry {
    id: string;
    conversationId?: string;
    kind?: string;
    role?: string;
    ts?: number;
    displayTs?: number;
    text?: string;
    attachments?: ThreadAttachment[];
    telemetry?: EntryTelemetry;
    [key: string]: unknown;
  }

  // ---- registries ----

  export type SlotShape = 'single' | 'list' | 'keyed' | 'chain';

  export interface SlotEntry<P = any, M = Record<string, unknown>> {
    id: string;
    slot: string;
    shape: SlotShape;
    pluginId: string;
    scope?: ExtensionScope;
    priority: number;
    order: number;
    seq: number;
    key?: string;
    meta?: M;
    component: React.ComponentType<P>;
  }

  export interface SlotRegistrationOptions<P = any, M = Record<string, unknown>> {
    slot: string;
    shape?: SlotShape;
    key?: string;
    pluginId?: string;
    scope?: ExtensionScope;
    priority?: number;
    order?: number;
    meta?: M;
    component: React.ComponentType<P>;
  }

  export interface SlotHelperOptions<M = Record<string, unknown>> {
    pluginId?: string;
    scope?: ExtensionScope;
    priority?: number;
    order?: number;
    meta?: M;
  }

  export interface ScopedSlotRegistry {
    register<P = any, M = Record<string, unknown>>(options: SlotRegistrationOptions<P, M>): () => void;
    registerSingle<P = any, M = Record<string, unknown>>(
      slot: string,
      component: React.ComponentType<P>,
      options?: SlotHelperOptions<M>,
    ): () => void;
    registerList<P = any, M = Record<string, unknown>>(
      slot: string,
      component: React.ComponentType<P>,
      options?: SlotHelperOptions<M>,
    ): () => void;
    registerKeyed<P = any, M = Record<string, unknown>>(
      slot: string,
      key: string,
      component: React.ComponentType<P>,
      options?: SlotHelperOptions<M>,
    ): () => void;
    registerChain<P = any, M = Record<string, unknown>>(
      slot: string,
      component: React.ComponentType<P & { next: () => React.ReactNode }>,
      options?: SlotHelperOptions<M>,
    ): () => void;
    getSingle<P = any, M = Record<string, unknown>>(slot: string): SlotEntry<P, M> | undefined;
    getList<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
    getKeyed<P = any, M = Record<string, unknown>>(slot: string, key: string): SlotEntry<P, M> | undefined;
    getKeyedEntries<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
    getChain<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P & { next: () => React.ReactNode }, M>[];
    subscribe(listener: () => void): () => void;
    getVersion(): number;
  }

  export type PluginText = string | (() => string);

  export interface PluginCommandRegistration {
    id: string;
    label: PluginText;
    description?: PluginText;
    keywords?: string;
    section?: 'actions' | 'navigation';
    icon?: React.ComponentType<{ className?: string }>;
    order?: number;
    when?: (ctx: { activeBot: BotConfig | null }) => boolean;
    run: () => void;
  }

  export interface RegisteredPluginCommand extends PluginCommandRegistration {
    key: string;
    pluginId: string;
    scope?: ExtensionScope;
    order: number;
    seq: number;
  }

  export interface ScopedCommandRegistry {
    register(command: PluginCommandRegistration): () => void;
    list(): readonly RegisteredPluginCommand[];
    subscribe(listener: () => void): () => void;
    getVersion(): number;
  }

  export interface WorkspacePanelComponentProps {
    open: boolean;
    visible: boolean;
    fullscreen: boolean;
    onClose: () => void;
    onToggleFullscreen: () => void;
    activeBot: BotConfig | null;
    conversationId: string | null;
  }

  export interface WorkspacePanelRegistration {
    id: string;
    title: PluginText;
    openLabel?: PluginText;
    closeLabel?: PluginText;
    description?: PluginText;
    keywords?: string;
    icon: React.ComponentType<{ className?: string }>;
    component: React.ComponentType<WorkspacePanelComponentProps>;
    defaultWidth?: number;
    minWidth?: number;
    maxWidthRatio?: number;
    showInHeader?: boolean;
    showInCommandPalette?: boolean;
    order?: number;
    errorTitle?: string;
  }

  export interface RegisteredWorkspacePanel extends WorkspacePanelRegistration {
    key: string;
    pluginId: string;
    scope?: ExtensionScope;
    defaultWidth: number;
    minWidth: number;
    maxWidthRatio: number;
    showInHeader: boolean;
    showInCommandPalette: boolean;
    order: number;
    seq: number;
  }

  export interface ScopedPanelRegistry {
    register(panel: WorkspacePanelRegistration): () => void;
    list(): readonly RegisteredWorkspacePanel[];
    open(id: string): void;
    close(id: string): void;
    toggle(id: string): void;
    isOpen(id: string): boolean;
    getOpenIds(): readonly string[];
    subscribe(listener: () => void): () => void;
    getVersion(): number;
  }

  export type ToolLabelLocale = UiLocale;
  export type ToolLabelMap = Partial<Record<ToolLabelLocale, string>>;

  export interface ScopedToolLabelsRegistry {
    register(toolName: string, labels: ToolLabelMap): () => void;
    get(toolName: string, locale?: ToolLabelLocale): string | undefined;
    subscribe(listener: () => void): () => void;
    getVersion(): number;
  }

  export const slots: ScopedSlotRegistry;
  export const panels: ScopedPanelRegistry;
  export const commands: ScopedCommandRegistry;

  // ---- api ----

  export interface ApiOptions extends Omit<RequestInit, 'body'> {
    body?: any;
  }

  export function api<T = unknown>(endpoint: string, options?: ApiOptions): Promise<T>;

  // ---- hooks & helpers ----

  export function useSlice<T>(select: (state: any) => T, eq?: (a: T, b: T) => boolean): T;

  export function useI18n(): {
    locale: UiLocale;
    t: (key: string, params?: TranslationParams) => string;
    tDynamic: (key: string, fallback: string, params?: TranslationParams) => string;
  };

  export function cn(...inputs: Array<string | false | null | undefined>): string;

  export function copyText(text: string): Promise<boolean>;

  export function usePresence(open: boolean, exitMs?: number): { present: boolean; visible: boolean };

  export function resolveSafeHttpUrl(
    raw: unknown,
    options?: { allowCredentials?: boolean },
  ): string | undefined;

  // ---- client plugin definition ----

  export interface ClientPluginContext {
    pluginId: string;
    slots: ScopedSlotRegistry;
    panels: ScopedPanelRegistry;
    commands: ScopedCommandRegistry;
    toolLabels: ScopedToolLabelsRegistry;
    scope?: ExtensionScope;
    config: Record<string, unknown>;
    botConfigs: Record<string, Record<string, unknown>>;
    api: typeof api;
    effect: (fn: () => void | (() => void)) => void;
  }

  export type ClientPluginApply = (
    ctx: ClientPluginContext,
  ) => void | (() => void) | Promise<void | (() => void)>;

  export interface ClientPluginDefinition {
    apply: ClientPluginApply;
  }

  export function defineClientPlugin<T extends ClientPluginDefinition>(definition: T): T;

  // ---- UI primitives ----

  export type ButtonVariant = 'primary' | 'secondary' | 'outline' | 'ghost' | 'danger';
  export type ButtonSize = 'xs' | 'sm' | 'md' | 'icon';

  export interface ButtonProps extends React.ButtonHTMLAttributes<HTMLButtonElement> {
    variant?: ButtonVariant;
    size?: ButtonSize;
    loading?: boolean;
    wrap?: boolean;
  }

  export const Button: React.ForwardRefExoticComponent<
    ButtonProps & React.RefAttributes<HTMLButtonElement>
  >;

  export interface SwitchProps {
    id?: string;
    checked: boolean;
    onCheckedChange?: (checked: boolean) => void;
    onClick?: React.MouseEventHandler<HTMLButtonElement>;
    disabled?: boolean;
    pending?: boolean;
    title?: string;
    className?: string;
    'aria-label'?: string;
    'aria-labelledby'?: string;
  }

  export const Switch: React.FC<SwitchProps>;

  export interface ErrorBoundaryProps {
    children?: React.ReactNode;
    fallback?: React.ReactNode | ((error: Error, reset: () => void) => React.ReactNode);
    onReset?: () => void;
    title?: string;
    className?: string;
  }

  export class ErrorBoundary extends React.Component<ErrorBoundaryProps> {}

  export interface HintProps {
    label: React.ReactNode;
    side?: 'top' | 'right' | 'bottom' | 'left';
    children: React.ReactNode;
  }

  export const Hint: React.FC<HintProps>;

  export interface SegmentedOption<T extends string> {
    value: T;
    label: React.ReactNode;
    icon?: React.ReactNode;
    title?: string;
    disabled?: boolean;
  }

  export interface SegmentedControlProps<T extends string> {
    value: T;
    onChange: (value: T) => void;
    options: readonly SegmentedOption<T>[];
    size?: 'xs' | 'sm' | 'md';
    fullWidth?: boolean;
    className?: string;
    'aria-label'?: string;
  }

  export function SegmentedControl<T extends string>(
    props: SegmentedControlProps<T>,
  ): React.ReactElement;

  export type SurfaceVariant = 'canvas' | 'sidebar' | 'surface' | 'sunken' | 'elevated' | 'inset';

  export interface SurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
    variant?: SurfaceVariant;
    interactive?: boolean;
  }

  export const Surface: React.ForwardRefExoticComponent<
    SurfaceProps & React.RefAttributes<HTMLDivElement>
  >;

  export interface ConfirmDialogProps {
    open: boolean;
    onOpenChange: (open: boolean) => void;
    title: string;
    description: string | React.ReactNode;
    confirmText?: string;
    cancelText?: string;
    variant?: 'danger' | 'warning' | 'default';
    loading?: boolean;
    onConfirm: () => void | Promise<void>;
  }

  export const ConfirmDialog: React.FC<ConfirmDialogProps>;

  export interface AttachmentListProps {
    attachments: ThreadAttachment[];
    align?: 'start' | 'end';
    variant?: 'default' | 'bot';
    entryId?: string;
    onOpenLightbox?: (options: {
      entryId?: string;
      images?: ThreadAttachment[];
      index: number;
    }) => void;
    className?: string;
    conversationId?: string | null;
    deletable?: boolean;
    onDeleted?: (entryId: string, index: number) => void;
  }

  export const AttachmentList: React.FC<AttachmentListProps>;

  export interface CollapsibleTextBubbleProps {
    animateEnter?: boolean;
    text: string;
    copyText: string;
    leading?: React.ReactNode;
  }

  export const CollapsibleTextBubble: React.FC<CollapsibleTextBubbleProps>;

  export interface EntryTimestampProps {
    ts: number;
    fallback?: string;
  }

  export const EntryTimestamp: React.FC<EntryTimestampProps>;

  export interface QrCodeProps {
    value: string;
    ariaLabel: string;
    loadingText: string;
    errorText: string;
    className?: string;
  }

  export const QrCode: React.FC<QrCodeProps>;

  export const toolLabels: ScopedToolLabelsRegistry;

  // ---- theme bridge ----

  export interface ThemePackLike {
    id: string;
    [key: string]: unknown;
  }

  export interface ThemeApi {
    registerThemePack(pack: ThemePackLike): () => void;
    getRegisteredThemePacks(): readonly ThemePackLike[];
    getThemePack(id?: string): ThemePackLike | undefined;
    subscribeThemePacks(listener: () => void): () => void;
    useThemePacks(): readonly ThemePackLike[];
    useActiveThemePack(): ThemePackLike | undefined;
    useThemePack(): ThemePackLike;
    getStoredThemePreset(): string;
    setStoredThemePreset(id: string): void;
    useThemePreset(): { preset: string; setPreset: (next: string) => void };
    applyThemeToDocument(mode: 'light' | 'dark' | 'system', systemDark?: boolean, options?: unknown): boolean;
    applyThemePresetToDocument(preset: string, mode?: 'light' | 'dark' | 'system'): void;
    persistThemeBootSnapshot(extraAttrs?: Record<string, string>, extraCss?: string): void;
    getStoredTheme(): 'light' | 'dark' | 'system';
    setStoredTheme(mode: 'light' | 'dark' | 'system'): boolean;
    useThemeMode(): { mode: 'light' | 'dark' | 'system'; isDark: boolean; setMode: (mode: 'light' | 'dark' | 'system') => void };
    resolveIsDark(mode: 'light' | 'dark' | 'system', systemDark?: boolean): boolean;
    DEFAULT_THEME_PRESET: string;
    THEME_STORAGE_KEY: string;
    THEME_PRESET_STORAGE_KEY: string;
    SKIN_BOOT_STORAGE_KEY: string;
  }

  export const theme: ThemeApi;

  // ---- motion/re-exports ----

  export const motion: (typeof import('motion/react'))['motion'];
  export const AnimatePresence: (typeof import('motion/react'))['AnimatePresence'];
  export const useReducedMotion: (typeof import('motion/react'))['useReducedMotion'];
  export const LayoutGroup: (typeof import('motion/react'))['LayoutGroup'];
}
