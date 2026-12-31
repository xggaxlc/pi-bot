import fs from 'node:fs';
import path from 'node:path';
import type {
  AcpAgentInput,
  KernelAcpAgentView,
  KernelAcpRunAgentCommandInput,
  KernelAcpRunAgentCommandResult,
} from 'pi-bot/kernel';
import {
  CC_REMOTE_AGENT_ID,
  CC_REMOTE_AUTH_STATUS_TIMEOUT_MS,
  CC_REMOTE_DOCTOR_TIMEOUT_MS,
  CC_REMOTE_PLUGIN_ID,
  CC_REMOTE_RELEASE_BASE_URL,
  CC_REMOTE_VERSION,
  type CcRemoteAssetSpec,
} from '../shared/constants.js';
import type {
  CcRemoteAgentView,
  CcRemoteStatusResponse,
  DoctorResult,
  InstalledBinaryView,
  PlatformInfo,
  ProgramSource,
} from '../shared/types.js';
import { runCcRemoteDoctor } from './doctor.js';
import { evaluateHealthWarnings } from './health.js';
import {
  CcRemoteInstaller,
  type FetchLike,
  type RemoveBinaryResult,
  type StartInstallResult,
} from './installer.js';
import { detectHostPlatform } from './platform.js';
import {
  buildCcRemoteArgs,
  normalizeConfigRequest,
  parseCcRemoteArgs,
  type NormalizedConfigRequest,
} from './validation.js';

export interface CcRemoteAcpFacade {
  getAgent(id: string): KernelAcpAgentView | undefined;
  getAgentRevision(id: string): string | undefined;
  runAgentCommand(input: KernelAcpRunAgentCommandInput): Promise<KernelAcpRunAgentCommandResult>;
  upsertAgent(params: { pluginId: string; id: string; input: AcpAgentInput }): KernelAcpAgentView;
  removeAgent(params: {
    pluginId: string;
    id: string;
  }): Promise<
    | { ok: true; deleted: boolean }
    | { ok: false; code: 'bound_by_bots'; error: string; bots: Array<{ id: string; name: string }> }
  >;
}

export interface CcRemoteServiceOptions {
  dataDir: string;
  pluginVersion: string;
  acp: CcRemoteAcpFacade;
  platform?: PlatformInfo;
  version?: string;
  baseUrl?: string;
  assets?: Readonly<Record<string, CcRemoteAssetSpec>>;
  fetchFn?: FetchLike;
  doctorTimeoutMs?: number;
  authStatusTimeoutMs?: number;
  downloadTimeoutMs?: number;
  maxDownloadBytes?: number;
  now?: () => number;
  onLog?: (level: 'info' | 'warn' | 'error', msg: string) => void;
}

export type ServiceError = {
  ok: false;
  status: number;
  code: string;
  error: string;
  doctor?: DoctorResult;
  bots?: Array<{ id: string; name: string }>;
};

const VERSION_SEGMENT_RE = /^v?[0-9A-Za-z][0-9A-Za-z._-]{0,63}$/;

function resolveActiveManagedVersion(
  binRoot: string,
  command: string,
  installedVersions: readonly InstalledBinaryView[],
): string | undefined {
  const matched = installedVersions.find((item) => item.inUseByAgent)?.version;
  if (matched) return matched;
  if (!path.isAbsolute(command)) return undefined;
  const rootCandidates = [path.resolve(binRoot)];
  try {
    const realRoot = fs.realpathSync(binRoot);
    if (realRoot !== rootCandidates[0]) rootCandidates.push(realRoot);
  } catch {
    // binRoot may not exist yet
  }
  const cmdCandidates = [path.resolve(command)];
  try {
    const realCmd = fs.realpathSync(command);
    if (realCmd !== cmdCandidates[0]) cmdCandidates.push(realCmd);
  } catch {
    // old binary file may have been removed from disk
  }
  for (const root of rootCandidates) {
    for (const cmd of cmdCandidates) {
      const rel = path.relative(root, cmd);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      const firstSeg = rel.split(path.sep)[0];
      if (firstSeg && !firstSeg.includes('..') && VERSION_SEGMENT_RE.test(firstSeg)) {
        return firstSeg;
      }
    }
  }
  return undefined;
}

