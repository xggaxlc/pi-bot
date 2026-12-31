import { AppThread, AppTodos } from '../../../domain/docs.js';
import { formatTodoReminder, normalizeTodoItems } from '../../todos.js';
import { conversationIdOf } from '../../../domain/conversation-id.js';
import { effectiveRules, hasTightenedSecurityRules, loadSecurityPolicy } from '../../../domain/security.js';
import type { AcpBridgeSessionServers } from '../../acp-platform-bridge.js';
import { buildAcpPlatformSystemPrompt } from '../../acp-platform-prompt.js';
import { AcpClientError } from '../../acp-manager.js';
import { createAcpPermissionHandler } from '../permission-gate.js';
import {
  bindExternalMcpFingerprint,
  createTurnMcpServerResolver,
  evictIfExternalMcpDrifted,
} from './mcp-servers.js';
import { backfillAcpModelPin, writeModelFallbackNote } from './model-identity.js';
import { resolveAcpBotModelAndThinking } from '../protocol-options.js';
import { classifyAcpUsage } from '../usage-normalize.js';
import {
  ctx,
  hasExplicitAcpThreadModel,
  log,
  sessionKindOfThread,
  resolveTurnAcpModelAndThinking,
  turnRequestIdOf,
} from './shared.js';
import type {
  PendingDirectMessage,
  ActiveDirectConversation,
  DirectTurnResult,
} from './types.js';
import type { AcpDirectChatRunnerState } from './internal.js';
import { AcpTurnTranscript } from './transcript.js';
import { legacyAcpPromptSectionFallback, syncRunnerAcpPromptSections } from './prompt-sections-sync.js';
import { agentAbortFailure, writePolicyDenyNote } from './policy-deny-note.js';
import { resolveWorkingDir, readStoredSessionId, persistSessionId } from './session-state.js';

const IDLE_TIMEOUT_MANAGER_MARGIN_MS = 10_000;

function notifyIdleWatchdogs(run: ActiveDirectConversation): void {
  for (const wake of run.idleWatchdogWakers) wake();
}

function touchRunActivity(run: ActiveDirectConversation): void {
  run.lastActivityAt = Date.now();
  if (run.holdCount === 0) notifyIdleWatchdogs(run);
}

function beginRunHold(run: ActiveDirectConversation): void {
  run.holdCount += 1;
  notifyIdleWatchdogs(run);
}

function endRunHold(run: ActiveDirectConversation): void {
  if (run.holdCount <= 0) return;
  run.holdCount -= 1;
  if (run.holdCount === 0) {
    run.lastActivityAt = Date.now();
    notifyIdleWatchdogs(run);
  }
}

function fallbackUsage(run: ActiveDirectConversation): { used: number; size: number } | undefined {
  return run.contextTokens !== undefined && run.contextWindow !== undefined
    ? { used: run.contextTokens, size: run.contextWindow }
    : undefined;
}

async function writeAcpReplyError(run: ActiveDirectConversation, error: string, agentId?: string): Promise<DirectTurnResult> {
  const data = { ...turnRequestIdOf(run), text: '', error, ...(agentId ? { agentId } : {}), at: Date.now() };
  await run.conversation.submit({ type: 'write', entry: { kind: 'app.acp-reply', data } }, ctx);
  return { ok: false, text: '', error };
}

export function resolveTurnWaiters(state: AcpDirectChatRunnerState, run: ActiveDirectConversation): void {
    const waiters = run.turnSettledResolvers.splice(0, run.turnSettledResolvers.length);
    for (const resolve of waiters) resolve();
  }

export async function recordCancelledNote(
    state: AcpDirectChatRunnerState,
    run: ActiveDirectConversation,
    returnText = run.partial,
  ): Promise<DirectTurnResult> {
    await run.conversation.submit(
      { type: 'write', entry: { kind: 'app.note', data: { ...turnRequestIdOf(run), turnCancelled: true, text: '已停止外部 ACP 智能体执行', level: 'warn', at: Date.now() } } },
      ctx,
    );
    return { ok: false, text: returnText, cancelled: true };
  }

