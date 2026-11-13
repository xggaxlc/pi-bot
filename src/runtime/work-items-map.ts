/**
 * `work_items` 行映射（C1-f 前半 + 中段）。
 *
 * 规格：`docs/archive/refactor/01-spec-workitems-migration.md` §2 / 步骤 5，路线 B 见
 * `docs/archive/refactor/c1f-duplicate-conversations.md`。这里只有把三张源表（`tasks` / `subagent_runs` /
 * `scheduled_task_runs`）的行摊成 `work_items` 行的纯逻辑：**不打开数据库、不读环境变量、不看时钟**。
 * 时间列一律抄源行，缺就报错——没有 `Date.now()` 兜底，因为 dry-run 与 apply 必须给同一个结果。
 *
 * 分工：本模块给 `work-items-write.ts`（同目录，有 IO）与 `scripts/migrate-work-items.ts`（下一单）用。
 * `validateInputs` 是唯一不抛的入口，供 CLI 按规格非 0 退出；三个 `map*ToWorkItem` /
 * `resolveParent` 遇到坏数据抛 `WorkItemMapError`。
 */

/** `work_items.kind`（`CHECK` 三值）。 */
export type WorkItemKind = 'assignment' | 'subagent' | 'routine_run';

/**
 * `work_items.status`，与 `tasks.status` 同词再**多一个 `skipped`**（`CHECK` 七值）。
 *
 * `skipped` 只由定时运行（`kind='routine_run'`）产生：`scheduled_task_runs.status='skipped'` 原样抄过来
 * （D151 的两档，写口在 `src/runtime/scheduler.ts:672-702` 的 `overlap` 与 `:890-912` 的 `restart-miss`）。
 * 工单与分身永远不用这个词（`tasks` / `subagent_runs` 的 `CHECK` 仍是六值），所以读侧看到 `skipped`
 * 只有一种含义——「这一档没跑」，不必再看 `kind` 才知道怎么解释；`skip_reason` 只在这种行上有值。
 */
export type WorkItemStatus = 'queued' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timeout' | 'skipped';

export const WORK_ITEM_STATUSES: readonly WorkItemStatus[] = [
  'queued',
  'running',
  'completed',
  'failed',
  'cancelled',
  'timeout',
  'skipped',
] as const;

export type WorkItemPriority = 'low' | 'normal' | 'high';

/**
 * `work_items.skip_reason` 只收这两值或 NULL（D151）。与 `toScheduledTaskRun()`（`src/db.ts`）同一个口径：
 * 源行是别的字符串就当没有，不中止——它只影响「为什么跳过」这一句说明。
 */
export type ScheduledRunSkipReason = 'overlap' | 'restart-miss';

/**
 * `work_items` 的一行，列名与 §1 的 DDL 逐字一致。
 *
 * 会话 / 任务 id 列在 DDL 里是 `TEXT`；源表（`tasks`）里会话 id 是整数，所以映射时 `String()`。
 * `parent_work_id` 由 {@link resolveParent} 在全部行映射完之后填。
 */
export interface WorkItem {
  id: string;
  kind: WorkItemKind;
  owner_bot_id: string;
  executor_bot_id: string;
  parent_work_id: string | null;
  origin_conversation_id: string | null;
  executor_dm_id: string | null;
  session_conversation_id: string | null;
  runtime_task_id: string | null;
  status: WorkItemStatus;
  continue_of: string | null;
  round: number | null;
  title: string;
  spec: string;
  progress: string;
  result: string;
  error: string;
  turns: number | null;
  cost: number | null;
  priority: WorkItemPriority | null;
  pending_change_id: string | null;
  schedule_id: string | null;
  started_at: number | null;
  deadline_at: number | null;
  delivered_at: number | null;
  created_at: number;
  updated_at: number;
  completed_at: number | null;
  meta: string;
  // ---- C1-f2 §3.1 的五列：回填必须从源行抄，默认值只用于「源行没有这一列」的 kind
  /** `tasks.failure_reason`（D146）；分身 / 定时运行恒 `''`。 */
  failure_reason: string;
  /** `tasks.resume_round`（D146）；分身 / 定时运行恒 0。 */
  resume_round: number;
  /** `scheduled_task_runs.scheduled_at`（D151 的槽位）；工单 / 分身恒 NULL。 */
  scheduled_at: number | null;
  /** `scheduled_task_runs.skip_reason`；工单 / 分身恒 NULL。 */
  skip_reason: ScheduledRunSkipReason | null;
  /** `scheduled_task_runs.woken_at`；工单 / 分身恒 NULL。 */
  woken_at: number | null;
}

