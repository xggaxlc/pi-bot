import fs from 'node:fs';
import path from 'node:path';
import type { InitializeResponse } from '@agentclientprotocol/sdk/unstable';
import { PATHS } from '../../config.js';
import type {
  AcpAgentConfig,
  AcpAgentInfoView,
  AcpAgentStatus,
  AcpAuthMethodView,
  AcpOptionChoiceView,
} from '../../contracts/acp.js';
import { ACP_DEFAULT_TIMEOUT_SEC } from '../../domain/acp-config.js';
import { createLogger } from '../../log.js';
import {
  mapAuthMethods,
  supportsAcpUsageCli,
  supportsQuotaStatus,
  supportsSteering,
  type ParsedConfigChoices,
} from './protocol-options.js';

const log = createLogger('acp-manager');

export interface ProbeSummary {
  connected: boolean;
  authenticated: boolean | 'unknown';
  needsAuth: boolean;
  agentInfo?: AcpAgentInfoView;
  authMethods: AcpAuthMethodView[];
  terminalEnvByMethod?: Record<string, Record<string, string>>;
  supportsLogout: boolean;
  supportsLoadSession: boolean;
  supportsCloseSession: boolean;
  supportsSteering?: boolean;
  supportsQuotaStatus?: boolean;
  initialModel?: string;
  models: AcpOptionChoiceView[];
  thinkingLevels: AcpOptionChoiceView[];
  error?: string;
  lastCheckedAt: number;
}

type PersistedProbeSummary = Omit<ProbeSummary, 'terminalEnvByMethod'>;

interface PersistedProbeCacheFile {
  version: 1;
  entries: Record<string, PersistedProbeSummary>;
}

export function resolveProbeCachePath(customPath?: string): string {
  if (customPath) {
    const base = path.basename(customPath);
    if (base === 'acp.json' || base === 'acp.yaml' || base === 'acp.yml') {
      return path.join(path.dirname(customPath), 'acp-probe-cache.json');
    }
    return `${customPath}.probe-cache.json`;
  }
  return path.join(PATHS.data, 'acp-probe-cache.json');
}

function sanitizeBasicChoices(raw: unknown): AcpOptionChoiceView[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpOptionChoiceView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    out.push({
      id: rec.id,
      name: typeof rec.name === 'string' && rec.name ? rec.name : rec.id,
      ...(description ? { description } : {}),
    });
  }
  return out;
}

function sanitizeOptionChoices(raw: unknown): AcpOptionChoiceView[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpOptionChoiceView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const description =
      typeof rec.description === 'string' && rec.description.trim()
        ? rec.description.trim()
        : undefined;
    const thinkingLevels = Array.isArray(rec.thinkingLevels)
      ? sanitizeBasicChoices(rec.thinkingLevels)
      : undefined;
    out.push({
      id: rec.id,
      name: typeof rec.name === 'string' && rec.name ? rec.name : rec.id,
      ...(description ? { description } : {}),
      ...(thinkingLevels !== undefined ? { thinkingLevels } : {}),
    });
  }
  return out;
}

function mergeSessionModels(
  prev: ProbeSummary | undefined,
  parsed: ParsedConfigChoices,
): AcpOptionChoiceView[] {
  const prevById = new Map((prev?.models ?? []).map((m) => [m.id, m]));
  const baseModels =
    prev?.authenticated === true && prev.models.length > 0
      ? prev.models
      : parsed.models.length > 0
        ? parsed.models
        : prev?.models ?? [];

  const parsedById = new Map(parsed.models.map((m) => [m.id, m]));
  const merged: AcpOptionChoiceView[] = baseModels.map((m) => {
    const fromParsed = parsedById.get(m.id);
    const fromPrev = prevById.get(m.id);
    const description = fromParsed?.description || m.description || fromPrev?.description;
    const existingThinking =
      fromParsed?.thinkingLevels ?? m.thinkingLevels ?? fromPrev?.thinkingLevels;
    const nextThinking =
      parsed.currentModel && m.id === parsed.currentModel
        ? [...parsed.thinkingLevels]
        : existingThinking;
    return {
      id: m.id,
      name: fromParsed?.name || m.name,
      ...(description ? { description } : {}),
      ...(nextThinking !== undefined ? { thinkingLevels: nextThinking } : {}),
    };
  });

  if (prev?.authenticated === true && prev.models.length > 0) {
    for (const m of parsed.models) {
      if (prevById.has(m.id)) continue;
      const nextThinking =
        parsed.currentModel && m.id === parsed.currentModel
          ? [...parsed.thinkingLevels]
          : m.thinkingLevels;
      merged.push({
        id: m.id,
        name: m.name,
        ...(m.description ? { description: m.description } : {}),
        ...(nextThinking !== undefined ? { thinkingLevels: nextThinking } : {}),
      });
    }
  }
  return merged;
}

