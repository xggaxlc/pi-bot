import type { ContentBlock } from '@agentclientprotocol/sdk/unstable';
import { ACP_STEERING_METHOD } from '../protocol-options.js';
import { runWithTimeout } from '../turn-watchdog.js';
import { log } from './shared.js';
import type { AcpClientManagerInternal } from './internal.js';

// Short timeout keeps fallback responsive, though an inherent at-least-once window remains if the
// agent accepted the steer right before cancellation arrived.
const STEERING_REQUEST_TIMEOUT_MS = 2500;

export interface AcpSteerSessionInput {
  agentId: string;
  sessionId: string;
  sessionScope?: string;
  prompt: string;
  images?: Array<{ data: string; mimeType: string }>;
  signal?: AbortSignal;
}

function isSteeringAcceptedResponse(response: unknown): boolean {
  if (!response || typeof response !== 'object' || Array.isArray(response)) return false;
  const rec = response as Record<string, unknown>;
  if (typeof rec.outcome === 'string') {
    return rec.outcome === 'injected';
  }
  // Compatibility fallback for older/custom agents returning `{ ok: true }` without `outcome`.
  return rec.ok === true;
}

/** Whether the cached agent metadata advertises mid-turn `_session/steering` support. */
export function supportsAgentSteering(this: AcpClientManagerInternal, agentId: string): boolean {
  return this.statusCache.get(agentId)?.supportsSteering === true;
}

/**
 * Inject a follow-up prompt into an active ACP turn via `_session/steering`.
 * Returns `false` when the session is missing, idle, aborting, unsupported, or the agent returns a
 * non-injected outcome / rejects the steer request so callers can fall back to queuing as `followUp`.
 */
export async function steerSession(
  this: AcpClientManagerInternal,
  input: AcpSteerSessionInput,
): Promise<boolean> {
  if (input.signal?.aborted) return false;
  const key = this.pool.warmKey(input.agentId, input.sessionId, input.sessionScope);
  const entry = this.pool.get(key);
  if (
    !entry ||
    !entry.supportsSteering ||
    !entry.activeTurnInFlight ||
    entry.child.killed ||
    entry.child.exitCode !== null
  ) {
    return false;
  }

  const promptBlocks: ContentBlock[] = [{ type: 'text', text: input.prompt }];
  if (input.images?.length && entry.init.agentCapabilities?.promptCapabilities?.image === true) {
    for (const img of input.images) {
      promptBlocks.push({
        type: 'image',
        data: img.data,
        mimeType: img.mimeType,
      });
    }
  }

  try {
    const response = await runWithTimeout(STEERING_REQUEST_TIMEOUT_MS, (timeoutSignal) => {
      const requestSignal = input.signal ? AbortSignal.any([timeoutSignal, input.signal]) : timeoutSignal;
      return entry.connection.agent.request(
        ACP_STEERING_METHOD as never,
        {
          sessionId: entry.sessionId,
          prompt: promptBlocks,
          _meta: { steering: { idleBehavior: 'promptRequired' } },
        },
        { cancellationSignal: requestSignal, stopWaitingOnCancel: true },
      );
    });
    if (input.signal?.aborted || !entry.activeTurnInFlight || !isSteeringAcceptedResponse(response)) {
      const outcome =
        response && typeof response === 'object' && !Array.isArray(response)
          ? (response as Record<string, unknown>).outcome
          : undefined;
      if (typeof outcome === 'string' && outcome !== 'injected') {
        log.info(
          `ACP steering for "${input.agentId}" (${input.sessionId}) returned outcome="${outcome}", falling back to queue`,
        );
      }
      return false;
    }
    entry.activeActivity?.();
    return true;
  } catch (error) {
    log.warn(`ACP steering failed for "${input.agentId}" (${input.sessionId}), falling back to queue:`, error);
    return false;
  }
}
