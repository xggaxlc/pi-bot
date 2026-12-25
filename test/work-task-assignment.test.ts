/**
 * G3b：`app.work` 补上工单 / 分身的 `open → run → drain → report`（C1-g，零行为）。
 *
 * 准绳：c1g-g4b-plan §1.2（每个相位存什么、崩溃从哪恢复）、
 * §1.3（`drain`、`continueId` 的两种语义）、§1.4（续跑轮）、§3.1（A1–A6）。
 *
 * 这里钉的是**相位本身**，不是它还没接上的那三条 `createTask`（G4b-wire）。所以：
 *
 * - 账本是**真的**：临时 sqlite + G1 的 `applyWorkStatus`（事件、`resume_round`、`failure_reason` 都是真列），
 *   与 `test/work-status.test.ts` 同一套夹具做法；不碰生产库，不裸打开金样本。
 * - 会话是假的：`runtime.conversation()`（提交 / abort）与 `deps.session.conversationById()`（转录）分开摆，
 *   假的 `wait()` 立即返回注入的结算记录，`setTimer` 只记录毫秒数——**不真等**墙钟。
 * - 源码级断言两条：没有 `setTimer`（等待仍只在 `assignment.ts` / `subagent.ts` 的 `waitBounded` 里）、
 *   没有 `migrate` / `continueId`（v1 不迁；第二种语义不进这个模块）。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test, { after } from 'node:test';

const data = fs.mkdtempSync(path.join(os.tmpdir(), 'pi-bot-work-assignment-'));
process.env.PI_BOT_DATA = data;

const { BACKGROUND_CONTEXT } = await import('@earendil-works/chord/context');
const { Harness, createRegistry } = await import('@earendil-works/pi-durable');
const { MemoryStorage } = await import('@earendil-works/pi-durable/storage/memory');
const { conversationIdOf } = await import('../src/domain/conversation-id.js');
const { WORK_DRAIN_POLL_MS, defineWorkTask } = await import('../src/runtime/work-task.js');
const { createWorkItemsSchema } = await import('../src/runtime/work-items-write.js');
const { applyWorkStatus, createWorkItemEventsSchema } = await import('../src/runtime/work-status.js');
const { failureCopy } = await import('../src/runtime/turn-limit.js');
const { assignRequestId, subagentSpecRequestId, taskContinueRequestId } = await import('../src/runtime/work-ids.js');
const { entryAssistantText, lastAssistantText, readFirstAssistantAnswer, sessionAnswer } = await import('../src/runtime/session-probe.js');

type WorkTaskDeps = import('../src/runtime/work-task.js').WorkTaskDeps;
type WorkDelivery = import('../src/runtime/work-task.js').WorkDelivery;
type WorkLedgerWrite = import('../src/runtime/work-task.js').WorkLedgerWrite;

after(() => {
  fs.rmSync(data, { recursive: true, force: true });
});

const ctx = BACKGROUND_CONTEXT;
const T0 = 1_700_000_000_000;
const TIMEOUT_MIN = 15;
const TIMEOUT_MS = TIMEOUT_MIN * 60_000;
const ASSIGNMENT_ID = 't_abc';
const SUBAGENT_ID = 'sa_abc';
const ASSIGNMENT_CID = 'tc1';
const DM_CID = 'dm-executor';
const PARENT_CID = 'dm-parent';
const SUBAGENT_CID = 'sa-conv';
const SUBAGENT_REUSED_CID = 'sa-conv-old';

const assignmentInput = (): Record<string, unknown> => ({
  workId: ASSIGNMENT_ID,
  kind: 'assignment',
  title: '写个报表',
  timeoutMin: TIMEOUT_MIN,
  executorBotId: 'pi-bot-2',
  fromBotId: 'pi-bot-pm',
  originConversationId: 'dm-pm',
  spec: '把报表写出来',
});

const subagentInput = (): Record<string, unknown> => ({
  workId: SUBAGENT_ID,
  kind: 'subagent',
  title: '查一下',
  timeoutMin: TIMEOUT_MIN,
  botId: 'pi-bot-2',
  parentConversationId: PARENT_CID,
  spec: '查一下日志',
});

// ------------------------------------------------------------------ 账本夹具（真 sqlite）

let seq = 0;

function freshDb(): DatabaseSync {
  seq += 1;
  const db = new DatabaseSync(path.join(data, `assignment-${seq}.db`));
  createWorkItemsSchema(db);
  createWorkItemEventsSchema(db);
  return db;
}

function seed(db: DatabaseSync, overrides: Record<string, unknown> = {}): void {
  const row: Record<string, unknown> = {
    id: ASSIGNMENT_ID,
    kind: 'assignment',
    owner_bot_id: 'pi-bot-pm',
    executor_bot_id: 'pi-bot-2',
    status: 'queued',
    title: '写个报表',
    created_at: T0,
    updated_at: T0,
    ...overrides,
  };
  const columns = Object.keys(row);
  db.prepare(
    `INSERT INTO work_items (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  ).run(...(Object.values(row) as never[]));
}

function rowOf(db: DatabaseSync, id: string): Record<string, unknown> {
  return db.prepare('SELECT * FROM work_items WHERE id = ?').get(id) as unknown as Record<string, unknown>;
}

function rowCount(db: DatabaseSync): number {
  return Number((db.prepare('SELECT COUNT(*) AS n FROM work_items').get() as { n: unknown }).n);
}

function eventKeys(db: DatabaseSync): string[] {
  const rows = db.prepare('SELECT event_key FROM work_item_events ORDER BY id').all() as { event_key: unknown }[];
  return rows.map((row) => String(row.event_key));
}

// ------------------------------------------------------------------ 假 harness

interface Options {
  /** 用例里的输入（默认工单首轮）。 */
  input?: Record<string, unknown>;
  /** 种子行的覆盖（`status` / `kind` / `failure_reason` / `resume_round` …）。 */
  row?: Record<string, unknown>;
  /** 会话还忙吗；数组 = 依次返回，最后一个一直用。 */
  busy?: boolean | boolean[];
  /** `wait()` 交回的结算记录（缺省 `done`）。 */
  settled?: { status: 'done' | 'unanswered'; answer?: number; reason?: string; detail?: string };
  /** `conversationById` / `runtime.conversation` 找不到的会话（会话没了）。 */
  missing?: string[];
  /** 转录里的助手文本。 */
  answer?: string;
  /** 显式注入会话 entries（倒序，匹配 conversation.entries({ order: 'descending' })）。 */
  entries?: ReadonlyArray<Record<string, unknown>>;
  maxTurns?: number;
  deliveryThrows?: 'terminal' | 'cancel';
}

type Submission = {
  id: string;
  wait: () => Promise<{ status: 'done' | 'unanswered'; answer?: number; reason?: string; detail?: string }>;
  abort: () => Promise<'aborted'>;
};

