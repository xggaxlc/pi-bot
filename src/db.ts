import { DatabaseSync } from 'node:sqlite';
import { PATHS } from './config.js';
import { createLogger } from './log.js';
import type { PagedWorkList } from './contracts/work.js';
import type { BoardTask, ScheduledTask, ScheduledTaskRun, SubagentRun, WorkDecision } from './domain/types.js';
import { cachedPrepare, openDb, type OpenDbOptions } from './util/db.js';
import { threadIndexRow } from './db/thread-index.js';
import { migrateBotDb } from './db/schema.js';
import {
  STALE_RUNNING_LIST_LIMIT, countInFlightWork, listStaleRunningCandidates, probeBotDbHealth,
  type StaleRunningCandidate,
} from './db/health-probe.js';
import * as watermarksRepo from './db/watermarks.js';
import * as workBoardRepo from './db/work-board.js';
import type { SubagentQuery, TaskQuery } from './db/work-board.js';
import * as approvalsRepo from './db/approvals.js';
import * as auditRepo from './db/audit.js';
import * as decisionsRepo from './db/decisions.js';
import * as schedulesRepo from './db/schedules.js';
import * as secretRequestsRepo from './db/secret-requests.js';
import * as followUpsRepo from './db/followups.js';
import * as backgroundJobsRepo from './db/background-jobs.js';
import * as webhooksRepo from './db/webhooks.js';
import * as swarmsRepo from './db/swarms.js';
import type { BackgroundJobRecord, BackgroundJobStatus } from './contracts/background-jobs.js';
import type { FollowUpRecord, FollowUpStatus } from './contracts/followup.js';
import type { WebhookEndpointRecord, WebhookEventRecord, WebhookEventStatus } from './contracts/webhooks.js';
import type { InsertFollowUpInput } from './db/followups.js';
import type { InsertWebhookEndpointInput, InsertWebhookEventInput, InsertWebhookEventResult } from './db/webhooks.js';
import type { SecretRequestRecord } from './contracts/secrets.js';
import type { InsertSecretRequestInput, ResolveSecretRequestResult } from './db/secret-requests.js';
import * as acpPendingWakesRepo from './db/acp-pending-wakes.js';
import type { AcpPendingWakeRecord, AcpWakeSourceKind, InsertAcpPendingWakeInput } from './db/acp-pending-wakes.js';
import { TERMINAL_APPROVALS, type ApprovalRequest, type ClaimApprovalResult } from './db/approvals.js';
import { AUDIT_ROWS, type AuditEntry, type AuditInput, type SkillEventEntry, type SkillEventInput } from './db/audit.js';
import type { AnswerWorkDecisionResult, ClosedByTextDecision, ClosedWorkDecision, InsertWorkDecisionInput, WorkDecisionAnswerInput } from './db/decisions.js';
import {
  SCHEDULE_RUNS_PER_TASK, type ClaimScheduledRunSlotInput, type ClaimScheduledRunSlotResult,
  type ScheduledTaskRunFilter, type UpsertScheduledTaskInput,
} from './db/schedules.js';

export { TERMINAL_APPROVALS, type ApprovalRequest, type ClaimApprovalResult } from './db/approvals.js';
export { AUDIT_ROWS, type AuditEntry } from './db/audit.js';
export { SCHEDULE_RUNS_PER_TASK, SCHEDULED_RUN_BY_WORKER_SQL } from './db/schedules.js';
export { BOT_DB_SCHEMA_VERSION } from './db/schema.js';
export {
  HEALTH_PROBE_BUDGET_MS, HEALTH_PROBE_BUSY_TIMEOUT_MS, STALE_RUNNING_LIST_LIMIT,
  type StaleRunningCandidate,
} from './db/health-probe.js';
export {
  BOARD_PAGE, SUBAGENT_BY_CONVERSATION_SQL, TASK_BY_CONVERSATION_SQL,
  subagentCountsSql, subagentQuerySql, taskCountsSql, taskQuerySql,
  type SqlQuery, type SubagentQuery, type TaskQuery, type WorkPageCursor,
} from './db/work-board.js';

const log = createLogger('db');

/**
 * Our own tables, kept out of `runtime.db` because pi-durable requires one exclusive owner of its
 * storage and because the recall index must be rebuildable on its own.
 */
