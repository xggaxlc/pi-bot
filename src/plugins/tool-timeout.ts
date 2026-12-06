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

/**
 * What the model reads instead of the bare abort text: which limit hit, and that the whole process group is gone
 * (so "a child may still be running" is not a question it has to ask). `scope` names the machine for `remote_bash`.
 */
export function timeoutText(seconds: number, scope?: string): string {
  const prefix = scope === undefined ? '' : `[${scope}] `;
  return `${prefix}超时 ${seconds}s，已终止进程组（命令及其子进程一起被杀）。需要更长时间请显式传 timeout 参数。`;
}
