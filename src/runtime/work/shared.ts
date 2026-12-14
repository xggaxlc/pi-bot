import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Submission } from '@earendil-works/pi-durable';
import { createLogger } from '../../log.js';

export const log = createLogger('work');
export const ctx: Context = BACKGROUND_CONTEXT;

/** Read a submission's durable status; older test doubles expose `status` as a plain field. */
export async function submissionStatusOf(submission: Submission, context: Context): Promise<string | undefined> {
  const maybe = submission as unknown as {
    status?: unknown;
  };
  if (typeof maybe.status === 'function') {
    const record = await (maybe.status as (c: Context) => Promise<unknown>)(context);
    if (typeof record === 'string') return record;
    const status = (record as { status?: unknown } | undefined)?.status;
    return typeof status === 'string' ? status : undefined;
  }
  return typeof maybe.status === 'string' ? maybe.status : undefined;
}

/** Read a strictly positive numeric bot setting without flooring (preserves fractional test timeouts). */
export function positiveNumberSetting(values: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = Number(values[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
