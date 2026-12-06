/**
 * `work_items` 的状态迁移**唯一**写口（C1-g 工单 G1）。
 *
 * 方案：[c1g-h-i-plan.md](../../docs/archive/refactor/c1g-h-i-plan.md) §1.3 / §1.6；规格：
 * [账本 §2.2 / §6](../../docs/archive/refactor/01-spec-workitems-ledger.md)。本模块**只交函数**——不注册任务、
 * 不改 `platform.ts`、不改旧三表、不接线（接线是 G4）。调用方（G3 的 `app.work`）只许从这里改 `status`。
 *
 * 四条口径写歪了就会留下**无法对账**的半态，先放在这里：
 *
 * 1. **CAS 与事件在同一个 savepoint 里。** `UPDATE … WHERE id=? AND status=?` 命中 0 行就整次丢弃：不写事件、
 *    不改 `failure_reason`、不返回「可以发回执」的信号。若 CAS 与 `INSERT INTO work_item_events` 分两次提交，
 *    进程死在中间就是「状态已终态、事件永远缺」——而同一事件的下一次重放从旧状态 CAS，影响 0 行，
 *    事件再也没有第二次机会。用 `SAVEPOINT` 而不是 `BEGIN`：调用方已经在事务里时不会撞
 *    "cannot start a transaction within a transaction"。
 * 2. **同一个 `(work_id, event_key)` 第二次是重放，不是第二条。** 唯一约束冲突时行已经是目标状态就当成功返回
 *    （§2.2）；不做「先 SELECT 事件再插入」（两步之间照样插得进去）。
 * 3. **`skipped` 不经过这里。** 它是第七个状态，只由定时运行在 `scheduler.ts` 直接落列（D151 的 `overlap` /
 *    `restart-miss`），写口拒绝——合法迁移表里没有这条。
 * 4. **这里只写库。** 不发通知、不投卡片、不拼 `report:` / `report-cancel:` 之类的 request id：终态回执与叫醒
 *    由 G3 注入的 `deliverTerminal` / `deliverCancel` / `notifyRoutine` 做。本函数只交出「写了哪条事件」，
 *    让调用方按 §3 的送达账本决定怎么送。
 * 5. **同态落列只有一个口子**：续跑轮的 `runtime_task_id` 走 {@link markStarted}（只写那一列），不为它给
 *    `applyWorkStatus` 加相位——那条路没有状态迁移，也就不该有一行事件。
 *
 * 时钟一律由调用方给（`now`）：本文件不读 `Date.now()`，测试不真等。传了但这条迁移不用的字段**不静默丢掉**，
 * 直接拒（`unused-field`）——静默丢弃就是把「回执正文没写进去」变成一个人人看不见的坑。
 */
import type { DatabaseSync } from 'node:sqlite';
import { cachedPrepare } from '../util/db.js';
import { FAILURE_REASONS, PROVIDER_ERROR_REASON, RESUMABLE_FAILURE_REASONS } from '../contracts/work.js';
import type { FailureReason } from './turn-limit.js';
import { WORK_ITEM_STATUSES, type WorkItemStatus } from './work-items-map.js';
import type { WorkItemRow } from './work-items-read.js';

/**
 * 事件表（账本 §2.2 的 DDL，逐字对齐）。**不进** `createWorkItemsSchema()`：G1 只交函数，不在迁移里加表。
 * 接线方（G4 / 启动闸门）在建完账本之后调一次 {@link createWorkItemEventsSchema} 即可，`IF NOT EXISTS` 幂等。
 */
const WORK_ITEM_EVENTS_DDL = `
  CREATE TABLE IF NOT EXISTS work_item_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    work_id TEXT NOT NULL,
    event_key TEXT NOT NULL,
    from_status TEXT NOT NULL,
    to_status TEXT NOT NULL,
    at INTEGER NOT NULL,
    detail TEXT NOT NULL DEFAULT '',
    UNIQUE (work_id, event_key)
  )`;

/**
 * 建 `work_item_events`。幂等，随便调几次。
 *
 * 单独导出而不是塞进 `applyWorkStatus`：每次状态写入都跑一遍 DDL 要拿 schema 锁，而这张表一辈子建一次。
 */
export function createWorkItemEventsSchema(db: DatabaseSync): void {
  db.exec(WORK_ITEM_EVENTS_DDL);
}

