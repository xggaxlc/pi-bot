/**
 * H4：定时交付的两步（`src/runtime/scheduler.ts` 的 `writeReportCard` / `submitWake`）。
 *
 * 方案：`docs/archive/refactor/c1g-h-i-plan.md` §2.3。真 `BotDb`（一次性 `mkdtemp`）+ 假 DM 会话 + 注入时钟；不连模型、
 * 不等墙钟。假会话按 `requestId` 去重（与底座 D42 同一条），所以「重放会不会多一条」在这里是数得出来的。
 *
 * | # | 场景 | 期望 |
 * |---|---|---|
 * | 1 | 卡片落下 + `wake` | `notified_at` 与 `delivered_at` 同值（同一列），`woken_at` 也在确认之后写上 |
 * | 2 | 再跑一次 `deliverRunResult`（重放 / 巡检重交） | 卡片与叫醒都还是**一条**，`woken_at` 不被更晚的时刻盖掉 |
 * | 3 | 叫醒还排在队列里（`queued` 的 input 没有 entry） | 卡片照写；`woken_at` 留 null（停止还会撤），**不**当已叫醒 |
 * | 4 | 原 id 已被撤掉（死） | 换一次 `:re`，进转录之后才盖章；不产生第二条原 id |
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { after } from 'node:test';

import type { SubmissionRecord } from '@earendil-works/pi-durable';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-routine-delivery-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { BotDb } = await import('../src/db.js');
const { SchedulerService } = await import('../src/runtime/scheduler.js');
const { createEmptyLedger } = await import('./helpers/workitems-ledger.js');
const { receiptRetryRequestId, scheduledReportRequestId, scheduledWakeRequestId } = await import(
  '../src/runtime/work-ids.js'
);
type SchedulerDeps = import('../src/runtime/scheduler.js').SchedulerDeps;
type ScheduledRunDelivery = import('../src/runtime/scheduler.js').ScheduledRunDelivery;

const ctx = BACKGROUND_CONTEXT;
const T0 = 1_700_000_000_000;
const SCHEDULE_ID = 'sched:delivery';
const RUN_ID = 'sr_delivery1';
const DM = '424242';
const CARD_ID = scheduledReportRequestId(RUN_ID);
const WAKE_ID = scheduledWakeRequestId(RUN_ID);

const opened: Array<InstanceType<typeof BotDb>> = [];
after(() => {
  for (const db of opened) db.close();
  fs.rmSync(data, { recursive: true, force: true });
});

const baseSchedule = {
  id: SCHEDULE_ID,
  botId: 'pi-bot-2',
  title: '早报',
  prompt: '写三条',
  kind: 'every' as const,
  cronExpr: '',
  everyMs: 3_600_000,
  atMs: null,
  timezone: 'Asia/Shanghai',
  enabled: true,
  deleteAfterRun: false,
  deliver: 'wake' as const,
  createdBy: 'user' as const,
  runningRunId: null,
  runtimeTaskId: null,
  nextRunAt: T0 + 3_600_000,
  lastRunAt: null,
  lastStatus: null,
  lastResult: '',
  lastError: '',
  runCount: 0,
  consecutiveFailures: 0,
  createdAt: T0,
  updatedAt: T0,
};

const baseRun = {
  id: RUN_ID,
  scheduleId: SCHEDULE_ID,
  botId: 'pi-bot-2',
  trigger: 'scheduled' as const,
  status: 'completed' as const,
  workerConversationId: '525252',
  runtimeTaskId: '525252',
  startedAt: T0,
  completedAt: T0 + 30_000,
  result: '三条：一、二、三',
  error: '',
  notifiedAt: null as number | null,
  scheduledAt: T0 as number | null,
};

/** 底座里一条提交记录（`write` 与 `input` 两种形状，够 `confirmReceipt` 判）。 */
function record(type: 'write' | 'input', status: 'queued' | 'placed' | 'done' | 'unanswered', entry?: number): SubmissionRecord {
  return {
    id: `sub_${Math.random().toString(36).slice(2, 8)}`,
    conversationId: DM as never,
    type,
    status,
    ...(entry === undefined ? {} : { entry: entry as never }),
  } as unknown as SubmissionRecord;
}

/**
 * 一个记录得住 `requestId` 的假 DM：第二次提交同一个 id 交回第一条（D42），所以「重放多不多一条」直接数得出来。
 */
function fakeDm(options: { wakeStatus?: 'queued' | 'placed' } = {}) {
  const records = new Map<string, SubmissionRecord>();
  const submitted: Array<{ requestId: string; type: string }> = [];
  let seq = 0;
  const submissionOf = (existing: SubmissionRecord) => ({
    id: existing.id,
    status: async () => existing,
    wait: async () => ({
      status: existing.status === 'placed' || existing.status === 'done' ? 'done' : existing.status,
      entry: 'entry' in existing ? existing.entry : undefined,
    }),
  });
  const dm = {
    id: DM,
    submit: async (draft: { type: 'write' | 'input'; requestId?: string }) => {
      const requestId = draft.requestId ?? '';
      const existing = records.get(requestId);
      if (existing !== undefined) return submissionOf(existing);
      submitted.push({ requestId, type: draft.type });
      seq += 1;
      // 卡片是 display-only，一交就进时间线；叫醒按用例设定的状态（默认已进转录）。
      // `queued` 的 input **没有 entry**（`entry` 由 `placeSubmission` 写）：adapter 的 `submissionByRequest` 交回的
      // 就是那个形状，假底座也照这个形状造——否则「排队」与「已进转录」两种判定在夹具里同时为真，测不出东西。
      const wakeStatus = options.wakeStatus ?? 'placed';
      const made =
        draft.type === 'write'
          ? record('write', 'done', seq)
          : record('input', wakeStatus, wakeStatus === 'queued' ? undefined : seq + 100);
      records.set(requestId, made);
      return submissionOf(made);
    },
    commit: async <T>(change: (tx: unknown) => T | Promise<T>): Promise<T> =>
      change({ submissionByRequest: async (_cid: string, requestId: string) => records.get(requestId) }),
  };
  return { dm, records, submitted };
}