export async function executeOneTurn(
    state: AcpDirectChatRunnerState,
    conversationId: string,
    run: ActiveDirectConversation,
    item: PendingDirectMessage,
    abortController: AbortController,
  ): Promise<DirectTurnResult> {
    const storedBot = state.deps.store.getBot(run.botId);
    // 每轮在 dropOwnerAcpPrefs 前按会话文档刷新身份，避免过期缓存错放工具或继承 owner 配置。
    const session = await sessionKindOfThread(state.deps.harness, conversationId).catch((error) => {
      log.warn(`reading session kind of ${conversationId} failed; using the queued one:`, error);
      return { sessionKind: run.sessionKind, ...(run.taskId ? { taskId: run.taskId } : {}) };
    });
    run.sessionKind = session.sessionKind;
    const turnTaskId = session.taskId ?? run.taskId;
    // 外部智能体可用覆写值（Swarm 成员）；平台侧仍归属原 Bot。
    // 同引擎 Swarm 成员继承主 Bot 的 acpModel/acpThinkingLevel；跨引擎（或原生成员宿主）仍清空以防模型 ID 不匹配。
    const overrideAgentId = item.agentIdOverride?.trim() || undefined;
    const dropOwnerAcpPrefs =
      overrideAgentId !== undefined && overrideAgentId !== storedBot?.acpAgentId?.trim();
    const bot =
      storedBot && dropOwnerAcpPrefs
        ? {
            ...storedBot,
            ...(overrideAgentId ? { acpAgentId: overrideAgentId } : {}),
            acpModel: undefined,
            acpThinkingLevel: undefined,
          }
        : storedBot;
    const agentId = bot?.acpAgentId?.trim();
    if (!bot || !agentId) {
      return await writeAcpReplyError(run, '该智能体未绑定有效的外部 ACP 智能体');
    }

    let cwd: string;
    let threadDoc: { cwd?: string; parentName?: string; title?: string; model?: { provider?: string; modelId?: string }; modelName?: string; thinkingLevel?: string; acpPromptSnapshots?: Record<string, string> } | undefined;
    let threadCwd: string | undefined;
    let threadParentName: string | undefined;
    let threadTitle: string | undefined;
    try {
      // 会话线程的 `cwd`（如 Swarm 成员的独立 worktree）优先于智能体配置 / Bot 工作区；边界校验与配置 cwd 同一套。
      threadDoc = await state.deps.harness()
        .snapshot(AppThread, conversationIdOf(conversationId), ctx)
        .catch(() => undefined);
      threadCwd = typeof threadDoc?.cwd === 'string' && threadDoc.cwd.trim() ? threadDoc.cwd.trim() : undefined;
      threadParentName =
        typeof threadDoc?.parentName === 'string' ? threadDoc.parentName.trim().toLowerCase() : undefined;
      threadTitle = typeof threadDoc?.title === 'string' && threadDoc.title.trim() ? threadDoc.title.trim() : undefined;
      cwd = resolveWorkingDir(state, bot, agentId, threadCwd);
    } catch (err) {
      return await writeAcpReplyError(run, err instanceof Error ? err.message : String(err), agentId);
    }

    const transcript = new AcpTurnTranscript(run, agentId, (tool) =>
      state.bridge?.consumeDispatchTaskId(conversationId, tool.toolName, tool.output, tool.inputObj),
    );
    const startedAt = Date.now();
    let firstChunkAt: number | undefined;
    const markFirstChunk = () => {
      if (firstChunkAt === undefined) firstChunkAt = Date.now();
    };
    let storedSessionId = await readStoredSessionId(state, conversationId);
    const services = state.deps.services?.();
    let bridgeServers: AcpBridgeSessionServers | undefined;
    if (state.bridge && services) {
      try {
        bridgeServers = await state.bridge.getOrCreateSessionServers({ botId: bot.id, conversationId, sessionKind: session.sessionKind, agentId });
        // 等审批的远程命令要跟着这一轮的中止一起收，不能等满 5 分钟。
        state.bridge.trackTurnAbort(conversationId, abortController.signal);
      } catch (err) {
        log.warn(`failed to start ACP platform MCP bridge for ${conversationId}:`, err);
      }
    }

    let policyDeny: { tool: string; reason?: string } | undefined;
    let approvalDenied = false;
    const rawPermissionHandler = services
      ? createAcpPermissionHandler({
          services,
          botId: bot.id,
          agentId,
          conversationId,
          cwd,
          sessionKind: session.sessionKind,
          customAcpPath: state.deps.customAcpPath,
          signal: abortController.signal,
          onPolicyDeny: (displayTool, reason) => {
            const notified = policyDeny !== undefined;
            // 以最后一次拦截为准：智能体中止前最近的那次才是原因。
            policyDeny = { tool: displayTool, ...(reason ? { reason } : {}) };
            if (!notified) return writePolicyDenyNote(run, displayTool);
          },
          onApprovalDenied: () => { approvalDenied = true; },
          onPlatformToolApproved: (tool, args, meta) => state.bridge?.recordOneShotApproval({ conversationId, botId: bot.id, agentId, approvalId: meta?.approvalId }, tool, args),
        })
      : undefined;
    const permissionHandler = rawPermissionHandler
      ? async (params: Parameters<typeof rawPermissionHandler>[0]) => {
          beginRunHold(run);
          try {
            return await rawPermissionHandler(params);
          } finally {
            endRunHold(run);
          }
        }
      : undefined;

    const acpStatus = state.manager.listStatuses?.(state.deps.customAcpPath).find((a) => a.id === agentId);
    const acpModelPin = backfillAcpModelPin(state.deps.store, bot.id, agentId, acpStatus?.models);
    const turnAcp = resolveTurnAcpModelAndThinking({ sessionKind: session.sessionKind, agentId, bot: { ...bot, acpModelPin }, threadDoc, acpStatus });
    const acpCtx = { botId: bot.id, conversationId, sessionKind: session.sessionKind, agentId };
    const pluginSync = await syncRunnerAcpPromptSections({
      harness: state.deps.harness, conversationId, context: acpCtx, seenSnapshots: threadDoc?.acpPromptSnapshots,
      legacyFallback: legacyAcpPromptSectionFallback(threadDoc),
      listSections: state.deps.listPromptSections, fallbackListSections: (c) => services?.kernelAcpTools?.listPromptSectionsForContext(c) ?? [],
    });
    const buildSystemPrompt = () =>
      buildAcpPlatformSystemPrompt({
        bot, store: state.deps.store, memory: state.deps.memory, sessionKind: session.sessionKind,
        taskId: turnTaskId, fromBotId: item.fromBotId, isWorktree: Boolean(threadCwd),
        ...(threadParentName !== undefined ? { parentName: threadParentName } : {}),
        ...(threadTitle ? { threadTitle } : {}),
        ...(pluginSync.extraSections.length > 0 ? { extraSections: pluginSync.extraSections } : {}),
        ...(session.sessionKind === 'dm' && acpStatus?.models?.length ? { acpModels: acpStatus.models } : {}),
      });
    let persistChain: Promise<void> = Promise.resolve();
    const initialAcp = resolveAcpBotModelAndThinking(
      { acpAgentId: agentId, acpModel: turnAcp.acpModel, acpThinkingLevel: turnAcp.acpThinkingLevel },
      turnAcp.noThinkingSupported && acpStatus ? { ...acpStatus, defaultThinkingLevel: undefined } : acpStatus,
    );
    run.model = initialAcp.model;
    run.thinkingLevel = initialAcp.thinkingLevel;
    const persistDiscoveredSessionId = (sid: string) => {
      if (!sid) return;
      run.activeAgentId = agentId;
      run.activeSessionId = sid;
      bindExternalMcpFingerprint(
        conversationId,
        agentId,
        sid,
        services ? { botId: bot.id, taskId: turnTaskId ?? '', audit: (entry) => services.db.audit(entry) } : undefined,
      );
      if (sid === storedSessionId) return;
      storedSessionId = sid;
      persistChain = persistChain
        .then(() => persistSessionId(state, conversationId, sid))
        .catch((err) => {
          log.warn(`persisting discovered ACP sessionId for ${conversationId} failed:`, err);
        });
    };

    const resolveTurnMcpServers = createTurnMcpServerResolver(
      run, conversationId, bridgeServers, undefined, agentId, { botSecurity: bot.security },
    );
    let todoReminder = '';
    try {
      const todosDoc = await state.deps.harness().snapshot(AppTodos, conversationIdOf(conversationId), ctx);
      todoReminder = formatTodoReminder(normalizeTodoItems(todosDoc?.items));
    } catch (todoError) {
      log.warn(`reading todos for ACP reminder in ${conversationId} failed:`, todoError);
    }
    const effectiveSecurity = effectiveRules(loadSecurityPolicy(), bot.security);
    const effectiveSecurityPreset = effectiveSecurity.preset;
    const hasTightenedRules = hasTightenedSecurityRules(effectiveSecurity.rules);
    const runWithSession = async (sessionIdToUse?: string) => {
      touchRunActivity(run);
      await evictIfExternalMcpDrifted(state.manager, conversationId, agentId, sessionIdToUse, bot.security);
      const basePrompt = sessionIdToUse ? `${pluginSync.prefix}${item.modelPrompt}` : item.modelPrompt;
      const prompt = todoReminder
        ? basePrompt.length > 0
          ? `${basePrompt}\n\n${todoReminder}`
          : todoReminder
        : basePrompt;
      return await state.manager.runPrompt({
        agentId,
        prompt,
        cwd,
        effectiveSecurityPreset,
        hasTightenedSecurityRules: hasTightenedRules,
        sessionId: sessionIdToUse,
        sessionScope: conversationId,
        onSessionId: persistDiscoveredSessionId,
        onStatusHint: (hint) => state.projector.setStatusHint(conversationId, run, hint),
        model: turnAcp.acpModel,
        ...(turnAcp.acpModelName ? { modelName: turnAcp.acpModelName } : {}),
        ...(session.sessionKind === 'routine' && hasExplicitAcpThreadModel(session.sessionKind, agentId, threadDoc) ? { strictModel: true } : {}),
        onModelResolved: (fallback) => void writeModelFallbackNote(conversationId, run, fallback),
        thinkingLevel: turnAcp.acpThinkingLevel,
        ...(item.maxWallClockSec ? { maxWallClockSec: item.maxWallClockSec } : {}),
        // 协调者 cancelOnTimeout:false 禁用 manager 空闲兜底；其余空闲模式加余量保证 runner 先判超时。
        ...(item.disableIdleWatchdog
          ? { disableIdleWatchdog: true }
          : item.idleTimeoutMs !== undefined
            ? { idleTimeoutMs: item.idleTimeoutMs + IDLE_TIMEOUT_MANAGER_MARGIN_MS }
            : {}),
        ...(!sessionIdToUse ? { systemPromptAppend: buildSystemPrompt() } : {}),
        resolveMcpServers: resolveTurnMcpServers,
        ...(permissionHandler ? { onPermissionRequest: permissionHandler } : {}),
        sessionKind: session.sessionKind,
        bindActivity: (control) => {
          let localHolds = 0;
          const wrapped = {
            touch: () => {
              touchRunActivity(run);
              control.touch();
            },
            beginHold: () => {
              localHolds += 1;
              beginRunHold(run);
              control.beginHold();
            },
            endHold: () => {
              if (localHolds > 0) {
                localHolds -= 1;
                endRunHold(run);
              }
              control.endHold();
            },
          };
          const unbindBridge = state.bridge?.trackTurnActivity(conversationId, wrapped);
          return () => {
            unbindBridge?.();
            while (localHolds > 0) {
              localHolds -= 1;
              endRunHold(run);
            }
          };
        },
        onActivity: () => {
          touchRunActivity(run);
        },
        ...(item.images && item.images.length > 0 ? { images: item.images } : {}),
        signal: abortController.signal,
        customPath: state.deps.customAcpPath,
        onUpdate: (ev) => {
          state.projector.applyUpdate(conversationId, run, ev, markFirstChunk, transcript.projectorHooks);
        },
      });
    };

    const finalizeTurnCancelled = async (usage?: { used: number; size: number }): Promise<DirectTurnResult> => {
      const cancelled = await transcript.finalizeCancelled({ startedAt, usage });
      if (cancelled) return cancelled;
      return await recordCancelledNote(state, run, transcript.fullText());
    };

    try {
      const hadStoredSession = Boolean(storedSessionId);
      let result;
      try {
        result = await runWithSession(storedSessionId);
      } catch (firstErr) {
        const canRetryFresh =
          hadStoredSession &&
          !run.cancelRequested &&
          !abortController.signal.aborted &&
          !transcript.hasProducedOutput() &&
          !run.partial &&
          !run.partialThinking &&
          run.toolOrder.length === 0 &&
          firstErr instanceof AcpClientError &&
          firstErr.code === 'runtime';
        if (!canRetryFresh) throw firstErr;
        await persistChain;
        await persistSessionId(state, conversationId, undefined);
        storedSessionId = undefined;
        run.activeSessionId = undefined;
        result = await runWithSession(undefined);
      }

      if (result.sessionId) {
        persistDiscoveredSessionId(result.sessionId);
      }
      await persistChain;
      await pluginSync.delivered();

      const reportedModel = result.model ?? turnAcp.acpModel;
      try {
        state.deps.onAcpTurnUsage?.({
          botId: bot.id,
          conversationId,
          agentId,
          sessionId: result.sessionId,
          ...(reportedModel ? { model: reportedModel } : {}),
          ...(result.tokenUsage ? { tokenUsage: result.tokenUsage } : {}),
          ...(result.tokenUsageSource ? { tokenUsageSource: result.tokenUsageSource } : {}),
          // 优先沿用上游三态与 clamp/raised/unfolded 留痕；缺失时才按 tokenUsage + issues 本地回退。
          ...(result.tokenUsageIssues?.length ? { tokenUsageIssues: result.tokenUsageIssues } : {}),
          tokenUsageStatus: result.tokenUsageStatus ?? classifyAcpUsage(result.tokenUsage, result.tokenUsageIssues),
          stopReason: result.stopReason,
        });
      } catch (usageError) {
        log.warn(`recording ACP usage for ${conversationId} failed:`, usageError);
      }

      const settledAt = Date.now();
      const durationMs = Math.max(0, settledAt - startedAt);
      const ttftMs = firstChunkAt !== undefined ? Math.max(0, firstChunkAt - startedAt) : undefined;
      const usage = result.usage ?? fallbackUsage(run);
      if (usage) {
        state.projector.recordUsage(conversationId, usage.used, usage.size);
      }
      const stopRequested = run.cancelRequested || abortController.signal.aborted;
      if (result.stopReason === 'cancelled' && !stopRequested) {
        const failure = agentAbortFailure({ policyDeny, approvalDenied, sessionKind: session.sessionKind });
        if (failure) return await transcript.finalizeAgentAbort(failure, usage);
      }
      if (result.stopReason === 'cancelled' || stopRequested) {
        return await finalizeTurnCancelled(usage);
      }
      const perTurnTokenUsage =
        result.tokenUsage &&
        (result.tokenUsageSource === 'usage_update' || result.tokenUsageSource === 'prompt_response_turn')
          ? result.tokenUsage
          : undefined;
      return await transcript.finalizeSuccess({
        result, model: reportedModel, ...(perTurnTokenUsage ? { tokenUsage: perTurnTokenUsage } : {}),
        durationMs, ttftMs, usage, settledAt,
      });
    } catch (error) {
      const isCancelled =
        run.cancelRequested ||
        abortController.signal.aborted ||
        (error instanceof AcpClientError && error.code === 'cancelled');

      if (isCancelled) {
        const usage = fallbackUsage(run);
        return await finalizeTurnCancelled(usage);
      }

      const message = error instanceof Error ? error.message : String(error);
      return await transcript.finalizeError(message, fallbackUsage(run));
    } finally {
      await persistChain;
      state.projector.setStatusHint(conversationId, run, undefined);
      run.activeSessionId = undefined;
      run.activeAgentId = undefined;
      state.bridge?.clearTurnAbort(conversationId, abortController.signal);
    }
  }