/** §2.2 的八条合法迁移。反向、终态互改、`running→queued` 都不在表里。 */
const LEGAL_TRANSITIONS: ReadonlySet<string> = new Set([
  'queued->running',
  'queued->failed',
  'queued->cancelled',
  'running->completed',
  'running->failed',
  'running->timeout',
  'running->cancelled',
  'failed->running',
]);

/** 迁移键，只用来查上面那张表与事件名。 */
function transitionKey(from: WorkItemStatus, to: WorkItemStatus): string {
  return `${from}->${to}`;
}

/** §2.2 的合法迁移表。纯函数：G3 可以不碰库就问「这一步允许吗」。 */
export function legalWorkTransition(from: WorkItemStatus, to: WorkItemStatus): boolean {
  return LEGAL_TRANSITIONS.has(transitionKey(from, to));
}

/**
 * 每条迁移能带哪些字段（`workId` / `from` / `to` / `now` / `detail` 永远可用）。不在表里的字段传了就是
 * `unused-field`：写口不猜调用方想干什么，也不假装写过。
 *
 * `failed->running` 没有 `sessionConversationId`：续用是**同一个**执行会话，不换会话。
 */
const FIELDS_BY_TRANSITION: Record<string, readonly WorkStatusField[]> = {
  'queued->running': ['progress', 'sessionConversationId', 'runtimeTaskId', 'startedAt', 'deadlineAt'],
  'queued->failed': ['progress', 'error', 'failureReason'],
  'queued->cancelled': ['progress'],
  // D220：`notify` 只给定时运行的 `routine_complete` 收尾用（写 `meta.notify`），别的迁移带它就是 `unused-field`。
  'running->completed': ['progress', 'result', 'notify'],
  'running->failed': ['progress', 'error', 'failureReason', 'startedAt'],
  'running->timeout': ['progress', 'result', 'error'],
  'running->cancelled': ['progress'],
  'failed->running': ['progress', 'runtimeTaskId', 'startedAt'],
};

/** 会被上面那张表检查的字段（顺序即报错顺序）。 */
const OPTIONAL_FIELDS: readonly WorkStatusField[] = [
  'progress',
  'result',
  'error',
  'failureReason',
  'sessionConversationId',
  'runtimeTaskId',
  'startedAt',
  'deadlineAt',
  'notify',
];

export type WorkStatusField =
  | 'progress'
  | 'result'
  | 'error'
  | 'failureReason'
  | 'sessionConversationId'
  | 'runtimeTaskId'
  | 'startedAt'
  | 'deadlineAt'
  | 'notify';

/** 一次状态迁移的请求。`now` 必填：写口不读墙钟。 */
export interface WorkStatusTransition {
  workId: string;
  /** CAS 的期望当前状态。行不在这个状态（含重放、被别的终态抢先）时整次丢弃。 */
  from: WorkItemStatus;
  to: WorkItemStatus;
  /** 注入的时钟（毫秒）。写 `updated_at`，终态再写 `completed_at`。 */
  now: number;
  /** `progress` 文案；传了才写，不传保留原值（`failed->running` 例外，见 {@link applyWorkStatus}）。 */
  progress?: string;
  /** `completed` / `timeout` 的 `result`。 */
  result?: string;
  /** `failed` / `timeout` 的 `error`。 */
  error?: string;
  /** 只有 `→failed` 读它；`completed` / `timeout` / `cancelled` 一律写空串（§2.1）。 */
  failureReason?: FailureReason;
  /** `queued->running` 写的执行会话。 */
  sessionConversationId?: string | null;
  /** `queued->running` 写、`failed->running` 清的 harness 任务 id（`failed->running` 不传 = 清空）。 */
  runtimeTaskId?: string | null;
  /**
   * `queued->running` / `failed->running` 的墙钟起点。续跑不传则用 `now`（本轮起点，不改 `created_at`）。
   * `running->failed` 也认这一格，但只用于「继续没开起来」的回退：传 `null` 把起点清回去。
   */
  startedAt?: number | null;
  /** `queued->running` 的墙钟终点（与 checkpoint 的 `deadlineAt` 同一绝对时间）。 */
  deadlineAt?: number | null;
  /**
   * D220：定时运行这一轮是否要找人（`routine_complete` 的 `notify`）。只有 `running->completed` 读它，写进
   * `meta.notify`；不传 = 模型没调收尾工具，`meta` 不动（投递判定按正文空不空）。
   */
  notify?: boolean;
  /** 事件的 `detail`（缺省空串）。 */
  detail?: string;
}

