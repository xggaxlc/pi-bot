import { ExecutionError, FileError } from '@earendil-works/pi-durable/env';
import type { ExecutionEnv } from '@earendil-works/pi-durable/env';
import { NodeExecutionEnv } from '@earendil-works/pi-durable/env/node';
import { HostKeyChangedError, HostKeyUnknownError } from '@earendil-works/pi-env';
import type { RemoteEnvironmentConfig } from '../domain/environments.js';
import { resolveRemoteEnvironment } from '../plugins/remote-tools.js';

/**
 * Which machine a conversation's tools run on (R-d, D169).
 *
 * The order is 会话 `env` ?? Bot 的 `defaultEnv` ?? `local`: a thread-level choice beats the bot's default, and an
 * empty string means "no choice" at either level, so an old `bot.yaml` without the key (and an old `app.thread`
 * document without the field) behaves exactly like today.
 *
 * **Nothing here falls back to the local machine.** An unknown or disabled id throws before an env exists, and a
 * broken connection throws out of the operation instead of being retried on this server: "the command ran on the
 * server" turning into "it actually ran here" is invisible afterwards, and a failed remote read turning into a local
 * write is worse.
 */

/** The one id that means "this server", accepted in `bot.yaml` and in `app.thread`. */
export const LOCAL_ENV_ID = 'local';

/** 会话 `env` ?? `defaultEnv` ?? `local`. Blank (and whitespace) at either level means "not set". */
export function resolveConversationEnvId(threadEnv?: string, botDefaultEnv?: string): string {
  const thread = (threadEnv ?? '').trim();
  if (thread) return thread;
  const botDefault = (botDefaultEnv ?? '').trim();
  return botDefault || LOCAL_ENV_ID;
}

export function isLocalEnvId(envId: string): boolean {
  return envId === '' || envId === LOCAL_ENV_ID;
}

export interface ConversationEnvDeps {
  /** The pool that hands out remote environments; the production value is `Platform.environmentsPool`. */
  pool: { getRemoteExecutionEnv(config: RemoteEnvironmentConfig, cwdOverride?: string): ExecutionEnv };
  /** 仅在显式指定远程会话级 cwd（如 Swarm worktree）时透传，绝不用本机 bot 目录覆盖远端默认 cwd。 */
  remoteCwd?: string;
  /**
   * How "this machine" is built. Production leaves it out (`NodeExecutionEnv`); tests replace it with a counting
   * wrapper, which is how "the local env was never touched" is measured instead of assumed.
   */
  local?: (cwd: string) => ExecutionEnv;
}

export function defaultLocalEnv(cwd: string): ExecutionEnv {
  return new NodeExecutionEnv({ cwd });
}

/** Build the environment one conversation's tools run in. Throws for an unusable machine; never substitutes local. */
export function buildConversationEnv(envId: string, cwd: string, deps: ConversationEnvDeps): ExecutionEnv {
  if (isLocalEnvId(envId)) return (deps.local ?? defaultLocalEnv)(cwd);
  // `resolveRemoteEnvironment` is the same resolver `remote_bash` uses: unknown id or `enabled: false` throws there,
  // with the list of configured machines in the message. Deliberately outside any `catch`.
  const config = resolveRemoteEnvironment(envId);
  return withHostKeyReport(deps.pool.getRemoteExecutionEnv(config, deps.remoteCwd), envId);
}

export type HostKeyCode = 'host_key_unknown' | 'host_key_changed';

/** pi-env's messages for the two states (`ssh.js`), used when the original error object is gone (see below). */
const HOST_KEY_UNKNOWN = /host key of .+ is not trusted yet/i;
const HOST_KEY_CHANGED = /host key of .+ changed/i;

/**
 * Whether an environment failure is the host-key gate (D139), and which side of it.
 *
 * Two ways in, because the two paths do not keep the same object: file operations pass the original error through
 * `toFileError` (as `cause`), while `RemoteExecutionEnv.exec` wraps everything into `ExecutionError('unknown', …)`,
 * which loses the class and keeps only the text. So: walk the cause chain, and match the text.
 */
export function hostKeyFailure(error: unknown): HostKeyCode | undefined {
  let current: unknown = error;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth += 1) {
    if (current instanceof HostKeyUnknownError) return 'host_key_unknown';
    if (current instanceof HostKeyChangedError) return 'host_key_changed';
    const message = current instanceof Error ? current.message : typeof current === 'string' ? current : '';
    if (HOST_KEY_UNKNOWN.test(message)) return 'host_key_unknown';
    if (HOST_KEY_CHANGED.test(message)) return 'host_key_changed';
    current = (current as { cause?: unknown }).cause;
  }
  return undefined;
}

/**
 * What the model reads instead of pi-env's English sentence: the code the UI uses (`host_key_unknown`, D138), the
 * machine, and the two facts it must not guess — nothing ran, and it did not run here. The original text is kept.
 */
export function hostKeyMessage(code: HostKeyCode, envId: string, detail: string): string {
  const what = code === 'host_key_unknown' ? '主机密钥尚未确认' : '主机密钥已变化';
  return `${code}：远程机器 "${envId}" ${what}，本次没有执行命令，也没有在本机执行。请到设置页核对指纹并接受后再调用。原始信息：${detail}`;
}

function hostKeyError(code: HostKeyCode, envId: string, failure: unknown, path?: string): Error {
  const detail = failure instanceof Error ? failure.message : String(failure);
  const message = hostKeyMessage(code, envId, detail);
  const cause = failure instanceof Error ? failure : undefined;
  return path === undefined ? new ExecutionError('unknown', message, cause) : new FileError('unknown', message, path, cause);
}

/** Rewrite one settled `Result` whose failure is the host-key gate; everything else is returned untouched. */
function reportHostKeyResult(result: unknown, envId: string): unknown {
  if (typeof result !== 'object' || result === null || (result as { ok?: unknown }).ok !== false) return result;
  const failure = (result as { error?: unknown }).error;
  const code = hostKeyFailure(failure);
  if (!code) return result;
  const path = failure instanceof FileError ? failure.path : undefined;
  return { ok: false, error: hostKeyError(code, envId, failure, path) };
}

/**
 * The remote env, with one seam added: host-key failures keep their code on the way out.
 *
 * A proxy rather than one wrapper per tool, because the gate is per *connection*, not per tool: `bash`, `read`,
 * `write`, `edit`, `list_dir` and `send_file` all reach it through their environment, and a new file tool added later
 * gets the same treatment without another edit. It only rewrites `ok: false` results and throws that are already
 * failures — it never turns a failure into a success, and never touches a successful call.
 */
export function withHostKeyReport(env: ExecutionEnv, envId: string): ExecutionEnv {
  return new Proxy(env, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      // Only operations are wrapped. Identity (`id`, `cwd`), symbols and `constructor` pass through untouched, and so
      // does `cleanup`: it answers `void`, so there is no `Result` to carry a code, and a host-key failure while
      // shutting down is a shutdown detail, not something the model has to see. `then` stays unwrapped so the environment
      // never looks like a thenable.
      if (typeof property !== 'string' || typeof value !== 'function') return value;
      if (property === 'constructor' || property === 'then' || property === 'cleanup') return value;
      return async (...args: unknown[]) => {
        try {
          return reportHostKeyResult(await (value as (...inner: unknown[]) => Promise<unknown>).apply(target, args), envId);
        } catch (error) {
          const code = hostKeyFailure(error);
          if (!code) throw error;
          return { ok: false, error: hostKeyError(code, envId, error) };
        }
      };
    },
  }) as ExecutionEnv;
}
