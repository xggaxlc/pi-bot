/**
 * Shared DTOs and Manifest schema for Cordis-powered Kernel Plugins.
 *
 * Pure TypeScript contract module (no `node:*`, `hono`, or `@earendil-works/*` imports).
 * Re-exported by both `src/contracts/index.ts` and `web/src/types/index.ts`.
 */
import type { ExtensionConfigField, ExtensionScope } from './plugin-shared.js';

export type KernelPluginStatus = 'active' | 'pending' | 'disabled' | 'error';

export interface KernelPluginManifest {
  /** Unique plugin id (`^[a-z][a-z0-9-]{1,47}$`). Must match directory name. */
  id: string;
  name: string;
  version: string;
  description: string;
  /** Safe relative POSIX entry module inside the plugin directory (`.ts`, `.mts`, `.mjs`, `.js`). */
  entry: string;
  /** Optional relative POSIX client entry reserved for Stage 2 frontend UI slots. */
  clientEntry?: string;
  /** Services required before this plugin's `apply()` executes (merged with module `export const inject`). */
  inject?: string[];
  /** Declarative list of services this plugin intends to provide onto the Cordis kernel context. */
  provides?: string[];
  /** Global configuration fields editable in Settings. */
  configSchema?: ExtensionConfigField[];
  /** Optional per-Bot configuration fields editable per Bot. */
  botConfigSchema?: ExtensionConfigField[];
  /** Optional initial enabled state for built-in plugins (defaults to true; non-builtin plugins always default to false). */
  defaultEnabled?: boolean;
  /** Platform-wide plugin: scope is normalized to global and bot-level scope editing is hidden. */
  platformWide?: boolean;
}

export interface KernelPluginRegisteredTool {
  name: string;
  risk: 'read' | 'write';
  native: boolean;
  acp: boolean;
  externalMcp?: boolean;
}

export interface KernelPluginRegisteredRoute {
  kind: 'api' | 'webhook' | 'ws';
  prefix: string;
}

export interface KernelPluginView {
  id: string;
  name: string;
  version: string;
  description: string;
  entry: string;
  clientEntry?: string;
  clientBundleHash?: string;
  builtin?: boolean;
  platformWide?: boolean;
  enabled: boolean;
  scope: ExtensionScope;
  config: Record<string, unknown>;
  botConfigs: Record<string, Record<string, unknown>>;
  status: KernelPluginStatus;
  error?: string;
  inject: string[];
  provides: string[];
  missingServices: string[];
  registeredTools: KernelPluginRegisteredTool[];
  registeredRoutes: KernelPluginRegisteredRoute[];
  configSchema?: ExtensionConfigField[];
  botConfigSchema?: ExtensionConfigField[];
  hasPackageJson?: boolean;
  hasDependencies?: boolean;
  hasNodeModules?: boolean;
  installedAt: number;
  updatedAt: number;
}

export interface KernelServiceSummary {
  name: string;
  /** `'core'` for platform-provided services, or the owning kernel plugin id. */
  providerPluginId: string;
}

export interface KernelPluginsListResponse {
  plugins: KernelPluginView[];
  services: KernelServiceSummary[];
  safeMode: boolean;
}

export interface KernelPluginClientEntry {
  id: string;
  name: string;
  version: string;
  clientEntry: string;
  bundleHash: string;
  bundleUrl: string;
  scope: ExtensionScope;
  config: Record<string, unknown>;
  botConfigs: Record<string, Record<string, unknown>>;
}

export interface KernelPluginClientsResponse {
  clients: KernelPluginClientEntry[];
  safeMode: boolean;
}

export interface KernelPluginBackupInfo {
  id: string;
  stamp: string;
  version?: string;
  name?: string;
}

export interface KernelPluginSlotCatalogEntry {
  name: string;
  shape: 'single' | 'list' | 'keyed' | 'chain';
  description: string;
  props: string;
}

export interface KernelPluginCatalogResponse {
  services: KernelServiceSummary[];
  slots: KernelPluginSlotCatalogEntry[];
  safeMode: boolean;
}

