import type { DatabaseSync } from 'node:sqlite';
import { createLogger } from '../log.js';
import { createWorkItemTrashSchema } from './retention-trash.js';
import { createThreadIndexSchema } from '../db/thread-index.js';
import { createDmTopicsSchema } from './dm-topics-index.js';
import { createUsageSchema } from './usage-ledger.js';
import { createSwarmsSchema } from './swarms.js';
import { createReceiptOutboxSchema } from './receipt-outbox/index.js';
import { createAcpPendingWakesSchema } from './acp-pending-wakes.js';

const log = createLogger('db');

/**
 * `PRAGMA user_version` this build writes into `bot.db` after `migrate()`.
 *
 * **Bump it with every structural change to `bot.db`** — a table, column or index added, dropped or changed,
 * whether it lands in `migrate()` or in `bootWorkItems()` (which owns `work_items` / `work_ledger_meta` /
 * `work_item_events`). `test/db-schema-version.test.ts` fingerprints the schema of a freshly booted data dir and
 * fails when the fingerprint moves without a bump; `npm run db:schema-snapshot -- --update` records the new one.
 * It is what `/health`'s `migrations.version` reports (G-6): a file stamped *older* than the code is the one state
 * worth alerting on.
 *
 * History (append a line per bump):
 * - 1: everything up to v0.7.1 (the number never moved while tables and columns were added).
 * - 2: fresh installs no longer create `tasks` / `subagent_runs` / `scheduled_task_runs`; the ledger starts at
 *   `phase=cleaned`, and old instances drop those tables at boot once step 7's gates pass (`work-items-boot.ts`).
 * - 3: add `bot_read_watermarks` for cross-device unread sync.
 * - 4: add `secret_requests` metadata table (no secret plaintext ever stored).
 * - 5: add `follow_ups`, `webhook_endpoints`, and `webhook_events` tables; add durable deferred
 *   approval columns and grant lookup indexes on `approvals`.
 * - 6: add partial index `idx_work_decisions_parent_open` on `work_decisions(parent_conversation_id)`
 *   for open decisions queried on every user message.
 * - 7: add `receipts` and `receipt_work_items` single-writer receipt outbox tables (D258).
 * - 8: add partial index `idx_receipts_late_landing` on `receipts(next_check_at) WHERE status = 'exhausted'`
 *   for the late-landing watch window swept every 60 s (#499).
 * - 9: add `receipts.withdrawn_at` — the durable Stop-withdrawal intent (#512-1) that keeps a receipt from being
 *   given up when the process dies between the withdrawal and `recoverWithdrawn`.
 * - 10: record DM card-hold release watermarks independently of card/authorization state (D259).
 * - 11: add \`dm_topics\` and \`dm_topic_state\` derived incremental topic index tables (D274).
 * - 12: add \`background_jobs\` table for managed background shell execution.
 * - 13: add \`background_jobs.pid\` column for orphan process cleanup on boot.
 * - 14: add \`acp_usage_cursor\` table for per-ACP-session cumulative token baseline tracking.
 * - 15: add \`background_jobs.pid_identity\` so boot cleanup can refuse signals to a reused PID.
 * - 16: add \`background_jobs.kind\` / \`acp_agent\` / \`acp_session_id\` for delegated ACP agent jobs.
 * - 17: add \`swarms\`, \`swarm_members\`, \`swarm_messages\`, and \`swarm_wakes\` tables for bounded native Swarm rooms.
 * - 18: add \`swarm_members.acp_agent_id\` for external ACP agent members (empty = native model member).
 * - 19: add `swarms.max_depth` / `swarms.max_children_per_member` and `swarm_members.parent_name` / `swarm_members.depth` for configurable worker hierarchy.
 * - 20: add `swarms.coordinator_work_conversation_id` (coordinator independent work conversation) and its index.
 * - 21: add `acp_pending_wakes` table for durable ACP webhook, follow-up, and secret-answer wake recovery (#979).
 * - 22: add the `feishu_*` tables (`feishu-schema.ts`) and `approvals.requested_by`.
 * - 23: add nullable `swarm_messages.verdict` and `swarm_messages.reviewed_json` columns plus partial review index.
 * - 24: widen partial index `idx_swarm_messages_review` to include `update` for rejected-to-pending_review transitions.
 * - 25: move `feishu_*` tables out of `bot.db` into `kernel-plugins/feishu`'s plugin database `feishu.db` (legacy tables left untouched for rollback safety).
 * - 26: add nullable `model_provider`, `model_id`, `model_name`, and `thinking_level` columns to `scheduled_tasks` for per-schedule execution overrides.
 */
