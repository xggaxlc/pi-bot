import type { Context } from '@earendil-works/chord/context';
import type { Harness, TaskId } from '@earendil-works/pi-durable';
import type { BotDb } from '../../db.js';
import { LIVE_HARNESS_STATES } from '../../db/retention-trash.js';
import {
  appendSwarmMessageTx,
  cancelQueuedSwarmWakesForSwarm,
  getSwarmMemberRow,
  getSwarmRow,
  hasRunningWakeForMember,
  listRunningSwarmWakes,
  listSwarmIdsWithQueuedWakes,
  listSwarmMemberRows,
  listSwarmRows,
  listWorkingSwarmMemberRows,
  settleSwarmWake,
  updateSwarmMemberStateRow,
  updateSwarmOverviewRow,
  updateSwarmStatusRow,
} from '../../db/swarms.js';
import { createLogger } from '../../log.js';
import { SWARM_TURN_TASK_NAME } from './types.js';
import { normalizeSwarmOverviewForStatus, type SwarmMessageView } from '../../contracts/swarm.js';

const log = createLogger('swarm');

export function parseRuntimeTaskId(raw: string): TaskId | undefined {
  const num = Number(raw);
  if (!Number.isSafeInteger(num) || num <= 0) return undefined;
  return num as TaskId;
}

export interface ReconcileSwarmHost {
  readonly db: BotDb;
  harness(): Harness;
  now(): number;
  bgCtx: Context;
  hasBot?: (botId: string) => boolean;
  publishMessage(swarmId: string, message: SwarmMessageView): void;
  enqueueCoordinatorWake(swarmId: string, seq: number, at: number): void;
  pump(swarmId: string): Promise<void>;
}

/**
 * 启动对账：清理 runtime 侧已不存在的 running wake，并重置无 running wake 支撑的孤儿 working 成员，
 * 随后向活跃 Swarm 的协调者发一条对账提醒并恢复 queued wake 的派发。
 */
