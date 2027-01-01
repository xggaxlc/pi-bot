import { BACKGROUND_CONTEXT, withAbortSignal } from '@earendil-works/chord/context';
import {
  buildRedactionNeedles,
  collectAllSecretValuesForRedaction,
  createStreamRedactor,
  listBotSecrets,
  redactWithNeedles,
  resolveBotSecretsForExecution,
} from '../../../domain/secrets.js';
import fs from 'node:fs';
import path from 'node:path';
import { resolveDataDir } from '../../../config.js';
import type { BotConfig } from '../../../domain/types.js';
import { isPlatformOnlyEnvKey } from '../../acp/process-pool.js';
import { defaultLocalEnv } from '../../conversation-env.js';
import { applyShellIsolation } from '../../shell-isolation.js';
import type { PluginServices } from '../../services.js';
import { awaitBridgeToolApproval, type BridgeApprovalDeps } from '../bridge-approval.js';
import type { AcpBridgeSessionContext, BridgeToolResult } from '../types.js';
import { createBotCommPlugin } from '../../../plugins/bot-comm.js';
import { buildBridgeToolApi, executePluginTool } from '../plugin-adapter.js';
import { resolveAcpWorkspaceRoot } from './messaging.js';

function extractEffectiveVncPassword(raw: string | undefined): string | undefined {
  const trimmed = raw?.trim();
  if (!trimmed || !/^[\x20-\x7e]+$/.test(trimmed)) return undefined;
  return trimmed.length > 8 ? trimmed.slice(0, 8) : trimmed;
}

function readManagedVncKeyFiles(): string[] {
  const dataDir = resolveDataDir();
  const out: string[] = [];
  for (const rel of ['desktop/vnc.key', 'plugin-data/desktop/vnc.key']) {
    try {
      const file = path.join(dataDir, rel);
      const st = fs.lstatSync(file);
      if (!st.isFile() || st.size > 4096) continue;
      const raw = fs.readFileSync(file, 'utf8').trim();
      if (raw && /^[\x21-\x7e]{6,8}$/.test(raw)) {
        out.push(raw, raw.slice(0, 8));
      }
    } catch {
      // ignore unreadable/missing key file
    }
  }
  return out;
}

const DEFAULT_SECRET_BASH_TIMEOUT_SEC = 120;
const MAX_SECRET_BASH_TIMEOUT_SEC = 600;
const SECRET_BASH_MAX_LINES = 400;
const SECRET_BASH_MAX_BYTES = 16 * 1024;

function cloneCleanProcessEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && !isPlatformOnlyEnvKey(k)) out[k] = v;
  }
  return out;
}

function retainTail(text: string): { text: string; truncated: boolean } {
  let truncated = false;
  let out = text;
  const lines = out.split(/\r?\n/);
  if (lines.length > SECRET_BASH_MAX_LINES) {
    out = lines.slice(-SECRET_BASH_MAX_LINES).join('\n');
    truncated = true;
  }
  const buf = Buffer.from(out, 'utf8');
  if (buf.length > SECRET_BASH_MAX_BYTES) {
    let slice = buf.subarray(buf.length - SECRET_BASH_MAX_BYTES).toString('utf8');
    if (slice.startsWith('\uFFFD')) slice = slice.slice(1);
    out = slice;
    truncated = true;
  }
  return { text: out, truncated };
}

function createBoundedTailBuffer() {
  let buf = '';
  let truncated = false;
  const maxChars = SECRET_BASH_MAX_BYTES * 2;
  return {
    append(chunk: string): void {
      if (!chunk) return;
      buf += chunk;
      if (buf.length > maxChars) {
        buf = buf.slice(-maxChars);
        truncated = true;
      }
    },
    result(): { text: string; truncated: boolean } {
      const retained = retainTail(buf);
      return { text: retained.text, truncated: truncated || retained.truncated };
    },
  };
}