export interface KernelPluginValidationReport {
  ok: boolean;
  manifest?: KernelPluginManifest;
  errors: string[];
  warnings: string[];
  missingServices?: string[];
  clientBundleBytes?: number;
  clientBundleHash?: string;
  pendingDepsClientBundle?: boolean;
}

export interface KernelCreatorInspectListResult {
  kind: 'list';
  safeMode: boolean;
  plugins: Array<KernelPluginView & { hasDraft: boolean; backupsCount: number }>;
  draftsOnly: Array<{ id: string; files: string[]; valid: boolean; errors: string[] }>;
  services: KernelServiceSummary[];
  slots: KernelPluginSlotCatalogEntry[];
}

export interface KernelCreatorInspectDetailResult {
  kind: 'detail';
  id: string;
  builtin?: boolean;
  live?: KernelPluginView;
  liveFiles: string[];
  hasDraft: boolean;
  draftFiles: string[];
  draftValidation?: KernelPluginValidationReport;
  backups: KernelPluginBackupInfo[];
  services: KernelServiceSummary[];
  slots: KernelPluginSlotCatalogEntry[];
}

export interface KernelCreatorInspectFileResult {
  kind: 'file';
  id: string;
  source: 'live' | 'draft';
  file: string;
  content: string;
  truncated: boolean;
}

export type KernelCreatorInspectResult =
  | KernelCreatorInspectListResult
  | KernelCreatorInspectDetailResult
  | KernelCreatorInspectFileResult;

export interface KernelCreatorSaveResult {
  ok: boolean;
  id: string;
  files: string[];
  manifest?: KernelPluginManifest;
  errors: string[];
  warnings: string[];
  missingServices?: string[];
  clientBundleBytes?: number;
  clientBundleHash?: string;
  pendingDepsClientBundle?: boolean;
}

export interface KernelCreatorPackageSource {
  repo: string;
  ref: string;
  commit: string;
  subdir?: string;
}

export interface KernelCreatorImportPackageResult extends KernelCreatorSaveResult {
  draftSaved: true;
  draftHash?: string;
  source?: KernelCreatorPackageSource;
  alreadyInstalled: boolean;
  installedVersion?: string;
  hasDependencies: boolean;
  dependencies?: Record<string, string>;
  hasDevDependencies?: boolean;
  hasNodeModules?: boolean;
}

export interface KernelCreatorTestResult {
  ok: boolean;
  id: string;
  code?: string;
  errors: string[];
  warnings: string[];
  manifest?: KernelPluginManifest;
  inject?: string[];
  missingServices?: string[];
  clientBundleBytes?: number;
  clientBundleHash?: string;
  dryRunStatus?: 'mounted' | 'pending' | 'failed';
  dryRunSkippedReason?: string;
  registeredRoutes?: KernelPluginRegisteredRoute[];
  registeredTools?: Array<{ name: string; risk: 'read' | 'write'; native: boolean; acp: boolean; externalMcp?: boolean }>;
  registeredChannels?: string[];
  registeredExtensions?: number;
}

export interface KernelCreatorApplyResult {
  ok: boolean;
  id: string;
  code?: string;
  reloaded?: boolean;
  safeMode?: boolean;
  backupId?: string;
  plugin?: KernelPluginView;
  errors?: string[];
  warnings?: string[];
}

export interface KernelCreatorRollbackResult {
  ok: boolean;
  id: string;
  restoredFrom?: string;
  backupId?: string;
  plugin?: KernelPluginView;
  warning?: string;
  error?: string;
}

export interface KernelCreatorManageResult {
  ok: boolean;
  id: string;
  uninstalled?: boolean;
  plugin?: KernelPluginView;
  warning?: string;
  restartRequired?: boolean;
  error?: string;
}

export interface KernelPluginInstallDepsResult {
  ok: boolean;
  id: string;
  code?: string;
  reloaded?: boolean;
  safeMode?: boolean;
  output?: string;
  plugin?: KernelPluginView;
  warning?: string;
  restartRequired?: boolean;
  error?: string;
}
