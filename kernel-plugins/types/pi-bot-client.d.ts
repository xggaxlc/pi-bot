/**
 * Ambient type bridge for the host `'pi-bot/client'` shared module.
 *
 * Runtime resolution goes through `web/src/plugins/platformModules.ts` (injected by the
 * host client bundler). The host web app is intentionally NOT pulled into the
 * `kernel-plugins` TypeScript program; shared domain types are single-sourced from
 * `src/contracts/index.ts`, while registry, UI primitive, and theme bridge declarations
 * live in sibling `.d.ts` files (`./pi-bot-client-registries.d.ts`,
 * `./pi-bot-client-ui.d.ts`, `./pi-bot-client-theme.d.ts`).
 *
 * NOTE: Inside an ambient `declare module 'pi-bot/client'` block, TypeScript forbids
 * relative `import` declarations (TS2439), so we reference sibling modules and
 * `src/contracts/index.ts` via `import(...)` type queries (`TSTypeAliasDeclaration`).
 *
 * The export list below must stay in sync with `src/contracts/kernel-client.ts`
 * (`PI_BOT_CLIENT_EXPORTS`), enforced by `test/web-plugin-primitives.test.ts`.
 */
declare module 'pi-bot/client' {
  import type * as React from 'react';

  // ---- shared domain types (single-sourced from src/contracts/index.ts) ----

  export type UiLocale = import('./pi-bot-client-registries.js').UiLocale;
  export type TranslationParams = import('./pi-bot-client-registries.js').TranslationParams;

  export type AcpModelPin = import('../../src/contracts/index.js').AcpModelPin;
  export type BotAvatar = import('../../src/contracts/index.js').BotAvatar;
  export type BotConfig = import('../../src/contracts/index.js').BotConfig;
  export type BotShape = import('../../src/contracts/index.js').BotShape;
  export type Capability = import('../../src/contracts/index.js').Capability;
  export type Decision = import('../../src/contracts/index.js').Decision;
  export type EntryTelemetry = import('../../src/contracts/index.js').EntryTelemetry;
  export type ExtensionScope = import('../../src/contracts/index.js').ExtensionScope;
  export type ExtensionScopeMode = import('../../src/contracts/index.js').ExtensionScopeMode;
  export type LiveStateView = import('../../src/contracts/index.js').LiveStateView;
  export type ModelRef = import('../../src/contracts/index.js').ModelRef;
  export type PluginOverride = import('../../src/contracts/index.js').PluginOverride;
  export type SecurityOverride = import('../../src/contracts/index.js').SecurityOverride;
  export type SecurityPreset = import('../../src/contracts/index.js').SecurityPreset;
  export type ThinkingLevel = import('../../src/contracts/index.js').ThinkingLevel;
  export type ThreadAttachment = import('../../src/contracts/index.js').ThreadAttachment;
  export type ThreadEntry = import('../../src/contracts/index.js').ThreadEntry;

  // ---- registries ----

