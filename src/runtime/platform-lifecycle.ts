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
import path from 'node:path';
import { channelAgent } from './channels/agent.js';
import { Channels } from './channels/service.js';

const log = createLogger('platform');
const ctx = BACKGROUND_CONTEXT;

/**
 * Platform 的启动 / 停止流程（从 platform.ts 拆出，启动顺序不变）。
 * 这些步骤要读写 Platform 的私有字段；类的私有成员只在类体内可见，所以这里经一个宽松视图访问，
 * 对外仍只通过 `Platform.start()` / `Platform.stop()` 调用。
 */
type PlatformInternals = Record<string, any>;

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
    userExtensions: p.extensionHost,
  });
  // Prime ThreadService.botIds from bot.db before resuming durable tasks so commit observer resolves botId immediately.
  await p.threads.threads();
  const channels: Channels = new Channels({
    database: path.join(PATHS.data, 'channels.db'),
    runtime: path.join(PATHS.data, 'channels-runtime.db'),
    binding: (ext, id) => platform.extensionHost.channelBinding(ext, id),
    getBot: (id) => platform.store.getBot(id),
    agent: (bot, delegated, useBotSoul) => channelAgent(channels, bot, platform.models,
      useBotSoul ? platform.store.readSoul(bot.id) : '', delegated),
    models: () => platform.models.models,
    assertModel: (model) => platform.models.assertSubscriptionAvailable(model ?? undefined),
  });
  p.channels = channels;
  await p.extensionHost.start({
    channels,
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
  if (!platform.extensionHost.isSafeMode()) {
    try { channels.start(); } catch { log.warn('External channel storage unavailable'); }
  }
  p.conversations.startCommitObserver();
  // Reconcile pre-boot orphans before harness.resume() so resumed/new jobs aren't marked interrupted.
  await p.backgroundJobs.reconcileStaleOnBoot();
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
  p.workRuntime.stopClocks();
  p.uploads.stop();
  await p.conversations.stopAcpForShutdown();
  p.conversations.stopCommitObserver();
  for (const subscription of p.subscriptions.values()) subscription.stop();
  p.subscriptions.clear();
  p.live.clearContextTokens();
  // Bounded 10s flush (`PI_BOT_INDEX_STOP_FLUSH_MS`): leftovers stay queued & un-watermarked for next boot.
  try { p.live.flushIndexNow(); } catch (error) { log.warn('flush index on stop failed', error); }
  try { await p.channels?.stop(); } catch (error) { log.warn('external channels stop failed', error); }
  try { await p.extensionHost.stop(); } catch (error) { log.warn('extension host stop failed', error); }
  try { await p.harness?.close(ctx); await p.storage?.close(ctx); } catch (error) { log.warn('shutdown error', error); }
  p.db.close();
  p.memoryDb.close();
  await closeAllMcpClients();
  await closeAllAcpClients();
  await closeCodemodeSandbox(p.extensions?.get('codemode'));
  p.runtimeLock?.release();
}