function harness(options: Options = {}) {
  const input = options.input ?? assignmentInput();
  const db = freshDb();
  seed(db, { id: String(input.workId), kind: String(input.kind), title: String(input.title), ...options.row });

  const clock = { now: T0 };
  const commits: Array<{ status?: string; checkpoint?: Record<string, unknown>; outcome?: unknown }> = [];
  const slept: Array<{ until: number; checkpoint: Record<string, unknown> }> = [];
  const timers: number[] = [];
  const submissions: Array<Record<string, unknown>> = [];
  const liveSubmissions = new Map<string, Submission>();
  const applied: WorkLedgerWrite[] = [];
  const created: Array<Record<string, unknown>> = [];
  const dmEnsured: string[] = [];
  const started: unknown[] = [];
  const boardStarted: string[] = [];
  const drivers: Array<{ conversationId: string; workId: string; registered: boolean }> = [];
  const aborted: string[] = [];
  const delivered: Array<{ port: 'routine' | 'terminal' | 'cancel'; delivery: WorkDelivery }> = [];
  let busyCalls = 0;

  const isMissing = (conversationId: string): boolean => (options.missing ?? []).includes(conversationId);
  const busyNow = (): boolean => {
    if (!Array.isArray(options.busy)) return options.busy === true;
    const index = Math.min(busyCalls, options.busy.length - 1);
    busyCalls += 1;
    return options.busy[index] === true;
  };

  const conversationFor = (conversationId: string) => ({
    entries: async () => ({
      items: options.entries ?? [{ id: 1, model: [{ role: 'assistant', content: options.answer ?? '' }] }],
    }),
    abort: async () => {
      aborted.push(conversationId);
    },
  });

  const handleFor = (conversationId: string) => ({
    submit: async (draft: Record<string, unknown>) => {
      submissions.push(draft);
      const key = typeof draft.requestId === 'string' ? draft.requestId : undefined;
      const existing = key === undefined ? undefined : liveSubmissions.get(key);
      if (existing) return existing;
      const submission: Submission = {
        id: `sub-${submissions.length}`,
        wait: async () => options.settled ?? { status: 'done' as const },
        abort: async () => 'aborted' as const,
      };
      if (key !== undefined) liveSubmissions.set(key, submission);
      return submission;
    },
    abort: async () => {
      aborted.push(conversationId);
    },
  });

  const deps: WorkTaskDeps = {
    now: () => clock.now,
    apply: (change) => {
      applied.push(change);
      return applyWorkStatus(db, change);
    },
    boardStarted: (workId) => {
      boardStarted.push(workId);
    },
    stampOpenColumns: (columns) => {
      started.push(columns);
    },
    createWorker: async (worker) => {
      created.push(worker as unknown as Record<string, unknown>);
      return { conversationId: String(input.kind === 'subagent' ? SUBAGENT_CID : ASSIGNMENT_CID) };
    },
    ensureDm: async (botId) => {
      dmEnsured.push(botId);
      return { conversationId: DM_CID };
    },
    abortWorker: async (conversationId) => {
      aborted.push(conversationId);
    },
    transcript: async () => {
      throw new Error('这个用例不走 routine 的 transcript');
    },
    session: {
      conversationBusy: async () => busyNow(),
      conversationById: async (conversationId) =>
        isMissing(conversationId) ? undefined : (conversationFor(conversationId) as never),
    },
    maxTurnsOf: async () => options.maxTurns,
    driver: (conversationId, workId, registered) => {
      drivers.push({ conversationId, workId, registered });
    },
    delivery: {
      routine: async (delivery) => {
        delivered.push({ port: 'routine', delivery });
      },
      terminal: async (delivery) => {
        if (options.deliveryThrows === 'terminal') throw new Error('terminal 交付炸了');
        delivered.push({ port: 'terminal', delivery });
      },
      cancel: async (delivery) => {
        if (options.deliveryThrows === 'cancel') throw new Error('cancel 交付炸了');
        delivered.push({ port: 'cancel', delivery });
      },
    },
  };

  const task = defineWorkTask(deps);

  const runtime = {
    taskId: 9001,
    now: () => clock.now,
    signal: new AbortController().signal,
    commit: async (change: (tx: unknown) => unknown) => {
      const next = await change({ submissionByRequest: async () => undefined });
      if (next !== undefined) {
        commits.push(next as { status?: string; checkpoint?: Record<string, unknown> });
      }
    },
    sleepUntil: async (until: number, checkpoint: Record<string, unknown>) => {
      slept.push({ until, checkpoint });
    },
    setTimer: (_callback: () => void, delayMs: number) => {
      timers.push(delayMs);
      return () => undefined;
    },
    conversation: async (conversationId: string) =>
      isMissing(conversationId) ? undefined : handleFor(conversationId),
  };

  const runPhase = async (
    phase: 'open' | 'await' | 'run' | 'drain' | 'report' | 'abort',
    checkpoint?: Record<string, unknown>,
    useInput: Record<string, unknown> = input,
  ): Promise<void> => {
    const runner =
      phase === 'abort' ? task.definition.abort : (task.definition.phases as Record<string, unknown>)[phase];
    assert.equal(typeof runner, 'function', `${phase} 相位在定义里`);
    await (runner as (task: unknown, runtime: unknown, ctx: unknown) => Promise<void>)(
      { input: useInput, state: { phase, checkpoint } },
      runtime,
      ctx,
    );
  };

  return {
    db,
    input,
    clock,
    commits,
    slept,
    timers,
    submissions,
    liveSubmissions,
    applied,
    created,
    dmEnsured,
    started,
    boardStarted,
    drivers,
    aborted,
    delivered,
    task,
    deps,
    runPhase,
    row: () => rowOf(db, String(input.workId)),
    events: () => eventKeys(db),
  };
}

/** 工单 `run` 的 checkpoint（`drain` / `report` 从它派生）。 */
const runCheckpoint = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  phase: 'run',
  sessionConversationId: ASSIGNMENT_CID,
  dmConversationId: DM_CID,
  startedAt: T0,
  failureReason: '',
  ...extra,
});

const drainCheckpoint = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...runCheckpoint(extra),
  phase: 'drain',
});

/** 分身 `run` 的 checkpoint（没有 dm）。 */
const subagentRunCheckpoint = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  phase: 'run',
  sessionConversationId: SUBAGENT_CID,
  startedAt: T0,
  ...extra,
});

// ------------------------------------------------------------------ 定义本身

test('定义：仍是 app.work v1、没有 migrate，run/drain 是这一刀补上的两个相位', () => {
  const h = harness();

  assert.equal(h.task.definition.name, 'app.work');
  assert.equal(h.task.definition.version, 1, 'G3b 不升版本：没有在途 app.work 要迁');
  assert.equal((h.task.definition as { migrate?: unknown }).migrate, undefined, '不写 migrate()');
  assert.deepEqual(Object.keys(h.task.definition.phases).sort(), ['await', 'drain', 'open', 'report', 'run']);
  assert.equal(typeof h.task.definition.abort, 'function');
});

test('定义：首轮从 open 起；resume 直接从 run 起（没有 open，不会再建一个会话）', () => {
  const h = harness();

  assert.deepEqual(h.task.definition.initial(assignmentInput() as never), { phase: 'open' });
  assert.deepEqual(
    h.task.definition.initial({
      ...assignmentInput(),
      resume: true,
      round: 1,
      sessionConversationId: ASSIGNMENT_CID,
      dmConversationId: DM_CID,
    } as never),
    {
      phase: 'run',
      sessionConversationId: ASSIGNMENT_CID,
      startedAt: T0,
      failureReason: '',
      dmConversationId: DM_CID,
    },
  );

  // 续跑轮只有工单有：分身续用是**新行** + `reusedConversationId`（D149）。
  assert.throws(
    () => h.task.definition.initial({ ...subagentInput(), resume: true, sessionConversationId: SUBAGENT_CID } as never),
    /只有任务有续跑轮/,
  );
  // 续跑轮缺会话 id 也不填空串。
  assert.throws(() => h.task.definition.initial({ ...assignmentInput(), resume: true } as never), /缺少 sessionConversationId/);
});

test('源码：没有 setTimer、没有 migrate、没有 continueId（第二种语义不在这个模块）', () => {
  const source = fs.readFileSync(new URL('../src/runtime/work-task.ts', import.meta.url), 'utf8');

  assert.equal(/\.setTimer\s*\(/.test(source), false, '等待只在旧定义的 waitBounded 里（S-c 那条 bug）');
  assert.equal(/setTimer\s*:/.test(source), false, '也不给 runtime 传 setTimer');
  assert.equal(/migrate\s*:/.test(source), false, 'v1 没有 migrate');
  assert.equal(/\.continueId\b/.test(source), false, 'continueId 的第二种语义（插话）留在 WorkService.spawnSubagent');
  assert.equal(/subagentSteerRequestId|subagent-steer:/.test(source), false, '本模块不发插话');
});

// ------------------------------------------------------------------ 工单：open

test('工单 open：建工单会话 + queued→running（不写 deadline_at，事件 0 条）+ inbound 卡 + 进 run', async () => {
  const h = harness();

  await h.runPhase('open');

  assert.deepEqual(h.created, [
    { botId: 'pi-bot-2', workId: ASSIGNMENT_ID, kind: 'assignment', title: '写个报表', runtimeTaskId: 9001 },
  ]);
  assert.deepEqual(h.dmEnsured, ['pi-bot-2'], '执行方 dm 由 ensureDm 给，不读行上的目标');

  const row = h.row();
  assert.equal(row.status, 'running');
  assert.equal(row.session_conversation_id, ASSIGNMENT_CID);
  assert.equal(row.runtime_task_id, '9001');
  assert.equal(row.started_at, T0, 'started_at 与 checkpoint 的 startedAt 是同一绝对时刻');
  assert.equal(row.deadline_at, null, '这套钟不读 deadline_at：写了就是假的截止时间');
  assert.deepEqual(h.events(), [], 'queued→running 不写事件（账本 §2.2）');
  assert.deepEqual(h.boardStarted, [ASSIGNMENT_ID], '翻成 running 之后喊一声：SSE 靠它推给窗口（D187）');

  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'run',
        sessionConversationId: ASSIGNMENT_CID,
        dmConversationId: DM_CID,
        startedAt: T0,
        failureReason: '',
      },
    },
  ]);

  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].requestId, `task-card:${ASSIGNMENT_ID}:open`, '与 assignment.ts 那张卡同一个 id');
  assert.equal(h.submissions[0].type, 'write', 'display-only：不叫醒执行方 dm');
  assert.equal((h.submissions[0].entry as { kind?: string }).kind, 'app.task-card');
  assert.equal(h.started.length, 0, '工单不写 routine 的四列（stampOpenColumns 只给 routine 用）');
});

test('工单 open 重放：apply 命中 0 行但行已是 running → 当成功，仍进 run（不建第二行）', async () => {
  const h = harness({ row: { status: 'running' } });

  await h.runPhase('open');

  assert.equal(h.applied.length, 1);
  assert.equal(h.applied[0].from, 'queued');
  assert.equal(h.applied[0].to, 'running');
  assert.equal(rowCount(h.db), 1, '不插第二行');
  assert.deepEqual(h.boardStarted, [ASSIGNMENT_ID], '重放也照发：上一次推送可能落在断线里（幂等：客户端按 id 合并）');
  assert.equal(h.commits.length, 1, '死在 apply 与 commit 之间：重放补上 run');
  assert.equal((h.commits[0].checkpoint as Record<string, unknown>).phase, 'run');
});

