import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';

/**
 * S-d 之后没有 `SchedulerService.tick()` 了：定时不再由一个进程内的循环驱动，而是每只启用的计划一只
 * `app.routine`（长期 `sleeping`）。测试要把「这一档该跑了」推一下，只能**叫醒那只任务**——它没有对外的
 * 「现在就醒」接口（`sleepUntil` 只能由它自己定），所以这里换成一只新的：abort 当前那只、按计划行重建，
 * 新那只的第一拍就是一次完整判定（`SchedulerService.pokeRoutines()`）。
 *
 * 返回这一轮真正**启动**的运行数：`trigger='scheduled'` 且 `status !== 'skipped'` 的新行。`skipped` 不算
 * （那是「这一档不跑」的记录），所以 `launched` 的口径与旧 `tick()` 的返回值一致。
 *
 * 判完再返回（等到没有 `app.routine` 处于 `pending` / `running`）：`createTask` 只是把任务建出来，相位是
 * 调度器异步跑的，不等就会读到一半的状态。
 */
export async function pumpRoutines(
  platform: any,
  options: { timeoutMs?: number; now?: () => number } = {},
): Promise<number> {
  const now = options.now ?? Date.now;
  const timeoutMs = options.timeoutMs ?? 20_000;
  const due = platform.db
    .listScheduledTasks({ enabledOnly: true })
    .filter((schedule: { nextRunAt: number | null }) => schedule.nextRunAt !== null && schedule.nextRunAt <= now());
  const before = new Map<string, Set<string>>(
    due.map((schedule: { id: string }) => [
      schedule.id,
      new Set<string>(
        (platform.db.listScheduledTaskRuns({ scheduleId: schedule.id }) as { id: string }[]).map((run) => run.id),
      ),
    ]),
  );

  await platform.scheduler.pokeRoutines();
  await settleRoutines(platform, timeoutMs);

  let launched = 0;
  for (const [scheduleId, seen] of before) {
    const runs = platform.db.listScheduledTaskRuns({ scheduleId }) as { id: string; status: string }[];
    launched += runs.filter((run) => !seen.has(run.id) && run.status !== 'skipped').length;
  }
  return launched;
}

/** 等到没有 `app.routine` 还在判定中（`pending` / `running`）：那时每只都已经「睡了」（或已经终态）。 */
export async function settleRoutines(platform: any, timeoutMs = 20_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
    const busy = inspection.tasks.some(
      (task: { record: { kind: string }; state: { kind: string } }) =>
        task.record.kind === 'app.routine' && (task.state.kind === 'pending' || task.state.kind === 'running'),
    );
    if (!busy) return;
    if (Date.now() > deadline) throw new Error('timed out waiting for app.routine decisions');
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 活着的 `app.routine`，按 `input.scheduleId` 分组（`inspect()` 是唯一真值）。 */
export async function liveRoutineTasks(platform: any): Promise<Map<string, { id: string; dueAt: number | null }[]>> {
  const grouped = new Map<string, { id: string; dueAt: number | null }[]>();
  const inspection = await platform.harnessInstance.inspect(BACKGROUND_CONTEXT);
  for (const task of inspection.tasks) {
    if (task.record.kind !== 'app.routine') continue;
    const scheduleId = (task.record.input as { scheduleId?: string } | undefined)?.scheduleId;
    if (!scheduleId) continue;
    const checkpoint = (task.record.state as { checkpoint?: { dueAt?: number | null } }).checkpoint;
    const list = grouped.get(scheduleId) ?? [];
    list.push({ id: String(task.record.id), dueAt: checkpoint?.dueAt ?? null });
    grouped.set(scheduleId, list);
  }
  return grouped;
}