export const BOT_DB_SCHEMA_VERSION = 26;

/**
 * 定时任务的结果投递与槽位列（S-a / S-b，D151）。
 *
 * 和 `migrateTurnLimitColumns()` 一样：先 `PRAGMA table_info`，缺列才 `ALTER TABLE … ADD COLUMN`，所以旧
 * `bot.db` 在进程不停的情况下原地升级；新库的 `CREATE TABLE` 已经带着同名列，跑一遍是 no-op。两处定义必须一致。
 *
 * - `scheduled_tasks.deliver` 默认 `'wake'`：列不存在时写下的每一行都是旧行为（先卡片、再叫醒），所以旧计划
 *   升级后语义不变，不需要回填；`create()` 显式写 `'card'`。
 * - 定时运行的槽位列与唯一索引已统一在 `work_items` 中维护（D232 已移除旧三表迁移）。
 */
function migrateScheduledDelivery(db: DatabaseSync): void {
  const taskColumns = new Set(
    (db.prepare('PRAGMA table_info(scheduled_tasks)').all() as { name: string }[]).map((column) => column.name),
  );
  if (!taskColumns.has('deliver')) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN deliver TEXT NOT NULL DEFAULT 'wake'");
    log.info("added scheduled_tasks.deliver (default 'wake')");
  }
  // S-d：`app.routine`（长期睡着的闹钟）的缓存列。**可空、不默认**：列不存在时写下的每一行都没有闹钟，
  // 启动对账（`SchedulerService.ensureRoutines`）按 `inspect()` 认领，不靠这一列做真值。
  if (!taskColumns.has('routine_task_id')) {
    db.exec('ALTER TABLE scheduled_tasks ADD COLUMN routine_task_id TEXT');
    log.info('added scheduled_tasks.routine_task_id');
  }
  // S-e（D181）：运行上下文。旧行读成 `fresh` 就是它们一直以来的行为（每次一个新会话），所以只补列、不回填。
  // 回滚口径：revert 代码，**列留着不 DROP**（旧代码不读它，留着零影响）。
  if (!taskColumns.has('context')) {
    db.exec("ALTER TABLE scheduled_tasks ADD COLUMN context TEXT NOT NULL DEFAULT 'fresh'");
    log.info("added scheduled_tasks.context (default 'fresh')");
  }
  // S-f / D182：`NULL` = 没有检查在飞，与列不存在时的行为一致（旧代码不读这一列，回滚时留着无害）。
  if (!taskColumns.has('check_run_id')) {
    db.exec('ALTER TABLE scheduled_tasks ADD COLUMN check_run_id TEXT');
    log.info('added scheduled_tasks.check_run_id');
  }
  // v26：单计划可选模型/思考等级覆写；全部可空，NULL = 跟随所属 Bot 当前默认。
  const modelCols: Array<[string, string]> = [
    ['model_provider', 'TEXT'],
    ['model_id', 'TEXT'],
    ['model_name', 'TEXT'],
    ['thinking_level', 'TEXT'],
  ];
  for (const [col, def] of modelCols) {
    if (!taskColumns.has(col)) {
      db.exec(`ALTER TABLE scheduled_tasks ADD COLUMN ${col} ${def}`);
      log.info(`added scheduled_tasks.${col}`);
    }
  }
}

