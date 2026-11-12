import { createBashTool } from '@earendil-works/pi-durable/tools';
import { defineExtension } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';

/**
 * Upstream's own timeout failure, `Command timed out after 600 seconds`, thrown from `runCommand()` when the
 * environment answers `timeout`. It carries no context (not even which limit applied), so the wrapper keeps only the
 * fact and replaces the text.
 */
const UPSTREAM_TIMEOUT = /timed out after [\d.]+ seconds?/i;

/**
 * `bash` runs in the conversation's working directory; dangerous commands are gated by `security`.
 *
 * Two things the upstream tool does not do, both from docs/archive/refactor/05-remote-env.md §3.3 (R-a, decision C5-3):
 * a call without `timeout` gets `tools.bashTimeoutSec` (default 600s) instead of waiting forever, and a timeout reads
 * as「超时 600s，已终止进程组」rather than the bare abort text. `execute` is the only seam upstream offers
 * (`BashToolOptions` has `commandPrefix`/`prepare` and no timeout), so the default is filled in on the way in.
 *
 * The process group itself is already killed upstream (`NodeExecutionEnv`: spawn detached, then
 * `process.kill(-pid, 'SIGKILL')`); the text just says so instead of leaving the model to wonder.
 *
 * 文字（description 与两个参数的说明）换成中文短句（T-f 段 2，D215）：`...base` 把上游的 name / schema / 执行
 * 原样带过来，这里只覆盖 `description` 与 `parameters` 的注解，`open: true` 等校验关键字逐字保留。
 */
export function createShellBashTool(services?: Pick<PluginServices, 'botIdOf'>) {
  const base = createBashTool();
  return {
    ...base,
    description:
      '在当前工作目录跑一条 shell 命令，返回合并后的 stdout 与 stderr；输出只留最后 2000 行 / 50KB，全文另存临时文件。'
      + '改文件不要用它，用 edit。',
    parameters: obj(
      {
        command: str({ description: '要执行的 shell 命令。' }),
        timeout: opt(num({ description: '超时秒数，省略用设置里的默认值（600 秒）。' })),
      },
      { open: true },
    ),
    async execute(
      args: Parameters<typeof base.execute>[0],
      api: Parameters<typeof base.execute>[1],
      context: Parameters<typeof base.execute>[2],
    ) {
      // The model's own `timeout` always wins; the setting only fills a hole.
      const seconds = args.timeout ?? defaultBashTimeoutSec(services, conversationKey(api.conversationId));
      try {
        return await base.execute({ ...args, timeout: seconds }, api, context);
      } catch (error) {
        if (error instanceof Error && UPSTREAM_TIMEOUT.test(error.message)) throw new Error(timeoutText(seconds));
        // An abort (the task was cancelled) and a broken environment keep upstream's wording, which is accurate there.
        throw error;
      }
    },
  };
}

export function createShellPlugin(services?: Pick<PluginServices, 'botIdOf'>) {
  return defineExtension({ name: 'shell', tools: [createShellBashTool(services)] });
}
