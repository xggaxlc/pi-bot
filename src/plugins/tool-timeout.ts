/**
 * The default wall-clock limit of one shell tool call (`tools.bashTimeoutSec`), shared by `bash` and `remote_bash`.
 *
 * Upstream has no default at all: `createBashTool()`'s `BashToolOptions` only takes `commandPrefix`/`prepare`, and
 * `remote_bash`'s `timeout` was optional, so a busy-spinning script waited forever — the tool call never returned,
 * the Bot's turn never ended, and nothing was reported (平台健壮性 P0#1). The tools fill the value in
 * below when the model did not pass one; an explicit `timeout` always wins.
 *
 * The failure itself is not ours to implement: `NodeExecutionEnv` spawns the shell detached and
 * `process.kill(-pid, 'SIGKILL')`s the whole process group on timeout/abort, and pi-env's daemon does the same
 * (`@earendil-works/pi-env` 的 `docs/semantics.md`, "Commands"). Only what the command itself detaches (`setsid`, `nohup &`) escapes any
 * of it — that needs a resource limit, not a timeout (C5-3, later PR).
 */
import { resolveSettings } from '../domain/settings.js';
import type { PluginServices } from '../runtime/services.js';

/** The setting that supplies the default. One string, so the two tools cannot drift apart. */
export const BASH_TIMEOUT_KEY = 'tools.bashTimeoutSec';

/**
 * Seconds to use for a call that passed no `timeout`: the calling bot's override when the conversation's bot is
 * known, else the global layer, else the spec default (600). `botIdOf` is the synchronous cache
 * `ThreadService.threads()` fills; a conversation it does not know simply inherits the global value.
 */
export function defaultBashTimeoutSec(
  services: Pick<PluginServices, 'botIdOf'> | undefined,
  conversationId: string | undefined,
): number {
  const botId = services && conversationId ? services.botIdOf(conversationId) : undefined;
  return Number(resolveSettings(botId).values[BASH_TIMEOUT_KEY]);
}

export interface TimeoutExitedInfo {
  readonly exitCode: number;
  readonly afterSeconds: number;
}

const UPSTREAM_TIMEOUT_EXITED = /The shell exited with code (-?\d+) after ([\d.]+) seconds?/i;

/** Parse upstream `pi-durable` 1.12.0+ timeout detail when the shell exited before background children closed stdio. */
export function parseUpstreamTimeoutExited(message: string): TimeoutExitedInfo | undefined {
  const match = UPSTREAM_TIMEOUT_EXITED.exec(message);
  if (!match) return undefined;
  const exitCode = Number(match[1]);
  const afterSeconds = Number(match[2]);
  if (!Number.isFinite(exitCode) || !Number.isFinite(afterSeconds)) return undefined;
  return { exitCode, afterSeconds };
}

/**
 * What the model reads instead of the bare abort text: which limit hit, and that the whole process group is gone
 * (so "a child may still be running" is not a question it has to ask). `scope` names the machine for `remote_bash`.
 */
export function timeoutText(seconds: number, scope?: string, exited?: TimeoutExitedInfo): string {
  const prefix = scope === undefined ? '' : `[${scope}] `;
  const exitedDetail =
    exited === undefined
      ? ''
      : `主 shell 已在 ${exited.afterSeconds}s 时以退出码 ${exited.exitCode} 退出，但后台子进程持续占用输出直至超时。`;
  return `${prefix}超时 ${seconds}s，已终止进程组（命令及其子进程一起被杀）。${exitedDetail}需要更长时间请显式传 timeout 参数。`;
}
