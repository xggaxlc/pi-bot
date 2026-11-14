import fs from 'node:fs';
import { createBashTool } from '@earendil-works/pi-durable/tools';
import { defineExtension } from '@earendil-works/pi-durable';
import { num, obj, opt, str } from '@earendil-works/pi-schema';
import {
  buildRedactionNeedles,
  collectAllSecretValuesForRedaction,
  createStreamRedactor,
  redactWithNeedles,
  resolveBotSecretsForExecution,
} from '../domain/secrets.js';
import { isLocalEnvId, resolveConversationEnvId } from '../runtime/conversation-env.js';
import { AppThread } from '../runtime/docs.js';
import { conversationKey } from '../runtime/ids.js';
import type { PluginServices } from '../runtime/services.js';
import { defaultBashTimeoutSec, timeoutText } from './tool-timeout.js';
import { renderPrompt } from '../prompts/render.js';

/**
 * Upstream's own timeout failure, `Command timed out after 600 seconds`, thrown from `runCommand()` when the
 * environment answers `timeout`. It carries no context (not even which limit applied), so the wrapper keeps only the
 * fact and replaces the text.
 */
const UPSTREAM_TIMEOUT = /timed out after [\d.]+ seconds?/i;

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

function redactSpillFiles(paths: ReadonlySet<string>, needles: readonly string[]): void {
  if (needles.length === 0 || paths.size === 0) return;
  for (const spillPath of paths) {
    try {
      if (!fs.existsSync(spillPath)) continue;
      const raw = fs.readFileSync(spillPath, 'utf8');
      const cleaned = redactWithNeedles(raw, needles);
      if (cleaned !== raw) fs.writeFileSync(spillPath, cleaned, 'utf8');
    } catch {
      // ignore remote/unreadable temp paths
    }
  }
}

async function resolveExecutionScope(
  services: (Pick<PluginServices, 'botIdOf'> & Partial<Pick<PluginServices, 'store'>>) | undefined,
  api: Parameters<ReturnType<typeof createBashTool>['execute']>[1],
  context: Parameters<ReturnType<typeof createBashTool>['execute']>[2],
): Promise<{ botId?: string; isLocal: boolean }> {
  let threadEnv: string | undefined;
  let threadBotId: string | undefined;
  const maybeSnapshot = (api as { snapshot?: unknown }).snapshot;
  if (typeof maybeSnapshot === 'function') {
    try {
      const thread = await api.snapshot(AppThread, api.conversationId, context);
      threadEnv = thread?.env;
      threadBotId = thread?.botId;
    } catch {
      // unit tests with partial mock APIs may not carry AppThread state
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
  const base = createBashTool({
    prepare: async (execution, api, context) => {
      const scope = await resolveExecutionScope(services, api, context);
      if (!scope.botId || !scope.isLocal) return;
      const { env } = resolveBotSecretsForExecution(scope.botId);
      Object.assign(execution.env, env);
    },
  });

  return {
    ...base,
    description: renderPrompt('tools/bash'),
    parameters: obj(
      {
        command: str({ description: '要执行的 bash 命令' }),
        timeout: opt(num({ description: '超时秒数；不填走默认' })),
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
      const allSecretValues = collectAllSecretValuesForRedaction();
      const needles = buildRedactionNeedles(allSecretValues);

      if (needles.length === 0) {
        try {
          return await base.execute({ ...args, timeout: seconds }, api, context);
        } catch (error) {
          if (error instanceof Error && UPSTREAM_TIMEOUT.test(error.message)) throw new Error(timeoutText(seconds));
          throw error;
        }
      }

      const spillPaths = new Set<string>();
      const streamRedactor = createStreamRedactor(needles, (chunk) => {
        api.output(chunk);
      });

      const wrappedApi = new Proxy(api, {
        get(target, prop, receiver) {
          if (prop === 'outputWindow') return undefined;
          if (prop === 'output') {
            return (chunk: string | Uint8Array) => {
              const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
              streamRedactor.push(text);
            };
          }
          if (prop === 'retainedOutput') {
            return () => {
              streamRedactor.flush();
              const retained = target.retainedOutput();
              return {
                text: redactWithNeedles(retained.text, needles),
                truncated: retained.truncated,
              };
            };
          }
          if (prop === 'diagnostic') {
            return (diag: Parameters<typeof target.diagnostic>[0]) => {
              if (diag?.code === 'full_output' && typeof diag.message === 'string') {
                const match = /^Full output:\s*(.+)$/.exec(diag.message);
                if (match?.[1]) spillPaths.add(match[1].trim());
              }
              target.diagnostic(redactValue(diag, needles));
            };
          }
          const val = Reflect.get(target, prop, receiver);
          return typeof val === 'function' ? val.bind(target) : val;
        },
      });

      try {
        const res = await base.execute({ ...args, timeout: seconds }, wrappedApi, context);
        streamRedactor.flush();
        const structured = res.structuredOutput as { fullOutputPath?: unknown } | undefined;
        if (typeof structured?.fullOutputPath === 'string' && structured.fullOutputPath) {
          spillPaths.add(structured.fullOutputPath);
        }
        redactSpillFiles(spillPaths, needles);
        return redactValue(res, needles);
      } catch (error) {
        streamRedactor.flush();
        redactSpillFiles(spillPaths, needles);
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
