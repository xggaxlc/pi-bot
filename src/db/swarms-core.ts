import type { DatabaseSync } from 'node:sqlite';
import type {
  SwarmMemberCounts,
  SwarmMemberRole,
  SwarmMemberState,
  SwarmMemberView,
  SwarmMessageKind,
  SwarmMessageView,
  SwarmOverview,
  SwarmStatus,
  SwarmView,
  SwarmWakeStatus,
  SwarmWorkspaceMode,
} from '../contracts/swarm.js';
import { normalizeSwarmOverviewForStatus } from '../contracts/swarm.js';
import { cachedPrepare } from '../util/db.js';

export interface SwarmRow {
  id: string;
  botId: string;
  coordinatorConversationId: string;
  coordinatorWorkConversationId: string;
  title: string;
  goal: string;
  envId: string;
  repoPath: string;
  status: SwarmStatus;
  pauseReason: string;
  maxMembers: number;
  maxConcurrent: number;
  maxBoardMessages: number;
  botMessageCount: number;
  maxAutoWakes: number;
  autoWakeCount: number;
  maxDepth: number;
  maxChildrenPerMember: number;
  deadlineAt?: number;
  boardSeq: number;
  overview?: SwarmOverview;
  createdAt: number;
  updatedAt: number;
  closedAt?: number;
}

export interface SwarmWakeRow {
  id: string;
  swarmId: string;
  memberName: string;
  fromSeq: number;
  toSeq: number;
  urgent: boolean;
  status: SwarmWakeStatus;
  requestId: string;
  runtimeTaskId: string;
  error: string;
  createdAt: number;
  startedAt?: number;
  finishedAt?: number;
}

