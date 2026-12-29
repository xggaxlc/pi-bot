import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import { PATHS } from '../../../config.js';
import { createLogger } from '../../../log.js';
import { matchAcpModel, pinnedAcpModelName, type AcpModelPin } from '../../../contracts/acp-model-identity.js';
import type { AcpBridgeSessionKind } from '../../acp-platform-bridge.js';
import type {
  ActiveDirectConversation,
  DirectTurnResult,
  DirectTurnSettlement,
  PendingDirectMessage,
} from './types.js';
import { AppThread } from '../../../domain/docs.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { isPathInside, resolveCanonicalPath } from '../../../domain/path-normalize.js';
import {
  isAssignmentSession,
  isRoutineWorkerSession,
  isSubagentSession,
  isSwarmCoordinatorSession,
  isSwarmMemberSession,
  sessionTaskId,
} from '../../session-kind.js';

export const log = createLogger('acp-direct');
export const ctx = BACKGROUND_CONTEXT;
export const ABORT_WAIT_TIMEOUT_MS = 5000;

/**
 * 会话种类以**会话文档**为准（D230 / D231 / D260）：`thread.taskId` 是 `sched:` → 定时执行会话，`sa` → 分身，
 * `sw:` → Swarm 成员，`swc:` → Swarm 协调者工作会话，其他非空 → 工单会话，空 → 主对话。入队时记下的那个只是缓存，每轮开跑前重新看一次——重启后残留的
 * `running` 行、或者从别的入口（系统投递）塞进来的消息，都不会把工单 / 分身会话提权成主对话。
 */
export function sessionKindOfTaskId(taskId: string): AcpBridgeSessionKind {
  const probe = { taskId };
  if (isRoutineWorkerSession(probe)) return 'routine';
  if (isSubagentSession(probe)) return 'subagent';
  if (isSwarmMemberSession(probe)) return 'swarm';
  if (isSwarmCoordinatorSession(probe)) return 'swarm_coordinator';
  if (isAssignmentSession(probe)) return 'assignment';
  return 'dm';
}

/** 会话里新消息该用哪种身份跑：读 `app.thread` 的 `taskId`。 */
export async function sessionKindOfThread(
  harness: () => Harness,
  conversationId: string,
): Promise<{ sessionKind: AcpBridgeSessionKind; taskId?: string }> {
  const thread = await harness().snapshot(AppThread, conversationIdOf(conversationId), ctx);
  const taskId = sessionTaskId(thread).trim();
  return { sessionKind: sessionKindOfTaskId(taskId), ...(taskId ? { taskId } : {}) };
}

/** 一条排队消息自己的结算（并发入队时每條各等各的，互不串结果）。 */
export function createTurnSettlement(): DirectTurnSettlement {
  let resolve!: (result: DirectTurnResult) => void;
  const promise = new Promise<DirectTurnResult>((r) => {
    resolve = r;
  });
  const settlement: DirectTurnSettlement = {
    settled: false,
    promise,
    resolve: (result) => {
      if (settlement.settled) return;
      settlement.settled = true;
      resolve(result);
    },
  };
  return settlement;
}

/** Stable id of the turn being executed; stamped on its terminal record so readers never guess by position. */
export function turnRequestIdOf(run: ActiveDirectConversation): { turnRequestId?: string } {
  const item = run.currentItem;
  return item ? { turnRequestId: item.deferredEntry?.requestId ?? item.id } : {};
}

export function settleTurnItem(item: PendingDirectMessage, result: DirectTurnResult): void {
  item.settlement?.resolve(result);
}

/** 清空队列里的剩余消息并逐条结算为 cancelled（清队列的几个入口共用）。 */
export function dropQueuedItemsAsCancelled(
  run: ActiveDirectConversation,
  onDrop?: (item: PendingDirectMessage) => void,
): PendingDirectMessage[] {
  const dropped = run.queue.splice(0, run.queue.length);
  for (const item of dropped) {
    onDrop?.(item);
    settleTurnItem(item, { ok: false, text: '', cancelled: true });
  }
  return dropped;
}

export function realpathOrResolved(target: string): string {
  return resolveCanonicalPath(target);
}

export function isEqualOrChild(candidate: string, root: string): boolean {
  return isPathInside(root, candidate);
}

export function isProtectedSecretsCwd(targetCwd: string): boolean {
  const secretsRoot = realpathOrResolved(PATHS.secrets);
  const authPassword = realpathOrResolved(path.join(PATHS.data, 'auth.password'));
  const resolved = realpathOrResolved(targetCwd);
  return isEqualOrChild(resolved, secretsRoot) || isEqualOrChild(resolved, authPassword);
}

export function isDirectory(target: string): boolean {
  try {
    return fs.statSync(target).isDirectory();
  } catch {
    return false;
  }
}

