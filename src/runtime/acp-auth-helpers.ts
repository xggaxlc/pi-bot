import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { AcpAgentStatus, AcpAuthAttemptView } from '../contracts/acp.js';
import { createLogger } from '../log.js';

const log = createLogger('acp-auth');

// Intentionally strip ANSI CSI escape sequences emitted by interactive terminal login CLIs.
// oxlint-disable-next-line eslint/no-control-regex -- intentionally strip ANSI CSI escape sequences
const ANSI_ESCAPE_RE = /\u001b\[[0-9;?]*[a-zA-Z]/g;
const HTTPS_URL_RE = /https:\/\/[^\s"'<>()]+/;

export class AcpAuthHttpError extends Error {
  readonly statusCode: number;

  constructor(statusCode: number, message: string) {
    super(message);
    this.name = 'AcpAuthHttpError';
    this.statusCode = statusCode;
  }
}

export type TerminalChildProcess = ChildProcessByStdio<Writable, Readable, Readable>;

export interface ActiveAuthAttempt {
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

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, '');
}

export function extractHttpsUrl(text: string): string | undefined {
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

export function lastMeaningfulLine(text: string): string {
  const lines = stripAnsi(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('https://'));
  return lines[lines.length - 1] ?? '';
}

export function safeUrlHost(rawUrl: string): string | undefined {
  try {
    return new URL(rawUrl).host || undefined;
  } catch {
    return undefined;
  }
}

export function isProbeReady(status: AcpAgentStatus | undefined): boolean {
  return Boolean(
    status &&
    status.connected &&
    !status.needsAuth &&
    status.authenticated === true,
  );
}

/**
 * 本次授权的起点状态（#817）：`first_login` = 开始时该智能体没有可用登录，探测就绪只能是本次登录造成的，
 * 所以 #816 允许网页登录完成、`authenticate` 不返回时凭探测收口；`reauth` = 开始时已有可用登录（用户在旧账号
 * 上点「重新授权」换号），探测一直是就绪的、不能证明换号完成，只能以 `authenticate` 返回为成功依据。
 * #818 起该状态由 manager 的缓存状态同步判定，不再为判定额外 spawn 探测进程；缓存缺失/不可判定时按首次登录
 * 处理，因为反过来会让首次登录在探测偶发失败时永远收不了口。terminal 类型不走这条路径：它本就以登录进程退出码为准。
 */
export type AcpAuthLoginState = 'first_login' | 'reauth';

export function applyAuthUrlNotification(
  attempt: ActiveAuthAttempt,
  attemptPrefix: string,
  methodId: string,
  params: unknown,
): boolean {
  const rawAuthUrl =
    params && typeof params === 'object' && !Array.isArray(params)
      ? (params as { authUrl?: unknown }).authUrl
      : undefined;
  if (typeof rawAuthUrl !== 'string') return false;
  const safeUrl = extractHttpsUrl(rawAuthUrl);
  if (!safeUrl) return false;
  const isNewUrl = attempt.authorizationUrl !== safeUrl;
  attempt.authorizationUrl = safeUrl;
  attempt.promptMessage =
    '请点击下方按钮在当前浏览器打开官方授权页面完成登录（支持跨设备/手机扫码，无需在部署机操作），完成后此处将自动就绪。';
  if (isNewUrl) {
    const host = safeUrlHost(safeUrl);
    log.info('ACP 授权 authUrl 已捕获', {
      agentId: attempt.agentId,
      attemptId: attemptPrefix,
      methodId,
      ...(host ? { host } : {}),
    });
  }
  return true;
}

/**
 * The terminal login process starts in the agent's configured cwd; a path that no longer exists is an error rather than
 * a silent fall-back to `process.cwd()` (which would run the login CLI inside the server's own checkout).
 */
export function resolveSpawnCwd(preferred?: string): string {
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
