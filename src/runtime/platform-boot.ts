/**
 * `Platform.start()` 的几段编排：拿 runtime 锁、装注册表与任务定义、开 harness、建线程目录、启动修复，
 * 以及存储坏掉之后的自重启。
 *
 * 从 `platform.ts` 原样搬出（每段的语句与顺序不变，接收者从 `this.*` 换成参数）。**顺序本身仍写在
 * `Platform.start()` 里**：那一串调用的先后是硬约束（锁 → 启动闸门 → 模型 → 插件 → 注册表 → harness → 线程 →
 * 修复 → 对账 → 钟），放在一处读得到；这里每个函数只负责其中一段，彼此不互相调用。
 */
import path from 'node:path';
import type { Context } from '@earendil-works/chord/context';
import { Harness, createRegistry } from '@earendil-works/pi-durable';
import type { EnvTarget, Extension } from '@earendil-works/pi-durable';
import type { openNodeSqliteStorage } from '@earendil-works/pi-durable/storage/sqlite/node';
import { PATHS } from '../config.js';
import type { BotDb } from '../db.js';
import { FEISHU_SEND_EXTENSION } from '../domain/feishu-send.js';
import type { BotConfig } from '../domain/types.js';
import type { DomainStore } from '../domain/store.js';
import { executionConversationId, type ThreadKind } from '../domain/types.js';
import { createLogger } from '../log.js';
import { createDmDistillTask, createMemoryDistillTask } from '../memory/distill.js';
import type { MemoryDb } from '../memory/db.js';
import type { MemoryStore } from '../memory/store.js';
import { ROUTINE_WORKER_EXTENSION } from './routine-outcome.js';
import { SWARM_COORDINATOR_EXTENSION, SWARM_WORKER_EXTENSION } from './threads/extensions.js';
import { PLUGIN_META } from '../plugins/index.js';
import { buildConversationEnv, isLocalEnvId, resolveConversationEnvId } from './conversation-env.js';
import { AppThread, type ThreadDoc } from '../domain/docs.js';
import type { EnvironmentsPool } from './environments-pool.js';
import type { EventBus } from './events.js';
import type { ExtensionConversationContext } from './extension-host.js';
import { conversationIdOf } from '../domain/conversation-id.js';
import type { ModelManager } from './models.js';
import {
  acquireRuntimeLock,
  isStorageFailure,
  markSelfRestart,
  markServiceProcess,
  recentSelfRestart,
} from './runtime-lock.js';
import type { RuntimeLock } from './runtime-lock.js';
import { type DecodeTimingStore, wrapModelsWithDecodeTiming } from './stream-timing.js';
import type { DistillModelUsageReport } from '../memory/distill.js';
import { recordDirectModelCallUsage } from './usage-post.js';
import { threadIndexBotId } from '../db/thread-index.js';
import { KNOWN_PLATFORM_TOOL_NAMES } from './acp/tool-mapping.js';
import { ThreadService } from './threads.js';

const log = createLogger('platform');

/** Pid file for the single owner of `runtime.db` (see `runtime-lock.ts`). */
const RUNTIME_LOCK = path.join(PATHS.data, '.runtime.lock');
/** Timestamp of the last self-restart, so a permanently failing storage does not become a restart storm. */
const RESTART_GUARD = path.join(PATHS.data, '.runtime-restart');

/**
 * Before anything opens `runtime.db`: a SIGTERMed predecessor can still be inside a model call and commit
 * minutes later, and pi-durable would never notice the id space moved under it (D63, D65).
 */
export async function acquirePlatformLock(): Promise<RuntimeLock> {
  const lock = await acquireRuntimeLock({
    file: RUNTIME_LOCK,
    onWait: (owner, waitedMs) => {
      if (Math.floor(waitedMs / 1000) % 15 === 0) {
        log.warn(`waiting ${Math.round(waitedMs / 1000)}s for pid ${owner} to release runtime.db`);
      }
    },
  });
  // 从这一刻起本进程就是「服务」：子孙（bash 工具、脱钩的升级进程、定时运维脚本）都继承这个值。
  // `stopDaemon` 靠它判断「对服务 pid 用 taskkill /T 会连自己一起结束」，改成只按 pid 杀（见 `cli/daemon.ts`）。
  markServiceProcess();
  return lock;
}