/** 写口拒绝的理由。都是「请求本身或当前行不允许」，不是异常——重放和抢输都是正常结果。 */
export type WorkStatusRejectionCode =
  | 'unknown-status'
  | 'illegal-transition'
  | 'skipped-not-allowed'
  | 'bad-failure-reason'
  | 'bad-timestamp'
  | 'unused-field'
  | 'not-found'
  | 'no-match';

export interface WorkStatusRejection {
  code: WorkStatusRejectionCode;
  /** 给人看的解释（日志 / 报错都用这一句，不要另拼文案）。 */
  message: string;
  /** 行当前的状态；`not-found` 时没有。 */
  status?: WorkItemStatus;
}

/** 一条 `work_item_events` 行，字段名与列名一一对应。 */
export interface WorkItemEventRow {
  id: number;
  workId: string;
  eventKey: string;
  fromStatus: WorkItemStatus;
  toStatus: WorkItemStatus;
  at: number;
  detail: string;
}

export interface WorkStatusOutcome {
  /** 行真的被改了（CAS 命中且提交）。`false` 时 `rejection` 一定有。 */
  applied: boolean;
  /** 同一 `event_key` 已经在表里（重放）：本次没有插新行，`event` 是那一行。 */
  eventReplayed: boolean;
  /** 本次写入（或重放命中）的事件。`queued->running` 不写事件，这里没有。 */
  event?: WorkItemEventRow;
  /** 提交后的行；被拒时是**当前**行；行不存在时没有。 */
  row?: WorkItemRow;
  rejection?: WorkStatusRejection;
}

/**
 * `failed->running` 的进度文案：调用方没传 `progress` 时的兜底（续跑只走 {@link applyWorkStatus}）。
 *
 * `turn_limit` → 「继续中（第 N 轮）」；`provider_error` → 「重试中（第 N 轮）」（D263：同一路由，但用户的心智
 * 模型是「恢复后再试一次」，不是「接着说」）。`provider_error` 走占位符而不是拼字符串：字面量只在
 * `contracts/work.ts`，这里的 SQL 不碰文本。`failure_reason` 在这条迁移里不被写，CASE 读到的就是原来的值。
 */
const CONTINUE_PROGRESS_SQL =
  "progress = CASE WHEN failure_reason = ? " +
  "THEN '重试中（第 ' || (COALESCE(resume_round, 0) + 1) || ' 轮）' " +
  "ELSE '继续中（第 ' || (COALESCE(resume_round, 0) + 1) || ' 轮）' END";

/** 空串按「没有」处理（`work_items` 的空串会话 id 不是 id，与 `work-items-mutate.ts` 同一条）。 */
function textOrNull(value: unknown): string | null {
  return typeof value === 'string' && value !== '' ? value : null;
}

/** 可选数列：`null` / 非数一律写 NULL（`node:sqlite` 不接受 `undefined` 当参数）。 */
function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** 唯一约束（`SQLITE_CONSTRAINT_PRIMARYKEY` / `SQLITE_CONSTRAINT_UNIQUE`）。别的 SQL 错误一律往上抛。 */
function isUniqueViolation(error: unknown): boolean {
  const errcode = (error as { errcode?: unknown } | null)?.errcode;
  if (errcode === 1555 || errcode === 2067) return true;
  return /UNIQUE constraint failed/.test(String((error as { message?: unknown } | null)?.message ?? ''));
}

/**
 * 请求本身合法吗。返回 `undefined` = 可以走到 SQL。
 *
 * 顺序固定：状态值 → `skipped` → 迁移表 → 字段适用性 → 时间戳。这样同一个坏请求每次都报同一条，
 * 测试与日志不会因为检查顺序漂移而换文案。
 */