function sanitizeAuthMethods(raw: unknown): AcpAuthMethodView[] {
  if (!Array.isArray(raw)) return [];
  const out: AcpAuthMethodView[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.id !== 'string' || !rec.id) continue;
    const type: 'agent' | 'terminal' = rec.type === 'terminal' ? 'terminal' : 'agent';
    const args = Array.isArray(rec.args)
      ? rec.args.filter((a): a is string => typeof a === 'string')
      : undefined;
    out.push({
      id: rec.id,
      name: typeof rec.name === 'string' && rec.name ? rec.name : rec.id,
      type,
      ...(typeof rec.description === 'string' ? { description: rec.description } : {}),
      ...(args && args.length > 0 ? { args } : {}),
    });
  }
  return out;
}

function sanitizePersistedEntry(raw: unknown): PersistedProbeSummary | undefined {
  if (!raw || typeof raw !== 'object') return undefined;
  const rec = raw as Record<string, unknown>;
  if (typeof rec.connected !== 'boolean' || typeof rec.needsAuth !== 'boolean') return undefined;
  if (typeof rec.lastCheckedAt !== 'number' || !Number.isFinite(rec.lastCheckedAt)) return undefined;
  const authenticated =
    rec.authenticated === true || rec.authenticated === false ? rec.authenticated : 'unknown';
  const rawInfo = rec.agentInfo && typeof rec.agentInfo === 'object' ? (rec.agentInfo as Record<string, unknown>) : undefined;
  const agentInfo: AcpAgentInfoView | undefined = rawInfo
    ? {
        ...(typeof rawInfo.name === 'string' ? { name: rawInfo.name } : {}),
        ...(typeof rawInfo.title === 'string' ? { title: rawInfo.title } : {}),
        ...(typeof rawInfo.version === 'string' ? { version: rawInfo.version } : {}),
      }
    : undefined;
  const hasAgentInfo = Boolean(agentInfo && (agentInfo.name || agentInfo.title || agentInfo.version));
  return {
    connected: rec.connected,
    authenticated,
    needsAuth: rec.needsAuth,
    ...(hasAgentInfo ? { agentInfo } : {}),
    authMethods: sanitizeAuthMethods(rec.authMethods),
    supportsLogout: Boolean(rec.supportsLogout),
    supportsLoadSession: Boolean(rec.supportsLoadSession),
    supportsCloseSession: Boolean(rec.supportsCloseSession),
    ...(rec.supportsSteering === true ? { supportsSteering: true } : {}),
    ...(typeof rec.supportsQuotaStatus === 'boolean'
      ? { supportsQuotaStatus: rec.supportsQuotaStatus }
      : {}),
    ...(typeof rec.initialModel === 'string' && rec.initialModel
      ? { initialModel: rec.initialModel }
      : {}),
    models: sanitizeOptionChoices(rec.models),
    thinkingLevels: sanitizeOptionChoices(rec.thinkingLevels),
    ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
    lastCheckedAt: rec.lastCheckedAt,
  };
}

function toPersistedProbeSummary(summary: ProbeSummary): PersistedProbeSummary {
  const { terminalEnvByMethod: _omitted, ...rest } = summary;
  return rest;
}

export function readProbeCache(cachePath: string): Record<string, PersistedProbeSummary> {
  try {
    if (!fs.existsSync(cachePath)) return {};
    const parsed = JSON.parse(fs.readFileSync(cachePath, 'utf8')) as Partial<PersistedProbeCacheFile>;
    if (!parsed || parsed.version !== 1 || !parsed.entries || typeof parsed.entries !== 'object') {
      return {};
    }
    const out: Record<string, PersistedProbeSummary> = {};
    for (const [id, entry] of Object.entries(parsed.entries)) {
      const sanitized = sanitizePersistedEntry(entry);
      if (sanitized) out[id] = sanitized;
    }
    return out;
  } catch {
    return {};
  }
}

