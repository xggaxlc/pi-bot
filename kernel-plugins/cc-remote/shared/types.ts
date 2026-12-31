export type ProgramSource = 'managed' | 'custom';
export type SshCommandAction = 'keep' | 'set' | 'clear';

export interface PlatformInfo {
  os: string;
  arch: string;
  translatedFromRosetta: boolean;
  supported: boolean;
  assetName?: string;
  binaryName?: string;
  expectedSha256?: string;
  expectedBytes?: number;
}

export interface InstalledBinaryMeta {
  version: string;
  os: string;
  arch: string;
  assetName: string;
  binaryName: string;
  sha256: string;
  sizeBytes: number;
  installedAt: number;
}

export interface InstalledBinaryView extends InstalledBinaryMeta {
  binaryPath: string;
  exists: boolean;
  executable: boolean;
  platformMismatch: boolean;
  inUseByAgent: boolean;
}

export type InstallJobPhase =
  | 'idle'
  | 'downloading'
  | 'verifying'
  | 'installing'
  | 'installed'
  | 'cancelled'
  | 'error';

export interface InstallJobState {
  phase: InstallJobPhase;
  version: string;
  assetName?: string;
  bytesDownloaded: number;
  totalBytes?: number;
  startedAt?: number;
  finishedAt?: number;
  error?: string;
  cancelable: boolean;
}

export type DoctorCategory =
  | 'ok'
  | 'binary_missing'
  | 'ssh_failed'
  | 'claude_missing'
  | 'claude_outdated'
  | 'timeout'
  | 'unknown';

export type AuthStatus = 'logged_in' | 'logged_out' | 'unknown';

export interface DoctorResult {
  ok: boolean;
  category: DoctorCategory;
  exitCode: number | null;
  timedOut: boolean;
  commandSummary: string;
  output: string;
  authLoginHint: string;
  durationMs: number;
  authStatus?: AuthStatus;
}

export type HealthWarningCode =
  | 'managed_missing'
  | 'managed_not_executable'
  | 'managed_arch_mismatch'
  | 'agent_path_missing'
  | 'agent_path_not_executable'
  | 'agent_uses_mismatched_binary';

export interface HealthWarning {
  code: HealthWarningCode;
  severity: 'warn' | 'error';
  messageZh: string;
  messageEn: string;
}

export interface CcRemoteAgentView {
  id: string;
  name: string;
  description?: string;
  command: string;
  args: string[];
  cwd?: string;
  envKeys: string[];
  defaultModel?: string;
  defaultThinkingLevel?: string;
  permissionMode: string;
  timeoutSec: number;
  enabled: boolean;
  connected: boolean;
  authenticated: boolean | 'unknown';
  needsAuth: boolean;
  agentInfo?: { name?: string; title?: string; version?: string };
  error?: string;
  lastCheckedAt?: number;
  parsedHost: string;
  otherArgs: string[];
  hasSshCommand: boolean;
  source: ProgramSource;
  activeVersion?: string;
}

export interface CcRemoteStatusResponse {
  pluginVersion: string;
  pinnedVersion: string;
  releaseUrl: string;
  platform: PlatformInfo;
  installed: InstalledBinaryView | null;
  installedVersions: InstalledBinaryView[];
  installJob: InstallJobState;
  agent: CcRemoteAgentView | null;
  warnings: HealthWarning[];
  authLoginCmdHint: string;
}

export interface CcRemoteConfigInput {
  host: string;
  source: ProgramSource;
  customCommand?: string;
  sshCommandAction?: SshCommandAction;
  sshCommand?: string;
}
