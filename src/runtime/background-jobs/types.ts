import type { Conversation } from '@earendil-works/pi-durable';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import type {
  BackgroundJobEventPayload,
  BackgroundJobRecord,
  BackgroundJobView,
} from '../../contracts/background-jobs.js';
import type { BotDb } from '../../db.js';
import type { DomainStore } from '../../domain/store.js';
import type { EnvironmentsPool } from '../environments-pool.js';
import type { LocalBackgroundShellResolution } from './local-exec.js';

export const BG_JOB_DEFAULT_TIMEOUT_SEC = 4 * 60 * 60;
export const BG_JOB_DAEMON_DEFAULT_TIMEOUT_SEC = 24 * 60 * 60;
export const BG_JOB_MAX_TIMEOUT_SEC = 24 * 60 * 60;
export const BG_JOB_MAX_WAIT_SEC = 300;
export const MAX_RUNNING_BG_JOBS_PER_CONVERSATION = 8;
export const MAX_RUNNING_BG_JOBS_PER_BOT = 16;
export const VISIBLE_BG_JOBS_LIMIT = 15;
export const LIVE_BROADCAST_THROTTLE_MS = 1500;
export const BG_JOB_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

export function toBackgroundJobView(row: BackgroundJobRecord): BackgroundJobView {
  return {
    id: row.id,
    botId: row.botId,
    conversationId: row.conversationId,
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
  /** Test seam: override execution environment construction. */
  envFactory?: (input: { envId: string; cwd: string; isRemoteTool: boolean }) => ExecutionEnv;
  /**
   * Test seam: override local bash resolution (default `resolveLocalBackgroundShell`).
   * Returning `path: null` exercises the platform-exec fallback without touching the host.
   */
  resolveShell?: () => LocalBackgroundShellResolution;
}
