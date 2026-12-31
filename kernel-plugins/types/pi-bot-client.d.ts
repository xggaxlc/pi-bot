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
  export type ExtensionScopeMode = 'global' | 'selected' | 'off';

  export interface ExtensionScope {
    scope: ExtensionScopeMode;
    bots?: string[];
    deny?: string[];
  }

  export type BotShape = 'squircle' | 'hexagon' | 'circle' | 'cloud' | 'triangle' | 'star';
  export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';

  export interface BotAvatar {
    shape?: BotShape;
    icon?: string;
    color: string;
  }

  export interface ModelRef {
    provider: string;
    modelId: string;
  }

  export interface PluginOverride {
    add?: string[];
    remove?: string[];
    config?: Record<string, Record<string, unknown>>;
  }

  /** 与 `src/contracts/acp-model-identity.ts` 的 `AcpModelPin` 一致：选中 ACP 模型时的显示名 + id 绑定。 */
  export interface AcpModelPin {
    agentId: string;
    id: string;
    name: string;
  }

  export type SecurityPreset = 'strict' | 'standard' | 'open';
  export type Decision = 'allow' | 'ask' | 'deny';
  export type Capability =
    | 'fs.read.inside'
    | 'fs.read.outside'
    | 'fs.write.inside'
    | 'fs.write.outside'
    | 'shell'
    | 'shell.dangerous'
    | 'network'
    | 'bot.message'
    | 'memory.write.user'
    | 'platform.write'
    | 'acp.delegate'
    | 'skill.promote'
    | 'extension.manage'
    | 'extension.tool.read'
    | 'extension.tool.write';

  /** 与 `src/contracts/settings.ts` 的 `SecurityOverride` 一致：Bot 自己覆写 preset / 能力策略。 */
  export interface SecurityOverride {
    preset?: SecurityPreset;
    rules?: Partial<Record<Capability, Decision>>;
  }

  export interface BotConfig {
    id: string;
    name: string;
    title: string;
    avatar: BotAvatar;
    model?: ModelRef;
    fallbackModel?: string;
    thinkingLevel?: ThinkingLevel;
    acpAgentId?: string;
    acpModel?: string;
    acpModelPin?: AcpModelPin;
    acpThinkingLevel?: string;
    group?: string | null;
    plugins?: PluginOverride;
    security?: SecurityOverride;
    overrides?: Record<string, unknown>;
    defaultEnv?: string;
    maxDepth?: number;
    pinned?: boolean;
    locked?: boolean;
    sortOrder?: number;
    pinnedOrder?: number;
    createdAt: number;
    updatedAt: number;
    hidden?: boolean;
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
    partial: string;
    partialThinking?: string;
    statusHint?: string;
    failure?: string;
    tools: {
      callId: string;
      name: string;
      status: string;
      output?: string;
      args?: Record<string, unknown>;
      argsTruncated?: boolean;
      argsChars?: number;
      entryId?: string;
    }[];
    turns?: number;
    maxTurns?: number;
    contextTokens?: number;
    contextWindow?: number;
    cacheReadTokens?: number;
    cacheHitRatio?: number;
    ttftMs?: number;
    tokensPerSecond?: number;
    model?: ModelRef;
    thinkingLevel?: ThinkingLevel;
    nestedTools?: unknown[];
    queue?: unknown[];
    pendingQueueEdit?: unknown;
    compactions?: unknown[];
    compactionFailure?: unknown | null;
    todos?: unknown[];
    followUps?: unknown[];
    backgroundJobs?: unknown[];
  }

  export interface ThreadEntry {
    reply?: unknown;
    replyable?: true;
    id: string;
    conversationId: string;
    kind: string;
    role:
      | 'user'
      | 'assistant'
      | 'tool'
      | 'note'
      | 'system'
      | 'bot-message'
      | 'task-card'
      | 'scheduled-report'
      | 'divider'
      | 'bot-file'
      | 'work-progress'
      | 'secret-request'
      | 'workspace-card'
      | 'swarm-card'
      | 'swarm-wake'
      | 'process-summary';
    text: string;
    slashCommand?: unknown;
    toolName?: string;
    toolArgs?: Record<string, unknown>;
    toolArgsChars?: number;
    toolArgsTruncated?: boolean;
    toolArgsPreview?: Record<string, unknown>;
    isDispatch?: boolean;
    ts: number;
    seq: number;
    taskId?: string;
    failed?: boolean;
    title?: string;
    nestedCalls?: unknown[];
    durationMs?: number;
    startedAt?: number;
    anchorSeq?: number;
    from?: string;
    to?: string;
    direction?: 'request' | 'reply';
    handoff?: boolean;
    notice?: 'worker-round' | 'subagent-done' | 'work-batch';
    roundStatus?: 'done' | 'unanswered' | 'cancelled';
    status?: string;
    cardDirection?: 'inbound' | 'outbound';
    phase?: string;
    summary?: string;
    scheduleId?: string;
    runId?: string;
    scheduleSummary?: string;
    trigger?: 'scheduled' | 'manual';
    workerConversationId?: string;
    runAt?: number;
    error?: string;
    attachments?: ThreadAttachment[];
    truncated?: boolean;
    allowCustom?: boolean;
    multiSelect?: boolean;
    pluginData?: Record<string, unknown>;
    standalone?: true;
    telemetry?: EntryTelemetry;
    thinking?: string;
    thinkingChars?: number;
    textChars?: number;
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

  export interface EntryRendererSlotProps {
    entry: ThreadEntry;
    activeBot: BotConfig | null;
    allBots: BotConfig[];
    displayTs: number;
    onOpenLightbox?: (options: { entryId?: string; images?: ThreadAttachment[]; index: number }) => void;
  }

  export interface InspectorSectionSlotProps {
    activeBot: BotConfig | null;
    conversationId?: string | null;
  }

  export interface SidebarSectionSlotProps {
    activeBot: BotConfig | null;
    bots: BotConfig[];
  }

  export interface ChatOverlaySlotProps {
    activeBot: BotConfig | null;
    conversationId?: string | null;
  }

  export type PluginTabLabel = string | ((locale: UiLocale) => string);

  export interface BotSettingsTabMeta {
    id: string;
    label: PluginTabLabel;
    shortLabel?: PluginTabLabel;
    icon?: React.ComponentType<{ className?: string }>;
  }

  export interface BotSettingsTabSlotProps {
    bot: BotConfig | null;
    active: boolean;
    modalOpen: boolean;
  }

  export interface AppSettingsTabMeta {
    id: string;
    label: PluginTabLabel;
    group?: 'appearance' | 'extensions';
    icon?: React.ComponentType<{ className?: string }>;
    hostedSections?: readonly string[];
  }

  export interface AppSettingsTabSlotProps {
    activeBot: BotConfig | null;
    bots: BotConfig[];
  }

  export interface RuntimeMetricsSlotProps {
    liveState: LiveStateView | null;
    botId: string | null;
    isAcpBot: boolean;
  }

  export interface RuntimeMetricsSlotMeta {
    summarize?: (liveState: LiveStateView | null, locale: UiLocale) => string[];
    hasContent?: (liveState: LiveStateView | null) => boolean;
  }

  export interface MessageFooterSlotPluginProps {
    entry: ThreadEntry;
    botId: string | null;
    telemetry?: EntryTelemetry;
  }

  export interface MessageFooterSlotMeta {
    hasContent?: (telemetry: EntryTelemetry | undefined, entry: ThreadEntry) => boolean;
  }

  export interface CoreSlotSchemaMap {
    'entry.renderer': {
      shape: 'keyed';
      props: EntryRendererSlotProps;
      meta: Record<string, unknown>;
    };
    'inspector.section': {
      shape: 'list';
      props: InspectorSectionSlotProps;
      meta: Record<string, unknown>;
    };
    'sidebar.section': {
      shape: 'list';
      props: SidebarSectionSlotProps;
      meta: Record<string, unknown>;
    };
    'chat.overlay': {
      shape: 'list';
      props: ChatOverlaySlotProps;
      meta: Record<string, unknown>;
    };
    'bot.settings.tab': {
      shape: 'keyed';
      props: BotSettingsTabSlotProps;
      meta: BotSettingsTabMeta;
    };
    'app.settings.tab': {
      shape: 'keyed';
      props: AppSettingsTabSlotProps;
      meta: AppSettingsTabMeta;
    };
    'runtime.metrics': {
      shape: 'list';
      props: RuntimeMetricsSlotProps;
      meta: RuntimeMetricsSlotMeta;
    };
    'message.footer': {
      shape: 'list';
      props: MessageFooterSlotPluginProps;
      meta: MessageFooterSlotMeta;
    };
  }

  export type CoreSlotName = keyof CoreSlotSchemaMap;

  export type ChainSlotProps<P> = P & {
    next: () => React.ReactNode;
  };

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
      component: React.ComponentType<ChainSlotProps<P>>,
      options?: SlotHelperOptions<M>,
    ): () => void;
    getSingle<K extends CoreSlotName>(
      slot: K,
    ): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
    getSingle<P = any, M = Record<string, unknown>>(slot: string): SlotEntry<P, M> | undefined;
    getList<K extends CoreSlotName>(
      slot: K,
    ): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
    getList<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
    getKeyed<K extends CoreSlotName>(
      slot: K,
      key: string,
    ): SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']> | undefined;
    getKeyed<P = any, M = Record<string, unknown>>(slot: string, key: string): SlotEntry<P, M> | undefined;
    getKeyedEntries<K extends CoreSlotName>(
      slot: K,
    ): readonly SlotEntry<CoreSlotSchemaMap[K]['props'], CoreSlotSchemaMap[K]['meta']>[];
    getKeyedEntries<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<P, M>[];
    getChain<P = any, M = Record<string, unknown>>(slot: string): readonly SlotEntry<ChainSlotProps<P>, M>[];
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

  export type ClassValue =
    | ClassValue[]
    | Record<string, unknown>
    | string
    | number
    | bigint
    | null
    | boolean
    | undefined;

  export function cn(...inputs: ClassValue[]): string;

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

  export type SelectSize = 'md' | 'sm' | 'xs';

  export interface SelectProps extends Omit<React.SelectHTMLAttributes<HTMLSelectElement>, 'size'> {
    size?: SelectSize;
    className?: string;
    wrapperClassName?: string;
  }

  export const Select: React.ForwardRefExoticComponent<
    SelectProps & React.RefAttributes<HTMLSelectElement>
  >;

  export interface ErrorBoundaryProps {
    children?: React.ReactNode;
    fallback?: React.ReactNode | ((error: Error, reset: () => void) => React.ReactNode);
    onReset?: () => void;
    title?: string;
    className?: string;
  }

  export interface ErrorBoundaryState {
    hasError: boolean;
    error: Error | null;
    showDetails: boolean;
  }

  export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
    state: ErrorBoundaryState;
    reset: () => void;
  }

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

  export type ThemeMode = 'auto' | 'light' | 'dark';
  export type ThemePresetId = string;
  export type ThemeBotIconSurface =
    | 'frameless'
    | 'solid'
    | 'tinted-duotone'
    | 'mono-hairline'
    | 'soft-card'
    | 'circle';
  export type ThemeAvatarShape = 'squircle' | 'rounded' | 'circle';

  export interface ThemeIconPackConfig {
    surface: ThemeBotIconSurface;
    shape?: ThemeAvatarShape;
    solidFg?: string;
    strokeScale?: number;
    duotoneFillOpacity?: number;
  }

  export interface ThemeChromeConfig {
    cardTopAccent?: boolean;
  }

  export interface ThemeRadiiConfig {
    xs?: string;
    sm?: string;
    md?: string;
    lg?: string;
    xl?: string;
    '2xl'?: string;
  }

  export interface ThemePackSwatch {
    light: string;
    dark: string;
    accent: string;
  }

  export interface ThemePack {
    id: string;
    label: string;
    description: string;
    swatch?: ThemePackSwatch;
    light: Record<string, string>;
    dark: Record<string, string>;
    radii?: ThemeRadiiConfig;
    iconPack?: ThemeIconPackConfig;
    chrome?: ThemeChromeConfig;
    css?: string;
  }

  export interface UseThemeModeResult {
    mode: ThemeMode;
    isDark: boolean;
    setMode: (next: ThemeMode) => void;
    cycleMode: () => void;
  }

  export interface ThemeApi {
    registerThemePack(pack: ThemePack): () => void;
    getRegisteredThemePacks(): readonly ThemePack[];
    getThemePack(id?: string): ThemePack | undefined;
    subscribeThemePacks(listener: () => void): () => void;
    useThemePacks(): readonly ThemePack[];
    useActiveThemePack(): ThemePack | undefined;
    useThemePack(): ThemePack;
    getStoredThemePreset(): string;
    setStoredThemePreset(id: ThemePresetId): void;
    useThemePreset(): { preset: string; setPreset: (next: string) => void };
    applyThemeToDocument(
      mode: ThemeMode,
      systemDark?: boolean,
      options?: { unregisteredGraceMs?: number; persistSnapshot?: boolean },
    ): boolean;
    applyThemePresetToDocument(preset: ThemePresetId, mode?: ThemeMode): void;
    persistThemeBootSnapshot(extraAttrs?: Record<string, string>, extraCss?: string): void;
    getStoredTheme(): ThemeMode;
    setStoredTheme(mode: ThemeMode): boolean;
    useThemeMode(): UseThemeModeResult;
    resolveIsDark(mode: ThemeMode, systemDark?: boolean): boolean;
    DEFAULT_THEME_PRESET: string;
    THEME_STORAGE_KEY: string;
    THEME_PRESET_STORAGE_KEY: string;
    SKIN_BOOT_STORAGE_KEY: string;
  }

  export interface ExternalMcpSectionProps {
    collapsibleExamples?: boolean;
  }

  export const ExternalMcpSection: React.ComponentType<ExternalMcpSectionProps>;

  export const theme: ThemeApi;

  // ---- motion/re-exports ----

  export const motion: (typeof import('motion/react'))['motion'];
  export const AnimatePresence: (typeof import('motion/react'))['AnimatePresence'];
  export const useReducedMotion: (typeof import('motion/react'))['useReducedMotion'];
  export const LayoutGroup: (typeof import('motion/react'))['LayoutGroup'];

  // ---- default export ----

  /**
   * 命名空间对象（包含全部具名导出）。`client-bundler` 生成的 shim 是
   * `export default __mod.default ?? __mod`；运行时 `createPlatformModules()['pi-bot/client'].default`
   * 就是包含所有具名导出的 SDK 对象（同 `web/src/plugins/platformModules.ts` 的 `PiBotClientSdk`）。
   */
  export interface PiBotClientSdk {
    slots: typeof slots;
    panels: typeof panels;
    commands: typeof commands;
    api: typeof api;
    useSlice: typeof useSlice;
    useI18n: typeof useI18n;
    Button: typeof Button;
    Switch: typeof Switch;
    Select: typeof Select;
    ErrorBoundary: typeof ErrorBoundary;
    Hint: typeof Hint;
    SegmentedControl: typeof SegmentedControl;
    cn: typeof cn;
    copyText: typeof copyText;
    usePresence: typeof usePresence;
    defineClientPlugin: typeof defineClientPlugin;
    Surface: typeof Surface;
    ConfirmDialog: typeof ConfirmDialog;
    AttachmentList: typeof AttachmentList;
    CollapsibleTextBubble: typeof CollapsibleTextBubble;
    EntryTimestamp: typeof EntryTimestamp;
    resolveSafeHttpUrl: typeof resolveSafeHttpUrl;
    QrCode: typeof QrCode;
    ExternalMcpSection: typeof ExternalMcpSection;
    toolLabels: typeof toolLabels;
    theme: typeof theme;
    motion: typeof motion;
    AnimatePresence: typeof AnimatePresence;
    useReducedMotion: typeof useReducedMotion;
    LayoutGroup: typeof LayoutGroup;
  }

  const client: PiBotClientSdk;
  export default client;
}