export class BotDb {
  readonly db: DatabaseSync;
  /** The path the store was opened on; `/health` probes a second connection to it (G-34). */
  private readonly file: string;

  constructor(file: string = PATHS.botDb, options: OpenDbOptions = {}) {
    this.file = file;
    this.db = openDb(file, options);
    migrateBotDb(this.db);
  }

  close(): void {
    try { this.db.close(); } catch (error) { log.warn('close failed', error); }
  }

  // ------------------------------------------------------- health + diagnostics
  probeHealth(): { ok: boolean; writable: boolean; ms: number; issue?: string; schemaVersion: number } { return probeBotDbHealth(this.db, this.file); }
  countInFlightWork(): { tasks: number; subagents: number; schedules: number; total: number } { return countInFlightWork(this.db); }
  listStaleRunningCandidates(cutoff: number, limit: number = STALE_RUNNING_LIST_LIMIT): StaleRunningCandidate[] { return listStaleRunningCandidates(this.db, cutoff, limit); }

  // ------------------------------------------------------------------ tasks
  upsertTask(task: BoardTask): BoardTask { return workBoardRepo.upsertTask(this.db, task); }
  pendingChange(taskId: string): string | undefined { return workBoardRepo.pendingChange(this.db, taskId); }
  setPendingChange(taskId: string, token: string | null): void { workBoardRepo.setPendingChange(this.db, taskId, token); }
  getTask(id: string): BoardTask | undefined { return workBoardRepo.getTask(this.db, id); }
  tasksByRuntimeId(runtimeTaskId: string): BoardTask[] { return workBoardRepo.tasksByRuntimeId(this.db, runtimeTaskId); }
  listTasks(filter: TaskQuery = {}): BoardTask[] { return workBoardRepo.listTasks(this.db, filter); }
  listTasksPaged(filter: TaskQuery = {}): PagedWorkList<BoardTask> { return workBoardRepo.listTasksPaged(this.db, filter); }
  taskByConversation(conversationId: string): BoardTask | undefined { return workBoardRepo.taskByConversation(this.db, conversationId); }
  countRunning(botId: string): number { return workBoardRepo.countRunning(this.db, botId); }
  recentWorkDigest(botId: string, limit = 5): string { return workBoardRepo.recentWorkDigest(this.db, botId, limit); }

  // ------------------------------------------------------------ subagents
  upsertSubagent(run: SubagentRun): SubagentRun { return workBoardRepo.upsertSubagent(this.db, run); }
  getSubagent(id: string): SubagentRun | undefined { return workBoardRepo.getSubagent(this.db, id); }
  listSubagents(filter: SubagentQuery = {}): SubagentRun[] { return workBoardRepo.listSubagents(this.db, filter); }
  listSubagentsPaged(filter: SubagentQuery = {}): PagedWorkList<SubagentRun> { return workBoardRepo.listSubagentsPaged(this.db, filter); }
  subagentByConversation(conversationId: string): SubagentRun | undefined { return workBoardRepo.subagentByConversation(this.db, conversationId); }
  subagentContinuedBy(id: string): SubagentRun | undefined { return workBoardRepo.subagentContinuedBy(this.db, id); }
  countRunningSubagents(botId: string): number { return workBoardRepo.countRunningSubagents(this.db, botId); }
  referencedConversationIds(scheduledRunLimit = 5_000): Set<string> {
    const ids = workBoardRepo.referencedConversationIds(this.db, scheduledRunLimit);
    for (const cid of swarmsRepo.listSwarmMemberConversationIds(this.db)) ids.add(cid);
    for (const cid of swarmsRepo.listSwarmCoordinatorConversationIds(this.db)) ids.add(cid);
    return ids;
  }
  ownWorkSessionConversationIds(botId: string): Set<string> {
    const ids = workBoardRepo.ownWorkSessionConversationIds(this.db, botId);
    for (const cid of swarmsRepo.listSwarmMemberConversationIds(this.db, botId)) ids.add(cid);
    for (const cid of swarmsRepo.listSwarmCoordinatorConversationIds(this.db, botId)) ids.add(cid);
    return ids;
  }
  swarmMemberByConversation(conversationId: string) {
    return swarmsRepo.getSwarmMemberByConversationRow(this.db, conversationId);
  }
  swarmByWorkConversation(conversationId: string) {
    return swarmsRepo.getSwarmByWorkConversation(this.db, conversationId);
  }
  getSwarm(id: string) {
    return swarmsRepo.getSwarmRow(this.db, id);
  }

