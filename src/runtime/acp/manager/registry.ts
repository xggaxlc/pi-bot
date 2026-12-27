import { AGENT_METHODS } from '@agentclientprotocol/sdk/unstable';
import type {
  AcpAgentConfig,
  AcpAgentInput,
  AcpAgentStatus,
} from '../../../contracts/acp.js';
import {
  loadAcpConfig,
  normalizeAcpAgentInput,
  saveAcpConfig,
} from '../../../domain/acp-config.js';
import {
  buildStatusView,
  flushAcpProbeCache,
} from '../probe-cache.js';
import { AcpClientError } from '../protocol-options.js';
import { runWithTimeout } from '../turn-watchdog.js';
import type { WarmSessionProcess } from '../process-pool.js';
import {
  removeCleanupHooks,
  disableCleanupHooks,
  closeAllCleanupHooks,
  runHooks,
} from './shared.js';
import { probeAgent, spawnAndInitialize } from './probe.js';
import type { AcpClientManagerState } from './internal.js';

export async function logoutAgent(state: AcpClientManagerState, id: string, customPath?: string): Promise<AcpAgentStatus> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    await closeSessionsForAgent(state, id);

    const spawned = await spawnAndInitialize(state, config, { timeoutMs: state.probeTimeoutMs });
    try {
      if (spawned.init.agentCapabilities?.auth?.logout) {
        await runWithTimeout(state.probeTimeoutMs, (signal) =>
          spawned.connection.agent.request(
            AGENT_METHODS.logout,
            {},
            { cancellationSignal: signal, stopWaitingOnCancel: true },
          ),
        );
      }
    } finally {
      await spawned.close();
    }
    state.statusCache.deleteAndPurge(id, customPath);
    return await probeAgent(state, id, customPath);
  }

export function listStatuses(state: AcpClientManagerState, customPath?: string): AcpAgentStatus[] {
    const file = loadAcpConfig(customPath);
    const agents = file.acpAgents ?? {};
    return state.statusCache.listStatuses(agents, customPath);
  }

export function upsertAgent(state: AcpClientManagerState, id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    const normalized = normalizeAcpAgentInput(input, existing);
    agents[id] = normalized;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    state.statusCache.deleteAndPurge(id, customPath);
    void closeSessionsForAgent(state, id);
    return buildStatusView(id, normalized);
  }

export async function setAgentEnabled(
    state: AcpClientManagerState,
    id: string,
    enabled: boolean,
    customPath?: string,
  ): Promise<AcpAgentStatus | undefined> {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    if (!existing) return undefined;
    const updated: AcpAgentConfig = { ...existing, enabled };
    agents[id] = updated;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    if (!enabled) {
      runHooks(disableCleanupHooks, id);
      await closeSessionsForAgent(state, id);
    }
    state.statusCache.deleteAndPurge(id, customPath);
    return buildStatusView(id, updated);
  }

export async function removeAgent(state: AcpClientManagerState, id: string, customPath?: string): Promise<boolean> {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    if (!agents[id]) return false;
    delete agents[id];
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    runHooks(removeCleanupHooks, id);
    state.statusCache.deleteAndPurge(id, customPath);
    await closeSessionsForAgent(state, id);
    return true;
  }

export async function evictSession(state: AcpClientManagerState, agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    await state.pool.evictSession(agentId, sessionId, sessionScope);
  }

export async function closeSessionsForAgent(state: AcpClientManagerState, agentId: string): Promise<void> {
    await state.pool.closeSessionsForAgent(agentId);
  }

/** 还活着且 cwd 在这个目录里的会话（删 Bot 目录前先看是谁占着，规格 §3.2）。 */
export function sessionsUnderDir(state: AcpClientManagerState, dir: string): WarmSessionProcess[] {
    return state.pool.sessionsUnderDir(dir);
  }

/** 关掉 cwd 在这个目录里的会话，返回关闭的数量。 */
export async function closeSessionsUnderDir(state: AcpClientManagerState, dir: string): Promise<number> {
    return await state.pool.closeSessionsUnderDir(dir);
  }

export async function closeAll(state: AcpClientManagerState): Promise<void> {
    for (const hook of closeAllCleanupHooks) {
      try {
        hook();
      } catch {
        // ignore
      }
    }
    await state.pool.closeAll();
    state.statusCache.clear();
    flushAcpProbeCache();
  }