test('工单 open：行已被取消就抛错，不进 run（不让一张取消的工单跑起来）', async () => {
  const h = harness({ row: { status: 'cancelled', completed_at: T0 } });

  await assert.rejects(() => h.runPhase('open'), /没有从 queued 进 running/);
  assert.deepEqual(h.commits, [], '没有进 run');
  assert.equal(rowCount(h.db), 1);
});

// ------------------------------------------------------------------ 工单：run

test('工单 run：spec 用 assign:<id>、注册/清理 driver、waitBounded 按 startedAt 算剩余墙钟', async () => {
  // 起点在 10 分钟前：工单的 `waitBounded` 读 checkpoint.startedAt 与 runtime.now()，所以剩余 5 分钟。
  const startedAt = T0 - 10 * 60_000;
  const h = harness({ answer: '报表如下', settled: { status: 'done', answer: 42 } });

  await h.runPhase('run', runCheckpoint({ startedAt }));

  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].requestId, assignRequestId(ASSIGNMENT_ID));
  assert.match(String(h.submissions[0].content), /把报表写出来/);
  const entry = h.submissions[0].entry as { kind?: string; data?: Record<string, unknown> };
  assert.equal(entry.kind, 'app.bot-message');
  assert.equal(entry.data?.direction, 'request');
  assert.equal(entry.data?.taskId, ASSIGNMENT_ID);

  assert.deepEqual(h.drivers, [
    { conversationId: ASSIGNMENT_CID, workId: ASSIGNMENT_ID, registered: true },
    { conversationId: ASSIGNMENT_CID, workId: ASSIGNMENT_ID, registered: false },
  ]);
  assert.deepEqual(
    h.timers,
    [TIMEOUT_MS - 10 * 60_000],
    '复用 assignment.ts 的 waitBounded：按 checkpoint.startedAt 算剩余时间',
  );

  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: ASSIGNMENT_CID,
        dmConversationId: DM_CID,
        status: 'completed',
        result: '报表如下',
        error: '',
        failureReason: '',
      },
    },
  ]);
});

test('工单 run：结算时会话还忙 → 进 drain，原因随 checkpoint 带走（不丢 turn_limit）', async () => {
  const h = harness({
    busy: true,
    maxTurns: 2,
    settled: { status: 'unanswered', reason: 'turn_limit', detail: '3 turns' },
  });

  await h.runPhase('run', runCheckpoint());

  assert.deepEqual(h.slept, [
    {
      until: T0 + WORK_DRAIN_POLL_MS,
      checkpoint: {
        phase: 'drain',
        sessionConversationId: ASSIGNMENT_CID,
        dmConversationId: DM_CID,
        startedAt: T0,
        failureReason: 'turn_limit',
        turns: 3,
        maxTurns: 2,
      },
    },
  ]);
  assert.deepEqual(h.commits, [], '进 drain 是一次 sleep（checkpoint 随 sleep 落盘），不是 commit');
  assert.equal(h.submissions.length, 1, 'drain 不重新 submit spec');
});

test('工单 run：本轮被 interrupt 打断（unanswered/aborted 或 reset）即使会话暂时空闲也进 drain，不直接判 failed', async () => {
  for (const reason of ['aborted', 'reset']) {
    const h = harness({
      busy: false,
      answer: '新轮结论',
      settled: { status: 'unanswered', reason },
    });

    await h.runPhase('run', runCheckpoint());

    assert.deepEqual(h.slept, [
      {
        until: T0 + WORK_DRAIN_POLL_MS,
        checkpoint: {
          phase: 'drain',
          sessionConversationId: ASSIGNMENT_CID,
          dmConversationId: DM_CID,
          startedAt: T0,
          failureReason: '',
        },
      },
    ]);
    assert.deepEqual(h.commits, [], `${reason}：不在 run 相位直接写终态`);
  }
});

// ------------------------------------------------------------------ 工单：drain

test('工单 drain：会话还忙就原样睡（checkpoint 一个字不改、不重新 submit）', async () => {
  const checkpoint = drainCheckpoint({ failureReason: 'turn_limit', turns: 3, maxTurns: 2 });
  const h = harness({ busy: true, answer: '半句话' });

  await h.runPhase('drain', checkpoint);

  assert.deepEqual(h.slept, [{ until: T0 + WORK_DRAIN_POLL_MS, checkpoint }]);
  assert.equal(h.slept[0].checkpoint.failureReason, 'turn_limit', 'A3：checkpoint 带同一个 failureReason');
  assert.deepEqual(h.commits, [], '睡一片不 commit');
  assert.deepEqual(h.submissions, [], '没有第二次 spec submit');
});

test('工单 drain：撞轮次上限但吐了半句 → failed + turn_limit，不是 completed（A2 / D146）', async () => {
  const h = harness({ busy: false, answer: '半句话' });

  await h.runPhase('drain', drainCheckpoint({ failureReason: 'turn_limit', turns: 3, maxTurns: 2 }));

  const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(checkpoint.phase, 'report');
  assert.equal(checkpoint.status, 'failed', '命名的失败优先于「有没有助手文本」');
  assert.equal(checkpoint.failureReason, 'turn_limit');
  assert.equal(checkpoint.turns, 3);
  assert.equal(checkpoint.maxTurns, 2);
  assert.equal(checkpoint.result, '半句话', '正文仍是这一轮的正文');
  assert.equal(checkpoint.error, failureCopy({ failureReason: 'turn_limit', turns: 3, maxTurns: 2 })?.error);
});

test('工单 drain：没有命名失败且无助手条目 → failed（兜底文案）；空收尾先自动续一次，续过仍空 → 模型没有给出最终答复', async () => {
  const none = harness({ busy: false, entries: [] });
  await none.runPhase('drain', drainCheckpoint());
  const noneCp = none.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(noneCp.status, 'failed');
  assert.equal(noneCp.error, '运行未产出结果');
  assert.equal(noneCp.result, '');

  const first = harness({ busy: false, answer: '' });
  await first.runPhase('drain', drainCheckpoint());
  const firstCp = first.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(firstCp.phase, 'run');
  assert.equal(firstCp.emptyAutoContinued, true);
  assert.equal(firstCp.emptyContinueAfterEntryId, 1);

  const second = harness({
    busy: false,
    entries: [{ id: 2, model: [{ role: 'assistant', content: '' }] }],
  });
  await second.runPhase(
    'drain',
    drainCheckpoint({ emptyAutoContinued: true, emptyContinueAfterEntryId: 1 }),
  );
  const secondCp = second.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(secondCp.status, 'failed');
  assert.equal(secondCp.error, '模型没有给出最终答复');
  assert.equal(secondCp.result, '');
});

test('工单 drain：过点就停会话、按 timeout 进 report（不再等会话闲）', async () => {
  const h = harness({ busy: true, answer: '晚到的正文' });
  const checkpoint = drainCheckpoint({ startedAt: T0 - 20 * 60_000 });

  await h.runPhase('drain', checkpoint);

  assert.deepEqual(h.aborted, [ASSIGNMENT_CID]);
  const report = h.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(report.status, 'timeout');
  assert.equal(report.result, '');
  assert.equal(report.error, '任务执行超时');
  assert.deepEqual(h.slept, []);
});

// ------------------------------------------------------------------ 工单：report

test('工单 report：apply(running→failed) 带 failureReason，交付走 terminal，不碰 routine 口', async () => {
  const h = harness({
    row: { status: 'running', session_conversation_id: ASSIGNMENT_CID, runtime_task_id: '9001', started_at: T0 },
  });
  const checkpoint = {
    phase: 'report',
    workerConversationId: ASSIGNMENT_CID,
    dmConversationId: DM_CID,
    status: 'failed',
    result: '半句话',
    error: failureCopy({ failureReason: 'turn_limit', turns: 3, maxTurns: 2 })?.error,
    failureReason: 'turn_limit',
    turns: 3,
    maxTurns: 2,
  };

  await h.runPhase('report', checkpoint);

  assert.deepEqual(h.applied, [
    {
      workId: ASSIGNMENT_ID,
      from: 'running',
      to: 'failed',
      now: T0,
      error: checkpoint.error,
      failureReason: 'turn_limit',
    },
  ]);
  const row = h.row();
  assert.equal(row.status, 'failed');
  assert.equal(row.failure_reason, 'turn_limit');
  assert.deepEqual(h.events(), ['terminal:failed']);

  assert.deepEqual(h.delivered, [
    {
      port: 'terminal',
      delivery: {
        workId: ASSIGNMENT_ID,
        kind: 'assignment',
        botId: 'pi-bot-2',
        title: '写个报表',
        workerConversationId: ASSIGNMENT_CID,
        status: 'failed',
        result: '半句话',
        error: checkpoint.error,
        fromBotId: 'pi-bot-pm',
        originConversationId: 'dm-pm',
        dmConversationId: DM_CID,
        failureReason: 'turn_limit',
        turns: 3,
        maxTurns: 2,
      } satisfies WorkDelivery,
    },
  ]);
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'failed' } } },
  ]);
});

