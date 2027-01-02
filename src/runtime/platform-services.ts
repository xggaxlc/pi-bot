/**
 * 把平台内部各域服务装配成插件层的 `PluginServices`（原 `Platform.buildServices()`）。
 *
 * 从 `platform.ts` 原样搬出（映射表一行不改，接收者从 `platform.*` 换成传入的依赖接口）。
 */
import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';
import type { Context } from '@earendil-works/chord/context';
import type { Harness } from '@earendil-works/pi-durable';
import type { BotDb } from '../db.js';
import type { PluginMeta } from '../domain/plugins.js';
import { BotDeletionConflictError, type DomainStore } from '../domain/store.js';
import { AppTodos } from '../domain/docs.js';
import { createLogger } from '../log.js';
import { botDirLockers, lockedMessageForTool } from './delete-lockers/service.js';
import { prepareBotDirForDelete } from './delete-lockers/release.js';
import { resolveMemoryConfig } from '../memory/config.js';
import { readLastConsolidateBriefing } from '../memory/consolidate-state.js';
import type { MemoryDb } from '../memory/db.js';
import type { MemoryStore } from '../memory/store.js';
import type { CollabService } from './collab-service.js';
import type { EnvironmentsPool } from './environments-pool.js';
import type { EventBus } from './events.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { LiveStateView } from './live-view.js';
import type { ModelManager } from './models.js';
import type { SecretRequests } from './secret-requests.js';
import type { BackgroundJobService } from './background-jobs.js';
import type { BrowserExtRelay } from './browser-ext/relay.js';
import type { FollowUpService } from './followups.js';
import type { SwarmService } from './swarm/service.js';
import type { ApprovalInput, ApprovalWaitResult, DeferApprovalResult } from './approvals.js';
import type { PluginServices } from './services.js';
import type { ThreadIndexRow } from '../db/thread-index.js';
import type { ThreadService } from './threads.js';
import type { UsagePost } from './usage-post.js';
import type { StopAllResult, WorkService } from './work.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');
const ctx: Context = BACKGROUND_CONTEXT;

type PlatformForwardedServices = Pick<
  Required<PluginServices>,
  | 'whoIs'
  | 'assignTask'
  | 'messageTask'
  | 'continueTask'
  | 'cancelTask'
  | 'isBotDm'
  | 'updateTaskProgress'
  | 'conversationBusy'
  | 'sendBotMessage'
  | 'reportToUser'
  | 'shareWorkspace'
  | 'sendFile'
  | 'evaluateCall'
  | 'requestApproval'
  | 'searchMemory'
  | 'memoryView'
  | 'listSkills'
  | 'readSkill'
  | 'listSkillFiles'
  | 'readSkillFile'
  | 'saveSkill'
  | 'promoteSkill'
  | 'sessionRead'
  | 'lastUserMessage'
  | 'markTaskDriver'
  | 'clearTaskDriver'
  | 'allowThresholdCompaction'
  | 'initThread'
  | 'ensureDmThread'
  | 'createTaskWorkerConversation'
  | 'scheduleTaskMemoryDistill'
  | 'enqueueDmDistill'
  | 'appendJournal'
  | 'listScheduledTasks'
  | 'listScheduledTaskRuns'
  | 'createScheduledTask'
  | 'updateScheduledTask'
  | 'pauseScheduledTask'
  | 'resumeScheduledTask'
  | 'triggerScheduledTaskNow'
  | 'cancelScheduledTaskRun'
  | 'deleteScheduledTask'
>;

export interface PlatformServiceHost extends PlatformForwardedServices {
  stopAllWork(
    botId: string,
    options: { conversationId: string; reason?: string; fromOwnRun?: boolean },
  ): Promise<StopAllResult>;
  refreshMemory(conversationId: string): Promise<void>;
  liveState(conversationId: string): Promise<LiveStateView>;
  listThreads(botId?: string): Promise<ThreadIndexRow[]>;
  settleTasksOfDeletedBot(input: { botId: string; botName: string }): Promise<{ settled: number }>;
  deleteScheduledTasksForBot(botId: string): Promise<number>;
}