/** The harness registry with every enabled plugin extension installed, in `PLUGIN_META` order. */
export function createPluginRegistry(extensions: Map<string, Extension>): ReturnType<typeof createRegistry> {
  const registry = createRegistry();
  for (const meta of PLUGIN_META) {
    const extension = extensions.get(meta.id);
    if (extension) registry.install(extension);
  }
  // D220：定时执行会话专用的收尾扩展。装进注册表（会话的 `pi.agent` 按名字解析扩展），但不在 `PLUGIN_META` 里，
  // 所以默认选择里没有它；只有 `sched:` 会话的 `agentChangeFor` 把它加进去。
  const routineWorker = extensions.get(ROUTINE_WORKER_EXTENSION);
  if (routineWorker) registry.install(routineWorker);
  // 不在 `PLUGIN_META` 里（不是可开关的插件）：只挂到 `sw:` Swarm 成员会话上。
  const swarmWorker = extensions.get(SWARM_WORKER_EXTENSION);
  if (swarmWorker) registry.install(swarmWorker);
  // 不在 `PLUGIN_META` 里（不是可开关的插件）：只挂到 `swc:` Swarm 协调者工作会话上。
  const swarmCoordinator = extensions.get(SWARM_COORDINATOR_EXTENSION);
  if (swarmCoordinator) registry.install(swarmCoordinator);
  // Not in `PLUGIN_META`: only on conversations of a bot bound to a Feishu group (`extensionsForThread`).
  const feishuSend = extensions.get(FEISHU_SEND_EXTENSION);
  if (feishuSend) registry.install(feishuSend);
  return registry;
}

/** Collect every built-in extension tool name + known ACP platform tool name so kernel plugins cannot shadow them. */
export function collectReservedToolNames(extensions: Map<string, Extension>): Set<string> {
  const reserved = new Set<string>(KNOWN_PLATFORM_TOOL_NAMES);
  for (const ext of extensions.values()) {
    for (const tool of ext.tools ?? []) {
      if (tool.name) reserved.add(tool.name);
    }
  }
  return reserved;
}

/** The task definitions `Platform` owns besides `app.work` and `app.routine` (distill tasks). */
export function createTaskDefinitions(deps: {
  db: BotDb;
  store: DomainStore;
  memory: MemoryStore;
  memoryDb: MemoryDb;
  models: ModelManager;
  harness: () => Harness;
  onModelUsage?: (report: DistillModelUsageReport) => void;
}) {
  const distillDeps = {
    db: deps.db,
    store: deps.store,
    memory: deps.memory,
    memoryDb: deps.memoryDb,
    models: deps.models,
    harness: deps.harness,
    onModelUsage: deps.onModelUsage ?? ((report) => recordDirectModelCallUsage({ db: deps.db }, report)),
  };
  return {
    memoryDistillTask: createMemoryDistillTask({ ...distillDeps }),
    dmDistillTask: createDmDistillTask({ ...distillDeps }),
  };
}

/**
 * Install every active task definition (`app.work`, `app.routine`, and distill tasks) as one extension.
 * `app.routine` (S-d) must be registered too: one per enabled schedule, long `sleeping`; without a definition a
 * `createTask` lands in `blocked`.
 */
export function installTaskDefinitions(registry: ReturnType<typeof createRegistry>, tasks: readonly unknown[]): void {
  // SAFETY: an extension with only `tasks` is a valid Extension; the cast only satisfies the tool generic.
  const assignmentExtension = {
    name: 'assignments',
    tasks,
  } as unknown as Extension;
  registry.install(assignmentExtension);
}

/** Install the durable follow-up timer task definition (`app.followup`) as its own extension. */
export function installFollowUpTask(registry: ReturnType<typeof createRegistry>, task: unknown): void {
  const extension = {
    name: 'followup-tasks',
    tasks: [task],
  } as unknown as Extension;
  registry.install(extension);
}

export function installSwarmTurnTask(registry: ReturnType<typeof createRegistry>, task: unknown): void {
  const extension = {
    name: 'swarm-tasks',
    tasks: [task],
  } as unknown as Extension;
  registry.install(extension);
}

/**
 * The conversation's `app.thread` document, or `undefined` when the read itself fails.
 *
 * The `catch` is only about a storage read: it loses the thread's identity and its machine override, and the caller
 * then falls to the bot's `defaultEnv` and then `local` — the documented default. It is **not** a fallback for a
 * machine that cannot be reached: that decision happens in `buildConversationEnv` and has no `catch` above it.
 */