test('工单 report：终态写两次幂等——第二次命中 0 行、停在同一行，仍再交付一次（去重靠 requestId）', async () => {
  const h = harness({ row: { status: 'running', session_conversation_id: ASSIGNMENT_CID, started_at: T0 } });
  const checkpoint = {
    phase: 'report',
    workerConversationId: ASSIGNMENT_CID,
    dmConversationId: DM_CID,
    status: 'completed',
    result: '报表如下',
    error: '',
    failureReason: '',
  };

  await h.runPhase('report', checkpoint);
  await h.runPhase('report', checkpoint);

  assert.equal(h.applied.length, 2, '第二次仍问写口要一次 CAS');
  assert.equal(h.row().status, 'completed');
  assert.deepEqual(h.events(), ['terminal:completed'], '事件仍只有一条，行没被改第二次');
  assert.equal(h.delivered.length, 2, '交付由 H4 的 requestId 去重（D42），不是这里的状态机');
});

test('工单 report：别的终态抢先（取消）→ 不交付，任务仍收尾', async () => {
  const h = harness({ row: { status: 'cancelled', completed_at: T0 } });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: ASSIGNMENT_CID,
    dmConversationId: DM_CID,
    status: 'completed',
    result: '报表如下',
    error: '',
  });

  assert.deepEqual(h.delivered, []);
  assert.equal(h.commits.at(-1)?.status, 'terminal');
});

test('工单 report：交付抛错不吞——这一次失败（可重试），不写 harness terminal', async () => {
  const h = harness({
    row: { status: 'running', started_at: T0 },
    deliveryThrows: 'terminal',
  });

  await assert.rejects(
    () =>
      h.runPhase('report', {
        phase: 'report',
        workerConversationId: ASSIGNMENT_CID,
        dmConversationId: DM_CID,
        status: 'completed',
        result: '报表如下',
        error: '',
      }),
    /terminal 交付炸了/,
  );
  assert.deepEqual(h.commits, [], '没交付成功就不收尾：让 harness 重来');
});

// ------------------------------------------------------------------ 工单：abort

test('工单 abort：run 相位中点取消 → 中止工单会话 + running→cancelled + 取消回执', async () => {
  const h = harness({ row: { status: 'running', session_conversation_id: ASSIGNMENT_CID, started_at: T0 } });

  await h.runPhase('abort', runCheckpoint());

  assert.deepEqual(h.aborted, [ASSIGNMENT_CID], '会话级 abort，不带 { background: true }');
  assert.deepEqual(h.applied, [{ workId: ASSIGNMENT_ID, from: 'running', to: 'cancelled', now: T0 }]);
  const delivery = h.delivered[0].delivery;
  assert.equal(h.delivered[0].port, 'cancel');
  assert.equal(delivery.status, 'cancelled');
  assert.equal(delivery.originConversationId, 'dm-pm', '取消 note 回派单方');
  assert.equal(delivery.dmConversationId, DM_CID, '执行方 dm 也带着（回执副本）');
  assert.equal(h.commits.at(-1)?.status, 'terminal');
});

// ------------------------------------------------------------------ 续跑轮

test('续跑：failed + turn_limit 只被 claim 一次（resume_round +1、事件一条），initial 从 run 起', async () => {
  const h = harness({
    row: { status: 'failed', failure_reason: 'turn_limit', resume_round: 0, completed_at: T0 },
    answer: '继续之后的正文',
    settled: { status: 'done', answer: 7 },
  });

  const claim = (): WorkLedgerWrite => ({
    workId: ASSIGNMENT_ID,
    from: 'failed',
    to: 'running',
    now: T0 + 1,
    runtimeTaskId: '9002',
  });
  assert.equal(h.deps.apply(claim()).applied, true);
  assert.equal(h.deps.apply(claim()).applied, false, 'A5：第二次 0 行（双击不加两轮）');
  const row = h.row();
  assert.equal(row.status, 'running');
  assert.equal(row.resume_round, 1, 'resume_round 只 +1');
  assert.equal(row.failure_reason, 'turn_limit', 'reason 保持，留给下一轮 report 覆盖');
  assert.deepEqual(h.events(), ['continue:1'], '事件只有 continue:<n> 一条');

  // 续跑轮直接从 run 起：**没有** open，所以 stampOpenColumns 一次都不写。
  const resumeInput = {
    ...assignmentInput(),
    resume: true,
    round: 1,
    sessionConversationId: ASSIGNMENT_CID,
    dmConversationId: DM_CID,
  };
  const checkpoint = h.task.definition.initial(resumeInput as never) as Record<string, unknown>;
  await h.runPhase('run', checkpoint, resumeInput);
  assert.equal(h.started.length, 0, 'stampOpenColumns 只由首轮的 open 写一次');

  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].type, 'continue');
  assert.equal(h.submissions[0].requestId, taskContinueRequestId(ASSIGNMENT_ID, 1), '与 continueTask 交的同一个 id');
});

test('续跑：run 重放用同一个 requestId 再交一次，底座只回那一次提交（A6）', async () => {
  const h = harness({
    row: { status: 'failed', failure_reason: 'turn_limit', resume_round: 0, completed_at: T0 },
    answer: '继续之后的正文',
    settled: { status: 'done', answer: 7 },
  });
  h.deps.apply({ workId: ASSIGNMENT_ID, from: 'failed', to: 'running', now: T0 + 1 });
  const resumeInput = {
    ...assignmentInput(),
    resume: true,
    round: 1,
    sessionConversationId: ASSIGNMENT_CID,
    dmConversationId: DM_CID,
  };
  const checkpoint = h.task.definition.initial(resumeInput as never) as Record<string, unknown>;

  await h.runPhase('run', checkpoint, resumeInput);
  await h.runPhase('run', checkpoint, resumeInput);

  const continues = h.submissions.filter((draft) => draft.type === 'continue');
  assert.equal(continues.length, 2, '两次都问了底座');
  assert.deepEqual(
    continues.map((draft) => draft.requestId),
    [taskContinueRequestId(ASSIGNMENT_ID, 1), taskContinueRequestId(ASSIGNMENT_ID, 1)],
    '同一个 requestId：底座交回同一次提交（D42）',
  );
  assert.equal(h.liveSubmissions.size, 1, '假 ledger 里 type:continue 只有一条');
});

// ------------------------------------------------------------------ 分身

test('分身 open：建分身会话 + queued→running + 进 run（没有 dm，也没有 inbound 卡）', async () => {
  const h = harness({ input: subagentInput() });

  await h.runPhase('open');

  assert.deepEqual(h.created, [{ botId: 'pi-bot-2', workId: SUBAGENT_ID, kind: 'subagent', title: '查一下', runtimeTaskId: 9001 }]);
  assert.deepEqual(h.dmEnsured, [], '分身不碰 dm');
  assert.deepEqual(h.submissions, [], '分身没有 inbound 卡');
  const row = h.row();
  assert.equal(row.status, 'running');
  assert.equal(row.session_conversation_id, SUBAGENT_CID);
  assert.equal(row.runtime_task_id, '9001');
  assert.deepEqual(h.commits, [
    { status: 'running', checkpoint: { phase: 'run', sessionConversationId: SUBAGENT_CID, startedAt: T0 } },
  ]);
});

test('分身 open（续用轮）：reusedConversationId 存在 → 复用会话，不建新的（第一种语义）', async () => {
  const h = harness({ input: { ...subagentInput(), reusedConversationId: SUBAGENT_REUSED_CID } });

  await h.runPhase('open');

  assert.deepEqual(h.created, [], '续用轮绝不 createWorker');
  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: { phase: 'run', sessionConversationId: SUBAGENT_REUSED_CID, startedAt: T0, afterEntryId: 1 },
    },
  ]);
  assert.deepEqual(
    h.applied.map((change) => [change.from, change.to]),
    [['queued', 'running']],
    '补一次 queued→running：行可能还没被 startSubagent 翻成 running',
  );
  assert.equal(h.row().status, 'running');
});

test('分身 open（续用轮，会话不在了）：不建会话、行变 failed，重放也不改成 cancelled（A4）', async () => {
  const h = harness({
    input: { ...subagentInput(), reusedConversationId: SUBAGENT_REUSED_CID },
    missing: [SUBAGENT_REUSED_CID],
  });

  await assert.rejects(() => h.runPhase('open'), /分身会话已经不在了/);
  assert.deepEqual(h.created, [], '为了补会话再 createWorker 是明令禁止的');
  const row = h.row();
  assert.equal(row.status, 'failed');
  assert.equal(row.error, '会话已经不在了');
  assert.deepEqual(h.events(), ['open-failed']);

  // 重放走同一条失败：CAS 0 行、行仍是 failed。
  await assert.rejects(() => h.runPhase('open'), /分身会话已经不在了/);
  assert.equal(h.row().status, 'failed', '不把 failed 改成别的状态');
  assert.equal(rowCount(h.db), 1);

  // 之后的 abort 也不覆盖：行已是终态，取消回执不发。
  await h.runPhase('abort', { phase: 'run', sessionConversationId: SUBAGENT_REUSED_CID, startedAt: T0 });
  assert.equal(h.row().status, 'failed');
  assert.deepEqual(h.delivered, []);
});

