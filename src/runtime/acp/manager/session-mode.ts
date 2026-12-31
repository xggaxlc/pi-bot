import {
  AGENT_METHODS,
  type InitializeResponse,
  type SessionModeState,
} from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentConfig, AcpPermissionMode } from '../../../contracts/acp.js';
import type { SecurityPreset } from '../../../contracts/settings.js';
import {
  isClaudeAcpCommand,
  resolveEffectiveAcpLaunchPermissionMode,
} from '../bundled-command.js';
import { redactSecretsInText } from '../output-sanitize.js';
import type { WarmSessionEntry } from '../process-pool.js';
import {
  AcpClientError,
  errorMessageOf,
  isClaudeAcpInit,
} from '../protocol-options.js';
import { runWithTimeout } from '../turn-watchdog.js';
import type { AcpClientManagerState } from './internal.js';
import { log } from './shared.js';
import type { AcpRunPromptInput } from './types.js';

export const CLAUDE_MANUAL_APPROVAL_MODE_ID = 'default';

export interface AcpSessionModeState {
  initialModeId: string;
  currentModeId: string;
  availableModeIds: string[];
}

export function isClaudeAcpEngine(command: string, init: InitializeResponse): boolean {
  return isClaudeAcpCommand(command) || isClaudeAcpInit(init);
}

export function parseSessionModeState(
  modes: SessionModeState | null | undefined,
): AcpSessionModeState | undefined {
  if (!modes || typeof modes.currentModeId !== 'string') return undefined;
  const currentModeId = modes.currentModeId.trim();
  if (!currentModeId) return undefined;
  const availableModeIds: string[] = [];
  if (Array.isArray(modes.availableModes)) {
    for (const mode of modes.availableModes) {
      if (mode && typeof mode.id === 'string') {
        const id = mode.id.trim();
        if (id && !availableModeIds.includes(id)) {
          availableModeIds.push(id);
        }
      }
    }
  }
  return {
    initialModeId: currentModeId,
    currentModeId,
    availableModeIds,
  };
}

export function applyClaudeCurrentModeUpdate(
  entry: Pick<WarmSessionEntry, 'sessionModeState'>,
  update: { currentModeId?: unknown },
): void {
  if (!entry.sessionModeState || typeof update.currentModeId !== 'string') return;
  const nextModeId = update.currentModeId.trim();
  if (nextModeId) {
    entry.sessionModeState.currentModeId = nextModeId;
  }
}

/**
 * Resolve the Claude ACP session mode before dispatching a prompt turn.
 * Returns `undefined` when the session did not advertise `default` mode.
 *
 * - `auto_allow`, or `follow_policy` + `open` without tightened rules -> session initial mode
 *   (never proactively escalates to `bypassPermissions`).
 * - Everything else (including omitted `effectiveSecurityPreset`, `readonly`, `strict`, `standard`,
 *   `open` with tightened rules, and `read_only` / `deny_all` / `ask` / `workspace_edits`) -> `default`.
 *   `readonly` intentionally stays on `default` (not `plan`); write denials are enforced by `permission-gate.ts`.
 */
export function resolveClaudeTargetSessionMode(
  permissionMode: AcpPermissionMode,
  effectiveSecurityPreset: SecurityPreset | undefined,
  modeState: AcpSessionModeState | undefined,
  options?: { hasTightenedRules?: boolean },
): string | undefined {
  if (!modeState || !modeState.availableModeIds.includes(CLAUDE_MANUAL_APPROVAL_MODE_ID)) {
    return undefined;
  }
  const effectiveMode = resolveEffectiveAcpLaunchPermissionMode(
    permissionMode,
    effectiveSecurityPreset,
    options,
  );
  if (effectiveMode === 'auto_allow') {
    return modeState.initialModeId;
  }
  return CLAUDE_MANUAL_APPROVAL_MODE_ID;
}

export async function syncClaudeSessionMode(
  state: AcpClientManagerState,
  entry: WarmSessionEntry,
  config: AcpAgentConfig,
  input: AcpRunPromptInput,
): Promise<void> {
  const modeState = entry.sessionModeState;
  if (!modeState) return;
  const targetMode = resolveClaudeTargetSessionMode(
    config.permissionMode ?? 'follow_policy',
    input.effectiveSecurityPreset,
    modeState,
    { hasTightenedRules: input.hasTightenedSecurityRules },
  );
  if (!targetMode || targetMode === modeState.currentModeId) return;
  if (
    targetMode !== CLAUDE_MANUAL_APPROVAL_MODE_ID &&
    !modeState.availableModeIds.includes(targetMode)
  ) {
    return;
  }
  if (input.signal?.aborted) {
    state.pool.armIdleTimer(entry);
    throw new AcpClientError('cancelled', `ACP 智能体 "${entry.agentId}" 执行已取消`);
  }
  try {
    await runWithTimeout(state.probeTimeoutMs, (signal) =>
      entry.connection.agent.request(
        AGENT_METHODS.session_set_mode,
        { sessionId: entry.sessionId, modeId: targetMode },
        {
          cancellationSignal: input.signal ? AbortSignal.any([signal, input.signal]) : signal,
          stopWaitingOnCancel: true,
        },
      ),
    );
    modeState.currentModeId = targetMode;
  } catch (error) {
    if (input.signal?.aborted) {
      state.pool.armIdleTimer(entry);
      throw new AcpClientError('cancelled', `ACP 智能体 "${entry.agentId}" 执行已取消`, {
        cause: error,
      });
    }
    const detail = redactSecretsInText(errorMessageOf(error));
    if (targetMode === CLAUDE_MANUAL_APPROVAL_MODE_ID) {
      state.pool.armIdleTimer(entry);
      throw new AcpClientError(
        'permission_mode',
        `ACP 智能体 "${entry.agentId}" 无法切换到手动审批模式 (default)，已中止本轮执行以避免绕过权限检查：${detail}`,
        { cause: error },
      );
    }
    log.warn(
      `ACP agent "${entry.agentId}" failed to restore initial session mode "${targetMode}" (staying in "${modeState.currentModeId}"):`,
      detail,
    );
  }
}