/** `tasks` 里映射要用的列。列在、值为 NULL 与「列不在」都是 `null`/`undefined`，按规格同样处理。 */
export interface TaskSourceRow {
  id: string;
  from_bot_id: string;
  to_bot_id: string;
  /** 执行者 DM。`session_conversation_id` 的等式检查用它，见路线 B。 */
  conversation_id: number | string | null;
  from_conversation_id?: number | string | null;
  task_conversation_id?: number | string | null;
  runtime_task_id?: string | null;
  status: string;
  title?: string | null;
  spec?: string | null;
  progress?: string | null;
  result?: string | null;
  error?: string | null;
  turns?: number | null;
  cost?: number | null;
  priority?: string | null;
  pending_change_id?: string | null;
  created_at?: number | null;
  updated_at?: number | null;
  completed_at?: number | null;
  continue_of?: string | null;
  round?: number | null;
  /** D146：撞轮次上限的原因与已续轮次。老库没有这两列时是 `undefined`，按默认值（`''` / 0）处理。 */
  failure_reason?: string | null;
  resume_round?: number | null;
  /** 只用于步骤 5 对账与 `depth>1` 父链判断，不落列。缺省当 1。 */
  depth?: number | null;
}

/** 映射需要的上下文。每个字段都由调用方查好，纯函数不自己查库。 */
export interface MapContext {
  /** 该执行者的 DM 会话 id；执行会话等于它时写 NULL。每行自己的 `conversation_id` 也是同一个判断。 */
  botDmConversationId?: number | null;
  /** 映射之后仍然重复的执行会话（`duplicateConversations()` 算出）。命中写 NULL。 */
  duplicateConversationIds?: ReadonlySet<number>;
  /** 已知的源行 id；给了就检查 `continue_of` 不悬空，不给跳过。 */
  knownTaskIds?: ReadonlySet<string>;
}

/** `subagent_runs` 里映射要用的列。会话列在源表里是 `TEXT`，`NULLIF(col,'')` 之后才落列。 */
export interface SubagentSourceRow {
  id: string;
  bot_id: string;
  parent_conversation_id?: string | number | null;
  subagent_conversation_id?: string | number | null;
  runtime_task_id?: string | null;
  status: string;
  title?: string | null;
  spec?: string | null;
  progress?: string | null;
  result?: string | null;
  error?: string | null;
  turns?: number | null;
  cost?: number | null;
  /** D149 的两列；老库没有这两列时是 `undefined`，按 NULL 处理。 */
  continue_of?: string | null;
  round?: number | null;
  created_at?: number | null;
  updated_at?: number | null;
  completed_at?: number | null;
}

/** `scheduled_task_runs` 里映射要用的列。`title` 不在本表：调用方按 §2 `LEFT JOIN scheduled_tasks` 查好。 */
export interface ScheduledRunSourceRow {
  id: string;
  schedule_id: string;
  bot_id: string;
  /** `'scheduled' | 'manual'`；进 `meta.trigger`，不落列。 */
  trigger?: string | null;
  status: string;
  worker_conversation_id?: string | number | null;
  runtime_task_id?: string | null;
  title?: string | null;
  started_at?: number | null;
  completed_at?: number | null;
  turns?: number | null;
  cost?: number | null;
  result?: string | null;
  error?: string | null;
  notified_at?: number | null;
  /** D151 / D157 的三列：槽位、「为什么跳过」、叫醒时间。老库没有这三列时按 NULL 处理。 */
  scheduled_at?: number | null;
  skip_reason?: string | null;
  woken_at?: number | null;
}

/** 父链解析结果。`reason` 是给步骤 5 报告用的，调用方按它决定「报告」还是「中止」。 */
export type ParentReason = 'no-origin' | 'unique' | 'ambiguous' | 'missing' | 'broken-chain' | 'cycle';