/** 幂等建表与索引：纯增量表，旧代码不读，`IF NOT EXISTS` 让每次 open 都是 no-op。 */
export function createSwarmsSchema(db: DatabaseSync): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS swarms (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      coordinator_conversation_id TEXT NOT NULL,
      coordinator_work_conversation_id TEXT NOT NULL DEFAULT '',
      title TEXT NOT NULL,
      goal TEXT NOT NULL,
      env_id TEXT NOT NULL DEFAULT 'local',
      repo_path TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL CHECK (status IN ('active', 'paused', 'closing', 'completed', 'cancelled')),
      pause_reason TEXT NOT NULL DEFAULT '',
      max_members INTEGER NOT NULL DEFAULT 48,
      max_concurrent INTEGER NOT NULL DEFAULT 8,
      max_board_messages INTEGER NOT NULL DEFAULT 400,
      bot_message_count INTEGER NOT NULL DEFAULT 0,
      max_auto_wakes INTEGER NOT NULL DEFAULT 160,
      auto_wake_count INTEGER NOT NULL DEFAULT 0,
      max_depth INTEGER NOT NULL DEFAULT 2,
      max_children_per_member INTEGER NOT NULL DEFAULT 6,
      deadline_at INTEGER,
      board_seq INTEGER NOT NULL DEFAULT 0,
      overview_json TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      closed_at INTEGER
    );
    CREATE UNIQUE INDEX IF NOT EXISTS idx_swarms_active_dm
      ON swarms(coordinator_conversation_id)
      WHERE status IN ('active', 'paused', 'closing');
    CREATE INDEX IF NOT EXISTS idx_swarms_bot ON swarms(bot_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS swarm_members (
      swarm_id TEXT NOT NULL,
      name TEXT NOT NULL,
      bot_id TEXT NOT NULL,
      conversation_id TEXT NOT NULL UNIQUE,
      role TEXT NOT NULL CHECK (role IN ('worker', 'verifier')),
      state TEXT NOT NULL CHECK (state IN ('working', 'waiting', 'stopped', 'killed')),
      model_provider TEXT NOT NULL DEFAULT '',
      model_id TEXT NOT NULL DEFAULT '',
      thinking_level TEXT NOT NULL DEFAULT '',
      acp_agent_id TEXT NOT NULL DEFAULT '',
      forked_from TEXT NOT NULL DEFAULT '',
      parent_name TEXT NOT NULL DEFAULT '',
      depth INTEGER NOT NULL DEFAULT 1,
      workspace_mode TEXT NOT NULL DEFAULT 'inherit' CHECK (workspace_mode IN ('inherit', 'worktree')),
      workspace_path TEXT NOT NULL DEFAULT '',
      workspace_branch TEXT NOT NULL DEFAULT '',
      base_commit TEXT NOT NULL DEFAULT '',
      last_delivered_seq INTEGER NOT NULL DEFAULT 0,
      last_read_seq INTEGER NOT NULL DEFAULT 0,
      active_wake_id TEXT NOT NULL DEFAULT '',
      wake_count INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      killed_at INTEGER,
      PRIMARY KEY (swarm_id, name)
    );
    CREATE INDEX IF NOT EXISTS idx_swarm_members_conv ON swarm_members(conversation_id);
    CREATE INDEX IF NOT EXISTS idx_swarm_members_bot ON swarm_members(bot_id, state);

    CREATE TABLE IF NOT EXISTS swarm_messages (
      swarm_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      author TEXT NOT NULL,
      kind TEXT NOT NULL,
      mentions_json TEXT NOT NULL DEFAULT '[]',
      reply_to_seq INTEGER,
      urgent INTEGER NOT NULL DEFAULT 0,
      body TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (swarm_id, seq)
    );
    CREATE INDEX IF NOT EXISTS idx_swarm_messages_author ON swarm_messages(swarm_id, author, created_at DESC);

    CREATE TABLE IF NOT EXISTS swarm_wakes (
      id TEXT PRIMARY KEY,
      swarm_id TEXT NOT NULL,
      member_name TEXT NOT NULL,
      from_seq INTEGER NOT NULL,
      to_seq INTEGER NOT NULL,
      urgent INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK (status IN ('queued', 'running', 'done', 'failed', 'cancelled')),
      request_id TEXT NOT NULL UNIQUE,
      runtime_task_id TEXT NOT NULL DEFAULT '',
      error TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER
    );
    CREATE INDEX IF NOT EXISTS idx_swarm_wakes_dispatch ON swarm_wakes(swarm_id, status, urgent DESC, created_at ASC);
    CREATE INDEX IF NOT EXISTS idx_swarm_wakes_member ON swarm_wakes(swarm_id, member_name, status);
  `);
}

export function runInTx<T>(db: DatabaseSync, fn: () => T): T {
  db.exec('BEGIN IMMEDIATE');
  try {
    const result = fn();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // ignore rollback error after failed commit
    }
    throw error;
  }
}

function parseOverview(raw: unknown): SwarmOverview | undefined {
  if (typeof raw !== 'string' || !raw.trim()) return undefined;
  try {
    const parsed = JSON.parse(raw) as SwarmOverview;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.groups)) return undefined;
    return parsed;
  } catch {
    return undefined;
  }
}

export function parseMentions(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw.trim()) return [];
  try {
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string' && item.length > 0);
  } catch {
    return [];
  }
}

function mapSwarmRow(row: Record<string, unknown>): SwarmRow {
  const overview = parseOverview(row.overview_json);
  const deadlineAt = typeof row.deadline_at === 'number' && Number.isFinite(row.deadline_at) ? row.deadline_at : undefined;
  const closedAt = typeof row.closed_at === 'number' && Number.isFinite(row.closed_at) ? row.closed_at : undefined;
  return {
    id: String(row.id),
    botId: String(row.bot_id),
    coordinatorConversationId: String(row.coordinator_conversation_id),
    coordinatorWorkConversationId: String(row.coordinator_work_conversation_id ?? ''),
    title: String(row.title),
    goal: String(row.goal),
    envId: String(row.env_id ?? 'local'),
    repoPath: String(row.repo_path ?? ''),
    status: String(row.status) as SwarmStatus,
    pauseReason: String(row.pause_reason ?? ''),
    maxMembers: Number(row.max_members ?? 48),
    maxConcurrent: Number(row.max_concurrent ?? 8),
    maxBoardMessages: Number(row.max_board_messages ?? 400),
    botMessageCount: Number(row.bot_message_count ?? 0),
    maxAutoWakes: Number(row.max_auto_wakes ?? 160),
    autoWakeCount: Number(row.auto_wake_count ?? 0),
    maxDepth: Number(row.max_depth ?? 2),
    maxChildrenPerMember: Number(row.max_children_per_member ?? 6),
    ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    boardSeq: Number(row.board_seq ?? 0),
    ...(overview ? { overview } : {}),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    ...(closedAt !== undefined ? { closedAt } : {}),
  };
}

function mapMemberRow(row: Record<string, unknown>): SwarmMemberView {
  const modelProvider = String(row.model_provider ?? '').trim();
  const modelId = String(row.model_id ?? '').trim();
  const thinkingLevel = String(row.thinking_level ?? '').trim();
  const acpAgentId = String(row.acp_agent_id ?? '').trim();
  const forkedFrom = String(row.forked_from ?? '').trim();
  const activeWakeId = String(row.active_wake_id ?? '').trim();
  const killedAt = typeof row.killed_at === 'number' && Number.isFinite(row.killed_at) ? row.killed_at : undefined;
  return {
    swarmId: String(row.swarm_id),
    name: String(row.name),
    botId: String(row.bot_id),
    conversationId: String(row.conversation_id),
    role: String(row.role) as SwarmMemberRole,
    state: String(row.state) as SwarmMemberState,
    ...(modelProvider ? { modelProvider } : {}),
    ...(modelId ? { modelId } : {}),
    ...(thinkingLevel ? { thinkingLevel } : {}),
    ...(acpAgentId ? { acpAgentId } : {}),
    ...(forkedFrom ? { forkedFrom } : {}),
    parentName: String(row.parent_name ?? '').trim(),
    depth: Math.max(1, Number(row.depth ?? 1) || 1),
    workspaceMode: String(row.workspace_mode ?? 'inherit') as SwarmWorkspaceMode,
    workspacePath: String(row.workspace_path ?? ''),
    workspaceBranch: String(row.workspace_branch ?? ''),
    baseCommit: String(row.base_commit ?? ''),
    lastDeliveredSeq: Number(row.last_delivered_seq ?? 0),
    lastReadSeq: Number(row.last_read_seq ?? 0),
    ...(activeWakeId ? { activeWakeId } : {}),
    wakeCount: Number(row.wake_count ?? 0),
    error: String(row.error ?? ''),
    createdAt: Number(row.created_at ?? 0),
    updatedAt: Number(row.updated_at ?? 0),
    ...(killedAt !== undefined ? { killedAt } : {}),
  };
}

export function mapMessageRow(row: Record<string, unknown>): SwarmMessageView {
  const replyToSeq = typeof row.reply_to_seq === 'number' && Number.isFinite(row.reply_to_seq) ? row.reply_to_seq : undefined;
  return {
    swarmId: String(row.swarm_id),
    seq: Number(row.seq),
    author: String(row.author),
    kind: String(row.kind) as SwarmMessageKind,
    mentions: parseMentions(row.mentions_json),
    ...(replyToSeq !== undefined ? { replyToSeq } : {}),
    urgent: Number(row.urgent ?? 0) === 1,
    body: String(row.body),
    createdAt: Number(row.created_at ?? 0),
  };
}

export function mapWakeRow(row: Record<string, unknown>): SwarmWakeRow {
  const startedAt = typeof row.started_at === 'number' && Number.isFinite(row.started_at) ? row.started_at : undefined;
  const finishedAt = typeof row.finished_at === 'number' && Number.isFinite(row.finished_at) ? row.finished_at : undefined;
  return {
    id: String(row.id),
    swarmId: String(row.swarm_id),
    memberName: String(row.member_name),
    fromSeq: Number(row.from_seq ?? 0),
    toSeq: Number(row.to_seq ?? 0),
    urgent: Number(row.urgent ?? 0) === 1,
    status: String(row.status) as SwarmWakeStatus,
    requestId: String(row.request_id),
    runtimeTaskId: String(row.runtime_task_id ?? ''),
    error: String(row.error ?? ''),
    createdAt: Number(row.created_at ?? 0),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(finishedAt !== undefined ? { finishedAt } : {}),
  };
}

export function memberCountsOf(members: readonly SwarmMemberView[]): SwarmMemberCounts {
  const counts: SwarmMemberCounts = { total: members.length, working: 0, waiting: 0, stopped: 0, killed: 0 };
  for (const member of members) {
    if (member.state === 'working') counts.working += 1;
    else if (member.state === 'waiting') counts.waiting += 1;
    else if (member.state === 'stopped') counts.stopped += 1;
    else if (member.state === 'killed') counts.killed += 1;
  }
  return counts;
}

export interface SwarmCoordinatorWakeSummary {
  status: 'idle' | 'working' | 'failed';
  lastError: string;
  wakeCount: number;
  lastDeliveredSeq: number;
}

export function toSwarmView(
  row: SwarmRow,
  members: readonly SwarmMemberView[],
  coordinator?: SwarmCoordinatorWakeSummary,
): SwarmView {
  const overview = normalizeSwarmOverviewForStatus(row.status, row.overview);
  const { coordinatorWorkConversationId, ...rest } = row;
  const isActive = row.status === 'active';
  return {
    ...rest,
    ...(overview ? { overview } : {}),
    ...(coordinatorWorkConversationId ? { coordinatorWorkConversationId } : {}),
    ...(coordinator
      ? {
          coordinatorStatus: isActive ? coordinator.status : 'idle',
          ...(isActive && coordinator.lastError ? { coordinatorLastError: coordinator.lastError } : {}),
          coordinatorWakeCount: coordinator.wakeCount,
          coordinatorLastDeliveredSeq: coordinator.lastDeliveredSeq,
        }
      : {}),
    memberCounts: memberCountsOf(members),
  };
}

// ------------------------------------------------------------------ swarms

export interface InsertSwarmInput {
  id: string;
  botId: string;
  coordinatorConversationId: string;
  title: string;
  goal: string;
  envId?: string;
  repoPath?: string;
  maxMembers?: number;
  maxConcurrent?: number;
  maxBoardMessages?: number;
  maxAutoWakes?: number;
  maxDepth?: number;
  maxChildrenPerMember?: number;
  deadlineAt?: number | null;
  now: number;
}

export function insertSwarm(db: DatabaseSync, input: InsertSwarmInput): SwarmRow {
  cachedPrepare(
    db,
    `INSERT INTO swarms (
      id, bot_id, coordinator_conversation_id, title, goal, env_id, repo_path,
      status, pause_reason, max_members, max_concurrent, max_board_messages,
      bot_message_count, max_auto_wakes, auto_wake_count, max_depth, max_children_per_member,
      deadline_at, board_seq, overview_json, created_at, updated_at, closed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', '', ?, ?, ?, 0, ?, 0, ?, ?, ?, 0, '', ?, ?, NULL)`,
  ).run(
    input.id,
    input.botId,
    input.coordinatorConversationId,
    input.title,
    input.goal,
    input.envId ?? 'local',
    input.repoPath ?? '',
    input.maxMembers ?? 48,
    input.maxConcurrent ?? 8,
    input.maxBoardMessages ?? 400,
    input.maxAutoWakes ?? 160,
    input.maxDepth ?? 2,
    input.maxChildrenPerMember ?? 6,
    input.deadlineAt ?? null,
    input.now,
    input.now,
  );
  return getSwarmRow(db, input.id)!;
}