export class CcRemoteService {
  readonly installer: CcRemoteInstaller;
  readonly pluginVersion: string;
  readonly pinnedVersion: string;
  readonly releaseUrl: string;
  readonly platform: PlatformInfo;
  private readonly acp: CcRemoteAcpFacade;
  private saveInFlight = false;
  private readonly doctorTimeoutMs: number;
  private readonly authStatusTimeoutMs: number;
  private readonly now?: () => number;
  private readonly onLog: (level: 'info' | 'warn' | 'error', msg: string) => void;

  constructor(opts: CcRemoteServiceOptions) {
    this.pluginVersion = opts.pluginVersion;
    this.pinnedVersion = opts.version ?? CC_REMOTE_VERSION;
    this.releaseUrl = `https://github.com/beansmile/cc-remote/releases/tag/${this.pinnedVersion}`;
    this.platform = opts.platform ?? detectHostPlatform({ assets: opts.assets });
    this.acp = opts.acp;
    this.doctorTimeoutMs = opts.doctorTimeoutMs ?? CC_REMOTE_DOCTOR_TIMEOUT_MS;
    this.authStatusTimeoutMs = opts.authStatusTimeoutMs ?? CC_REMOTE_AUTH_STATUS_TIMEOUT_MS;
    this.now = opts.now;
    this.onLog = opts.onLog ?? (() => {});
    this.installer = new CcRemoteInstaller({
      dataDir: opts.dataDir,
      platform: this.platform,
      version: this.pinnedVersion,
      baseUrl: opts.baseUrl ?? CC_REMOTE_RELEASE_BASE_URL,
      assets: opts.assets,
      fetchFn: opts.fetchFn,
      downloadTimeoutMs: opts.downloadTimeoutMs,
      maxBytes: opts.maxDownloadBytes,
      now: opts.now,
      onLog: opts.onLog,
    });
  }

  private toAgentView(raw: KernelAcpAgentView | undefined): CcRemoteAgentView | null {
    if (!raw) return null;
    const { host, otherArgs } = parseCcRemoteArgs(raw.args ?? []);
    const source: ProgramSource = this.installer.isManagedCommand(raw.command) ? 'managed' : 'custom';
    return {
      id: raw.id,
      name: raw.name,
      ...(raw.description ? { description: raw.description } : {}),
      command: raw.command,
      args: [...(raw.args ?? [])],
      ...(raw.cwd ? { cwd: raw.cwd } : {}),
      envKeys: [...(raw.envKeys ?? [])],
      ...(raw.defaultModel ? { defaultModel: raw.defaultModel } : {}),
      ...(raw.defaultThinkingLevel ? { defaultThinkingLevel: raw.defaultThinkingLevel } : {}),
      permissionMode: raw.permissionMode,
      timeoutSec: raw.timeoutSec,
      enabled: raw.enabled,
      connected: raw.connected,
      authenticated: raw.authenticated,
      needsAuth: raw.needsAuth,
      ...(raw.agentInfo ? { agentInfo: raw.agentInfo } : {}),
      ...(raw.error ? { error: raw.error } : {}),
      ...(raw.lastCheckedAt !== undefined ? { lastCheckedAt: raw.lastCheckedAt } : {}),
      parsedHost: host,
      otherArgs,
      hasSshCommand: (raw.envKeys ?? []).includes('CC_REMOTE_SSH'),
      source,
    };
  }