function migrateBackgroundJobs(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(background_jobs)').all() as { name: string }[]).map((column) => column.name),
  );
  if (!cols.has('pid')) {
    db.exec('ALTER TABLE background_jobs ADD COLUMN pid INTEGER');
    log.info('added background_jobs.pid');
  }
  if (!cols.has('pid_identity')) {
    db.exec('ALTER TABLE background_jobs ADD COLUMN pid_identity TEXT');
    log.info('added background_jobs.pid_identity');
  }
  // v16：托管任务不再只有 shell。旧行都是 shell 命令，所以 `kind` 的默认值就是它们的真实语义（不回填）；
  // `acp_agent` / `acp_session_id` 留空串：shell 行没有外部智能体，旧代码也不读这两列（回滚时留着无害）。
  if (!cols.has('kind')) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN kind TEXT NOT NULL DEFAULT 'shell'");
    log.info("added background_jobs.kind (default 'shell')");
  }
  if (!cols.has('acp_agent')) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN acp_agent TEXT NOT NULL DEFAULT ''");
    log.info('added background_jobs.acp_agent');
  }
  if (!cols.has('acp_session_id')) {
    db.exec("ALTER TABLE background_jobs ADD COLUMN acp_session_id TEXT NOT NULL DEFAULT ''");
    log.info('added background_jobs.acp_session_id');
  }
}

function migrateSwarmMembers(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(swarm_members)').all() as { name: string }[]).map((column) => column.name),
  );
  // v18：外部 ACP 智能体成员。旧行都是原生模型成员，所以默认空串就是它们的真实语义（不回填）；
  // 回滚口径：revert 代码，**列留着不 DROP**（旧代码不读它，留着零影响）。
  if (!cols.has('acp_agent_id')) {
    db.exec("ALTER TABLE swarm_members ADD COLUMN acp_agent_id TEXT NOT NULL DEFAULT ''");
    log.info('added swarm_members.acp_agent_id');
  }
  // v19：Swarm 成员可配置层级分裂。旧行都是协调者直属的顶层成员（parent_name = '', depth = 1）。
  if (!cols.has('parent_name')) {
    db.exec("ALTER TABLE swarm_members ADD COLUMN parent_name TEXT NOT NULL DEFAULT ''");
    log.info('added swarm_members.parent_name');
  }
  if (!cols.has('depth')) {
    db.exec('ALTER TABLE swarm_members ADD COLUMN depth INTEGER NOT NULL DEFAULT 1');
    log.info('added swarm_members.depth');
  }
  const swarmCols = new Set(
    (db.prepare('PRAGMA table_info(swarms)').all() as { name: string }[]).map((column) => column.name),
  );
  if (!swarmCols.has('max_depth')) {
    db.exec('ALTER TABLE swarms ADD COLUMN max_depth INTEGER NOT NULL DEFAULT 2');
    log.info('added swarms.max_depth');
  }
  if (!swarmCols.has('max_children_per_member')) {
    db.exec('ALTER TABLE swarms ADD COLUMN max_children_per_member INTEGER NOT NULL DEFAULT 6');
    log.info('added swarms.max_children_per_member');
  }
}


function migrateSwarmCoordinatorConversation(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(swarms)').all() as { name: string }[]).map((column) => column.name),
  );
  // v20：协调者独立工作会话。旧行空串 = 旧行为（仍在主对话投递），下一轮唤醒时懒创建；回滚只 revert 代码，列留着不 DROP。
  if (!cols.has('coordinator_work_conversation_id')) {
    db.exec("ALTER TABLE swarms ADD COLUMN coordinator_work_conversation_id TEXT NOT NULL DEFAULT ''");
    log.info('added swarms.coordinator_work_conversation_id');
  }
  db.exec(
    'CREATE INDEX IF NOT EXISTS idx_swarms_work_conv ON swarms(coordinator_work_conversation_id)',
  );
}