function rejectOf(input: WorkStatusTransition): WorkStatusRejection | undefined {
  const { from, to, now } = input;
  if (!WORK_ITEM_STATUSES.includes(from) || !WORK_ITEM_STATUSES.includes(to)) {
    return {
      code: 'unknown-status',
      message: `status 不在七值里：from=${String(from)} to=${String(to)}`,
    };
  }
  if (to === 'skipped') {
    return {
      code: 'skipped-not-allowed',
      message: 'skipped 只由定时任务的执行直接落列（D151）：写口不为它开迁移，行不变',
    };
  }
  if (!legalWorkTransition(from, to)) {
    return { code: 'illegal-transition', message: `非法迁移：${from} → ${to}（合法表见账本规格 §2.2）` };
  }
  if (input.failureReason !== undefined) {
    // 列约束与可续跑集合是两个概念（D263）：这里校验的是 `failure_reason` **列**的四值，不是「能不能续」。
    // 拼在一起会让「回滚 allowlist」顺带堵死 `running→failed` 写 `provider_error` 终态。
    const allowed = FAILURE_REASONS as readonly string[];
    if (!allowed.includes(input.failureReason)) {
      return { code: 'bad-failure-reason', message: `failureReason 不在 D146 的四值里：${String(input.failureReason)}` };
    }
  }
  if (!Number.isFinite(now)) {
    return { code: 'bad-timestamp', message: `now 不是有限数：${String(now)}` };
  }
  const allowedFields = FIELDS_BY_TRANSITION[transitionKey(from, to)] ?? [];
  for (const field of OPTIONAL_FIELDS) {
    if (input[field] === undefined) continue;
    if (!allowedFields.includes(field)) {
      return {
        code: 'unused-field',
        message: `${from} → ${to} 不写 ${field}（这条迁移不读它，写口不静默丢参数）`,
      };
    }
  }
  return undefined;
}

/** 事件名（§2.2 的「事件」列）。`queued->running` 是唯一不写事件的那条。 */
function eventKeyOf(from: WorkItemStatus, to: WorkItemStatus, resumeRound: number): string | null {
  const roundSuffix = resumeRound > 0 ? `:${resumeRound}` : '';
  switch (transitionKey(from, to)) {
    case 'queued->running':
      return null;
    case 'queued->failed':
      return 'open-failed';
    case 'queued->cancelled':
    case 'running->cancelled':
      return `cancel${roundSuffix}`;
    case 'running->completed':
      return `terminal:completed${roundSuffix}`;
    case 'running->failed':
      return `terminal:failed${roundSuffix}`;
    case 'running->timeout':
      return `terminal:timeout${roundSuffix}`;
    case 'failed->running':
      // 轮次要等 UPDATE 的 RETURNING 才知道（`resume_round` 是 SQL 里加的），见 applyWorkStatus。
      return `continue:${resumeRound}`;
    default:
      return null;
  }
}

/** 读一行，字段名与列名一致。不存在返回 `undefined`。 */
function readWorkItem(db: DatabaseSync, workId: string): WorkItemRow | undefined {
  return cachedPrepare(db, 'SELECT * FROM work_items WHERE id = ?').get(workId) as unknown as WorkItemRow | undefined;
}

/** 读一条事件（只给「唯一约束冲突 = 重放」那一路用）。 */
function readEvent(db: DatabaseSync, workId: string, eventKey: string): WorkItemEventRow | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM work_item_events WHERE work_id = ? AND event_key = ?').get(
    workId,
    eventKey,
  ) as
    | { id: unknown; work_id: unknown; event_key: unknown; from_status: unknown; to_status: unknown; at: unknown; detail: unknown }
    | undefined;
  if (row === undefined) return undefined;
  return {
    id: Number(row.id),
    workId: String(row.work_id),
    eventKey: String(row.event_key),
    fromStatus: String(row.from_status) as WorkItemStatus,
    toStatus: String(row.to_status) as WorkItemStatus,
    at: Number(row.at),
    detail: String(row.detail ?? ''),
  };
}