  getStatus(): CcRemoteStatusResponse {
    const rawAgent = this.acp.getAgent(CC_REMOTE_AGENT_ID);
    const baseAgent = this.toAgentView(rawAgent);
    const installed = this.installer.getPinnedInstalled(baseAgent?.command);
    const installedVersions = this.installer.listInstalledVersions(baseAgent?.command);
    const activeVersion =
      baseAgent?.source === 'managed'
        ? resolveActiveManagedVersion(this.installer.binRoot, baseAgent.command, installedVersions)
        : undefined;
    const agent = baseAgent && activeVersion ? { ...baseAgent, activeVersion } : baseAgent;
    const warnings = evaluateHealthWarnings({
      platform: this.platform,
      installed,
      installedVersions,
      agent,
    });
    const displayCmd = agent?.command ?? installed?.binaryPath ?? 'cc-remote';
    const displayHost = agent?.parsedHost || '<host>';
    const quotedCmd = /\s/.test(displayCmd) ? JSON.stringify(displayCmd) : displayCmd;

    return {
      pluginVersion: this.pluginVersion,
      pinnedVersion: this.pinnedVersion,
      releaseUrl: this.releaseUrl,
      platform: this.platform,
      installed,
      installedVersions,
      installJob: this.installer.getJobState(),
      agent,
      warnings,
      authLoginCmdHint: `${quotedCmd} --host ${displayHost} --cli auth login`,
    };
  }

