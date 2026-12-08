import { spawn, type ChildProcessByStdio } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { AGENT_METHODS } from '@agentclientprotocol/sdk/unstable';
import type { AcpAgentConfig, AcpAuthAttemptView, AcpAuthMethodView } from '../contracts/acp.js';
import { filterSafeTerminalAuthEnv, loadAcpConfig } from '../domain/acp-config.js';
import { resolveAcpSpawnSpec } from './acp/bundled-command.js';
import {
  AcpClientError,
  AcpClientManager,
  buildAcpChildEnv,
  globalAcpManager,
  killAcpProcessGroup,
  registerAcpAuthCleanupHooks,
} from './acp-manager.js';

const ATTEMPT_TTL_MS = 10 * 60_000;
const INITIAL_URL_WAIT_MS = 4_000;
const MAX_CODE_BYTES = 4096;
// Intentionally strip ANSI CSI escape sequences emitted by interactive terminal login CLIs.
// oxlint-disable-next-line eslint/no-control-regex -- intentionally strip ANSI CSI escape sequences
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[a-zA-Z]/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>()]+/;

type TerminalChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export class AcpAuthHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AcpAuthHttpError';
    this.statusCode = statusCode;
  }
}

export interface AcpAuthFlowDeps {
  manager?: AcpClientManager;
  now?: () => number;
  setTimer?: typeof setTimeout;
  clearTimer?: typeof clearTimeout;
  attemptTtlMs?: number;
  initialUrlWaitMs?: number;
}

interface ActiveAuthAttempt {
  attemptId: string;
  agentId: string;
  methodId: string;
  methodType: 'agent' | 'terminal';
  status: AcpAuthAttemptView['status'];
  authorizationUrl?: string;
  promptMessage?: string;
  error?: string;
  agentStatus?: AcpAuthAttemptView['agentStatus'];
  customPath?: string;
  expiresAt: number;
  timer: ReturnType<typeof setTimeout>;
  cancelRuntime: () => void;
  terminalChild?: TerminalChildProcess;
  terminalOutputTail?: string;
  submittedCode?: boolean;
}

function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

function extractHttpsUrl(text: string): string | undefined {
  const clean = stripAnsi(text);
  const match = HTTPS_URL_RE.exec(clean);
  if (!match) return undefined;
  try {
    const url = new URL(match[0]);
    if (url.protocol === 'https:') return url.toString();
  } catch {
    return undefined;
  }
  return undefined;
}

function lastMeaningfulLine(text: string): string {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('https://'));
  return lines[lines.length - 1] ?? '';
}

/**
 * The terminal login process starts in the agent's configured cwd; a path that no longer exists is an error rather than
 * a silent fall-back to `process.cwd()` (which would run the login CLI inside the server's own checkout).
 */