export interface ParentResolution {
  parentWorkItemId: string | null;
  reason: ParentReason;
  candidateCount: number;
}

/** 父链解析用的行视图：任何 kind 都能进索引，只要这两个会话列。 */
export interface WorkItemRef {
  id: string;
  session_conversation_id: string | null;
  origin_conversation_id?: string | null;
}

export interface ParentContext {
  /** 全部已映射行（含子任务自己也没关系，自环会被排除）。 */
  workItems: readonly WorkItemRef[];
}

export type ValidationErrorCode =
  | 'missing-data-dir'
  | 'missing-bot-db'
  | 'missing-runtime-db'
  | 'bot-db-unreadable'
  | 'runtime-db-unreadable'
  | 'row-missing-field'
  | 'row-invalid-status'
  | 'row-invalid-priority'
  | 'row-invalid-number'
  | 'row-invalid-timestamp'
  | 'row-dangling-continue-of';

export interface ValidationError {
  code: ValidationErrorCode;
  /** 出问题的列名；输入级错误没有列。 */
  field?: string;
  /** 行级错误带上源行 id。 */
  rowId?: string;
  message: string;
}

export type ValidationResult = { ok: true; errors: [] } | { ok: false; errors: ValidationError[] };

/** 迁移输入。路径只做非空检查——本模块不打库，打开失败由调用方把消息放进 `*DbError`。 */
export interface MigrationInputs {
  dataDir?: string | null;
  botDbPath?: string | null;
  runtimeDbPath?: string | null;
  /** `openDb(botDbPath)` 失败时的消息；成功留空。 */
  botDbError?: string | null;
  /** 只读打开 `runtime.db` 失败时的消息；成功留空。 */
  runtimeDbError?: string | null;
  /** 要预检的源行；不给就只查路径。 */
  taskRows?: readonly TaskSourceRow[] | null;
  /** 透传进 {@link MapContext.knownTaskIds}，用于 `continue_of` 悬空检查。 */
  knownTaskIds?: ReadonlySet<string>;
}

/** 坏数据。`field` / `rowId` 让 CLI 能直接指出哪一行哪一列，不用再翻库。 */
export class WorkItemMapError extends Error {
  readonly field: string | undefined;
  readonly rowId: string | undefined;

  constructor(message: string, details: { field?: string; rowId?: string } = {}) {
    super(message);
    this.name = 'WorkItemMapError';
    this.field = details.field;
    this.rowId = details.rowId;
  }
}

// ---------------------------------------------------------------- 内部工具（纯）

function isInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && Number.isInteger(value);
}

function isText(value: unknown): value is string {
  return typeof value === 'string';
}

/** `NULLIF(col,'')`：空串与缺列都算 NULL。 */
function optionalText(value: unknown): string | null {
  return isText(value) && value !== '' ? value : null;
}

function optionalInt(value: unknown): number | null {
  return isInt(value) ? value : null;
}

/**
 * 会话 id 列在 `work_items` 里是 `TEXT`。源表里两种存法都有：`tasks` 的会话列与 `subagent_runs` /
 * `scheduled_task_runs` 的都是 `TEXT`（`'3010'`），而映射夹具直接给整数。两种都收，原样落列；
 * 空串、`'0'`、0、负数、缺列都算 NULL（`NULLIF(col,'')`）。
 */
function conversationText(value: unknown): string | null {
  if (isInt(value)) return value > 0 ? String(value) : null;
  if (!isText(value)) return null;
  return value === '' || value === '0' ? null : value;
}

/**
 * 会话 id 的整数形态，只给「重复统计 / 等于 DM」这两处比较用。源表存的是 `TEXT`（`'3010'`），
 * 夹具与 `db.ts` 的旧接口给的是整数，两种都认；非十进制正整数一律当没有。
 */
function conversationInt(value: unknown): number | null {
  if (isInt(value)) return value > 0 ? value : null;
  if (!isText(value) || !/^\d+$/.test(value)) return null;
  const parsed = Number(value);
  return parsed > 0 ? parsed : null;
}

function priorityOf(value: unknown): WorkItemPriority | null {
  return value === 'low' || value === 'normal' || value === 'high' ? value : null;
}

