import type { BotDb } from '../../db.js';
import {
  getLastSwarmMessageRow,
  listRunningSwarmWakes,
  listSwarmMemberRows,
  listSwarmRows,
} from '../../db/swarms.js';
import { createLogger } from '../../log.js';
import type { SwarmServiceDeps } from './types.js';

const log = createLogger('swarm-monitor');

export const SWARM_STALL_TIMEOUT_MS = 15 * 60_000;
export const SWARM_STALL_CHECK_INTERVAL_MS = 60_000;

export interface SwarmStallMonitorDeps {
  readonly db: BotDb;
  readonly hasBot?: (botId: string) => boolean;
  readonly listPendingApprovals?: SwarmServiceDeps['listPendingApprovals'];
  readonly getLastLiveActivityAt?: (conversationIds: string[]) => number;
  readonly onDeadlineReached?: (swarmId: string) => Promise<void>;
  readonly notifyCoordinatorStall: (swarmId: string, body: string) => Promise<void>;
  readonly now?: () => number;
  readonly stallTimeoutMs?: number;
  readonly checkIntervalMs?: number;
}

/**
 * P2 服务端轻量停滞巡检：仅在活跃 Swarm 长时间无板面进展且存在运行中成员 / 待审批卡 / 静默未收口时
 * 向协调者发一次系统提醒（按 (swarmId, lastActivityAt) 去重，不反复骚扰，暂停或结束后自动停止）。
 */
export class SwarmStallMonitor {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly lastNotifiedActivity = new Map<string, number>();
  private checking = false;

  constructor(private readonly deps: SwarmStallMonitorDeps) {}

  private now(): number {
    return this.deps.now ? this.deps.now() : Date.now();
  }

  private timeoutMs(): number {
    return Math.max(1_000, this.deps.stallTimeoutMs ?? SWARM_STALL_TIMEOUT_MS);
  }

  start(): void {
    if (this.timer) return;
    const intervalMs = Math.max(1_000, this.deps.checkIntervalMs ?? SWARM_STALL_CHECK_INTERVAL_MS);
    this.timer = setInterval(() => {
      void this.checkStalls();
    }, intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (!this.timer) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }

  clearSwarm(swarmId: string): void {
    this.lastNotifiedActivity.delete(swarmId);
  }

  async checkStalls(): Promise<string[]> {
    if (this.checking) return [];
    this.checking = true;
    const notified: string[] = [];
    try {
      const at = this.now();
      const threshold = this.timeoutMs();
      const activeSwarms = listSwarmRows(this.deps.db.db, { status: ['active'], limit: 100 }).filter(
        (swarm) => !this.deps.hasBot || this.deps.hasBot(swarm.botId),
      );
      const activeIds = new Set(activeSwarms.map((s) => s.id));
      for (const id of this.lastNotifiedActivity.keys()) {
        if (!activeIds.has(id)) this.lastNotifiedActivity.delete(id);
      }

      for (const swarm of activeSwarms) {
        if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt && this.deps.onDeadlineReached) {
          this.lastNotifiedActivity.delete(swarm.id);
          await this.deps.onDeadlineReached(swarm.id);
          continue;
        }
        const members = listSwarmMemberRows(this.deps.db.db, swarm.id).filter((m) => m.state !== 'killed');
        const lastMsg = getLastSwarmMessageRow(this.deps.db.db, swarm.id);
        if (lastMsg?.author === 'system' && lastMsg.body.startsWith('停滞巡检提醒：')) continue;
        const runningWakes = listRunningSwarmWakes(this.deps.db.db, swarm.id);
        const latestWakeStart = runningWakes.reduce(
          (max, w) => Math.max(max, w.startedAt ?? w.createdAt ?? 0),
          0,
        );
        const trackedConversationIds = members.map((m) => m.conversationId);
        const workConversationId = swarm.coordinatorWorkConversationId.trim();
        if (workConversationId) trackedConversationIds.push(workConversationId);
        const liveActivityAt = this.deps.getLastLiveActivityAt
          ? this.deps.getLastLiveActivityAt(trackedConversationIds)
          : 0;
        const lastActivityAt = Math.max(swarm.updatedAt, lastMsg?.createdAt ?? 0, latestWakeStart, liveActivityAt);
        if (at - lastActivityAt < threshold) continue;
        if (this.lastNotifiedActivity.get(swarm.id) === lastActivityAt) continue;

        const workingMembers = members.filter((m) => m.state === 'working').map((m) => m.name);
        const pendingApprovals = this.deps.listPendingApprovals
          ? this.deps.listPendingApprovals(trackedConversationIds)
          : [];
        const mins = Math.max(1, Math.floor((at - lastActivityAt) / 60_000));
        const details: string[] = [];
        if (pendingApprovals.length > 0) {
          details.push(`有 ${pendingApprovals.length} 条成员待审批请求尚未处理`);
        }
        if (members.length === 0) {
          details.push('当前无存活成员但 Swarm 尚未收口');
        } else if (workingMembers.length > 0) {
          details.push(`成员仍在执行中：${workingMembers.join('、')}`);
        } else {
          details.push('当前无运行中成员但 Swarm 尚未收口');
        }
        const body = `停滞巡检提醒：该 Swarm 已连续约 ${mins} 分钟无新进展（${details.join('；')}）。请检查消息板、成员状态或审批列表，决定继续推进、暂停还是收口。`;
        this.lastNotifiedActivity.set(swarm.id, lastActivityAt);
        await this.deps.notifyCoordinatorStall(swarm.id, body);
        notified.push(swarm.id);
      }
    } catch (error) {
      log.warn('swarm stall check failed', error);
    } finally {
      this.checking = false;
    }
    return notified;
  }
}
