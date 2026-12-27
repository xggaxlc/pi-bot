import type { WorkDeps } from './types.js';

/**
 * The data the sibling-module functions run against: the deps and maps the
 * `WorkService` instance holds, passed explicitly as the first argument instead of
 * being smuggled in as `this`. Not part of the public entry (`work.ts` does not
 * re-export this).
 */
export interface WorkServiceState {
  readonly deps: WorkDeps;
  readonly taskDriver: Map<string, string>;
}
