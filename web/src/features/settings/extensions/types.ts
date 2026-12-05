import type { ExtensionBackupEntry } from '../../../lib/api';
import type { BotConfig, ExtensionScope, ExtensionView } from '../../../types';

export interface ExtensionsTabViewProps {
  extensions: ExtensionView[];
  bots: BotConfig[];
  safeMode: boolean;
  loading: boolean;
  reloading: boolean;
  importing: boolean;
  importingSource?: 'zip' | 'git' | null;
  gitImportOpen?: boolean;
  gitImportError?: string | null;
  busyExtId: string | null;
  error: string | null;
  notice: string | null;
  expandedIds: Record<string, boolean>;
  logsByExtId: Record<string, string[] | undefined>;
  logsLoadingId: string | null;
  backupsByExtId: Record<string, ExtensionBackupEntry[] | undefined>;
  backupsLoadingId: string | null;
  confirmDeleteId: string | null;
  onReload: () => void;
  onTriggerImport: () => void;
  onToggleGitImport?: () => void;
  onImportGit?: (input: { url: string; ref?: string; subpath?: string }) => void;
  onDismissGitError?: () => void;
  onToggleExpand: (extId: string) => void;
  onToggleEnabled: (ext: ExtensionView) => void;
  onSaveScope: (extId: string, scope: ExtensionScope) => void;
  onSaveConfig: (extId: string, config: Record<string, unknown>) => void;
  onLoadLogs: (extId: string) => void;
  onLoadBackups: (extId: string) => void;
  onRollback: (extId: string, stamp?: string) => void;
  onRequestDelete: (extId: string | null) => void;
  onConfirmDelete: (extId: string) => void;
}

export interface ExtensionsTabProps {
  bots?: BotConfig[];
}
