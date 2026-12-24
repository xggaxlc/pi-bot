import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AcpAgentConfig, AcpUsageView } from '../../contracts/acp.js';
import { ACP_AUTH_REQUIRED_MESSAGE } from '../../domain/acp-config.js';
import {
  AcpClientError,
  buildUsageCommandArgs,
  errorMessageOf,
  isAuthLikeText,
  parseAcpUsageJson,
  tryParseUsageObject,
} from './protocol-options.js';
import { sanitizeStderrTail } from './output-sanitize.js';

const MAX_STDERR_BYTES = 4096;
const MAX_USAGE_STDOUT_BYTES = 256 * 1024;

/**
 * Kill the entire POSIX process group (child spawned with `detached: true`) so wrapper
 * subprocesses (`agy`/`npx`, etc.) do not linger after quota command timeout.
 * Falls back to direct `child.kill` on win32 or if the group already exited.
 */
function killUsageChildGroup(
  child: { pid?: number; kill(signal?: NodeJS.Signals | number): boolean },
  signal: NodeJS.Signals,
): void {
  const pid = child.pid;
  if (pid && process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // Group already gone or child is not a process group leader; fall back below.
    }
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

/**
 * ACP 子进程的工作目录：配了就必须存在且是目录，绝不静默回落 `process.cwd()`（那会把服务自己的仓库交给外部 CLI）；
 * 完全没配才用中立 scratch 目录（`session/new` 要一个，探测 agent 也不能没目录）。
 */
export function resolveWorkingDir(preferred?: string): string {
  const wanted = preferred?.trim();
  if (!wanted) {
    const fallback = path.join(os.tmpdir(), 'pi-bot-acp');
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch {
      return os.tmpdir();
    }
    return fallback;
  }
  if (!path.isAbsolute(wanted)) {
    throw new AcpClientError('runtime', `ACP 工作目录必须是绝对路径：${wanted}`);
  }
  let stat: fs.Stats;
  try {
    stat = fs.statSync(wanted);
  } catch {
    throw new AcpClientError('runtime', `ACP 工作目录不存在：${wanted}`);
  }
  if (!stat.isDirectory()) {
    throw new AcpClientError('runtime', `ACP 工作目录不是目录：${wanted}`);
  }
  return wanted;
}

export async function runUsageCliCommand(
  id: string,
  config: AcpAgentConfig,
  probeTimeoutMs: number,
  now: () => number,
): Promise<AcpUsageView> {
  const cwd = resolveWorkingDir(config.cwd);
  const usageArgs = buildUsageCommandArgs(config.args ?? []);
  const env = { ...process.env, ...config.env };

  return await new Promise<AcpUsageView>((resolve, reject) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(config.command, usageArgs, {
        cwd,
        env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        detached: process.platform !== 'win32',
      });
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') {
        reject(new AcpClientError('runtime', `找不到命令 "${config.command}"，请确认已安装并在 PATH 中`, { cause: err }));
      } else {
        reject(new AcpClientError('runtime', errorMessageOf(err), { cause: err }));
      }
      return;
    }

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;

    const killChild = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killUsageChildGroup(child, 'SIGTERM');
      const forceTimer = setTimeout(() => {
        if (child.exitCode === null && child.signalCode === null) {
          killUsageChildGroup(child, 'SIGKILL');
        }
      }, 800);
      forceTimer.unref?.();
    };

    const timeoutTimer = setTimeout(() => {
      if (settled) return;
      timedOut = true;
      killChild();
      settled = true;
      reject(new AcpClientError('timeout', `查询 ACP 订阅额度超时 (${Math.round(probeTimeoutMs / 1000)}s)`));
    }, probeTimeoutMs);
    timeoutTimer.unref?.();

    child.stdout?.on('data', (chunk: Buffer | string) => {
      if (stdout.length < MAX_USAGE_STDOUT_BYTES) stdout = (stdout + String(chunk)).slice(0, MAX_USAGE_STDOUT_BYTES);
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      if (stderr.length < MAX_STDERR_BYTES) stderr = (stderr + String(chunk)).slice(-MAX_STDERR_BYTES);
    });

    child.once('error', (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (err.code === 'ENOENT') {
        reject(new AcpClientError('runtime', `找不到命令 "${config.command}"，请确认已安装并在 PATH 中`, { cause: err }));
      } else {
        reject(new AcpClientError('runtime', errorMessageOf(err), { cause: err }));
      }
    });

    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (timedOut) return;

      // 认「要不要重新登录」看原始 stderr（脱敏后 `/login` 这类关键词会跟着链接一起消失），进错误消息的必须脱敏。
      const rawErr = stderr.trim();
      const trimmedErr = sanitizeStderrTail(stderr);
      if (code !== 0) {
        // Even with non-zero exit code, check if stdout still carries structured error/auth info
        const parsedObj = tryParseUsageObject(stdout);
        if (parsedObj && parsedObj.status === 'SUCCESS') {
          try {
            resolve(parseAcpUsageJson(id, stdout, now()));
            return;
          } catch {
            // fall through to error handling below
          }
        }
        if (isAuthLikeText(`${rawErr}\n${stdout}`)) {
          reject(new AcpClientError('auth_required', ACP_AUTH_REQUIRED_MESSAGE));
          return;
        }
        reject(
          new AcpClientError(
            'runtime',
            trimmedErr || `查询额度命令退出码 ${code ?? 'unknown'}`,
          ),
        );
        return;
      }

      try {
        resolve(parseAcpUsageJson(id, stdout, now()));
      } catch (err) {
        reject(err);
      }
    });
  });
}