/**
 * 走一条合法迁移。**唯一**改 `work_items.status` 的地方。
 *
 * 字段效果（其余列不动，`created_at` 永远不碰）：
 *
 * | 迁移 | 额外写 | 事件 |
 * |---|---|---|
 * | queued→running | 传了才写：`session_conversation_id` / `runtime_task_id` / `started_at` / `deadline_at` | 不写 |
 * | queued→failed | `error`、`failure_reason`、`completed_at` | `open-failed` |
 * | queued→cancelled / running→cancelled | `failure_reason=''`、`completed_at` | `cancel[:<round>]` |
 * | running→completed | `result`、`failure_reason=''`、`completed_at` | `terminal:completed[:<round>]` |
 * | running→failed | `error`、`failure_reason`、`completed_at`、`started_at`（传了才写；`null` = 清回起点） | `terminal:failed[:<round>]` |
 * | running→timeout | `error`（`result` 传了才写）、`failure_reason=''`、`completed_at` | `terminal:timeout[:<round>]` |
 * | failed→running | `resume_round+1`、`completed_at=NULL`、`started_at`（传入的 `startedAt`，否则 `now`）、`runtime_task_id`（不传 = 清空）、`progress` 缺省「继续中 / 重试中（第 N 轮）」 | `continue:<round>` |
 *
 * `[:<round>]`：行的 `resume_round > 0`（续跑过）时事件名带 `:<resume_round>` 后缀，否则不带——同一行第二轮的
 * 终态 / 取消不会撞上第一轮的幂等键（见 `eventKeyOf`）。
 *
 * 每条迁移都写 `updated_at = now`，并在 CAS 的 `WHERE` 里带上 `from`。
 * `failed→running` 的 `WHERE` 还带 `kind='assignment' AND failure_reason IN (...)`（可续跑集合，D263）：那一行的原子性就是这条
 * `UPDATE … RETURNING resume_round`（续跑占位的唯一写口，D232 前的旧占位函数已删），先 SELECT 再 UPDATE 会让
 * 双击加两次轮次、撞 `continue:<round>` 这个幂等键。CAS 输掉时**不**改 reason，行停在 `failed`（§6 第 6 条）。
 */