async function readThreadDocFor(target: EnvTarget, context: Context) {
  try {
    return await target.read.snapshot(AppThread, target.conversationId, context);
  } catch (error) {
    log.warn(`reading app.thread for ${String(target.conversationId)} failed; using the bot default machine`, error);
    return undefined;
  }
}

/** Open the harness on `runtime.db` with the platform's models, registry, machine resolver and policies. */
export async function openPlatformHarness(
  storage: Awaited<ReturnType<typeof openNodeSqliteStorage>>,
  deps: {
    models: ModelManager;
    registry: ReturnType<typeof createRegistry>;
    store: DomainStore;
    events: EventBus;
    environmentsPool: EnvironmentsPool;
    /** Not built yet while the harness opens; read at call time. */
    threads: () => ThreadService | undefined;
    compactionSettings: () => ReturnType<import('./compaction-gate.js').CompactionGate['compactionSettings']>;
    decodeTiming?: DecodeTimingStore;
  },
  ctx: Context,
): Promise<Harness> {
  return await Harness.open(
    storage,
    {
      models: deps.decodeTiming
        ? () => wrapModelsWithDecodeTiming(deps.models.models, deps.decodeTiming!)
        : () => deps.models.models,
      registry: deps.registry,
      env: async (target, context) => {
        // One document read answers both questions: whose conversation it is, and which machine it runs on (R-d).
        // The cache above is still the first source for the bot, because it is the one `threads()` keeps warm.
        const threadDoc = await readThreadDocFor(target, context);
        let botId = deps.threads()?.botIdOf(String(target.conversationId));
        if (!botId) botId = typeof threadDoc?.botId === 'string' ? threadDoc.botId : undefined;
        const envId = resolveConversationEnvId(threadDoc?.env, botId ? deps.store.getBot(botId)?.defaultEnv : undefined);
        // Deliberately no try/catch from here on: an unknown / disabled machine, an unconfirmed host key or a dropped
        // SSH connection must fail the call where it happens. Wrapping it and answering `NodeExecutionEnv` would run
        // the command on this server while the model believes it ran on the other one (D169).
        const cwdOverride = typeof threadDoc?.cwd === 'string' && threadDoc.cwd.trim() ? threadDoc.cwd.trim() : undefined;
        return buildConversationEnv(envId, cwdOverride ?? target.cwd ?? process.cwd(), {
          pool: deps.environmentsPool,
          remoteCwd: cwdOverride,
        });
      },
      settings: () => ({
        toolExecution: 'parallel' as const,
        afterFailedRun: 'continue' as const,
        // One harness policy plus a per-model entry, so the user-facing `compaction.triggerTokens`
        // (a model's own row beats the global value) decides when each model compacts. Each bot still
        // accepts or declines the attempt in `allowThresholdCompaction`.
        // Getter so `SessionImpl`'s per-document/commit reads of `documentRetentionMs` and
        // `progress.persistWithinMs` do not evaluate `compactionSettings()` eagerly.
        get compaction() {
          return deps.compactionSettings();
        },
      }),
      conversationCreated: async (tx, conversation) => {
        // Every conversation gets its thread document, so prompt sections never see a missing one.
        await tx.doc(AppThread, conversation.id);
      },
      onReport: (report) => {
        log.warn(`report ${report.kind}`, report.error);
        deps.events.publish({
          type: 'notice',
          data: { level: report.kind === 'task_error' ? 'warn' : 'error', message: `${report.kind}: ${String(report.error ?? '')}` },
        });
      },
    },
    ctx,
  );
}

/** The thread directory over the open harness (model capabilities, fallback model, live task-thread set). */
export function createPlatformThreads(deps: {
  harness: Harness;
  store: DomainStore;
  memory: MemoryStore;
  extensions: Map<string, Extension>;
  models: ModelManager;
  db: BotDb;
  userExtensions?: {
    runtimeExtensionsForBot(botId: string): Extension[];
    runtimeExtensionsForThread?(bot: BotConfig, thread: { kind: ThreadKind; taskId?: string }): Extension[];
    renderFrozenPromptForBot(botId: string): string;
  };
}): ThreadService {
  return new ThreadService(
    deps.harness,
    deps.store,
    deps.memory,
    deps.extensions,
    PLUGIN_META,
    () => deps.models.defaultModelRef(),
    // Model capabilities come from the catalog, and both lookups are pure: `agentChangeFor` stays sync.
    (ref) => deps.models.supportedThinkingLevels(ref),
    (ref, level) => deps.models.clampThinkingLevel(ref, level),
    // G-8 备用模型：`fallbackModel` 是一个模型引用字符串，解析成目录里的 `{provider, modelId}`。解析不到（目录里
    // 没有这个模型、或写错了）就按没配处理，绝不把不存在的模型写进 `pi.agent`。
    (ref) => deps.models.resolve(ref),
    // Which task threads are still alive: a board row's dm, its work-order session, a private subagent
    // session, or a cron worker (D131). Read at call time — the board changes while the process runs. Two id
    // columns per row, not `SELECT *`: the prune needs the ids and nothing else (D136).
    () => deps.db.referencedConversationIds(),
    // P-b（D178）：`thread_index` 表就在 `bot.db`，线程索引的读路径全部走它。
    deps.db.db,
    deps.userExtensions,
  );
}

