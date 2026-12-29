/**
 * `work_items` → 看板 / 分身 / 定时运行的反向映射（C1-f2 工单 B）。
 *
 * 方案：c1f2-plan §3.2（列对应）与 §7 B（签名）。规格：
 * 01-spec-workitems-migration §1–§2。分工：本模块**只读**——纯函数加 SQL 字符串，
 * 不打开数据库、不写库、不开事务、不在 `read*` 里补插。接线工单 D 拿这里的 SQL 与 `read*` 换掉今天打在
 * `tasks` / `subagent_runs` / `scheduled_task_runs` 上的那几句；调用方（`work.ts` / `assignment.ts` /
 * `scheduler.ts` / `subagent.ts`）一行不改，因为 `BoardTask` / `SubagentRun` / `ScheduledTaskRun`
 * 的字段名保持原样。
 *
 * 三条口径写歪了就会出事，先放在这里：
 *
 * 1. **执行会话**一律 `COALESCE(session_conversation_id, executor_dm_id)`，与 `executionConversationId()`
 *    （`src/domain/types.ts`）同一条规则：有工单会话用它，没有才回退执行者 DM。SQL 里写成
 *    {@link EXECUTION_CONVERSATION_SQL} 的两支 `OR`，不是 `COALESCE(...) = ?`——后者在 `EXPLAIN QUERY PLAN`
 *    里退化成整表扫描（见 PR 里的查询计划），前者能走 `idx_work_items_session_conversation_id` 与
 *    `idx_work_items_executor_dm_id`。
 * 2. **`taskConversationId` 不填回 DM**（D147）。「执行会话等于执行者 DM」的历史行在映射时
 *    `session_conversation_id` 就写了 NULL（`work-items-map.ts` 路线 B），读回来必须是「没有工单会话」。
 *    今天 `toTask()` 把 SQL 的 NULL 读成 `undefined`，`BoardTask.taskConversationId` 也是 `?: string`
 *    （`=== null` 永远为假），所以这里同样给 `undefined`——
 *    写 `null` 会既过不了类型又和现有读法分叉，而「不是 DM」这个语义两者一致。
 * 3. **`depth` 不落列**（§3.1）。只能由 `parent_work_id` 数边：`assignmentListSql` / `assignmentByIdSql`
 *    用递归 CTE 一次算完（同时填 `depth`），或者 {@link assignmentDepth} 在已经有一批行时算。
 *    父链断裂 / 成环 / 超过 {@link DEPTH_LIMIT} 边时**不抛**（抛了看板打不开）：CTE 给「已数到的边数 + 2」
 *    （至少承认它是子行，不冒充根，也不写 0），`assignmentDepth` 把原因放进 `broken`，调用方按它记日志；
 *    行上根本没有派生列时（手写行、没走这两个 SQL）`readAssignment` 降级成 {@link DEPTH_UNRESOLVED}。
 *
 * 列对应（assignment，§3.2）：`fromBotId ← owner_bot_id`、`toBotId ← executor_bot_id`、
 * `fromConversationId ← origin_conversation_id`、`conversationId ← executor_dm_id`、
 * `taskConversationId ← session_conversation_id`、`failureReason / resumeRound ←` §3.1 的新列；
 * 分身：`botId ← owner_bot_id`、`parentConversationId ← origin_conversation_id`、
 * `subagentConversationId ← session_conversation_id`；定时运行：`trigger ← meta.trigger`、
 * `notifiedAt ← delivered_at`、`workerConversationId ← session_conversation_id`，`title` 仍来自
 * `LEFT JOIN scheduled_tasks`（计划表不搬，规格 §2），所以由调用方传进 {@link readRoutineRun}。
 */
import type { SqlQuery, SubagentQuery, TaskQuery, WorkPageCursor } from './query-types.js';
import type {
  BoardTask,
  ModelRef,
  ScheduledRunSkipReason,
  ScheduledRunStatus,
  ScheduledTaskRun,
  SubagentRun,
  TaskStatus,
  ThinkingLevel,
} from '../domain/types.js';
import type { WorkItemKind, WorkItemPriority, WorkItemStatus } from './work-items-map.js';