test('分身 run：spec 用 subagent:<runId>、不注册 driver、墙钟从这一轮的 startedAt 算', async () => {
  // `subagent.ts` 的 `waitBounded` 读的是 `runtime.now()`（这里注入时钟是 T0），所以起点相对 T0 取 5 分钟前。
  const startedAt = T0 - 5 * 60_000;
  const h = harness({ input: subagentInput(), answer: '日志没问题', settled: { status: 'done', answer: 1 } });

  await h.runPhase('run', subagentRunCheckpoint({ startedAt }));

  assert.equal(h.submissions.length, 1);
  assert.equal(h.submissions[0].requestId, subagentSpecRequestId(SUBAGENT_ID));
  assert.match(String(h.submissions[0].content), /查一下日志/);
  assert.deepEqual(h.drivers, [], '分身不注册 driver（message_task 到不了它）');
  assert.deepEqual(
    h.timers,
    [TIMEOUT_MS - 5 * 60_000],
    '复用 subagent.ts 的 waitBounded：按 runtime.now() 与 startedAt 算剩余时间',
  );

  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: SUBAGENT_CID,
        status: 'completed',
        result: '日志没问题',
        error: '',
      },
    },
  ]);
});

test('分身 run：本轮被 interrupt 打断（unanswered/aborted 或 reset）即使会话暂时空闲也进 drain，不直接判「没有产出文本」', async () => {
  for (const reason of ['aborted', 'reset']) {
    const h = harness({
      input: subagentInput(),
      busy: false,
      answer: '新轮结论',
      settled: { status: 'unanswered', reason },
    });

    await h.runPhase('run', subagentRunCheckpoint());

    assert.deepEqual(h.slept, [
      {
        until: T0 + WORK_DRAIN_POLL_MS,
        checkpoint: { phase: 'drain', sessionConversationId: SUBAGENT_CID, startedAt: T0 },
      },
    ]);
    assert.deepEqual(h.commits, [], `${reason}：不在 run 相位直接判 failed`);
  }
});

test('分身 drain：空收尾先自动续一次，续过仍空 → failed + 「模型没有给出最终答复」，不给分身发明 failureReason', async () => {
  const first = harness({ input: subagentInput(), busy: false, answer: '' });
  await first.runPhase('drain', { phase: 'drain', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  const firstCp = first.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(firstCp.phase, 'run');
  assert.equal(firstCp.emptyAutoContinued, true);
  assert.equal(firstCp.emptyContinueAfterEntryId, 1);

  const second = harness({
    input: subagentInput(),
    busy: false,
    entries: [{ id: 2, model: [{ role: 'assistant', content: '' }] }],
  });
  await second.runPhase('drain', {
    phase: 'drain',
    sessionConversationId: SUBAGENT_CID,
    startedAt: T0,
    emptyAutoContinued: true,
    emptyContinueAfterEntryId: 1,
  });
  const checkpoint = second.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(checkpoint.phase, 'report');
  assert.equal(checkpoint.status, 'failed');
  assert.equal(checkpoint.result, '');
  assert.equal(checkpoint.error, '模型没有给出最终答复');
  assert.equal('failureReason' in checkpoint, false, '分身没有命名失败这一说');

  const ok = harness({ input: subagentInput(), busy: true, answer: '有结论' });
  const drain = { phase: 'drain', sessionConversationId: SUBAGENT_CID, startedAt: T0 };
  await ok.runPhase('drain', drain);
  assert.deepEqual(ok.slept, [{ until: T0 + WORK_DRAIN_POLL_MS, checkpoint: drain }], '还忙就原样睡');
});

test('分身 report：apply(running→completed) + terminal 回执（父会话随 delivery 带过去）', async () => {
  const h = harness({
    input: subagentInput(),
    row: { status: 'running', session_conversation_id: SUBAGENT_CID, started_at: T0 },
  });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: SUBAGENT_CID,
    status: 'completed',
    result: '日志没问题',
    error: '',
  });

  assert.equal(h.row().status, 'completed');
  assert.deepEqual(h.events(), ['terminal:completed']);
  assert.deepEqual(h.delivered, [
    {
      port: 'terminal',
      delivery: {
        workId: SUBAGENT_ID,
        kind: 'subagent',
        botId: 'pi-bot-2',
        title: '查一下',
        workerConversationId: SUBAGENT_CID,
        status: 'completed',
        result: '日志没问题',
        error: '',
        parentConversationId: PARENT_CID,
      } satisfies WorkDelivery,
    },
  ]);
});

test('continueId 的第二种语义不在这里：没有插话入口、没有 steer 提交（第一种语义才有 reusedConversationId）', async () => {
  const h = harness({
    input: { ...subagentInput(), reusedConversationId: SUBAGENT_REUSED_CID },
    answer: '有结论',
    settled: { status: 'done', answer: 1 },
  });

  await h.runPhase('open');
  await h.runPhase('run', { phase: 'run', sessionConversationId: SUBAGENT_REUSED_CID, startedAt: T0 });
  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: SUBAGENT_REUSED_CID,
    status: 'completed',
    result: '有结论',
    error: '',
  });

  const requestIds = h.submissions.map((draft) => String(draft.requestId));
  assert.deepEqual(requestIds, [subagentSpecRequestId(SUBAGENT_ID)], '整轮只有 spec 一条提交');
  assert.equal(requestIds.some((id) => id.startsWith('subagent-steer:')), false, '插话是 spawnSubagent 的事');
  assert.equal(h.liveSubmissions.size, 1);
});

test('分身 run（ACP）：runAcpSubagent 返回 cancelled 且 ctx.abortSignal 未中止 → 进 report(cancelled)，不直接 return', async () => {
  const h = harness({
    input: subagentInput(),
    row: { status: 'running', session_conversation_id: SUBAGENT_CID, started_at: T0 },
  });
  h.deps.isAcpBot = () => true;
  h.deps.runAcpSubagent = async () => ({ status: 'cancelled', text: '中途进度拼起来' });

  await h.runPhase('run', subagentRunCheckpoint());

  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: SUBAGENT_CID,
        status: 'cancelled',
        result: '',
        error: '',
      },
    },
  ]);
  assert.deepEqual(h.slept, []);
});

test('分身 run（ACP）：ctx.abortSignal 已中止时仍直接 return，交由 abortPhase / harness close 收尾', async () => {
  const h = harness({
    input: subagentInput(),
    row: { status: 'running', session_conversation_id: SUBAGENT_CID, started_at: T0 },
  });
  h.deps.isAcpBot = () => true;
  const controller = new AbortController();
  h.deps.runAcpSubagent = async () => {
    controller.abort();
    return { status: 'cancelled', text: '中途进度' };
  };
  const abortedCtx = { ...ctx, abortSignal: controller.signal };
  const runner = (h.task.definition.phases as Record<string, unknown>).run as (
    subject: unknown,
    runtime: unknown,
    context: unknown,
  ) => Promise<void>;
  await runner(
    { input: h.input, state: { phase: 'run', checkpoint: subagentRunCheckpoint() } },
    {
      taskId: 9001,
      now: () => h.clock.now,
      signal: controller.signal,
      commit: async (change: (tx: unknown) => unknown) => {
        const next = await change({ submissionByRequest: async () => undefined });
        if (next !== undefined) h.commits.push(next as never);
      },
      sleepUntil: async (until: number, checkpoint: Record<string, unknown>) => {
        h.slept.push({ until, checkpoint });
      },
      setTimer: () => () => undefined,
      conversation: async () => ({
        submit: async () => ({ id: 'w-1', wait: async () => ({ status: 'done' }), abort: async () => 'aborted' }),
        abort: async () => undefined,
      }),
    },
    abortedCtx,
  );

  assert.deepEqual(h.commits, []);
  assert.deepEqual(h.slept, []);
});

test('分身 report（cancelled）：apply(running→cancelled) 且走 delivery.cancel，不发完成/失败回执', async () => {
  const h = harness({
    input: subagentInput(),
    row: { status: 'running', session_conversation_id: SUBAGENT_CID, started_at: T0 },
  });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: SUBAGENT_CID,
    status: 'cancelled',
    result: '',
    error: '',
  });

  assert.equal(h.row().status, 'cancelled');
  assert.equal(h.row().result, '');
  assert.deepEqual(h.events(), ['cancel']);
  assert.deepEqual(h.delivered, [
    {
      port: 'cancel',
      delivery: {
        workId: SUBAGENT_ID,
        kind: 'subagent',
        botId: 'pi-bot-2',
        title: '查一下',
        workerConversationId: SUBAGENT_CID,
        status: 'cancelled',
        result: '',
        error: '',
        parentConversationId: PARENT_CID,
      } satisfies WorkDelivery,
    },
  ]);
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'cancelled' } } },
  ]);
});

