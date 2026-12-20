import { sanitizeSwarmInlineText } from '../../contracts/swarm.js';
import type { BotDb } from '../../db.js';
import {
  getLastSwarmMessageRow,
  getSwarmCoordinatorWakeSummary,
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
  readonly escalateStallToDm?: (swarmId: string, summary: string, activityAt: number, episodeKey?: string) => Promise<void>;
  readonly now?: () => number;
  readonly stallTimeoutMs?: number;
  readonly checkIntervalMs?: number;
}

interface StallEpisodeState {
  activityAt: number;
  tier: 1 | 2;
  firstNotifiedAt: number;
  lastNotifiedAt: number;
  lastBoardSeq: number;
}

/**
 * 服务端两级停滞巡检：
 * - 一级（满 1 个阈值无进展）：仅在消息板发提醒并唤醒协调者（swc:）尝试自救；
 * - 二级（再满 1 个阈值仍无真实进展，或协调者处于 failed 且满阈值未恢复）：升级通知主对话并唤醒主 Bot 提醒用户。
 * 有任何真实进展或调用 `clearSwarm`（暂停/恢复/重试/收口）时自动重置。
 */
export class SwarmStallMonitor {
  private timer: ReturnType<typeof setInterval> | undefined;
  private readonly stallState = new Map<string, StallEpisodeState>();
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
    this.stallState.delete(swarmId);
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
      for (const id of this.stallState.keys()) {
        if (!activeIds.has(id)) this.stallState.delete(id);
      }

      for (const swarm of activeSwarms) {
        if (swarm.deadlineAt !== undefined && at >= swarm.deadlineAt && this.deps.onDeadlineReached) {
          this.stallState.delete(swarm.id);
          await this.deps.onDeadlineReached(swarm.id);
          continue;
        }
        const members = listSwarmMemberRows(this.deps.db.db, swarm.id).filter((m) => m.state !== 'killed');
        const lastMsg = getLastSwarmMessageRow(this.deps.db.db, swarm.id);
        const lastMsgIsStallNotice =
          lastMsg?.author === 'system' && lastMsg.body.startsWith('停滞巡检提醒：');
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
        const lastBoardSeq = lastMsg?.seq ?? 0;
        const coordSummary = getSwarmCoordinatorWakeSummary(this.deps.db.db, swarm.id);
        const episodeKeyFor = (anchorAt: number): string => {
          if (lastMsgIsStallNotice && lastMsg) return `msg:${lastMsg.seq}`;
          if (coordSummary.status === 'failed' && coordSummary.latestFailedWakeId) {
            return `coord-fail:${coordSummary.latestFailedWakeId}`;
          }
          return `at:${anchorAt}`;
        };

        const existing = this.stallState.get(swarm.id);
        if (existing) {
          // 仅把非停滞提醒的新板面消息、新唤醒或实时活动视为真实进展；忽略 overview 等非板面 updated_at 变更。
          const hasNewBoardMsg = Boolean(lastMsg && !lastMsgIsStallNotice && lastMsg.seq > existing.lastBoardSeq);
          const hasNewWakeOrLive = Math.max(latestWakeStart, liveActivityAt) > existing.lastNotifiedAt;
          if (hasNewBoardMsg || hasNewWakeOrLive) {
            this.stallState.delete(swarm.id);
          } else {
            if (existing.tier === 2) continue;
            if (!this.deps.escalateStallToDm) continue;
            if (at - existing.firstNotifiedAt < threshold) continue;
            const summary = this.buildStallSummary(swarm.id, members, trackedConversationIds, at, existing.activityAt, true);
            this.stallState.set(swarm.id, { ...existing, tier: 2, lastNotifiedAt: at, lastBoardSeq });
            await this.deps.escalateStallToDm(swarm.id, summary, existing.activityAt, episodeKeyFor(existing.activityAt));
            notified.push(swarm.id);
            continue;
          }
        }

        if (at - lastActivityAt < threshold) continue;

        if (lastMsgIsStallNotice) {
          // 进程重启后内存中无 tier 1 状态但板面末尾已是停滞提醒：复用同一板面 seq 作为稳定去重键升级到主对话。
          if (this.deps.escalateStallToDm) {
            const summary = this.buildStallSummary(swarm.id, members, trackedConversationIds, at, lastActivityAt, true);
            this.stallState.set(swarm.id, {
              activityAt: lastActivityAt,
              tier: 2,
              firstNotifiedAt: lastMsg!.createdAt,
              lastNotifiedAt: at,
              lastBoardSeq,
            });
            await this.deps.escalateStallToDm(swarm.id, summary, lastActivityAt, episodeKeyFor(lastActivityAt));
            notified.push(swarm.id);
          } else {
            this.stallState.set(swarm.id, {
              activityAt: lastActivityAt,
              tier: 1,
              firstNotifiedAt: lastMsg!.createdAt,
              lastNotifiedAt: Math.max(lastMsg!.createdAt, latestWakeStart, liveActivityAt),
              lastBoardSeq,
            });
          }
          continue;
        }

        if (coordSummary.status === 'failed' && this.deps.escalateStallToDm) {
          const summary = this.buildStallSummary(swarm.id, members, trackedConversationIds, at, lastActivityAt, true, coordSummary.lastError);
          this.stallState.set(swarm.id, { activityAt: lastActivityAt, tier: 2, firstNotifiedAt: at, lastNotifiedAt: at, lastBoardSeq });
          await this.deps.escalateStallToDm(swarm.id, summary, lastActivityAt, episodeKeyFor(lastActivityAt));
          notified.push(swarm.id);
          continue;
        }

        const body = this.buildStallSummary(swarm.id, members, trackedConversationIds, at, lastActivityAt, false);
        this.stallState.set(swarm.id, { activityAt: lastActivityAt, tier: 1, firstNotifiedAt: at, lastNotifiedAt: at, lastBoardSeq });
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

  private buildStallSummary(
    swarmId: string,
    members: ReadonlyArray<{ name: string; state: string }>,
    trackedConversationIds: string[],
    at: number,
    sinceAt: number,
    escalated: boolean,
    coordinatorError?: string,
  ): string {
    const workingMembers = members.filter((m) => m.state === 'working').map((m) => m.name);
    const pendingApprovals = this.deps.listPendingApprovals
      ? this.deps.listPendingApprovals(trackedConversationIds)
      : [];
    const mins = Math.max(1, Math.floor((at - sinceAt) / 60_000));
    const details: string[] = [];
    const safeCoordinatorError = sanitizeSwarmInlineText(coordinatorError, 200);
    if (safeCoordinatorError) {
      details.push(`协调者最近唤醒失败：${safeCoordinatorError}`);
    }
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
    if (escalated) {
      return `Swarm 已连续约 ${mins} 分钟无真实进展且未恢复（${details.join('；')}）。可点击「重试唤醒」恢复协调者、处理审批或暂停/取消。`;
    }
    return `停滞巡检提醒：该 Swarm 已连续约 ${mins} 分钟无新进展（${details.join('；')}）。请检查消息板、成员状态或审批列表，决定继续推进、暂停还是收口。`;
  }
}