function writeProbeCacheAtomically(cachePath: string, entries: Record<string, PersistedProbeSummary>): void {
  try {
    const dir = path.dirname(cachePath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const payload: PersistedProbeCacheFile = { version: 1, entries };
    const tmp = `${cachePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, cachePath);
  } catch (error) {
    log.warn(`写入 ACP 探测缓存失败 (${cachePath}):`, error);
  }
}

/**
 * Probe-cache writes are coalesced (500ms): a running session emits `config_option_update` notifications that each used
 * to rewrite the whole JSON file. Buffered per cache path and merged into the file on flush, so concurrent agents do not
 * clobber each other's keys either.
 */
const PROBE_CACHE_FLUSH_MS = 500;
const pendingProbeWrites = new Map<string, Map<string, PersistedProbeSummary>>();
let probeFlushTimer: ReturnType<typeof setTimeout> | undefined;

function flushProbeCacheWrites(): void {
  probeFlushTimer = undefined;
  const pending = new Map(pendingProbeWrites);
  pendingProbeWrites.clear();
  for (const [cachePath, entries] of pending) {
    try {
      const onDisk = readProbeCache(cachePath);
      for (const [agentId, summary] of entries) onDisk[agentId] = summary;
      writeProbeCacheAtomically(cachePath, onDisk);
    } catch (error) {
      log.warn(`ACP probe cache write failed (${cachePath})`, error);
    }
  }
}

/** Write everything still buffered right now (explicit probes, shutdown, tests). */
export function flushAcpProbeCache(): void {
  if (probeFlushTimer) {
    clearTimeout(probeFlushTimer);
    probeFlushTimer = undefined;
  }
  flushProbeCacheWrites();
}

export function persistProbeSummary(customPath: string | undefined, agentId: string, summary: ProbeSummary): void {
  const cachePath = resolveProbeCachePath(customPath);
  let bucket = pendingProbeWrites.get(cachePath);
  if (!bucket) {
    bucket = new Map<string, PersistedProbeSummary>();
    pendingProbeWrites.set(cachePath, bucket);
  }
  bucket.set(agentId, toPersistedProbeSummary(summary));
  if (!probeFlushTimer) {
    probeFlushTimer = setTimeout(flushProbeCacheWrites, PROBE_CACHE_FLUSH_MS);
    probeFlushTimer.unref?.();
  }
}

export function deletePersistedProbeSummary(customPath: string | undefined, agentId: string): void {
  const cachePath = resolveProbeCachePath(customPath);
  // Drop a buffered summary too, otherwise the pending flush would resurrect the deleted agent.
  pendingProbeWrites.get(cachePath)?.delete(agentId);
  if (!fs.existsSync(cachePath)) return;
  const entries = readProbeCache(cachePath);
  if (!(agentId in entries)) return;
  delete entries[agentId];
  writeProbeCacheAtomically(cachePath, entries);
}

export function buildStatusView(
  id: string,
  config: AcpAgentConfig,
  probe?: ProbeSummary,
): AcpAgentStatus {
  const enabled = config.enabled !== false;
  return {
    id,
    name: config.name?.trim() || id,
    ...(config.description ? { description: config.description } : {}),
    command: config.command,
    args: [...(config.args ?? [])],
    ...(config.cwd ? { cwd: config.cwd } : {}),
    envKeys: Object.keys(config.env ?? {}).sort(),
    ...(config.defaultModel ? { defaultModel: config.defaultModel } : {}),
    ...(probe?.initialModel ? { initialModel: probe.initialModel } : {}),
    ...(config.defaultThinkingLevel ? { defaultThinkingLevel: config.defaultThinkingLevel } : {}),
    permissionMode: config.permissionMode ?? 'follow_policy',
    timeoutSec: config.timeoutSec ?? ACP_DEFAULT_TIMEOUT_SEC,
    enabled,
    connected: enabled && Boolean(probe?.connected),
    authenticated: enabled ? (probe?.authenticated ?? 'unknown') : 'unknown',
    needsAuth: enabled && Boolean(probe?.needsAuth),
    ...(probe?.agentInfo ? { agentInfo: probe.agentInfo } : {}),
    authMethods: probe?.authMethods ?? [],
    supportsLogout: Boolean(probe?.supportsLogout),
    supportsLoadSession: Boolean(probe?.supportsLoadSession),
    ...(probe?.supportsSteering === true ? { supportsSteering: true } : {}),
    supportsUsage: supportsAcpUsageCli(config, probe?.agentInfo) || probe?.supportsQuotaStatus === true,
    models: probe?.models ?? [],
    thinkingLevels: probe?.thinkingLevels ?? [],
    ...(probe?.error ? { error: probe.error } : {}),
    ...(probe?.lastCheckedAt !== undefined ? { lastCheckedAt: probe.lastCheckedAt } : {}),
  };
}

export class AcpStatusCache {
  private readonly cache = new Map<string, ProbeSummary>();

  constructor(private readonly now: () => number) {}

  get(agentId: string): ProbeSummary | undefined {
    return this.cache.get(agentId);
  }

  set(agentId: string, summary: ProbeSummary): void {
    this.cache.set(agentId, summary);
  }

  setAndPersist(agentId: string, summary: ProbeSummary, customPath?: string): void {
    this.cache.set(agentId, summary);
    persistProbeSummary(customPath, agentId, summary);
  }

  deleteAndPurge(agentId: string, customPath?: string): void {
    this.cache.delete(agentId);
    deletePersistedProbeSummary(customPath, agentId);
  }

  clear(): void {
    this.cache.clear();
  }

  getCachedAuthMethods(agentId: string): AcpAuthMethodView[] {
    return this.cache.get(agentId)?.authMethods ?? [];
  }

  getCachedTerminalEnv(agentId: string, methodId: string): Record<string, string> | undefined {
    return this.cache.get(agentId)?.terminalEnvByMethod?.[methodId];
  }

  listStatuses(agents: Record<string, AcpAgentConfig>, customPath?: string): AcpAgentStatus[] {
    const diskEntries = readProbeCache(resolveProbeCachePath(customPath));
    return Object.entries(agents).map(([id, cfg]) => {
      if (!this.cache.has(id) && diskEntries[id]) {
        this.cache.set(id, diskEntries[id]);
      }
      return buildStatusView(id, cfg, this.cache.get(id));
    });
  }

  syncFromSession(
    agentId: string,
    init: InitializeResponse,
    parsed: ParsedConfigChoices,
    supportsLoadSession = Boolean(init.agentCapabilities?.loadSession),
    supportsCloseSession = Boolean(init.agentCapabilities?.sessionCapabilities?.close),
    customPath?: string,
  ): void {
    const prev = this.cache.get(agentId);
    const mapped = mapAuthMethods(init.authMethods);
    const nextSummary: ProbeSummary = {
      connected: true,
      authenticated: true,
      needsAuth: false,
      ...(init.agentInfo
        ? {
            agentInfo: {
              name: init.agentInfo.name,
              ...(init.agentInfo.title ? { title: init.agentInfo.title } : {}),
              version: init.agentInfo.version,
            },
          }
        : prev?.agentInfo
          ? { agentInfo: prev.agentInfo }
          : {}),
      authMethods: mapped.views.length > 0 ? mapped.views : prev?.authMethods ?? [],
      terminalEnvByMethod:
        Object.keys(mapped.terminalEnvByMethod).length > 0
          ? mapped.terminalEnvByMethod
          : prev?.terminalEnvByMethod,
      supportsLogout: Boolean(init.agentCapabilities?.auth?.logout) || Boolean(prev?.supportsLogout),
      supportsLoadSession,
      supportsCloseSession,
      ...(supportsSteering(init) || prev?.supportsSteering === true ? { supportsSteering: true } : {}),
      supportsQuotaStatus: supportsQuotaStatus(init),
      ...(prev?.initialModel ?? parsed.currentModel
        ? { initialModel: prev?.initialModel ?? parsed.currentModel }
        : {}),
      models: mergeSessionModels(prev, parsed),
      thinkingLevels:
        prev?.authenticated === true && prev.thinkingLevels.length > 0
          ? prev.thinkingLevels
          : parsed.thinkingLevels.length > 0
            ? parsed.thinkingLevels
            : prev?.thinkingLevels ?? [],
      lastCheckedAt: this.now(),
    };
    this.cache.set(agentId, nextSummary);
    persistProbeSummary(customPath, agentId, nextSummary);
  }
}