  export type SlotShape = import('./pi-bot-client-registries.js').SlotShape;
  export type SlotEntry<P = any, M = Record<string, unknown>> =
    import('./pi-bot-client-registries.js').SlotEntry<P, M>;
  export type SlotRegistrationOptions<P = any, M = Record<string, unknown>> =
    import('./pi-bot-client-registries.js').SlotRegistrationOptions<P, M>;
  export type SlotHelperOptions<M = Record<string, unknown>> =
    import('./pi-bot-client-registries.js').SlotHelperOptions<M>;
  export type EntryRendererSlotProps = import('./pi-bot-client-registries.js').EntryRendererSlotProps;
  export type InspectorSectionSlotProps = import('./pi-bot-client-registries.js').InspectorSectionSlotProps;
  export type SidebarSectionSlotProps = import('./pi-bot-client-registries.js').SidebarSectionSlotProps;
  export type ChatOverlaySlotProps = import('./pi-bot-client-registries.js').ChatOverlaySlotProps;
  export type PluginTabLabel = import('./pi-bot-client-registries.js').PluginTabLabel;
  export type BotSettingsTabMeta = import('./pi-bot-client-registries.js').BotSettingsTabMeta;
  export type BotSettingsTabSlotProps = import('./pi-bot-client-registries.js').BotSettingsTabSlotProps;
  export type AppSettingsTabMeta = import('./pi-bot-client-registries.js').AppSettingsTabMeta;
  export type AppSettingsTabSlotProps = import('./pi-bot-client-registries.js').AppSettingsTabSlotProps;
  export type RuntimeMetricsSlotProps = import('./pi-bot-client-registries.js').RuntimeMetricsSlotProps;
  export type RuntimeMetricsSlotMeta = import('./pi-bot-client-registries.js').RuntimeMetricsSlotMeta;
  export type MessageFooterSlotPluginProps =
    import('./pi-bot-client-registries.js').MessageFooterSlotPluginProps;
  export type MessageFooterSlotMeta = import('./pi-bot-client-registries.js').MessageFooterSlotMeta;
  export type CoreSlotSchemaMap = import('./pi-bot-client-registries.js').CoreSlotSchemaMap;
  export type CoreSlotName = import('./pi-bot-client-registries.js').CoreSlotName;
  export type ChainSlotProps<P> = import('./pi-bot-client-registries.js').ChainSlotProps<P>;
  export type ScopedSlotRegistry = import('./pi-bot-client-registries.js').ScopedSlotRegistry;
  export type PluginText = import('./pi-bot-client-registries.js').PluginText;
  export type PluginCommandRegistration = import('./pi-bot-client-registries.js').PluginCommandRegistration;
  export type RegisteredPluginCommand = import('./pi-bot-client-registries.js').RegisteredPluginCommand;
  export type ScopedCommandRegistry = import('./pi-bot-client-registries.js').ScopedCommandRegistry;
  export type WorkspacePanelComponentProps =
    import('./pi-bot-client-registries.js').WorkspacePanelComponentProps;
  export type WorkspacePanelRegistration =
    import('./pi-bot-client-registries.js').WorkspacePanelRegistration;
  export type RegisteredWorkspacePanel = import('./pi-bot-client-registries.js').RegisteredWorkspacePanel;
  export type ScopedPanelRegistry = import('./pi-bot-client-registries.js').ScopedPanelRegistry;
  export type ToolLabelLocale = import('./pi-bot-client-registries.js').ToolLabelLocale;
  export type ToolLabelMap = import('./pi-bot-client-registries.js').ToolLabelMap;
  export type ScopedToolLabelsRegistry = import('./pi-bot-client-registries.js').ScopedToolLabelsRegistry;

  export const slots: ScopedSlotRegistry;
  export const panels: ScopedPanelRegistry;
  export const commands: ScopedCommandRegistry;
  export const toolLabels: ScopedToolLabelsRegistry;

  // ---- api, hooks & helpers ----

  export interface ApiOptions extends Omit<RequestInit, 'body'> {
    body?: any;
  }

  export interface PluginI18n<K extends string> {
    t: (key: K, params?: TranslationParams, locale?: UiLocale) => string;
    useT: () => {
      locale: UiLocale;
      t: (key: K, params?: TranslationParams) => string;
    };
  }

  export function api<T = unknown>(endpoint: string, options?: ApiOptions): Promise<T>;
  export function useSlice<T>(select: (state: any) => T, eq?: (a: T, b: T) => boolean): T;
  export function useI18n(): {
    locale: UiLocale;
    t: (key: string, params?: TranslationParams) => string;
    tDynamic: (key: string, fallback: string, params?: TranslationParams) => string;
  };
  export function createPluginI18n<K extends string>(
    bundles: Record<UiLocale, Record<K, string>>,
  ): PluginI18n<K>;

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