export function getSwarmRow(db: DatabaseSync, id: string): SwarmRow | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM swarms WHERE id = ?').get(id) as Record<string, unknown> | undefined;
  return row ? mapSwarmRow(row) : undefined;
}

export function getActiveSwarmByConversation(db: DatabaseSync, conversationId: string): SwarmRow | undefined {
  const row = cachedPrepare(
    db,
    `SELECT * FROM swarms
     WHERE (coordinator_conversation_id = ? OR coordinator_work_conversation_id = ?)
       AND status IN ('active', 'paused', 'closing')
     LIMIT 1`,
  ).get(conversationId, conversationId) as Record<string, unknown> | undefined;
  return row ? mapSwarmRow(row) : undefined;
}

/** 按协调者工作会话反查所属 Swarm（不筛状态：终态也返回，供工具报错与来源标注）。 */
export function getSwarmByWorkConversation(db: DatabaseSync, conversationId: string): SwarmRow | undefined {
  if (!conversationId) return undefined;
  const row = cachedPrepare(
    db,
    'SELECT * FROM swarms WHERE coordinator_work_conversation_id = ? LIMIT 1',
  ).get(conversationId) as Record<string, unknown> | undefined;
  return row ? mapSwarmRow(row) : undefined;
}

/** CAS 写入协调者工作会话（仅当列仍为空）；返回是否写入成功。 */
export function setSwarmCoordinatorWorkConversation(
  db: DatabaseSync,
  swarmId: string,
  conversationId: string,
  now: number = Date.now(),
): boolean {
  if (!conversationId) return false;
  const info = cachedPrepare(
    db,
    `UPDATE swarms
     SET coordinator_work_conversation_id = ?, updated_at = ?
     WHERE id = ? AND coordinator_work_conversation_id = ''`,
  ).run(conversationId, now, swarmId);
  return Number(info.changes ?? 0) > 0;
}

