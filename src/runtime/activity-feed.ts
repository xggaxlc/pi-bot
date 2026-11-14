/**
 * 侧栏未读推送（R-07 / D198）：`noteEntryActivity` / `noteActivity` / `noteWorkActivity` / `publishActivity`。
 *
 * 从 `platform.ts` 原样搬出（方法体一行不改，接收者从 `this.*` 换成 `this.deps.*`）。
 */
import type { BotDb } from '../db.js';
import { createLogger } from '../log.js';
import type { ConversationService } from './conversation-service.js';
import type { ActivityReason, DmActivity, EventBus, ReadWatermarkEvent } from './events.js';
import type { ThreadService } from './threads.js';

// 日志仍记在 `platform` 名下：搬家不改任何一行日志的来源。
const log = createLogger('platform');

export function publishReadWatermark(events: EventBus, data: ReadWatermarkEvent): void {
  events.publish({ type: 'read', data });
}

export interface ActivityFeedDeps {
  readonly db: BotDb;
  readonly events: EventBus;
  readonly conversations: Pick<ConversationService, 'dmActivity'>;
  /** `start()` 之后才有：取值函数。 */
  threads(): ThreadService;
}

/**
 * R-07（D198）：侧栏未读从「前端每 60 秒拉一次 `/api/unread`」改成「后端在写路径上推 `activity`」。
 *
 * 事件体是**受影响 Bot 的未读行**（与 `/api/unread` 的行同形）+ 行数 + 为什么发。已读水线只在浏览器里，
 * 服务端没有它，所以不可能推出「真正未读几条」——推的是「按它自己重算」的那一份行，与轮询等价。
 *
 * 三条口径：
 * 1. **只推 dm。** 工作会话 / 定时 worker 没有侧栏行（D53），它们的 entry 变化推了也是假的。
 * 2. **不查全表。** 一行就是一行（`ConversationService.dmActivity`），不为一条事件快照整份索引。
 * 3. **失败只 warn。** 这是提示通道，不是账本：事件丢了，下一次写路径或（段 1 还在的）轮询会补上。
 */
export class ActivityFeed {
  constructor(private readonly deps: ActivityFeedDeps) {}

  noteEntryActivity(conversationId: string): void {
    void (async () => {
      try {
        const thread = await this.deps.threads().thread(conversationId);
        if (!thread || thread.kind !== 'dm' || thread.archived) return;
        const row = await this.deps.conversations.dmActivity(thread.conversationId, thread.botId);
        this.publishActivity([row], 'entry');
      } catch (error) {
        log.warn(`publishing the activity of ${conversationId} failed`, error);
      }
    })();
  }

  /**
   * 工单状态变了（`queued→running` / 终态）：侧栏那一行可能要变，推一条 `activity`。
   *
   * 同步入口（`WorkService` 的状态写手不能 await），所以这里是 fire-and-forget；`botIds` 去重、去掉没 dm 的。
   */
  noteActivity(botIds: string[], reason: ActivityReason): void {
    void (async () => {
      try {
        const rows = await Promise.all(
          [...new Set(botIds.filter(Boolean))].map(async (botId) => {
            const thread = await this.deps.threads().dmThread(botId);
            if (!thread) return undefined;
            return await this.deps.conversations.dmActivity(thread.conversationId, thread.botId);
          }),
        );
        const bots = rows.filter((row): row is DmActivity => row !== undefined);
        if (bots.length > 0) this.publishActivity(bots, reason);
      } catch (error) {
        log.warn(`publishing the activity of ${botIds.join(', ')} failed`, error);
      }
    })();
  }

  /** 一次工单状态变化：受影响的两行 = 执行方（那一行在跑）+ 派单方（它等回执 / 等你处理）。 */
  noteWorkActivity(workId: string): void {
    const task = this.deps.db.getTask(workId);
    if (task) this.noteActivity([task.toBotId, task.fromBotId], 'task');
  }

  publishActivity(bots: DmActivity[], reason: ActivityReason): void {
    const withReadMarks = bots.map((row) => {
      if (row.readSeq !== undefined) return row;
      const readSeq = this.deps.db.getReadWatermark(row.botId);
      return readSeq === undefined ? row : { ...row, readSeq };
    });
    this.deps.events.publish({
      type: 'activity',
      data: { bots: withReadMarks, total: withReadMarks.length, reason },
    });
  }

  publishRead(botId: string, readSeq: number, updatedAt: number): void {
    publishReadWatermark(this.deps.events, { botId, readSeq, updatedAt });
  }
}
