export type BackgroundJobStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'interrupted';

/**
 * What a managed job actually runs:
 *
 * - `shell` — `bash` / `remote_bash` (`background` / `waitSec`); the row records `pid` / `pidIdentity`.
 * - `acp` — a delegated external ACP agent (`acp_run` in background mode); no OS process of ours owns it, the
 *   only handle is the job's `AbortController` plus the agent's own session id.
 */
export type BackgroundJobKind = 'shell' | 'acp';

export interface BackgroundJobRecord {
  id: string;
  botId: string;
  conversationId: string;
  kind: BackgroundJobKind;
  /** Shown as `外部智能体 · <agent>` in the UI; empty for shell jobs. */
  acpAgent: string;
  /** Filled as soon as the external agent reports it, so the UI/model can continue that session. */
  acpSessionId: string;
  label: string;
  command: string;
  envId: string;
  cwd: string;
  daemon: boolean;
  notifyOnExit: boolean;
  timeoutSec: number;
  status: BackgroundJobStatus;
  pid: number | null;
  /** Opaque start-time identity recorded at spawn; used to refuse signals to a reused PID. */
  pidIdentity: string | null;
  exitCode: number | null;
  logPath: string;
  outputBytes: number;
  tailPreview: string;
  error: string;
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
  notifiedAt: number | null;
}

/** UI-facing projection of a managed background job (`background_jobs`): a shell command or a delegated agent. */
export interface BackgroundJobView {
  id: string;
  botId: string;
  conversationId: string;
  kind: BackgroundJobKind;
  acpAgent: string;
  acpSessionId: string;
  label: string;
  command: string;
  envId: string;
  daemon: boolean;
  status: BackgroundJobStatus;
  exitCode: number | null;
  outputBytes: number;
  tailPreview: string;
  error: string;
  createdAt: number;
  startedAt: number;
  finishedAt: number | null;
}

/** SSE `bg_job` event payload carrying the latest visible background jobs for one conversation. */
export interface BackgroundJobEventPayload {
  botId: string;
  conversationId: string;
  jobs: BackgroundJobView[];
}

/** Response of `GET /api/threads/:conversationId/bg-jobs/:jobId/logs`. */
export interface BackgroundJobLogsResponse {
  job: BackgroundJobView;
  content: string;
  totalBytes: number;
  offsetBytes: number;
  truncated: boolean;
}
