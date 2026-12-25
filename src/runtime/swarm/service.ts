import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type {
  SwarmDetailView,
  SwarmListResponse,
  SwarmMemberView,
  SwarmMessageView,
  SwarmOverviewGroupStatus,
  SwarmView,
} from '../../contracts/swarm.js';
import {
  appendSwarmMessageTx,
  getActiveSwarmByConversation,
  getSwarmByWorkConversation,
  getSwarmMemberByConversationRow,
  getSwarmMemberRow,
  getSwarmRow,
  insertSwarm,
  insertSwarmMemberRow,
  listSwarmMemberRows,
  listSwarmMessageRows,
  updateSwarmMemberModelRow,
  updateSwarmOverviewRow,
  type SwarmListFilter,
} from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { AppThread } from '../../domain/docs.js';
import { getEnvironment } from '../../domain/environments.js';
import { LOCAL_ENV_ID, isLocalEnvId, resolveConversationEnvId } from '../conversation-env.js';
import type { WorkDecisionAnswer } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import {
  acpCoordinatorKickoffError,
  clampPositiveInt,
  formatSwarmAvailableModels,
  newSwarmId,
  openMemberConversation,
  resolveMemberAcpAgent,
  resolveMemberModelAndThinking,
  resolveAndApplyMemberSwitchModel,
  resolveSwarmBudgets,
} from './member-spawn.js';
import { SwarmActivityTracker } from './activity.js';
import { escalateSwarmStallToDm } from './dm-receipt.js';
import { SwarmStallMonitor } from './monitor.js';
import { CoordinatorWorkSession } from './coordinator-work-session.js';
import { formatMemberBriefBody } from './coordinator-kickoff.js';
import { buildSwarmDetailView, publishSwarmMemberActivity, resolveCoordinatorModelFields } from './coordinator-model.js';
import { resolveMemberShardTitles } from './member-summary.js';
import { DmProgressNoteTracker } from './dm-progress-note.js';
import { resolveSwarmEnvAndWorkDir, writeSwarmCardAndKickoff } from './create-swarm-io.js';
import { inspectMemberInsertState, validateMemberForkSource } from './member-tree.js';
import { SwarmRouter } from './router.js';
import {
  closeSwarmControl,
  handleSwarmDecisionAnswerControl,
  listSwarmsPagedView,
  listSwarmsView,
  killMemberControl,
  pauseSwarmControl,
  postHumanSwarmMessage,
  resumeSwarmControl,
  retryCoordinatorWakeControl,
  stopSwarmsForBotControl,
  withDeferredSwarmRuntime,
  withSwarmMutationLock,
  type SwarmControlContext,
} from './service-controls.js';
import { createSwarmTurnTask, type SwarmTurnTask } from './turn-task.js';
import {
  DEFAULT_MAX_CHILDREN_PER_MEMBER,
  DEFAULT_MAX_DEPTH,
  MAX_BOARD_BODY_CHARS,
  MEMBER_NAME_RE,
  RESERVED_MEMBER_NAMES,
  type AddSwarmMembersInput,
  type CreateSwarmInput,
  type SwarmOverviewInput,
  type SwarmPostInput,
  type SwarmPostResult,
  type SwarmPreviewStopAll,
  type SwarmServiceDeps,
  type SwarmSwitchModelInput,
} from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;
const GROUP_STATUSES = new Set<SwarmOverviewGroupStatus>(['pending', 'in_progress', 'done', 'blocked']);

export class SwarmService {
  readonly router: SwarmRouter;
  readonly turnTask: SwarmTurnTask;
  readonly monitor: SwarmStallMonitor;
  private readonly coordinatorWork: CoordinatorWorkSession;
  private readonly activityTracker: SwarmActivityTracker;
  private readonly dmProgressNote = new DmProgressNoteTracker();