/**
 * §3.1 的父链上限：数到 100 条边仍没到根就当断裂（与步骤 5 的环上限同一个数）。
 *
 * CTE 与 {@link assignmentDepth} 共用它，免得两条路一个 100 一个 64。
 */
export const DEPTH_LIMIT = 100;

/**
 * 父链算不出层数时的降级值：**至少是子行**（≥2），不冒充根（1），也不是 0。
 *
 * 只在「有 `parent_work_id`、但调用方没把 `depth` 一起查出来（或 CTE 判了断裂）」时用到；
 * 想知道断在哪一行，用 {@link assignmentDepth} 的 `broken`。
 */
export const DEPTH_UNRESOLVED = 2;

/** `listTasks` / `listSubagents` 不给 `limit` 时的页大小。与 `db.ts` 的 `BOARD_PAGE` 同值（测试钉住）。 */
export const READ_PAGE = 200;

/**
 * 一条 `work_items` 行：规格 §1 的列加 §3.1 的五列，逐字同名。
 *
 * 五列（`failure_reason` / `resume_round` / `scheduled_at` / `skip_reason` / `woken_at`）在工单 A 的 DDL
 * 合并之前可能还不存在，所以声明成可选——读路径遇到缺列按「旧行」处理（空串 / 0 / NULL），不抛。
 *
 * `depth` **不是列**：由父链算出来的派生值。`assignmentListSql` / `assignmentByIdSql` 会把它一起选出来；
 * 手写行（测试、离线脚本）没有它就是 `undefined`，`readAssignment` 走降级。
 */
export interface WorkItemRow {
  id: string;
  kind: WorkItemKind;
  owner_bot_id: string;
  executor_bot_id: string;
  parent_work_id: string | null;
  origin_conversation_id: string | null;
  executor_dm_id: string | null;
  session_conversation_id: string | null;
  runtime_task_id: string | null;
  /**
   * 七值：`WorkItemStatus`（`tasks` 的六值）加 `'skipped'`。`scheduled_task_runs` 自 D151（S-b）起有第七个状态，
   * G-47 起写层（A）已把它收进 `WORK_ITEM_STATUSES` 与规格 §1 的 `CHECK`；这里的显式并集与它一致（并集已冗余），
   * 读侧必须能把它原样读出来。
   */
  status: WorkItemStatus | 'skipped';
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
  /** §3.1 新列（A 未合前可能缺）。空串是合法值：`'turn_limit'` / `'provider_error'` / `'unknown'`。 */
  failure_reason?: string | null;
  /** §3.1 新列。0 表示没被继续过。 */
  resume_round?: number | null;
  /** §3.1 新列：这一轮跑的是 `next_run_at` 的哪个槽位；手动触发是 NULL。 */
  scheduled_at?: number | null;
  /** §3.1 新列：只在 `status='skipped'` 上有值。 */
  skip_reason?: string | null;
  /** §3.1 新列：唤醒 `input` 被接收的时间。 */
  woken_at?: number | null;
  /** 派生，不是列：`parent_work_id` 边数 + 1；断裂 / 成环 / 超上限时是「已数到的边数 + 2」。 */
  depth?: number | null;
}

/** 父链断裂的三种原因，写日志时原样用。 */
export type DepthBrokenReason = 'missing-parent' | 'cycle' | 'over-limit';

/** {@link assignmentDepth} 的结果。`depth` 一定 ≥ 1，`broken` 为 null 才是完整父链。 */
export interface DepthResolution {
  /** 边数 + 1；断裂时是「能确认的边数 + 2」（至少承认它还多一层祖先）。 */
  depth: number;
  broken: DepthBrokenReason | null;
  /** 断在哪一行的 id（`missing-parent` / `cycle` / `over-limit` 各自指向的那一行）。 */
  atId: string | null;
}

// ---------------------------------------------------------------- 行解析（纯）

/**
 * `NULLIF(col, '')` 的读法：NULL、空串、缺列都是 `null`。
 *
 * 也接受数字：源表里会话 id 有整数形态（夹具、`tasks` 的旧接口），`work_items` 落列时已经 `String()` 过了，
 * 但手写行不必先转一次。
 */
function optionalText(value: unknown): string | null {
  if (typeof value === 'string') return value === '' ? null : value;
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return null;
}

