import { randomBytes } from 'node:crypto';
import { createLogger } from '../../log.js';

const log = createLogger('swarm');

export function newWakeId(): string {
  return `wk_${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;
}

export async function resolveCoordinatorTarget(
  resolver: ((swarmId: string) => Promise<string>) | undefined,
  swarmId: string,
  fallback: string,
): Promise<string> {
  if (!resolver) return fallback;
  try {
    const target = await resolver(swarmId);
    return target || fallback;
  } catch (error) {
    log.warn(`resolving coordinator work conversation for ${swarmId} failed; falling back to main chat`, error);
    return fallback;
  }
}