export async function runRequestSecretTool(
  services: PluginServices,
  bot: BotConfig,
  conversationId: string,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  if (!services.requestSecret) {
    return { text: '凭据服务未就绪', isError: true };
  }
  let threadKind: 'dm' | 'task' | 'group' | undefined;
  let taskId: string | undefined;
  try {
    if (typeof services.whoIs === 'function') {
      const who = await services.whoIs(conversationId);
      const thread = who?.thread as { kind?: 'dm' | 'task' | 'group'; taskId?: string } | undefined;
      threadKind = thread?.kind;
      taskId = thread?.taskId;
    }
  } catch {
    // 读不到线程元数据就按传入上下文交给 requestSecret 进一步校验
  }
  // 强制 envId='local'（外部 CLI 进程只通过本机 secret_bash 使用隔离凭据库），其余校验与落库委托原生实现。
  const localSecretServices: PluginServices = {
    ...services,
    requestSecret: (input) => services.requestSecret!({ ...input, envId: 'local' }),
  };
  return await executePluginTool({
    plugin: createBotCommPlugin(localSecretServices),
    toolName: 'request_secret',
    args,
    api: buildBridgeToolApi({
      conversationId,
      thread: { botId: bot.id, kind: threadKind ?? 'dm', taskId },
    }),
    validate: false,
  });
}

export function runListSecretsTool(botId: string): BridgeToolResult {
  try {
    const secrets = listBotSecrets(botId);
    if (secrets.length === 0) {
      return { text: '（当前 Bot 尚未保存任何凭据）' };
    }
    const lines = secrets.map((secret) => {
      const updated = secret.updatedAt ? new Date(secret.updatedAt).toISOString() : '未知';
      return `- ${secret.name}${secret.label ? `（${secret.label}）` : ''} · 更新于 ${updated}`;
    });
    return {
      text: `当前 Bot 已保存的凭据（仅元数据，不含明文；请通过平台工具 secret_bash 以 $KEY_NAME 引用）：\n${lines.join('\n')}`,
    };
  } catch (error) {
    return {
      text: error instanceof Error ? error.message : String(error),
      isError: true,
    };
  }
}