/** 工作会话丢失自愈：仅当列仍指向该会话时清空，回到主对话兜底。 */
export function clearSwarmCoordinatorWorkConversation(
  db: DatabaseSync,
  swarmId: string,
  conversationId: string,
  now: number = Date.now(),
): boolean {
  const info = cachedPrepare(
    db,
    `UPDATE swarms
     SET coordinator_work_conversation_id = '', updated_at = ?
     WHERE id = ? AND coordinator_work_conversation_id = ?`,
  ).run(now, swarmId, conversationId);
  return Number(info.changes ?? 0) > 0;
}

export function listSwarmCoordinatorConversationIds(db: DatabaseSync, botId?: string): string[] {
  const rows = botId
    ? (cachedPrepare(
        db,
        "SELECT coordinator_work_conversation_id FROM swarms WHERE bot_id = ? AND coordinator_work_conversation_id != ''",
      ).all(botId) as { coordinator_work_conversation_id: string }[])
    : (cachedPrepare(
        db,
        "SELECT coordinator_work_conversation_id FROM swarms WHERE coordinator_work_conversation_id != ''",
      ).all() as { coordinator_work_conversation_id: string }[]);
  return rows.map((row) => row.coordinator_work_conversation_id).filter(Boolean);
}

export function listSwarmRows(
  db: DatabaseSync,
  filter: { conversationId?: string; botId?: string; status?: SwarmStatus[]; limit?: number } = {},
): SwarmRow[] {
  const clauses: string[] = [];
  const params: Array<string | number> = [];
  if (filter.conversationId) {
    clauses.push('coordinator_conversation_id = ?');
    params.push(filter.conversationId);
  }
  if (filter.botId) {
    clauses.push('bot_id = ?');
    params.push(filter.botId);
  }
  if (filter.status && filter.status.length > 0) {
    clauses.push(`status IN (${filter.status.map(() => '?').join(', ')})`);
    params.push(...filter.status);
  }
  const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
  const limit = Math.max(1, Math.min(200, filter.limit ?? 50));
  const rows = db
    .prepare(`SELECT * FROM swarms ${where} ORDER BY created_at DESC LIMIT ?`)
    .all(...params, limit) as Record<string, unknown>[];
  return rows.map(mapSwarmRow);
}