test('真实 Harness：ACP 分身 run 遇外部 cancel 不 fault 且收尾 cancelled；任务级 abort 仍走 abortPhase', async () => {
  // 1) 外部 cancel（ctx.abortSignal 未中止，runAcpSubagent 返回 cancelled）
  {
    const db = freshDb();
    seed(db, { id: SUBAGENT_ID, kind: 'subagent', title: '查一下', status: 'queued' });
    const delivered: Array<{ port: string; status: string; result: string }> = [];
    let workerCid = '';
    const registry = createRegistry();
    const storage = new MemoryStorage();
    const durable = await Harness.open(
      storage,
      { models: () => ({}) as never, registry },
      ctx,
    );
    try {
      const parent = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
      const task = defineWorkTask({
        now: () => T0,
        apply: (change) => applyWorkStatus(db, change),
        stampOpenColumns: () => undefined,
        createWorker: async () => {
          const worker = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
          workerCid = String(worker.id);
          return { conversationId: workerCid };
        },
        abortWorker: async () => undefined,
        transcript: async () => [],
        session: {
          conversationBusy: async () => false,
          conversationById: async (id) => (await durable.conversation(conversationIdOf(id), ctx)) ?? undefined,
        },
        isAcpBot: () => true,
        runAcpSubagent: async () => ({ status: 'cancelled', text: '中途进度甲中途进度乙' }),
        delivery: {
          routine: async (d) => {
            delivered.push({ port: 'routine', status: d.status, result: d.result });
          },
          terminal: async (d) => {
            delivered.push({ port: 'terminal', status: d.status, result: d.result });
          },
          cancel: async (d) => {
            delivered.push({ port: 'cancel', status: d.status, result: d.result });
          },
        },
      });
      registry.install({ name: 'test-work-cancel', tasks: [task] } as never);
      const taskId = await durable.commit(
        async (tx) =>
          await tx.createTask(
            task,
            { ...subagentInput(), parentConversationId: String(parent.id) } as never,
            { ownership: { kind: 'conversation' }, conversationId: parent.id, background: true },
          ),
        ctx,
      );
      const settled = await durable.waitForTask(taskId, ctx);
      assert.equal(settled.state.outcome.status, 'completed');
      if (settled.state.outcome.status !== 'completed') throw new Error('unreachable');
      assert.deepEqual(settled.state.outcome.result, { status: 'cancelled' });
      assert.equal(rowOf(db, SUBAGENT_ID).status, 'cancelled');
      assert.equal(rowOf(db, SUBAGENT_ID).result, '');
      assert.deepEqual(delivered, [{ port: 'cancel', status: 'cancelled', result: '' }]);
      assert.deepEqual(eventKeys(db), ['cancel']);
    } finally {
      await durable.close(ctx);
      db.close();
    }
  }

  // 2) 任务级 abort（handle.abort → ctx.abortSignal 中止）仍走 abortPhase
  {
    const db = freshDb();
    seed(db, { id: SUBAGENT_ID, kind: 'subagent', title: '查一下', status: 'queued' });
    const delivered: Array<{ port: string; status: string; result: string }> = [];
    let abortWorkerCalls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const registry = createRegistry();
    const storage = new MemoryStorage();
    const durable = await Harness.open(
      storage,
      { models: () => ({}) as never, registry },
      ctx,
    );
    try {
      const parent = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
      const task = defineWorkTask({
        now: () => T0,
        apply: (change) => applyWorkStatus(db, change),
        stampOpenColumns: () => undefined,
        createWorker: async () => {
          const worker = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
          return { conversationId: String(worker.id) };
        },
        abortWorker: async () => {
          abortWorkerCalls += 1;
        },
        transcript: async () => [],
        session: {
          conversationBusy: async () => false,
          conversationById: async (id) => (await durable.conversation(conversationIdOf(id), ctx)) ?? undefined,
        },
        isAcpBot: () => true,
        runAcpSubagent: async ({ signal }) => {
          markStarted();
          return await new Promise((resolve) => {
            signal?.addEventListener(
              'abort',
              () => resolve({ status: 'cancelled', text: '被任务级中止' }),
              { once: true },
            );
          });
        },
        delivery: {
          routine: async (d) => {
            delivered.push({ port: 'routine', status: d.status, result: d.result });
          },
          terminal: async (d) => {
            delivered.push({ port: 'terminal', status: d.status, result: d.result });
          },
          cancel: async (d) => {
            delivered.push({ port: 'cancel', status: d.status, result: d.result });
          },
        },
      });
      registry.install({ name: 'test-work-abort', tasks: [task] } as never);
      const taskId = await durable.commit(
        async (tx) =>
          await tx.createTask(
            task,
            { ...subagentInput(), parentConversationId: String(parent.id) } as never,
            { ownership: { kind: 'conversation' }, conversationId: parent.id, background: true },
          ),
        ctx,
      );
      durable.resume();
      await started;
      await durable.abortTask(taskId, ctx);
      const settled = await durable.waitForTask(taskId, ctx);
      assert.equal(settled.state.outcome.status, 'aborted');
      assert.equal(abortWorkerCalls, 1);
      assert.equal(rowOf(db, SUBAGENT_ID).status, 'cancelled');
      assert.equal(rowOf(db, SUBAGENT_ID).result, '');
      assert.deepEqual(delivered, [{ port: 'cancel', status: 'cancelled', result: '' }]);
      assert.deepEqual(eventKeys(db), ['cancel']);
    } finally {
      await durable.close(ctx);
      db.close();
    }
  }
});

test('工单 run（ACP）：runAcpAssignment 返回 cancelled 且 ctx.abortSignal 未中止 → 进 report(cancelled)，不直接 return', async () => {
  const h = harness({
    input: assignmentInput(),
    row: { status: 'running', session_conversation_id: ASSIGNMENT_CID, started_at: T0 },
  });
  h.deps.isAcpBot = () => true;
  h.deps.runAcpAssignment = async () => ({ status: 'cancelled', text: '中途工单输出' });

  await h.runPhase('run', runCheckpoint());

  assert.deepEqual(h.commits, [
    {
      status: 'running',
      checkpoint: {
        phase: 'report',
        workerConversationId: ASSIGNMENT_CID,
        dmConversationId: DM_CID,
        status: 'cancelled',
        result: '',
        error: '',
        failureReason: '',
      },
    },
  ]);
  assert.deepEqual(h.slept, []);
});

test('工单 run（ACP）：ctx.abortSignal 已中止时仍直接 return，交由 abortPhase / harness close 收尾', async () => {
  const h = harness({
    input: assignmentInput(),
    row: { status: 'running', session_conversation_id: ASSIGNMENT_CID, started_at: T0 },
  });
  h.deps.isAcpBot = () => true;
  const controller = new AbortController();
  h.deps.runAcpAssignment = async () => {
    controller.abort();
    return { status: 'cancelled', text: '中途工单输出' };
  };
  const abortedCtx = { ...ctx, abortSignal: controller.signal };
  const runner = (h.task.definition.phases as Record<string, unknown>).run as (
    subject: unknown,
    runtime: unknown,
    context: unknown,
  ) => Promise<void>;
  await runner(
    { input: h.input, state: { phase: 'run', checkpoint: runCheckpoint() } },
    {
      taskId: 9001,
      now: () => h.clock.now,
      signal: controller.signal,
      commit: async (change: (tx: unknown) => unknown) => {
        const next = await change({ submissionByRequest: async () => undefined });
        if (next !== undefined) h.commits.push(next as never);
      },
      sleepUntil: async (until: number, checkpoint: Record<string, unknown>) => {
        h.slept.push({ until, checkpoint });
      },
      setTimer: () => () => undefined,
      conversation: async () => ({
        submit: async () => ({ id: 'w-1', wait: async () => ({ status: 'done' }), abort: async () => 'aborted' }),
        abort: async () => undefined,
      }),
    },
    abortedCtx,
  );

  assert.deepEqual(h.commits, []);
  assert.deepEqual(h.slept, []);
});

test('工单 report（cancelled）：apply(running→cancelled) 且走 delivery.cancel，不发完成/失败回执', async () => {
  const h = harness({
    input: assignmentInput(),
    row: { status: 'running', session_conversation_id: ASSIGNMENT_CID, started_at: T0 },
  });

  await h.runPhase('report', {
    phase: 'report',
    workerConversationId: ASSIGNMENT_CID,
    dmConversationId: DM_CID,
    status: 'cancelled',
    result: '',
    error: '',
  });

  assert.equal(h.row().status, 'cancelled');
  assert.equal(h.row().result, '');
  assert.deepEqual(h.events(), ['cancel']);
  assert.deepEqual(h.delivered, [
    {
      port: 'cancel',
      delivery: {
        workId: ASSIGNMENT_ID,
        kind: 'assignment',
        botId: 'pi-bot-2',
        title: '写个报表',
        workerConversationId: ASSIGNMENT_CID,
        dmConversationId: DM_CID,
        status: 'cancelled',
        result: '',
        error: '',
        fromBotId: 'pi-bot-pm',
        originConversationId: 'dm-pm',
      } satisfies WorkDelivery,
    },
  ]);
  assert.deepEqual(h.commits, [
    { status: 'terminal', outcome: { status: 'completed', result: { status: 'cancelled' } } },
  ]);
});