  // -------------------------------------------------------------- approvals
  createApproval(approval: ApprovalRequest): ApprovalRequest { return approvalsRepo.createApproval(this.db, approval); }
  findPendingApprovalByCall(conversationId: string, callId: string): ApprovalRequest | undefined { return approvalsRepo.findPendingApprovalByCall(this.db, conversationId, callId); }
  decideApproval(id: string, status: 'allowed' | 'denied' | 'expired', by = 'user'): ApprovalRequest | undefined { return approvalsRepo.decideApproval(this.db, id, status, by); }
  claimApprovalDecision(id: string, input: { status: 'allowed' | 'denied'; remember: boolean; by: string; now?: number }): ClaimApprovalResult { return approvalsRepo.claimApprovalDecision(this.db, id, input); }
  revertApprovalPending(id: string): void { approvalsRepo.revertApprovalPending(this.db, id); }
  consumeApprovalGrant(input: { botId: string; conversationId: string; tool: string; capability: string; args: Record<string, unknown>; now?: number }): ApprovalRequest | undefined { return approvalsRepo.consumeApprovalGrant(this.db, input); }
  claimResolvedBatchForNotification(conversationId: string, now = Date.now()): ApprovalRequest[] { return approvalsRepo.claimResolvedBatchForNotification(this.db, conversationId, now); }
  markApprovalSignaled(id: string, now = Date.now(), consumed = false): void { approvalsRepo.markApprovalSignaled(this.db, id, now, consumed); }
  unmarkApprovalsNotified(ids: string[]): void { approvalsRepo.unmarkApprovalsNotified(this.db, ids); }
  releasePendingApprovalsForConversation(conversationId: string, now = Date.now()): ApprovalRequest[] { return approvalsRepo.releasePendingApprovalsForConversation(this.db, conversationId, now); }
  hasPendingApprovalsForConversation(conversationId: string, after = -1): boolean { return approvalsRepo.hasPendingApprovalsForConversation(this.db, conversationId, after); }
  earliestPendingInteractiveAt(conversationId: string, after = -1): number | undefined {
    const decisionRow = cachedPrepare(
      this.db,
      `SELECT MIN(created_at) AS min_at FROM work_decisions
       WHERE parent_conversation_id = ? AND work_id LIKE 'dm:%' AND answered_at IS NULL AND closed_reason = '' AND created_at > ?`,
    ).get(conversationId, after) as { min_at?: unknown } | undefined;
    const secretRow = cachedPrepare(
      this.db,
      "SELECT MIN(created_at) AS min_at FROM secret_requests WHERE conversation_id = ? AND status = 'pending' AND created_at > ?",
    ).get(conversationId, after) as { min_at?: unknown } | undefined;
    const approvalRow = cachedPrepare(
      this.db,
      "SELECT MIN(created_at) AS min_at FROM approvals WHERE conversation_id = ? AND status = 'pending' AND created_at > ?",
    ).get(conversationId, after) as { min_at?: unknown } | undefined;
    const candidates = [decisionRow?.min_at, secretRow?.min_at, approvalRow?.min_at]
      .filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    return candidates.length > 0 ? Math.min(...candidates) : undefined;
  }
  cardHoldReleasedAt(conversationId: string): number {
    const row = cachedPrepare(this.db, 'SELECT released_at FROM card_hold_releases WHERE conversation_id = ?').get(conversationId);
    return Number(row?.released_at ?? -1);
  }
  markCardHoldReleased(conversationId: string, at: number): void {
    cachedPrepare(
      this.db,
      `INSERT INTO card_hold_releases (conversation_id, released_at) VALUES (?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET released_at = max(released_at, excluded.released_at)`,
    ).run(conversationId, at);
  }
  isDmThread(conversationId: string): boolean { return threadIndexRow(this.db, conversationId)?.kind === 'dm'; }
  getApproval(id: string): ApprovalRequest | undefined { return approvalsRepo.getApproval(this.db, id); }
  listApprovals(status?: string): ApprovalRequest[] { return approvalsRepo.listApprovals(this.db, status); }
  pruneTerminalApprovals(keep = TERMINAL_APPROVALS): number { return approvalsRepo.pruneTerminalApprovals(this.db, keep); }
  expirePendingApprovals(): number { return approvalsRepo.expirePendingApprovals(this.db); }