export function updateSwarmStatusRow(
  db: DatabaseSync,
  swarmId: string,
  patch: { status: SwarmStatus; pauseReason?: string; closedAt?: number | null; now: number },
  options?: { fromStatuses?: readonly SwarmStatus[] },
): SwarmRow | undefined {
  const isTerminal = patch.status === 'completed' || patch.status === 'cancelled';
  const fromStatuses = options?.fromStatuses;
  if (fromStatuses && fromStatuses.length === 0) return undefined;
  const statusGuard = fromStatuses ? ` AND status IN (${fromStatuses.map(() => '?').join(', ')})` : '';
  const res = cachedPrepare(
    db,
    `UPDATE swarms
     SET status = ?,
         pause_reason = ?,
         updated_at = ?,
         closed_at = CASE WHEN ? THEN COALESCE(?, ?) ELSE NULL END
     WHERE id = ?${statusGuard}`,
  ).run(
    patch.status,
    patch.pauseReason ?? '',
    patch.now,
    isTerminal ? 1 : 0,
    patch.closedAt ?? null,
    patch.now,
    swarmId,
    ...(fromStatuses ?? []),
  );
  if (fromStatuses && Number(res.changes ?? 0) === 0) return undefined;
  return getSwarmRow(db, swarmId);
}

export function updateSwarmOverviewRow(
  db: DatabaseSync,
  swarmId: string,
  overview: SwarmOverview,
  now: number,
): SwarmRow | undefined {
  cachedPrepare(db, 'UPDATE swarms SET overview_json = ?, updated_at = ? WHERE id = ?').run(
    JSON.stringify(overview),
    now,
    swarmId,
  );
  return getSwarmRow(db, swarmId);
}

export function resetSwarmAutoWakeCount(db: DatabaseSync, swarmId: string, now: number): void {
  cachedPrepare(db, 'UPDATE swarms SET auto_wake_count = 0, updated_at = ? WHERE id = ?').run(now, swarmId);
}

export function resetSwarmBotMessageCount(db: DatabaseSync, swarmId: string, now: number): void {
  cachedPrepare(db, 'UPDATE swarms SET bot_message_count = 0, updated_at = ? WHERE id = ?').run(now, swarmId);
}

