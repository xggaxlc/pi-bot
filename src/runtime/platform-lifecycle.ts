import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS } from '../config.js';
import { closeCodemodeSandbox } from '../plugins/codemode.js';
import { buildExtensions } from '../plugins/index.js';
import {
  AcpConfigValidationError,
  findBotsBoundToAcpAgent,
  formatBoundAcpBotsError,
  isValidAcpAgentId,
} from '../domain/acp-config.js';
import {
  closeAllAcpClients,
  listAcpAgentsStatus,
  removeAcpAgent,
  upsertAcpAgent,
} from './acp-manager.js';
import { closeAllMcpClients, initMcp } from './mcp-manager.js';
import { getAcpAgentConfigRevision, runAcpAgentCommand } from './acp/agent-command-runner.js';
import {
  acquirePlatformLock,
  collectReservedToolNames,
  createBootTimer,
  createPlatformThreads,
  createPluginRegistry,
  createTaskDefinitions,
  installFollowUpTask,
  installSwarmTurnTask,
  installTaskDefinitions,
  openPlatformHarness,
  recoverFromStorageFailure,
  runBootRepairs,
} from './platform-boot.js';
import type { Platform } from './platform.js';
import { bootWorkItems } from './work-items-boot.js';
import { migrateLegacyPerfMetricsState, warnLegacyV1Extensions } from './legacy-extensions-migration.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import { entryAssistantText } from './session-probe.js';
import { createLogger } from '../log.js';

const log = createLogger('platform');
const ctx = BACKGROUND_CONTEXT;

/**
 * Platform 的启动 / 停止流程（从 platform.ts 拆出，启动顺序不变）。
 * 这些步骤要读写 Platform 的私有字段；类的私有成员只在类体内可见，所以这里经一个宽松视图访问，
 * 对外仍只通过 `Platform.start()` / `Platform.stop()` 调用。
 */
// 生命周期内部桥接有意访问 Platform 的私有成员（friend 模块），故保留宽松索引签名，不收紧成 Pick<Platform, …>。
type PlatformInternals = Record<string, any>;

export { migrateLegacyPerfMetricsState };