function migrateSwarmMessages(db: DatabaseSync): void {
  const cols = new Set(
    (db.prepare('PRAGMA table_info(swarm_messages)').all() as { name: string }[]).map((column) => column.name),
  );
  // v23: structured review verdicts on swarm_messages. Legacy rows stay NULL (neutral verdict).
  if (!cols.has('verdict')) {
    db.exec("ALTER TABLE swarm_messages ADD COLUMN verdict TEXT CHECK (verdict IS NULL OR verdict IN ('pass', 'fail'))");
    log.info('added swarm_messages.verdict');
  }
  if (!cols.has('reviewed_json')) {
    db.exec('ALTER TABLE swarm_messages ADD COLUMN reviewed_json TEXT');
    log.info('added swarm_messages.reviewed_json');
  }
  // v24: widen partial index to cover non-fallback update messages that resubmit to verifier/rejector.
  const reviewIndex = db
    .prepare("SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_swarm_messages_review'")
    .get() as { sql?: string } | undefined;
  if (!reviewIndex?.sql?.includes("'update'")) {
    db.exec('DROP INDEX IF EXISTS idx_swarm_messages_review');
    db.exec(
      "CREATE INDEX IF NOT EXISTS idx_swarm_messages_review ON swarm_messages(swarm_id, seq) WHERE kind IN ('verdict', 'handoff', 'update', 'brief')",
    );
  }
}

function migrateDeferredApprovals(db: DatabaseSync): void {
  const approvalColumns = new Set(
    (db.prepare('PRAGMA table_info(approvals)').all() as { name: string }[]).map((column) => column.name),
  );
  const additions: Array<[string, string]> = [
    ['call_id', 'TEXT'],
    ['args_hash', "TEXT NOT NULL DEFAULT ''"],
    ['remember', 'INTEGER NOT NULL DEFAULT 0'],
    ['resolved_at', 'INTEGER'],
    ['consumed_at', 'INTEGER'],
    ['notified_at', 'INTEGER'],
    ['requested_by', 'TEXT'],
  ];
  for (const [column, definition] of additions) {
    if (!approvalColumns.has(column)) {
      db.exec(`ALTER TABLE approvals ADD COLUMN ${column} ${definition}`);
      log.info(`added approvals.${column}`);
    }
  }
  db.exec(`
    CREATE INDEX IF NOT EXISTS approvals_conv_status ON approvals(conversation_id, status);
    CREATE INDEX IF NOT EXISTS approvals_grant_lookup ON approvals(bot_id, conversation_id, tool, capability, args_hash, status, consumed_at);
  `);
}

