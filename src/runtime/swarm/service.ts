import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { JsonValue } from '@earendil-works/chord/json';
import type {
  SwarmDetailView,
  SwarmMemberView,
  SwarmMemberWorktreeStatus,
  SwarmMessageView,
  SwarmStatus,
  SwarmView,
  SwarmWorkspaceMode,
} from '../../contracts/swarm.js';
import {
  appendSwarmMessageTx,
  cancelQueuedSwarmWakesForMember,
  cancelQueuedSwarmWakesForSwarm,
  extendSwarmDeadline,
  getActiveSwarmByConversation,
  getSwarmMemberByConversationRow,
  getSwarmMemberRow,
  getSwarmRow,
  insertSwarm,
  insertSwarmMemberRow,
  listSwarmMemberRows,
  listSwarmMessageRows,
  listSwarmRows,
  resetSwarmAutoWakeCount,
  resetSwarmBotMessageCount,
  toSwarmView,
  updateSwarmMemberModelRow,
  updateSwarmMemberStateRow,
  updateSwarmOverviewRow,
  updateSwarmStatusRow,
} from '../../db/swarms.js';
import type { ApprovalRequest } from '../../contracts/work.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { AppThread } from '../../domain/docs.js';
import { getEnvironment } from '../../domain/environments.js';
import { isLocalEnvId } from '../conversation-env.js';
import type { WorkDecisionAnswer } from '../../domain/types.js';
import { createLogger } from '../../log.js';
import { renderPrompt } from '../../prompts/render.js';
import {
  clampPositiveInt,
  newSwarmId,
  openMemberConversation,
  resolveMemberModelAndThinking,
  resolveSwarmBudgets,
} from './member-spawn.js';
import { extractAndValidateMentions } from './mentions.js';
import { SwarmStallMonitor } from './monitor.js';
import { SwarmRouter } from './router.js';
import {
  guardAndRemoveMemberWorktree,
  inspectSwarmChanges,
  prepareMemberWorktree,
  resolveEffectiveSwarmEnvId,
} from './workspace-ops.js';
import { assertWritableWorkspaceTarget } from './worktree.js';
import { createSwarmTurnTask, type SwarmTurnTask } from './turn-task.js';
import {
  MAX_BOARD_BODY_CHARS,
  MEMBER_NAME_RE,
  RESERVED_MEMBER_NAMES,
  SWARM_MAX_DEADLINE_MIN,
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

export class SwarmService {
  readonly router: SwarmRouter;
  readonly turnTask: SwarmTurnTask;
  readonly monitor: SwarmStallMonitor;

  constructor(private readonly deps: SwarmServiceDeps) {
    this.router = new SwarmRouter(
      {
        db: deps.db,
        events: deps.events,
        harness: () => deps.harness(),
        now: deps.now,
        releaseApprovals: deps.releaseApprovals,
        cancelFollowUpsForConversation: deps.cancelFollowUpsForConversation,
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
      harness: () => deps.harness(),
      threads: () => deps.threads(),
      callbacks: this.router.callbacks,
      now: deps.now,
      turnTimeoutMs: deps.turnTimeoutMs,
    });
    this.monitor = new SwarmStallMonitor({
      db: deps.db,
      listPendingApprovals: deps.listPendingApprovals,
      notifyCoordinatorStall: (swarmId, body) => this.router.notifyCoordinatorStall(swarmId, body),
      now: deps.now,
      stallTimeoutMs: deps.stallTimeoutMs,
      checkIntervalMs: deps.stallCheckIntervalMs,
    });
  }

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  stop(): void {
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

  async getChanges(swarmId: string): Promise<{ changes: SwarmMemberWorktreeStatus[]; approvals: ApprovalRequest[] } | undefined> {
    return await inspectSwarmChanges(this.deps, swarmId);
  }

  getSwarm(swarmId: string): SwarmDetailView | undefined {
    const row = getSwarmRow(this.deps.db.db, swarmId);
    if (!row) return undefined;
    const members = listSwarmMemberRows(this.deps.db.db, swarmId);
    return { ...toSwarmView(row, members), members };
  }

  getActiveSwarm(conversationId: string): SwarmDetailView | undefined {
    const row = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    return row ? this.getSwarm(row.id) : undefined;
  }

  listSwarms(filter: { conversationId?: string; botId?: string; status?: SwarmStatus[]; limit?: number } = {}): SwarmView[] {
    return listSwarmRows(this.deps.db.db, filter).map((row) => {
      const members = listSwarmMemberRows(this.deps.db.db, row.id);
      return toSwarmView(row, members);
    });
  }

  listMessages(
    swarmId: string,
    options: { afterSeq?: number; limit?: number; author?: string; mentionsMember?: string } = {},
  ): SwarmMessageView[] {
    return listSwarmMessageRows(this.deps.db.db, swarmId, options);
  }

  getMemberByConversation(conversationId: string): SwarmMemberView | undefined {
    return getSwarmMemberByConversationRow(this.deps.db.db, conversationId);
  }

  listAvailableModels(botId: string): { ok: true; text: string } | { ok: false; message: string } {
    const bot = this.deps.store.getBot(botId);
    if (!bot) return { ok: false, message: `未知 Bot「${botId}」。` };
    if (!this.deps.models) return { ok: false, message: '模型目录未就绪。' };
    const catalog = this.deps.models.list();
    if (catalog.length === 0) return { ok: true, text: '当前没有已配置的可用模型。' };
    const lines = catalog.map((m) => {
      const levels = this.deps.models!.supportedThinkingLevels({ provider: m.provider, modelId: m.id });
      const label = `${m.provider}/${m.id}`;
      return `- ${label}（支持思考等级：${levels.join('/')}）`;
    });
    return { ok: true, text: `可用原生模型（${catalog.length} 个）：\n${lines.join('\n')}` };
  }

  async createSwarm(
    input: CreateSwarmInput,
  ): Promise<{ ok: true; swarm: SwarmDetailView } | { ok: false; code: 'bad_args' | 'not_found' | 'acp_unsupported' | 'not_dm' | 'conflict'; message: string }> {
    const bot = this.deps.store.getBot(input.botId);
    if (!bot) return { ok: false, code: 'not_found', message: `未知 Bot「${input.botId}」。` };
    if (bot.acpAgentId?.trim()) {
      return {
        ok: false,
        code: 'acp_unsupported',
        message: 'P0 阶段Swarm仅支持原生 Bot，暂不支持外部 ACP 智能体 Bot。',
      };
    }
    const conversationId = (input.conversationId ?? '').trim();
    const goal = (input.goal ?? '').trim();
    if (!conversationId || !goal) {
      return { ok: false, code: 'bad_args', message: 'conversationId 和 goal 不能为空。' };
    }
    if (!this.deps.isBotDm || !(await this.deps.isBotDm(bot.id, conversationId))) {
      return { ok: false, code: 'not_dm', message: '只能在 Bot 的主对话中开启Swarm。' };
    }
    const existing = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    if (existing) {
      return {
        ok: false,
        code: 'conflict',
        message: `当前主对话已有一个未结束的Swarm「${existing.title}」（${existing.id}），请先收口或取消。`,
      };
    }

    const at = this.now();
    const id = newSwarmId();
    const title = (input.title ?? '').trim().slice(0, 60) || goal.split('\n')[0]!.trim().slice(0, 40) || 'Swarm';
    const { maxMembers, maxConcurrent, maxBoardMessages, maxAutoWakes, deadlineMin } = resolveSwarmBudgets(bot.id, input);
    const deadlineMs = deadlineMin * 60_000;
    const coordThreadDoc = await this.deps.harness().snapshot(AppThread, conversationIdOf(conversationId), bgCtx).catch(() => undefined);
    const envId = resolveEffectiveSwarmEnvId(input.envId, coordThreadDoc?.env, bot.defaultEnv);
    if (!isLocalEnvId(envId)) {
      const envCfg = getEnvironment(envId);
      if (!envCfg) {
        return { ok: false, code: 'bad_args', message: `未知远程环境「${envId}」。` };
      }
      if (envCfg.enabled === false) {
        return { ok: false, code: 'bad_args', message: `远程环境「${envCfg.name}」（${envId}）已停用。` };
      }
      if (envCfg.readOnly === true) {
        return { ok: false, code: 'bad_args', message: `远程环境「${envCfg.name}」（${envId}）已标记为只读，不能开启 Swarm。` };
      }
    }
    let repoPath = (input.repoPath ?? '').trim();
    if (repoPath) {
      const check = assertWritableWorkspaceTarget(envId, repoPath);
      if (!check.ok) return { ok: false, code: 'bad_args', message: check.message };
      repoPath = check.normalizedPath;
    }

    try {
      insertSwarm(this.deps.db.db, {
        id,
        botId: bot.id,
        coordinatorConversationId: conversationId,
        title,
        goal,
        envId,
        repoPath,
        maxMembers,
        maxConcurrent,
        maxBoardMessages,
        maxAutoWakes,
        deadlineAt: at + deadlineMs,
        now: at,
      });
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      if (/UNIQUE constraint failed|idx_swarms_active_dm/i.test(msg)) {
        return {
          ok: false,
          code: 'conflict',
          message: '当前主对话已有一个未结束的Swarm，请先收口或取消。',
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

    // 在主对话写入 Swarm 锚点卡，并触发协调者首轮拆解。
    try {
      try {
        await this.deps.threads().ensureAgentChange(conversationId);
      } catch (prepError) {
        log.warn(`swarm kickoff ensureAgentChange failed for ${id}`, prepError);
      }
      this.deps.subscribe?.(conversationId);
      const conversation = await this.deps.harness().conversation(conversationIdOf(conversationId), bgCtx);
      if (conversation) {
        await conversation.submit(
          {
            type: 'write',
            requestId: `swarm:${id}:card`,
            entry: {
              kind: 'app.swarm-card',
              data: { swarmId: id, botId: bot.id, title, goal, at } as unknown as JsonValue,
            },
          },
          bgCtx,
        );
        const kickoff = renderPrompt('events/swarm-kickoff', {
          swarm: {
            id,
            title,
            goal,
            maxMembers: String(maxMembers),
            maxConcurrent: String(maxConcurrent),
            maxBoardMessages: String(maxBoardMessages),
            maxAutoWakes: String(maxAutoWakes),
          },
        });
        await conversation.submit(
          {
            type: 'input',
            content: kickoff,
            whenBusy: 'followUp',
            requestId: `swarm:${id}:kickoff`,
            entry: {
              kind: 'app.swarm-kickoff',
              data: { swarmId: id, wake: true, at } as unknown as JsonValue,
            },
          },
          bgCtx,
        );
      }
    } catch (error) {
      log.warn(`failed to write swarm card/kickoff for ${id}`, error);
    }

    const detail = this.getSwarm(id)!;
    this.router.publishEvent(id, 'updated');
    return { ok: true, swarm: detail };
  }

  async addMembers(
    input: AddSwarmMembersInput,
  ): Promise<{ ok: boolean; message: string; members?: SwarmMemberView[] }> {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (swarm.status !== 'active') {
      return { ok: false, message: `Swarm当前状态为 ${swarm.status}，无法添加成员。` };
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
    const count = tasks && tasks.length > 0 ? tasks.length : clampPositiveInt(input.n, 1, 1, swarm.maxMembers);
    const names: string[] =
      tasks && tasks.length > 0
        ? tasks.map((_, idx) => `${baseName}-${idx + 1}`)
        : count > 1
          ? Array.from({ length: count }, (_, idx) => `${baseName}-${idx + 1}`)
          : [baseName];

    for (const memberName of names) {
      if (!MEMBER_NAME_RE.test(memberName)) {
        return {
          ok: false,
          message: `成员名「${memberName}」不合法：仅支持小写字母、数字、连字符、下划线，以字母或数字开头，长度 1–24。`,
        };
      }
      if (RESERVED_MEMBER_NAMES.has(memberName)) {
        return { ok: false, message: `成员名「${memberName}」为保留名，请换一个名称。` };
      }
      if (getSwarmMemberRow(this.deps.db.db, swarm.id, memberName)) {
        return { ok: false, message: `成员「${memberName}」已存在，请换一个名称。` };
      }
    }

    const existingAlive = listSwarmMemberRows(this.deps.db.db, swarm.id).filter((m) => m.state !== 'killed');
    if (existingAlive.length + names.length > swarm.maxMembers) {
      return {
        ok: false,
        message: `超出成员上限 ${swarm.maxMembers}（当前存活 ${existingAlive.length}，本次添加 ${names.length}）。`,
      };
    }

    const modelRes = resolveMemberModelAndThinking(this.deps.models, bot, input.model, input.thinkingLevel);
    if (!modelRes.ok) return { ok: false, message: modelRes.message };

    let forkSourceConversationId: string | undefined;
    const forkTarget = (input.fork ?? '').trim().toLowerCase();
    if (forkTarget) {
      if (forkTarget === 'coordinator') {
        forkSourceConversationId = swarm.coordinatorConversationId;
      } else {
        const src = getSwarmMemberRow(this.deps.db.db, swarm.id, forkTarget);
        if (!src) return { ok: false, message: `fork 来源「${forkTarget}」不存在。` };
        forkSourceConversationId = src.conversationId;
      }
    }

    const role = input.role === 'verifier' ? 'verifier' : 'worker';
    const workspaceMode: SwarmWorkspaceMode = input.workspace === 'worktree' ? 'worktree' : 'inherit';
    if (!isLocalEnvId(swarm.envId)) {
      const envCfg = getEnvironment(swarm.envId);
      if (!envCfg || envCfg.enabled === false) {
        return { ok: false, message: `远程环境「${swarm.envId}」不存在或已停用。` };
      }
      if (envCfg.readOnly === true && workspaceMode === 'inherit') {
        return { ok: false, message: `远程环境「${envCfg.name}」（${swarm.envId}）为只读环境，禁止添加可写 inherit 成员。` };
      }
    }
    const createdMembers: SwarmMemberView[] = [];
    const at = this.now();

    for (let idx = 0; idx < names.length; idx += 1) {
      const memberName = names[idx]!;
      const shardBrief = tasks && tasks.length > 0 ? `${brief}\n\n本分片负责：${tasks[idx]}` : brief;
      let workspacePath = '';
      let workspaceBranch = '';
      let baseCommit = '';
      if (workspaceMode === 'worktree') {
        const wtRes = await prepareMemberWorktree({ deps: this.deps, swarm, memberName });
        if (!wtRes.ok) {
          const createdNote = createdMembers.length > 0 ? `（此前已创建：${createdMembers.map((m) => m.name).join('、')}）` : '';
          return { ok: false, message: `${wtRes.message}${createdNote}`, members: createdMembers };
        }
        workspacePath = wtRes.worktree.workspacePath;
        workspaceBranch = wtRes.worktree.workspaceBranch;
        baseCommit = wtRes.worktree.baseCommit;
      }
      const memberEnv = swarm.envId && swarm.envId !== 'local' ? swarm.envId : undefined;
      let member: SwarmMemberView;
      try {
        const conversationId = await openMemberConversation({
          deps: this.deps,
          bot,
          swarmId: swarm.id,
          memberName,
          title: `${memberName}（${role === 'verifier' ? '审查验证' : '执行分身'}）`,
          model: modelRes.model,
          thinkingLevel: modelRes.thinkingLevel,
          env: memberEnv,
          cwd: workspacePath || undefined,
          forkSourceConversationId,
        });
        member = insertSwarmMemberRow(this.deps.db.db, {
          swarmId: swarm.id,
          name: memberName,
          botId: bot.id,
          conversationId,
          role,
          state: 'waiting',
          modelProvider: modelRes.model?.provider ?? '',
          modelId: modelRes.model?.modelId ?? '',
          thinkingLevel: modelRes.thinkingLevel ?? '',
          forkedFrom: forkTarget,
          workspaceMode,
          workspacePath,
          workspaceBranch,
          baseCommit,
          lastDeliveredSeq: swarm.boardSeq,
          lastReadSeq: swarm.boardSeq,
          now: at,
        });
      } catch (error) {
        if (workspaceMode === 'worktree' && workspacePath) {
          await guardAndRemoveMemberWorktree({
            deps: this.deps,
            swarm,
            member: {
              swarmId: swarm.id,
              name: memberName,
              botId: bot.id,
              conversationId: '',
              role,
              state: 'waiting',
              workspaceMode,
              workspacePath,
              workspaceBranch,
              baseCommit,
              lastDeliveredSeq: swarm.boardSeq,
              lastReadSeq: swarm.boardSeq,
              wakeCount: 0,
              error: '',
              createdAt: at,
              updatedAt: at,
            },
          }).catch(() => {});
        }
        const msg = error instanceof Error ? error.message : String(error);
        const createdNote = createdMembers.length > 0 ? `（此前已创建：${createdMembers.map((m) => m.name).join('、')}）` : '';
        return { ok: false, message: `添加成员「${memberName}」失败：${msg}${createdNote}`, members: createdMembers };
      }
      createdMembers.push(member);
      this.router.publishEvent(swarm.id, 'member', { member });

      await this.router.postMessage({
        swarmId: swarm.id,
        author: 'coordinator',
        kind: 'brief',
        mentions: [memberName],
        body: `@${memberName} ${shardBrief}`,
        skipAutoWakeBudget: true,
      });
    }

    return {
      ok: true,
      message: `已添加成员：${createdMembers.map((m) => m.name).join('、')}，并已发布初始 brief 唤醒执行。`,
      members: createdMembers,
    };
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
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法继续插话。' };
    }
    const trimmedBody = (input.body ?? '').trim();
    if (!trimmedBody) return { ok: false, message: '消息内容不能为空。' };
    const charLen = Array.from(trimmedBody).length;
    if (charLen > MAX_BOARD_BODY_CHARS) {
      return {
        ok: false,
        message: `消息超出 ${MAX_BOARD_BODY_CHARS} 字上限（当前 ${charLen} 字）。长日志或 diff 请写入文件，消息板只贴路径与摘要。`,
      };
    }
    const hasInlineMention = /(?:^|[\s,;:!?()[\]{}<>"'`，。！？；：（）【】])@[a-z0-9]/i.test(trimmedBody);
    const mentions =
      input.mentions && input.mentions.length > 0
        ? input.mentions
        : hasInlineMention
          ? undefined
          : ['coordinator'];
    const members = listSwarmMemberRows(this.deps.db.db, swarm.id);
    const mentionRes = extractAndValidateMentions({
      body: trimmedBody,
      explicitMentions: mentions,
      author: 'user',
      members,
    });
    if (!mentionRes.ok) return { ok: false, message: mentionRes.error };

    const at = this.now();
    this.monitor.clearSwarm(swarm.id);
    resetSwarmAutoWakeCount(this.deps.db.db, swarm.id, at);
    if (input.autoResume && swarm.status === 'paused') {
      if (swarm.pauseReason === 'board_limit' || swarm.botMessageCount >= swarm.maxBoardMessages) {
        resetSwarmBotMessageCount(this.deps.db.db, swarm.id, at);
      }
      if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt) {
        const fallbackDeadlineMs = resolveSwarmBudgets(swarm.botId, {}).deadlineMin * 60_000;
        extendSwarmDeadline(this.deps.db.db, swarm.id, at + fallbackDeadlineMs, at);
      }
      updateSwarmStatusRow(this.deps.db.db, swarm.id, { status: 'active', pauseReason: '', now: at });
    }
    const result = await this.router.postMessage({
      swarmId: swarm.id,
      author: 'user',
      kind: 'user_note',
      body: trimmedBody,
      mentions,
      urgent: input.urgent,
      skipAutoWakeBudget: true,
    });
    this.router.publishEvent(swarm.id, 'updated');
    return result;
  }

  async switchMemberModel(
    input: SwarmSwitchModelInput,
  ): Promise<{ ok: boolean; message: string; member?: SwarmMemberView }> {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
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

    const modelRes = resolveMemberModelAndThinking(this.deps.models, bot, input.model, input.thinkingLevel);
    if (!modelRes.ok) return { ok: false, message: modelRes.message };

    const written = await this.deps.threads().setThreadAgentOverrides(member.conversationId, {
      model: modelRes.model,
      thinkingLevel: modelRes.thinkingLevel,
    });
    const at = this.now();
    const updated = updateSwarmMemberModelRow(this.deps.db.db, swarm.id, member.name, {
      modelProvider: written.model?.provider ?? modelRes.model?.provider ?? '',
      modelId: written.model?.modelId ?? modelRes.model?.modelId ?? '',
      thinkingLevel: written.thinkingLevel ?? modelRes.thinkingLevel ?? '',
      now: at,
    })!;
    this.router.publishEvent(swarm.id, 'member', { member: updated });

    const label = `${updated.modelProvider ? `${updated.modelProvider}/` : ''}${updated.modelId ?? 'default'}`;
    await this.router.postMessage({
      swarmId: swarm.id,
      author: 'system',
      kind: 'model_switch',
      mentions: input.wake ? [member.name] : [],
      body: `成员 ${member.name} 已切换模型为 ${label}${updated.thinkingLevel ? `（思考等级：${updated.thinkingLevel}）` : ''}。`,
      chargeAutoWakeBudget: Boolean(input.wake),
    });

    return { ok: true, message: `已将 ${member.name} 切换至 ${label}。`, member: updated };
  }

  updateOverview(input: SwarmOverviewInput): { ok: boolean; message: string; swarm?: SwarmView } {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    const at = this.now();
    updateSwarmOverviewRow(
      this.deps.db.db,
      swarm.id,
      {
        ...(input.summary?.trim() ? { summary: input.summary.trim() } : {}),
        groups: Array.isArray(input.groups) ? input.groups.slice(0, 12) : [],
        updatedAt: at,
      },
      at,
    );
    this.router.publishEvent(swarm.id, 'updated');
    return { ok: true, message: '已更新Swarm概览。', swarm: this.router.viewOf(swarm.id) };
  }

  async killMember(input: {
    swarmId: string;
    name: string;
    reason?: string;
    force?: boolean;
  }): Promise<{ ok: boolean; message: string; member?: SwarmMemberView; blockedByChanges?: boolean; worktreeStatus?: SwarmMemberWorktreeStatus }> {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    const member = getSwarmMemberRow(this.deps.db.db, swarm.id, input.name);
    if (!member) return { ok: false, message: `成员「${input.name}」不存在。` };
    if (member.state === 'killed') {
      return { ok: true, message: `成员「${member.name}」此前已被终止。`, member };
    }

    const at = this.now();
    // 先中止运行中任务与会话，避免成员边删边改造成 dirty 检查/worktree 删除竞态。
    cancelQueuedSwarmWakesForMember(this.deps.db.db, swarm.id, member.name, at);
    await this.router.abortRuntimeTasksForMember(swarm.id, member.name);
    this.deps.releaseApprovals?.(member.conversationId);
    await this.deps.cancelFollowUpsForConversation?.(member.conversationId).catch(() => {});
    await this.deps.stopBackgroundJobsForConversation?.(member.conversationId, input.reason || '成员已终止').catch(() => {});
    try {
      const conv = await this.deps.harness().conversation(conversationIdOf(member.conversationId), bgCtx);
      await conv?.abort(bgCtx);
    } catch (error) {
      log.warn(`aborting killed swarm member ${member.name} conversation failed`, error);
    }

    const wtClean = await guardAndRemoveMemberWorktree({ deps: this.deps, swarm, member, force: input.force });
    if (!wtClean.ok) {
      let stopped = member;
      if (member.state === 'working') {
        const next = updateSwarmMemberStateRow(this.deps.db.db, swarm.id, member.name, {
          state: 'stopped',
          activeWakeId: '',
          error: wtClean.message,
          now: at,
        });
        if (next) {
          stopped = next;
          this.router.publishEvent(swarm.id, 'member', { member: next });
        }
      }
      return {
        ok: false,
        message: wtClean.message,
        member: stopped,
        blockedByChanges: wtClean.blockedByChanges,
        worktreeStatus: wtClean.worktreeStatus,
      };
    }

    const updated = updateSwarmMemberStateRow(this.deps.db.db, swarm.id, member.name, {
      state: 'killed',
      activeWakeId: '',
      error: (input.reason ?? '').trim(),
      killedAt: at,
      now: at,
    })!;
    this.router.publishEvent(swarm.id, 'member', { member: updated });

    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId: swarm.id,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: `成员 ${member.name} 已被终止${input.reason ? `（原因：${input.reason}）` : ''}${wtClean.note ? `（${wtClean.note}）` : ''}。`,
      now: at,
    });
    this.router.publishEvent(swarm.id, 'message', { message });
    await this.router.onWakeSettled(swarm.id, member.name);
    return { ok: true, message: `已终止成员「${member.name}」${wtClean.note ? `（${wtClean.note}）` : ''}。`, member: updated };
  }

  async pauseSwarm(swarmId: string, reason = 'user_paused'): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法暂停。' };
    }
    const at = this.now();
    this.monitor.clearSwarm(swarmId);
    updateSwarmStatusRow(this.deps.db.db, swarmId, { status: 'paused', pauseReason: reason, now: at });
    await this.router.abortActiveWork(swarmId, at);
    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: 'Swarm已暂停。',
      now: at,
    });
    this.router.publishEvent(swarmId, 'message', { message });
    return { ok: true, message: '已暂停Swarm。', swarm: this.router.viewOf(swarmId) };
  }

  async resumeSwarm(
    swarmId: string,
    options: { resetBudget?: boolean; extendDeadlineMs?: number } = {},
  ): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${swarmId} 不存在。` };
    if (swarm.status === 'completed' || swarm.status === 'cancelled') {
      return { ok: false, message: 'Swarm已结束，无法恢复。' };
    }
    const at = this.now();
    const hitBoardLimit = swarm.pauseReason === 'board_limit' || swarm.botMessageCount >= swarm.maxBoardMessages;
    const hitWakeLimit = swarm.pauseReason === 'auto_wake_limit' || swarm.autoWakeCount >= swarm.maxAutoWakes;
    if (!options.resetBudget) {
      if (hitBoardLimit) {
        return { ok: false, message: '消息板 Bot 发言次数已达上限，请传 resetBudget: true 重置预算后恢复。' };
      }
      if (hitWakeLimit) {
        return { ok: false, message: '连续自动唤醒次数已达上限，请传 resetBudget: true 重置预算后恢复。' };
      }
    }

    const resetParts: string[] = [];
    if (options.resetBudget) {
      resetSwarmAutoWakeCount(this.deps.db.db, swarmId, at);
      resetParts.push('自动唤醒预算已重置');
      if (hitBoardLimit) {
        resetSwarmBotMessageCount(this.deps.db.db, swarmId, at);
        resetParts.push('Bot 发言计数已重置');
      }
    }
    if (typeof options.extendDeadlineMs === 'number' && options.extendDeadlineMs > 0) {
      const clampedMs = Number.isFinite(options.extendDeadlineMs)
        ? Math.max(60_000, Math.min(SWARM_MAX_DEADLINE_MIN * 60_000, Math.floor(options.extendDeadlineMs)))
        : SWARM_MAX_DEADLINE_MIN * 60_000;
      extendSwarmDeadline(this.deps.db.db, swarmId, at + clampedMs, at);
      resetParts.push('截止时间已顺延');
    } else if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt) {
      const fallbackDeadlineMs = resolveSwarmBudgets(swarm.botId, {}).deadlineMin * 60_000;
      extendSwarmDeadline(this.deps.db.db, swarmId, at + fallbackDeadlineMs, at);
      resetParts.push('截止时间已续期');
    }
    this.monitor.clearSwarm(swarmId);
    updateSwarmStatusRow(this.deps.db.db, swarmId, { status: 'active', pauseReason: '', now: at });
    const resumeBody = resetParts.length > 0 ? `Swarm已恢复运行，${resetParts.join('、')}。` : 'Swarm已恢复运行。';
    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: resumeBody,
      now: at,
    });
    this.router.publishEvent(swarmId, 'message', { message });
    // 暂停时会清掉 queued wake；若恢复后既无排队也无在跑唤醒，补排协调者唤醒避免静默卡死。
    this.router.enqueueCoordinatorWakeIfIdle(swarmId, message.seq, at);
    await this.router.pump(swarmId);
    return { ok: true, message: '已恢复Swarm。', swarm: this.router.viewOf(swarmId) };
  }

  async closeSwarm(input: {
    swarmId: string;
    outcome?: 'completed' | 'cancelled';
    summary?: string;
  }): Promise<{ ok: boolean; message: string; swarm?: SwarmView }> {
    const swarm = getSwarmRow(this.deps.db.db, input.swarmId);
    if (!swarm) return { ok: false, message: `Swarm ${input.swarmId} 不存在。` };
    const outcome: 'completed' | 'cancelled' = input.outcome === 'cancelled' ? 'cancelled' : 'completed';
    const at = this.now();
    cancelQueuedSwarmWakesForSwarm(this.deps.db.db, swarm.id, at);
    await this.router.abortRuntimeTasksForMember(swarm.id, 'coordinator');

    for (const member of listSwarmMemberRows(this.deps.db.db, swarm.id)) {
      await this.router.abortRuntimeTasksForMember(swarm.id, member.name);
      this.deps.releaseApprovals?.(member.conversationId);
      await this.deps.cancelFollowUpsForConversation?.(member.conversationId).catch(() => {});
      await this.deps.stopBackgroundJobsForConversation?.(member.conversationId, 'Swarm已结束').catch(() => {});
      if (member.state === 'working') {
        updateSwarmMemberStateRow(this.deps.db.db, swarm.id, member.name, {
          state: 'stopped',
          activeWakeId: '',
          now: at,
        });
      }
      if (member.state === 'working') {
        try {
          const conv = await this.deps.harness().conversation(conversationIdOf(member.conversationId), bgCtx);
          await conv?.abort(bgCtx);
        } catch {
          // best effort
        }
      }
    }

    this.monitor.clearSwarm(swarm.id);
    updateSwarmStatusRow(this.deps.db.db, swarm.id, {
      status: outcome,
      pauseReason: '',
      closedAt: at,
      now: at,
    });
    const summaryText = (input.summary ?? '').trim();
    const { message } = appendSwarmMessageTx(this.deps.db.db, {
      swarmId: swarm.id,
      author: 'system',
      kind: 'system',
      mentions: [],
      body: `Swarm已${outcome === 'completed' ? '收口完成' : '取消'}${summaryText ? `：${summaryText}` : '。'}`,
      now: at,
    });
    this.router.publishEvent(swarm.id, 'message', { message });
    return { ok: true, message: `Swarm已${outcome === 'completed' ? '完成并收口' : '取消'}。`, swarm: this.router.viewOf(swarm.id) };
  }

  async handleDecisionAnswer(swarmId: string, answer: WorkDecisionAnswer): Promise<{ ok: boolean; error?: string }> {
    if (answer.optionId === 'resume_reset') {
      const res = await this.resumeSwarm(swarmId, { resetBudget: true });
      return res.ok ? { ok: true } : { ok: false, error: res.message };
    }
    if (answer.optionId === 'close_swarm') {
      const res = await this.closeSwarm({ swarmId, outcome: 'completed', summary: '用户通过决定卡结束Swarm' });
      return res.ok ? { ok: true } : { ok: false, error: res.message };
    }
    if (answer.text?.trim()) {
      const res = await this.postHumanMessage({ swarmId, body: answer.text.trim(), autoResume: true });
      return res.ok ? { ok: true } : { ok: false, error: res.message };
    }
    // stay_paused: 保持暂停，不额外操作。
    return { ok: true };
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

  async stopSwarmsForConversation(conversationId: string, reason = 'stop_all'): Promise<number> {
    const swarm = getActiveSwarmByConversation(this.deps.db.db, conversationId);
    if (!swarm) return 0;
    await this.pauseSwarm(swarm.id, reason);
    return 1;
  }
}