export async function startPlatform(platform: Platform): Promise<void> {
  const p = platform as unknown as PlatformInternals;
  const timer = createBootTimer();
  p.runtimeLock = await timer.timeAsync('lock', () => acquirePlatformLock());
  timer.time('workItems', () => bootWorkItems(p.db.db, { dataDir: PATHS.data, log: (line) => log.info(line) }));
  await timer.timeAsync('models.init', () => p.models.init());
  timer.time('extensions', () => {
    const services = p.buildServices();
    p.extensions = buildExtensions(services);
    p.services = services;
  });
  await timer.timeAsync('initMcp', () => initMcp());

  timer.time('registry', () => {
    p.registry = createPluginRegistry(p.extensions);
    const tasks = createTaskDefinitions({
      db: p.db,
      store: p.store,
      memory: p.memory,
      memoryDb: p.memoryDb,
      models: p.models,
      harness: () => p.harness,
    });
    p.memoryDistillTask = tasks.memoryDistillTask;
    p.dmDistillTask = tasks.dmDistillTask;
    p.workTask = p.workRuntime.buildWorkTask();
    installTaskDefinitions(p.registry, [
      p.memoryDistillTask,
      p.dmDistillTask,
      p.workTask,
      p.scheduler.routineTask,
      p.cardHold.task,
    ]);
    installFollowUpTask(p.registry, p.followUps.followUpTask);
    installSwarmTurnTask(p.registry, p.swarms.turnTask);
  });

  p.storage = await timer.timeAsync('openRuntimeDb', () => openNodeSqliteStorage(PATHS.runtimeDb));
  p.harness = await timer.timeAsync('openHarness', () =>
    openPlatformHarness(
      p.storage,
      {
        models: p.models,
        registry: p.registry,
        store: p.store,
        events: p.events,
        environmentsPool: p.environmentsPool,
        threads: () => p.threads,
        compactionSettings: () => p.compaction.compactionSettings(),
        decodeTiming: p.decodeTiming,
      },
      ctx,
    ),
  );
  p.threads = createPlatformThreads({
    harness: p.harness,
    store: p.store,
    memory: p.memory,
    extensions: p.extensions,
    models: p.models,
    db: p.db,
    userExtensions: {
      runtimeExtensionsForBot: (botId: string) => p.kernel.harness.runtimeExtensionsForBot(botId),
      runtimeExtensionsForThread: (bot, thread) => p.kernel.harness.runtimeExtensionsForThread(bot, thread),
      renderFrozenPromptForBot: (botId: string) => p.kernel.harness.renderFrozenPromptForBot(botId, p.store.getBot(botId)),
    },
  });
  // Prime ThreadService.botIds from bot.db before resuming durable tasks so commit observer resolves botId immediately.
  await timer.timeAsync('threads.prime', () => p.threads.threads());
  timer.time('kernel.bind', () => {
    p.kernel.bindCoreServices({
    store: p.store,
    db: p.db,
    events: p.events,
    models: p.models,
    memory: { store: p.memory, service: p.memoryService },
    approvals: p.approvals,
    conversations: p.conversations,
    work: p.work,
    collab: p.collab,
    scheduler: p.scheduler,
    followUps: p.followUps,
    swarms: p.swarms,
    browserExt: p.browserExt,
  });
  p.kernel.bindHarnessRuntime({
    registry: p.registry,
    reservedToolNames: collectReservedToolNames(p.extensions),
  });
  p.kernel.acp.bindAgents({
    getAgent: (id: string) => listAcpAgentsStatus().find((agent) => agent.id === id),
    getAgentRevision: (id: string) => getAcpAgentConfigRevision(id),
    runAgentCommand: (input: import('../kernel/services/acp-registry.js').KernelAcpRunAgentCommandInput) =>
      runAcpAgentCommand(input),
    upsertAgent: (id: string, input: import('../contracts/acp.js').AcpAgentInput) => {
      if (!isValidAcpAgentId(id)) {
        throw new AcpConfigValidationError(
          '无效的 ACP 智能体 ID，只允许英文字母、数字、点、下划线与连字符（最多 64 位）',
        );
      }
      const agent = upsertAcpAgent(id, input);
      p.markGlobal('settings');
      return agent;
    },
    removeAgent: async (id: string) => {
      const targetId = typeof id === 'string' ? id.trim() : '';
      if (!targetId) {
        throw new AcpConfigValidationError('智能体 ID 不能为空');
      }
      const boundBots = findBotsBoundToAcpAgent(p.store.listBots(), targetId);
      if (boundBots.length > 0) {
        return {
          ok: false,
          code: 'bound_by_bots',
          error: formatBoundAcpBotsError(targetId, boundBots),
          bots: boundBots,
        };
      }
      const deleted = await removeAcpAgent(targetId);
      if (deleted) p.markGlobal('settings');
      return { ok: true, deleted };
    },
  });
  p.kernel.bindPluginServices(p.services);
  p.kernel.lifecycle.bindRuntime({
    dataDir: PATHS.data,
    resetThread: (cid: string) => p.resetThread(cid),
    harness: () => p.harness,
    subscribeConversation: (cid: string) => { p.subscribe(cid); },
    refreshBeforeDispatch: (cid: string) => p.collab.refreshBeforeDispatch(cid),
    isConversationRecovering: (cid: string) => p.conversations.isRecovering(cid),
    hasActiveAcpRun: (cid: string) => p.conversations.hasActiveAcpRun(cid),
  });
  p.kernel.channels.bindRuntime({
    store: p.store,
    ensureDmThread: (botId: string) => p.ensureDmThread(botId),
    sendNative: async (input: import('../kernel/services/channel-service.js').KernelChannelNativeSendInput) => {
      await p.collab.refreshBeforeDispatch(input.conversationId);
      await input.conversation.submit(
        {
          type: 'input',
          whenBusy: input.whenBusy,
          requestId: input.requestId,
          content: input.content,
          entry: { kind: input.entry.kind, data: input.entry.data as unknown as import('@earendil-works/chord/json').JsonValue },
        },
        ctx,
      );
    },
    sendAcp: async (input: import('../kernel/services/channel-service.js').KernelChannelAcpSendInput) => {
      return p.conversations.deliverAcpKernelChannelMessage({
        conversation: input.conversation,
        conversationId: input.conversationId,
        bot: input.bot,
        modelPrompt: input.modelPrompt,
        displayText: input.displayText,
        deferredEntry: {
          kind: input.deferredEntry.kind,
          requestId: input.deferredEntry.requestId,
          data: input.deferredEntry.data as unknown as import('@earendil-works/chord/json').JsonValue,
        },
      });
    },
    enqueuePersistedAcpWake: async (input: import('../kernel/services/channel-service.js').KernelPersistedAcpWakeInput) => {
      await p.conversations.deliverAcpPersistedWake(input);
    },
    hasPersistedAcpWake: (sourceKind: string, sourceId: string) => p.db.hasAcpPendingWake(sourceKind, sourceId),
    submitNativeInput: async (input: import('../kernel/services/channel-service.js').KernelSubmitNativeInput) => {
      await p.collab.refreshBeforeDispatch(input.conversationId);
      return await input.conversation.submit(
        {
          type: 'input',
          whenBusy: input.whenBusy ?? 'followUp',
          requestId: input.requestId,
          content: input.content,
          entry: input.entry,
        },
        ctx,
      );
    },
    inspectSubmission: async (conversationId: string, requestId: string) => {
      const conv = await p.harness.conversation(conversationIdOf(conversationId), ctx);
      if (!conv) return undefined;
      const rec = await conv.commit(async (tx: import('@earendil-works/pi-durable').Tx) => tx.submissionByRequest(conv.id, requestId), ctx);
      return { conversation: conv, rec };
    },
    abortSubmission: (submissionId: import('@earendil-works/pi-durable').SubmissionId) =>
      p.harness.abortSubmission(submissionId, ctx),
    listPendingApprovals: (conversationId: string) =>
      p.db.listApprovals('pending').filter((a: { conversationId: string }) => a.conversationId === conversationId),
    extractAssistantText: entryAssistantText,
    isEnabledForBot: (pluginId: string, botId: string) => p.kernel.isEnabledForBot(pluginId, botId),
  });
  });
  // Warn if legacy v1 extensions remain on disk (never loaded or deleted), and migrate perf-metrics settings read-only.
  timer.time('legacyExt', () => {
    warnLegacyV1Extensions(PATHS.data);
    if (migrateLegacyPerfMetricsState(PATHS.data, p.kernel.db)) {
      log.info('migrated legacy perf-metrics settings from extensions.db to kernel-plugins.db');
    }
  });
  // Start kernel plugins BEFORE harness.resume() so durable tasks registered by plugins are known on resume.
  await timer.timeAsync('kernel.start', () => p.kernel.start());
  p.conversations.startCommitObserver();
  // Reconcile pre-boot orphans before harness.resume() so resumed/new jobs aren't marked interrupted.
  await timer.timeAsync('bg.reconcileStale', () => p.backgroundJobs.reconcileStaleOnBoot());
  await timer.timeAsync('kernel.beforeResume', () => p.kernel.lifecycle.runBeforeResume());
  timer.time('harness.resume', () => p.harness.resume());
  await runBootRepairs({
    threads: p.threads,
    db: p.db,
    memory: p.memory,
    memoryDb: p.memoryDb,
    migrateLegacyConfig: () => p.migrations.migrateLegacyConfig(),
    migrateLegacyTeamsDir: () => p.migrations.migrateLegacyTeamsDir(),
    migrateLegacyWorkspaces: () => p.migrations.migrateLegacyWorkspacesToHome(),
    reindexThreads: () => p.reindexThreads(),
    timer,
  });
  await timer.timeAsync('reconcileBoardTasks', () => p.collab.reconcileBoardTasks());
  await timer.timeAsync('reconcileSubagentRuns', () => p.collab.reconcileSubagentRuns());
  await timer.timeAsync('reconcileScheduledTasks', () => p.scheduler.reconcileScheduledTasks());
  await timer.timeAsync('reconcileFollowUps', () => p.followUps.reconcileFollowUps());
  await timer.timeAsync('recoverAcpPendingWakes', () => p.conversations.recoverAcpPendingWakes());
  await timer.timeAsync('swarms.reconcileOnBoot', () => p.swarms.reconcileOnBoot());
  await timer.timeAsync('bg.deliverInterruptions', () => p.backgroundJobs.deliverBootInterruptions());
  await timer.timeAsync('applyRetention', () => p.applyRetention());
  timer.time('scheduler.start', () => p.scheduler.start());
  await timer.timeAsync('kernel.runReady', () => p.kernel.lifecycle.runReady());
  // 升级首启的最后一道保险：这里抛出去就是「不 listen、`/health` 挂」。对账内部已逐行兜住，
  // 外面再包一层，保证任何异常都只是日志 + 下次启动重试，绝不影响启动。
  try {
    await timer.timeAsync('reconcileLegacyReceipts', () => p.workRuntime.reconcileLegacyReceipts());
  } catch (error) {
    log.warn('升级遗留回执对账失败，剩余行留待下次启动重试', error);
  }
  p.workRuntime.startClocks();
  p.startUploadsGc();

  p.harness.closed.then((end: { kind: string; error?: unknown }) => {
    if (end.kind !== 'failed') return;
    log.error('harness failed', end.error);
    recoverFromStorageFailure(end.error);
  });
  log.info(timer.formatSummary());
  log.info('platform ready');
}