export function migrateBotDb(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      task_id TEXT,
      call_id TEXT,
      tool TEXT NOT NULL,
      capability TEXT NOT NULL,
      args TEXT NOT NULL,
      args_hash TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      remember INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      decided_at INTEGER,
      decided_by TEXT,
      resolved_at INTEGER,
      consumed_at INTEGER,
      notified_at INTEGER,
      requested_by TEXT
    );
    CREATE INDEX IF NOT EXISTS approvals_status ON approvals(status);

    CREATE TABLE IF NOT EXISTS audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      conversation_id TEXT,
      task_id TEXT,
      tool TEXT NOT NULL,
      capability TEXT NOT NULL,
      decision TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS audit_ts ON audit(ts);

    -- 技能保存审计（K-d / D159）：只记动作与摘要，不存正文。旧代码不读这张表，回滚时留着即可。
    CREATE TABLE IF NOT EXISTS skill_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts INTEGER NOT NULL,
      bot_id TEXT NOT NULL,
      name TEXT NOT NULL,
      op TEXT NOT NULL,
      overwrite INTEGER NOT NULL DEFAULT 0,
      conversation_id TEXT,
      summary TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS skill_events_bot ON skill_events(bot_id, ts);

    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      title TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule_kind TEXT NOT NULL,
      cron_expr TEXT NOT NULL DEFAULT '',
      every_ms INTEGER,
      at_ms INTEGER,
      timezone TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      delete_after_run INTEGER NOT NULL DEFAULT 0,
      -- 结果投递方式（S-a / D151）：'card' | 'wake'。默认 wake：列新增之前的旧行全都读成 wake。
      deliver TEXT NOT NULL DEFAULT 'wake',
      -- 运行上下文（S-e / D181）：'fresh' 每次新开一个 routine 会话，'continue' 复用同一只。
      -- 列新增之前写下的每一行都是「每次新会话」，所以默认值就是旧行为。
      context TEXT NOT NULL DEFAULT 'fresh',
      running_run_id TEXT,
      runtime_task_id TEXT,
      routine_task_id TEXT,
      -- 正在跑的那一次检查（S-f / D182）。列新增之前写下的行全是 NULL = 从来不跑检查。
      check_run_id TEXT,
      -- v26：单计划可选模型/思考等级覆写；全部可空，NULL = 跟随所属 Bot 当前默认。
      model_provider TEXT,
      model_id TEXT,
      model_name TEXT,
      thinking_level TEXT,
      next_run_at INTEGER,
      last_run_at INTEGER,
      last_status TEXT,
      last_result TEXT NOT NULL DEFAULT '',
      last_error TEXT NOT NULL DEFAULT '',
      run_count INTEGER NOT NULL DEFAULT 0,
      consecutive_failures INTEGER NOT NULL DEFAULT 0,
      created_by TEXT NOT NULL DEFAULT 'user',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS scheduled_tasks_bot ON scheduled_tasks(bot_id);
    CREATE INDEX IF NOT EXISTS scheduled_tasks_due ON scheduled_tasks(enabled, next_run_at);
  `);

  db.exec(`
    -- 决定卡（C1-d / D148）：report_to_user 的 kind: 'decision' 写成功时插一行。
    -- 主键是 entry id（不带前缀）；幂等键 decision:<progressId> 只用在提问会话的 requestId 上。
    CREATE TABLE IF NOT EXISTS work_decisions (
      progress_id TEXT PRIMARY KEY,
      work_id TEXT NOT NULL,
      parent_conversation_id TEXT NOT NULL,
      asker_conversation_id TEXT NOT NULL,
      closed_reason TEXT NOT NULL DEFAULT '',
      answer_option_id TEXT NOT NULL DEFAULT '',
      answer_text TEXT NOT NULL DEFAULT '',
      answered_at INTEGER,
      created_at INTEGER NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_work_decisions_work ON work_decisions(work_id);
    CREATE INDEX IF NOT EXISTS idx_work_decisions_parent_open
      ON work_decisions(parent_conversation_id)
      WHERE answered_at IS NULL AND closed_reason = '';

    -- 进展限频（C1-d）：一个桶 = <目标会话 id>:<工作键>，只记真正写出的 progress / plan_change。
    CREATE TABLE IF NOT EXISTS work_progress_rate (bucket TEXT PRIMARY KEY, last_at INTEGER NOT NULL);

    -- D259: a released wait must not be reinstated by an old pending card, including after restart.
    CREATE TABLE IF NOT EXISTS card_hold_releases (
      conversation_id TEXT PRIMARY KEY,
      released_at INTEGER NOT NULL
    );

    -- 跨端已读水线：每个 Bot 在服务端保存最新的已读 entry seq，只增不减。
    CREATE TABLE IF NOT EXISTS bot_read_watermarks (
      bot_id TEXT PRIMARY KEY,
      read_seq INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );

    -- 凭据请求元数据（仅存请求状态与键名/用途，绝不存凭据明文）。
    CREATE TABLE IF NOT EXISTS secret_requests (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      key_name TEXT NOT NULL,
      label TEXT NOT NULL DEFAULT '',
      reason TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'pending',
      created_at INTEGER NOT NULL,
      resolved_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_secret_requests_bot ON secret_requests(bot_id, created_at);
    CREATE INDEX IF NOT EXISTS idx_secret_requests_conv ON secret_requests(conversation_id, created_at);

    -- 轻量一次性会话跟进提醒（不进用户的定时任务列表）。
    CREATE TABLE IF NOT EXISTS follow_ups (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      reason TEXT NOT NULL,
      fire_at INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      runtime_task_id TEXT,
      created_at INTEGER NOT NULL,
      fired_at INTEGER,
      cancelled_at INTEGER,
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE INDEX IF NOT EXISTS idx_follow_ups_status_fire ON follow_ups(status, fire_at);
    CREATE INDEX IF NOT EXISTS idx_follow_ups_conv ON follow_ups(conversation_id, status, fire_at);
    CREATE INDEX IF NOT EXISTS idx_follow_ups_bot ON follow_ups(bot_id, created_at);

    -- 外部 Webhook 端点配置（密钥哈希与元数据）。
    CREATE TABLE IF NOT EXISTS webhook_endpoints (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      name TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'generic',
      secret_hash TEXT NOT NULL,
      secret_prefix TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      last_event_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_webhook_endpoints_bot ON webhook_endpoints(bot_id, created_at);

    -- 外部 Webhook 事件收件箱（202 快速入库 + 幂等去重 + 后台串行批处理）。
    CREATE TABLE IF NOT EXISTS webhook_events (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      endpoint_id TEXT NOT NULL,
      source TEXT NOT NULL,
      external_event_id TEXT,
      event_type TEXT NOT NULL DEFAULT '',
      headers_json TEXT NOT NULL DEFAULT '{}',
      payload_json TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'pending',
      batch_id TEXT,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      processed_at INTEGER,
      error TEXT NOT NULL DEFAULT ''
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_webhook_events_dedup
      ON webhook_events(bot_id, source, external_event_id)
      WHERE external_event_id IS NOT NULL;
    CREATE INDEX IF NOT EXISTS idx_webhook_events_pending
      ON webhook_events(bot_id, status, created_at);

    -- 平台托管的启动后执行（bash / remote_bash / acp_run 的 background / waitSec 模式）。
    CREATE TABLE IF NOT EXISTS background_jobs (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL,
      kind TEXT NOT NULL DEFAULT 'shell',
      acp_agent TEXT NOT NULL DEFAULT '',
      acp_session_id TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      command TEXT NOT NULL,
      env_id TEXT NOT NULL DEFAULT 'local',
      cwd TEXT NOT NULL DEFAULT '',
      daemon INTEGER NOT NULL DEFAULT 0,
      notify_on_exit INTEGER NOT NULL DEFAULT 1,
      timeout_sec INTEGER NOT NULL DEFAULT 14400,
      status TEXT NOT NULL DEFAULT 'running',
      pid INTEGER,
      pid_identity TEXT,
      exit_code INTEGER,
      log_path TEXT NOT NULL DEFAULT '',
      output_bytes INTEGER NOT NULL DEFAULT 0,
      tail_preview TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      notified_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS background_jobs_conv_status ON background_jobs(conversation_id, status, created_at);
    CREATE INDEX IF NOT EXISTS background_jobs_bot_status ON background_jobs(bot_id, status, created_at);

  `);

  migrateScheduledDelivery(db);
  migrateDeferredApprovals(db);
  migrateBackgroundJobs(db);
  // P-e 前半（D176）：终态工单 / 分身的回收站（`db/retention-trash.ts`）。
  //
  // 纯增量表：旧代码不读它，`IF NOT EXISTS` 让每次 open 都是 no-op。老库第一次启动就在这里补上，不靠另一条迁移。
  createWorkItemTrashSchema(db);
  // P-b（D178）：线程索引从 `app.thread-index` 文档挪到 `db/thread-index.ts` 的 `thread_index` 表。
  //
  // 同一条口径：纯增量表，旧代码不读它，`IF NOT EXISTS` 让每次 open 都是 no-op。表里的行由文档补齐
  // （`ThreadService.reconcileThreadIndex()`，启动时一次）。
  createThreadIndexSchema(db);
  // 历史话题增量索引（D274）：派生读模型，由 `ThreadQuery.syncDmTopics` 按水位增量维护。
  createDmTopicsSchema(db);
  // G-7 / R-01 段 1：`usage_daily` + `usage_cursor`（`db/usage-ledger.ts`）。同一条纯增量口径：
  // 旧代码不读这两张表，`IF NOT EXISTS` 让每次 open 都是 no-op。
  createUsageSchema(db);
  createReceiptOutboxSchema(db);
  createSwarmsSchema(db);
  migrateSwarmMembers(db);
  migrateSwarmCoordinatorConversation(db);
  migrateSwarmMessages(db);
  createAcpPendingWakesSchema(db);
  // Stamped after every step above has run, so `/health` can tell an old file from an up-to-date one.
  db.exec(`PRAGMA user_version = ${BOT_DB_SCHEMA_VERSION}`);
}