/** Resolve thread kind, taskId, environment, parent conversation, and work id for Feature Extensions (`ExtensionHostService`). */
export async function buildExtensionConversationContext(
  deps: {
    harness: Harness;
    store: DomainStore;
    db: BotDb;
    threads: ThreadService;
  },
  conversationId: string,
  ctx: Context,
): Promise<ExtensionConversationContext> {
  if (!conversationId) {
    return { threadKind: 'dm', envId: 'local', isLocalEnv: true };
  }

  let threadDoc: ThreadDoc | undefined;
  const isNumericConvId = /^[1-9]\d*$/.test(conversationId) && Number.isSafeInteger(Number(conversationId));
  if (isNumericConvId) {
    try {
      threadDoc = await deps.harness.snapshot(AppThread, conversationIdOf(conversationId), ctx);
    } catch {
      threadDoc = undefined;
    }
  }

  const needIndexed = !threadDoc || !threadDoc.botId || (threadDoc.kind !== 'dm' && !threadDoc.taskId);
  const indexed = needIndexed ? await deps.threads.thread(conversationId) : undefined;
  let botId =
    deps.threads.botIdOf(conversationId) ??
    (typeof threadDoc?.botId === 'string' && threadDoc.botId ? threadDoc.botId : undefined) ??
    (typeof indexed?.botId === 'string' && indexed.botId ? indexed.botId : undefined);
  const knownKind = threadDoc?.kind ?? indexed?.kind;
  let taskId = threadDoc?.taskId || indexed?.taskId || undefined;

  let inferredKind: ThreadKind | undefined;
  let parentConversationId: string | undefined;
  let workId: string | undefined;
  if (knownKind !== 'dm') {
    const run = deps.db.subagentByConversation(conversationId);
    const task = run ? undefined : deps.db.taskByConversation(conversationId);
    const scheduled = run || task ? undefined : deps.db.scheduledRunByWorkerConversation(conversationId);
    if (run && run.subagentConversationId === conversationId) {
      inferredKind = 'task';
      botId = botId ?? (run.botId || undefined);
      taskId = taskId ?? run.id;
      parentConversationId = run.parentConversationId || undefined;
      workId = run.id;
    } else if (
      task &&
      (knownKind !== undefined
        ? executionConversationId(task) === conversationId
        : task.taskConversationId === conversationId)
    ) {
      inferredKind = 'task';
      botId = botId ?? (task.toBotId || undefined);
      taskId = taskId ?? task.id;
      parentConversationId = task.fromConversationId || undefined;
      workId = task.id;
    } else if (scheduled && scheduled.workerConversationId === conversationId) {
      inferredKind = 'task';
      botId = botId ?? (scheduled.botId || undefined);
      taskId = taskId ?? (scheduled.scheduleId ? `sched:${scheduled.scheduleId}` : undefined);
      workId = scheduled.id;
    }
  }

  const threadKind: ThreadKind = knownKind ?? inferredKind ?? 'dm';
  const bot = botId ? deps.store.getBot(botId) : undefined;
  const envId = resolveConversationEnvId(threadDoc?.env, bot?.defaultEnv);
  const isLocalEnv = isLocalEnvId(envId);

  return {
    threadKind,
    ...(taskId ? { taskId } : {}),
    envId,
    isLocalEnv,
    ...(parentConversationId ? { parentConversationId } : {}),
    ...(workId ? { workId } : {}),
  };
}

/**
 * The one-time repairs that run on every start, between the thread directory and the reconciliation. Each step is
 * best-effort and logs its own failure: none of them may keep the platform from starting.
 */
