import {
  AGENT_METHODS,
  type InitializeResponse,
} from '@agentclientprotocol/sdk/unstable';
import type {
  AcpAgentConfig,
  AcpAgentInfoView,
  AcpUsageBucketView,
  AcpUsageGroupView,
  AcpUsageView,
} from '../../contracts/acp.js';
import { ACP_AUTH_REQUIRED_MESSAGE } from '../../domain/acp-config.js';
import { redactSecretsInText } from './output-sanitize.js';
import {
  resolveWorkingDir,
  spawnAndInitializeProcess,
  type SpawnedConnection,
} from './process-pool.js';
import {
  ACP_QUOTA_STATUS_METHOD,
  ACP_QUOTA_UNSUPPORTED_MESSAGE,
  AcpClientError,
  errorMessageOf,
  isAntigravityInit,
  isAuthRequiredError,
  resolveWindowOrder,
  supportsQuotaStatus,
} from './protocol-options.js';
import { runWithTimeout } from './turn-watchdog.js';
import type { AcpClientManagerState } from './manager/internal.js';

const DELETE_SESSION_TIMEOUT_MS = 1500;
const EMAIL_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g;

function asPlainObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Strip secret patterns and email addresses from untrusted quota labels, descriptions, and errors. */
export function redactQuotaText(text: string): string {
  if (!text) return text;
  return redactSecretsInText(text).replace(EMAIL_RE, '[redacted]');
}

function sanitizeOptionalText(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const cleaned = redactQuotaText(trimmed).trim();
  return cleaned || undefined;
}

function isMethodNotFoundError(error: unknown): boolean {
  if (error && typeof error === 'object' && (error as { code?: unknown }).code === -32601) {
    return true;
  }
  return /method not found/i.test(errorMessageOf(error));
}

function isTimeoutOrAbortError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { name?: unknown; code?: unknown; data?: unknown; cause?: unknown };
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return true;
  if (err.code === -32800) return true;
  if (err.data && err.data !== error && isTimeoutOrAbortError(err.data)) return true;
  if (err.cause && err.cause !== error && isTimeoutOrAbortError(err.cause)) return true;
  return /\b(abort(?:ed)?|timed? ?out)\b/i.test(errorMessageOf(error));
}

/**
 * Normalize ISO 8601 window durations from ACP `quota/status` (`QuotaMeter.window`):
 * `PT5H` -> `5h`, `P7D` -> `weekly`, unknown durations preserved as trimmed string.
 */
export function mapQuotaWindow(rawWindow: string | null | undefined): string | undefined {
  if (typeof rawWindow !== 'string') return undefined;
  const trimmed = rawWindow.trim();
  if (!trimmed) return undefined;
  const upper = trimmed.toUpperCase();
  if (upper === 'PT5H') return '5h';
  if (upper === 'P7D') return 'weekly';
  return trimmed;
}

function formatQuotaWindowFallbackName(win: string | undefined, meterId: string): string {
  if (win === '5h') return '5-hour limit';
  if (win === 'weekly') return 'Weekly limit';
  return win || meterId;
}

function isClaudeQuotaAgent(agentInfo?: AcpAgentInfoView): boolean {
  const infoText = `${agentInfo?.name ?? ''} ${agentInfo?.title ?? ''}`;
  return /claude|cc-remote/i.test(infoText);
}

