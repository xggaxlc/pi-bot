import type { JsonValue } from '@earendil-works/chord/json';
import type { Conversation } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { randomBytes } from 'node:crypto';
import type {
  BackgroundJobEventPayload,
  BackgroundJobRecord,
  BackgroundJobView,
} from '../../contracts/background-jobs.js';
import type { BotDb } from '../../db.js';
import type { DomainStore } from '../../domain/store.js';
import type { BotConfig } from '../../domain/types.js';
import type { AcpBridgeSessionKind } from '../acp-platform-bridge.js';
import type { EnvironmentsPool } from '../environments-pool.js';
import type { LocalBackgroundShellResolution } from './local-exec.js';
import type { JobLogWriter } from './log-writer.js';

export const BG_JOB_DEFAULT_TIMEOUT_SEC = 4 * 60 * 60;
export const BG_JOB_DAEMON_DEFAULT_TIMEOUT_SEC = 24 * 60 * 60;
export const BG_JOB_MAX_TIMEOUT_SEC = 24 * 60 * 60;
export const BG_JOB_MAX_WAIT_SEC = 300;
export const MAX_RUNNING_BG_JOBS_PER_CONVERSATION = 8;
export const MAX_RUNNING_BG_JOBS_PER_BOT = 16;
export const VISIBLE_BG_JOBS_LIMIT = 15;
export const LIVE_BROADCAST_THROTTLE_MS = 1500;
export const BG_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
/** How long `stopJob` waits for a delegated external agent to wind down (shell keeps `STOP_GRACE_MS`). */
export const ACP_JOB_STOP_GRACE_MS = 10_000;

/** `bg_` + 4 random bytes: short enough for a UI row, wide enough that two live jobs never collide. */
export function newBackgroundJobId(): string {
  return `bg_${randomBytes(4).toString('hex')}`;
}

export function toBackgroundJobView(row: BackgroundJobRecord): BackgroundJobView {
  return {
    id: row.id,
    botId: row.botId,
    conversationId: row.conversationId,
    kind: row.kind,
    acpAgent: row.acpAgent,
    acpSessionId: row.acpSessionId,
    label: row.label,
    command: row.command,
    envId: row.envId,
    daemon: row.daemon,
    status: row.status,
    exitCode: row.exitCode,
    outputBytes: row.outputBytes,
    tailPreview: row.tailPreview,
    error: row.error,
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    finishedAt: row.finishedAt,
  };
}

export interface StartBackgroundJobInput {
  botId: string;
  conversationId: string;
  command: string;
  label?: string;
  cwd?: string;
  envId: string;
  isRemoteTool?: boolean;
  daemon?: boolean;
  notifyOnExit?: boolean;
  timeoutSec?: number;
  waitSec?: number;
  callerSignal?: AbortSignal;
}

export type StartBackgroundJobResult =
  | { ok: true; mode: 'backgrounded'; job: BackgroundJobRecord }
  | { ok: true; mode: 'completed_sync'; job: BackgroundJobRecord; output: string; truncated: boolean }
  | { ok: true; mode: 'aborted'; job?: BackgroundJobRecord }
  | { ok: false; code?: string; message: string };

/** One running job the service still holds a handle for (shell process group or delegated agent). */
export interface ActiveJob {
  record: BackgroundJobRecord;
  abort: AbortController;
  needles: readonly string[];
  logWriter: JobLogWriter;
  syncWaiting: boolean;
  cancelRequested: boolean;
  cancelReason: string;
  silentStop: boolean;
  settled: boolean;
  done: Promise<BackgroundJobRecord>;
  lastBroadcastAt: number;
  progressTimer?: ReturnType<typeof setTimeout>;
}

/** What the delegated runner sees: an abort signal the service owns, a log sink, and a session-id sink. */
export interface AcpJobRunContext {
  /** Service-owned AbortController — never the tool call's own signal. */
  signal: AbortSignal;
  /** Append a chunk to the job log (already redacted by the service). */
  onOutput: (chunk: string) => void;
  /** Persist the external agent's session id the moment it is known. */
  onSessionId: (sessionId: string) => void;
}

export interface AcpJobRunResult {
  status: 'completed' | 'failed' | 'timeout' | 'cancelled';
  error?: string;
  sessionId?: string;
  /** The agent's own stop reason (`end_turn` / `max_tokens` / `cancelled` …), for the log footer only. */
  stopReason?: string;
}

/**
 * One delegated external-agent job. Same quota / log / record / emit / stop / delivery plumbing as
 * `StartBackgroundJobInput`, but there is no command line and no OS process: the service only owns the
 * abort controller, and `command` is a display summary the service builds from `promptHead`.
 */
export interface StartAcpJobInput {
  botId: string;
  conversationId: string;
  agentId: string;
  /** Shown in the UI / wake text, e.g. `mcode · 建模`. Falls back to the prompt head. */
  label: string;
  cwd: string;
  /** Display summary of the prompt (first line, already redacted by the caller). Never the full prompt. */
  promptHead: string;
  /** Hard wall clock for the job, in seconds (already clamped by the caller). */
  timeoutSec: number;
  notifyOnExit: boolean;
  waitSec?: number;
  callerSignal?: AbortSignal;
  run: (ctx: AcpJobRunContext) => Promise<AcpJobRunResult>;
}

export interface BackgroundJobServiceDeps {
  db: BotDb;
  store: DomainStore;
  environmentsPool: EnvironmentsPool;
  bgJobsDir?: string;
  conversationById: (conversationId: string) => Promise<Conversation | undefined>;
  snapshotThread?: (conversationId: string) => Promise<{ kind?: string; taskId?: string } | undefined>;
  subscribe: (conversationId: string) => () => void;
  refreshBeforeDispatch: (conversationId: string) => Promise<void>;
  onChanged?: (payload: BackgroundJobEventPayload) => void;
  now?: () => number;
  deliverAcpBgJobDone?: (input: {
    conversation: Conversation;
    conversationId: string;
    bot: BotConfig;
    modelPrompt: string;
    displayText: string;
    sessionKind: AcpBridgeSessionKind;
    deferredEntry?: { kind: string; requestId?: string; data: JsonValue };
  }) => void | Promise<void>;
  /** Test seam: override execution environment construction. */
  envFactory?: (input: { envId: string; cwd: string; isRemoteTool: boolean }) => ExecutionEnv;
  /**
   * Boot reconciliation drops the warm ACP session of a job that was running when the process died, so the next
   * delegation never re-enters a half-dead in-process session. Optional: absent in unit-test fixtures.
   */
  evictAcpSession?: (agentId: string, sessionId: string) => Promise<void>;
  /**
   * Test seam: override local bash resolution (default `resolveLocalBackgroundShell`).
   * Returning `path: null` exercises the platform-exec fallback without touching the host.
   */
  resolveShell?: () => LocalBackgroundShellResolution;
}
