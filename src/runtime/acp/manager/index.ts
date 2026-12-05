export {
  isPlatformOnlyEnvKey,
  buildAcpChildEnv,
  killAcpProcessGroup,
} from '../process-pool.js';

export {
  AcpClientError,
  resolveThinkingValue,
  selectPermissionOutcome,
  buildUsageCommandArgs,
  parseAcpUsageJson,
} from '../protocol-options.js';

export {
  flushAcpProbeCache,
} from '../probe-cache.js';

export {
  resolvePromptTimeoutSec,
} from '../turn-watchdog.js';

export type {
  AcpTurnActivityControl,
} from '../turn-watchdog.js';

export type {
  AcpPromptStreamEvent,
} from '../protocol-options.js';

export { registerAcpAuthCleanupHooks } from './shared.js';

export type {
  AcpClientManagerOptions,
  AcpRunPromptInput,
  AcpRunPromptResult,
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