function titleCaseSlug(slug: string): string {
  return slug
    .split(/[_\s-]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ');
}

function resolveQuotaGroupName(
  poolId: string,
  poolLabel: string | undefined,
  agentInfo?: AcpAgentInfoView,
): string {
  if (poolId === 'plan') {
    if (isClaudeQuotaAgent(agentInfo)) return 'Claude';
    return poolLabel || sanitizeOptionalText(agentInfo?.title) || sanitizeOptionalText(agentInfo?.name) || 'Plan usage';
  }
  if (poolId.startsWith('seven_day_')) {
    if (poolLabel) {
      const stripped = poolLabel.replace(/\s+weekly$/i, '').trim();
      if (stripped) return stripped;
    }
    const modelSlug = poolId.slice('seven_day_'.length).trim();
    if (modelSlug) return titleCaseSlug(modelSlug);
  }
  return poolLabel || sanitizeOptionalText(poolId) || '默认配额';
}

function supportsSessionDelete(init: InitializeResponse): boolean {
  const sessionCaps = init.agentCapabilities?.sessionCapabilities as { delete?: unknown } | undefined;
  const del = sessionCaps?.delete;
  return del !== null && del !== undefined && typeof del === 'object' && !Array.isArray(del);
}

/**
 * Map an ACP `quota/status` (`QuotaStatusResponse` from `@agentclientprotocol/sdk` v2.14+)
 * payload into `AcpUsageView`.
 *
 * Uses a strict field allowlist so `_meta`, `account`, `email`, and any extra account metadata
 * never enter the returned view. Pools with `state` other than `available` / `exhausted` (or
 * omitted/null), meters marked `unavailable`, and meters missing a finite `usedPercent` are
 * skipped rather than fabricated as `0%` or `100%`.
 */
export function mapQuotaStatusResponse(
  agentId: string,
  raw: unknown,
  checkedAt: number,
  options?: { agentInfo?: AcpAgentInfoView },
): AcpUsageView {
  const root = asPlainObject(raw);
  if (!root || !Array.isArray(root.pools)) {
    throw new AcpClientError('runtime', '无法解析订阅额度响应');
  }

  const groupBuckets = new Map<
    string,
    {
      name: string;
      description?: string;
      buckets: Array<{ order: number; bucket: AcpUsageBucketView }>;
      usedIds: Set<string>;
      nextOrder: number;
    }
  >();

  for (let poolIdx = 0; poolIdx < root.pools.length; poolIdx += 1) {
    const pool = asPlainObject(root.pools[poolIdx]);
    if (!pool) continue;

    // Per ACP spec, any state other than 'available' or 'exhausted' MUST be treated as unavailable;
    // null/undefined means the agent did not report a state.
    if (pool.state !== undefined && pool.state !== null) {
      if (typeof pool.state !== 'string' || (pool.state !== 'available' && pool.state !== 'exhausted')) {
        continue;
      }
    }

    if (!Array.isArray(pool.meters) || pool.meters.length === 0) continue;

    const poolId = typeof pool.poolId === 'string' && pool.poolId.trim() ? pool.poolId.trim() : `pool-${poolIdx}`;
    const poolLabel = sanitizeOptionalText(pool.label);
    const poolDescription = sanitizeOptionalText(pool.description);
    const groupName = resolveQuotaGroupName(poolId, poolLabel, options?.agentInfo);
    const safePoolId = sanitizeOptionalText(poolId) ?? `pool-${poolIdx}`;

    for (let meterIdx = 0; meterIdx < pool.meters.length; meterIdx += 1) {
      const meter = asPlainObject(pool.meters[meterIdx]);
      if (!meter) continue;
      if (typeof meter.status === 'string' && meter.status.trim().toLowerCase() === 'unavailable') {
        continue;
      }
      if (typeof meter.usedPercent !== 'number' || !Number.isFinite(meter.usedPercent)) {
        continue;
      }

      const remainingFraction = Math.min(1, Math.max(0, 1 - meter.usedPercent / 100));
      const meterId =
        typeof meter.meterId === 'string' && meter.meterId.trim()
          ? sanitizeOptionalText(meter.meterId) ?? `meter-${meterIdx}`
          : `meter-${meterIdx}`;
      const win = mapQuotaWindow(typeof meter.window === 'string' ? meter.window : undefined);
      const name = sanitizeOptionalText(meter.label) ?? formatQuotaWindowFallbackName(win, meterId);
      const rawReset = typeof meter.resetsAt === 'string' ? meter.resetsAt.trim() : '';
      const resetTime = rawReset && Number.isFinite(Date.parse(rawReset)) ? rawReset : undefined;

      let group = groupBuckets.get(groupName);
      if (!group) {
        group = {
          name: groupName,
          ...(poolDescription ? { description: poolDescription } : {}),
          buckets: [],
          usedIds: new Set<string>(),
          nextOrder: 0,
        };
        groupBuckets.set(groupName, group);
      } else if (!group.description && poolDescription) {
        group.description = poolDescription;
      }

      const baseId = `${safePoolId}:${meterId}`;
      let id = baseId;
      let suffix = 1;
      while (group.usedIds.has(id)) {
        suffix += 1;
        id = `${baseId}:${suffix}`;
      }
      group.usedIds.add(id);

      group.buckets.push({
        order: group.nextOrder++,
        bucket: {
          id,
          name,
          ...(win ? { window: win } : {}),
          remainingFraction,
          ...(resetTime ? { resetTime } : {}),
        },
      });
    }
  }

  const groups: AcpUsageGroupView[] = [];
  for (const group of groupBuckets.values()) {
    if (group.buckets.length === 0) continue;
    group.buckets.sort((a, b) => {
      const diff = resolveWindowOrder(a.bucket.window) - resolveWindowOrder(b.bucket.window);
      return diff !== 0 ? diff : a.order - b.order;
    });
    groups.push({
      name: group.name,
      ...(group.description ? { description: group.description } : {}),
      buckets: group.buckets.map((entry) => entry.bucket),
    });
  }

  return {
    agentId,
    groups,
    checkedAt,
  };
}

function toQuotaClientError(error: unknown, timeoutMs: number): AcpClientError {
  if (error instanceof AcpClientError) {
    if (error.code === 'runtime' && isTimeoutOrAbortError(error)) {
      return new AcpClientError('timeout', `查询 ACP 订阅额度超时 (${Math.round(timeoutMs / 1000)}s)`, {
        cause: error,
      });
    }
    const cleanMessage = redactQuotaText(error.message);
    return cleanMessage === error.message
      ? error
      : new AcpClientError(error.code, cleanMessage, { cause: error });
  }
  if (isMethodNotFoundError(error)) {
    return new AcpClientError('unsupported', ACP_QUOTA_UNSUPPORTED_MESSAGE, { cause: error });
  }
  if (isAuthRequiredError(error)) {
    return new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE, { cause: error });
  }
  if (isTimeoutOrAbortError(error)) {
    return new AcpClientError('timeout', `查询 ACP 订阅额度超时 (${Math.round(timeoutMs / 1000)}s)`, {
      cause: error,
    });
  }
  return new AcpClientError('runtime', redactQuotaText(errorMessageOf(error)) || '查询订阅额度失败', {
    cause: error,
  });
}