/** `toScheduledTaskRun()` 同一个口径：只有这两个字符串算数，别的就当没有（不中止）。 */
function toScheduledRunSkipReason(value: unknown): ScheduledRunSkipReason | null {
  return value === 'overlap' || value === 'restart-miss' ? value : null;
}

/** 分身 / 定时运行共用的行级问题：必需 id 列与 status 七值。 */
function commonRowProblems(
  row: Record<string, unknown>,
  requiredFields: readonly string[],
): ValidationError[] {
  const problems: ValidationError[] = [];
  const rowId = optionalText(row?.id) ?? undefined;
  const bad = (code: ValidationErrorCode, field: string, message: string) => {
    problems.push({ code, field, rowId, message });
  };
  if (optionalText(row?.id) == null) bad('row-missing-field', 'id', '缺 id');
  for (const field of requiredFields) {
    if (optionalText(row[field]) == null) bad('row-missing-field', field, `缺 ${field}（work_items 不接受 NULL）`);
  }
  const status = row?.status;
  if (isText(status) === false || !WORK_ITEM_STATUSES.includes(status as WorkItemStatus)) {
    bad('row-invalid-status', 'status', `status 不在七值里：${String(status)}`);
  }
  return problems;
}

/**
 * 源行里可用于「执行会话」的那个元素，已经排除 DM 回填行（路线 B）与空值。
 * 重复统计与映射共用这一条，免得两处规则漂移。
 */
function sessionCandidate(row: TaskSourceRow, ctx: MapContext): number | null {
  const session = conversationInt(row.task_conversation_id);
  if (session == null) return null;
  const dm = conversationInt(row.conversation_id);
  if (dm != null && session === dm) return null;
  if (isInt(ctx.botDmConversationId) && session === ctx.botDmConversationId) return null;
  return session;
}

/** 行级问题。`mapTaskToWorkItem` 抛第一条，`validateInputs` 全收。 */
function taskRowProblems(row: TaskSourceRow, ctx: MapContext): ValidationError[] {
  const problems: ValidationError[] = [];
  const rowId = optionalText(row?.id) ?? undefined;
  const bad = (code: ValidationErrorCode, field: string, message: string) => {
    problems.push({ code, field, rowId, message });
  };

  if (optionalText(row?.id) == null) bad('row-missing-field', 'id', '缺 id');
  if (optionalText(row?.from_bot_id) == null) bad('row-missing-field', 'from_bot_id', '缺 from_bot_id（owner_bot_id）');
  if (optionalText(row?.to_bot_id) == null) bad('row-missing-field', 'to_bot_id', '缺 to_bot_id（executor_bot_id）');
  if (conversationInt(row?.conversation_id) == null) {
    bad('row-missing-field', 'conversation_id', '缺执行者主对话（conversation_id）；executor_dm_id 不接受 NULL');
  }
  if (isText(row?.status) === false || !WORK_ITEM_STATUSES.includes(row.status as WorkItemStatus)) {
    bad('row-invalid-status', 'status', `status 不在七值里：${String(row?.status)}`);
  }
  if (isText(row?.title) === false) bad('row-missing-field', 'title', '缺 title；work_items.title 不接受 NULL');
  // 时间列只抄源行。缺就报错，绝不写 `Date.now()`：dry-run 与 apply 必须给同一个结果。
  if (!isInt(row?.created_at)) bad('row-invalid-timestamp', 'created_at', '缺 created_at（不写「现在」兜底）');
  if (!isInt(row?.updated_at)) bad('row-invalid-timestamp', 'updated_at', '缺 updated_at（不写「现在」兜底）');
  for (const field of ['turns', 'round', 'resume_round'] as const) {
    const value = row?.[field];
    if (value != null && !isInt(value)) bad('row-invalid-number', field, `${field} 不是整数：${String(value)}`);
  }
  if (row?.cost != null && !(typeof row.cost === 'number' && Number.isFinite(row.cost))) {
    bad('row-invalid-number', 'cost', `cost 不是数：${String(row.cost)}`);
  }
  if (row?.priority != null && row.priority !== '' && priorityOf(row.priority) == null) {
    bad('row-invalid-priority', 'priority', `priority 不在三值里：${String(row.priority)}`);
  }
  const continueOf = optionalText(row?.continue_of);
  if (continueOf != null && ctx.knownTaskIds != null && !ctx.knownTaskIds.has(continueOf)) {
    bad('row-dangling-continue-of', 'continue_of', `continue_of 指向不存在的行：${continueOf}`);
  }
  return problems;
}

