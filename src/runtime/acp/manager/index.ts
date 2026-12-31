export {
  isPlatformOnlyEnvKey,
  buildAcpChildEnv,
  killAcpProcessGroup,
} from '../process-pool.js';

export {
  CODEBUDDY_PERMISSION_MODES,
  CODEX_BUILTIN_AGENT_MODES,
  applyBundledAcpEnvDefaults,
  applyCodeBuddyAcpArgDefaults,
  isBundledCodexCommand,
  isClaudeAcpCommand,
  isCodeBuddyAcpCommand,
  isCodeBuddyPermissionMode,
  isCodexAcpCommand,
  isCodexAgentMode,
  resolveAcpSpawnSpec,
  resolveCodeBuddyPermissionMode,
  resolveCodexInitialAgentMode,
} from '../bundled-command.js';

export {
  AcpClientError,
  resolveThinkingValue,
  selectPermissionOutcome,
  supportsAcpUsageCli,
  buildUsageCommandArgs,
  parseAcpUsageJson,
} from '../protocol-options.js';

export {
  flushAcpProbeCache,
} from '../probe-cache.js';

export {
  resolvePromptIdleTimeoutMs,
  resolvePromptTimeoutSec,
  resolveAcpRunWallClockSec,
} from '../turn-watchdog.js';

export type {
  AcpTurnActivityControl,
} from '../turn-watchdog.js';

export type {
  AcpPromptStreamEvent,
  AcpTimeoutPartialProgress,
} from '../protocol-options.js';

export { registerAcpAuthCleanupHooks } from './shared.js';

export type {
  AcpClientManagerOptions,
  AcpRunPromptInput,
  AcpRunPromptResult,
  AcpTokenUsageSource,
  AcpTurnTokenUsage,
} from './types.js';

export {
  AcpClientManager,
  globalAcpManager,
  listAcpAgentsStatus,
  probeAcpAgent,
  fetchAcpAgentUsage,
  upsertAcpAgent,
  setAcpAgentEnabled,
  removeAcpAgent,
  logoutAcpAgent,
  closeAllAcpClients,
} from './client.js';

export type { AcpSteerSessionInput } from './steering.js';