test('真实 Harness：ACP 工单 run 遇外部 cancel 不 fault 且收尾 cancelled；任务级 abort 仍走 abortPhase', async () => {
  // 1) 外部 cancel（ctx.abortSignal 未中止，runAcpAssignment 返回 cancelled）
  {
    const db = freshDb();
    seed(db, { id: ASSIGNMENT_ID, kind: 'assignment', title: '写个报表', status: 'queued' });
    const delivered: Array<{ port: string; status: string; result: string }> = [];
    const registry = createRegistry();
    const storage = new MemoryStorage();
    const durable = await Harness.open(
      storage,
      { models: () => ({}) as never, registry },
      ctx,
    );
    try {
      const parent = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
      const task = defineWorkTask({
        now: () => T0,
        apply: (change) => applyWorkStatus(db, change),
        stampOpenColumns: () => undefined,
        createWorker: async () => {
          const worker = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
          return { conversationId: String(worker.id) };
        },
        ensureDm: async () => ({ conversationId: DM_CID }),
        abortWorker: async () => undefined,
        transcript: async () => [],
        session: {
          conversationBusy: async () => false,
          conversationById: async (id) => (await durable.conversation(conversationIdOf(id), ctx)) ?? undefined,
        },
        isAcpBot: () => true,
        runAcpAssignment: async () => ({ status: 'cancelled', text: '中途工单甲乙' }),
        delivery: {
          routine: async (d) => {
            delivered.push({ port: 'routine', status: d.status, result: d.result });
          },
          terminal: async (d) => {
            delivered.push({ port: 'terminal', status: d.status, result: d.result });
          },
          cancel: async (d) => {
            delivered.push({ port: 'cancel', status: d.status, result: d.result });
          },
        },
      });
      registry.install({ name: 'test-work-assign-cancel', tasks: [task] } as never);
      const taskId = await durable.commit(
        async (tx) =>
          await tx.createTask(
            task,
            { ...assignmentInput(), originConversationId: String(parent.id) } as never,
            { ownership: { kind: 'conversation' }, conversationId: parent.id, background: true },
          ),
        ctx,
      );
      const settled = await durable.waitForTask(taskId, ctx);
      assert.equal(settled.state.outcome.status, 'completed');
      if (settled.state.outcome.status !== 'completed') throw new Error('unreachable');
      assert.deepEqual(settled.state.outcome.result, { status: 'cancelled' });
      assert.equal(rowOf(db, ASSIGNMENT_ID).status, 'cancelled');
      assert.equal(rowOf(db, ASSIGNMENT_ID).result, '');
      assert.deepEqual(delivered, [{ port: 'cancel', status: 'cancelled', result: '' }]);
      assert.deepEqual(eventKeys(db), ['cancel']);
    } finally {
      await durable.close(ctx);
      db.close();
    }
  }

  // 2) 任务级 abort（abortTask → ctx.abortSignal 中止）仍走 abortPhase
  {
    const db = freshDb();
    seed(db, { id: ASSIGNMENT_ID, kind: 'assignment', title: '写个报表', status: 'queued' });
    const delivered: Array<{ port: string; status: string; result: string }> = [];
    let abortWorkerCalls = 0;
    let markStarted!: () => void;
    const started = new Promise<void>((r) => {
      markStarted = r;
    });
    const registry = createRegistry();
    const storage = new MemoryStorage();
    const durable = await Harness.open(
      storage,
      { models: () => ({}) as never, registry },
      ctx,
    );
    try {
      const parent = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
      const task = defineWorkTask({
        now: () => T0,
        apply: (change) => applyWorkStatus(db, change),
        stampOpenColumns: () => undefined,
        createWorker: async () => {
          const worker = await durable.createConversation({ ownership: { kind: 'ownerless' } }, ctx);
          return { conversationId: String(worker.id) };
        },
        ensureDm: async () => ({ conversationId: DM_CID }),
        abortWorker: async () => {
          abortWorkerCalls += 1;
        },
        transcript: async () => [],
        session: {
          conversationBusy: async () => false,
          conversationById: async (id) => (await durable.conversation(conversationIdOf(id), ctx)) ?? undefined,
        },
        isAcpBot: () => true,
        runAcpAssignment: async ({ signal }) => {
          markStarted();
          return await new Promise((resolve) => {
            signal?.addEventListener(
              'abort',
              () => resolve({ status: 'cancelled', text: '被任务级中止' }),
              { once: true },
            );
          });
        },
        delivery: {
          routine: async (d) => {
            delivered.push({ port: 'routine', status: d.status, result: d.result });
          },
          terminal: async (d) => {
            delivered.push({ port: 'terminal', status: d.status, result: d.result });
          },
          cancel: async (d) => {
            delivered.push({ port: 'cancel', status: d.status, result: d.result });
          },
        },
      });
      registry.install({ name: 'test-work-assign-abort', tasks: [task] } as never);
      const taskId = await durable.commit(
        async (tx) =>
          await tx.createTask(
            task,
            { ...assignmentInput(), originConversationId: String(parent.id) } as never,
            { ownership: { kind: 'conversation' }, conversationId: parent.id, background: true },
          ),
        ctx,
      );
      durable.resume();
      await started;
      await durable.abortTask(taskId, ctx);
      const settled = await durable.waitForTask(taskId, ctx);
      assert.equal(settled.state.outcome.status, 'aborted');
      assert.equal(abortWorkerCalls, 1);
      assert.equal(rowOf(db, ASSIGNMENT_ID).status, 'cancelled');
      assert.equal(rowOf(db, ASSIGNMENT_ID).result, '');
      assert.deepEqual(delivered, [{ port: 'cancel', status: 'cancelled', result: '' }]);
      assert.deepEqual(eventKeys(db), ['cancel']);
    } finally {
      await durable.close(ctx);
      db.close();
    }
  }
});

test('session-probe：最新助手结果是 aborted / cancelled 时直接返回空，不向更旧条目回落；支持 after 下界', async () => {
  assert.equal(
    lastAssistantText([
      { role: 'assistant', content: [{ type: 'text', text: '半截' }], stopReason: 'aborted' },
    ]),
    '',
  );
  assert.equal(
    lastAssistantText([
      { role: 'assistant', content: [{ type: 'text', text: '已完成' }], stopReason: 'stop' },
      { role: 'assistant', content: [{ type: 'text', text: '中止半截' }], stopReason: 'aborted' },
    ]),
    '',
  );
  assert.equal(
    lastAssistantText([
      {
        role: 'assistant',
        content: [{ type: 'text', text: '我先查一下' }, { type: 'toolCall', id: 'tc1', name: 'bash', arguments: {} }],
        stopReason: 'toolUse',
      },
      { role: 'assistant', content: [{ type: 'text', text: '中止半截' }], stopReason: 'aborted' },
    ]),
    '',
  );
  assert.equal(lastAssistantText([{ role: 'assistant', content: '无stopReason' }]), '无stopReason');
  assert.equal(
    lastAssistantText([{ role: 'assistant', content: [{ type: 'text', text: 'end_turn文本' }], stopReason: 'end_turn' }]),
    'end_turn文本',
  );
  assert.equal(
    lastAssistantText([{ role: 'assistant', content: [{ type: 'text', text: 'length文本' }], stopReason: 'length' }]),
    'length文本',
  );

  assert.equal(
    entryAssistantText({ kind: 'app.acp-reply', data: { text: '取消前尾段', stopReason: 'cancelled' } } as never),
    '',
  );
  assert.equal(
    entryAssistantText({ kind: 'app.acp-reply', data: { text: '正常完成', stopReason: 'end_turn' } } as never),
    '正常完成',
  );
  assert.equal(
    entryAssistantText({ kind: 'app.acp-reply', data: { text: '正常无stopReason' } } as never),
    '正常无stopReason',
  );

  // transcript.ts 仍不给工具前中间段写 stopReason；但只要最新尾条带 stopReason:'cancelled'，
  // 倒序扫描立即返回空，不再回落到更旧的中间段（取消判定仍不得依赖 sessionAnswer）。
  const acpFlushedThenCancelled = await sessionAnswer(async () => ({
    items: [
      { id: 3, kind: 'app.acp-reply', data: { text: '取消前尾段', stopReason: 'cancelled' } },
      { id: 2, kind: 'app.acp-tool', data: {} },
      { id: 1, kind: 'app.acp-reply', data: { text: '工具前已落盘中间段' } },
    ] as never,
    next: undefined,
  }));
  assert.equal(acpFlushedThenCancelled, '');

  const abortedAfterCompleted = await sessionAnswer(async () => ({
    items: [
      { id: 3, model: [{ role: 'assistant', content: [{ type: 'text', text: '第2轮半截' }], stopReason: 'aborted' }] },
      { id: 2, model: [{ role: 'user', content: '继续' }] },
      { id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '第1轮结果' }], stopReason: 'stop' }] },
    ] as never,
    next: undefined,
  }));
  assert.equal(abortedAfterCompleted, '');

  const onlyAborted = await sessionAnswer(async () => ({
    items: [
      { id: 2, model: [{ role: 'assistant', content: [{ type: 'text', text: '半截' }], stopReason: 'aborted' }] },
      { id: 1, model: [{ role: 'user', content: '查日志' }] },
    ] as never,
    next: undefined,
  }));
  assert.equal(onlyAborted, '');

  const roundEntries = [
    { id: 2, model: [{ role: 'user', content: '续跑' }] },
    { id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '第1轮结果' }], stopReason: 'stop' }] },
  ] as never;
  assert.equal(await sessionAnswer(async () => ({ items: roundEntries, next: undefined }), 1 as never), '');
  assert.equal(await sessionAnswer(async () => ({ items: roundEntries, next: undefined }), 0 as never), '第1轮结果');
  assert.equal(await sessionAnswer(async () => ({ items: roundEntries, next: undefined })), '第1轮结果');

  const completedAfterOld = await sessionAnswer(async () => ({
    items: [
      { id: 3, model: [{ role: 'assistant', content: [{ type: 'text', text: '最后一段' }], stopReason: 'stop' }] },
      { id: 2, model: [{ role: 'assistant', content: [{ type: 'text', text: '上一段' }], stopReason: 'stop' }] },
    ] as never,
    next: undefined,
  }));
  assert.equal(completedAfterOld, '最后一段');

  // readFirstAssistantAnswer：exact answer 是 aborted / cancelled 时立即返回空，不再退回 readAscending 从头扫。
  let ascendingCalls = 0;
  const readAsc = async () => {
    ascendingCalls += 1;
    return [{ id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '旧文本' }], stopReason: 'stop' }] }] as never;
  };
  assert.equal(
    await readFirstAssistantAnswer(
      async () => [{ id: 5, model: [{ role: 'assistant', content: [{ type: 'text', text: '半截' }], stopReason: 'aborted' }] }] as never,
      readAsc,
      5 as never,
    ),
    '',
  );
  assert.equal(
    await readFirstAssistantAnswer(
      async () => [{ id: 5, kind: 'app.acp-reply', data: { text: '取消前尾段', stopReason: 'cancelled' } }] as never,
      readAsc,
      5 as never,
    ),
    '',
  );
  assert.equal(ascendingCalls, 0);
  assert.equal(
    await readFirstAssistantAnswer(
      async () => [{ id: 5, model: [{ role: 'assistant', content: [{ type: 'text', text: '  正常结果  ' }], stopReason: 'stop' }] }] as never,
      readAsc,
      5 as never,
    ),
    '正常结果',
  );
  assert.equal(await readFirstAssistantAnswer(async () => [], readAsc, undefined), '旧文本');
  assert.equal(ascendingCalls, 1);
});

