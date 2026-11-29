import type { ToolExecutionResult } from '@earendil-works/pi-durable';
import type { PluginServices } from '../../runtime/services.js';

export type PlatformPluginServices = Pick<
  PluginServices,
  | 'store'
  | 'db'
  | 'whoIs'
  | 'botIdOf'
  | 'deleteBot'
  | 'refreshBotThreads'
  | 'knownPlugins'
  | 'listModels'
  | 'defaultModelRef'
  | 'recordUsage'
>;

export interface PlatformPluginsPatch {
  add?: unknown;
  remove?: unknown;
}

export interface PlatformToolArgs {
  action?: string;
  id?: string;
  name?: string;
  title?: string;
  template?: string;
  soul?: string;
  group?: string;
  workspace?: string;
  model?: string;
  fallbackModel?: string;
  thinkingLevel?: string;
  defaultEnv?: string;
  maxDepth?: number;
  plugins?: PlatformPluginsPatch;
  pinned?: boolean;
  path?: string;
  description?: string;
  copyMemory?: boolean;
  copySkills?: boolean;
}

export interface ActionContext {
  services: PlatformPluginServices;
  callerBotId?: string;
  hasConversationId: boolean;
  conversationId?: string | null;
  taskId?: string | null;
}

export type Validation<T> = { ok: true; value: T } | { ok: false; error: string };
export type ActionHandler = (args: PlatformToolArgs, ctx: ActionContext) => Promise<ToolExecutionResult<any>>;

export function toolOk(text: string, details?: Record<string, unknown>): ToolExecutionResult<any> {
  return {
    output: [{ type: 'text' as const, text }],
    ...(details ? { details } : {}),
  };
}

export function toolError(text: string): ToolExecutionResult<any> {
  return {
    output: [{ type: 'text' as const, text }],
    isError: true,
  };
}

export function recordPlatformAudit(
  ctx: ActionContext,
  entry: {
    action: string;
    target: string;
    result?: string;
    detail?: string;
  },
): void {
  try {
    const actor = ctx.callerBotId ?? 'unknown';
    const result = entry.result ?? 'success';
    const detail = entry.detail
      ? `actor=${actor} action=${entry.action} target=${entry.target} result=${result} ${entry.detail}`
      : `actor=${actor} action=${entry.action} target=${entry.target} result=${result}`;

    ctx.services.db?.audit?.({
      botId: actor,
      conversationId: ctx.conversationId ?? null,
      taskId: ctx.taskId ?? null,
      tool: 'platform',
      capability: 'platform.write',
      decision: 'allow',
      detail,
    });
  } catch {
    // 审计日志写入异常不阻断业务逻辑
  }
}

export async function resolveCallerBotId(
  services: PlatformPluginServices,
  conversationId: unknown,
): Promise<string | undefined> {
  if (conversationId === undefined || conversationId === null) return undefined;
  const cid = String(conversationId).trim();
  if (!cid) return undefined;
  const cached = services.botIdOf?.(cid);
  if (cached) return cached;
  try {
    const { bot } = await services.whoIs(cid);
    return bot.id;
  } catch {
    return undefined;
  }
}
