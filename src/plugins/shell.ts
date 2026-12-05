import crypto from 'node:crypto';
import fs from 'node:fs';
import { StringDecoder } from 'node:string_decoder';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import { defineExtension } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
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
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';
import { renderPrompt } from '../prompts/render.js';

/**
 * Upstream's own timeout failure, `Command timed out after 600 seconds`, thrown from `runCommand()` when the
 * environment answers `timeout`. It carries no context (not even which limit applied), so the wrapper keeps only the
 * fact and replaces the text.
 */
const UPSTREAM_TIMEOUT = /timed out after [\d.]+ seconds?/i;
const SPILL_CHUNK_BYTES = 256 * 1024;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW ?? 0;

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

async function resolveExecutionScope(
  services: (Pick<PluginServices, 'botIdOf'> & Partial<Pick<PluginServices, 'store'>>) | undefined,
  api: Parameters<ReturnType<typeof createBashTool>['execute']>[1],
  context: Parameters<ReturnType<typeof createBashTool>['execute']>[2],
): Promise<{ botId?: string; isLocal: boolean }> {
  // Never forward local secrets if the runtime execution env is not explicitly `node:local`.
  if (api.env && api.env.id !== 'node:local') {
    return { botId: undefined, isLocal: false };
  }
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
      return { botId: undefined, isLocal: false };
    }
  }
  const botId = threadBotId || services?.botIdOf?.(conversationKey(api.conversationId));
  const botDefaultEnv = botId ? services?.store?.getBot(botId)?.defaultEnv : undefined;
  const envId = resolveConversationEnvId(threadEnv, botDefaultEnv);
  return { botId, isLocal: isLocalEnvId(envId) };
}

/**
 * `bash` runs in the conversation's working directory; dangerous commands are gated by `security`.
 *
 * Injects ONLY the active bot's secrets into `execution.env` for local execution (never across bots,
 * never onto remote SSH hosts), and redacts secret values (including multiline, base64, URL-encoded forms)
 * from streaming output, retained output, spill logs, diagnostics, and thrown errors.
 */
export function createShellBashTool(
  services?: Pick<PluginServices, 'botIdOf'> & Partial<Pick<PluginServices, 'store'>>,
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
      args: { command: string; timeout?: number; [key: string]: unknown },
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
          `检测到 ${received}：bash 只在本机执行，本条命令**未执行**（没有任何副作用）。`,
          `请直接调用 remote_bash(machine=${echoValue(machine)}, command=...)。`,
          `如果本来就想在本机执行，去掉 ${foreign.map(({ name }) => name).join(' / ')} 重新调用即可。`,
        ].join('\n');
        return { output: [{ type: 'text' as const, text }], isError: true };
      }

      // The model's own `timeout` always wins; the setting only fills a hole.
      const seconds = args.timeout ?? defaultBashTimeoutSec(services, conversationKey(api.conversationId));
      const adminPassword = process.env.PI_BOT_PASSWORD?.trim();
      const allSecretValues = adminPassword
        ? [...collectAllSecretValuesForRedaction(), adminPassword]
        : collectAllSecretValuesForRedaction();
      let needles = buildRedactionNeedles(allSecretValues);

      const base = createBashTool({
        prepare: async (execution, execApi, execContext) => {
          delete execution.env.PI_BOT_PASSWORD;
          const scope = await resolveExecutionScope(services, execApi, execContext);
          if (!scope.botId || !scope.isLocal) return;
          // P6 (opt-in, `PI_BOT_SHELL_ISOLATION=1`): HOME is the conversation's workspace, not the host profile;
          // with the switch off this is a no-op and HOME stays the real user profile. See `runtime/shell-isolation.ts`.
          applyShellIsolation(execution.env, execution.cwd);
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
      const getRedactor = () => {
        if (!streamRedactor) {
          streamRedactor = createStreamRedactor(needles, (chunk) => {
            api.output(chunk);
          });
        }
        return streamRedactor;
      };

      const wrappedApi = new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'outputWindow') return undefined;
          if (prop === 'output') {
            return (chunk: string | Uint8Array) => {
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

      const finalizeSpills = () => {
        getRedactor().flush();
        const failedSpillPaths = redactSpillFiles(spillPaths, needles);
        for (const item of deferredFullOutputDiags) {
          if (item.spillPath && failedSpillPaths.has(item.spillPath)) continue;
          api.diagnostic(redactValue(item.diag, needles));
        }
        return failedSpillPaths;
      };

      try {
        const res = await base.execute({ ...args, timeout: seconds }, wrappedApi, context);
        if ('kind' in res) {
          finalizeSpills();
          return res;
        }
        const structured = res.structuredOutput as { fullOutputPath?: unknown } | undefined;
        if (typeof structured?.fullOutputPath === 'string' && structured.fullOutputPath) {
          spillPaths.add(structured.fullOutputPath);
        }
        const failedSpillPaths = finalizeSpills();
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
                message: '[输出已截断至最后 400 行 / 16KB；可用管道过滤或重定向到文件后用 read 查看]',
              },
            ],
          };
        }
        return redacted;
      } catch (error) {
        finalizeSpills();
        if (error instanceof Error && UPSTREAM_TIMEOUT.test(error.message)) {
          throw new Error(timeoutText(seconds));
        }
        if (error instanceof Error) {
          const redactedMsg = redactWithNeedles(error.message, needles);
          if (redactedMsg !== error.message) {
            const safeErr = new Error(redactedMsg);
            safeErr.name = error.name;
            if ('code' in error && typeof (error as { code?: unknown }).code === 'string') {
              (safeErr as Error & { code?: string }).code = (error as { code: string }).code;
            }
            throw safeErr;
          }
        }
        throw error;
      }
    },
  };
}

export function createShellPlugin(services?: PluginServices) {
  return defineExtension({ name: 'shell', tools: [createShellBashTool(services)] });
}
