import type { Context } from '@earendil-works/chord/context';
import type { ModelRef, ScheduledTask, ThinkingLevel } from '../domain/types.js';
import { createLogger } from '../log.js';
import type { RoutineExecutionModelResult } from './routine-model.js';
import type { RoutineCheckpoint, RoutineTaskDeps } from './routine-task.js';

const log = createLogger('scheduler');

export interface WatchCheckModelMeta {
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
}

export interface WatchCheckOutcome extends WatchCheckModelMeta {
  status: 'completed' | 'failed';
  result: string;
  error: string;
  notify?: boolean;
}

export function watchCheckModelMetaOf(
  schedule: ScheduledTask,
  resolved: RoutineExecutionModelResult | undefined,
): WatchCheckModelMeta {
  if (resolved?.ok) {
    return {
      ...(resolved.model ? { model: resolved.model } : {}),
      ...(resolved.model && resolved.modelName ? { modelName: resolved.modelName } : {}),
      ...(resolved.thinkingLevel !== undefined ? { thinkingLevel: resolved.thinkingLevel } : {}),
    };
  }
  return {
    ...(schedule.model ? { model: schedule.model } : {}),
    ...(schedule.model && schedule.modelName ? { modelName: schedule.modelName } : {}),
    ...(schedule.thinkingLevel !== undefined ? { thinkingLevel: schedule.thinkingLevel } : {}),
  };
}

export function watchCheckWorkerModelArgs(
  resolved: RoutineExecutionModelResult | undefined,
): WatchCheckModelMeta {
  if (!resolved?.ok) return {};
  return {
    ...(resolved.sessionModel ? { model: resolved.sessionModel } : {}),
    ...(resolved.sessionModel && resolved.sessionModelName ? { modelName: resolved.sessionModelName } : {}),
    ...(resolved.sessionThinkingLevel !== undefined ? { thinkingLevel: resolved.sessionThinkingLevel } : {}),
  };
}

/** 放掉检查占的那个名额（只放自己的：列里已经换成别人就不动）。 */
export function releaseWatchCheckSlot(
  db: RoutineTaskDeps['db'],
  scheduleId: string,
  checkRunId: string,
): void {
  const row = db.getScheduledTask(scheduleId);
  if (row && (row.checkRunId ?? null) === checkRunId) db.setCheckRunId(scheduleId, null);
}

/**
 * 一次检查的收尾（S-f / D182）：写检查行 → 放名额 → （失败就投递 / 有内容就开主运行）。
 *
 * **判定不新写一套**：`shouldDeliverRunResult`（D220）——`notify: false` 或「没调收尾工具且正文为空」不开主运行；
 * `notify: true` 或「没调收尾工具但有正文」开主运行。不解析句子，`[SILENT]` 也只是普通正文。
 */