  // ------------------------------------------------------------------ audit
  recordSkillEvent(entry: SkillEventInput): void { auditRepo.recordSkillEvent(this.db, entry); }
  listSkillEvents(botId: string, limit = 20): SkillEventEntry[] { return auditRepo.listSkillEvents(this.db, botId, limit); }
  audit(entry: AuditInput): void { auditRepo.audit(this.db, entry); }
  pruneAudit(keep = AUDIT_ROWS): number { return auditRepo.pruneAudit(this.db, keep); }
  listAudit(limit = 200): AuditEntry[] { return auditRepo.listAudit(this.db, limit); }

  // --------------------------------------------------------- scheduled tasks
  upsertScheduledTask(task: UpsertScheduledTaskInput): ScheduledTask { return schedulesRepo.upsertScheduledTask(this.db, task); }
  getScheduledTask(id: string): ScheduledTask | undefined { return schedulesRepo.getScheduledTask(this.db, id); }
  listScheduledTasks(filter: { botId?: string; enabledOnly?: boolean } = {}): ScheduledTask[] { return schedulesRepo.listScheduledTasks(this.db, filter); }
  listDueScheduledTasks(nowMs: number): ScheduledTask[] { return schedulesRepo.listDueScheduledTasks(this.db, nowMs); }
  listOverlappingScheduledTasks(nowMs: number): ScheduledTask[] { return schedulesRepo.listOverlappingScheduledTasks(this.db, nowMs); }
  earliestNextRunAt(): number | null { return schedulesRepo.earliestNextRunAt(this.db); }
  countRunningSchedules(botId: string): number { return schedulesRepo.countRunningSchedules(this.db, botId); }
  countRunningScheduledTasks(): number { return schedulesRepo.countRunningScheduledTasks(this.db); }
  setCheckRunId(scheduleId: string, checkRunId: string | null): boolean { return schedulesRepo.setCheckRunId(this.db, scheduleId, checkRunId); }
  setRoutineTaskId(scheduleId: string, routineTaskId: string | null, options: { claimOnly?: boolean } = {}): boolean { return schedulesRepo.setRoutineTaskId(this.db, scheduleId, routineTaskId, options); }
  deleteScheduledTask(id: string): boolean { return schedulesRepo.deleteScheduledTask(this.db, id); }
  deleteScheduledTasksByBot(botId: string): number { return schedulesRepo.deleteScheduledTasksByBot(this.db, botId); }
  upsertScheduledTaskRun(run: ScheduledTaskRun): ScheduledTaskRun { return schedulesRepo.upsertScheduledTaskRun(this.db, run); }
  insertScheduledTaskRunIfSlotFree(run: ScheduledTaskRun): boolean { return schedulesRepo.insertScheduledTaskRunIfSlotFree(this.db, run); }
  scheduledRunBySlot(scheduleId: string, scheduledAt: number): ScheduledTaskRun | undefined { return schedulesRepo.scheduledRunBySlot(this.db, scheduleId, scheduledAt); }
  claimScheduledRunSlot(input: ClaimScheduledRunSlotInput): ClaimScheduledRunSlotResult { return schedulesRepo.claimScheduledRunSlot(this.db, input); }
  getScheduledTaskRun(id: string): ScheduledTaskRun | undefined { return schedulesRepo.getScheduledTaskRun(this.db, id); }
  setScheduledRunNotify(id: string, notify: boolean): void { schedulesRepo.setScheduledRunNotify(this.db, id, notify); }
  listScheduledTaskRuns(filter: ScheduledTaskRunFilter = {}): ScheduledTaskRun[] { return schedulesRepo.listScheduledTaskRuns(this.db, filter); }
  scheduledRunByWorkerConversation(conversationId: string): ScheduledTaskRun | undefined { return schedulesRepo.scheduledRunByWorkerConversation(this.db, conversationId); }
  pruneScheduledTaskRuns(keepPerSchedule = SCHEDULE_RUNS_PER_TASK): number { return schedulesRepo.pruneScheduledTaskRuns(this.db, keepPerSchedule); }