/** 平台数据目录（`~/.pi-bot`）：Bot 配置、会话/任务库、凭据都在里面，外部智能体一律不许进。 */
export function dataRoot(): string {
  return realpathOrResolved(PATHS.data);
}

/**
 * 会话文档里是否指定了模型。分身 / swarm 成员会把继承来的占位 `'default'` 写进文档，不算指定；
 * 定时任务只在用户选了模型时才写，`'default'` 就是智能体列表里的那一项，必须照用。
 */
export function hasExplicitAcpThreadModel(
  sessionKind: AcpBridgeSessionKind,
  agentId: string,
  threadDoc?: { model?: { provider?: string; modelId?: string } },
): boolean {
  return (
    threadDoc?.model?.provider === `acp:${agentId}` &&
    typeof threadDoc.model.modelId === 'string' &&
    Boolean(threadDoc.model.modelId.trim()) &&
    (sessionKind === 'routine' || threadDoc.model.modelId.trim() !== 'default')
  );
}

/**
 * 解析本轮 ACP 执行使用的模型与思考等级：
 * - `subagent`、`swarm` 成员与 `routine` 定时执行会话优先读取 `app.thread` 里的覆写（见 `hasExplicitAcpThreadModel`）；
 * - 若目标模型探测到的 `thinkingLevels` 显式为空数组（不支持思考等级），不回退到 Bot 的 `acpThinkingLevel`。
 */
export function resolveTurnAcpModelAndThinking(params: {
  sessionKind: AcpBridgeSessionKind;
  agentId: string;
  bot: { acpModel?: string; acpModelPin?: AcpModelPin; acpThinkingLevel?: string };
  threadDoc?: { model?: { provider?: string; modelId?: string }; modelName?: string; thinkingLevel?: string };
  acpStatus?: {
    models?: ReadonlyArray<{ id: string; name?: string; thinkingLevels?: ReadonlyArray<unknown> }>;
    defaultModel?: string;
    initialModel?: string;
    defaultThinkingLevel?: string;
  };
}): {
  acpModel?: string;
  acpModelName?: string;
  acpThinkingLevel?: string;
  noThinkingSupported: boolean;
} {
  const { sessionKind, agentId, bot, threadDoc, acpStatus } = params;
  const useThreadOverride =
    sessionKind === 'subagent' || sessionKind === 'swarm' || sessionKind === 'routine';
  const threadModelId =
    useThreadOverride && hasExplicitAcpThreadModel(sessionKind, agentId, threadDoc)
      ? threadDoc!.model!.modelId!.trim()
      : undefined;
  const threadThinking =
    useThreadOverride &&
    (!threadDoc?.model?.provider || threadDoc.model.provider === `acp:${agentId}`) &&
    typeof threadDoc?.thinkingLevel === 'string' &&
    threadDoc.thinkingLevel.trim()
      ? threadDoc.thinkingLevel.trim()
      : undefined;
  const threadModelName =
    threadModelId && typeof threadDoc?.modelName === 'string' && threadDoc.modelName.trim()
      ? threadDoc.modelName.trim()
      : undefined;
  const routineFallbackModel =
    sessionKind === 'routine'
      ? acpStatus?.defaultModel?.trim() || acpStatus?.initialModel?.trim() || undefined
      : undefined;
  const routineFallbackThinking =
    sessionKind === 'routine'
      ? acpStatus?.defaultThinkingLevel?.trim() || undefined
      : undefined;
  const acpModel = useThreadOverride
    ? (threadModelId ?? bot.acpModel ?? routineFallbackModel)
    : bot.acpModel;
  // 会话单独指定的模型不归 Bot 的绑定管：用覆写时记下的名字（旧文档没有则只按 id）。
  const acpModelName = threadModelId
    ? threadModelName
    : pinnedAcpModelName({ acpAgentId: agentId, acpModel, acpModelPin: bot.acpModelPin });
  const targetModelId = acpModel && matchAcpModel(acpStatus?.models ?? [], acpModel, acpModelName)?.id;
  const targetModelMeta = targetModelId ? acpStatus?.models?.find((m) => m.id === targetModelId) : undefined;
  const noThinkingSupported =
    useThreadOverride &&
    Array.isArray(targetModelMeta?.thinkingLevels) &&
    targetModelMeta.thinkingLevels.length === 0;
  const acpThinkingLevel =
    useThreadOverride
      ? (noThinkingSupported ? undefined : (threadThinking ?? bot.acpThinkingLevel ?? routineFallbackThinking))
      : bot.acpThinkingLevel;
  return {
    acpModel,
    ...(acpModelName ? { acpModelName } : {}),
    acpThinkingLevel,
    noThinkingSupported,
  };
}