  export type ButtonVariant = import('./pi-bot-client-ui.js').ButtonVariant;
  export type ButtonSize = import('./pi-bot-client-ui.js').ButtonSize;
  export type ButtonProps = import('./pi-bot-client-ui.js').ButtonProps;
  export type SwitchProps = import('./pi-bot-client-ui.js').SwitchProps;
  export type SelectSize = import('./pi-bot-client-ui.js').SelectSize;
  export type SelectProps = import('./pi-bot-client-ui.js').SelectProps;
  export type ErrorBoundaryProps = import('./pi-bot-client-ui.js').ErrorBoundaryProps;
  export type ErrorBoundaryState = import('./pi-bot-client-ui.js').ErrorBoundaryState;
  export type HintProps = import('./pi-bot-client-ui.js').HintProps;
  export type SegmentedOption<T extends string> = import('./pi-bot-client-ui.js').SegmentedOption<T>;
  export type SegmentedControlProps<T extends string> =
    import('./pi-bot-client-ui.js').SegmentedControlProps<T>;
  export type SurfaceVariant = import('./pi-bot-client-ui.js').SurfaceVariant;
  export type SurfaceProps = import('./pi-bot-client-ui.js').SurfaceProps;
  export type ConfirmDialogProps = import('./pi-bot-client-ui.js').ConfirmDialogProps;
  export type AttachmentListProps = import('./pi-bot-client-ui.js').AttachmentListProps;
  export type CollapsibleTextBubbleProps = import('./pi-bot-client-ui.js').CollapsibleTextBubbleProps;
  export type EntryTimestampProps = import('./pi-bot-client-ui.js').EntryTimestampProps;
  export type QrCodeProps = import('./pi-bot-client-ui.js').QrCodeProps;
  export type ExternalMcpSectionProps = import('./pi-bot-client-ui.js').ExternalMcpSectionProps;

  export const Button: React.ForwardRefExoticComponent<ButtonProps & React.RefAttributes<HTMLButtonElement>>;
  export const Switch: React.FC<SwitchProps>;
  export const Select: React.ForwardRefExoticComponent<SelectProps & React.RefAttributes<HTMLSelectElement>>;
  export class ErrorBoundary extends React.Component<ErrorBoundaryProps, ErrorBoundaryState> {
    state: ErrorBoundaryState;
    reset: () => void;
  }
  export const Hint: React.FC<HintProps>;
  export function SegmentedControl<T extends string>(props: SegmentedControlProps<T>): React.ReactElement;
  export const Surface: React.ForwardRefExoticComponent<SurfaceProps & React.RefAttributes<HTMLDivElement>>;
  export const ConfirmDialog: React.FC<ConfirmDialogProps>;
  export const AttachmentList: React.FC<AttachmentListProps>;
  export const CollapsibleTextBubble: React.FC<CollapsibleTextBubbleProps>;
  export const EntryTimestamp: React.FC<EntryTimestampProps>;
  export const QrCode: React.FC<QrCodeProps>;
  export const ExternalMcpSection: React.ComponentType<ExternalMcpSectionProps>;

  // ---- theme bridge ----

  export type ThemeMode = import('./pi-bot-client-theme.js').ThemeMode;
  export type ThemePresetId = import('./pi-bot-client-theme.js').ThemePresetId;
  export type ThemeBotIconSurface = import('./pi-bot-client-theme.js').ThemeBotIconSurface;
  export type ThemeAvatarShape = import('./pi-bot-client-theme.js').ThemeAvatarShape;
  export type ThemeIconPackConfig = import('./pi-bot-client-theme.js').ThemeIconPackConfig;
  export type ThemeChromeConfig = import('./pi-bot-client-theme.js').ThemeChromeConfig;
  export type ThemeRadiiConfig = import('./pi-bot-client-theme.js').ThemeRadiiConfig;
  export type ThemePackSwatch = import('./pi-bot-client-theme.js').ThemePackSwatch;
  export type ThemePack = import('./pi-bot-client-theme.js').ThemePack;
  export type UseThemeModeResult = import('./pi-bot-client-theme.js').UseThemeModeResult;
  export type ThemeApi = import('./pi-bot-client-theme.js').ThemeApi;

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
    createPluginI18n: typeof createPluginI18n;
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
