import type {
  EntryTelemetry,
  ExtCardView,
  ExtensionManifest,
  ExtensionScope,
  ExtensionView,
} from '../../contracts/extensions.js';
import type { ExtensionHostService } from '../extension-host.js';

export type GitCloneRunner = (input: {
  url: string;
  ref?: string;
  destDir: string;
  timeoutMs: number;
  /**
   * 我们自己解析出来的 `host → address` 结果，交给 git 用 `http.curloptResolve` 钉死（#446 m10）。
   * 只在这一层能挡住 DNS rebinding：URL 校验与真实连接之间还隔一次解析，攻击者的域名可以在第二次解析时翻到内网。
   */
  resolvePins?: ReadonlyArray<{ hostname: string; port: number; address: string }>;
}) => Promise<{ ok: boolean; error?: string }>;

export type DnsLookupFn = (hostname: string) => Promise<Array<{ address: string }>>;

export interface InstallFromGitInput {
  url: string;
  ref?: string;
  subpath?: string;
  enable?: boolean;
}

export interface ExtensionAuthoringOptions {
  host: ExtensionHostService;
  extensionsDir?: string;
  draftsDir?: string;
  backupsDir?: string;
  trashDir?: string;
  now?: () => number;
  gitCloneRunner?: GitCloneRunner;
  dnsLookup?: DnsLookupFn;
}

export interface ExtensionBackupInfo {
  id: string;
  stamp: string;
  version?: string;
  name?: string;
}

export interface ExtensionValidationReport {
  ok: boolean;
  manifest?: ExtensionManifest;
  errors: string[];
  warnings: string[];
}

export interface ExtensionInspectListResult {
  kind: 'list';
  safeMode: boolean;
  extensions: Array<ExtensionView & { hasDraft: boolean; backupsCount: number }>;
  draftsOnly: Array<{ id: string; files: string[]; valid: boolean; errors: string[] }>;
}

export interface ExtensionInspectDetailResult {
  kind: 'detail';
  id: string;
  live?: ExtensionView;
  liveFiles: string[];
  hasDraft: boolean;
  draftFiles: string[];
  draftValidation?: ExtensionValidationReport;
  backups: ExtensionBackupInfo[];
  logs?: string[];
}

export interface ExtensionInspectFileResult {
  kind: 'file';
  id: string;
  source: 'live' | 'draft';
  file: string;
  content: string;
  truncated: boolean;
}

export type ExtensionInspectResult =
  | ExtensionInspectListResult
  | ExtensionInspectDetailResult
  | ExtensionInspectFileResult;

export interface SaveDraftInput {
  id: string;
  files?: Record<string, string>;
  deleteFiles?: string[];
  cloneFrom?: string;
  replaceAll?: boolean;
}

export interface SaveDraftResult {
  ok: boolean;
  id: string;
  files: string[];
  manifest?: ExtensionManifest;
  errors: string[];
  warnings: string[];
}

export interface TestDraftToolCall {
  tool: string;
  args?: Record<string, unknown>;
}

export interface TestDraftCardAction {
  cardIndex?: number;
  cardId?: string;
  actionId: string;
  values?: Record<string, unknown>;
  selectedIds?: string[];
  customText?: string;
}

export interface TestDraftInput {
  id: string;
  installDeps?: boolean;
  config?: Record<string, unknown>;
  toolCalls?: TestDraftToolCall[];
  cardActions?: TestDraftCardAction[];
  sampleTelemetry?: Partial<EntryTelemetry>;
}

export interface TestDraftResult {
  ok: boolean;
  id: string;
  runtime?: 'none' | 'node';
  errors: string[];
  warnings: string[];
  renderedFooter?: Array<{ index: number; label?: string; text: string | null; skipped: boolean }>;
  health?: 'ok' | 'failed';
  toolResults?: Array<{
    tool: string;
    isError: boolean;
    text: string;
    terminate?: boolean;
    details?: unknown;
  }>;
  actionResults?: Array<{
    cardId: string;
    actionId: string;
    ok: boolean;
    error?: string;
    status?: string;
  }>;
  cards?: ExtCardView[];
  reminder?: string | null;
  state?: Record<string, unknown>;
  replies?: Array<{ text: string; mode?: string }>;
  logs?: string[];
}

export interface ApplyDraftInput {
  id: string;
  enable?: boolean;
  scope?: ExtensionScope;
  config?: Record<string, unknown>;
  discardDraft?: boolean;
}

export interface ApplyDraftResult {
  ok: boolean;
  id: string;
  backupId?: string;
  extension?: ExtensionView;
  errors?: string[];
}

export interface RollbackResult {
  ok: boolean;
  id: string;
  restoredFrom?: string;
  backupId?: string;
  extension?: ExtensionView;
  error?: string;
}

export interface ManageExtensionInput {
  id: string;
  enabled?: boolean;
  scope?: ExtensionScope;
  config?: Record<string, unknown>;
  uninstall?: boolean;
}

export interface ManageExtensionResult {
  ok: boolean;
  id: string;
  uninstalled?: boolean;
  extension?: ExtensionView;
  error?: string;
}