/**
 * 把一条 `tasks` 行摊成 `work_items` 行（`kind='assignment'`）。
 *
 * 映射里**不看现在几点**：`created_at` / `updated_at` 抄源行，源行没有就抛。
 * 父链留空，等全部行映射完再 {@link resolveParent}。
 */
export function mapTaskToWorkItem(taskRow: TaskSourceRow, ctx: MapContext = {}): WorkItem {
  const [problem] = taskRowProblems(taskRow, ctx);
  if (problem) throw new WorkItemMapError(problem.message, { field: problem.field, rowId: problem.rowId });

  const session = sessionCandidate(taskRow, ctx);
  return {
    id: taskRow.id,
    kind: 'assignment',
    owner_bot_id: taskRow.from_bot_id,
    executor_bot_id: taskRow.to_bot_id,
    parent_work_id: null,
    origin_conversation_id: conversationText(taskRow.from_conversation_id),
    executor_dm_id: conversationText(taskRow.conversation_id),
    session_conversation_id:
      session != null && ctx.duplicateConversationIds?.has(session) ? null : conversationText(session),
    runtime_task_id: optionalText(taskRow.runtime_task_id),
    status: taskRow.status as WorkItemStatus,
    continue_of: optionalText(taskRow.continue_of),
    round: optionalInt(taskRow.round),
    title: taskRow.title as string,
    spec: isText(taskRow.spec) ? taskRow.spec : '',
    progress: isText(taskRow.progress) ? taskRow.progress : '',
    result: isText(taskRow.result) ? taskRow.result : '',
    error: isText(taskRow.error) ? taskRow.error : '',
    turns: optionalInt(taskRow.turns),
    cost: typeof taskRow.cost === 'number' && Number.isFinite(taskRow.cost) ? taskRow.cost : null,
    priority: priorityOf(taskRow.priority),
    pending_change_id: optionalText(taskRow.pending_change_id),
    schedule_id: null,
    // §2：assignment 的 started_at 不用 created_at 冒充，本轮三个时间列全空。
    started_at: null,
    deadline_at: null,
    delivered_at: null,
    created_at: taskRow.created_at as number,
    updated_at: taskRow.updated_at as number,
    completed_at: optionalInt(taskRow.completed_at),
    meta: '{}',
    // D146 的两列从源行抄；源表没有这两列时按建表默认值。`depth` 仍不落列。
    failure_reason: isText(taskRow.failure_reason) ? taskRow.failure_reason : '',
    resume_round: optionalInt(taskRow.resume_round) ?? 0,
    // 工单没有槽位 / 跳过 / 叫醒的概念。
    scheduled_at: null,
    skip_reason: null,
    woken_at: null,
  };
}

/**
 * 把一条 `subagent_runs` 行摊成 `work_items` 行（`kind='subagent'`）。
 *
 * §2：`owner_bot_id` / `executor_bot_id` 都是 `bot_id`，来源会话是 `parent_conversation_id`，
 * 执行会话是 `NULLIF(subagent_conversation_id,'')`。**没有**「等于 DM」那条等式——那是 `tasks` 独有的回填。
 */