test('分身 drain（原生）：abort/reset 后会话只有 stopReason:aborted 半截文本 → failed + 「分身没有产出文本」', async () => {
  for (const reason of ['aborted', 'reset']) {
    const h = harness({
      input: subagentInput(),
      busy: false,
      settled: { status: 'unanswered', reason },
      entries: [
        { id: 2, model: [{ role: 'assistant', content: [{ type: 'text', text: '查到一半……' }], stopReason: 'aborted' }] },
        { id: 1, model: [{ role: 'user', content: '查一下日志' }] },
      ],
    });
    await h.runPhase('run', subagentRunCheckpoint());
    assert.equal(h.slept.length, 1);
    await h.runPhase('drain', h.slept[0].checkpoint);

    const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
    assert.equal(checkpoint.phase, 'report', reason);
    assert.equal(checkpoint.status, 'failed', reason);
    assert.equal(checkpoint.result, '', reason);
    assert.equal(checkpoint.error, '分身没有产出文本', reason);
  }

  // 正常完成仍照常读到最后一段文本
  const ok = harness({
    input: subagentInput(),
    busy: false,
    entries: [
      { id: 3, model: [{ role: 'assistant', content: [{ type: 'text', text: '最终结论' }], stopReason: 'stop' }] },
      { id: 2, model: [{ role: 'assistant', content: [{ type: 'text', text: '过程说明' }], stopReason: 'stop' }] },
    ],
  });
  await ok.runPhase('drain', { phase: 'drain', sessionConversationId: SUBAGENT_CID, startedAt: T0 });
  const okCheckpoint = ok.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(okCheckpoint.status, 'completed');
  assert.equal(okCheckpoint.result, '最终结论');
  assert.equal(okCheckpoint.error, '');
});

test('工单 drain（原生）：abort/reset 后会话只有 stopReason:aborted 半截文本 → failed + 「运行未产出结果」', async () => {
  const h = harness({
    input: assignmentInput(),
    busy: false,
    settled: { status: 'unanswered', reason: 'aborted' },
    entries: [
      { id: 2, model: [{ role: 'assistant', content: [{ type: 'text', text: '写到一半的报表' }], stopReason: 'aborted' }] },
      { id: 1, model: [{ role: 'user', content: '把报表写出来' }] },
    ],
  });
  await h.runPhase('run', runCheckpoint());
  assert.equal(h.slept.length, 1);
  await h.runPhase('drain', h.slept[0].checkpoint);

  const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
  assert.equal(checkpoint.phase, 'report');
  assert.equal(checkpoint.status, 'failed');
  assert.equal(checkpoint.result, '');
  assert.equal(checkpoint.error, '运行未产出结果');
});

test('工单续跑第 2 轮 abort/drain：不得回落到第 1 轮文本（aborted 终条与 afterEntryId 双保险）', async () => {
  // 1) 第 2 轮中止写入 stopReason:aborted → drain 不得回落到第 1 轮文本
  {
    const entries: Array<Record<string, unknown>> = [
      { id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '第1轮已完成' }], stopReason: 'stop' }] },
    ];
    const h = harness({
      input: { ...assignmentInput(), resume: true, round: 1, sessionConversationId: ASSIGNMENT_CID },
      busy: false,
      settled: { status: 'unanswered', reason: 'aborted' },
      entries,
    });
    await h.runPhase('run', runCheckpoint());
    assert.equal(h.slept.length, 1);
    assert.equal(h.slept[0].checkpoint.afterEntryId, 1);
    entries.unshift(
      { id: 3, model: [{ role: 'assistant', content: [{ type: 'text', text: '第2轮半截' }], stopReason: 'aborted' }] },
      { id: 2, model: [{ role: 'user', content: '继续' }] },
    );
    await h.runPhase('drain', h.slept[0].checkpoint);

    const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
    assert.equal(checkpoint.phase, 'report');
    assert.equal(checkpoint.status, 'failed');
    assert.equal(checkpoint.result, '');
    assert.equal(checkpoint.error, '运行未产出结果');
  }

  // 2) 第 2 轮没有新的助手条目（如 abort/reset 后只留 user）→ afterEntryId 挡住第 1 轮文本
  {
    const entries: Array<Record<string, unknown>> = [
      { id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '第1轮已完成' }], stopReason: 'stop' }] },
    ];
    const h = harness({
      input: { ...assignmentInput(), resume: true, round: 1, sessionConversationId: ASSIGNMENT_CID },
      busy: false,
      settled: { status: 'unanswered', reason: 'aborted' },
      entries,
    });
    await h.runPhase('run', runCheckpoint());
    assert.equal(h.slept.length, 1);
    assert.equal(h.slept[0].checkpoint.afterEntryId, 1);
    entries.unshift({ id: 2, model: [{ role: 'user', content: '继续' }] });
    await h.runPhase('drain', h.slept[0].checkpoint);

    const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
    assert.equal(checkpoint.status, 'failed');
    assert.equal(checkpoint.result, '');
    assert.equal(checkpoint.error, '运行未产出结果');
  }

  // 3) 第 2 轮未进 drain 直接结算且无新助手条目 → settleAssignmentRun 传 after，不泄露第 1 轮文本
  {
    const h = harness({
      input: { ...assignmentInput(), resume: true, round: 1, sessionConversationId: ASSIGNMENT_CID },
      busy: false,
      settled: { status: 'done' },
      entries: [
        { id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '第1轮已完成' }], stopReason: 'stop' }] },
      ],
    });
    await h.runPhase('run', runCheckpoint());
    const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
    assert.equal(checkpoint.result, '');
  }

  // 4) 第 2 轮产出了新的完成条目（id > afterEntryId）→ 照常读到第 2 轮结果
  {
    const entries: Array<Record<string, unknown>> = [
      { id: 1, model: [{ role: 'assistant', content: [{ type: 'text', text: '第1轮已完成' }], stopReason: 'stop' }] },
    ];
    const h = harness({
      input: { ...assignmentInput(), resume: true, round: 1, sessionConversationId: ASSIGNMENT_CID },
      busy: false,
      settled: { status: 'unanswered', reason: 'aborted' },
      entries,
    });
    await h.runPhase('run', runCheckpoint());
    entries.unshift(
      { id: 3, model: [{ role: 'assistant', content: [{ type: 'text', text: '第2轮结果' }], stopReason: 'stop' }] },
      { id: 2, model: [{ role: 'user', content: '继续' }] },
    );
    await h.runPhase('drain', h.slept[0].checkpoint);

    const checkpoint = h.commits[0].checkpoint as Record<string, unknown>;
    assert.equal(checkpoint.status, 'completed');
    assert.equal(checkpoint.result, '第2轮结果');
    assert.equal(checkpoint.error, '');
  }
});
