import type { ContentBlock } from '@agentclientprotocol/sdk/unstable';
import { ACP_STEERING_METHOD } from '../protocol-options.js';
import { runWithTimeout } from '../turn-watchdog.js';
import { log } from './shared.js';
import type { AcpClientManagerInternal } from './internal.js';

const STEERING_REQUEST_TIMEOUT_MS = 5000;

export interface AcpSteerSessionInput {
  agentId: string;
  sessionId: string;
  sessionScope?: string;
  prompt: string;
  images?: Array<{ data: string; mimeType: string }>;
}

/** Whether the cached agent metadata advertises mid-turn `_session/steering` support. */
export function supportsAgentSteering(this: AcpClientManagerInternal, agentId: string): boolean {
  return this.statusCache.get(agentId)?.supportsSteering === true;
}

/**
 * Inject a follow-up prompt into an active ACP turn via `_session/steering`.
 * Returns `false` when the session is missing, idle, unsupported, or the agent rejects the steer request
 * so callers can fall back to queuing the message as `followUp`.
 */
export async function steerSession(
  this: AcpClientManagerInternal,
  input: AcpSteerSessionInput,
): Promise<boolean> {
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
    await runWithTimeout(STEERING_REQUEST_TIMEOUT_MS, (signal) =>
      entry.connection.agent.request(
        ACP_STEERING_METHOD as never,
        {
          sessionId: entry.sessionId,
          prompt: promptBlocks,
          _meta: { steering: { idleBehavior: 'promptRequired' } },
        },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      ),
    );
    entry.activeActivity?.();
    return true;
  } catch (error) {
    log.warn(`ACP steering failed for "${input.agentId}" (${input.sessionId}), falling back to queue:`, error);
    return false;
  }
}