export function incrementSwarmAutoWakeCount(db: DatabaseSync, swarmId: string, delta: number, now: number): number {
  return runInTx(db, () => {
    cachedPrepare(db, 'UPDATE swarms SET auto_wake_count = auto_wake_count + ?, updated_at = ? WHERE id = ?').run(
      delta,
      now,
      swarmId,
    );
    const row = cachedPrepare(db, 'SELECT auto_wake_count FROM swarms WHERE id = ?').get(swarmId) as
      | { auto_wake_count?: number }
      | undefined;
    return Number(row?.auto_wake_count ?? 0);
  });
}

export function extendSwarmDeadline(db: DatabaseSync, swarmId: string, deadlineAt: number, now: number): void {
  cachedPrepare(db, 'UPDATE swarms SET deadline_at = ?, updated_at = ? WHERE id = ?').run(deadlineAt, now, swarmId);
}

/** 删 Bot / 过期清理时级联移除该 Bot 的 Swarm 四张表记录（幂等，含孤儿成员行清理）。 */
export function deleteSwarmsForBot(db: DatabaseSync, botId: string, createdBefore?: number): number {
  return runInTx(db, () => {
    const ids = (
      createdBefore === undefined
        ? cachedPrepare(db, 'SELECT id FROM swarms WHERE bot_id = ?').all(botId)
        : cachedPrepare(db, 'SELECT id FROM swarms WHERE bot_id = ? AND created_at < ?').all(botId, createdBefore)
    ) as { id: string }[];
    const delWakes = cachedPrepare(db, 'DELETE FROM swarm_wakes WHERE swarm_id = ?');
    const delMessages = cachedPrepare(db, 'DELETE FROM swarm_messages WHERE swarm_id = ?');
    const delMembers = cachedPrepare(db, 'DELETE FROM swarm_members WHERE swarm_id = ?');
    const delSwarm = cachedPrepare(db, 'DELETE FROM swarms WHERE id = ?');
    for (const row of ids) {
      delWakes.run(row.id);
      delMessages.run(row.id);
      delMembers.run(row.id);
      delSwarm.run(row.id);
    }
    if (createdBefore === undefined) {
      cachedPrepare(db, 'DELETE FROM swarm_members WHERE bot_id = ?').run(botId);
    } else {
      cachedPrepare(db, 'DELETE FROM swarm_members WHERE bot_id = ? AND swarm_id NOT IN (SELECT id FROM swarms)').run(botId);
    }
    cachedPrepare(db, 'DELETE FROM swarm_wakes WHERE swarm_id NOT IN (SELECT id FROM swarms)').run();
    cachedPrepare(db, 'DELETE FROM swarm_messages WHERE swarm_id NOT IN (SELECT id FROM swarms)').run();
    return ids.length;
  });
}

// ----------------------------------------------------------------- members

export interface InsertSwarmMemberInput {
  swarmId: string;
  name: string;
  botId: string;
  conversationId: string;
  role: SwarmMemberRole;
  state?: SwarmMemberState;
  modelProvider?: string;
  modelId?: string;
  thinkingLevel?: string;
  acpAgentId?: string;
  forkedFrom?: string;
  parentName?: string;
  depth?: number;
  workspaceMode?: SwarmWorkspaceMode;
  workspacePath?: string;
  workspaceBranch?: string;
  baseCommit?: string;
  lastDeliveredSeq?: number;
  lastReadSeq?: number;
  now: number;
}

export function insertSwarmMemberRow(db: DatabaseSync, input: InsertSwarmMemberInput): SwarmMemberView {
  cachedPrepare(
    db,
    `INSERT INTO swarm_members (
      swarm_id, name, bot_id, conversation_id, role, state,
      model_provider, model_id, thinking_level, acp_agent_id, forked_from, parent_name, depth,
      workspace_mode, workspace_path, workspace_branch, base_commit,
      last_delivered_seq, last_read_seq, active_wake_id, wake_count,
      error, created_at, updated_at, killed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', 0, '', ?, ?, NULL)`,
  ).run(
    input.swarmId,
    input.name,
    input.botId,
    input.conversationId,
    input.role,
    input.state ?? 'waiting',
    input.modelProvider ?? '',
    input.modelId ?? '',
    input.thinkingLevel ?? '',
    input.acpAgentId ?? '',
    input.forkedFrom ?? '',
    input.parentName ?? '',
    Math.max(1, Math.floor(input.depth ?? 1)),
    input.workspaceMode ?? 'inherit',
    input.workspacePath ?? '',
    input.workspaceBranch ?? '',
    input.baseCommit ?? '',
    input.lastDeliveredSeq ?? 0,
    input.lastReadSeq ?? 0,
    input.now,
    input.now,
  );
  return getSwarmMemberRow(db, input.swarmId, input.name)!;
}