export async function runSecretBashTool(
  deps: BridgeApprovalDeps,
  context: AcpBridgeSessionContext,
  bot: BotConfig,
  args: Record<string, unknown>,
): Promise<BridgeToolResult> {
  const services = deps.getServices();
  if (!services) {
    return { text: 'Error: 平台服务尚未就绪', isError: true };
  }

  const command = typeof args.command === 'string' ? args.command : '';
  if (!command.trim()) {
    return { text: 'Error: command 必填', isError: true };
  }

  let timeoutSec = DEFAULT_SECRET_BASH_TIMEOUT_SEC;
  if (args.timeout !== undefined) {
    if (typeof args.timeout !== 'number' || !Number.isFinite(args.timeout) || args.timeout <= 0) {
      return { text: `Error: timeout 需要是正的秒数，收到 ${String(args.timeout)}`, isError: true };
    }
    timeoutSec = Math.min(Math.ceil(args.timeout), MAX_SECRET_BASH_TIMEOUT_SEC);
  }

  const approval = await awaitBridgeToolApproval({
    deps,
    services,
    context,
    toolName: 'secret_bash',
    args,
    label: '托管凭据命令',
  });
  if (approval.ok === false) return approval.result;

  const isTurnAborted = () =>
    Boolean(deps.isTurnAborted?.(context.conversationId) || deps.getTurnAbort?.(context.conversationId)?.aborted);
  if (isTurnAborted()) {
    return { text: '本轮已中止，托管凭据命令未执行。', isError: true };
  }

  const cwd = await resolveAcpWorkspaceRoot(services, bot, context.conversationId, deps.options.acpConfigPath);
  const adminPassword = process.env.PI_BOT_PASSWORD?.trim();
  const desktopPassword = process.env.PI_BOT_DESKTOP_PASSWORD?.trim();
  const effectiveDesktopPassword = extractEffectiveVncPassword(process.env.PI_BOT_DESKTOP_PASSWORD);
  const extraRedactions = [
    adminPassword,
    desktopPassword,
    effectiveDesktopPassword,
    ...readManagedVncKeyFiles(),
  ].filter(
    (v): v is string => Boolean(v),
  );
  const globalSecretValues =
    extraRedactions.length > 0
      ? [...collectAllSecretValuesForRedaction(), ...extraRedactions]
      : collectAllSecretValuesForRedaction();
  const botSecrets = resolveBotSecretsForExecution(bot.id);
  const needles = buildRedactionNeedles([...globalSecretValues, ...botSecrets.values]);

  const cleanEnv = cloneCleanProcessEnv();
  const isolatedDelta: NodeJS.ProcessEnv = {};
  applyShellIsolation(isolatedDelta, cwd);
  for (const [k, v] of Object.entries(isolatedDelta)) {
    if (v !== undefined) cleanEnv[k] = v;
  }
  Object.assign(cleanEnv, botSecrets.env);

  const tailBuffer = createBoundedTailBuffer();
  const stdoutRedactor = createStreamRedactor(needles, (safeChunk) => {
    tailBuffer.append(safeChunk);
  });
  const stderrRedactor = createStreamRedactor(needles, (safeChunk) => {
    tailBuffer.append(safeChunk);
  });
  const flushRedactors = () => {
    stdoutRedactor.flush();
    stderrRedactor.flush();
  };

  const turnSignal = deps.getTurnAbort?.(context.conversationId);
  const execCtx = turnSignal ? withAbortSignal(turnSignal, BACKGROUND_CONTEXT) : BACKGROUND_CONTEXT;
  const safeCommandSummary = redactWithNeedles(command, needles).slice(0, 120);

  try {
    const execEnv = defaultLocalEnv(cwd);
    const res = await execEnv.exec(
      command,
      {
        cwd,
        env: cleanEnv,
        inheritEnv: false,
        timeout: timeoutSec,
        onOutput: (chunk, _ctx, meta) => {
          const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
          if (meta?.stream === 'stderr') stderrRedactor.push(text);
          else stdoutRedactor.push(text);
        },
      },
      execCtx,
    );
    flushRedactors();

    services.db?.audit?.({
      botId: bot.id,
      conversationId: context.conversationId,
      tool: 'secret_bash',
      capability: approval.verdict.capability === 'none' ? 'shell' : approval.verdict.capability,
      decision: 'allow',
      detail: `${approval.approvalSource}：[secret_bash] ${safeCommandSummary}`,
    });

    const { text: tailText, truncated } = tailBuffer.result();
    const parts: string[] = [];
    if (tailText) parts.push(tailText);
    if (truncated) {
      parts.push(`[输出已截断至最后 ${SECRET_BASH_MAX_LINES} 行 / ${SECRET_BASH_MAX_BYTES / 1024}KB]`);
    }

    if (res.ok === false) {
      const code = res.error.code;
      const errMsg =
        code === 'timeout'
          ? `命令执行超时（${timeoutSec} 秒），已终止进程。`
          : code === 'aborted'
            ? '命令已中止。'
            : redactWithNeedles(res.error.message || '命令执行失败', needles);
      parts.push(errMsg);
      return { text: parts.join('\n\n'), isError: true };
    }

    const exitCode = res.value.exitCode;
    if (typeof exitCode === 'number' && exitCode !== 0) {
      parts.push(`Command exited with code ${exitCode}`);
      return { text: parts.join('\n\n'), isError: true };
    }

    return { text: parts.join('\n\n') || '(无输出)' };
  } catch (error) {
    flushRedactors();
    const rawMsg = error instanceof Error ? error.message : String(error);
    const safeMsg = redactWithNeedles(rawMsg, needles);
    services.db?.audit?.({
      botId: bot.id,
      conversationId: context.conversationId,
      tool: 'secret_bash',
      capability: approval.verdict.capability === 'none' ? 'shell' : approval.verdict.capability,
      decision: 'allow',
      detail: `${approval.approvalSource}：[secret_bash 异常] ${safeCommandSummary}`,
    });
    return { text: safeMsg || '托管凭据命令执行失败', isError: true };
  }
}