/** 必填文本列。缺了给空串：看板要能打开，不抛。 */
function textOf(value: unknown): string {
  return optionalText(value) ?? '';
}

/** 整数列。NULL / 缺列 / 非整数都是 `null`（不写 0 兜底）。 */
function optionalInt(value: unknown): number | null {
  const parsed =
    typeof value === 'number' ? value : typeof value === 'string' && value !== '' ? Number(value) : Number.NaN;
  return Number.isFinite(parsed) && Number.isInteger(parsed) ? parsed : null;
}

/** 有兜底的整数列（定时运行的 `startedAt` 这类 NOT NULL 字段才用）。 */
function intOr(value: unknown, fallback: number): number {
  return optionalInt(value) ?? fallback;
}

/**
 * 父链：`parent_work_id` 边数 + 1，**不读列**（§3.1 第一条）。
 *
 * `parentOf(id)` 由调用方给：返回该行的 `parent_work_id`，**行不存在时返回 `undefined`**（`null` 表示
 * 「行在、且是根」）。这样纯函数不用打库，测试与 `BotDb` 都能用同一套规则。
 *
 * 断裂的三种情况都不抛：
 *
 * - `missing-parent`：`parent_work_id` 指向的行不在（父会话已删、历史悬空 id）；
 * - `cycle`：父链绕回已经走过的行（包括自己指向自己）；
 * - `over-limit`：走满 {@link DEPTH_LIMIT} 条边还没到根。
 *
 * 断裂时 `depth` 是「能确认的边数 + 2」——承认它还多一层祖先，不冒充根，也不是 0。
 * `assignmentListSql` / `assignmentByIdSql` 的 CTE 用同一条规则（它只能数到断点，所以两边是「至少」语义，
 * 环的情况下整数可能不同：CTE 会一直走到 100 边上限）。
 */
export function assignmentDepth(
  row: Pick<WorkItemRow, 'id' | 'parent_work_id'>,
  parentOf: (id: string) => string | null | undefined,
): DepthResolution {
  const seen = new Set<string>([String(row.id)]);
  let steps = 0;
  let cursor = optionalText(row.parent_work_id);
  while (cursor !== null) {
    if (seen.has(cursor)) return { depth: steps + 2, broken: 'cycle', atId: cursor };
    const next = parentOf(cursor);
    if (next === undefined) return { depth: steps + 2, broken: 'missing-parent', atId: cursor };
    seen.add(cursor);
    steps += 1;
    cursor = optionalText(next);
    if (cursor !== null && steps >= DEPTH_LIMIT) return { depth: steps + 2, broken: 'over-limit', atId: cursor };
  }
  return { depth: steps + 1, broken: null, atId: null };
}

// ---------------------------------------------------------------- 读（assignment）

/**
 * 一条 `kind='assignment'` 的 `work_items` 行 → `BoardTask`（§3.2 的左表）。
 *
 * 字段名与今天的 `toTask()` 一致，所以 `work.ts` / `assignment.ts` / `web` 不用改。四处需要说清楚：
 *
 * - `taskConversationId`：只有 `session_conversation_id` 有值才存在，否则 `undefined`。**不填回 DM**
 *   （文件头第 2 条）。别改成 `?? conversationId` —— 那会把「发送」按钮指回 DM。
 * - `depth`：先看行上的派生列（`SELECT` 里由 CTE 算好）；没有就按「无父 = 1 / 有父 = 未知」降级。
 *   不读列、不写 0、不抛。
 * - `priority`：`work_items` 允许 NULL（源行是空串时映射就是这个结果），`BoardTask.priority` 不接受 NULL，
 *   所以非法 / 缺失一律读成 `normal`。
 * - `failureReason` / `resumeRound`：A 未合时列不在，读成 `''` / `0`（= 「没被继续过」）。
 */