function resolveSpawnCwd(preferred?: string): string {
  const wanted = preferred?.trim();
  if (!wanted) return os.tmpdir();
  if (!path.isAbsolute(wanted)) {
    throw new AcpAuthHttpError(400, `ACP 工作目录必须是绝对路径：${wanted}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(wanted);
  } catch {
    throw new AcpAuthHttpError(400, `ACP 工作目录不存在：${wanted}`);
  }
  if (!stat.isDirectory()) {
    throw new AcpAuthHttpError(400, `ACP 工作目录不是目录：${wanted}`);
  }
  return wanted;
}

export class AcpAuthFlow {
  private readonly manager: AcpClientManager;
  private readonly now: () => number;
  private readonly setTimer: typeof setTimeout;
  private readonly clearTimer: typeof clearTimeout;
  private readonly attemptTtlMs: number;
  private readonly initialUrlWaitMs: number;
  private readonly attempts = new Map<string, ActiveAuthAttempt>();

  constructor(deps: AcpAuthFlowDeps = {}) {
    this.manager = deps.manager ?? globalAcpManager;
    this.now = deps.now ?? Date.now;
    this.setTimer = deps.setTimer ?? setTimeout;
    this.clearTimer = deps.clearTimer ?? clearTimeout;
    this.attemptTtlMs = deps.attemptTtlMs ?? ATTEMPT_TTL_MS;
    this.initialUrlWaitMs = deps.initialUrlWaitMs ?? INITIAL_URL_WAIT_MS;
  }

  private toView(attempt: ActiveAuthAttempt): AcpAuthAttemptView {
    return {
      attemptId: attempt.attemptId,
      agentId: attempt.agentId,
      methodId: attempt.methodId,
      methodType: attempt.methodType,
      status: attempt.status,
      ...(attempt.authorizationUrl ? { authorizationUrl: attempt.authorizationUrl } : {}),
      ...(attempt.promptMessage ? { promptMessage: attempt.promptMessage } : {}),
      ...(attempt.error ? { error: attempt.error } : {}),
      ...(attempt.agentStatus ? { agentStatus: attempt.agentStatus } : {}),
    };
  }

  private pruneExpired(): void {
    const ts = this.now();
    for (const [id, attempt] of this.attempts.entries()) {
      if (attempt.expiresAt <= ts) {
        if (attempt.status === 'pending' || attempt.status === 'waiting_code') {
          attempt.status = 'cancelled';
          attempt.error = '授权超时已取消';
          attempt.cancelRuntime();
        }
        this.clearTimer(attempt.timer);
        this.attempts.delete(id);
      }
    }
  }

  private isCancelled(attempt: ActiveAuthAttempt): boolean {
    return attempt.status === 'cancelled';
  }

  private isSettled(attempt: ActiveAuthAttempt): boolean {
    return (
      attempt.status === 'authorized' ||
      attempt.status === 'error' ||
      attempt.status === 'cancelled'
    );
  }

  private cancelExistingForAgent(agentId: string): void {
    for (const attempt of this.attempts.values()) {
      if (attempt.agentId === agentId && !this.isSettled(attempt)) {
        attempt.status = 'cancelled';
        attempt.error = '已被新的授权尝试替代';
        attempt.cancelRuntime();
        this.clearTimer(attempt.timer);
      }
    }
  }

  async startAuth(
    agentId: string,
    requestedMethodId?: string,
    customPath?: string,
  ): Promise<AcpAuthAttemptView> {
    this.pruneExpired();

    const file = loadAcpConfig(customPath);
    const config = file.acpAgents?.[agentId];
    if (!config) {
      throw new AcpAuthHttpError(404, `ACP 智能体 "${agentId}" 不存在`);
    }
    if (config.enabled === false) {
      throw new AcpAuthHttpError(409, `ACP 智能体 "${agentId}" 已停用，请先启用`);
    }

    let authMethods = this.manager.getCachedAuthMethods(agentId);
    if (authMethods.length === 0) {
      try {
        const discovered = await this.manager.discoverAuthMethods(agentId, customPath);
        authMethods = discovered.authMethods;
      } catch (error) {
        throw new AcpAuthHttpError(
          502,
          error instanceof Error ? error.message : '连接 ACP 智能体获取授权方式失败',
        );
      }
    }

    if (authMethods.length === 0) {
      throw new AcpAuthHttpError(400, '该 ACP 智能体未提供可用的认证方式');
    }

    let method: AcpAuthMethodView | undefined;
    if (requestedMethodId?.trim()) {
      method = authMethods.find((m) => m.id === requestedMethodId.trim());
      if (!method) {
        throw new AcpAuthHttpError(400, `不支持的授权方式: ${requestedMethodId}`);
      }
    } else {
      method = authMethods[0];
    }

    this.cancelExistingForAgent(agentId);

    const attemptId = crypto.randomUUID();
    const timer = this.setTimer(() => {
      const current = this.attempts.get(attemptId);
      if (!current) return;
      if (!this.isSettled(current)) {
        current.status = 'cancelled';
        current.error = '授权会话已超时';
        current.cancelRuntime();
      }
      this.attempts.delete(attemptId);
    }, this.attemptTtlMs);
    timer.unref?.();

    const attempt: ActiveAuthAttempt = {
      attemptId,
      agentId,
      methodId: method.id,
      methodType: method.type,
      status: 'pending',
      promptMessage:
        method.type === 'terminal'
          ? '正在启动终端登录并获取授权链接…'
          : '正在拉起官方登录流程，请在新窗口中完成授权…',
      customPath,
      expiresAt: this.now() + this.attemptTtlMs,
      timer,
      cancelRuntime: () => {},
    };
    this.attempts.set(attemptId, attempt);

    if (method.type === 'terminal') {
      await this.launchTerminalAuth(attempt, config, method);
    } else {
      this.launchAgentAuth(attempt, config, method);
    }

    return this.toView(attempt);
  }

  private launchAgentAuth(
    attempt: ActiveAuthAttempt,
    config: AcpAgentConfig,
    method: AcpAuthMethodView,
  ): void {
    const abortController = new AbortController();
    let closeSpawned: (() => Promise<void>) | undefined;
    attempt.cancelRuntime = () => {
      abortController.abort();
      void closeSpawned?.();
    };

    void (async () => {
      try {
        const spawned = await this.manager.spawnAndInitialize(config, {
          signal: abortController.signal,
          onCustomNotification: (methodName, params) => {
            if (this.isCancelled(attempt) || attempt.status !== 'pending') return;
            if (methodName !== '_codebuddy.ai/authUrl') return;
            const rawAuthUrl =
              params && typeof params === 'object' && !Array.isArray(params)
                ? (params as { authUrl?: unknown }).authUrl
                : undefined;
            if (typeof rawAuthUrl !== 'string') return;
            const safeUrl = extractHttpsUrl(rawAuthUrl);
            if (!safeUrl) return;
            attempt.authorizationUrl = safeUrl;
            attempt.promptMessage =
              '请点击下方按钮在当前浏览器打开官方授权页面完成登录（支持跨设备/手机扫码，无需在部署机操作），完成后此处将自动就绪。';
          },
        });
        closeSpawned = spawned.close;
        if (this.isCancelled(attempt)) {
          await spawned.close();
          return;
        }
        await spawned.connection.agent.request(
          AGENT_METHODS.authenticate,
          { methodId: method.id },
          { cancellationSignal: abortController.signal, stopWaitingOnCancel: true },
        );
        await spawned.close();
        if (this.isCancelled(attempt)) return;

        await this.finalizeSuccessfulAuth(attempt, '授权流程已结束，但校验登录状态仍未通过');
      } catch (error) {
        if (this.isCancelled(attempt)) return;
        attempt.status = 'error';
        attempt.error = error instanceof Error ? error.message : String(error);
      } finally {
        await closeSpawned?.();
      }
    })();
  }

  /**
   * 授权步骤完成后立即清理该智能体的旧热会话进程，再通过全新探测确认已就绪。
   * 外部 CLI（如 `agy acp`）只在进程启动时加载凭据到内存；若保留旧热会话，已有对话在切换账号后仍会继续命中旧账号。
   */
  private async finalizeSuccessfulAuth(
    attempt: ActiveAuthAttempt,
    unauthFallbackMessage: string,
  ): Promise<void> {
    await this.manager.closeSessionsForAgent(attempt.agentId);
    if (this.isCancelled(attempt)) return;

    const status = await this.manager.probeAgent(attempt.agentId, attempt.customPath);
    if (this.isCancelled(attempt)) return;
    if (status.needsAuth) {
      attempt.status = 'error';
      attempt.error = status.error || unauthFallbackMessage;
      return;
    }
    attempt.agentStatus = status;
    attempt.status = 'authorized';
    attempt.promptMessage = '授权成功，ACP 智能体已就绪。';
  }

  private async launchTerminalAuth(
    attempt: ActiveAuthAttempt,
    config: AcpAgentConfig,
    method: AcpAuthMethodView,
  ): Promise<void> {
    const cwd = resolveSpawnCwd(config.cwd);
    const safeExtraEnv = filterSafeTerminalAuthEnv(
      this.manager.getCachedTerminalEnv(attempt.agentId, method.id),
    );
    const env: NodeJS.ProcessEnv = {
      ...buildAcpChildEnv(config.env),
      ACP_INTERACTIVE_LOGIN: '1',
      ...safeExtraEnv,
    };
    const rawArgs = [...(config.args ?? []), ...(method.args ?? [])];
    const spec = resolveAcpSpawnSpec(config.command, rawArgs);
    const child = spawn(spec.command, spec.args, {
      cwd,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      // Windows 上不加这个，每启动一次 ACP 登录命令就弹一个控制台窗口。
      windowsHide: true,
      // Own process group: `cancel` must take down the wrapper *and* the browser/CLI process it spawned.
      detached: process.platform !== 'win32',
    }) as TerminalChildProcess;

    attempt.terminalChild = child;
    attempt.terminalOutputTail = '';
    child.stdin.on('error', () => {
      // ignore EPIPE
    });

    attempt.cancelRuntime = () => {
      if (child.exitCode === null && child.signalCode === null) {
        killAcpProcessGroup(child, 'SIGTERM');
      }
    };

    let urlReadyResolve: (() => void) | undefined;
    const urlReadyPromise = new Promise<void>((resolve) => {
      urlReadyResolve = resolve;
    });

    const handleChunk = (chunk: Buffer | string) => {
      const text = chunk.toString();
      const combined = `${attempt.terminalOutputTail ?? ''}${text}`;
      attempt.terminalOutputTail = combined.length > 8192 ? combined.slice(-8192) : combined;
      if (!attempt.authorizationUrl && !this.isSettled(attempt)) {
        const url = extractHttpsUrl(attempt.terminalOutputTail);
        if (url) {
          attempt.authorizationUrl = url;
          attempt.status = 'waiting_code';
          attempt.promptMessage =
            '请在浏览器打开上方官方授权链接并完成登录，然后将页面给出的授权码粘贴到下方提交。';
          urlReadyResolve?.();
        }
      }
    };

    child.stdout.on('data', handleChunk);
    child.stderr.on('data', handleChunk);

    child.once('error', (err) => {
      if (this.isSettled(attempt)) return;
      attempt.status = 'error';
      attempt.error =
        (err as { code?: string }).code === 'ENOENT'
          ? `找不到命令 "${config.command}"`
          : err.message;
      urlReadyResolve?.();
    });

    child.once('exit', (code) => {
      void (async () => {
        if (attempt.status === 'cancelled' || attempt.status === 'error') {
          urlReadyResolve?.();
          return;
        }
        if (code === 0) {
          try {
            await this.finalizeSuccessfulAuth(attempt, '登录进程退出成功，但重新检测仍提示未授权');
          } catch (probeErr) {
            if (!this.isCancelled(attempt)) {
              attempt.status = 'error';
              attempt.error =
                probeErr instanceof AcpClientError ? probeErr.message : String(probeErr);
            }
          }
        } else {
          const hint = lastMeaningfulLine(attempt.terminalOutputTail ?? '');
          attempt.status = 'error';
          attempt.error = hint ? `登录失败（退出码 ${code ?? 'unknown'}）：${hint}` : `登录进程退出（code=${code ?? 'unknown'}）`;
        }
        urlReadyResolve?.();
      })();
    });

    const waitTimer = this.setTimer(() => {
      urlReadyResolve?.();
    }, this.initialUrlWaitMs);
    waitTimer.unref?.();
    await urlReadyPromise;
    this.clearTimer(waitTimer);
  }

  submitCode(agentId: string, attemptId: string, rawCode: string): AcpAuthAttemptView {
    this.pruneExpired();
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.agentId !== agentId) {
      throw new AcpAuthHttpError(404, 'ACP 授权会话不存在或已过期');
    }
    if (attempt.methodType !== 'terminal' || !attempt.terminalChild) {
      throw new AcpAuthHttpError(400, '当前授权方式不支持提交授权码');
    }
    if (this.isSettled(attempt)) {
      throw new AcpAuthHttpError(409, '该授权会话已结束');
    }
    const code = typeof rawCode === 'string' ? rawCode.trim() : '';
    if (!code || code.length > MAX_CODE_BYTES || /[\0\r\n]/.test(code)) {
      throw new AcpAuthHttpError(400, '请输入合法的授权码（单行且非空）');
    }
    if (attempt.submittedCode) {
      throw new AcpAuthHttpError(409, '授权码已提交，正在校验中');
    }
    if (attempt.terminalChild.exitCode !== null || attempt.terminalChild.signalCode !== null) {
      throw new AcpAuthHttpError(409, '登录进程已退出，请重新发起授权');
    }

    attempt.submittedCode = true;
    attempt.status = 'pending';
    attempt.promptMessage = '正在提交授权码并验证登录状态…';
    // Never store or log `code`; write once directly to stdin.
    attempt.terminalChild.stdin.write(`${code}\n`);
    return this.toView(attempt);
  }

  getAttempt(agentId: string, attemptId: string): AcpAuthAttemptView | undefined {
    this.pruneExpired();
    const attempt = this.attempts.get(attemptId);
    if (!attempt || attempt.agentId !== agentId) return undefined;
    return this.toView(attempt);
  }

  cancelAttempt(agentId: string, attemptId?: string): boolean {
    let cancelled = false;
    for (const [id, attempt] of this.attempts.entries()) {
      if (attempt.agentId !== agentId) continue;
      if (attemptId && id !== attemptId) continue;
      if (!this.isSettled(attempt)) {
        attempt.status = 'cancelled';
        attempt.error = '已取消授权';
        attempt.cancelRuntime();
        this.clearTimer(attempt.timer);
        cancelled = true;
      }
      if (attemptId) {
        this.attempts.delete(id);
      }
    }
    return cancelled;
  }

  cancelAllAttempts(): void {
    for (const [id, attempt] of this.attempts.entries()) {
      if (!this.isSettled(attempt)) {
        attempt.status = 'cancelled';
        attempt.cancelRuntime();
      }
      this.clearTimer(attempt.timer);
      this.attempts.delete(id);
    }
  }
}

export const globalAcpAuthFlow = new AcpAuthFlow();

registerAcpAuthCleanupHooks({
  onRemoveAgent: (agentId) => {
    globalAcpAuthFlow.cancelAttempt(agentId);
  },
  onDisableAgent: (agentId) => {
    globalAcpAuthFlow.cancelAttempt(agentId);
  },
  onCloseAll: () => {
    globalAcpAuthFlow.cancelAllAttempts();
  },
});
