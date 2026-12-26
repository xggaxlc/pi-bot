/** Rejects when `work` takes longer than `ms`; the work itself is not cancelled. */
export async function within<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      work,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`no answer within ${ms} ms`)), ms);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** Per bot: when the intake lane may try again after a failure, and since when its new topic is being opened. */
export class FeishuIntakeRetry {
  private readonly bots = new Map<string, { at: number; failures: number; message: string; openingSince?: number }>();
  private readonly backoffMs: () => readonly number[];

  constructor(backoffMs: () => readonly number[]) {
    this.backoffMs = backoffMs;
  }

  waiting(botId: string, now: number): boolean {
    return now < (this.bots.get(botId)?.at ?? 0);
  }

  /** Counted from the first attempt, so an attempt that hangs is noticed as well as one that fails. */
  opening(botId: string, now: number): void {
    const s = this.bots.get(botId) ?? { at: 0, failures: 0, message: '' };
    this.bots.set(botId, { ...s, openingSince: s.openingSince ?? now });
  }

  openingSince(botId: string): number | undefined {
    return this.bots.get(botId)?.openingSince;
  }

  /** `true` = not the same failure as last time, so worth a log line. */
  failed(botId: string, now: number, message: string): boolean {
    const s = this.bots.get(botId);
    const failures = (s?.failures ?? 0) + 1;
    const steps = this.backoffMs();
    this.bots.set(botId, { ...s, at: now + (steps[Math.min(failures, steps.length) - 1] ?? 0), failures, message });
    return s?.message !== message;
  }

  clear(botId: string): void {
    this.bots.delete(botId);
  }

  get size(): number {
    return this.bots.size;
  }
}