export interface BuildPluginServicesDeps {
  readonly platform: PlatformServiceHost;
  readonly store: DomainStore;
  readonly db: BotDb;
  readonly memory: MemoryStore;
  readonly memoryDb: MemoryDb;
  readonly events: EventBus;
  readonly environmentsPool: EnvironmentsPool;
  readonly models: ModelManager;
  readonly work: WorkService;
  readonly collab: CollabService;
  readonly usagePost: UsagePost;
  readonly secretRequests: SecretRequests;
  readonly followUps: FollowUpService;
  readonly swarms?: SwarmService;
  readonly backgroundJobs?: BackgroundJobService;
  readonly browserExt?: BrowserExtRelay;
  readonly deferApproval: (input: ApprovalInput) => Promise<DeferApprovalResult>;
  readonly waitForApprovalDecision?: (
    approvalId: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number },
  ) => Promise<ApprovalWaitResult>;
  readonly releaseApprovals?: (conversationId: string) => void;
  readonly knownPlugins?: readonly PluginMeta[];
  readonly kernelAcpTools?: import('../kernel/services/acp-registry.js').KernelAcpService;
  readonly kernelCreator?: import('../kernel/creator/creator.js').KernelPluginCreatorService;
  /** `start()` 之后才有：取值函数。 */
  threads(): ThreadService;
  /** `start()` 之后才有：取值函数。 */
  harness(): Harness;
}