  logStartupHealth(): void {
    try {
      const status = this.getStatus();
      for (const w of status.warnings) {
        this.onLog(w.severity === 'error' ? 'warn' : 'info', w.messageZh);
      }
    } catch (err) {
      this.onLog('warn', `startup health check skipped: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  startInstall(): StartInstallResult {
    if (this.saveInFlight) {
      return {
        ok: false,
        code: 'save_in_progress',
        error: '正在保存配置并自检，暂时不能安装或重装程序。',
        job: this.installer.getJobState(),
      };
    }
    return this.installer.startInstall();
  }

  cancelInstall() {
    return this.installer.cancelInstall();
  }

  private resolveCommandForConfig(
    req: NormalizedConfigRequest,
  ): { ok: true; command: string } | ServiceError {
    if (req.source === 'custom') {
      return { ok: true, command: req.customCommand! };
    }
    const installed = this.installer.getPinnedInstalled();
    if (!installed || !installed.exists) {
      return {
        ok: false,
        status: 400,
        code: 'binary_missing',
        error: `托管版 cc-remote (${this.pinnedVersion}) 尚未安装，请先点击安装。`,
      };
    }
    if (!installed.executable) {
      return {
        ok: false,
        status: 400,
        code: 'binary_not_executable',
        error: `已安装的托管程序不可执行（${installed.binaryPath}），请重新安装。`,
      };
    }
    if (installed.platformMismatch) {
      return {
        ok: false,
        status: 400,
        code: 'platform_mismatch',
        error: `已安装程序适用于 ${installed.os}-${installed.arch}，与当前环境 ${this.platform.os}-${this.platform.arch} 不符，请重新安装。`,
      };
    }
    return { ok: true, command: installed.binaryPath };
  }

  private runPreflightDoctor(req: NormalizedConfigRequest, command: string): Promise<DoctorResult> {
    // Single doctor path shared by standalone "run doctor" and pre-save preflight.
    return runCcRemoteDoctor({
      command,
      host: req.host,
      sshCommandAction: req.sshCommandAction,
      sshCommand: req.sshCommand,
      timeoutMs: this.doctorTimeoutMs,
      authStatusTimeoutMs: this.authStatusTimeoutMs,
      runCommand: (input) => this.acp.runAgentCommand(input),
      ...(this.now ? { now: this.now } : {}),
    });
  }

  async runDoctor(rawBody: unknown): Promise<{ ok: true; doctor: DoctorResult } | ServiceError> {
    const parsed = normalizeConfigRequest(rawBody);
    if (!parsed.ok) {
      return { ok: false, status: 400, code: 'invalid_input', error: parsed.error };
    }
    const cmdRes = this.resolveCommandForConfig(parsed.value);
    if (!cmdRes.ok) return cmdRes;

    const doctor = await this.runPreflightDoctor(parsed.value, cmdRes.command);
    return { ok: true, doctor };
  }

  async saveConfig(
    rawBody: unknown,
  ): Promise<{ ok: true; agent: CcRemoteAgentView; doctor: DoctorResult; status: CcRemoteStatusResponse } | ServiceError> {
    if (this.saveInFlight) {
      return {
        ok: false,
        status: 409,
        code: 'save_in_progress',
        error: '已有配置保存正在进行中，请等待完成后再试。',
      };
    }
    const parsed = normalizeConfigRequest(rawBody);
    if (!parsed.ok) {
      return { ok: false, status: 400, code: 'invalid_input', error: parsed.error };
    }
    if (this.installer.isInstalling()) {
      return {
        ok: false,
        status: 409,
        code: 'install_in_progress',
        error: '程序正在安装或重装，请等待安装完成后再保存配置。',
      };
    }

    this.saveInFlight = true;
    try {
      const req = parsed.value;
      const cmdRes = this.resolveCommandForConfig(req);
      if (!cmdRes.ok) return cmdRes;

      const revisionBefore = this.acp.getAgentRevision(CC_REMOTE_AGENT_ID);
      // Server-side preflight gate: runs doctor (and read-only auth status if doctor passes).
      // Never touch acp.json if doctor fails.
      const doctor = await this.runPreflightDoctor(req, cmdRes.command);
      if (!doctor.ok) {
        return {
          ok: false,
          status: 422,
          code: `doctor_${doctor.category}`,
          error: '自检未通过，未修改现有引擎配置。',
          doctor,
        };
      }

      // Optimistic concurrency: reject if the target engine changed during doctor or auth status (including
      // create/delete or env value changes). Keep everything from revision check through
      // upsertAgent strictly synchronous (no await) so nothing can interleave before the write.
      if (this.acp.getAgentRevision(CC_REMOTE_AGENT_ID) !== revisionBefore) {
        return {
          ok: false,
          status: 409,
          code: 'config_changed',
          error: '自检期间 cc-remote 引擎配置已被修改，本次未写入。请刷新页面确认最新配置后重试。',
        };
      }

      const existing = this.acp.getAgent(CC_REMOTE_AGENT_ID);
      const args = buildCcRemoteArgs(existing?.args ?? [], req.host);
      const input: AcpAgentInput = {
        command: cmdRes.command,
        args,
        ...(req.sshCommandAction === 'set' ? { env: { CC_REMOTE_SSH: req.sshCommand! } } : {}),
        ...(req.sshCommandAction === 'clear' ? { unsetEnvKeys: ['CC_REMOTE_SSH'] } : {}),
        // Create defaults only; existing entries keep name, description, permissionMode,
        // timeoutSec, enabled, cwd, defaultModel, defaultThinkingLevel, other args, and other env.
        ...(!existing
          ? {
              name: 'cc-remote',
              permissionMode: 'follow_policy' as const,
              enabled: true,
            }
          : {}),
      };

      const saved = this.acp.upsertAgent({
        pluginId: CC_REMOTE_PLUGIN_ID,
        id: CC_REMOTE_AGENT_ID,
        input,
      });
      const status = this.getStatus();
      return { ok: true, agent: this.toAgentView(saved)!, doctor, status };
    } finally {
      this.saveInFlight = false;
    }
  }

  removeBinary(version?: string): RemoveBinaryResult {
    if (this.saveInFlight) {
      return {
        ok: false,
        code: 'save_in_progress',
        error: '正在保存配置并自检，暂时不能删除程序文件。',
      };
    }
    const targetVersion = version?.trim() || this.pinnedVersion;
    const rawAgent = this.acp.getAgent(CC_REMOTE_AGENT_ID);
    return this.installer.removeInstalledVersion(targetVersion, rawAgent?.command);
  }

  async removeAgent(): Promise<{ ok: true; deleted: boolean; status: CcRemoteStatusResponse } | ServiceError> {
    if (this.saveInFlight) {
      return {
        ok: false,
        status: 409,
        code: 'save_in_progress',
        error: '正在保存配置并自检，暂时不能移除引擎。',
      };
    }
    const res = await this.acp.removeAgent({
      pluginId: CC_REMOTE_PLUGIN_ID,
      id: CC_REMOTE_AGENT_ID,
    });
    if (!res.ok) {
      return {
        ok: false,
        status: 409,
        code: res.code,
        error: res.error,
        bots: res.bots,
      };
    }
    return { ok: true, deleted: res.deleted, status: this.getStatus() };
  }

  dispose(): void {
    this.installer.cancelInstall();
  }
}
