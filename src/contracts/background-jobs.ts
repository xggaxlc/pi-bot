export type BackgroundJobStatus =
  | 'running'
  | 'completed'
  | 'failed'
  | 'timeout'
  | 'cancelled'
  | 'interrupted';

/**
 * Managed shell background job (`bash` / `remote_bash` with `background` / `waitSec`);
 * records `pid` / `pidIdentity` for safe process-group signalling.
 */
export interface BackgroundJobRecord {
  id: string;
  botId: string;
  conversationId: string;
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

/** UI-facing projection of a managed background job (`background_jobs`). */
export interface BackgroundJobView {
  id: string;
  botId: string;
  conversationId: string;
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