export function applyWorkStatus(db: DatabaseSync, input: WorkStatusTransition): WorkStatusOutcome {
  const rejection = rejectOf(input);
  if (rejection !== undefined) {
    return { applied: false, eventReplayed: false, rejection, row: readWorkItem(db, input.workId) };
  }

  const assignments: string[] = ['status = ?'];
  const values: (string | number | null)[] = [input.to];
  const set = (sql: string, ...params: (string | number | null)[]): void => {
    assignments.push(sql);
    values.push(...params);
  };
  /** `progress` 传了就用调用方的文案，否则用这条迁移的兜底（只有续跑有；兜底 SQL 可以带占位符）。 */
  const progress = (fallbackSql?: string, fallbackValues: (string | number | null)[] = []): void => {
    if (input.progress !== undefined) set('progress = ?', input.progress);
    else if (fallbackSql !== undefined) set(fallbackSql, ...fallbackValues);
  };

  switch (transitionKey(input.from, input.to)) {
    case 'queued->running':
      progress();
      if (input.sessionConversationId !== undefined) {
        set('session_conversation_id = ?', textOrNull(input.sessionConversationId));
      }
      if (input.runtimeTaskId !== undefined) set('runtime_task_id = ?', textOrNull(input.runtimeTaskId));
      if (input.startedAt !== undefined) set('started_at = ?', numberOrNull(input.startedAt));
      if (input.deadlineAt !== undefined) set('deadline_at = ?', numberOrNull(input.deadlineAt));
      break;
    case 'queued->failed':
    case 'running->failed':
      progress();
      set('error = ?', input.error ?? '');
      set('failure_reason = ?', input.failureReason ?? '');
      set('completed_at = ?', input.now);
      // 只有 `running->failed` 带这一格（`queued->failed` 带它会被 `rejectOf` 拒）：传 `null` = 把本轮起点
      // 清回去，让「耗时」回落到 `created_at`。用途是「继续没开起来」的回退（`revertContinueRow`）：
      // 那一轮 `failed→running` 已经把 `started_at` 刷成本次 claim 的时刻，不清就会显示 ≈0 的耗时。
      if (input.startedAt !== undefined) set('started_at = ?', numberOrNull(input.startedAt));
      break;
    case 'running->completed':
      progress();
      set('result = ?', input.result ?? '');
      set("failure_reason = ''");
      set('completed_at = ?', input.now);
      if (input.notify !== undefined) set("meta = json_set(COALESCE(meta, '{}'), '$.notify', json(?))", input.notify ? 'true' : 'false');
      break;
    case 'running->timeout':
      progress();
      if (input.result !== undefined) set('result = ?', input.result);
      set('error = ?', input.error ?? '');
      set("failure_reason = ''");
      set('completed_at = ?', input.now);
      break;
    case 'queued->cancelled':
    case 'running->cancelled':
      progress();
      set("failure_reason = ''");
      set('completed_at = ?', input.now);
      break;
    case 'failed->running':
      progress(CONTINUE_PROGRESS_SQL, [PROVIDER_ERROR_REASON]);
      set('resume_round = COALESCE(resume_round, 0) + 1');
      set('completed_at = NULL');
      // 本轮墙钟起点：传入的 `startedAt` 优先，否则用 `now`。不碰 `created_at`。
      set(
        'started_at = ?',
        typeof input.startedAt === 'number' && Number.isFinite(input.startedAt) ? input.startedAt : input.now,
      );
      set('runtime_task_id = ?', textOrNull(input.runtimeTaskId ?? null));
      break;
    default:
      // rejectOf 已经挡掉非法迁移，走到这里说明合法表与 switch 不同步。
      throw new Error(`applyWorkStatus: ${transitionKey(input.from, input.to)} 合法但没有实现`);
  }
  set('updated_at = ?', input.now);

  const where: string[] = ['id = ?', 'status = ?'];
  const whereValues: (string | number)[] = [input.workId, input.from];
  if (input.from === 'failed' && input.to === 'running') {
    // 可续跑的 failure_reason 一律放行（D263）。占位符列表而不是拼字符串；0 行仍然整次丢弃（上面的 SAVEPOINT）。
    where.push(
      "kind = 'assignment'",
      `failure_reason IN (${RESUMABLE_FAILURE_REASONS.map(() => '?').join(', ')})`,
    );
    whereValues.push(...RESUMABLE_FAILURE_REASONS);
  }

  const savepoint = 'apply_work_status';
  db.exec(`SAVEPOINT ${savepoint}`);
  try {
    const updated = db
      .prepare(`UPDATE work_items SET ${assignments.join(', ')} WHERE ${where.join(' AND ')} RETURNING *`)
      .get(...values, ...whereValues) as unknown as WorkItemRow | undefined;
    if (updated === undefined) {
      // CAS 0 行：整次丢弃。回滚是形式上的（这条路径什么都没写），但保住「一个事务」的形状。
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
      const current = readWorkItem(db, input.workId);
      return {
        applied: false,
        eventReplayed: false,
        row: current,
        rejection: {
          code: current === undefined ? 'not-found' : 'no-match',
          message:
            current === undefined
              ? `work_items 里没有 ${input.workId}`
              : `${input.workId} 当前 status=${String(current.status)}，不是 ${input.from}：` +
                `${input.from} → ${input.to} 影响 0 行（重放，或被先写入的终态抢先）`,
          status: current?.status,
        },
      };
    }

    const eventKey = eventKeyOf(input.from, input.to, Number(updated.resume_round ?? 0));
    let event: WorkItemEventRow | undefined;
    let eventReplayed = false;
    if (eventKey !== null) {
      try {
        const inserted = cachedPrepare(
          db,
          `INSERT INTO work_item_events (work_id, event_key, from_status, to_status, at, detail)
             VALUES (?, ?, ?, ?, ?, ?) RETURNING id`,
        ).get(input.workId, eventKey, input.from, input.to, input.now, input.detail ?? '') as
          | { id: unknown }
          | undefined;
        event = {
          id: Number(inserted?.id ?? 0),
          workId: input.workId,
          eventKey,
          fromStatus: input.from,
          toStatus: input.to,
          at: input.now,
          detail: input.detail ?? '',
        };
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        // 重放：同一 (work_id, event_key) 已经在表里。行已经是目标状态，当成功返回（§2.2），
        // 并把已有那行交出去——调用方靠它判断「这条回执已经交过了」。
        eventReplayed = true;
        event = readEvent(db, input.workId, eventKey);
      }
    }
    db.exec(`RELEASE ${savepoint}`);
    return { applied: true, eventReplayed, event, row: updated };
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${savepoint}`);
      db.exec(`RELEASE ${savepoint}`);
    } catch {
      // 连接已经死了（写失败是「数据库不可用」本身）：回滚也做不了，往上抛的必须是第一个错。
    }
    throw error;
  }
}

/**
 * `open` 的四列落列（G4b-wire 的接线口）：**窄写入**，不是状态迁移。
 *
 * 为什么需要它：定时运行的行是 `claimScheduledRunSlot` 插的，生下来就是 `running`——`queued→running`
 * （{@link applyWorkStatus}）那格写不到它。`open` 又必须把「这一轮的会话 / 任务 id / 起点 / 截止」落盘（
 * checkpoint 与数据库里必须是同一组绝对时刻，否则重启后的墙钟就换了基准，S-c 锁着）。
 *
 * 三条口径（与 {@link markStarted} 同一套）：
 *
 * 1. **只填还是 NULL / 空串的列**，之后不覆盖（重放 / 并发不会再改）。`status` / `progress` / `result` /
 *    `error` / `completed_at` 一律不写，事件表也**不写**：没有发生状态迁移。
 * 2. 只在该行 `running` 时写：定时运行的行建出来就是 `running`；工单 / 分身**不**用它（它们那四列由
 *    `apply(queued→running)` 写，写两次就是两个写口）。
 * 3. `deadlineAt` 只有定时运行传（工单 / 分身那套钟不读 `deadline_at`，写了就是假的截止时间）。
 */
export function stampOpenColumns(
  db: DatabaseSync,
  input: {
    workId: string;
    sessionConversationId: string;
    runtimeTaskId: string;
    startedAt: number;
    deadlineAt?: number;
    now: number;
  },
): boolean {
  const result = cachedPrepare(
    db,
    `UPDATE work_items
          SET session_conversation_id = CASE WHEN session_conversation_id IS NULL OR session_conversation_id = ''
                                             THEN ? ELSE session_conversation_id END,
              runtime_task_id = CASE WHEN runtime_task_id IS NULL OR runtime_task_id = ''
                                     THEN ? ELSE runtime_task_id END,
              started_at = COALESCE(started_at, ?),
              deadline_at = COALESCE(deadline_at, ?),
              updated_at = ?
        WHERE id = ? AND status = 'running'`,
  ).run(
      input.sessionConversationId,
      input.runtimeTaskId,
      input.startedAt,
      input.deadlineAt ?? null,
      input.now,
      input.workId,
    );
  return Number(result.changes) > 0;
}

/**
 * 续跑轮的 `runtime_task_id`：**窄写入**，不是状态迁移。
 *
 * 为什么需要它（G4 缺口的第二条）：`failed→running`（{@link applyWorkStatus}）在 harness 新任务 id **还没回来**
 * 的时候就得提交——它是 claim 本身（规格 §2.2 的 `failed→running` 一格）；而同一条 `UPDATE` 的「副作用」列里
 * 没有 `runtime_task_id` 的语义（那格写的是 `resume_round+1`），同态写入也不进 `applyWorkStatus`
 * （同态只改 `progress` / `updated_at`）。所以补这一个窄函数，由接线方在 `createTask` 返回后调用一次，
 * 而**不**给写口加一个相位。
 *
 * 三条口径：
 *
 * 1. **只碰 `runtime_task_id`**（外加 `updated_at` 这个记账列：`now` 只给它用）。`status` / `started_at` /
 *    `deadline_at` / `completed_at` / `failure_reason` / `resume_round` 一律不写，事件表也**不写**——
 *    它没有发生状态迁移。与 G3 的 `WorkTaskDeps.markStarted`（`open` 的四列落列）不是同一个东西，别混。
 * 2. **只在该行还没终态（`queued` / `running`）、且这一列还是空/NULL 时写**：第一次调用赢，之后
 *    `changes === 0` 返回 `false`——幂等、只填一次，重放不会把更晚的 id 盖回旧的。调用方不用分辨「已经填过」
 *    和「行已经终态」。`queued` 也要认（G4b-wire）：派发返回时行还是 `queued`（`queued→running` 是 `open` 的
 *    `apply`），可这一列不写上，`open` 一抛错行就既没终态也没 harness id——`cancel_task` 会当成「还没启动」，
 *    `reconcile` 也认不出该 abort 谁。
 * 3. 空 id 是**调用方 bug**，不是重放：抛错，不静默当 `false`——那等于把「id 没拿到」藏起来。
 */
export function markStarted(db: DatabaseSync, workId: string, runtimeTaskId: string, now: number): boolean {
  const id = typeof runtimeTaskId === 'string' ? runtimeTaskId.trim() : '';
  if (id === '') {
    throw new Error('markStarted: runtimeTaskId 不能为空（空 id 不是「没有」，是调用方没拿到）');
  }
  if (!Number.isFinite(now)) {
    throw new Error(`markStarted: now 不是有限数：${String(now)}`);
  }
  const result = db
    .prepare(
      `UPDATE work_items
          SET runtime_task_id = ?, updated_at = ?
        WHERE id = ? AND status IN ('queued', 'running') AND (runtime_task_id IS NULL OR runtime_task_id = '')`,
    )
    .run(id, now, workId);
  return Number(result.changes) > 0;
}
