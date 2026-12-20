import { BACKGROUND_CONTEXT, type Context } from '@earendil-works/chord/context';
import type { SwarmNoticeEntryData } from '../../contracts/swarm.js';
import { getSwarmRow, setSwarmCoordinatorWorkConversation } from '../../db/swarms.js';
import { conversationIdOf } from '../../domain/conversation-id.js';
import { AppThread } from '../../domain/docs.js';
import { resolveConversationEnvId } from '../conversation-env.js';
import { createLogger } from '../../log.js';
import { openSwarmCoordinatorConversation } from './member-spawn.js';
import { writeSwarmUserNote } from './router-notices.js';
import type { SwarmServiceDeps } from './types.js';

const log = createLogger('swarm');
const bgCtx: Context = BACKGROUND_CONTEXT;

/** 协调者独立工作会话的懒创建（单飞 + CAS）、失败回退主对话与 DM 通知辅助。 */
export class CoordinatorWorkSession {
  private readonly inFlight = new Map<string, Promise<string>>();

  constructor(private readonly deps: SwarmServiceDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  ensure(swarmId: string): Promise<string> {
    const inflight = this.inFlight.get(swarmId);
    if (inflight) return inflight;
    const pending = this.open(swarmId).finally(() => {
      if (this.inFlight.get(swarmId) === pending) this.inFlight.delete(swarmId);
    });
    this.inFlight.set(swarmId, pending);
    return pending;
  }

  async notifyUserDm(
    swarmId: string,
    text: string,
    notice?: Omit<SwarmNoticeEntryData, 'swarmId' | 'hasWorkSession' | 'at'> & { at?: number },
  ): Promise<void> {
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm) return;
    const at = notice?.at ?? this.now();
    const full: SwarmNoticeEntryData | undefined = notice
      ? {
          swarmId,
          ...notice,
          hasWorkSession: Boolean(swarm.coordinatorWorkConversationId.trim()),
          at,
        }
      : undefined;
    await writeSwarmUserNote(
      { harness: () => this.deps.harness() },
      swarm.coordinatorConversationId,
      text,
      at,
      full,
    );
  }

  /**
   * 懒创建协调者独立工作会话（单飞 + CAS）。任何失败/不支持都回退主对话，绝不让协调者唤醒停摆。
   * Phase 1 对 ACP 直连 Bot 直接回退主对话（Phase 2 再开 `swarm_coordinator`）。
   */
  private async open(swarmId: string): Promise<string> {
    const swarm = getSwarmRow(this.deps.db.db, swarmId);
    if (!swarm) return '';
    const dmConversationId = swarm.coordinatorConversationId;
    if (swarm.status === 'completed' || swarm.status === 'cancelled') return dmConversationId;
    const bot = this.deps.store.getBot(swarm.botId);
    if (!bot) return dmConversationId;
    // Phase 1 对 ACP Bot 始终回退主对话：即使此前原生模式已建过 `swc:`，也不能把 ACP 回合投进工作会话。
    if ((bot.acpAgentId ?? '').trim()) return dmConversationId;
    if (swarm.coordinatorWorkConversationId) return swarm.coordinatorWorkConversationId;
    try {
      const dmThreadDoc = await this.deps
        .harness()
        .snapshot(AppThread, conversationIdOf(dmConversationId), bgCtx)
        .catch(() => undefined);
      const env = resolveConversationEnvId(dmThreadDoc?.env, bot.defaultEnv);
      const createdConversationId = await openSwarmCoordinatorConversation({
        deps: this.deps,
        bot,
        swarm: { id: swarm.id, title: swarm.title },
        env,
      });
      if (setSwarmCoordinatorWorkConversation(this.deps.db.db, swarmId, createdConversationId, this.now())) {
        return createdConversationId;
      }
      // CAS 落败：另一路已写入目标，清理自己多建的孤儿会话并返回胜者。
      try {
        const threads = this.deps.threads();
        if (typeof threads.forgetThreads === 'function') {
          await threads.forgetThreads([createdConversationId], this.now());
        }
      } catch (cleanupError) {
        log.warn(`cleaning up orphan coordinator conversation ${createdConversationId} failed`, cleanupError);
      }
      const fresh = getSwarmRow(this.deps.db.db, swarmId);
      return fresh?.coordinatorWorkConversationId || dmConversationId;
    } catch (error) {
      log.warn(`creating coordinator work conversation for swarm ${swarmId} failed; falling back to main chat`, error);
      return dmConversationId;
    }
  }
}