  // ------------------------------------------------- work decisions + progress rate (C1-d)
  insertWorkDecision(row: InsertWorkDecisionInput): void { decisionsRepo.insertWorkDecision(this.db, row); }
  getWorkDecision(progressId: string): WorkDecision | undefined { return decisionsRepo.getWorkDecision(this.db, progressId); }
  supersedeWorkDecisions(workId: string, keepProgressId: string): number { return decisionsRepo.supersedeWorkDecisions(this.db, workId, keepProgressId); }
  closeOpenDecisionsAnsweredByText(parentConversationId: string): ClosedByTextDecision[] { return decisionsRepo.closeOpenDecisionsAnsweredByText(this.db, parentConversationId); }
  closeOpenWorkDecisions(workId: string): ClosedWorkDecision[] { return decisionsRepo.closeOpenWorkDecisions(this.db, workId); }
  listOpenWorkDecisions(workId: string): ClosedWorkDecision[] { return decisionsRepo.listOpenWorkDecisions(this.db, workId); }
  hasOpenDmDecisionOnConversation(parentConversationId: string, after = -1): boolean { return decisionsRepo.hasOpenDmDecisionOnConversation(this.db, parentConversationId, after); }
  answerWorkDecision(progressId: string, answer: WorkDecisionAnswerInput): AnswerWorkDecisionResult | undefined { return decisionsRepo.answerWorkDecision(this.db, progressId, answer); }
  clearWorkDecisionAnswer(progressId: string): void { decisionsRepo.clearWorkDecisionAnswer(this.db, progressId); }
  deleteWorkDecision(progressId: string): void { decisionsRepo.deleteWorkDecision(this.db, progressId); }
  lastProgressAt(bucket: string): number | undefined { return decisionsRepo.lastProgressAt(this.db, bucket); }
  markProgressAt(bucket: string, at: number): void { decisionsRepo.markProgressAt(this.db, bucket, at); }

  // --------------------------------------------------- bot read watermarks
  getReadWatermark(botId: string): number | undefined { return watermarksRepo.getReadWatermark(this.db, botId); }
  listReadWatermarks(): Record<string, number> { return watermarksRepo.listReadWatermarks(this.db); }
  advanceReadWatermark(botId: string, seq: number, now: number = Date.now()): { readSeq: number; updatedAt: number; changed: boolean } { return watermarksRepo.advanceReadWatermark(this.db, botId, seq, now); }

  // ------------------------------------------------------- secret requests
  insertSecretRequest(input: InsertSecretRequestInput): SecretRequestRecord { return secretRequestsRepo.insertSecretRequest(this.db, input); }
  getSecretRequest(id: string): SecretRequestRecord | undefined { return secretRequestsRepo.getSecretRequest(this.db, id); }
  hasPendingSecretRequestOnConversation(conversationId: string, after = -1): boolean { return secretRequestsRepo.hasPendingSecretRequestOnConversation(this.db, conversationId, after); }
  resolveSecretRequest(id: string, status: 'provided' | 'declined', resolvedAt: number, pendingWake?: InsertAcpPendingWakeInput): ResolveSecretRequestResult { return secretRequestsRepo.resolveSecretRequest(this.db, id, status, resolvedAt, pendingWake); }
  revertSecretRequestPending(id: string): void { secretRequestsRepo.revertSecretRequestPending(this.db, id); }
  deleteSecretRequestsForBot(botId: string, createdBefore?: number): number { return secretRequestsRepo.deleteSecretRequestsForBot(this.db, botId, createdBefore); }