export function getSwarmMemberRow(
  db: DatabaseSync,
  swarmId: string,
  name: string,
): SwarmMemberView | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM swarm_members WHERE swarm_id = ? AND name = ?').get(swarmId, name) as
    | Record<string, unknown>
    | undefined;
  return row ? mapMemberRow(row) : undefined;
}

export function getSwarmMemberByConversationRow(db: DatabaseSync, conversationId: string): SwarmMemberView | undefined {
  const row = cachedPrepare(db, 'SELECT * FROM swarm_members WHERE conversation_id = ?').get(conversationId) as
    | Record<string, unknown>
    | undefined;
  return row ? mapMemberRow(row) : undefined;
}

export function listSwarmMemberRows(db: DatabaseSync, swarmId: string): SwarmMemberView[] {
  const rows = cachedPrepare(
    db,
    'SELECT * FROM swarm_members WHERE swarm_id = ? ORDER BY created_at ASC, name ASC',
  ).all(swarmId) as Record<string, unknown>[];
  return rows.map(mapMemberRow);
}

export function updateSwarmMemberStateRow(
  db: DatabaseSync,
  swarmId: string,
  name: string,
  patch: {
    state: SwarmMemberState;
    activeWakeId?: string;
    incrementWakeCount?: boolean;
    error?: string;
    killedAt?: number;
    now: number;
  },
): SwarmMemberView | undefined {
  const inc = patch.incrementWakeCount ? 1 : 0;
  cachedPrepare(
    db,
    `UPDATE swarm_members
     SET state = ?,
         active_wake_id = COALESCE(?, active_wake_id),
         wake_count = wake_count + ?,
         error = COALESCE(?, error),
         killed_at = CASE WHEN ? IS NOT NULL THEN ? ELSE killed_at END,
         updated_at = ?
     WHERE swarm_id = ? AND name = ?`,
  ).run(
    patch.state,
    patch.activeWakeId ?? null,
    inc,
    patch.error ?? null,
    patch.killedAt ?? null,
    patch.killedAt ?? null,
    patch.now,
    swarmId,
    name,
  );
  return getSwarmMemberRow(db, swarmId, name);
}

export function updateSwarmMemberModelRow(
  db: DatabaseSync,
  swarmId: string,
  name: string,
  patch: { modelProvider?: string; modelId?: string; thinkingLevel?: string; now: number },
): SwarmMemberView | undefined {
  cachedPrepare(
    db,
    `UPDATE swarm_members
     SET model_provider = COALESCE(?, model_provider),
         model_id = COALESCE(?, model_id),
         thinking_level = COALESCE(?, thinking_level),
         updated_at = ?
     WHERE swarm_id = ? AND name = ?`,
  ).run(patch.modelProvider ?? null, patch.modelId ?? null, patch.thinkingLevel ?? null, patch.now, swarmId, name);
  return getSwarmMemberRow(db, swarmId, name);
}

export function advanceSwarmMemberWatermarksRow(
  db: DatabaseSync,
  swarmId: string,
  name: string,
  deliveredSeq: number,
  readSeq: number,
  now: number,
): void {
  cachedPrepare(
    db,
    `UPDATE swarm_members
     SET last_delivered_seq = MAX(last_delivered_seq, ?),
         last_read_seq = MAX(last_read_seq, ?),
         updated_at = ?
     WHERE swarm_id = ? AND name = ?`,
  ).run(deliveredSeq, readSeq, now, swarmId, name);
}

export function listSwarmMemberConversationIds(db: DatabaseSync, botId?: string): string[] {
  const rows = botId
    ? (cachedPrepare(db, 'SELECT conversation_id FROM swarm_members WHERE bot_id = ?').all(botId) as {
        conversation_id: string;
      }[])
    : (cachedPrepare(db, 'SELECT conversation_id FROM swarm_members').all() as { conversation_id: string }[]);
  return rows.map((row) => row.conversation_id).filter(Boolean);
}