export async function stopPlatform(platform: Platform): Promise<void> {
  const p = platform as unknown as PlatformInternals;
  p.stopping = true;
  p.reindexCancel?.();
  p.reindexCancel = undefined;
  p.eventsUnsub?.();
  p.eventsUnsub = undefined;
  p.runningConversations.clear();
  p.waitingConversations.clear();
  p.publishedBotStatuses.clear();
  await p.backgroundJobs.stopAllOnShutdown();
  p.environmentsPool.closeAll();
  p.scheduler.stop();
  p.followUps.stop();
  p.swarms.stop();
  p.workRuntime.stopClocks();
  p.uploads.stop();
  await p.kernel.lifecycle.runBeforeStop();
  await p.conversations.stopAcpForShutdown();
  p.conversations.stopCommitObserver();
  for (const subscription of p.subscriptions.values()) subscription.stop();
  p.subscriptions.clear();
  p.live.clearContextTokens();
  // Bounded 10s flush (`PI_BOT_INDEX_STOP_FLUSH_MS`): leftovers stay queued & un-watermarked for next boot.
  try { p.live.flushIndexNow(); } catch (error) { log.warn('flush index on stop failed', error); }
  try { await p.kernel.stop(); } catch (error) { log.warn('kernel stop failed', error); }
  try { await p.harness?.close(ctx); await p.storage?.close(ctx); } catch (error) { log.warn('shutdown error', error); }
  p.db.close();
  p.memoryDb.close();
  p.telemetryDb.close();
  await closeAllMcpClients();
  await closeAllAcpClients();
  await closeCodemodeSandbox(p.extensions?.get('codemode'));
  p.runtimeLock?.release();
}