export function mapSubagentRunToWorkItem(runRow: SubagentSourceRow): WorkItem {
  const [problem] = subagentRowProblems(runRow);
  if (problem) throw new WorkItemMapError(problem.message, { field: problem.field, rowId: problem.rowId });

  return {
    id: runRow.id,
    kind: 'subagent',
    // §2：分身不是跨 Bot 工单，owner 与 executor 都是 `bot_id`。
    owner_bot_id: runRow.bot_id,
    executor_bot_id: runRow.bot_id,
    parent_work_id: null,
    origin_conversation_id: conversationText(runRow.parent_conversation_id),
    executor_dm_id: null,
    session_conversation_id: conversationText(runRow.subagent_conversation_id),
    runtime_task_id: optionalText(runRow.runtime_task_id),
    status: runRow.status as WorkItemStatus,
    continue_of: optionalText(runRow.continue_of),
    round: optionalInt(runRow.round),
    title: runRow.title as string,
    spec: isText(runRow.spec) ? runRow.spec : '',
    progress: isText(runRow.progress) ? runRow.progress : '',
    result: isText(runRow.result) ? runRow.result : '',
    error: isText(runRow.error) ? runRow.error : '',
    turns: optionalInt(runRow.turns),
    cost: typeof runRow.cost === 'number' && Number.isFinite(runRow.cost) ? runRow.cost : null,
    priority: null,
    pending_change_id: null,
    schedule_id: null,
    started_at: null,
    deadline_at: null,
    delivered_at: null,
    created_at: runRow.created_at as number,
    updated_at: runRow.updated_at as number,
    completed_at: optionalInt(runRow.completed_at),
    meta: '{}',
    // 分身没有这五列的来源：D146 的两列取建表默认值，D151 的三列是 NULL。
    failure_reason: '',
    resume_round: 0,
    scheduled_at: null,
    skip_reason: null,
    woken_at: null,
  };
}

/** 分身行的问题。`title` / `spec` 在源表是 NOT NULL，这里只查 NULL，不查空串。 */
function subagentRowProblems(row: SubagentSourceRow): ValidationError[] {
  const problems = commonRowProblems(row as unknown as Record<string, unknown>, ['bot_id', 'parent_conversation_id', 'title']);
  const rowId = optionalText(row?.id) ?? undefined;
  const bad = (code: ValidationErrorCode, field: string, message: string) => {
    problems.push({ code, field, rowId, message });
  };
  if (!isInt(row?.created_at)) bad('row-invalid-timestamp', 'created_at', '缺 created_at（不写「现在」兜底）');
  if (!isInt(row?.updated_at)) bad('row-invalid-timestamp', 'updated_at', '缺 updated_at（不写「现在」兜底）');
  if (row?.round != null && !isInt(row.round)) bad('row-invalid-number', 'round', `round 不是整数：${String(row.round)}`);
  if (row?.turns != null && !isInt(row.turns)) bad('row-invalid-number', 'turns', `turns 不是整数：${String(row.turns)}`);
  if (row?.cost != null && !(typeof row.cost === 'number' && Number.isFinite(row.cost))) {
    bad('row-invalid-number', 'cost', `cost 不是数：${String(row.cost)}`);
  }
  return problems;
}

/**
 * 把一条 `scheduled_task_runs` 行摊成 `work_items` 行（`kind='routine_run'`）。
 *
 * §2：`created_at` 抄 `started_at`、`updated_at` 是 `COALESCE(completed_at, started_at)`、
 * `delivered_at` 抄 `notified_at`、`title` 来自 `scheduled_tasks`、`meta` 只留 `trigger`。
 * 执行会话是 `NULLIF(worker_conversation_id,'')`，同样没有「等于 DM」那条等式。
 *
 * `status` 原样抄：`skipped` 只在这条路上出现（`tasks` / `subagent_runs` 的 `CHECK` 没有这个词），
 * 带 `skip_reason` 与 `scheduled_at` 一起进账本，读侧不必再回源表推断「为什么没跑」。
 */
export function mapScheduledRunToWorkItem(runRow: ScheduledRunSourceRow): WorkItem {
  const [problem] = scheduledRunRowProblems(runRow);
  if (problem) throw new WorkItemMapError(problem.message, { field: problem.field, rowId: problem.rowId });

  const startedAt = runRow.started_at as number;
  const completedAt = optionalInt(runRow.completed_at);
  return {
    id: runRow.id,
    kind: 'routine_run',
    owner_bot_id: runRow.bot_id,
    executor_bot_id: runRow.bot_id,
    // §2：定时运行没有父链，也不抄 prompt。
    parent_work_id: null,
    origin_conversation_id: null,
    executor_dm_id: null,
    session_conversation_id: conversationText(runRow.worker_conversation_id),
    runtime_task_id: optionalText(runRow.runtime_task_id),
    status: runRow.status as WorkItemStatus,
    continue_of: null,
    round: null,
    title: isText(runRow.title) ? runRow.title : '',
    spec: '',
    progress: '',
    result: isText(runRow.result) ? runRow.result : '',
    error: isText(runRow.error) ? runRow.error : '',
    turns: optionalInt(runRow.turns),
    cost: typeof runRow.cost === 'number' && Number.isFinite(runRow.cost) ? runRow.cost : null,
    priority: null,
    pending_change_id: null,
    schedule_id: optionalText(runRow.schedule_id),
    started_at: startedAt,
    deadline_at: null,
    delivered_at: optionalInt(runRow.notified_at),
    // §2：源表没有 created_at，用开始时间；没有 completed_at 的行用 started_at（不写「现在」）。
    created_at: startedAt,
    updated_at: completedAt ?? startedAt,
    completed_at: completedAt,
    meta: JSON.stringify({ trigger: optionalText(runRow.trigger) }),
    // D151 / D157 的三列从源行抄（槽位必须带上，否则切读之后槽位唯一索引认不出历次认领）。
    failure_reason: '',
    resume_round: 0,
    scheduled_at: optionalInt(runRow.scheduled_at),
    skip_reason: toScheduledRunSkipReason(runRow.skip_reason),
    woken_at: optionalInt(runRow.woken_at),
  };
}