  // ------------------------------------------------------- follow-ups
  insertFollowUp(input: InsertFollowUpInput): FollowUpRecord { return followUpsRepo.insertFollowUp(this.db, input); }
  getFollowUp(id: string): FollowUpRecord | undefined { return followUpsRepo.getFollowUp(this.db, id); }
  listFollowUps(options: { conversationId?: string; botId?: string; status?: FollowUpStatus; limit?: number; offset?: number } = {}): FollowUpRecord[] { return followUpsRepo.listFollowUps(this.db, options); }
  setFollowUpRuntimeTaskId(id: string, runtimeTaskId: string | null, options: { claimOnly?: boolean } = {}): boolean { return followUpsRepo.setFollowUpRuntimeTaskId(this.db, id, runtimeTaskId, options); }
  markFollowUpFired(id: string, firedAt: number): boolean { return followUpsRepo.markFollowUpFired(this.db, id, firedAt); }
  markFollowUpCancelled(id: string, cancelledAt: number): boolean { return followUpsRepo.markFollowUpCancelled(this.db, id, cancelledAt); }
  markFollowUpFailed(id: string, error: string, at: number): boolean { return followUpsRepo.markFollowUpFailed(this.db, id, error, at); }
  cancelPendingFollowUpsForConversation(conversationId: string, cancelledAt: number): FollowUpRecord[] { return followUpsRepo.cancelPendingFollowUpsForConversation(this.db, conversationId, cancelledAt); }
  deleteFollowUpsForBot(botId: string, createdBefore?: number): number { return followUpsRepo.deleteFollowUpsForBot(this.db, botId, createdBefore); }

  // ------------------------------------------------------- background jobs
  insertBackgroundJob(input: backgroundJobsRepo.InsertBackgroundJobInput): BackgroundJobRecord { return backgroundJobsRepo.insertBackgroundJob(this.db, input); }
  getBackgroundJob(id: string): BackgroundJobRecord | undefined { return backgroundJobsRepo.getBackgroundJob(this.db, id); }
  listBackgroundJobs(options: { conversationId?: string; botId?: string; status?: BackgroundJobStatus | 'active' | 'all'; limit?: number; offset?: number; before?: { createdAt: number; id: string } } = {}): BackgroundJobRecord[] { return backgroundJobsRepo.listBackgroundJobs(this.db, options); }
  countRunningBackgroundJobs(filter: { conversationId?: string; botId?: string } = {}): number { return backgroundJobsRepo.countRunningBackgroundJobs(this.db, filter); }
  updateBackgroundJobPid(id: string, pid: number | null, pidIdentity: string | null = null): boolean { return backgroundJobsRepo.updateBackgroundJobPid(this.db, id, pid, pidIdentity); }
  updateBackgroundJobAcpSession(id: string, sessionId: string): boolean { return backgroundJobsRepo.updateBackgroundJobAcpSession(this.db, id, sessionId); }
  updateBackgroundJobProgress(id: string, input: { outputBytes: number; tailPreview: string }): boolean { return backgroundJobsRepo.updateBackgroundJobProgress(this.db, id, input); }
  finishBackgroundJob(id: string, input: { status: Exclude<BackgroundJobStatus, 'running'>; exitCode: number | null; outputBytes: number; tailPreview: string; error: string; finishedAt: number }): boolean { return backgroundJobsRepo.finishBackgroundJob(this.db, id, input); }
  markBackgroundJobNotified(id: string, notifiedAt: number): boolean { return backgroundJobsRepo.markBackgroundJobNotified(this.db, id, notifiedAt); }
  markAllRunningBackgroundJobsInterrupted(error: string, finishedAt: number, excludeIds?: ReadonlySet<string>): BackgroundJobRecord[] { return backgroundJobsRepo.markAllRunningBackgroundJobsInterrupted(this.db, error, finishedAt, excludeIds); }
  deleteBackgroundJobsForBot(botId: string, createdBefore?: number): { count: number; logPaths: string[] } { return backgroundJobsRepo.deleteBackgroundJobsForBot(this.db, botId, createdBefore); }
  getWorkItemLifecycleForSession(conversationId: string, workItemId?: string): { id: string; kind: string; status: string } | undefined { return backgroundJobsRepo.getWorkItemLifecycleForSession(this.db, conversationId, workItemId); }
  pruneFinishedBackgroundJobs(olderThanMs: number): { count: number; logPaths: string[] } { return backgroundJobsRepo.pruneFinishedBackgroundJobs(this.db, olderThanMs); }

