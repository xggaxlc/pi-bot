import fs from 'node:fs';
import path from 'node:path';
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS } from '../config.js';
import { closeCodemodeSandbox } from '../plugins/codemode.js';
import { buildExtensions } from '../plugins/index.js';
import { closeAllAcpClients } from './acp-manager.js';
import { closeAllMcpClients, initMcp } from './mcp-manager.js';
import {
  acquirePlatformLock,
  buildExtensionConversationContext,
  collectReservedToolNames,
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
import { createLogger } from '../log.js';

const log = createLogger('platform');
const ctx = BACKGROUND_CONTEXT;

/**
 * Platform 的启动 / 停止流程（从 platform.ts 拆出，启动顺序不变）。
 * 这些步骤要读写 Platform 的私有字段；类的私有成员只在类体内可见，所以这里经一个宽松视图访问，
 * 对外仍只通过 `Platform.start()` / `Platform.stop()` 调用。
 */
type PlatformInternals = Record<string, any>;

/**
 * One-time idempotent carryover of legacy v1 `perf-metrics` state from `extensions.db` to `kernel-plugins.db`
 * after migrating the built-in plugin from `extensions/perf-metrics/` to `kernel-plugins/perf-metrics/`.
 */
export function migrateLegacyPerfMetricsState(
  extensionHost: {
    readonly extensionsDir: string;
    readonly db: { getRegistry(id: string): { enabled: boolean; scope: any; config: Record<string, unknown> } | undefined };
  },
  kernel: {
    readonly db: {
      getRegistry(id: string): unknown;
      upsertRegistry(input: { pluginId: string; enabled?: boolean; scope?: any; config?: Record<string, unknown> }): unknown;
    };
  },
): boolean {
  if (kernel.db.getRegistry('perf-metrics')) return false;
  const legacy = extensionHost.db.getRegistry('perf-metrics');
  if (!legacy) return false;
  if (fs.existsSync(path.join(extensionHost.extensionsDir, 'perf-metrics', 'manifest.json'))) {
    return false;
  }
  kernel.db.upsertRegistry({
    pluginId: 'perf-metrics',
    enabled: legacy.enabled,
    scope: legacy.scope,
    config: legacy.config,
  });
  return true;
}

export async function startPlatform(platform: Platform): Promise<void> {
  const p = platform as unknown as PlatformInternals;
  p.runtimeLock = await acquirePlatformLock();
  bootWorkItems(p.db.db, { dataDir: PATHS.data, log: (line) => log.info(line) });
  await p.models.init();
  p.extensions = buildExtensions(p.buildServices());
  p.services = p.buildServices();
  await initMcp();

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

  p.storage = await openNodeSqliteStorage(PATHS.runtimeDb);
  p.harness = await openPlatformHarness(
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
  );
  p.threads = createPlatformThreads({
    harness: p.harness,
    store: p.store,
    memory: p.memory,
    extensions: p.extensions,
    models: p.models,
    db: p.db,
    userExtensions: {
      runtimeExtensionsForBot: (botId: string) => [
        ...p.extensionHost.runtimeExtensionsForBot(botId),
        ...p.kernel.harness.runtimeExtensionsForBot(botId),
      ],
      runtimeExtensionsForThread: (bot, thread) => p.kernel.harness.runtimeExtensionsForThread(bot, thread),
      renderFrozenPromptForBot: (botId: string) => {
        const extPrompt = p.extensionHost.renderFrozenPromptForBot(botId);
        const kernelPrompt = p.kernel.harness.renderFrozenPromptForBot(botId, p.store.getBot(botId));
        return [extPrompt, kernelPrompt].filter((part) => part.length > 0).join('\n');
      },
    },
  });
  // Prime ThreadService.botIds from bot.db before resuming durable tasks so commit observer resolves botId immediately.
  await p.threads.threads();
  await p.extensionHost.start({
    registry: p.registry,
    harness: () => p.harness,
    botIdOf: (conversationId: string) => p.threads.botIdOf(conversationId),
    botExists: (botId: string) => Boolean(p.store.getBot(botId)),
    whoIs: (conversationId: string) => p.whoIs(conversationId),
    conversationContextOf: (conversationId: string) =>
      buildExtensionConversationContext(
        { harness: p.harness, store: p.store, db: p.db, threads: p.threads },
        conversationId,
        ctx,
      ),
  });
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
    feishu: { service: p.feishu, link: p.feishuLink },
    webhooks: p.webhooks,
    browserExt: p.browserExt,
  });
  p.kernel.bindHarnessRuntime({
    registry: p.registry,
    reservedToolNames: collectReservedToolNames(p.extensions),
  });
  p.kernel.bindPluginServices(p.services);
  p.kernel.channels.bindRuntime({
    store: p.store,
    ensureDmThread: (botId: string) => p.ensureDmThread(botId),
    sendNative: async (input: import('../kernel/channel-service.js').KernelChannelNativeSendInput) => {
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
    sendAcp: async (input: import('../kernel/channel-service.js').KernelChannelAcpSendInput) => {
      await p.conversations.deliverAcpWebhookBatch({
        conversation: input.conversation,
        conversationId: input.conversationId,
        bot: input.bot,
        modelPrompt: input.modelPrompt,
        displayText: input.displayText,
        deferredEntry: {
          kind: input.deferredEntry.kind,
          requestId: input.deferredEntry.requestId,
          data: {
            ...input.deferredEntry.data,
            batchId: input.deferredEntry.requestId,
          } as unknown as import('@earendil-works/chord/json').JsonValue,
        },
      });
    },
    isEnabledForBot: (pluginId: string, botId: string) => p.kernel.isEnabledForBot(pluginId, botId),
  });
  // Carry over legacy v1 perf-metrics settings once before booting kernel plugins.
  if (migrateLegacyPerfMetricsState(p.extensionHost, p.kernel)) {
    log.info('migrated legacy perf-metrics settings from extensions.db to kernel-plugins.db');
  }
  // Start kernel plugins BEFORE harness.resume() so durable tasks registered by plugins are known on resume.
  await p.kernel.start();
  p.conversations.startCommitObserver();
  // Reconcile pre-boot orphans before harness.resume() so resumed/new jobs aren't marked interrupted.
  await p.backgroundJobs.reconcileStaleOnBoot();
  // Queued group messages of a replaced or lost binding are withdrawn before the harness could run them.
  await p.feishu.dropStaleOnBoot();
  p.harness.resume();
  await runBootRepairs({
    threads: p.threads,
    db: p.db,
    memory: p.memory,
    memoryDb: p.memoryDb,
    migrateLegacyConfig: () => p.migrations.migrateLegacyConfig(),
    migrateLegacyTeamsDir: () => p.migrations.migrateLegacyTeamsDir(),
    migrateLegacyWorkspaces: () => p.migrations.migrateLegacyWorkspacesToHome(),
    reindexThreads: () => p.reindexThreads(),
  });
  await p.collab.reconcileBoardTasks();
  await p.collab.reconcileSubagentRuns();
  await p.scheduler.reconcileScheduledTasks();
  await p.followUps.reconcileFollowUps();
  await p.conversations.recoverAcpPendingWakes();
  await p.swarms.reconcileOnBoot();
  await p.backgroundJobs.deliverBootInterruptions();
  await p.applyRetention();
  p.scheduler.start();
  p.webhooks.start();
  // After ACP wakes were recovered and before HTTP listens; reads one table and returns when nothing is bound.
  await p.feishu.start();
  p.feishuLink.start();
  // 升级首启的最后一道保险：这里抛出去就是「不 listen、`/health` 挂」。对账内部已逐行兜住，
  // 外面再包一层，保证任何异常都只是日志 + 下次启动重试，绝不影响启动。
  try {
    await p.workRuntime.reconcileLegacyReceipts();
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
  await p.webhooks.stop();
  p.feishuRegistrations.stop();
  await p.feishuLink.stop();
  await p.feishu.stop();
  p.workRuntime.stopClocks();
  p.uploads.stop();
  await p.conversations.stopAcpForShutdown();
  p.conversations.stopCommitObserver();
  for (const subscription of p.subscriptions.values()) subscription.stop();
  p.subscriptions.clear();
  p.live.clearContextTokens();
  // Bounded 10s flush (`PI_BOT_INDEX_STOP_FLUSH_MS`): leftovers stay queued & un-watermarked for next boot.
  try { p.live.flushIndexNow(); } catch (error) { log.warn('flush index on stop failed', error); }
  try { await p.kernel.stop(); } catch (error) { log.warn('kernel stop failed', error); }
  try { await p.extensionHost.stop(); } catch (error) { log.warn('extension host stop failed', error); }
  try { await p.harness?.close(ctx); await p.storage?.close(ctx); } catch (error) { log.warn('shutdown error', error); }
  p.db.close();
  p.memoryDb.close();
  await closeAllMcpClients();
  await closeAllAcpClients();
  await closeCodemodeSandbox(p.extensions?.get('codemode'));
  p.runtimeLock?.release();
}