export async function fetchQuotaStatusOnConnection(
  agentId: string,
  connection: SpawnedConnection['connection'],
  init: InitializeResponse,
  timeoutMs: number,
  now: () => number,
): Promise<AcpUsageView> {
  let raw: unknown;
  try {
    raw = await runWithTimeout(timeoutMs, (signal) =>
      connection.agent.request(
        ACP_QUOTA_STATUS_METHOD as never,
        {},
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      ),
    );
  } catch (error) {
    throw toQuotaClientError(error, timeoutMs);
  }
  const agentInfo: AcpAgentInfoView | undefined = init.agentInfo
    ? {
        name: init.agentInfo.name,
        ...(init.agentInfo.title ? { title: init.agentInfo.title } : {}),
        version: init.agentInfo.version,
      }
    : undefined;
  return mapQuotaStatusResponse(agentId, raw, now(), { agentInfo });
}

export type TempQuotaFetchResult =
  | { fallbackToUsageCli: true }
  | { fallbackToUsageCli: false; usage: AcpUsageView };

/**
 * Spawn an ephemeral ACP process (`initialize` -> `session/new` without MCP/prompt ->
 * `quota/status` -> `session/delete` -> close). Ignores custom notifications such as
 * `auth/status_update` so account emails are never logged or stored.
 */
export async function fetchQuotaStatusWithTempProcess(
  state: AcpClientManagerState,
  agentId: string,
  config: AcpAgentConfig,
  options: { allowLegacyAgyFallback: boolean },
): Promise<TempQuotaFetchResult> {
  let spawned: SpawnedConnection;
  try {
    spawned = await spawnAndInitializeProcess(config, {
      permissionMode: 'deny_all',
      allowElicitation: false,
      elicitationAgentId: `${agentId}::quota`,
      timeoutMs: state.probeTimeoutMs,
      clientVersion: state.clientVersion,
    });
  } catch (error) {
    throw toQuotaClientError(error, state.probeTimeoutMs);
  }

  let sessionId: string | undefined;
  try {
    if (!supportsQuotaStatus(spawned.init)) {
      if (options.allowLegacyAgyFallback && isAntigravityInit(spawned.init)) {
        return { fallbackToUsageCli: true };
      }
      throw new AcpClientError('unsupported', ACP_QUOTA_UNSUPPORTED_MESSAGE);
    }

    const cwd = resolveWorkingDir(config.cwd);
    const sessionRes = await runWithTimeout(state.probeTimeoutMs, (signal) =>
      spawned.connection.agent.request(
        AGENT_METHODS.session_new,
        { cwd, mcpServers: [] },
        { cancellationSignal: signal, stopWaitingOnCancel: true },
      ),
    );
    sessionId = sessionRes.sessionId;

    const usage = await fetchQuotaStatusOnConnection(
      agentId,
      spawned.connection,
      spawned.init,
      state.probeTimeoutMs,
      state.now,
    );
    return { fallbackToUsageCli: false, usage };
  } catch (error) {
    throw toQuotaClientError(error, state.probeTimeoutMs);
  } finally {
    if (sessionId) {
      const cleanupTimeoutMs = Math.min(DELETE_SESSION_TIMEOUT_MS, Math.max(200, state.probeTimeoutMs));
      try {
        if (supportsSessionDelete(spawned.init)) {
          await runWithTimeout(cleanupTimeoutMs, (signal) =>
            spawned.connection.agent.request(
              AGENT_METHODS.session_delete,
              { sessionId: sessionId! },
              { cancellationSignal: signal, stopWaitingOnCancel: true },
            ),
          );
        } else if (spawned.init.agentCapabilities?.sessionCapabilities?.close) {
          await runWithTimeout(cleanupTimeoutMs, (signal) =>
            spawned.connection.agent.request(
              AGENT_METHODS.session_close,
              { sessionId: sessionId! },
              { cancellationSignal: signal, stopWaitingOnCancel: true },
            ),
          );
        }
      } catch {
        // Best effort: process termination below guarantees no lingering session process.
      }
    }
    await spawned.close();
  }
}