export async function runBootRepairs(deps: {
  threads: ThreadService;
  db: BotDb;
  memory: MemoryStore;
  memoryDb: MemoryDb;
  migrateLegacyConfig: () => void;
  migrateLegacyTeamsDir: () => void;
  migrateLegacyWorkspaces: () => void;
  reindexThreads: () => Promise<void>;
}): Promise<void> {
  // P-b：先把 `bot.db` 的 `thread_index` 跟文档对齐一次（老库第一次升上来就是在这里灌全量），再跑下面两个
  // 依赖它的清理：`hideLegacyTaskThreads()` 与 `archiveDuplicateDmThreads()` 现在都读表。一次快照 336 行
  // 元数据，不扫 entries；失败不致命——下面的 `threads()` 读不到行只会让侧栏少东西，抛出会连进程都起不来。
  try {
    const { entries, changed } = await deps.threads.reconcileThreadIndex();
    log.info(`thread_index reconciled: ${entries} entry(s), ${changed} row(s) written`);
  } catch (error) {
    log.warn('reconciling thread_index from app.thread-index failed', error);
  }

  // Durable deferred approvals survive restarts so users can approve/deny after rebooting.
  // M1 runs every task in the target bot's own dm, so the legacy `kind: 'task'` threads are dead index
  // entries. Drop them before `reindexThreads()` subscribes to them. Never fatal: a failure here must not
  // keep the platform from starting.
  try {
    const { hidden } = await deps.threads.hideLegacyTaskThreads();
    if (hidden > 0) log.info(`hid ${hidden} legacy task thread(s) from the thread index`);
  } catch (error) {
    log.warn('hiding legacy task threads failed', error);
  }
  deps.migrateLegacyConfig();
  deps.migrateLegacyTeamsDir();
  // Workspaces are retired: an old `workspace:` value in `bot.yaml` is backed up and set to null (files untouched).
  deps.migrateLegacyWorkspaces();
  // A bot may have two dms from the pre-mutex race (B3): keep the oldest live one, archive the rest.
  try {
    const { archived } = await deps.threads.archiveDuplicateDmThreads();
    if (archived > 0) log.info(`archived ${archived} duplicate dm thread(s)`);
  } catch (error) {
    log.warn('archiving duplicate dm threads failed', error);
  }
  // Chunks indexed before their conversation's bot was known carry `bot_id = ''` and are invisible to
  // `searchChunks`, which filters by bot. Fill them in once, from the thread index.
  try {
    const { updated, unresolved } = deps.memoryDb.backfillMissingBotIds(
      (conversationId) => threadIndexBotId(deps.db.db, conversationId) ?? deps.threads.botIdOf(conversationId),
    );
    if (updated > 0) log.info(`backfilled chunks.bot_id for ${updated} conversation(s)`);
    if (unresolved > 0) log.warn(`${unresolved} conversation(s) with chunks have no known bot; left without one`);
  } catch (error) {
    log.warn('backfilling chunks.bot_id failed', error);
  }
  // Conversations that predate the `conversationCreated` hook never got an `app.thread` doc, so their
  // context window stayed unknown (no ring in the UI). Write the identity from the thread index once.
  // Best-effort: a failure here must not keep the platform from starting.
  try {
    const { written } = await deps.threads.backfillThreadDocs();
    if (written > 0) log.info(`backfilled app.thread for ${written} conversation(s)`);
  } catch (error) {
    log.warn('backfilling thread docs failed', error);
  }
  deps.memory.reindex();
  deps.memoryDb.rebuildIndexesIfNeeded();
  // Not awaited, exactly as before the move: subscribing is observation, not readiness.
  void deps.reindexThreads();
}

/**
 * A storage failure leaves every session unusable: `snapshot()` throws, so `/api/threads` answers 500 and
 * the whole workspace looks empty until the process restarts. pi-durable has no reopen on a harness, so
 * the restart is the recovery — hand it to launchd's `KeepAlive` instead of waiting for someone to notice.
 *
 * Guarded against a restart storm: a failure that comes back within the window means the data itself is
 * refusing writes, and exiting again would only loop. The second failure is logged and left in place.
 */
export function recoverFromStorageFailure(error: unknown): void {
  if (!isStorageFailure(error)) return;
  if (recentSelfRestart(RESTART_GUARD)) {
    log.error('storage failed again within the restart window; staying up instead of restarting in a loop');
    return;
  }
  markSelfRestart(RESTART_GUARD);
  log.error('storage failed; exiting so launchd restarts the process with a fresh storage handle');
  // Let the log line and the guard file reach disk before the process goes away.
  setTimeout(() => process.exit(1), 50);
}