export async function settleWatchCheck(
  deps: Pick<
    RoutineTaskDeps,
    'db' | 'now' | 'publish' | 'shortId' | 'shouldDeliverRunResult' | 'deliverRunResult' | 'launchRun'
  >,
  schedule: ScheduledTask,
  cp: Extract<RoutineCheckpoint, { phase: 'check' }>,
  outcome: WatchCheckOutcome,
  ctx: Context,
): Promise<void> {
  const now = deps.now();
  const modelMeta: WatchCheckModelMeta = {
    ...(outcome.model ? { model: outcome.model } : {}),
    ...(outcome.model && outcome.modelName ? { modelName: outcome.modelName } : {}),
    ...(outcome.thinkingLevel !== undefined ? { thinkingLevel: outcome.thinkingLevel } : {}),
  };
  // 检查行：`scheduledAt: null`。槽位留给主运行——同一个 `(schedule_id, scheduled_at)` 不能两行，
  // 否则“检查说有内容”之后主运行永远认领不到这一档。确定性 id 让重放只是 UPDATE 同一行。
  deps.db.upsertScheduledTaskRun({
    id: cp.checkRunId,
    scheduleId: schedule.id,
    botId: schedule.botId,
    trigger: 'scheduled',
    status: outcome.status,
    workerConversationId: cp.conversationId,
    runtimeTaskId: null,
    startedAt: cp.startedAt,
    completedAt: now,
    result: outcome.result,
    error: outcome.error,
    notifiedAt: null,
    scheduledAt: null,
    ...modelMeta,
  });
  // 先放名额：下面要开的主运行需要有位子。
  releaseWatchCheckSlot(deps.db, schedule.id, cp.checkRunId);

  if (outcome.status !== 'completed') {
    const latest = deps.db.getScheduledTask(schedule.id);
    if (latest) {
      const updated = deps.db.upsertScheduledTask({
        ...latest,
        lastRunAt: now,
        lastStatus: 'failed',
        lastError: outcome.error,
        updatedAt: now,
      });
      deps.publish(updated.botId, updated);
    }
    // 检查抛错 / 超时 / 指定模型不可用：走**现有失败投递**（卡片 + 可能叫醒），不当作静默。
    await deps.deliverRunResult(
      {
        scheduleId: schedule.id,
        runId: cp.checkRunId,
        botId: schedule.botId,
        title: schedule.title,
        scheduleSummary: schedule.scheduleSummary,
        trigger: 'scheduled',
        workerConversationId: cp.conversationId ?? '',
        status: 'failed',
        result: '',
        error: outcome.error,
      },
      ctx,
    );
    log.info(`watch check ${cp.checkRunId} of ${schedule.id} failed: ${outcome.error}`);
    return;
  }

  // D220：`notify` 记在检查行上（`upsertScheduledTaskRun` 永不改 `meta`，走窄写口）。
  if (outcome.notify !== undefined) deps.db.setScheduledRunNotify(cp.checkRunId, outcome.notify);

  // `notify: false` / 没调收尾工具且正文为空 = 不找人：回到等待，**不创建主运行**。`summary` 照样记在检查行上。
  if (!deps.shouldDeliverRunResult('completed', outcome.result, outcome.notify)) {
    deps.db.upsertScheduledTaskRun({
      id: cp.checkRunId,
      scheduleId: schedule.id,
      botId: schedule.botId,
      trigger: 'scheduled',
      status: 'completed',
      workerConversationId: cp.conversationId,
      runtimeTaskId: null,
      startedAt: cp.startedAt,
      completedAt: now,
      result: outcome.result,
      error: '',
      notifiedAt: null,
      scheduledAt: null,
      ...modelMeta,
    });
    log.info(`watch check ${cp.checkRunId} of ${schedule.id} found nothing`);
    return;
  }

  const fresh = deps.db.getScheduledTask(schedule.id);
  if (!fresh || !fresh.enabled) return;
  if (fresh.runningRunId) {
    // 主运行还在跑（S-f 第 3 条）：检查照跑了，但**不再开主运行**，记一行 `skipped`（沿用 `overlap` 口径）。
    const recorded = deps.db.insertScheduledTaskRunIfSlotFree({
      id: deps.shortId('sr'),
      scheduleId: schedule.id,
      botId: schedule.botId,
      trigger: 'scheduled',
      status: 'skipped',
      workerConversationId: null,
      runtimeTaskId: null,
      startedAt: now,
      completedAt: now,
      result: '',
      error: '',
      notifiedAt: null,
      scheduledAt: cp.slot,
      skipReason: 'overlap',
    });
    if (recorded) {
      log.info(`watch check ${cp.checkRunId} of ${schedule.id}: slot ${cp.slot} skipped (main run still running)`);
    }
    return;
  }
  const launched = await deps.launchRun(fresh, 'scheduled', now, { slot: cp.slot });
  if (launched.ok === false) {
    log.info(`watch check ${cp.checkRunId} of ${schedule.id}: slot ${cp.slot} already claimed (${launched.message})`);
  }
}
