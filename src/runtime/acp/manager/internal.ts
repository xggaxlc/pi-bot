import type { AcpAgentStatus, AcpUsageView } from '../../../contracts/acp.js';
import type { AcpStatusCache } from '../probe-cache.js';
import type { WarmSessionPool } from '../process-pool.js';

/**
 * The data the sibling-module functions run against: the deps and maps the
 * `AcpClientManager` instance holds, passed explicitly as the first argument instead of
 * being smuggled in as `this`. Not part of the public entry (`manager.ts` does not
 * re-export this).
 */
export interface AcpClientManagerState {
  readonly now: () => number;
  readonly probeTimeoutMs: number;
  readonly sessionCreateTimeoutMs: number;
  readonly sessionLoadTimeoutMs: number;
  readonly sessionLoadSlowHintMs: number;
  readonly promptIdleTimeoutMs: number | undefined;
  readonly maxTurnWallClockMs: number;
  readonly clientVersion: string;
  readonly statusCache: AcpStatusCache;
  readonly pool: WarmSessionPool;
  readonly inFlightProbes: Map<string, Promise<AcpAgentStatus>>;
  readonly inFlightUsage: Map<string, Promise<AcpUsageView>>;
}