  // ------------------------------------------------------- webhooks
  insertWebhookEndpoint(input: InsertWebhookEndpointInput): WebhookEndpointRecord { return webhooksRepo.insertWebhookEndpoint(this.db, input); }
  getWebhookEndpoint(id: string): WebhookEndpointRecord | undefined { return webhooksRepo.getWebhookEndpoint(this.db, id); }
  listWebhookEndpoints(botId?: string): WebhookEndpointRecord[] { return webhooksRepo.listWebhookEndpoints(this.db, botId); }
  updateWebhookEndpoint(id: string, patch: { name?: string; source?: string; enabled?: boolean; updatedAt: number }): WebhookEndpointRecord | undefined { return webhooksRepo.updateWebhookEndpoint(this.db, id, patch); }
  touchWebhookEndpointLastEvent(id: string, at: number): void { webhooksRepo.touchWebhookEndpointLastEvent(this.db, id, at); }
  deleteWebhookEndpoint(id: string): boolean { return webhooksRepo.deleteWebhookEndpoint(this.db, id); }
  insertWebhookEvent(input: InsertWebhookEventInput): InsertWebhookEventResult { return webhooksRepo.insertWebhookEvent(this.db, input); }
  listWebhookEvents(botId: string, options: { status?: WebhookEventStatus; limit?: number } = {}): WebhookEventRecord[] { return webhooksRepo.listWebhookEvents(this.db, botId, options); }
  listBotsWithPendingWebhooks(): string[] { return webhooksRepo.listBotsWithPendingWebhooks(this.db); }
  claimWebhookBatch(botId: string, newBatchId: string, limit = 10): { batchId: string; events: WebhookEventRecord[] } | undefined { return webhooksRepo.claimWebhookBatch(this.db, botId, newBatchId, limit); }
  markWebhookBatchProcessed(batchId: string, processedAt: number): number { return webhooksRepo.markWebhookBatchProcessed(this.db, batchId, processedAt); }
  markWebhookBatchFailed(batchId: string, error: string, processedAt: number): number { return webhooksRepo.markWebhookBatchFailed(this.db, batchId, error, processedAt); }
  markPendingWebhooksFailedForBot(botId: string, error: string, at: number): number { return webhooksRepo.markPendingWebhooksFailedForBot(this.db, botId, error, at); }
  deleteWebhooksForBot(botId: string, createdBefore?: number): number { return webhooksRepo.deleteWebhooksForBot(this.db, botId, createdBefore); }
  insertAcpPendingWake(input: InsertAcpPendingWakeInput): boolean { return acpPendingWakesRepo.insertAcpPendingWake(this.db, input); }
  listAcpPendingWakes(): AcpPendingWakeRecord[] { return acpPendingWakesRepo.listAcpPendingWakes(this.db); }
  hasAcpPendingWake(sourceKind: AcpWakeSourceKind, sourceId: string): boolean { return acpPendingWakesRepo.hasAcpPendingWake(this.db, sourceKind, sourceId); }
  deleteAcpPendingWakeBySource(sourceKind: AcpWakeSourceKind, sourceId: string): number { return acpPendingWakesRepo.deleteAcpPendingWakeBySource(this.db, sourceKind, sourceId); }
  deleteAcpPendingWakesForBot(botId: string, createdBefore?: number): number { return acpPendingWakesRepo.deleteAcpPendingWakesForBot(this.db, botId, createdBefore); }
  recordAcpPendingWakeError(conversationId: string, requestId: string, error: string): void { acpPendingWakesRepo.recordAcpPendingWakeError(this.db, conversationId, requestId, error); }
  isAcpPendingWakeSourceActionable(sourceKind: AcpWakeSourceKind, sourceId: string, onExternal?: (sourceKind: string, sourceId: string) => boolean): boolean { return acpPendingWakesRepo.isAcpPendingWakeSourceActionable(this.db, sourceKind, sourceId, onExternal); }
  completeAcpPendingWake(input: { conversationId: string; requestId: string; sourceKind: AcpWakeSourceKind; sourceId: string; at: number }): boolean { return acpPendingWakesRepo.completeAcpPendingWake(this.db, input); }
  settleCancelledOrFailedAcpPendingWake(input: { conversationId: string; requestId: string; sourceKind: AcpWakeSourceKind; sourceId: string; reason: string; at: number; disposition: 'cancel' | 'fail' }, onExternalSettle?: (sourceKind: string, sourceId: string, disposition: 'cancel' | 'fail', at: number) => boolean | void): boolean { return acpPendingWakesRepo.settleCancelledOrFailedAcpPendingWake(this.db, input, onExternalSettle); }
  deleteSwarmsForBot(botId: string, createdBefore?: number): number { return swarmsRepo.deleteSwarmsForBot(this.db, botId, createdBefore); }
}