/** 一条 `deliverRunResult` 的入参（与 `WorkRuntime.deliverRoutineWork` 传的那份同形）。 */
const info = (status: 'completed' | 'failed' | 'timeout' = 'completed'): ScheduledRunDelivery => ({
  scheduleId: SCHEDULE_ID,
  runId: RUN_ID,
  botId: 'pi-bot-2',
  title: '早报',
  scheduleSummary: '每天 09:00',
  trigger: 'scheduled',
  workerConversationId: '525252',
  status,
  result: status === 'completed' ? '三条：一、二、三' : '',
  error: status === 'completed' ? '' : '炸了',
});

function newCase(wake: ReturnType<typeof fakeDm>['dm'], clock = { now: T0 + 60_000 }) {
  const file = path.join(fs.mkdtempSync(path.join(data, 'case-')), 'bot.db');
  const db = new BotDb(file);
  opened.push(db);
  createEmptyLedger(db.db, T0);
  db.upsertScheduledTask({ ...baseSchedule });
  db.insertScheduledTaskRunIfSlotFree({ ...baseRun });
  const deps = {
    db,
    store: { getBot: () => ({ id: 'pi-bot-2' }) },
    events: { publish: () => undefined },
    harness: () => ({}),
    ensureDmThread: async () => wake,
    ensureHome: () => data,
    subscribe: () => () => undefined,
    archiveThread: async () => undefined,
    refreshBeforeDispatch: async () => undefined,
    liveFailure: async () => undefined,
    createTaskWorkerConversation: async () => ({ conversationId: '1', created: false }),
    abortConversation: async () => undefined,
    workTask: () => ({}) as never,
    now: () => clock.now,
  } as unknown as SchedulerDeps;
  return { db, scheduler: new SchedulerService(deps), clock };
}

test('1. 卡片 + 叫醒：notified_at 与 delivered_at 同时间，woken_at 也在确认之后', async () => {
  const fake = fakeDm();
  const { db, scheduler } = newCase(fake.dm);
  await scheduler.deliverRunResult(info(), ctx);

  const run = db.getScheduledTaskRun(RUN_ID);
  assert.equal(run?.notifiedAt, T0 + 60_000, '卡片：notified_at = 卡片那一刻');
  const raw = db.db.prepare('SELECT delivered_at FROM work_items WHERE id = ?').get(RUN_ID) as { delivered_at: number };
  assert.equal(raw.delivered_at, run?.notifiedAt, 'delivered_at 与 notified_at 同值（work_items 上是同一列）');
  assert.equal(run?.wokenAt, T0 + 60_000, '叫醒进了转录，woken_at 才写');
  assert.deepEqual(
    fake.submitted.map((item) => item.requestId),
    [CARD_ID, WAKE_ID],
    '一条卡片 + 一条叫醒，id 都是确定的那两个',
  );
});

test('2. 重放一次（巡检重交 / 进程重启）：还是那一条卡片、那一条叫醒，woken_at 不被盖', async () => {
  const fake = fakeDm();
  const { db, scheduler, clock } = newCase(fake.dm);
  await scheduler.deliverRunResult(info(), ctx);
  const afterFirst = db.getScheduledTaskRun(RUN_ID);

  clock.now = T0 + 300_000;
  await scheduler.deliverRunResult(info(), ctx);

  assert.equal(fake.submitted.length, 2, '第二次一个 id 都没多交');
  assert.equal(db.getScheduledTaskRun(RUN_ID)?.wokenAt, afterFirst?.wokenAt, '已有的 woken_at 不再改');
  assert.equal(db.getScheduledTaskRun(RUN_ID)?.notifiedAt, afterFirst?.notifiedAt);
});

test('3. 叫醒还排队：卡片照写，woken_at 留 null（不把排队当已叫醒）', async () => {
  const fake = fakeDm({ wakeStatus: 'queued' });
  const { db, scheduler } = newCase(fake.dm);
  await scheduler.deliverRunResult(info(), ctx);

  assert.equal(db.getScheduledTaskRun(RUN_ID)?.notifiedAt, T0 + 60_000, '卡片是 display-only，落地即算送达');
  assert.equal(db.getScheduledTaskRun(RUN_ID)?.wokenAt, null, '排队中的 input 会被停止撤掉，不盖章');
});

test('4. 原 id 已经被撤掉：换一次 `:re`，进转录才盖章', async () => {
  const fake = fakeDm();
  // 先埋一条死掉的记录（停止撤掉了那条 input）。
  fake.records.set(WAKE_ID, record('input', 'unanswered'));
  const { db, scheduler } = newCase(fake.dm);
  await scheduler.deliverRunResult(info(), ctx);

  assert.deepEqual(
    fake.submitted.map((item) => item.requestId),
    [CARD_ID, receiptRetryRequestId(WAKE_ID)],
    '原 id 死过一次才换 key，且只换一次',
  );
  assert.equal(db.getScheduledTaskRun(RUN_ID)?.wokenAt, T0 + 60_000);
});