  constructor(private readonly deps: SwarmServiceDeps) {
    this.activityTracker = new SwarmActivityTracker({ onMemberActivity: (cid, act) => publishSwarmMemberActivity(this.deps, this.router, cid, act) });
    this.coordinatorWork = new CoordinatorWorkSession(deps);
    this.router = new SwarmRouter(
      {
        db: deps.db,
        events: deps.events,
        harness: () => deps.harness(),
        now: deps.now,
        releaseApprovals: deps.releaseApprovals,
        cancelFollowUpsForConversation: deps.cancelFollowUpsForConversation,
        stopBackgroundJobsForConversation: deps.stopBackgroundJobsForConversation,
        abortAcpConversation: deps.abortAcpConversation,
        hasBot: (botId) => Boolean(deps.store.getBot(botId)),
        coordinatorTarget: (swarmId) => this.coordinatorWork.ensure(swarmId),
        coordinatorModel: (botId) => resolveCoordinatorModelFields(deps.store.getBot(botId), deps.models),
        memberActivity: (conversationId) => this.activityTracker.getActivity(conversationId),
      },
      async (ownerConversationId, input) => {
        const created = await deps.harness().commit(
          async (tx) =>
            await tx.createTask(this.turnTask, input, {
              ownership: { kind: 'conversation' },
              conversationId: conversationIdOf(ownerConversationId),
              background: true,
            }),
          bgCtx,
        );
        return String(created);
      },
    );
    this.turnTask = createSwarmTurnTask({
      db: deps.db,
      store: deps.store,
      harness: () => deps.harness(),
      threads: () => deps.threads(),
      callbacks: this.router.callbacks,
      runAcpTurn: deps.runAcpTurn,
      subscribeActivity: deps.subscribeActivity ? this.activityTracker.wrap(deps.subscribeActivity, () => this.now()) : undefined,
      now: deps.now,
      turnTimeoutMs: deps.turnTimeoutMs,
    });
    this.monitor = new SwarmStallMonitor({
      db: deps.db,
      hasBot: (botId) => Boolean(deps.store.getBot(botId)),
      listPendingApprovals: deps.listPendingApprovals,
      getLastLiveActivityAt: (conversationIds) => this.activityTracker.getLastActivityAt(conversationIds),
      onDeadlineReached: async (swarmId) => {
        const fresh = getSwarmRow(deps.db.db, swarmId);
        if (!fresh || fresh.status !== 'active' || fresh.deadlineAt === undefined || this.now() < fresh.deadlineAt) return;
        await this.router.pauseWithDecisionCard(swarmId, 'deadline');
      },
      notifyCoordinatorStall: (swarmId, body) => this.router.notifyCoordinatorStall(swarmId, body),
      escalateStallToDm: async (swarmId, summary, activityAt, episodeKey) => {
        const row = getSwarmRow(deps.db.db, swarmId);
        if (!row || row.status !== 'active') return;
        await escalateSwarmStallToDm({ deps, swarm: row, summary, activityAt, episodeKey, at: this.now() });
      },
      now: deps.now,
      stallTimeoutMs: deps.stallTimeoutMs,
      checkIntervalMs: deps.stallCheckIntervalMs,
    });
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private controlCtx(): SwarmControlContext {
    return { deps: this.deps, router: this.router, monitor: this.monitor, now: () => this.now() };
  }

  stop(): void {
    this.activityTracker.stop();
    this.monitor.stop();
    this.router.stop();
  }

  async checkStalls(): Promise<string[]> {
    return await this.monitor.checkStalls();
  }

  async reconcileOnBoot(): Promise<{ failed: number; resumed: number }> {
    const res = await this.router.reconcileOnBoot();
    if (!this.deps.disableStallMonitor) this.monitor.start();
    return res;
  }

  getSwarm(swarmId: string): SwarmDetailView | undefined {
    const row = getSwarmRow(this.deps.db.db, swarmId);
    return row ? buildSwarmDetailView(this.deps, row, (cid) => this.activityTracker.getActivity(cid)) : undefined;
  }

  getActiveSwarm(conversationId: string): SwarmDetailView | undefined {
    const row = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    return row ? this.getSwarm(row.id) : undefined;
  }

  getSwarmByWorkConversation(conversationId: string): SwarmDetailView | undefined {
    const row = getSwarmByWorkConversation(this.deps.db.db, conversationId);
    return row ? this.getSwarm(row.id) : undefined;
  }

  /** 往用户主对话写一条仅显示的 app.note（收口/暂停/协调者失败通知）；失败只 warn。 */
  async notifyUserDm(
    swarmId: string,
    text: string,
    notice?: Parameters<CoordinatorWorkSession['notifyUserDm']>[2],
  ): Promise<void> {
    await this.coordinatorWork.notifyUserDm(swarmId, text, notice);
  }

  /** 懒创建协调者独立工作会话（单飞 + CAS；失败回退主对话）。 */
  ensureCoordinatorWorkConversation(swarmId: string): Promise<string> {
    return this.coordinatorWork.ensure(swarmId);
  }

  listSwarms(filter: SwarmListFilter = {}): SwarmView[] {
    return listSwarmsView(this.controlCtx(), filter);
  }

  listSwarmsPaged(filter: SwarmListFilter = {}): SwarmListResponse {
    return listSwarmsPagedView(this.controlCtx(), filter);
  }

  listMessages(
    swarmId: string,
    options: { afterSeq?: number; beforeSeq?: number; tail?: boolean; limit?: number; author?: string; mentionsMember?: string } = {},
  ): SwarmMessageView[] {
    return listSwarmMessageRows(this.deps.db.db, swarmId, options);
  }

  getMemberByConversation(conversationId: string): SwarmMemberView | undefined {
    return getSwarmMemberByConversationRow(this.deps.db.db, conversationId);
  }

  listAvailableModels(botId: string): { ok: true; text: string } | { ok: false; message: string } {
    const bot = this.deps.store.getBot(botId);
    if (!bot) return { ok: false, message: `未知 Bot「${botId}」。` };
    return formatSwarmAvailableModels(this.deps.models, bot);
  }

  async createSwarm(
    input: CreateSwarmInput,
  ): Promise<{ ok: true; swarm: SwarmDetailView } | { ok: false; code: 'bad_args' | 'not_found' | 'not_dm' | 'conflict'; message: string }> {
    const bot = this.deps.store.getBot(input.botId);
    if (!bot) return { ok: false, code: 'not_found', message: `未知 Bot「${input.botId}」。` };
    const acpKickoffError = acpCoordinatorKickoffError(bot, input.skipKickoff);
    if (acpKickoffError) return { ok: false, code: 'bad_args', message: acpKickoffError };
    const conversationId = (input.conversationId ?? '').trim();
    const goal = (input.goal ?? '').trim();
    if (!conversationId || !goal) {
      return { ok: false, code: 'bad_args', message: 'conversationId 和 goal 不能为空。' };
    }
    const goalLen = Array.from(goal).length;
    if (goalLen > MAX_BOARD_BODY_CHARS) {
      return { ok: false, code: 'bad_args', message: `goal 超出 ${MAX_BOARD_BODY_CHARS} 字上限（当前 ${goalLen} 字）。` };
    }
    if (!this.deps.isBotDm || !(await this.deps.isBotDm(bot.id, conversationId))) {
      return { ok: false, code: 'not_dm', message: '只能在 Bot 的主对话中开启Swarm。' };
    }
    const existing = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    if (existing) {
      return {
        ok: false,
        code: 'conflict',
        message: `已有未结束 Swarm「${existing.title}」（${existing.id}），直接继续用 status/add/swarm_post 即可，无需新建。`,
      };
    }

    const at = this.now();
    const id = newSwarmId();
    const title = (input.title ?? '').trim().slice(0, 60) || goal.split('\n')[0]!.trim().slice(0, 40) || 'Swarm';
    const { maxMembers, maxConcurrent, maxBoardMessages, maxAutoWakes, maxDepth, maxChildrenPerMember, deadlineMin } = resolveSwarmBudgets(bot.id, input);
    const deadlineMs = deadlineMin * 60_000;
    const coordThreadDoc = await this.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), bgCtx).catch(() => undefined);
    const envId = resolveConversationEnvId(coordThreadDoc?.env, bot.defaultEnv);
    const envRes = resolveSwarmEnvAndWorkDir({ envId, explicitWorkDir: input.workDir, bot, store: this.deps.store });
    if (!envRes.ok) return { ok: false, code: 'bad_args', message: envRes.message };
    const { workDir } = envRes;
    try {
      insertSwarm(this.deps.db.db, {
        id,
        botId: bot.id,
        coordinatorConversationId: conversationId,
        title,
        goal,
        envId,
        workDir,
        maxMembers,
        maxConcurrent,
        maxBoardMessages,
        maxAutoWakes,
        maxDepth,
        maxChildrenPerMember,
        deadlineAt: at + deadlineMs,
        now: at,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/UNIQUE constraint failed|idx_swarms_active_dm/i.test(msg)) {
        return {
          ok: false,
          code: 'conflict',
          message: '已有未结束 Swarm，直接继续用 status/add/swarm_post 即可，无需新建。',
        };
      }
      throw error;
    }

    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId: id,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: `Swarm已开启。\n目标：${goal}`,
      now: at,
    });
    this.router.publishEvent(id, 'message', { message });

    await writeSwarmCardAndKickoff({
      deps: this.deps,
      bot,
      id,
      conversationId,
      title,
      goal,
      at,
      skipKickoff: input.skipKickoff,
      budgets: { maxMembers, maxConcurrent, maxBoardMessages, maxAutoWakes, maxDepth, maxChildrenPerMember },
    });

    const detail = this.getSwarm(id)!;
    this.router.publishEvent(id, 'updated');
    return { ok: true, swarm: detail };
  }

  async addMembers(
    input: AddSwarmMembersInput,
  ): Promise<{ ok: boolean; message: string; members?: SwarmMemberView[] }> {
    const deferredRuntime: Array<() => Promise<void>> = [];
    return await withDeferredSwarmRuntime(deferredRuntime, () =>
      withSwarmMutationLock(this.deps.db.db, input.swarmId, async () => {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (swarm.status === 'closing') {
      return { ok: false, message: 'Swarm正在收口中，无法添加成员。' };
    }
    if (swarm.status !== 'active') {
      return {
        ok: false,
        message: `Swarm当前状态为 ${swarm.status}，无法添加成员。${swarm.status === 'paused' ? '请先恢复运行（resume）后再添加成员。' : ''}`,
      };
    }
    const bot = this.deps.store.getBot(swarm.botId);
    if (!bot) return { ok: false, message: `所属 Bot「${swarm.botId}」不存在。` };

    const brief = (input.brief ?? '').trim();
    if (!brief) return { ok: false, message: 'brief 不能为空。' };

    const baseName = (input.name ?? '').trim().toLowerCase();
    if (!baseName) return { ok: false, message: '成员 name 不能为空。' };

    const tasks = Array.isArray(input.tasks)
      ? input.tasks.map((t) => String(t ?? '').trim()).filter(Boolean)
      : undefined;
    const requestedCount = tasks && tasks.length > 0 ? tasks.length
      : typeof input.n === 'number' && Number.isFinite(input.n) && input.n > 0 ? Math.max(1, Math.floor(input.n))
      : clampPositiveInt(input.n, 1, 1, swarm.maxMembers);
    const existingRows = listSwarmMemberRows(this.deps.db.db, swarm.id);
    const existingAlive = existingRows.filter((m) => m.state !== 'killed');
    const parentName = (input.parentName ?? '').trim().toLowerCase();
    let childDepth = 1;
    if (parentName) {
      const parent = existingRows.find((m) => m.name === parentName);
      if (!parent || parent.state === 'killed') {
        return { ok: false, message: `父成员「${parentName}」不存在或已被终止，无法拉起下级成员。` };
      }
      const swarmMaxDepth = swarm.maxDepth ?? DEFAULT_MAX_DEPTH;
      const swarmMaxChildren = swarm.maxChildrenPerMember ?? DEFAULT_MAX_CHILDREN_PER_MEMBER;
      const parentDepth = Math.max(1, parent.depth ?? 1);
      childDepth = parentDepth + 1;
      if (childDepth > swarmMaxDepth) {
        return {
          ok: false,
          message: `已达 Swarm 最大分裂层级 ${swarmMaxDepth}（当前成员「${parent.name}」位于第 ${parentDepth} 层，不能继续拉起下级）。`,
        };
      }
      const aliveDirectChildren = existingAlive.filter((m) => (m.parentName ?? '').trim().toLowerCase() === parent.name).length;
      if (aliveDirectChildren + requestedCount > swarmMaxChildren) {
        return {
          ok: false,
          message: `超出单成员下级上限 ${swarmMaxChildren}（当前「${parent.name}」已有 ${aliveDirectChildren} 个存活下级，本次添加 ${requestedCount}）。`,
        };
      }
    }
    if (existingAlive.length + requestedCount > swarm.maxMembers) {
      return {
        ok: false,
        message: `超出成员上限 ${swarm.maxMembers}（当前存活 ${existingAlive.length}，本次添加 ${requestedCount}）。`,
      };
    }
    const existingNames = new Set(existingRows.map((m) => m.name));
    const names: string[] =
      tasks && tasks.length > 0
        ? tasks.map((_, idx) => `${baseName}-${idx + 1}`)
        : requestedCount > 1
          ? Array.from({ length: requestedCount }, (_, idx) => `${baseName}-${idx + 1}`)
          : [baseName];

    const shardTitles = resolveMemberShardTitles({ title: input.title, tasks, count: names.length });
    for (let idx = 0; idx < names.length; idx += 1) {
      const memberName = names[idx]!;
      if (!MEMBER_NAME_RE.test(memberName)) {
        return {
          ok: false,
          message: `成员名「${memberName}」不合法：仅支持小写字母、数字、连字符、下划线，以字母或数字开头，长度 1–24。`,
        };
      }
      if (RESERVED_MEMBER_NAMES.has(memberName)) {
        return { ok: false, message: `成员名「${memberName}」为保留名，请换一个名称。` };
      }
      if (existingNames.has(memberName)) {
        return { ok: false, message: `成员「${memberName}」已存在，请换一个名称。` };
      }
      const shardBrief = tasks && tasks.length > 0 ? `${brief}\n\n本分片负责：${tasks[idx]}` : brief;
      const bodyLen = Array.from(formatMemberBriefBody(memberName, shardBrief, swarm.workDir, shardTitles[idx])).length;
      if (bodyLen > MAX_BOARD_BODY_CHARS) {
        return {
          ok: false,
          message: `成员「${memberName}」的初始 brief 超出 ${MAX_BOARD_BODY_CHARS} 字上限（当前 ${bodyLen} 字）。`,
        };
      }
    }

    const acpRes = resolveMemberAcpAgent({
      acpAgentId: input.acpAgentId,
      botAcpAgentId: bot.acpAgentId,
      envId: swarm.envId,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      fork: input.fork,
      models: this.deps.models,
    });
    if (!acpRes.ok) return { ok: false, message: acpRes.message };
    const modelRes = resolveMemberModelAndThinking(this.deps.models, bot, input.model, input.thinkingLevel, acpRes.acpAgentId);
    if (!modelRes.ok) return { ok: false, message: modelRes.message };

    let forkSourceConversationId: string | undefined;
    const forkTarget = (input.fork ?? '').trim().toLowerCase();
    if (forkTarget) {
      if (forkTarget === 'coordinator' && !parentName) {
        let sourceConversationId = swarm.coordinatorWorkConversationId || swarm.coordinatorConversationId;
        if (swarm.coordinatorWorkConversationId) {
          // 工作会话尚无条目（极端窗口）时回退主对话，避免 fork 一个空会话失败。
          try {
            const sourceConversation = await this.deps
              .harness()
              .conversation(conversationIdOf(swarm.coordinatorWorkConversationId), bgCtx);
            const page = sourceConversation
              ? await sourceConversation.entries({ order: 'descending' }, 1, undefined, bgCtx)
              : undefined;
            if (!page || page.items.length === 0) sourceConversationId = swarm.coordinatorConversationId;
          } catch {
            sourceConversationId = swarm.coordinatorConversationId;
          }
        }
        forkSourceConversationId = sourceConversationId;
      } else {
        const forkCheck = validateMemberForkSource(existingRows, parentName, forkTarget);
        if (!forkCheck.ok) return { ok: false, message: forkCheck.message };
        forkSourceConversationId = forkCheck.source.conversationId;
      }
    }

    const role = input.role === 'verifier' ? 'verifier' : 'worker';
    if (!isLocalEnvId(swarm.envId)) {
      const envCfg = getEnvironment(swarm.envId);
      if (!envCfg || envCfg.enabled === false) {
        return { ok: false, message: `远程环境「${swarm.envId}」不存在或已停用。` };
      }
      if (envCfg.readOnly === true) {
        return { ok: false, message: `远程环境「${envCfg.name}」（${swarm.envId}）为只读环境，禁止添加成员。` };
      }
    }
    const createdMembers: SwarmMemberView[] = [];
    const at = this.now();

    const discardOrphanConversation = async (conversationId: string): Promise<void> => {
      try {
        const threads = this.deps.threads();
        if (typeof threads.forgetThreads === 'function') {
          await threads.forgetThreads([conversationId], this.now());
        }
      } catch (error) {
        log.warn(`cleaning up orphan swarm conversation ${conversationId} failed`, error);
      }
    };

    for (let idx = 0; idx < names.length; idx += 1) {
      const memberName = names[idx]!;
      const shardBrief = tasks && tasks.length > 0 ? `${brief}\n\n本分片负责：${tasks[idx]}` : brief;
      const memberEnv = swarm.envId.trim() || LOCAL_ENV_ID;
      const inspectState = () =>
        inspectMemberInsertState({
          db: this.deps.db.db,
          swarmId: swarm.id,
          memberName,
          parentName,
          forkTarget,
          createdMembers,
        });
      const pre = inspectState();
      if (!pre.ok) return { ok: false, message: pre.message, members: createdMembers };
      let member: SwarmMemberView;
      let openedConversationId: string | undefined;
      let inserted = false;
      try {
        openedConversationId = await openMemberConversation({
          deps: this.deps,
          bot,
          swarmId: swarm.id,
          memberName,
          title: `${memberName}（${role === 'verifier' ? '审查验证' : '执行分身'}）`,
          model: acpRes.acpAgentId ? modelRes.sessionModel : modelRes.model,
          modelName: acpRes.acpAgentId ? modelRes.sessionModelName : undefined,
          thinkingLevel: acpRes.acpAgentId ? modelRes.sessionThinkingLevel : modelRes.thinkingLevel,
          env: memberEnv,
          depth: pre.childDepth,
          parentName,
          forkSourceConversationId,
        });
        // await 后重新校验状态、父成员存活、层级/名额预算与 fork 来源，防止外部状态变更期间写入孤儿行。
        const post = inspectState();
        if (!post.ok) {
          await discardOrphanConversation(openedConversationId);
          return { ok: false, message: post.message, members: createdMembers };
        }
        member = insertSwarmMemberRow(this.deps.db.db, {
          swarmId: swarm.id,
          name: memberName,
          botId: bot.id,
          conversationId: openedConversationId,
          role,
          state: 'waiting',
          modelProvider: modelRes.model?.provider ?? '',
          modelId: modelRes.model?.modelId ?? '',
          thinkingLevel: modelRes.thinkingLevel ?? '',
          acpAgentId: acpRes.acpAgentId ?? '',
          forkedFrom: forkTarget,
          parentName,
          depth: post.childDepth,
          lastDeliveredSeq: post.boardSeq,
          lastReadSeq: post.boardSeq,
          now: at,
        });
        inserted = true;
      } catch (error) {
        if (openedConversationId && !inserted) await discardOrphanConversation(openedConversationId);
        const msg = error instanceof Error ? error.message : String(error);
        const createdNote = createdMembers.length > 0 ? `（此前已创建：${createdMembers.map((m) => m.name).join('、')}）` : '';
        return { ok: false, message: `添加成员「${memberName}」失败：${msg}${createdNote}`, members: createdMembers };
      }
      const shardSummary = shardTitles[idx];
      createdMembers.push(shardSummary ? { ...member, summary: shardSummary } : member);
      this.router.publishEvent(swarm.id, 'member', { member: createdMembers[createdMembers.length - 1]! });

      const postRes = await this.router.postMessage(
        {
          swarmId: swarm.id,
          author: parentName || 'coordinator',
          kind: 'brief',
          mentions: [memberName],
          body: formatMemberBriefBody(memberName, shardBrief, swarm.workDir, shardTitles[idx]),
          skipAutoWakeBudget: true,
          ignoreProseMentions: true,
        },
        { deferredRuntime },
      );
      if (!postRes.ok) {
        return {
          ok: false,
          message: `成员「${memberName}」已创建，但初始 brief 发布失败：${postRes.message}`,
          members: createdMembers,
        };
      }
      if (postRes.paused) {
        return {
          ok: true,
          message: `已添加成员：${createdMembers.map((m) => m.name).join('、')}，但发布初始 brief 后触达限制（${postRes.pauseReason || 'paused'}），Swarm 已暂停。`,
          members: createdMembers,
        };
      }
      const afterPost = getSwarmRow(this.deps.db.db, swarm.id);
      if (!afterPost || afterPost.status !== 'active') {
        return {
          ok: true,
          message: `已添加成员：${createdMembers.map((m) => m.name).join('、')}，但 Swarm 当前状态为 ${afterPost?.status ?? 'missing'}，已停止继续添加。`,
          members: createdMembers,
        };
      }
    }

    return {
      ok: true,
      message: `已添加成员：${createdMembers.map((m) => m.name).join('、')}，并已发布初始 brief 唤醒执行。`,
      members: createdMembers,
    };
      }),
    );
  }

  async postMessage(input: SwarmPostInput): Promise<SwarmPostResult> {
    return await this.router.postMessage(input);
  }

  async postHumanMessage(input: {
    swarmId: string;
    body: string;
    mentions?: string[];
    urgent?: boolean;
    autoResume?: boolean;
  }): Promise<SwarmPostResult> {
    return await postHumanSwarmMessage(this.controlCtx(), input);
  }

  async switchMemberModel(
    input: SwarmSwitchModelInput,
  ): Promise<{ ok: boolean; message: string; member?: SwarmMemberView }> {
    const deferredRuntime: Array<() => Promise<void>> = [];
    return await withDeferredSwarmRuntime(deferredRuntime, () =>
      withSwarmMutationLock(this.deps.db.db, input.swarmId, async () => {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法切换成员模型。' };
    }
    if (swarm.status === 'closing') {
      return { ok: false, message: 'Swarm正在收口中，无法切换成员模型。' };
    }
    if (input.wake && swarm.status !== 'active') {
      return {
        ok: false,
        message: `Swarm当前状态为 ${swarm.status}，暂不能在切换模型后立即唤醒成员。${swarm.status === 'paused' ? '请先恢复运行（resume）后再切换并唤醒。' : ''}`,
      };
    }
    const member = getSwarmMemberRow(this.deps.db.db, swarm.id, input.name);
    if (!member) return { ok: false, message: `成员「${input.name}」不存在。` };
    if (member.state === 'working') {
      return { ok: false, message: `成员「${member.name}」正在执行中，请等它进入 waiting/stopped 再切换模型。` };
    }
    if (member.state === 'killed') {
      return { ok: false, message: `成员「${member.name}」已被终止，无法切换模型。` };
    }
    const bot = this.deps.store.getBot(swarm.botId);
    if (!bot) return { ok: false, message: '所属 Bot 不存在。' };

    const applied = await resolveAndApplyMemberSwitchModel({
      deps: this.deps,
      bot,
      member,
      model: input.model,
      thinkingLevel: input.thinkingLevel,
    });
    if (!applied.ok) return { ok: false, message: applied.message };

    const at = this.now();
    const updated = updateSwarmMemberModelRow(this.deps.db.db, swarm.id, member.name, {
      modelProvider: applied.modelProvider,
      modelId: applied.modelId,
      thinkingLevel: applied.thinkingLevel,
      now: at,
    })!;
    this.router.publishEvent(swarm.id, 'member', { member: updated });
    const { label } = applied;
    await this.router.postMessage(
      {
        swarmId: swarm.id,
        author: 'system',
        kind: 'model_switch',
        mentions: input.wake ? [member.name] : [],
        body: `成员 ${member.name} 已切换模型为 ${label}${updated.thinkingLevel ? `（思考等级：${updated.thinkingLevel}）` : ''}。`,
        chargeAutoWakeBudget: Boolean(input.wake),
      },
      { deferredRuntime },
    );

    return { ok: true, message: `已将 ${member.name} 切换至 ${label}。`, member: updated };
      }),
    );
  }

  updateOverview(input: SwarmOverviewInput): { ok: boolean; message: string; swarm?: SwarmView } {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (swarm.status === 'closing') return { ok: false, message: 'Swarm正在收口中，无法更新概览。' };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') return { ok: false, message: 'Swarm已结束，无法更新概览。' };
    if (Array.isArray(input.groups)) {
      for (const g of input.groups.slice(0, 12)) {
        if (!GROUP_STATUSES.has(g.status)) {
          return { ok: false, message: `无效的分组状态「${String(g.status)}」：可选 pending / in_progress / done / blocked。` };
        }
      }
    }
    const at = this.now();
    const nextSummary = input.summary !== undefined ? Array.from(input.summary.trim()).slice(0, 1000).join('') : swarm.overview?.summary;
    updateSwarmOverviewRow(this.deps.db.db, swarm.id, {
      ...(nextSummary ? { summary: nextSummary } : {}),
        groups: Array.isArray(input.groups)
          ? input.groups.slice(0, 12).map((g) => ({
              id: Array.from(String(g.id ?? '').trim() || 'group').slice(0, 64).join(''),
              title: Array.from(String(g.title ?? '').trim() || '未命名分组').slice(0, 120).join(''),
              status: g.status,
              ...(Array.isArray(g.members)
                ? { members: g.members.slice(0, 32).map((m) => Array.from(String(m).trim()).slice(0, 24).join('')).filter(Boolean) }
                : {}),
              ...(g.note?.trim() ? { note: Array.from(g.note.trim()).slice(0, 500).join('') } : {}),
            }))
          : (swarm.overview?.groups ?? []),
        updatedAt: at,
    }, at);
    this.router.publishEvent(swarm.id, 'updated');
    return { ok: true, message: '已更新Swarm概览。', swarm: this.router.viewOf(swarm.id) };
  }

  async killMember(input: {
    swarmId: string;
    name: string;
    reason?: string;
    /** 发起终止的成员名（空串或 'coordinator' = 主对话协调者，无子树限制）。 */
    actorName?: string;
  }): Promise<{ ok: boolean; message: string; member?: SwarmMemberView; killedDescendants?: string[] }> {
    return await killMemberControl(this.controlCtx(), input);
  }

  async pauseSwarm(
    swarmId: string,
    reason = 'user_paused',
    options?: { excludeMember?: string },
  ): Promise<{ ok: boolean; message: string; swarm?: SwarmView; changed?: boolean }> {
    return await pauseSwarmControl(this.controlCtx(), swarmId, reason, options);
  }

  async resumeSwarm(
    swarmId: string,
    options: { resetBudget?: boolean; extendDeadlineMs?: number } = {},
  ): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
    return await resumeSwarmControl(this.controlCtx(), swarmId, options);
  }

  async closeSwarm(input: Parameters<typeof closeSwarmControl>[1]): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
    return await closeSwarmControl(this.controlCtx(), input);
  }

  async retryCoordinatorWake(swarmId: string): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
    return await retryCoordinatorWakeControl(this.controlCtx(), swarmId);
  }

  async handleDecisionAnswer(swarmId: string, answer: WorkDecisionAnswer): Promise<{ ok: boolean; error?: string }> {
    return await handleSwarmDecisionAnswerControl(this.controlCtx(), swarmId, answer);
  }

  previewStopAllForConversation(conversationId: string): SwarmPreviewStopAll | undefined {
    const swarm = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    if (!swarm) return undefined;
    const members = listSwarmMemberRows(this.deps.db.db, swarm.id).filter((m) => m.state !== 'killed');
    return {
      id: swarm.id,
      title: swarm.title,
      status: swarm.status,
      workingMembers: members.filter((m) => m.state === 'working').length,
      totalMembers: members.length,
    };
  }

  activeDmAntiSplitBrainNote(conversationId: string): string {
    return this.dmProgressNote.build(this.deps.db, conversationId, this.now());
  }
  clearDmProgressNoteCache(conversationId?: string): void { this.dmProgressNote.clear(conversationId); }

  async stopSwarmsForConversation(conversationId: string, reason = 'stop_all'): Promise<number> {
    const swarm = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    if (!swarm) return 0;
    const res = await this.pauseSwarm(swarm.id, reason);
    return res.ok && res.changed ? 1 : 0;
  }

  async cancelActiveSwarmForConversation(
    conversationId: string,
    summary = '主对话重置，已取消当前 Swarm',
  ): Promise<number> {
    const swarm = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    if (!swarm) return 0;
    const res = await this.closeSwarm({ swarmId: swarm.id, outcome: 'cancelled', summary, waitForLock: true });
    return res.ok ? 1 : 0;
  }

  /** 删 Bot 时取消该 Bot 下所有未结束的 Swarm（中止协调者与成员唤醒/任务/后台作业）。 */
  async stopSwarmsForBot(botId: string, summary = 'Bot 已删除，Swarm 自动取消'): Promise<number> {
    return await stopSwarmsForBotControl(this.controlCtx(), botId, summary);
  }
}