/** 定时运行行的问题。`title` 来自 `LEFT JOIN scheduled_tasks`，计划已删就是 `''`，不报错。 */
function scheduledRunRowProblems(row: ScheduledRunSourceRow): ValidationError[] {
  const problems = commonRowProblems(row as unknown as Record<string, unknown>, ['bot_id', 'schedule_id']);
  const rowId = optionalText(row?.id) ?? undefined;
  const bad = (code: ValidationErrorCode, field: string, message: string) => {
    problems.push({ code, field, rowId, message });
  };
  if (!isInt(row?.started_at)) bad('row-invalid-timestamp', 'started_at', '缺 started_at（created_at 抄它，不写「现在」）');
  if (row?.completed_at != null && !isInt(row.completed_at)) {
    bad('row-invalid-timestamp', 'completed_at', `completed_at 不是整数：${String(row.completed_at)}`);
  }
  if (row?.notified_at != null && !isInt(row.notified_at)) {
    bad('row-invalid-timestamp', 'notified_at', `notified_at 不是整数：${String(row.notified_at)}`);
  }
  // C1-f2 §3.1 的两列：槽位与叫醒时间都是毫秒整数或 NULL。`skip_reason` 不在这里报：
  // 它不在两值里就当没有（与 `toScheduledTaskRun()` 一致），不挡整次回填。
  for (const field of ['scheduled_at', 'woken_at'] as const) {
    const value = row?.[field];
    if (value != null && !isInt(value)) bad('row-invalid-number', field, `${field} 不是整数：${String(value)}`);
  }
  if (row?.turns != null && !isInt(row.turns)) bad('row-invalid-number', 'turns', `turns 不是整数：${String(row.turns)}`);
  if (row?.cost != null && !(typeof row.cost === 'number' && Number.isFinite(row.cost))) {
    bad('row-invalid-number', 'cost', `cost 不是数：${String(row.cost)}`);
  }
  return problems;
}

/**
 * 源行里「映射后仍然重复」的执行会话 id。
 *
 * 先按 {@link mapTaskToWorkItem} 同一条等式把 DM 回填行排除，再数重复：只对 `HAVING COUNT(*)>1` 的组
 * 置空会漏掉「唯一但等于 DM」的行（c1f-duplicate-conversations §3）。
 */
export function duplicateConversations(
  taskRows: readonly TaskSourceRow[],
  ctx: MapContext = {},
): Set<number> {
  const counts = new Map<number, number>();
  for (const row of taskRows) {
    const session = sessionCandidate(row, ctx);
    if (session == null) continue;
    counts.set(session, (counts.get(session) ?? 0) + 1);
  }
  const duplicated = new Set<number>();
  for (const [session, count] of counts) if (count > 1) duplicated.add(session);
  return duplicated;
}

/**
 * 父链：来源会话对上唯一一行才挂上，对上多行或对不上都不猜。
 *
 * - 0 候选：`depth<=1` → `missing`；`depth>1` → `broken-chain`（按 §8.2 只报告，不中止）
 * - 多候选：`ambiguous`（规格步骤 5 #4：中止）
 * - 候选的唯一父链绕回本行：`cycle`（规格步骤 5 #4：中止）
 * - 不按时间窗口认回父，不挑「最新的一条」。
 */