export function readAssignment(row: WorkItemRow): BoardTask {
  const { model, thinkingLevel, contextTokens, contextWindow } = workRuntimeMetaOf(row.meta);
  return {
    id: textOf(row.id),
    title: textOf(row.title),
    spec: textOf(row.spec),
    priority: row.priority === 'low' || row.priority === 'high' ? row.priority : 'normal',
    status: String(row.status ?? '') as TaskStatus,
    fromBotId: textOf(row.owner_bot_id),
    fromConversationId: textOf(row.origin_conversation_id),
    toBotId: textOf(row.executor_bot_id),
    conversationId: optionalText(row.executor_dm_id),
    taskConversationId: optionalText(row.session_conversation_id) ?? undefined,
    runtimeTaskId: optionalText(row.runtime_task_id),
    depth: resolvedDepth(row),
    progress: textOf(row.progress),
    result: textOf(row.result),
    error: textOf(row.error),
    createdAt: intOr(row.created_at, 0),
    updatedAt: intOr(row.updated_at, 0),
    completedAt: optionalInt(row.completed_at),
    startedAt: optionalInt(row.started_at),
    turns: optionalInt(row.turns) ?? undefined,
    cost: typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : undefined,
    failureReason: textOf(row.failure_reason),
    resumeRound: intOr(row.resume_round, 0),
    ...(model ? { model } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/** `readAssignment` 的 `depth` 叶子：派生值优先，否则无父 = 1、有父 = 未知。 */
function resolvedDepth(row: WorkItemRow): number {
  const derived = optionalInt(row.depth);
  if (derived !== null && derived > 0) return derived;
  return optionalText(row.parent_work_id) === null ? 1 : DEPTH_UNRESOLVED;
}

// ---------------------------------------------------------------- 读（subagent / routine）

/**
 * 一条 `kind='subagent'` 的行 → `SubagentRun`（§3.2 的中表）。
 *
 * 分身不是跳 Bot 工单：owner 与 executor 都是 `bot_id`，所以两列值相同，这里读 `owner_bot_id`（与 §2、`toSubagent()`
 * 一致）。`continue_of` / `round` 是 D149 的链：`continue_of` 空串与 NULL 都读成 `null`，`round` 缺失读成 1
 * （第一轮），**不**把历史行抬成 2。
 */
export function readSubagent(row: WorkItemRow): SubagentRun {
  const { model, modelName, thinkingLevel, contextTokens, contextWindow } = workRuntimeMetaOf(row.meta);
  return {
    id: textOf(row.id),
    botId: textOf(row.owner_bot_id),
    parentConversationId: textOf(row.origin_conversation_id),
    subagentConversationId: optionalText(row.session_conversation_id),
    runtimeTaskId: optionalText(row.runtime_task_id),
    continueOf: optionalText(row.continue_of),
    round: intOr(row.round, 1),
    title: textOf(row.title),
    spec: textOf(row.spec),
    status: String(row.status ?? '') as TaskStatus,
    progress: textOf(row.progress),
    result: textOf(row.result),
    error: textOf(row.error),
    turns: optionalInt(row.turns) ?? undefined,
    cost: typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : undefined,
    ...(model ? { model } : {}),
    ...(modelName ? { modelName } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    createdAt: intOr(row.created_at, 0),
    updatedAt: intOr(row.updated_at, 0),
    completedAt: optionalInt(row.completed_at),
    startedAt: optionalInt(row.started_at),
  };
}

/**
 * 一条 `kind='routine_run'` 的行 → `ScheduledTaskRun`，**多带一个 `title`**（§3.2 右表）。
 *
 * `title` 由调用方传：计划表 `scheduled_tasks` 不搬（规格 §2），读历史时仍 `LEFT JOIN` 现名；
 * 计划已删时 join 不到，就回退到行上迁移时拄下来的 `work_items.title`，不报错。
 *
 * `ScheduledTaskRun` 本身没有 `title`（`domain/types.ts`，今天面板拿的是 `schedule.title`），所以这里返回
 * `ScheduledTaskRun & { title: string }`：多一个属性，按 `ScheduledTaskRun` 用的调用方一行不改；
 * 健康面板（G-31 的 `StaleRunningCandidate.title`）与升级闸门的 ledger 需要它时也不用再 JOIN 一次。
 *
 * `trigger` 在 `meta.trigger`（§2），不在列；`notifiedAt` ← `delivered_at`；`scheduledAt` / `skipReason` /
 * `wokenAt` 是 §3.1 的三列，A 未合时列不在，读成 `null`。
 */
export function readRoutineRun(row: WorkItemRow, title: string): ScheduledTaskRun & { title: string } {
  const { model, modelName, thinkingLevel } = workRuntimeMetaOf(row.meta);
  return {
    title: textOf(title) || textOf(row.title),
    id: textOf(row.id),
    scheduleId: textOf(row.schedule_id),
    botId: textOf(row.owner_bot_id),
    trigger: triggerOf(row.meta),
    status: String(row.status ?? '') as ScheduledRunStatus,
    workerConversationId: optionalText(row.session_conversation_id),
    runtimeTaskId: optionalText(row.runtime_task_id),
    startedAt: intOr(row.started_at, intOr(row.created_at, 0)),
    completedAt: optionalInt(row.completed_at),
    turns: optionalInt(row.turns) ?? undefined,
    cost: typeof row.cost === 'number' && Number.isFinite(row.cost) ? row.cost : undefined,
    result: textOf(row.result),
    error: textOf(row.error),
    notifiedAt: optionalInt(row.delivered_at),
    scheduledAt: optionalInt(row.scheduled_at),
    skipReason: skipReasonOf(row.skip_reason),
    wokenAt: optionalInt(row.woken_at),
    ...(model ? { model } : {}),
    ...(modelName ? { modelName } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...routineMetaOf(row.meta),
  };
}

/** D220 的三个 `meta` 键：只在写过时出现（缺席不是 `undefined` 键，旧用例的 `deepEqual` 不受影响）。 */
function routineMetaOf(meta: unknown): Pick<ScheduledTaskRun, 'notify' | 'wakeRequestedAt' | 'followUpSuppressedBy'> {
  const obj = parseMetaObject(meta);
  if (!obj) return {};
  const { notify, wake_requested_at: wakeRequestedAt, followup_suppressed_by: suppressedBy } = obj;
  return {
    ...(typeof notify === 'boolean' ? { notify } : {}),
    ...(typeof wakeRequestedAt === 'number' ? { wakeRequestedAt } : {}),
    ...(typeof suppressedBy === 'string' && suppressedBy !== '' ? { followUpSuppressedBy: suppressedBy } : {}),
  };
}

/** 安全解析 `work_items.meta` 的顶层 JSON 对象；非对象 / 非法 JSON 一律返回 `undefined`。 */
function parseMetaObject(meta: unknown): Record<string, unknown> | undefined {
  if (typeof meta !== 'string' || meta === '') return undefined;
  try {
    const parsed: unknown = JSON.parse(meta);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** `work-items-read` 保持纯类型导入，用 `satisfies` 在编译期对齐 `ThinkingLevel` 七值。 */
const VALID_THINKING_LEVELS = {
  off: true,
  minimal: true,
  low: true,
  medium: true,
  high: true,
  xhigh: true,
  max: true,
} as const satisfies Record<ThinkingLevel, true>;

export interface WorkRuntimeMeta {
  model?: ModelRef;
  modelName?: string;
  thinkingLevel?: ThinkingLevel;
  contextTokens?: number;
  contextWindow?: number;
}

/** 工作项 `meta` 里的运行时配置与上下文用量（缺省或不合法的字段静默省略，兼容历史 `{}` 行）。 */
export function workRuntimeMetaOf(meta: unknown): WorkRuntimeMeta {
  const obj = parseMetaObject(meta);
  if (!obj) return {};
  const rawModel = obj.model;
  let model: ModelRef | undefined;
  if (rawModel !== null && typeof rawModel === 'object' && !Array.isArray(rawModel)) {
    const { provider, modelId } = rawModel as { provider?: unknown; modelId?: unknown };
    if (typeof provider === 'string' && provider && typeof modelId === 'string' && modelId) {
      model = { provider, modelId };
    }
  }
  const rawModelName = obj.modelName;
  const modelName =
    model && typeof rawModelName === 'string' && rawModelName.trim() ? rawModelName.trim() : undefined;
  const rawThinking = obj.thinkingLevel;
  const thinkingLevel =
    typeof rawThinking === 'string' && Object.hasOwn(VALID_THINKING_LEVELS, rawThinking)
      ? (rawThinking as ThinkingLevel)
      : undefined;
  const rawTokens = obj.contextTokens;
  const contextTokens =
    typeof rawTokens === 'number' && Number.isFinite(rawTokens) && rawTokens >= 0
      ? Math.round(rawTokens)
      : undefined;
  const rawWindow = obj.contextWindow;
  const contextWindow =
    typeof rawWindow === 'number' && Number.isFinite(rawWindow) && rawWindow > 0
      ? Math.round(rawWindow)
      : undefined;
  return {
    ...(model ? { model } : {}),
    ...(modelName ? { modelName } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(contextTokens !== undefined ? { contextTokens } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
  };
}

/** `meta.trigger`：只认 `'manual'`，其余（含 meta 不是 JSON、缺列）都是 `'scheduled'`，与 `toScheduledTaskRun()` 同。 */
function triggerOf(meta: unknown): ScheduledTaskRun['trigger'] {
  return parseMetaObject(meta)?.trigger === 'manual' ? 'manual' : 'scheduled';
}

/** `skip_reason` 只允许两值（`domain/types.ts` 的 `ScheduledRunSkipReason`），其余读成 `null`。 */
function skipReasonOf(value: unknown): ScheduledRunSkipReason | null {
  return value === 'overlap' || value === 'restart-miss' ? value : null;
}

// ---------------------------------------------------------------- SQL（assignment）

/**
 * 执行会话的 SQL 版：有工单会话用它，没有才回退执行者 DM（= `executionConversationId()`）。
 *
 * **不写** `COALESCE(session_conversation_id, executor_dm_id) = ?`：那样两支索引都用不上（`EXPLAIN QUERY PLAN`
 * 退化成 `SCAN work_items USING INDEX idx_work_items_created_at`，整表扫）。写成两支 `OR` 后 SQLite 生成
 * `MULTI-INDEX OR`：一支走 `idx_work_items_session_conversation_id`，一支走 `idx_work_items_executor_dm_id`
 * （§3.1 要求的那条 partial index，A 的 DDL 必须带上）。两支的语义与 `COALESCE` 等价：
 * 只有「执行会话为空」的行才走 DM（空串也不是 id）。
 *
 * 两个占位符都是同一个会话 id，按出现顺序绑两次。
 *
 * 导出是给接线工单 D：`BotDb.TASK_BY_CONVERSATION_SQL`（`whoIs` 那一句）也要用同一段文本，
 * 手抄一份就又回到「表达式索引 / 两支索引」靠拼写吃饭的问题。
 */
export const EXECUTION_CONVERSATION_SQL =
  "(session_conversation_id = ? OR ((session_conversation_id IS NULL OR session_conversation_id = '') AND executor_dm_id = ?))";

/**
 * `LIMIT` 是语句文本，不是参数（与 `db.ts` 的 `pageSize()` 同一个口径）：这里校成非负整数。
 * `Number.isFinite` 同时拒掉 `Number('')` 的 `NaN`。
 */
function pageSize(limit: number | undefined, fallback: number = READ_PAGE): number {
  const value = limit ?? fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.trunc(value));
}

/** `status = ?`（一个）或 `status IN (?, ?)`（多个）；空数组 = 没有一行符合（与 `db.ts:statusClause` 同）。 */
function statusPredicate(column: string, status: TaskStatus | TaskStatus[], params: (string | number)[]): string {
  const statuses = Array.isArray(status) ? status : [status];
  if (statuses.length === 0) return '1 = 0';
  for (const value of statuses) params.push(value);
  return statuses.length === 1 ? `${column} = ?` : `${column} IN (${statuses.map(() => '?').join(', ')})`;
}

/**
 * 带 `depth` 的 assignment 查询：先在 `page` 里按 `WHERE` / `ORDER BY created_at DESC` / `LIMIT` 取一页，
 * 再从页内那些行**往上**数 `parent_work_id` 的边。只爬这一页的链，不是全表；成环由 `steps < DEPTH_LIMIT` 兜住。
 *
 * 派生列 `depth`：完整到根 = 边数 + 1；断裂 / 成环 / 超限 = 已数到的边数 + 2（与 {@link assignmentDepth}
 * 同一条「至少」规则，两边不会一个 0 一个 1）。外层 `ORDER BY` 与页的 `ORDER BY` 同一个方向：
 * 页只有 `LIMIT` 条，重排一次很便宜，不依赖 CTE 的物化顺序。
 */
export function encodeWorkCursor(cursor: WorkPageCursor): string {
  return Buffer.from(JSON.stringify({ c: cursor.createdAt, i: cursor.id }), 'utf8').toString('base64url');
}

export function decodeWorkCursor(raw: string): WorkPageCursor | undefined {
  try {
    const parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) as { c?: unknown; i?: unknown };
    if (typeof parsed?.c !== 'number' || !Number.isSafeInteger(parsed.c)) return undefined;
    if (typeof parsed?.i !== 'string' || parsed.i.length === 0) return undefined;
    return { createdAt: parsed.c, id: parsed.i };
  } catch {
    return undefined;
  }
}

function cursorPredicate(cursor: WorkPageCursor, params: (string | number)[]): string {
  params.push(cursor.createdAt, cursor.createdAt, cursor.id);
  return '(created_at < ? OR (created_at = ? AND id < ?))';
}

function assignmentSelectSql(predicate: string, params: (string | number)[], limit: number, tieBreakId = false): SqlQuery {
  const innerOrder = tieBreakId ? 'created_at DESC, id DESC' : 'created_at DESC';
  const outerOrder = tieBreakId ? 'page.created_at DESC, page.id DESC' : 'page.created_at DESC';
  return {
    sql: `WITH RECURSIVE
  page AS (
    SELECT * FROM work_items
     WHERE ${predicate}
     ORDER BY ${innerOrder}
     LIMIT ${limit}
  ),
  up(id, cur, steps) AS (
    SELECT id, parent_work_id, 0 FROM page
    UNION ALL
    SELECT up.id, p.parent_work_id, up.steps + 1
      FROM up JOIN work_items AS p ON p.id = up.cur
     WHERE up.steps < ${DEPTH_LIMIT}
  ),
  walk AS (SELECT id, MAX(steps) AS steps, MAX(cur IS NULL) AS complete FROM up GROUP BY id)
SELECT page.*, COALESCE(walk.steps + CASE WHEN walk.complete = 1 THEN 1 ELSE 2 END, ${DEPTH_UNRESOLVED}) AS depth
  FROM page LEFT JOIN walk ON walk.id = page.id
 ORDER BY ${outerOrder}`,
    params,
  };
}

function buildAssignmentWhere(filter: TaskQuery): { predicate: string; params: (string | number)[] } {
  const where: string[] = ["kind = 'assignment'"];
  const params: (string | number)[] = [];
  if (filter.botId) {
    where.push('(executor_bot_id = ? OR owner_bot_id = ?)');
    params.push(filter.botId, filter.botId);
  }
  if (filter.crossBot) {
    where.push('owner_bot_id != executor_bot_id');
  }
  if (filter.fromBotId) {
    where.push('owner_bot_id = ?');
    params.push(filter.fromBotId);
  }
  if (filter.fromConversationId) {
    where.push('origin_conversation_id = ?');
    params.push(filter.fromConversationId);
  }
  if (filter.executionConversationId) {
    where.push(EXECUTION_CONVERSATION_SQL);
    params.push(filter.executionConversationId, filter.executionConversationId);
  }
  if (filter.taskConversationId) {
    where.push('session_conversation_id = ?');
    params.push(filter.taskConversationId);
  }
  if (filter.status) where.push(statusPredicate('status', filter.status, params));
  if (filter.since !== undefined) {
    where.push('created_at >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    where.push('created_at <= ?');
    params.push(filter.until);
  }
  if (filter.cursor) {
    where.push(cursorPredicate(filter.cursor, params));
  }
  return { predicate: where.join(' AND '), params };
}

/**
 * `listTasks()` 要跑的语句（§3.2 第一行）：**所有**过滤条件都下推到 `WHERE`，最后一个 `LIMIT`。
 *
 * 列对应：`botId` 两边都算（`executor_bot_id` / `owner_bot_id`）、`fromBotId` → `owner_bot_id`、
 * `fromConversationId` → `origin_conversation_id`、`executionConversationId` → {@link EXECUTION_CONVERSATION_SQL}、
 * `taskConversationId` → `session_conversation_id`（**只**命中真有工单会话的行；历史「会话等于 DM」的行已经
 * 收成 NULL，按 DM 找要用 `executionConversationId`）。
 *
 * 导出是为了让测试 `EXPLAIN QUERY PLAN` 的跑**同一段文本**：拿手抄的副本去验索引什么也证不了（同 `db.ts`）。
 */
export function assignmentListSql(filter: TaskQuery = {}): SqlQuery {
  const { predicate, params } = buildAssignmentWhere(filter);
  return assignmentSelectSql(predicate, params, pageSize(filter.limit), Boolean(filter.cursor));
}

export function assignmentPagedListSql(filter: TaskQuery = {}): SqlQuery {
  const { predicate, params } = buildAssignmentWhere(filter);
  return assignmentSelectSql(predicate, params, pageSize(filter.limit), true);
}

/** Real total/active counts for assignments matching `filter` (ignores `status` / `cursor` / `limit`). */
export function assignmentCountsSql(filter: Omit<TaskQuery, 'status' | 'cursor' | 'limit'> = {}): SqlQuery {
  const { predicate, params } = buildAssignmentWhere(filter);
  return {
    sql: `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END), 0) AS active FROM work_items WHERE ${predicate}`,
    params,
  };
}

/**
 * `getTask()` / `tasksByRuntimeId()` 那种单行读的 assignment 语句（同样带 `depth`）。
 *
 * `LIMIT 1` 让父链只爬一条：主键命中后 CTE 里只有一行种子。
 */
export function assignmentByIdSql(id: string): SqlQuery {
  return assignmentSelectSql("kind = 'assignment' AND id = ?", [id], 1);
}

// ---------------------------------------------------------------- SQL（subagent）

function buildSubagentWhere(filter: SubagentQuery): { predicate: string; params: (string | number)[] } {
  const where: string[] = ["kind = 'subagent'"];
  const params: (string | number)[] = [];
  if (filter.botId) {
    where.push('executor_bot_id = ?');
    params.push(filter.botId);
  }
  if (filter.parentConversationId) {
    where.push('origin_conversation_id = ?');
    params.push(filter.parentConversationId);
  }
  if (filter.subagentConversationId) {
    where.push('session_conversation_id = ?');
    params.push(filter.subagentConversationId);
  }
  if (filter.status) where.push(statusPredicate('status', filter.status, params));
  if (filter.since !== undefined) {
    where.push('created_at >= ?');
    params.push(filter.since);
  }
  if (filter.until !== undefined) {
    where.push('created_at <= ?');
    params.push(filter.until);
  }
  if (filter.cursor) {
    where.push(cursorPredicate(filter.cursor, params));
  }
  return { predicate: where.join(' AND '), params };
}

/**
 * `listSubagents()` 要跑的语句（§3.2 中表）：同样全部下推。
 *
 * 列对应：`botId` → `executor_bot_id`（= `owner_bot_id`，分身两列同值）、
 * `parentConversationId` → `origin_conversation_id`、`subagentConversationId` → `session_conversation_id`。
 * 分身没有 `depth`（`SubagentRun` 没这个字段），所以不加父链 CTE。
 */
export function subagentListSql(filter: SubagentQuery = {}): SqlQuery {
  const { predicate, params } = buildSubagentWhere(filter);
  const order = filter.cursor ? 'created_at DESC, id DESC' : 'created_at DESC';
  return {
    sql: `SELECT * FROM work_items WHERE ${predicate} ORDER BY ${order} LIMIT ${pageSize(filter.limit)}`,
    params,
  };
}

export function subagentPagedListSql(filter: SubagentQuery = {}): SqlQuery {
  const { predicate, params } = buildSubagentWhere(filter);
  return {
    sql: `SELECT * FROM work_items WHERE ${predicate} ORDER BY created_at DESC, id DESC LIMIT ${pageSize(filter.limit)}`,
    params,
  };
}

/** Real total/active counts for subagent runs matching `filter` (ignores `status` / `cursor` / `limit`). */
export function subagentCountsSql(filter: Omit<SubagentQuery, 'status' | 'cursor' | 'limit'> = {}): SqlQuery {
  const { predicate, params } = buildSubagentWhere(filter);
  return {
    sql: `SELECT COUNT(*) AS total, COALESCE(SUM(CASE WHEN status IN ('queued', 'running') THEN 1 ELSE 0 END), 0) AS active FROM work_items WHERE ${predicate}`,
    params,
  };
}

