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
import type { AcpClientManagerInternal } from './internal.js';

export async function logoutAgent(this: AcpClientManagerInternal, id: string, customPath?: string): Promise<AcpAgentStatus> {
    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[id];
    if (!config) {
      throw new AcpClientError('not_found', `ACP 智能体 "${id}" 不存在`);
    }
    await this.closeSessionsForAgent(id);

    const spawned = await this.spawnAndInitialize(config, { timeoutMs: this.probeTimeoutMs });
    try {
      if (spawned.init.agentCapabilities?.auth?.logout) {
        await runWithTimeout(this.probeTimeoutMs, (signal) =>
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
    this.statusCache.deleteAndPurge(id, customPath);
    return await this.probeAgent(id, customPath);
  }

export function listStatuses(this: AcpClientManagerInternal, customPath?: string): AcpAgentStatus[] {
    const file = loadAcpConfig(customPath);
    const agents = file.acpAgents ?? {};
    return this.statusCache.listStatuses(agents, customPath);
  }

export function upsertAgent(this: AcpClientManagerInternal, id: string, input: AcpAgentInput, customPath?: string): AcpAgentStatus {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    const existing = agents[id];
    const normalized = normalizeAcpAgentInput(input, existing);
    agents[id] = normalized;
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    this.statusCache.deleteAndPurge(id, customPath);
    void this.closeSessionsForAgent(id);
    return buildStatusView(id, normalized);
  }

export async function setAgentEnabled(
    this: AcpClientManagerInternal,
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
      await this.closeSessionsForAgent(id);
    }
    this.statusCache.deleteAndPurge(id, customPath);
    return buildStatusView(id, updated);
  }

export async function removeAgent(this: AcpClientManagerInternal, id: string, customPath?: string): Promise<boolean> {
    const file = loadAcpConfig(customPath);
    const agents = { ...file.acpAgents };
    if (!agents[id]) return false;
    delete agents[id];
    saveAcpConfig({ ...file, acpAgents: agents }, customPath);
    runHooks(removeCleanupHooks, id);
    this.statusCache.deleteAndPurge(id, customPath);
    await this.closeSessionsForAgent(id);
    return true;
  }

export async function evictSession(this: AcpClientManagerInternal, agentId: string, sessionId: string, sessionScope?: string): Promise<void> {
    await this.pool.evictSession(agentId, sessionId, sessionScope);
  }

export async function closeSessionsForAgent(this: AcpClientManagerInternal, agentId: string): Promise<void> {
    await this.pool.closeSessionsForAgent(agentId);
  }

/** 还活着且 cwd 在这个目录里的会话（删 Bot 目录前先看是谁占着，规格 §3.2）。 */
export function sessionsUnderDir(this: AcpClientManagerInternal, dir: string): WarmSessionProcess[] {
    return this.pool.sessionsUnderDir(dir);
  }

/** 关掉 cwd 在这个目录里的会话，返回关闭的数量。 */
export async function closeSessionsUnderDir(this: AcpClientManagerInternal, dir: string): Promise<number> {
    return await this.pool.closeSessionsUnderDir(dir);
  }

export async function closeAll(this: AcpClientManagerInternal): Promise<void> {
    for (const hook of closeAllCleanupHooks) {
      try {
        hook();
      } catch {
        // ignore
      }
    }
    await this.pool.closeAll();
    this.statusCache.clear();
    flushAcpProbeCache();
  }
