import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import { createLogger } from '../../log.js';

export const log = createLogger('work');
export const ctx: Context = BACKGROUND_CONTEXT;

/** Read a strictly positive numeric bot setting without flooring (preserves fractional test timeouts). */
export function positiveNumberSetting(values: Readonly<Record<string, unknown>>, key: string, fallback: number): number {
  const value = Number(values[key]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}