export function resolveParent(
  taskRow: Pick<TaskSourceRow, 'id' | 'depth'> & { from_conversation_id?: number | string | null },
  ctx: ParentContext,
): ParentResolution {
  const origin = conversationText(taskRow.from_conversation_id);
  if (origin == null) return { parentWorkItemId: null, reason: 'no-origin', candidateCount: 0 };

  const candidates = ctx.workItems.filter(
    (item) => item.session_conversation_id === origin && item.id !== taskRow.id,
  );
  if (candidates.length === 0) {
    // §8.2：`depth>1` 的父会话可能已经不在三表里——只报告，不中止，也不按时间窗口认回。
    return {
      parentWorkItemId: null,
      reason: (taskRow.depth ?? 1) > 1 ? 'broken-chain' : 'missing',
      candidateCount: 0,
    };
  }
  if (candidates.length > 1) {
    // 规格步骤 5 #4：一个会话对上多行不许挑一行，整次回滚。
    return { parentWorkItemId: null, reason: 'ambiguous', candidateCount: candidates.length };
  }

  const [candidate] = candidates;
  if (chainReturnsTo(candidate, taskRow.id, ctx.workItems)) {
    return { parentWorkItemId: null, reason: 'cycle', candidateCount: 1 };
  }
  return { parentWorkItemId: candidate.id, reason: 'unique', candidateCount: 1 };
}

/**
 * 沿候选父的来源会话往上走，绕回本行就是环。最多 100 条边（规格步骤 5 #4），走满仍不停也当环。
 * 中途零候选 / 多候选就停：那边本来就不会挂上父，构不成绕回本行的环。
 */
function chainReturnsTo(
  start: WorkItemRef,
  targetId: string,
  workItems: readonly WorkItemRef[],
): boolean {
  const seen = new Set<string>();
  let current: WorkItemRef | undefined = start;
  for (let step = 0; step <= 100; step += 1) {
    if (current == null) return false;
    const currentId = current.id;
    if (currentId === targetId) return true;
    if (seen.has(currentId)) return true;
    seen.add(currentId);
    const origin = current.origin_conversation_id ?? null;
    if (origin == null) return false;
    const next: WorkItemRef[] = workItems.filter(
      (item) => item.session_conversation_id === origin && item.id !== currentId,
    );
    current = next.length === 1 ? next[0] : undefined;
  }
  return true;
}

/**
 * 输入预检。**不抛**：所有问题收进 `errors[]`，CLI 按它非 0 退出。
 *
 * 覆盖：路径缺失、库打不开（调用方传入的消息）、源行缺必需字段 / 状态不在七值里 / 优先级非法 /
 * 时间戳缺失、`continue_of` 悬空。
 */
export function validateInputs(inputs: MigrationInputs): ValidationResult {
  const errors: ValidationError[] = [];
  const push = (code: ValidationErrorCode, message: string, field?: string) => {
    errors.push(field == null ? { code, message } : { code, field, message });
  };

  if (optionalText(inputs?.dataDir) == null) push('missing-data-dir', '缺数据目录（PI_BOT_DATA）');
  if (optionalText(inputs?.botDbPath) == null) push('missing-bot-db', '缺 bot.db 路径；迁移不接受其他库');
  if (optionalText(inputs?.runtimeDbPath) == null) push('missing-runtime-db', '缺 runtime.db 路径（在途检查只读它）');
  // 本模块不打开库：调用方把 openDb / 只读连接失败的消息传进来，这里统一转成结构化错误。
  const botDbError = optionalText(inputs?.botDbError);
  if (botDbError != null) push('bot-db-unreadable', `bot.db 打不开：${botDbError}`);
  const runtimeDbError = optionalText(inputs?.runtimeDbError);
  if (runtimeDbError != null) push('runtime-db-unreadable', `runtime.db 打不开：${runtimeDbError}`);

  const ctx: MapContext = { knownTaskIds: inputs?.knownTaskIds };
  for (const row of inputs?.taskRows ?? []) errors.push(...taskRowProblems(row, ctx));

  return errors.length === 0 ? { ok: true, errors: [] } : { ok: false, errors };
}
