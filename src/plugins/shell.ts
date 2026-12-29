import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { withAbortSignal, withoutAbortSignal, type Context } from '@earendil-works/chord/context';
import { defineExtension } from '@earendil-works/pi-durable';
import { bool, num, obj, opt, str } from '@earendil-works/pi-schema';
import {
  REDACTED_MARKER,
  buildRedactionNeedles,
  collectAllSecretValuesForRedaction,
  createStreamRedactor,
  redactWithNeedles,
  resolveBotSecretsForExecution,
} from '../domain/secrets.js';
import { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
import { AppThread } from '../domain/docs.js';
import { conversationKey } from '../domain/conversation-id.js';
import type { PluginServices } from '../runtime/services.js';
import { applyShellIsolation } from '../runtime/shell-isolation.js';
import { formatBackgroundStartWakeHint, resolveBackgroundSessionPolicy } from './background-session.js';
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';
import { renderPrompt } from '../prompts/render.js';
import {
  assembleHeadTail,
  attachHeadTailToResult,
  createShellAfterToolHook,
  createStreamMeter,
  exceedsBashLimits,
  forgetBashCall,
  registerBashCall,
  wrapBashEnvForSpill,
  type BashCallState,
} from './bash-head-tail.js';

/**
 * Upstream's own timeout failure, `Command timed out after 600 seconds`, thrown from `runCommand()` when the
 * environment answers `timeout`. It carries no context (not even which limit applied), so the wrapper keeps only the
 * fact and replaces the text.
 */
const UPSTREAM_TIMEOUT = /timed out after [\d.]+ seconds?/i;
const SPILL_CHUNK_BYTES = 256 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;
/** 远程 spill 文件在远端脱敏时的读回上限：超过就删文件并隐藏路径（fail closed，优先不泄漏）。 */
const REMOTE_SPILL_MAX_BYTES = 8 * 1024 * 1024;
/** 中止后清理远端 spill 的独立时限：工具 context 已失效，清理必须换一条命（但也不能无限等）。 */
const REMOTE_SPILL_CLEANUP_TIMEOUT_MS = 10_000;

export const BASH_OUTPUT_MAX_LINES = 400;
export const BASH_OUTPUT_MAX_BYTES = 16 * 1024;

/**
 * Argument names that only mean something on a tool that picks a machine (`remote_bash(machine=…)`, `env_list`,
 * `read(host=…)`). `bash` is `open: true` so codemode can pass extra fields through, and the schema therefore lets
 * these through too: a model that meant `remote_bash` but did not have it in the round's tool list (it is `deferred`)
 * used to get its command run **locally**, exit 0, and read that as a remote success. Refused here instead — a
 * delete/restart command aimed at another host must never land on this one by accident.
 */
const FOREIGN_ENV_ARGS = ['machine', 'env', 'host'] as const;

function echoValue(value: unknown): string {
  if (typeof value === 'string') return JSON.stringify(value);
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/**
 * The execution-environment fields this call named, in `FOREIGN_ENV_ARGS` order. `undefined`, `null` and `''` mean
 * "not given" — a caller that fills optional fields with nothing keeps working — while any other value means the call
 * wanted another machine, which `bash` cannot honour.
 */
function foreignEnvArgs(args: Record<string, unknown>): Array<{ name: string; value: unknown }> {
  const named: Array<{ name: string; value: unknown }> = [];
  for (const name of FOREIGN_ENV_ARGS) {
    if (!Object.hasOwn(args, name)) continue;
    const value = args[name];
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    named.push({ name, value });
  }
  return named;
}


/** Abort / RemoteError 上可能只挂着 spill 路径（没有 diagnostic、也没有成功 structured）。 */
function spillPathFromThrown(error: unknown): string | undefined {
  if (!error || typeof error !== 'object') return undefined;
  const record = error as { spillPath?: unknown; fields?: { spillPath?: unknown } };
  if (typeof record.spillPath === 'string') {
    const path = record.spillPath.trim();
    if (path) return path;
  }
  if (record.fields && typeof record.fields.spillPath === 'string') {
    const path = record.fields.spillPath.trim();
    if (path) return path;
  }
  return undefined;
}

function redactValue<T>(value: T, needles: readonly string[]): T {
  if (needles.length === 0) return value;
  if (typeof value === 'string') return redactWithNeedles(value, needles) as T;
  if (Array.isArray(value)) return value.map((item) => redactValue(item, needles)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      out[key] = redactValue(item, needles);
    }
    return out as T;
  }
  return value;
}

/**
 * Streams a local spill file through `createStreamRedactor` into an atomic temp file so arbitrary-size logs
 * never exhaust memory. Fails closed: on any error unlinks `spillPath` and returns `false` so callers strip
 * `fullOutputPath` / `full_output` diagnostics rather than leaving unredacted secrets on disk.
 */
function redactOneSpillFile(spillPath: string, needles: readonly string[]): boolean {
  let exists = false;
  try {
    exists = fs.existsSync(spillPath);
  } catch {
    return false;
  }
  if (!exists) return true;
  if (needles.length === 0) return true;

  let readFd: number | undefined;
  let writeFd: number | undefined;
  const tmpPath = `${spillPath}.redact.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    const stat = fs.lstatSync(spillPath);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      throw new Error('Refusing non-regular spill file');
    }
    readFd = fs.openSync(spillPath, fs.constants.O_RDONLY | O_NOFOLLOW);
    writeFd = fs.openSync(
      tmpPath,
      fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW,
      0o600,
    );
    const decoder = new StringDecoder('utf8');
    const redactor = createStreamRedactor(needles, (chunk) => {
      if (writeFd !== undefined && chunk) {
        fs.writeSync(writeFd, chunk, null, 'utf8');
      }
    });
    const buf = Buffer.allocUnsafe(SPILL_CHUNK_BYTES);
    while (true) {
      const n = fs.readSync(readFd, buf, 0, buf.length, null);
      if (n <= 0) break;
      const decoded = decoder.write(buf.subarray(0, n));
      if (decoded) redactor.push(decoded);
    }
    const tail = decoder.end();
    if (tail) redactor.push(tail);
    redactor.flush();
    fs.closeSync(readFd);
    readFd = undefined;
    fs.closeSync(writeFd);
    writeFd = undefined;
    fs.renameSync(tmpPath, spillPath);
    return true;
  } catch {
    if (readFd !== undefined) {
      try {
        fs.closeSync(readFd);
      } catch {
        // ignore close error
      }
    }
    if (writeFd !== undefined) {
      try {
        fs.closeSync(writeFd);
      } catch {
        // ignore close error
      }
    }
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    try {
      fs.rmSync(spillPath, { force: true });
    } catch {
      // ignore spill unlink failure
    }
    return false;
  }
}

function redactSpillFiles(paths: ReadonlySet<string>, needles: readonly string[]): Set<string> {
  const failed = new Set<string>();
  for (const spillPath of paths) {
    if (!redactOneSpillFile(spillPath, needles)) {
      failed.add(spillPath);
    }
  }
  return failed;
}

type RemoteSpillRedaction = {
  /** 文件是否已按预期处理完（脱敏成功，或已删掉）。 */
  ok: boolean;
  /** 连 remove 都没成功：远端可能还留着明文文件，需要让运维看见（路径仍然隐藏）。 */
  cleanupFailed: boolean;
  /** 脱敏后文件中的文本（本次已在远端读过时附带，避免为取首尾再远程读一次）。 */
  redactedText?: string;
};

/**
 * 远端 spill 文件在**远端**脱敏，一次一个。
 *
 * 远端路径绝不交给本机 `fs`：`/tmp/...` 这种路径在本机可能恰好存在，本机读写只会是一个玩笑。
 * 步骤：`fileInfo`（必须是普通文件且 `<= 8 MiB`）→ `readTextFile` → `redactWithNeedles` →
 * `writeFile(tmp)` + `renameFile(tmp, spill)`（与本机 `redactOneSpillFile` 同口径的原子写回）；
 * 任何一步失败、超限、非普通文件，或跨文件系统 rename 失败 → 尽量清临时文件后 `remove` spill，
 * 并报 `ok:false`，由 `stripFailedSpillPaths` 隐藏 `fullOutputPath`（优先不泄漏）。
 *
 * 清理必须能在工具被中止后继续跑：`context` 的 abortSignal 一旦触发，pi-env 的每个文件操作都会在动手前
 * 直接返回 aborted（连 remove 都不做）。所以这里用 `withoutAbortSignal` 摘掉调用方取消，再套一个独立的
 * 10 秒上限；如果进来时已经中止，只删不读（删比脱敏快，优先不泄漏）。
 */
async function redactRemoteSpillFile(
  env: ExecutionEnv,
  spillPath: string,
  needles: readonly string[],
  context: Context,
): Promise<RemoteSpillRedaction> {
  // 与本机同口径：没有待脱敏的值就不必碰文件，也不必因 8 MiB 上限去删别人的日志。
  if (needles.length === 0) return { ok: true, cleanupFailed: false };
  const cleanupControl = new AbortController();
  const timer = setTimeout(() => cleanupControl.abort(), REMOTE_SPILL_CLEANUP_TIMEOUT_MS);
  const cleanupContext = withAbortSignal(cleanupControl.signal, withoutAbortSignal(context));
  const alreadyAborted = context.abortSignal?.aborted === true;
  const tmpPath = `${spillPath}.redact.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  let wroteTemp = false;
  try {
    if (!alreadyAborted) {
      try {
        const info = await env.fileInfo(spillPath, cleanupContext);
        if (!info.ok) throw info.error;
        if (info.value.kind !== 'file' || info.value.size > REMOTE_SPILL_MAX_BYTES) {
          throw new Error('Refusing non-regular or oversized spill file');
        }
        const read = await env.readTextFile(spillPath, cleanupContext);
        if (!read.ok) throw read.error;
        const redacted = redactWithNeedles(read.value, needles);
        if (redacted === read.value) {
          return { ok: true, cleanupFailed: false, redactedText: redacted };
        }
        // 先标记再写：>512 KiB 分片写可能在创建 tmpPath 后中途失败，catch 仍需清理半截临时文件。
        wroteTemp = true;
        const written = await env.writeFile(tmpPath, redacted, cleanupContext);
        if (!written.ok) throw written.error;
        const renamed = await env.renameFile(tmpPath, spillPath, cleanupContext);
        if (!renamed.ok) throw renamed.error;
        wroteTemp = false;
        return { ok: true, cleanupFailed: false, redactedText: redacted };
      } catch {
        // 读取 / 写入 / rename 失败：先清临时文件，再删 spill，路径由调用方隐藏。
      }
    }
    if (wroteTemp) {
      try {
        await env.remove(tmpPath, { force: true }, cleanupContext);
      } catch {
        // ignore temp cleanup failure
      }
    }
    try {
      const removed = await env.remove(spillPath, { force: true }, cleanupContext);
      return { ok: false, cleanupFailed: !removed.ok };
    } catch {
      return { ok: false, cleanupFailed: true };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** 跑在一台远程机器上的 spill 文件：全部在远端处理，走不通就删。 */
async function redactRemoteSpillFiles(
  env: ExecutionEnv,
  paths: ReadonlySet<string>,
  needles: readonly string[],
  context: Context,
): Promise<{ failed: Set<string>; cleanupFailed: boolean; redactedTexts: Map<string, string> }> {
  const failed = new Set<string>();
  let cleanupFailed = false;
  const redactedTexts = new Map<string, string>();
  for (const spillPath of paths) {
    const result = await redactRemoteSpillFile(env, spillPath, needles, context);
    if (!result.ok) failed.add(spillPath);
    if (result.redactedText !== undefined) redactedTexts.set(spillPath, result.redactedText);
    cleanupFailed ||= result.cleanupFailed;
  }
  return { failed, cleanupFailed, redactedTexts };
}

function stripFailedSpillPaths<T>(value: T, failedPaths: ReadonlySet<string>): T {
  if (failedPaths.size === 0) return value;
  if (typeof value === 'string') {
    let out: string = value;
    for (const p of failedPaths) {
      if (out.includes(p)) {
        out = out.split(p).join(REDACTED_MARKER);
      }
    }
    return out as T;
  }
  if (Array.isArray(value)) return value.map((item) => stripFailedSpillPaths(item, failedPaths)) as T;
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (key === 'fullOutputPath' && typeof item === 'string' && failedPaths.has(item)) {
        continue;
      }
      out[key] = stripFailedSpillPaths(item, failedPaths);
    }
    return out as T;
  }
  return value;
}

/**
 * 一次调用跑在哪台机器上：会话绑定的执行环境（会话 `env` ?? Bot `defaultEnv` ?? `local`），
 * 以及本次执行环境是否真的是它（`matchesRuntimeEnv`，不匹配就 fail closed，一份凭据也不注入）。
 */
type ExecutionScope = {
  botId?: string;
  /** local | 远程机器 id */
  envId: string;
  isLocal: boolean;
  /** `api.env.id === (isLocal ? 'node:local' : 'pi-env:' + envId)` */
  matchesRuntimeEnv: boolean;
};

async function resolveExecutionScope(
  services: (Pick<PluginServices, 'botIdOf'> & Partial<Pick<PluginServices, 'store'>>) | undefined,
  api: Parameters<ReturnType<typeof createBashTool>['execute']>[1],
  context: Parameters<ReturnType<typeof createBashTool>['execute']>[2],
): Promise<ExecutionScope> {
  let threadEnv: string | undefined;
  let threadBotId: string | undefined;
  const maybeSnapshot = (api as { snapshot?: unknown }).snapshot;
  if (typeof maybeSnapshot === 'function') {
    try {
      const thread = await api.snapshot(AppThread, api.conversationId, context);
      threadEnv = thread?.env;
      threadBotId = thread?.botId;
    } catch {
      // Fail closed: if thread metadata cannot be read, do not guess whether env is local.
      return { botId: undefined, envId: '', isLocal: false, matchesRuntimeEnv: false };
    }
  }
  const botId = threadBotId || services?.botIdOf?.(conversationKey(api.conversationId));
  const botDefaultEnv = botId ? services?.store?.getBot(botId)?.defaultEnv : undefined;
  const envId = resolveConversationEnvId(threadEnv, botDefaultEnv);
  const isLocal = isLocalEnvId(envId);
  const expectedRuntimeId = isLocal ? 'node:local' : `pi-env:${envId}`;
  return { botId, envId, isLocal, matchesRuntimeEnv: api.env?.id === expectedRuntimeId };
}

/**
 * `bash` runs in the conversation's working directory; dangerous commands are gated by `security`.
 *
 * Injects the active bot's secrets into `execution.env` for the environment this conversation is bound to — the local
 * machine, or the remote machine it selected (over the SSH connection, in the command's process environment). Never
 * across bots, and never onto another host (`remote_bash` does not get them). Fails closed when the runtime environment
 * is not the one the conversation chose. Redacts secret values (including multiline, base64, URL-encoded forms) from
 * streaming output, retained output, spill logs, diagnostics, and thrown errors — remote spill files are redacted on
 * the remote side, never through this server's file system.
 */
export function createShellBashTool(
  services?: Pick<PluginServices, 'botIdOf'> & Partial<Pick<PluginServices, 'store' | 'startBackgroundJob'>>,
) {
  const upstreamMeta = createBashTool();
  return {
    name: 'bash',
    // `prompts/tools/bash.md` has a `{{#if win32}}` block: only Windows gets the `cmd //c mklink` hint, POSIX renders
    // the plain line it always had (the template throws on a missing variable, so both callers must pass it).
    description: renderPrompt('tools/bash', { win32: process.platform === 'win32' }),
    parameters: obj(
      {
        command: str({ description: '要执行的 bash 命令' }),
        timeout: opt(num({ description: '超时秒数；不填走默认' })),
        background: opt(bool({ description: '是否后台执行（立刻返回 jobId，跑完自动通知）' })),
        waitSec: opt(num({ description: '先同步等待秒数（1-300）；未完则自动转后台' })),
        label: opt(str({ description: '可选，后台命令简短标签' })),
        daemon: opt(bool({ description: '可选，常驻服务模式（仅异常退出或超时通知）' })),
      },
      { open: true },
    ),
    structuredOutputSchema: upstreamMeta.structuredOutputSchema,
    outputLimits: {
      retain: 'tail' as const,
      maxLines: BASH_OUTPUT_MAX_LINES,
      maxBytes: BASH_OUTPUT_MAX_BYTES,
    },
    async execute(
      args: {
        command: string;
        timeout?: number;
        background?: boolean;
        waitSec?: number;
        label?: string;
        daemon?: boolean;
        [key: string]: unknown;
      },
      api: Parameters<ReturnType<typeof createBashTool>['execute']>[1],
      context: Parameters<ReturnType<typeof createBashTool>['execute']>[2],
    ) {
      // A call that names a machine was never meant for `bash`: say so instead of running it here (see
      // `FOREIGN_ENV_ARGS`). Nothing below this line runs, so the command leaves no trace on this host.
      const foreign = foreignEnvArgs(args);
      if (foreign.length > 0) {
        const received = foreign.map(({ name, value }) => `${name}=${echoValue(value)}`).join(', ');
        const machine = foreign.find(({ name }) => name === 'machine')?.value ?? foreign[0].value;
        const text = [
          `检测到 ${received}：bash 跟随当前会话绑定的执行环境运行（本机或已绑定的远程机器），不能通过 machine / env / host 另选目标，本条命令**未执行**（没有任何副作用）。`,
          `若要在指定远程机器执行，请直接调用 remote_bash(machine=${echoValue(machine)}, command=...)。`,
          `如果本来就想在当前会话环境执行，去掉 ${foreign.map(({ name }) => name).join(' / ')} 重新调用即可。`,
        ].join('\n');
        return { output: [{ type: 'text' as const, text }], isError: true };
      }

      if (args.background === true || args.waitSec !== undefined || args.daemon === true) {
        if (!services?.startBackgroundJob) {
          return { output: [{ type: 'text' as const, text: '当前运行环境未启用后台命令服务。' }], isError: true };
        }
        const policy = await resolveBackgroundSessionPolicy(api, context, Boolean(args.daemon), 'bash');
        if (policy.ok === false) {
          return { output: [{ type: 'text' as const, text: policy.message }], isError: true };
        }
        const scope = await resolveExecutionScope(services, api, context);
        if (!scope.botId || !scope.matchesRuntimeEnv) {
          return {
            output: [{ type: 'text' as const, text: '无法确认当前会话所属 Bot 或执行环境不匹配，拒绝启动后台命令。' }],
            isError: true,
          };
        }
        const bgRes = await services.startBackgroundJob({
          botId: scope.botId,
          conversationId: conversationKey(api.conversationId),
          command: args.command,
          label: args.label,
          cwd: api.env?.cwd || process.cwd(),
          envId: scope.envId,
          daemon: Boolean(args.daemon),
          notifyOnExit: policy.notifyOnExit,
          timeoutSec: args.timeout,
          waitSec: args.waitSec,
          callerSignal: context.abortSignal,
        });
        if (bgRes.ok === false) {
          return { output: [{ type: 'text' as const, text: bgRes.message }], isError: true };
        }
        if (bgRes.mode === 'aborted') {
          throw new Error('aborted');
        }
        if (bgRes.mode === 'completed_sync') {
          const { job, output, truncated } = bgRes;
          const parts: string[] = [];
          if (output) parts.push(output);
          if (truncated) parts.push('[输出已截断至最后 16KB；完整输出见日志文件：' + job.logPath + ']');
          if (job.status === 'timeout') {
            parts.push(timeoutText(job.timeoutSec));
          } else if (job.exitCode !== null && job.exitCode !== 0) {
            parts.push(`Command exited with code ${job.exitCode}`);
          } else if (job.status !== 'completed' && job.error) {
            parts.push(job.error);
          }
          return {
            output: [{ type: 'text' as const, text: parts.join('\n\n') || (job.status === 'completed' ? '' : job.error || 'Command failed') }],
            ...(job.status !== 'completed' ? { isError: true } : {}),
            structuredOutput: {
              output,
              truncated,
              exitCode: job.exitCode ?? (job.status === 'completed' ? 0 : 1),
            },
          };
        }
        const { job } = bgRes;
        const envLabel = isLocalEnvId(job.envId) ? '本机' : `远程 (${job.envId})`;
        const tailBlock = job.tailPreview.trim() ? `\n\n当前输出尾部：\n${job.tailPreview.trim()}` : '';
        const wakeHint = formatBackgroundStartWakeHint(job);
        const text = [
          `已转入后台执行 \`${job.id}\`（${job.label} · ${envLabel}）。`,
          `日志文件：${job.logPath}`,
          `${wakeHint}如需查看实时日志或提前终止，请用 tool_search 搜索后台命令工具（bg_job_logs / bg_job_stop）。${tailBlock}`,
        ].join('\n');
        return {
          output: [{ type: 'text' as const, text }],
          details: { backgroundJobId: job.id, status: job.status, label: job.label, envId: job.envId },
        };
      }

      // The model's own `timeout` always wins; the setting only fills a hole.
      const seconds = args.timeout ?? defaultBashTimeoutSec(services, conversationKey(api.conversationId));
      const adminPassword = process.env.PI_BOT_PASSWORD?.trim();
      const allSecretValues = adminPassword
        ? [...collectAllSecretValuesForRedaction(), adminPassword]
        : collectAllSecretValuesForRedaction();
      let needles = buildRedactionNeedles(allSecretValues);
      // 本次调用真正跑在远程时的执行环境：spill 只能在那儿脱敏，不能过本机 fs。
      // 在 execute 入口就先按 api.env 初始化，不把「prepare 一定先于 exec」当安全前提。
      let remoteSpillEnv: ExecutionEnv | undefined =
        api.env && api.env.id !== 'node:local' ? api.env : undefined;

      const base = createBashTool({
        prepare: async (execution, execApi, execContext) => {
          delete execution.env.PI_BOT_PASSWORD;
          // 远程机器上 spill 也落在那边：记下真实执行环境，finalizeSpills 要用它做远端脱敏。
          // 判据看 `api.env` 自己（`node:local` 以外都当远程），比「会话是远程」更严：
          // 两者不一致时宁可把远程路径当远程处理，也绝不让它落到本机 fs 上。
          if (execApi.env && execApi.env.id !== 'node:local') remoteSpillEnv = execApi.env;
          const scope = await resolveExecutionScope(services, execApi, execContext);
          // 注入当前会话绑定的执行环境（本机或远程机器），不跨 Bot、不发给 `remote_bash` 的其它机器。
          // `matchesRuntimeEnv` 是硬闸门：执行环境不是会话选的那台时一份凭据也不注入。
          if (!scope.botId || !scope.matchesRuntimeEnv) return;
          // 只有本机才碰 HOME；远程机器上的 HOME 归那台机器的用户配置，不替它做主。
          if (scope.isLocal) applyShellIsolation(execution.env, execution.cwd);
          const { env, values } = resolveBotSecretsForExecution(scope.botId);
          Object.assign(execution.env, env);
          if (values.length > 0) {
            needles = buildRedactionNeedles([...allSecretValues, ...values]);
          }
        },
      });

      type DiagArg = Parameters<typeof api.diagnostic>[0];
      const spillPaths = new Set<string>();
      const deferredFullOutputDiags: Array<{ diag: DiagArg; spillPath?: string }> = [];
      let streamRedactor: ReturnType<typeof createStreamRedactor> | undefined;
      const meter = createStreamMeter();
      const rawMeter = createStreamMeter();
      let redactedHead = '';
      let redactedTail = '';
      const getRedactor = () => {
        if (!streamRedactor) {
          streamRedactor = createStreamRedactor(needles, (chunk) => {
            meter.push(chunk);
            if (redactedHead.length < 16384) redactedHead = (redactedHead + chunk).slice(0, 16384);
            redactedTail = (redactedTail + chunk).slice(-32768);
            api.output(chunk);
          });
        }
        return streamRedactor;
      };

      const spillingEnv = wrapBashEnvForSpill(api.env);
      const wrappedApi = new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'env') return spillingEnv ?? target.env;
          if (prop === 'outputWindow') return undefined;
          if (prop === 'output') {
            return (chunk: string | Uint8Array) => {
              rawMeter.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
              const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              getRedactor().push(text);
            };
          }
          if (prop === 'retainedOutput') {
            return () => {
              getRedactor().flush();
              const retained = target.retainedOutput();
              return {
                text: redactWithNeedles(retained.text, needles),
                truncated: retained.truncated,
              };
            };
          }
          if (prop === 'diagnostic') {
            return (diag: DiagArg) => {
              if (diag?.code === 'full_output' && typeof diag.message === 'string') {
                const match = /^Full output:\s*(.+)$/.exec(diag.message);
                const spillPath = match?.[1]?.trim();
                if (spillPath) spillPaths.add(spillPath);
                deferredFullOutputDiags.push({ diag, spillPath });
                return;
              }
              target.diagnostic(redactValue(diag, needles));
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      const processedSpillPaths = new Set<string>();
      const failedSpillPathsTotal = new Set<string>();
      const emittedFullOutput = new Set<string>();
      const redactedRemoteContents = new Map<string, string>();
      const finalizeSpills = async (opts?: { allowAbortedContext?: boolean }): Promise<Set<string>> => {
        getRedactor().flush();
        const pending = [...spillPaths].filter((p) => !processedSpillPaths.has(p));
        for (const p of pending) processedSpillPaths.add(p);
        if (pending.length > 0) {
          const pendingSet = new Set(pending);
          // During timeout/abort cleanup the caller's signal may already be aborted; spill redaction itself must still
          // run to completion on a detached signal (with its own 10s cap inside redactRemoteSpillFile).
          const spillContext = opts?.allowAbortedContext ? withoutAbortSignal(context) : context;
          if (remoteSpillEnv) {
            const outcome = await redactRemoteSpillFiles(remoteSpillEnv, pendingSet, needles, spillContext);
            for (const [p, text] of outcome.redactedTexts) redactedRemoteContents.set(p, text);
            for (const p of outcome.failed) {
              failedSpillPathsTotal.add(p);
              redactedRemoteContents.delete(p);
            }
            if (outcome.cleanupFailed) {
              try {
                api.diagnostic({
                  severity: 'warn',
                  code: 'remote_spill_cleanup_failed',
                  message: '[远端输出文件未能脱敏或删除（' + (remoteSpillEnv?.id ?? 'unknown') + '），路径已隐藏；请检查该远程机器的临时目录]',
                });
              } catch {
                // Tool call may already have settled (e.g. invoked from afterTool).
              }
            }
          } else {
            for (const p of redactSpillFiles(pendingSet, needles)) failedSpillPathsTotal.add(p);
          }
        }
        for (const item of deferredFullOutputDiags) {
          if (item.spillPath && failedSpillPathsTotal.has(item.spillPath)) continue;
          if (item.spillPath && emittedFullOutput.has(item.spillPath)) continue;
          if (item.spillPath) emittedFullOutput.add(item.spillPath);
          try {
            api.diagnostic(redactValue(item.diag, needles));
          } catch {
            // Tool call already settled (e.g. called from afterTool); diagnostics are carried on the result instead.
          }
        }
        return failedSpillPathsTotal;
      };

      const rawTaskId = (api as { taskId?: unknown }).taskId;
      const taskId = typeof rawTaskId === 'number' || typeof rawTaskId === 'string' ? String(rawTaskId) : undefined;
      const bashCallState: BashCallState = {
        env: (spillingEnv ?? api.env) as ExecutionEnv,
        context,
        needles: () => needles,
        spillPaths,
        finalizeSpills: () => finalizeSpills({ allowAbortedContext: true }),
        flushRedactor: () => getRedactor().flush(),
        getRedactedHead: () => redactedHead,
        getRedactedTail: () => redactedTail,
        meter,
        redactValue,
        preRedactedTexts: redactedRemoteContents,
      };
      registerBashCall(taskId, bashCallState);

      try {
        const res = await base.execute({ ...args, timeout: seconds }, wrappedApi, context);
        if ('kind' in res) {
          await finalizeSpills();
          forgetBashCall(taskId);
          return res;
        }
        const structured = res.structuredOutput as { fullOutputPath?: unknown } | undefined;
        if (typeof structured?.fullOutputPath === 'string' && structured.fullOutputPath) {
          spillPaths.add(structured.fullOutputPath);
        }
        const failedSpillPaths = await finalizeSpills();
        const isOverflowed =
          exceedsBashLimits(rawMeter.snapshot()) || exceedsBashLimits(meter.snapshot());
        if (isOverflowed) {
          forgetBashCall(taskId);
          return (await attachHeadTailToResult(
            res as unknown as Record<string, unknown>,
            bashCallState,
            failedSpillPaths,
          )) as unknown as typeof res;
        }
        forgetBashCall(taskId);
        const sanitized = stripFailedSpillPaths(res, failedSpillPaths);
        const redacted = redactValue(sanitized, needles);
        const finalStructured = redacted.structuredOutput as
          | { truncated?: unknown; fullOutputPath?: unknown }
          | undefined;
        if (finalStructured?.truncated === true && !finalStructured.fullOutputPath) {
          return {
            ...redacted,
            diagnostics: [
              ...(redacted.diagnostics ?? []),
              {
                severity: 'info' as const,
                code: 'output_truncated',
                message:
                  failedSpillPaths.size > 0
                    ? '[输出已截断；完整输出文件未能安全保留（路径已隐藏），请用管道过滤或重定向到新文件后分段查看]'
                    : '[输出已截断至最后 400 行 / 16KB；可用管道过滤或重定向到文件后用 read 查看]',
              },
            ],
          };
        }
        return redacted;
      } catch (error) {
        // 仅错误对象上有路径时（无 diagnostic / 无成功 structured），仍须收割后再脱敏删除。
        const harvested = spillPathFromThrown(error);
        if (harvested) spillPaths.add(harvested);
        const failedSpillPaths = await finalizeSpills({ allowAbortedContext: true });
        if (error instanceof Error && UPSTREAM_TIMEOUT.test(error.message)) {
          // Keep state for afterTool so Harness timeout results can still surface head+tail and file path.
          throw new Error(timeoutText(seconds));
        }
        const isAbortError =
          context.abortSignal?.aborted === true ||
          (error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'aborted');
        if (!isAbortError || taskId === undefined) forgetBashCall(taskId);
        const rawMessage =
          error instanceof Error
            ? error.message
            : error && typeof error === 'object' && 'message' in error
              ? String((error as { message: unknown }).message ?? '')
              : String(error ?? '');
        let redactedMsg = redactWithNeedles(rawMessage, needles);
        for (const spillPath of failedSpillPaths) {
          redactedMsg = redactedMsg.split(spillPath).join(REDACTED_MARKER);
        }
        if (harvested) {
          redactedMsg = redactedMsg.split(harvested).join(REDACTED_MARKER);
        }
        // 重建 Error：仅当消息发生脱敏、存在失败 spill、错误携带 spillPath 或超限需要附首尾时改动消息，
        // 并保留原错误的原型、name、code、cause；普通未超限错误原样抛出，保留原始实例、堆栈与语义。
        // Timeout/abort thrown errors that produced more than 16KB / 400 lines: also cache assembled head+tail for
        // `afterTool` so Harness model-visible `output` gets head+tail+path.
        let messageToThrow = redactedMsg;
        const exceedsLimits = exceedsBashLimits(rawMeter.snapshot()) || exceedsBashLimits(meter.snapshot());
        if (exceedsLimits) {
          try {
            const keptCandidates = [...spillPaths].filter((p) => !failedSpillPaths.has(p));
            const assembled = await assembleHeadTail(
              bashCallState,
              { keptSpillPath: keptCandidates.at(-1), failedSpillPaths },
            );
            bashCallState.preAssembled = assembled;
            // Keep state registered for `afterTool` on abort so Harness results get head+tail as `output`.
            if (!isAbortError) forgetBashCall(taskId);
            if (assembled.body) messageToThrow = redactedMsg ? `${redactedMsg}\n\n${assembled.body}` : assembled.body;
          } catch {
            if (!isAbortError) forgetBashCall(taskId);
            // Fall back to redacted error message only.
          }
        }
        if (harvested || failedSpillPaths.size > 0 || messageToThrow !== rawMessage) {
          const isAbort =
            context.abortSignal?.aborted === true ||
            (error !== null && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'aborted');
          const safeErr = new Error(messageToThrow || (isAbort ? 'aborted' : 'Command failed'));
          if (error && typeof error === 'object') {
            Object.setPrototypeOf(safeErr, Object.getPrototypeOf(error));
            if (typeof (error as Error).name === 'string') safeErr.name = (error as Error).name;
            if ('cause' in error) safeErr.cause = (error as { cause?: unknown }).cause;
          } else if (error instanceof Error) {
            safeErr.name = error.name;
          }
          if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
            (safeErr as Error & { code?: string }).code = (error as { code: string }).code;
          }
          throw safeErr;
        }
        throw error;
      }
    },
  };
}

export function createShellPlugin(services?: PluginServices) {
  return defineExtension({ name: 'shell', tools: [createShellBashTool(services)], hooks: [createShellAfterToolHook()] });
}
