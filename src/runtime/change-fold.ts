import type { Submission } from '@earendil-works/pi-durable';

/** What `abortSubmission()` answered for the version this change replaces (D55). */
export type PreviousChangeOutcome = 'aborted' | 'already_placed' | 'settled' | 'not_found' | 'none';

export type FoldedChange = {
  /** The submission of the change that will run. */
  submission: Submission;
  /** What happened to the version it replaces. */
  previous: PreviousChangeOutcome;
  /** Whether the admission had to fall back from `steer` to `followUp`. */
  used: 'steer' | 'followUp';
};

/**
 * Fold a direction change: admit the **new** one, then withdraw the previous one if it is still queued (D55).
 *
 * The order is the whole point and it is why this is a function instead of two statements inside `messageTask`:
 * withdrawing first leaves a window in which the executor has no direction at all — an old change is gone and the new
 * one is not admitted yet, so a tool-round boundary landing in the middle would let it carry on with the abandoned
 * plan and nothing queued to correct it. Admitting first makes the window harmless: the worst case is that both are
 * briefly queued, and the older one is still queued when the newer one arrives.
 *
 * A newer change that cannot be admitted at all (the submit throws) must leave the previous one alone — that is the
 * other half of the same rule, and it is why `abortPrevious` is only reached after `submit` resolves.
 */
export async function foldChange(steps: {
  submit: () => Promise<{ submission: Submission; used: 'steer' | 'followUp' }>;
  /** Withdraw the version being replaced; only called once the new one is durable. */
  abortPrevious: () => Promise<'aborted' | 'already_placed' | 'settled' | 'not_found'>;
  /** False when there is nothing to replace (the first change of a task). */
  hasPrevious: boolean;
}): Promise<FoldedChange> {
  const { submission, used } = await steps.submit();
  const previous = steps.hasPrevious ? await steps.abortPrevious() : 'none';
  return { submission, previous, used };
}