export async function reconcileSwarmOnBoot(host: ReconcileSwarmHost): Promise<{ failed: number; resumed: number }> {
  const result = { failed: 0, resumed: 0 };
  const harness = host.harness();
  if (!harness) return result;
  try {
    const inspection = await harness.inspect(host.bgCtx);
    const inspected = new Map(inspection.tasks.map((task) => [String(task.record.id), task]));
    const touchedSwarms = new Set<string>();
    const at = host.now();

    // 先收口残留 closing（两阶段收口中途异常/进程崩溃）：恢复为 cancelled、释放唯一活跃索引并写板面通知。
    for (const closing of listSwarmRows(host.db.db, { status: ['closing'], limit: 200 })) {
      cancelQueuedSwarmWakesForSwarm(host.db.db, closing.id, at);
      for (const wake of listRunningSwarmWakes(host.db.db, closing.id)) {
        settleSwarmWake(host.db.db, wake.id, 'cancelled', at, '启动对账：收口过程被中断');
      }
      for (const member of listSwarmMemberRows(host.db.db, closing.id)) {
        if (member.state === 'working') {
          updateSwarmMemberStateRow(host.db.db, closing.id, member.name, {
            state: 'stopped',
            activeWakeId: '',
            error: '启动对账：Swarm 收口过程被中断',
            now: at,
          });
        }
      }
      const finalized = updateSwarmStatusRow(
        host.db.db,
        closing.id,
        { status: 'cancelled', pauseReason: '', closedAt: at, now: at },
        { fromStatuses: ['closing'] },
      );
      if (!finalized) continue;
      const normalizedOverview = normalizeSwarmOverviewForStatus('cancelled', finalized.overview);
      if (normalizedOverview && normalizedOverview.groups.length > 0) {
        updateSwarmOverviewRow(host.db.db, closing.id, { ...normalizedOverview, updatedAt: at }, at);
      }
      const { message } = appendSwarmMessageTx(host.db.db, {
        swarmId: closing.id,
        author: 'system',
        kind: 'system',
        mentions: [],
        body: '服务重启对账：Swarm 收口中途中止，已自动收口为取消。请检查消息板与成员状态，必要时重新开启 Swarm。',
        now: at,
      });
      host.publishMessage(closing.id, message);
    }

    const running = listRunningSwarmWakes(host.db.db);
    for (const wake of running) {
      const found = wake.runtimeTaskId ? inspected.get(wake.runtimeTaskId) : undefined;
      const alive =
        found &&
        (LIVE_HARNESS_STATES as readonly string[]).includes(found.state.kind) &&
        found.record.kind === SWARM_TURN_TASK_NAME;
      if (alive) continue;

      const wakeSwarm = getSwarmRow(host.db.db, wake.swarmId);
      const botAlive = Boolean(wakeSwarm) && (!host.hasBot || host.hasBot(wakeSwarm!.botId));
      settleSwarmWake(
        host.db.db,
        wake.id,
        botAlive ? 'failed' : 'cancelled',
        at,
        botAlive ? '启动对账：唤醒任务在运行时侧已不存在' : '启动对账：所属 Swarm 或 Bot 已不存在',
      );
      result.failed += 1;
      if (botAlive) touchedSwarms.add(wake.swarmId);
      if (wake.memberName !== 'coordinator') {
        const member = getSwarmMemberRow(host.db.db, wake.swarmId, wake.memberName);
        if (member && member.state === 'working') {
          updateSwarmMemberStateRow(host.db.db, wake.swarmId, wake.memberName, {
            state: 'stopped',
            activeWakeId: '',
            error: '启动对账：进程重启导致该轮中断，可继续 @ 唤醒',
            now: at,
          });
        }
      }
    }

    // 对账孤儿 working 成员：没有 running wake 支撑的 working 成员必须重置为 stopped，防止永久卡死。
    for (const item of listWorkingSwarmMemberRows(host.db.db)) {
      if (hasRunningWakeForMember(host.db.db, item.swarmId, item.name)) continue;
      updateSwarmMemberStateRow(host.db.db, item.swarmId, item.name, {
        state: 'stopped',
        activeWakeId: '',
        error: '启动对账：未找到运行中的唤醒任务，已重置为 stopped',
        now: at,
      });
      const orphanSwarm = getSwarmRow(host.db.db, item.swarmId);
      if (orphanSwarm && (!host.hasBot || host.hasBot(orphanSwarm.botId))) {
        touchedSwarms.add(item.swarmId);
      }
      result.failed += 1;
    }

    for (const swarmId of touchedSwarms) {
      const swarm = getSwarmRow(host.db.db, swarmId);
      if (swarm && swarm.status === 'active' && (!host.hasBot || host.hasBot(swarm.botId))) {
        const { message } = appendSwarmMessageTx(host.db.db, {
          swarmId,
          author: 'system',
          kind: 'system',
          mentions: ['coordinator'],
          body: '服务重启对账完成：部分运行中分身已标记为 stopped，请检查消息板进展决定是否重新 @ 唤醒。',
          now: at,
        });
        host.publishMessage(swarmId, message);
        host.enqueueCoordinatorWake(swarmId, message.seq, at);
      }
    }

    for (const swarmId of listSwarmIdsWithQueuedWakes(host.db.db)) {
      const swarm = getSwarmRow(host.db.db, swarmId);
      if (
        !swarm ||
        (host.hasBot && !host.hasBot(swarm.botId)) ||
        swarm.status === 'completed' ||
        swarm.status === 'cancelled' ||
        swarm.status === 'closing'
      ) {
        cancelQueuedSwarmWakesForSwarm(host.db.db, swarmId, at);
        continue;
      }
      if (swarm.status === 'active') {
        await host.pump(swarmId);
        result.resumed += 1;
      }
    }
  } catch (error) {
    log.warn('swarm boot reconciliation failed', error);
  }
  return result;
}