export function buildPluginServices(deps: BuildPluginServicesDeps): PluginServices {
  const { platform } = deps;
  // Bot 显示名解析（扩展标签组标题用，平台注入单点）：由对话反查 botId 再取 bot 名，
  // 取不到回退 botId，再兜底线程索引；仍取不到留空由扩展回退默认组标题，不阻断命令。
  const resolveBrowserExtBotLabel = async (conversationId: string): Promise<string | undefined> => {
    try {
      const botId = deps.threads().botIdOf(conversationId);
      const byBot = (botId ? deps.store.getBot(botId)?.name : undefined) || botId || undefined;
      if (byBot) return byBot;
    } catch {
      // threads() 未就绪时走线程索引兜底
    }
    try {
      const rows = await platform.listThreads();
      const row = rows.find((r) => r.conversationId === conversationId);
      return row ? deps.store.getBot(row.botId)?.name || row.botId : undefined;
    } catch {
      return undefined;
    }
  };
  return {
    store: deps.store,
    db: deps.db,
    memory: deps.memory,
    events: deps.events,
    environmentsPool: deps.environmentsPool,
    ...(deps.kernelAcpTools ? { kernelAcpTools: deps.kernelAcpTools } : {}),
    ...(deps.kernelCreator ? { kernelCreator: deps.kernelCreator } : {}),
    ...(deps.swarms ? { swarms: deps.swarms } : {}),
    whoIs: (conversationId) => platform.whoIs(conversationId),
    botIdOf: (conversationId) => deps.threads().botIdOf(conversationId),
    // 收口返回值不给插件层用（`Promise<void>`）：闹钟 / 工单的收尾只关心「记过了」。
    recordUsage: async (conversationId) => {
      await deps.usagePost(conversationId);
    },
    assignTask: (input) => platform.assignTask(input),
    messageTask: (input) => platform.messageTask(input),
    continueTask: (input) => platform.continueTask(input),
    cancelTask: (input) => platform.cancelTask(input),
    stopAllWork: (input) =>
      platform.stopAllWork(input.botId, {
        conversationId: input.conversationId,
        reason: input.reason,
        fromOwnRun: input.fromOwnRun,
      }),
    isBotDm: (botId, conversationId) => platform.isBotDm(botId, conversationId),
    getTask: (taskId) => deps.db.getTask(taskId),
    listTasks: (filter) => deps.db.listTasks(filter),
    updateTaskProgress: (taskId, progress) => platform.updateTaskProgress(taskId, progress),
    markTaskRunning: (taskId, input) => deps.work.markRunning(taskId, input),
    markTaskSettled: (taskId, input) => deps.work.markSettled(taskId, input),
    markTaskCancelled: (taskId) => deps.work.markCancelled(taskId),
    markTaskFailed: (taskId, phase, error) => deps.work.markFailed(taskId, phase, error),
    conversationBusy: (conversationId) => platform.conversationBusy(conversationId),
    spawnSubagent: (input) => deps.collab.spawnSubagent(input),
    cancelSubagent: (input) => deps.collab.cancelSubagent(input),
    sendBotMessage: (input) => platform.sendBotMessage(input),
    reportToUser: (input) => platform.reportToUser(input),
    shareWorkspace: (input, options) => platform.shareWorkspace(input, options),
    sendFile: (input) => platform.sendFile(input),
    evaluateCall: (input) => platform.evaluateCall(input),
    requestApproval: (input) => platform.requestApproval(input),
    deferApproval: (input) => deps.deferApproval(input),
    ...(deps.waitForApprovalDecision ? { waitForApprovalDecision: deps.waitForApprovalDecision } : {}),
    ...(deps.releaseApprovals ? { releaseApprovals: deps.releaseApprovals } : {}),
    searchMemory: (input) => platform.searchMemory(input),
    memoryView: (input) => platform.memoryView(input),
    listSkills: (botId) => platform.listSkills(botId),
    readSkill: (botId, name) => platform.readSkill(botId, name),
    listSkillFiles: (botId, name) => platform.listSkillFiles(botId, name),
    readSkillFile: (botId, name, file) => platform.readSkillFile(botId, name, file),
    saveSkill: (input) => platform.saveSkill(input),
    promoteSkill: (input) => platform.promoteSkill(input),
    sessionRead: (input) => platform.sessionRead(input),
    lastUserMessage: (conversationId) => platform.lastUserMessage(conversationId),
    refreshThreadMemory: (conversationId) => platform.refreshMemory(conversationId),
    clearLoadedDeferredTools: (conversationId, names) => deps.threads().clearLoadedDeferredTools(conversationId, names),
    markTaskDriver: (conversationId, taskId) => platform.markTaskDriver(conversationId, taskId),
    clearTaskDriver: (conversationId, taskId) => platform.clearTaskDriver(conversationId, taskId),
    allowThresholdCompaction: (conversationId) => platform.allowThresholdCompaction(conversationId),
    maxTurnsOf: async (conversationId) => (await platform.liveState(conversationId)).maxTurns,
    memoryConfig: (bot) => resolveMemoryConfig(bot),
    lastConsolidateBriefing: (botId) => readLastConsolidateBriefing(deps.memoryDb, botId),
    initThread: (tx, conversationId, init) => platform.initThread(tx, conversationId, init),
    ensureDmThread: (botId) => platform.ensureDmThread(botId),
    conversationById: async (conversationId) =>
      deps.harness().conversation(conversationIdOf(conversationId), ctx),
    createTaskWorkerConversation: (input) => platform.createTaskWorkerConversation(input),
    scheduleTaskMemoryDistill: (taskId) => platform.scheduleTaskMemoryDistill(taskId),
    enqueueDmDistill: (conversationId, reason) => platform.enqueueDmDistill(conversationId, reason),
    appendJournal: (input) => platform.appendJournal(input),
    listScheduledTasks: (botId) => platform.listScheduledTasks(botId),
    listScheduledTaskRuns: (scheduleId, limit) => platform.listScheduledTaskRuns(scheduleId, limit),
    createScheduledTask: (input) => platform.createScheduledTask(input),
    updateScheduledTask: (id, patch, actorBotId) => platform.updateScheduledTask(id, patch, actorBotId),
    pauseScheduledTask: (id, actorBotId) => platform.pauseScheduledTask(id, actorBotId),
    resumeScheduledTask: (id, actorBotId) => platform.resumeScheduledTask(id, actorBotId),
    triggerScheduledTaskNow: (id, actorBotId) => platform.triggerScheduledTaskNow(id, actorBotId),
    cancelScheduledTaskRun: (id, actorBotId) => platform.cancelScheduledTaskRun(id, actorBotId),
    deleteScheduledTask: (id, actorBotId) => platform.deleteScheduledTask(id, actorBotId),
    listModels: () => deps.models.list(),
    defaultModelRef: () => deps.models.defaultModelRef(),
    knownPlugins: () => deps.knownPlugins ?? [],
    deleteBot: async (botId) => {
      const existing = deps.store.getBot(botId);
      if (!existing) return { ok: false, message: `未找到 ID 为「${botId}」的智能体。` };
      try {
        return await deps.store.withBotDeletion(existing, async () => {
          const { settled } = await platform.settleTasksOfDeletedBot({ botId, botName: existing.name });
          const deletedSchedules = await platform.deleteScheduledTasksForBot(botId);
          await deps.backgroundJobs?.stopForBot(botId, 'Bot 已删除');
          // 和 HTTP 删除同一套顺序：先把 cwd 在这个目录里的 ACP 会话关掉，再搬目录。
          await prepareBotDirForDelete(botId);
          const outcome = await botDirLockers.renameBotDir(botId, () => {
            if (!deps.store.getBot(botId)) return;
            deps.store.deleteBot(botId);
          });
          if (!outcome.ok) {
            // 工具调用没有网页的勾选框：把 pid 直接写进 message，让人看得懂该关哪个程序。
            if (outcome.kind === 'locked') return { ok: false as const, message: lockedMessageForTool(outcome) };
            throw outcome.error;
          }
          return { ok: true as const, settledTasks: settled, deletedSchedules };
        });
      } catch (error) {
        if (error instanceof BotDeletionConflictError) return { ok: false, message: error.message };
        throw error;
      }
    },
    requestSecret: (input) => deps.secretRequests.requestSecret(input),
    scheduleFollowUp: (input) => deps.followUps.scheduleFollowUp(input),
    cancelFollowUp: (input) => deps.followUps.cancelFollowUp(input),
    listFollowUps: (input) => deps.followUps.listFollowUps(input),
    snapshotTodos: (conversationId) =>
      deps.harness().snapshot(AppTodos, conversationIdOf(conversationId), ctx),
    ...(deps.backgroundJobs
      ? {
          startBackgroundJob: (input) => deps.backgroundJobs!.startJob(input),
          listBackgroundJobs: (input) => deps.backgroundJobs!.listJobs(input),
          readBackgroundJobLogs: (input) => deps.backgroundJobs!.readLogs(input),
          stopBackgroundJob: (input) => deps.backgroundJobs!.stopJob(input),
        }
      : {}),
    ...(deps.browserExt
      ? {
          browserExtCall: async (input: {
            conversationId: string;
            tool: string;
            params?: Record<string, unknown>;
            timeoutMs?: number;
          }) => {
            // 不再按调用方 bot 绑定：任意 Bot 都能用已连接资产；对话 id 作扩展侧作用域。
            const params = input.params ?? {};
            const assetId = typeof params.assetId === 'string' ? params.assetId : undefined;
            const botLabel = await resolveBrowserExtBotLabel(input.conversationId);
            return deps.browserExt!.call(input.tool, params, {
              assetId,
              scope: input.conversationId,
              botLabel,
              ...(typeof input.timeoutMs === 'number' ? { timeoutMs: input.timeoutMs } : {}),
            });
          },
          browserExtAssetVersion: (assetId: string) => deps.browserExt!.assetVersion(assetId),
        }
      : {}),
    refreshBotThreads: async (botId: string) => {
      const threads = await platform.listThreads(botId);
      for (const thread of threads) {
        try {
          await platform.refreshMemory(thread.conversationId);
        } catch (e) {
          log.warn(`refreshing memory for ${thread.conversationId} failed`, e);
        }
      }
    },
  };
}
